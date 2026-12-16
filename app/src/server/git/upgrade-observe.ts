import { and, eq, sql } from "drizzle-orm";
import { hashTaskStatePayload as hash } from "@/server/task-state/payload-hash";
import { accountIntegrations, secrets, accountKeys } from "@/server/db/schema";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  githubAppInstallationConfigSchema,
  gitlabBotConfigSchema,
  gitPatConfigSchema,
  gitPatCoverageSchema,
} from "@/server/db/json-types";
import { isRetryableDbError } from "@/server/db/error";
import type { AppDb } from "@/server/db/client";
import { getEnvelopeWithIdentity, SECRET_NAMES } from "../kbs/secrets-store";
import type { RepositoryObservation, RuntimeCommandBody } from "../runtime/protocol";
import { withMaintenanceRead, type maintenanceRead } from "../runtime/maintenance";
import { requireEvidence, type Tx } from "./backfill-evidence";
import { checkUpgrade } from "./upgrade-state";
import {
  serializeUpgrade,
  checkpoint,
  checkCustody,
  saveCheckpoint,
  withUpgradeRead,
  type Clearance,
  type ScanAttempt,
} from "./upgrade-checkpoint";
import { observerClock, observerInventory, type Observer } from "./observer-inventory";
import { matchesRepositoryRoute } from "./repository-conflict";
import { repositoryCoordinates } from "./repo-url";
import { GitProviderError } from "./errors";
import { RuntimeRequiredError } from "./runtime-required";
import {
  requirePatRepositories,
  verifyPatRepositories,
  GIT_PAT_PROOF_TTL_MS,
} from "./pat-verification";
import { gitlabHostOps, probeGitlabBot, unsavedBotCredential } from "./gitlab-bot/host-ops";
import { getForgeTokenMinter } from "./forge-token-minter";
import { freshInstallationPermissions } from "./github-app/capabilities";
import { hasPushPermissions } from "./github-app/operation-permissions";
import {
  GithubPartialRepositoryListError,
  listInstallationRepositories,
} from "./github-app/installations";

export type AutomaticScope = Exclude<
  NonNullable<ReturnType<typeof maintenanceRead>>,
  { kind: "upgrade" }
>;
export async function lockedEvidence(tx: Tx) {
  await serializeUpgrade(tx);
  const base = await checkUpgrade(tx);
  const c = await checkpoint(tx, base);
  const live = await observerInventory(tx, true);
  await checkCustody(tx, c, live, base);
  return { c, live, base };
}

export function dutyScope(c: Clearance, id: string) {
  return hash([c.baseline, c.inventory, id]);
}
async function credential(tx: Tx, o: Observer) {
  const [row] = await tx.select().from(accountIntegrations).where(eq(accountIntegrations.id, o.id));
  requireEvidence(row && row.accountId === o.accountId && !row.healthError, "observer owner", o.id);
  if (o.provider === "github_app")
    return { provider: o.provider, config: githubAppInstallationConfigSchema.parse(row.config) };
  const identity = {
    scope: "account" as const,
    scopeId: o.id,
    name: o.provider === "git_pat" ? SECRET_NAMES.gitPatToken : SECRET_NAMES.gitlabBotToken,
  };
  const stored = await getEnvelopeWithIdentity(tx, identity, { exactTimestamp: true });
  const [slot] = await tx
    .select({ last4: secrets.last4 })
    .from(secrets)
    .innerJoin(
      accountKeys,
      and(eq(accountKeys.id, secrets.kid), eq(accountKeys.accountId, secrets.accountId)),
    )
    .where(
      and(
        eq(secrets.accountId, o.accountId),
        eq(secrets.id, stored?.secretId ?? ""),
        sql`${accountKeys.status} in ('active','retiring') and ${accountKeys.retireRequestedAt} is null`,
      ),
    );
  requireEvidence(stored && slot, "missing observer slot", o.id);
  const token = { envelope: stored.envelope, last4: slot.last4 };
  if (o.provider === "gitlab_bot")
    return { provider: o.provider, config: gitlabBotConfigSchema.parse(row.config), token };
  const config = gitPatConfigSchema.parse(row.config);
  requireEvidence(
    config.verifiedSecret?.id === stored.secretId &&
      config.verifiedSecret.updatedAt === stored.secretUpdatedAt,
    "unverified PAT",
    o.id,
  );
  return {
    provider: o.provider,
    config,
    token,
    coverage: gitPatCoverageSchema.parse(row.coverage),
  };
}

async function activeScan(tx: Tx, run: string, attempt: string) {
  const { c, live } = await lockedEvidence(tx);
  const p = c.pending.find((a) => a.attempt === attempt);
  const o = live.observers.find((a) => a.id === p?.id);
  requireEvidence(
    c.run === run && p?.admitted && !p.replaced && !p.reply && o,
    "stale scan",
    "observer",
  );
  const auth = await credential(tx, o);
  requireEvidence(p.until > (await observerClock(tx)), "expired scan", "observer");
  return { o, auth, c, p };
}

export async function assertScanSend(
  tx: Tx,
  scope: Extract<AutomaticScope, { kind: "observer" }>,
  command: Extract<RuntimeCommandBody, { type: "ProviderOp" }>,
) {
  const { o, auth, p } = await activeScan(tx, scope.runId, scope.automatic ?? "");
  requireEvidence(
    (p.armed || command.op.type === "gitlabBotIdentity") &&
      auth.provider !== "github_app" &&
      auth.provider === scope.provider &&
      o.accountId === scope.accountId &&
      o.id === scope.integrationId &&
      o.accessRevision === scope.accessRevision &&
      o.lifecycleRevision === scope.lifecycleRevision &&
      hash(auth.token.envelope) === hash(command.token),
    "wrong observer",
    o.id,
  );
  const op = command.op;
  if (auth.provider === "git_pat") {
    requireEvidence(
      op.type === "verifyGitPatRepository" &&
        command.provider === auth.config.provider &&
        auth.coverage.some(
          (r) => r.repoUrl === command.repoUrl && r.forgeRepoId === op.expectedRepositoryId,
        ),
      "wrong PAT route",
      o.id,
    );
  } else
    requireEvidence(
      command.repoUrl === "https://" + auth.config.host &&
        (op.type === "gitlabBotIdentity" ||
          (op.type === "gitlabBotCoverage" && op.userId === auth.config.botUserId)),
      "wrong bot route",
      o.id,
    );
  return p.until;
}

function lose(c: Clearance, p: ScanAttempt) {
  const scan = c.scans.find((s) => s.id === p.id);
  if (!scan) return;
  // A probe that predates conclusive loss cannot recover it.
  for (const other of c.pending) if (other.id === p.id) other.replaced = true;
  scan.unknown = [...new Set([...scan.unknown, ...p.routes])];
  scan.proof = null;
  c.signing = null;
}

async function reserve(tx: Tx, id: string, renew: boolean) {
  const { c, live, base } = await lockedEvidence(tx);
  const scan = c.scans.find((s) => s.id === id);
  const o = live.observers.find((r) => r.id === id);
  requireEvidence(scan && o, "missing duty", id);
  const at = await observerClock(tx);
  if (c.signing && c.signing.until > at && (!c.signing.complete || c.signing.complete + 5000 > at))
    return;
  // Retry durable replies under the original inventory fence before any
  // takeover or drain. Only the original start and deadline can earn credit.
  for (const p of c.pending) if (p.reply) applyReply(c, p, p.reply, at);
  for (const p of c.pending) if (p.armed && p.drain <= at) lose(c, p);
  c.pending = c.pending.filter((p) => (p.armed ? p.drain > at : !p.replaced && p.until > at));
  if (
    scan.conflicts.length ||
    c.pending.some((p) => p.id === id && !p.replaced && p.until > at) ||
    (!renew && scan.proof && scan.proof.until > at)
  ) {
    await saveCheckpoint(tx, c);
    return;
  }
  // The pending waiter blocks handoff, but replacement alone is not loss.
  for (const old of c.pending) if (old.id === id) old.replaced = true;
  requireEvidence(o.provider !== "github_app" || base.issuer, "missing App issuer", id);
  const auth = await credential(tx, o);
  const uses = c.inventory.uses.filter((u) => u.id === id);
  const budget = o.provider === "github_app" ? 90_000 : GIT_PAT_PROOF_TTL_MS;
  const until = Math.min(
    at + budget,
    o.provider === "github_app" ? Infinity : (o.expires ?? Infinity),
  );
  requireEvidence(until > at, "expired observer", id);
  // The frozen PAT binding includes every configured pin, independently
  // of whether any project is attached or granted access to that route.
  const pins =
    auth.provider === "git_pat"
      ? auth.coverage.map(({ repoUrl, forgeRepoId }) => ({
          ...repositoryCoordinates(repoUrl),
          id: "pat:" + hash([o.binding, repoUrl, forgeRepoId]),
          forgeRepoId,
        }))
      : [];
  const watched = [...o.candidates, ...pins];
  const p = {
    id,
    attempt: crypto.randomUUID(),
    at,
    until,
    // A final 110s bot traversal can still own the authenticated ACK
    // waiter (35s grace) after the caller stops awaiting the scan.
    drain: until + 155_000,
    admitted: false,
    armed: false,
    replaced: false,
    routes: watched.map((r) => r.id),
  };
  c.pending.push(p);
  scan.proof = null;
  c.signing = null;
  await saveCheckpoint(tx, c);
  return { p, o, auth, uses, run: c.run, base, watched };
}

type Reservation = NonNullable<Awaited<ReturnType<typeof reserve>>>;

async function collect(db: AppDb, { p, o, auth, uses, run, base }: Reservation) {
  let accounted = true;
  let complete = false;
  let rows: readonly RepositoryObservation[] = [];
  let deadline = p.at + GIT_PAT_PROOF_TTL_MS;
  const limit = (v?: string | null) => {
    if (v != null) deadline = Math.min(deadline, Date.parse(v));
  };
  const { id, accountId, accessRevision, lifecycleRevision } = o;
  // Commit possible inventory loss before dispatch. Identity lookups and
  // token mints cannot carry repository observations. PAT probes share one arm.
  let arming: Promise<void> | undefined;
  const arm = () =>
    (arming ??= db.transaction(async (tx) => {
      const active = await activeScan(tx, run, p.attempt);
      active.p.armed = true;
      await saveCheckpoint(tx, active.c);
    }));
  const enumerate = () => {
    accounted = false;
  };
  try {
    requireEvidence(
      uses.every((u) => u.valid),
      "invalid use",
      id,
    );
    if (auth.provider === "github_app") {
      const { config } = auth;
      const cached = freshInstallationPermissions(config.capabilities, p.at);
      const installation = Number(o.externalId);
      requireEvidence(
        !config.suspendedAt &&
          Number.isSafeInteger(installation) &&
          installation > 0 &&
          String(installation) === o.externalId &&
          (!uses.length || !cached || hasPushPermissions(cached)),
        "installation denied",
        id,
      );
      const fence = (send: () => void) =>
        db.transaction(async (tx) => {
          await activeScan(tx, run, p.attempt);
          send();
        });
      const signal = AbortSignal.timeout(90_000);
      const target = await getForgeTokenMinter().getInstallation(installation, signal, fence);
      requireEvidence(
        target?.id === installation &&
          target.suspendedAt === null &&
          target.suspensionExplicit !== false &&
          target.targetLogin === config.targetLogin &&
          target.targetType === config.targetType &&
          target.permissions &&
          (!uses.length || hasPushPermissions(target.permissions)),
        "installation changed",
        id,
      );
      const observations: RepositoryObservation[] = [];
      await listInstallationRepositories(installation, { signal, fence }, observations, {
        arm,
        beginEnumeration: enumerate,
        observe: () => {
          accounted = true;
          return Promise.resolve();
        },
      });
      rows = observations;
      accounted = true;
      complete = true;
    } else {
      limit(o.expires === null ? null : new Date(o.expires).toISOString());
      await withMaintenanceRead(
        {
          kind: "observer",
          provider: auth.provider,
          accountId,
          accessRevision,
          lifecycleRevision,
          integrationId: id,
          automatic: p.attempt,
          runId: run,
        },
        async () => {
          if (auth.provider === "gitlab_bot") {
            const { config } = auth;
            const ops = gitlabHostOps(db, {
              accountId,
              host: config.host,
              credential: {
                ...unsavedBotCredential(auth.token.envelope),
                coverageFence: { integrationId: id, accessRevision, lifecycleRevision },
              },
            });
            const identity = await ops.identity();
            requireEvidence(
              identity.bot && identity.userId === config.botUserId,
              "bot changed",
              id,
            );
            limit(identity.tokenExpiresAt);
            await arm();
            enumerate();
            const result = await probeGitlabBot(
              { ...ops, identity: () => Promise.resolve(identity) },
              (observations, ok) => {
                rows = observations;
                accounted = !!ok;
              },
              true,
            );
            accounted = true;
            limit(result.tokenExpiresAt);
            complete =
              (!uses.length || !!result.canPush) &&
              uses.every((u) => {
                const route = o.candidates.find((r) => r.id === u.route);
                const grants = result.namespaces.filter(
                  (n) => n.kind === u.kind && n.path === u.path,
                );
                const [grant] = grants;
                if (
                  !grant ||
                  grants.length !== 1 ||
                  grant.accessLevel < 30 ||
                  grant.membershipExpiresAt === undefined ||
                  !route ||
                  (grant.kind === "project" && grant.projectId !== route.forgeRepoId)
                )
                  return false;
                limit(grant.membershipExpiresAt);
                return true;
              });
          } else {
            const { config, coverage, token } = auth;
            const { repositories, origin } = requirePatRepositories(
              config.provider,
              coverage.map((r) => r.repoUrl),
              config.origin,
            );
            enumerate();
            const result = await verifyPatRepositories(db, {
              admit: (read) =>
                withUpgradeRead(
                  db,
                  base,
                  p.until,
                  async () => {
                    await arm();
                    return read();
                  },
                  p,
                ),
              accountId,
              token,
              gitProvider: config.provider,
              origin,
              repositories,
              retained: coverage,
              refresh: { knownTokenExpiry: config.expiresAt },
              held: [],
              start: performance.now(),
              verifiedAt: new Date(p.at),
            });
            rows = result.repositoryObservations;
            accounted = rows.length === repositories.length;
            if ("proof" in result) {
              limit(result.proof.expiresAt);
              for (const r of result.proof.coverage) limit(r.membershipExpiresAt);
              complete = accounted && hash(result.proof.owner) === hash(config.owner);
            }
          }
        },
      );
    }
  } catch (error) {
    if (error instanceof GithubPartialRepositoryListError) {
      rows = error.repositoryObservations;
      accounted = error.accounted;
    }
    if (
      auth.provider === "gitlab_bot" &&
      (error instanceof UnsentDispatchContentionError ||
        (error instanceof RuntimeRequiredError && error.mutationUnsent) ||
        (error instanceof GitProviderError && !error.wireProvider && error.mutationUnsent))
    )
      accounted = true;
  }
  return { rows, accounted, complete, deadline };
}

type Reply = NonNullable<ScanAttempt["reply"]>;

function applyReply(c: Clearance, p: ScanAttempt, result: Reply, at: number) {
  const scan = c.scans.find((s) => s.id === p.id);
  requireEvidence(scan, "missing duty", p.id);
  const { seen, conflicts } = result;
  if (conflicts.length) {
    scan.conflicts = [...new Set([...scan.conflicts, ...conflicts])];
    scan.proof = null;
    c.signing = null;
  }
  if (p.armed && !result.accounted) lose(c, p);
  const latest = c.pending.filter((s) => s.id === p.id).at(-1)?.attempt === p.attempt;
  c.pending = c.pending.filter((s) => s.attempt !== p.attempt);
  if (
    latest &&
    p.armed &&
    !p.replaced &&
    result.accounted &&
    result.complete &&
    c.inventory.uses.every((u) => u.id !== p.id || seen.includes(u.route)) &&
    !scan.conflicts.length &&
    at >= p.at &&
    at < p.until &&
    at < result.deadline
  ) {
    scan.unknown = scan.unknown.filter((r) => !seen.includes(r));
    if (!scan.unknown.length)
      scan.proof = {
        attempt: p.attempt,
        at: p.at,
        until: result.deadline,
        scope: dutyScope(c, p.id),
        seen,
      };
  }
}

// Store only classifications against the frozen routes, never provider bodies.
async function settle(db: AppDb, job: Reservation, result: Awaited<ReturnType<typeof collect>>) {
  const { p, o, run, watched } = job;
  const seen = new Set<string>();
  const conflicts = new Set<string>();
  for (const route of watched) {
    for (const row of result.rows) {
      if (!matchesRepositoryRoute(route, row)) continue;
      if (route.forgeRepoId !== row.repoId) conflicts.add(route.id);
      else seen.add(route.id);
    }
  }
  const empty = result.accounted && !result.rows.length;
  const commit = (defer: boolean) =>
    db.transaction(async (tx) => {
      await serializeUpgrade(tx);
      const c = await checkpoint(tx, job.base);
      const pending = c.pending.find((s) => s.id === p.id && s.attempt === p.attempt);
      if (!pending || pending.reply || c.run !== run) return;
      if (empty && (!result.complete || (defer && (await observerClock(tx)) < pending.drain))) {
        // No rows to merge or proof to publish. A fresh scan can earn credit.
        c.pending = c.pending.filter((s) => s !== pending);
        return saveCheckpoint(tx, c);
      }
      if (!defer) {
        const base = await checkUpgrade(tx);
        const live = await observerInventory(tx, true);
        const current = live.observers.find((a) => a.id === p.id);
        requireEvidence(
          hash(base) === c.baseline &&
            current &&
            current.binding === o.binding &&
            current.generation === o.generation &&
            hash(current.candidates) === hash(o.candidates),
          "observer changed",
          p.id,
        );
      }
      const at = await observerClock(tx);
      const reply = {
        seen: [...seen],
        conflicts: [...conflicts],
        complete: result.complete,
        accounted: result.accounted && at < p.drain,
        deadline: result.deadline,
      };
      if (defer) pending.reply = reply;
      else applyReply(c, pending, reply, at);
      await saveCheckpoint(tx, c);
    });
  try {
    await commit(false);
  } catch (error) {
    if (!isRetryableDbError(error, new Set(["55P03"]))) throw error;
    await commit(true);
  }
}

export async function scanObserver(db: AppDb, id: string, renew: boolean) {
  const job = await db.transaction((tx) => reserve(tx, id, renew));
  if (!job) return;
  const read = () => collect(db, job);
  // Native probes are sequential. PATs acquire slots per repository.
  const result = (
    job.auth.provider === "git_pat"
      ? read()
      : withUpgradeRead(db, job.base, job.p.until, read, job.p)
  ).then((r) => settle(db, job, r));
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      result,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, job.p.until - job.p.at);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
