import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { Client, Pool } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { RuntimeRequiredError } from "./runtime-required";
import { scanObserver } from "./upgrade-observe";
import { signUpgrade } from "./upgrade-clearance";
import {
  type ConnectionOutcome as Outcome,
  creditConnection,
  boundedReads,
  checkpoint,
  saveCheckpoint,
  serializeUpgrade,
  withUpgradeRead,
} from "./upgrade-checkpoint";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import type { RepositoryObservation } from "../runtime/protocol";
import type { AppDb } from "../db/client";
import { githubAppInstallationConfigSchema } from "../db/json-types";
import { accountIntegrations, projects, projectGitRemotes } from "@/server/db/schema";
import { readyRuntimeSessions } from "../runtime/connection";
import { upgradeRun, withMaintenanceRead, type UpgradeScope } from "../runtime/maintenance";
import { checkUpgrade, type UpgradeReceipt, type UpgradeState } from "./upgrade-state";
import {
  checkConnectionOwner,
  lockedAttempt,
  lockUpgradeOwner,
  upgradeInput,
  type UpgradeInput,
} from "./upgrade-source";
import { observerClock } from "./observer-inventory";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { digest, matchesClone } from "./legacy-authority";
import { createGitProviderForSnapshot } from "./provider";
import { getForgeTokenMinter } from "./forge-token-minter";
import { GithubAppApiError } from "./github-app/client";
import { githubAppCoverageSource } from "./github-app/coverage-source";
import { freshInstallationPermissions } from "./github-app/capabilities";
import { hasPushPermissions } from "./github-app/operation-permissions";
import {
  earliestPatExpiry,
  GIT_PAT_PROOF_TTL_MS,
  verifyPatRepositories,
  type PatProof,
} from "./pat-verification";
import { planPat } from "./backfill-pat";
import { verifiedPatCoverage } from "./pat-storage";
import { BackfillBlock, requireEvidence, type Evidence, type Tx } from "./backfill-evidence";
import { planForgeAdoption } from "./backfill-forge";
import { GitProviderError } from "./errors";

async function save(tx: Tx, id: string, state: UpgradeState) {
  await tx.update(projects).set({ gitUpgrade: state }).where(eq(projects.id, id));
}

function failure(denied: string): Outcome {
  if (denied === "repository_identity_mismatch") return { status: "conflict" };
  if (["unverified", "transient", "git_pat_runtime_required"].includes(denied))
    return { status: "retry" };
  return { status: "denied" };
}

async function observe(
  db: AppDb,
  input: UpgradeInput,
  scope: UpgradeScope,
  start: number,
  at: number,
  probing: () => void,
): Promise<Outcome> {
  const { repo, accountId, forgeRepoId, pat, native } = input;
  const deadline = at + GIT_PAT_PROOF_TTL_MS;
  const endpoint = {
    accountId,
    provider: repo.gitProvider,
    repoUrl: repo.repoUrl,
    forgeRepoId,
    actor: null,
  };
  const limit = (...dates: (string | null | undefined)[]) =>
    Math.min(deadline, ...dates.map((d) => (d == null ? Infinity : Date.parse(d))));
  if (pat) {
    const result = await verifyPatRepositories(db, {
      accountId,
      gitProvider: repo.gitProvider,
      origin: repo.origin,
      repositories: [repo],
      expected: { repoUrlKey: repo.repoUrlKey, forgeRepoId },
      held: [],
      admit: (read) => {
        probing();
        return read();
      },
      token: { envelope: pat.stored.envelope, last4: pat.slot.last4 },
      start,
      verifiedAt: new Date(at),
    });
    if (result.repositoryObservations.some((r) => r.repoId !== forgeRepoId))
      return { status: "conflict" };
    if ("denied" in result) return failure(result.denied);
    const proof = result.proof;
    proof.expiresAt = earliestPatExpiry(pat.config?.expiresAt ?? null, proof.expiresAt);
    return {
      status: "verified",
      pat: proof,
      deadline: limit(proof.expiresAt, proof.coverage[0]?.membershipExpiresAt),
    };
  }
  const refusal = ({
    denied,
    repositoryObservation: row,
  }: {
    denied: string;
    repositoryObservation?: RepositoryObservation;
  }): Outcome =>
    row && matchesClone(repo, row.repoUrl, row.gitProvider) && row.repoId !== forgeRepoId
      ? { status: "conflict" }
      : failure(denied);
  const { anchor, candidate, envelope } = native;
  if (anchor.kind === "gitlab_bot" && anchor.grant && envelope) {
    const provider = await createGitProviderForSnapshot(db, { ...endpoint, envelope });
    probing();
    const result = await provider.verifyGitPatRepository(forgeRepoId, true, anchor.grant);
    if ("denied" in result) return refusal(result);
    if (result.repoId !== forgeRepoId || !matchesClone(repo, result.repoUrl, result.gitProvider))
      return { status: "conflict" };
    if (result.owner.userId !== anchor.grant.userId) return { status: "denied" };
    return {
      status: "verified",
      deadline: limit(anchor.expiresAt, result.expiresAt, result.membershipExpiresAt),
    };
  }
  if (!anchor.installationId || !candidate || anchor.kind !== "github_app")
    return { status: "denied" };
  const config = githubAppInstallationConfigSchema.parse(native.config);
  const mintFence = (send: () => void) =>
    db.transaction(async (tx) => {
      await lockedAttempt(tx, scope);
      send();
    });
  if (freshInstallationPermissions(config.capabilities, at) === null) {
    const live = await getForgeTokenMinter().getInstallation(
      Number(anchor.installationId),
      undefined,
      mintFence,
    );
    if (
      !live ||
      String(live.id) !== anchor.installationId ||
      live.targetLogin !== config.targetLogin ||
      live.targetType !== config.targetType ||
      live.suspendedAt !== null ||
      live.suspensionExplicit === false ||
      !hasPushPermissions(live.permissions)
    )
      return { status: "denied" };
  }
  const credential = await githubAppCoverageSource.issueCredential(db, candidate, {
    op: "push",
    operation: "push",
    fresh: true,
    requirePush: true,
    actor: null,
    mintFence,
  });
  const expires = credential.expiresAt?.getTime();
  if (!expires || expires <= Date.now()) return { status: "retry" };
  await db.transaction(async (tx) => {
    const { state } = await lockedAttempt(tx, scope);
    await save(tx, scope.projectId, {
      ...state,
      mint: hashTaskStatePayload([credential.envelope]),
      until: Math.min(deadline, expires),
    });
  });
  const provider = await createGitProviderForSnapshot(db, { ...endpoint, credential });
  probing();
  const proof = await provider.verifySavedApp(forgeRepoId);
  if ("denied" in proof) return refusal(proof);
  if (!proof.repoId || !proof.repoUrl) return { status: "retry" };
  if (proof.repoId !== forgeRepoId || !matchesClone(repo, proof.repoUrl, proof.gitProvider))
    return { status: "conflict" };
  return { status: "verified", deadline: Math.min(deadline, expires) };
}

async function settlePat(
  tx: Tx,
  input: UpgradeInput,
  project: typeof projects.$inferSelect,
  proof: PatProof,
  at: number,
) {
  const { accountId, projectId, pat, repo, forgeRepoId, source } = input;
  requireEvidence(pat, "missing PAT", projectId);
  const { stored, slot, config, integration } = pat;
  const { kid, bindPurpose, bindTarget, bindLabel, ciphertext, last4 } = slot;
  const [entry] = proof.coverage;
  requireEvidence(
    entry?.forgeRepoId === forgeRepoId &&
      entry.repoUrl === repo.repoUrl &&
      proof.coverage.length === 1,
    "coverage changed",
    projectId,
  );
  if (integration) {
    requireEvidence(
      config && isDeepStrictEqual(config.owner, proof.owner),
      "PAT owner changed",
      projectId,
    );
    const [updated] = await tx
      .update(accountIntegrations)
      .set({
        config: { ...config, expiresAt: proof.expiresAt, refreshSeq: config.refreshSeq + 1 },
        coverage: proof.coverage,
        lifecycleRevision: integration.lifecycleRevision + 1,
      })
      .where(
        and(
          eq(accountIntegrations.id, source.id),
          eq(accountIntegrations.accessRevision, integration.accessRevision),
          eq(accountIntegrations.lifecycleRevision, integration.lifecycleRevision),
        ),
      )
      .returning({ id: accountIntegrations.id });
    requireEvidence(updated, "PAT changed", projectId);
  } else {
    const evidence: Evidence = {
      accountId,
      projectId,
      code: [],
      current: {
        repoUrl: repo.repoUrl,
        origin: repo.origin,
        gitProvider: repo.gitProvider,
        forgeRepoId,
        verifiedAt: new Date(at).toISOString(),
        webhookId: null,
        pat: {
          slot: "project/git_token",
          secretId: slot.id,
          updatedAt: stored.secretUpdatedAt,
          sealedDigest: digest([kid, bindPurpose, bindTarget, bindLabel, ciphertext, last4]),
          owner: proof.owner,
          expiresAt: proof.expiresAt,
          membershipExpiresAt: entry.membershipExpiresAt,
          tokenRepository: true,
          tokenWrite: true,
          principalPush: true,
        },
      },
    };
    const move = await planPat(tx, evidence, false, project.gitTokenLogin, project.gitTokenEmail);
    requireEvidence(
      move && move.hookWitness.integrationId === source.id,
      "PAT move changed",
      projectId,
    );
    await move.write();
  }
  requireEvidence(
    isDeepStrictEqual(await verifiedPatCoverage(tx, accountId, source.id), proof.coverage),
    "PAT readback",
    projectId,
  );
}

async function finish(
  tx: Tx,
  receipt: UpgradeReceipt,
  project: typeof projects.$inferSelect,
  state: UpgradeState,
  input: UpgradeInput,
  result: Outcome,
  at: number,
  start: number,
) {
  const { accountId, projectId, remote, forgeRepoId } = input;
  delete state.mint;
  delete state.attempt;
  delete state.until;
  delete state.verifiedAt;
  state.status = result.status;
  if (
    result.status === "retry" &&
    (result.retryAfterMs !== undefined || input.source.kind === "github_app")
  )
    state.until = (await observerClock(tx)) + (result.retryAfterMs ?? 60_000);
  if (result.status === "verified") {
    if (result.pat) {
      await settlePat(tx, input, project, result.pat, at);
      state.moved = input.source.id;
    }
    if (remote.state === "quarantined") {
      const [attached] = await tx
        .update(projectGitRemotes)
        .set({ state: "attached", isDefault: true })
        .where(and(eq(projectGitRemotes.id, remote.id), eq(projectGitRemotes.state, "quarantined")))
        .returning({ id: projectGitRemotes.id });
      requireEvidence(attached, "attachment changed", projectId);
    }
    // Only existing proved activation can supply routing state. Never activate a pending hook.
    if (!state.hook && !state.work.length && !state.observers.length && remote.forgeAutomation) {
      const adoption = await planForgeAdoption(tx, [
        {
          accountId,
          projectId,
          code: [],
          current: {
            repoUrl: remote.repoUrl,
            gitProvider: remote.gitProvider,
            origin: remote.origin,
            forgeRepoId,
            pat: null,
            webhookId: null,
            verifiedAt: new Date(at).toISOString(),
          },
        },
      ]);
      await adoption.write();
    }
    const final = await upgradeInput(tx, project, state.moved);
    requireEvidence(
      final?.remote.state === "attached" &&
        final.remote.isDefault &&
        final.source.id === input.source.id &&
        (!result.pat || isDeepStrictEqual(final.pat?.stored, input.pat?.stored)),
      "settlement changed",
      projectId,
    );
    state.source = final.source;
    state.until = result.deadline;
    state.verifiedAt = at;
    await creditConnection(tx, receipt, projectId, input.source, state);
  }
  await save(tx, projectId, state);
  const now = await observerClock(tx);
  if (result.status === "verified")
    requireEvidence(
      now >= at &&
        now < result.deadline &&
        now < at + GIT_PAT_PROOF_TTL_MS &&
        performance.now() - start < GIT_PAT_PROOF_TTL_MS,
      "proof expired",
      projectId,
    );
  return state;
}

const remedy = {
  pending: "Waiting for a matched runtime; retry is automatic.",
  unavailable:
    "Missing original authority. Restore matching configuration or keep this connection disabled.",
  checking: "Verification in progress; interrupted checks retry automatically.",
  verified: "Connection verified. Separate release holds remain.",
  changed: "Original authority changed. Restore the matching configuration before retry.",
  denied: "Access denied. Check the original grant; dependent work remains disabled.",
  conflict: "Repository identity conflicts. Keep this connection disabled.",
  retry: "Verification incomplete. Check runtime and provider availability; retry is automatic.",
};
const last = new Map<string, string>();
function report(id: string, state: UpgradeState, status = state.status) {
  const message = `${remedy[status]} Holds: tasks=${state.tasks.length}, work=${state.work.length}, hook=${state.hook}, signing=${state.signing.length}, observers=${state.observers.length}.`;
  if (last.get(id) !== message) console.info("[git-upgrade]", JSON.stringify(id), message);
  last.set(id, message);
}

// A separate idle session identifies a live reply holder across journal
// reconnects. Total isolation through drain is indistinguishable from a crash.
const witnessName = (attempt: string) => "unc-git-read-" + attempt;
async function callerPresent(tx: Tx, attempt: string) {
  const { rows } = await tx.execute(sql`select 1 from pg_stat_activity where
    datname=current_database() and application_name=${witnessName(attempt)}`);
  return rows.length > 0;
}

async function journal(
  db: AppDb,
  receipt: UpgradeReceipt,
  scope: UpgradeScope,
  at: number,
  result: Outcome,
) {
  const terminal = result.status === "conflict" || result.status === "denied";
  const write = () =>
    db.transaction(async (tx) => {
      await serializeUpgrade(tx);
      const c = await checkpoint(tx, receipt);
      const owner = c.owners.find((o) => o.id === scope.projectId);
      if (!owner || owner.accountId !== scope.accountId || owner.original?.kind !== scope.source)
        return;
      const pending = owner.connection;
      if (pending?.reply?.status === "conflict" || pending?.reply?.status === "denied") return;
      if (terminal) {
        // The run and original owner survive the authorized project PAT move.
        owner.connection = {
          attempt: scope.attempt,
          at,
          drain: at + GIT_PAT_PROOF_TTL_MS + 60_000,
          reply: result,
        };
      } else {
        if (pending?.attempt !== scope.attempt || pending.reply) return;
        pending.reply = result;
      }
      c.signing = null;
      await saveCheckpoint(tx, c);
    });
  for (let pause = 25; ; pause = Math.min(1000, pause * 2)) {
    try {
      await write();
      return;
    } catch (error) {
      if (!terminal) throw error;
      await delay(pause);
    }
  }
}

async function readConnection(
  db: AppDb,
  receipt: UpgradeReceipt,
  scope: UpgradeScope,
  input: UpgradeInput,
  start: number,
  at: number,
) {
  if (!(db.$client instanceof Pool)) throw new Error("PostgreSQL required for Git upgrade");
  const witness = new Client(db.$client.options);
  witness.on("error", () => undefined);
  try {
    await witness.connect();
    await witness.query("select set_config('application_name',$1,false)", [
      witnessName(scope.attempt),
    ]);
    await db.transaction(async (tx) => {
      await serializeUpgrade(tx);
      const c = await checkpoint(tx, receipt);
      const pending = c.owners.find((o) => o.id === scope.projectId)?.connection;
      requireEvidence(
        pending?.attempt === scope.attempt &&
          !pending.reply &&
          (await callerPresent(tx, scope.attempt)),
        "read changed",
        scope.projectId,
      );
    });
    let probing = false;
    const result = await withMaintenanceRead(scope, () =>
      observe(db, input, scope, start, at, () => {
        probing = true;
      }),
    ).catch((error: Error): Outcome | undefined => {
      if (error instanceof GitProviderError && error.errorClass === "rate_limited")
        return { status: "retry", retryAfterMs: 60_000 };
      if (error instanceof GithubAppApiError && error.retryAfterMs !== null)
        return { status: "retry", retryAfterMs: error.retryAfterMs };
      const status =
        error instanceof GithubAppApiError
          ? error.status
          : error instanceof GitProviderError
            ? error.statusCode
            : null;
      if ([401, 403, 404, 422].includes(status ?? 0)) return { status: "denied" };
      if (
        !probing ||
        error instanceof UnsentDispatchContentionError ||
        (error instanceof RuntimeRequiredError && error.mutationUnsent) ||
        (error instanceof GitProviderError && !error.wireProvider && error.mutationUnsent)
      )
        return { status: "retry" };
      // An uncertain send stays reserved through the full drain.
      return undefined;
    });
    if (result)
      await journal(
        db,
        receipt,
        scope,
        at,
        result.status === "verified" && performance.now() - start >= GIT_PAT_PROOF_TTL_MS
          ? { status: "retry" }
          : result,
      );
  } finally {
    await witness.end();
  }
}

async function verifyOne(
  db: AppDb,
  receipt: UpgradeReceipt,
  id: string,
  accountId: string,
  ready: boolean,
  renew: boolean,
) {
  const start = performance.now();
  const advance = (settleOnly: boolean) =>
    db.transaction(async (tx) => {
      await serializeUpgrade(tx);
      const c = await checkpoint(tx, receipt);
      const project = await lockUpgradeOwner(tx, accountId, id, receipt.issuer);
      const state = project.gitUpgrade;
      if (
        !state?.source ||
        state.run !== receipt.run ||
        state.status === "conflict" ||
        state.status === "denied"
      )
        return;
      const at = await observerClock(tx);
      const owner = c.owners.find((o) => o.id === id);
      requireEvidence(owner?.accountId === accountId, "missing owner", id);
      const pending = owner.connection;
      if (pending?.reply) {
        const current = await upgradeInput(tx, project, state.moved);
        requireEvidence(
          current && isDeepStrictEqual(current.source, state.source),
          "connection changed",
          id,
        );
        await checkConnectionOwner(tx, owner, current, state);
        const result = pending.reply;
        // Negative evidence is tied to the frozen owner, not to the credit window.
        const currentAttempt = state.status === "checking" && state.attempt === pending.attempt;
        if (result.status === "verified" || result.status === "retry")
          requireEvidence(currentAttempt, "attempt changed", id);
        const fresh =
          result.status !== "verified" ||
          (at >= pending.at &&
            state.until &&
            at < state.until &&
            at < result.deadline &&
            at < pending.at + GIT_PAT_PROOF_TTL_MS &&
            !!result.pat === !!current.pat);
        delete owner.connection;
        await saveCheckpoint(tx, c);
        const settled = await finish(
          tx,
          receipt,
          project,
          state,
          current,
          fresh ? result : { status: "retry" },
          pending.at,
          start,
        );
        return { settled };
      }
      if (settleOnly) return;
      if (pending) {
        if (pending.drain > at || (await callerPresent(tx, pending.attempt))) return;
        delete owner.connection;
        owner.lost = true;
        await saveCheckpoint(tx, c);
      }
      if (
        !pending &&
        (state.status === "checking" || state.status === "retry") &&
        state.until &&
        // Do not reclaim while a final 20s read can still deliver a
        // contradiction via the authenticated ACK waiter. No credit extension.
        state.until + (state.status === "checking" ? 60_000 : 0) > at
      )
        return;
      const input = await upgradeInput(tx, project, state.moved);
      if (!input || !isDeepStrictEqual(input.source, state.source)) {
        if (state.status === "changed") return;
        state.status = "changed";
        delete state.mint;
        delete state.verifiedAt;
        delete state.until;
        delete state.attempt;
        await save(tx, id, state);
        report(id, state);
        return;
      }
      if (
        state.status === "verified" &&
        state.verifiedAt &&
        at >= state.verifiedAt &&
        state.until &&
        state.until > at &&
        (!renew || !ready || !!c.signing)
      )
        return;
      c.signing = null;
      delete state.attempt;
      delete state.mint;
      delete state.verifiedAt;
      delete state.until;
      if (!ready) {
        await saveCheckpoint(tx, c);
        if (state.status !== "pending") await save(tx, id, { ...state, status: "pending" });
        report(id, state, "pending");
        return;
      }
      const scope: UpgradeScope = {
        kind: "upgrade",
        accountId,
        projectId: id,
        runId: receipt.run,
        attempt: randomUUID(),
        source: input.source.kind,
        repoUrl: input.repo.repoUrl,
        forgeRepoId: input.forgeRepoId,
      };
      requireEvidence(isDeepStrictEqual(owner.current, input.source), "connection changed", id);
      owner.connection = { attempt: scope.attempt, at, drain: at + GIT_PAT_PROOF_TTL_MS + 60_000 };
      await saveCheckpoint(tx, c);
      await save(tx, id, {
        ...state,
        status: "checking",
        attempt: scope.attempt,
        until: at + GIT_PAT_PROOF_TTL_MS,
      });
      return { input, scope, at };
    });
  const claim = await advance(false);
  if (!claim) return;
  if (claim.settled) {
    report(id, claim.settled);
    return;
  }
  const { input, scope, at } = claim;
  await withUpgradeRead(db, receipt, at + GIT_PAT_PROOF_TTL_MS, () =>
    readConnection(db, receipt, scope, input, start, at),
  );
  const replay = await advance(true);
  if (replay?.settled) report(id, replay.settled);
}

let reportedRun: string | undefined;
export async function verifyUpgradeConnections(db: AppDb, renew = false) {
  const receipt = await checkUpgrade(db);
  if (!receipt.converted || receipt.run !== upgradeRun()) return;
  if (reportedRun !== receipt.run) {
    if (receipt.work.length || receipt.observers.length)
      console.info(
        "[git-upgrade]",
        `Release holds: unassigned work=${receipt.work.length}, observer duties (total)=${receipt.observers.length}. Keep dependent operations disabled.`,
      );
    reportedRun = receipt.run;
  }
  const ready = readyRuntimeSessions(receipt.run).length > 0;
  const rows = await db
    .select({ id: projects.id, accountId: projects.accountId, state: projects.gitUpgrade })
    .from(projects)
    .where(sql`${projects.gitUpgrade} is not null`);
  rows.sort((a, b) => (a.state?.until ?? 0) - (b.state?.until ?? 0));
  await boundedReads(rows, async ({ id, accountId, state }) => {
    if (!state) return;
    if (!state.source || state.status === "denied" || state.status === "conflict") {
      report(id, state);
      return;
    }
    try {
      await verifyOne(db, receipt, id, accountId, ready, renew);
      if (!last.has(id)) report(id, state);
    } catch {
      report(id, state, "retry");
    }
  });
}

async function startupPass(db: AppDb) {
  const receipt = await checkUpgrade(db);
  if (!receipt.converted || receipt.run !== upgradeRun()) return;
  const phase = await db.transaction(async (tx) => {
    await serializeUpgrade(tx);
    const c = await checkpoint(tx, receipt);
    const at = await observerClock(tx);
    const pass = c.signing;
    if (pass && pass.until > at) {
      if (pass.complete === null) return { wait: 15000 };
      const due = Math.min(pass.until, Math.max(pass.complete + 5000, pass.until - 30000));
      if (at < due) return { wait: due - at };
    }
    if (pass) {
      c.signing = null;
      await saveCheckpoint(tx, c);
    }
    const holds = await tx
      .select({ state: projects.gitUpgrade })
      .from(projects)
      .where(sql`${projects.gitUpgrade} is not null`);
    const expiring =
      holds.some(
        ({ state }) => state?.status === "verified" && state.until && state.until <= at + 30000,
      ) || c.scans.some((s) => s.proof && s.proof.until <= at + 30000);
    return {
      renew: !!pass || expiring,
      ids: c.scans.sort((a, b) => (a.proof?.until ?? 0) - (b.proof?.until ?? 0)).map((s) => s.id),
    };
  });
  if (phase.wait !== undefined) return phase.wait;
  await verifyUpgradeConnections(db, phase.renew);
  if (
    !readyRuntimeSessions(receipt.run).length &&
    (receipt.observers.length || receipt.projects.length)
  )
    return;
  await boundedReads(phase.ids, async (id) => {
    try {
      await scanObserver(db, id, phase.renew);
    } catch {
      console.warn("[git-upgrade] Observer unavailable; held for retry.");
    }
  });
  const delay = await signUpgrade(db);
  if (delay === null)
    console.warn(
      "[git-upgrade] Observer or signing evidence incomplete; operations remain disabled.",
    );
  return delay;
}

export function startUpgradeVerification(db: AppDb) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    let delay: number | null | undefined;
    try {
      delay = await startupPass(db);
    } catch (error) {
      console.warn(
        error instanceof BackfillBlock
          ? "[git-upgrade] Original access or signing evidence incomplete; operations remain disabled."
          : "[git-upgrade] Check the matched database and issuer; verification will retry.",
      );
    }
    if (!stopped) {
      timer = setTimeout(() => void tick(), Math.max(1000, Math.min(delay ?? 15000, 15000)));
      timer.unref();
    }
  };
  const initial = tick();
  return Object.assign(
    () => {
      stopped = true;
      clearTimeout(timer);
    },
    { initial },
  );
}
