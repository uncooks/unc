import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { normalizeBranchName } from "@/lib/git-ref";
import type { AppDb } from "@/server/db/client";
import { projects } from "@/server/db/schema";
import { hashTaskStatePayload as hash } from "@/server/task-state/payload-hash";
import { upgradeRun, withMaintenanceRead } from "../runtime/maintenance";
import type { RuntimeCommandBody } from "../runtime/protocol";
import { requireEvidence, type Tx } from "./backfill-evidence";
import {
  boundedReads,
  saveCheckpoint,
  withUpgradeRead,
  type SigningFact,
} from "./upgrade-checkpoint";
import { assertScanSend, dutyScope, lockedEvidence, type AutomaticScope } from "./upgrade-observe";
import type { UpgradeReceipt, UpgradeState } from "./upgrade-state";
import { upgradeInput } from "./upgrade-source";
import { observerClock } from "./observer-inventory";
import { GIT_PAT_PROOF_TTL_MS } from "./pat-verification";
import { upgradeCandidates, type RemoteSelection } from "./remote-connection";
import { createGitProviderForSnapshot } from "./provider";
import { githubAppCoverageSource } from "./github-app/coverage-source";
import type { ResolvedGitCredential } from "./credentials";

interface BootInput {
  baseline: UpgradeReceipt;
  holds: readonly { id: string; git_upgrade: UpgradeState }[];
}
interface Target {
  key: string;
  remoteId: string;
  accountId: string;
  projectId: string;
  branch: string;
  forgeRepoId: string;
  stamp: string;
  selection: RemoteSelection;
}
function ensure(ok: Parameters<typeof requireEvidence>[0]): asserts ok {
  requireEvidence(ok, "incomplete clearance", "database");
}

// The worklist is always reconstructed from the protected originals. Current
// rules can corroborate an outcome, never remove an obligation.
async function evidence(tx: Tx, input?: BootInput) {
  const { base, c, live } = await lockedEvidence(tx);
  ensure(base.converted && (!input || hash(input.baseline) === c.baseline));
  await tx.execute(
    sql`lock table projects,remote_branch_rules,project_branch_rules in share mode nowait`,
  );
  const rows = await tx
    .select()
    .from(projects)
    .where(sql`${projects.gitUpgrade} is not null`)
    .orderBy(projects.id);
  const holds = rows.map(({ id, gitUpgrade }) => ({ id, git_upgrade: gitUpgrade }));
  ensure(!input || hash(holds) === hash(input.holds));
  const now = await observerClock(tx);
  let until = now + GIT_PAT_PROOF_TTL_MS;
  const targets: Target[] = [];
  for (const scan of c.scans) {
    const proof = scan.proof;
    ensure(
      proof &&
        proof.scope === dutyScope(c, scan.id) &&
        !scan.unknown.length &&
        !scan.conflicts.length &&
        proof.at <= now &&
        now < proof.until &&
        proof.until <= proof.at + GIT_PAT_PROOF_TTL_MS,
    );
    for (const u of c.inventory.uses.filter((u) => u.id === scan.id))
      ensure(u.valid && proof.seen.includes(u.route));
    until = Math.min(until, proof.until);
  }
  ensure(live.attachments.every((r) => !r.marker));
  ensure(!live.observers.some((o) => o.provider === "github_app") || base.issuer);
  ensure(c.inventory.uses.every((u) => u.valid && c.scans.some((s) => s.id === u.id)));
  const signed = rows.flatMap(
    (row) =>
      row.gitUpgrade?.signing
        .filter((r) => r.requires_signed_commits === true)
        .map((rule) => ({ row, rule })) ?? [],
  );
  const routes = signed.map(({ row, rule }) => {
    // A scalar rule has no authenticated historical repository ID.
    const route = live.attachments.find(
      (r) =>
        r.id === rule.remote_id &&
        r.projectId === row.id &&
        r.accountId === row.accountId &&
        r.forgeRepoId === rule.forge_repo_id,
    );
    ensure(route && rule.project_id === row.id && !row.canvasDeletionStartedAt);
    return route;
  });
  if (routes.length) {
    const attached = await tx.execute<{ id: string }>(
      sql`select id from project_git_remotes where state='attached' and id=any(${sql.param(routes.map((r) => r.id))}::text[])`,
    );
    ensure(routes.every((route) => attached.rows.some((r) => r.id === route.id)));
  }
  const selections = await upgradeCandidates(tx, routes);
  for (const [index, { rule }] of signed.entries()) {
    const route = routes[index];
    const selection = selections[index]?.selected;
    const branch = rule.branch;
    ensure(route && selection && typeof branch === "string" && typeof rule.checked_at === "string");
    const valid = normalizeBranchName(branch);
    ensure(valid.ok && valid.value === branch);
    const { id: remoteId, projectId, accountId, forgeRepoId } = route;
    const id = selection.anchor.integrationId;
    ensure(
      forgeRepoId &&
        c.inventory.authorities.some((a) => a.route === remoteId && a.integration === id) &&
        (c.scans.some((s) => s.id === id) ||
          c.owners.some((o) => o.id === projectId && o.original?.id === id && o.moved)),
    );
    const key = hash([route, branch, rule.checked_at, selection.anchor.integrationId]);
    targets.push({
      key,
      remoteId,
      projectId,
      accountId,
      branch,
      forgeRepoId,
      stamp: rule.checked_at,
      selection,
    });
  }
  for (const [index, row] of rows.entries()) {
    const o = c.owners[index];
    const state = row.gitUpgrade;
    ensure(
      state &&
        o &&
        o.accountId === row.accountId &&
        o.id === row.id &&
        !o.connection &&
        !o.lost &&
        o.custody !== "unresolved" &&
        hash(o.current) === hash(state.source),
    );
    if (!o.original) {
      ensure(!row.repoUrl && !state.moved && !state.source);
      continue;
    }
    ensure(
      state.status === "verified" &&
        state.verifiedAt &&
        state.verifiedAt <= now &&
        state.until &&
        state.until > now &&
        state.until <= state.verifiedAt + GIT_PAT_PROOF_TTL_MS &&
        state.source?.id === o.original.id &&
        state.source.kind === o.original.kind,
    );
    const current = await upgradeInput(tx, row, state.moved);
    ensure(
      current?.remote.state === "attached" &&
        current.remote.isDefault &&
        hash(current.source) === hash(o.current),
    );
    if (o.original.kind === "project_pat") ensure(o.moved && state.moved === o.original.id);
    else
      ensure(
        !state.moved &&
          c.scans.some((s) => s.id === o.original?.id) &&
          c.inventory.uses.some((u) => u.route === current.remote.id && u.id === o.original?.id),
      );
    until = Math.min(until, state.until);
  }
  const scope = hash([
    c.baseline,
    c.inventory,
    c.owners,
    c.scans,
    holds,
    targets.map((t) => t.key),
  ]);
  return { c, targets, scope, until, now, base };
}

type SigningScope = Extract<AutomaticScope, { kind: "signing" }>;
async function active(tx: Tx, scope: SigningScope) {
  const { c, targets, scope: binding, now } = await evidence(tx);
  const pass = c.signing;
  const t = targets.find((t) => t.remoteId === scope.remoteId && t.branch === scope.branch);
  ensure(
    t &&
      scope.accountId === t.accountId &&
      scope.forgeRepoId === t.forgeRepoId &&
      c.run === scope.runId &&
      pass &&
      pass.attempt === scope.automatic &&
      !pass.complete &&
      pass.scope === binding &&
      pass.at <= now &&
      pass.until > (await observerClock(tx)) &&
      !pass.facts.some((f) => f.key === t.key),
  );
  return { c, pass, t };
}

export async function assertClearanceDispatch(
  tx: Tx,
  scope: AutomaticScope,
  command?: RuntimeCommandBody,
) {
  ensure(
    scope.automatic &&
      scope.runId === upgradeRun() &&
      command?.type === "ProviderOp" &&
      command.upgradeRead,
  );
  if (scope.kind === "observer") return assertScanSend(tx, scope, command);
  const { t, pass } = await active(tx, scope);
  const { anchor, envelope } = t.selection;
  ensure(
    command.provider === anchor.provider &&
      command.repoUrl === anchor.repoUrl &&
      command.op.type === "branch_rules" &&
      command.op.branch === scope.branch &&
      command.op.expectedRepositoryId === t.forgeRepoId &&
      (envelope
        ? hash(envelope) === hash(command.token)
        : pass.mint.some((m) => m.key === t.key && m.token === hash(command.token))),
  );
  return pass.until;
}

async function signingCredential(
  db: AppDb,
  t: Target,
  scope: SigningScope,
): Promise<ResolvedGitCredential> {
  const { anchor, candidate, envelope } = t.selection;
  if (anchor.kind === "github_app") {
    ensure(candidate);
    const credential = await githubAppCoverageSource.issueCredential(db, candidate, {
      actor: null,
      op: "provider_read",
      operation: "branch_rules",
      fresh: true,
      mintFence: (send) =>
        db.transaction(async (tx) => {
          await active(tx, scope);
          send();
        }),
    });
    const expiry = credential.expiresAt?.getTime();
    ensure(expiry);
    await db.transaction(async (tx) => {
      const { c, pass } = await active(tx, scope);
      ensure(expiry > (await observerClock(tx)));
      pass.until = Math.min(pass.until, expiry);
      pass.mint.push({ key: t.key, token: hash(credential.envelope) });
      await saveCheckpoint(tx, c);
    });
    return credential;
  }
  ensure(envelope);
  return {
    envelope,
    authScheme: anchor.provider === "github" ? "github_token" : "gitlab_private_token",
    principal: anchor.kind,
    authority: null,
    coverageFence: null,
    expiresAt: anchor.expiresAt ? new Date(anchor.expiresAt) : null,
  };
}

async function probe(db: AppDb, t: Target, runId: string, automatic: string) {
  const { accountId, projectId, remoteId, forgeRepoId, branch, key } = t;
  const scope: SigningScope = {
    kind: "signing",
    accountId,
    remoteId,
    forgeRepoId,
    branch,
    runId,
    automatic,
  };
  const { anchor } = t.selection;
  const { requiresSignedCommits: required } = await withMaintenanceRead(scope, async () => {
    const credential = await signingCredential(db, t, scope);
    const provider = await createGitProviderForSnapshot(db, {
      accountId,
      forgeRepoId,
      repoUrl: anchor.repoUrl,
      provider: anchor.provider,
      actor: null,
      credential,
    });
    return provider.branchRules(branch);
  });
  ensure(typeof required === "boolean");
  await db.transaction(async (tx) => {
    const { c, pass } = await active(tx, scope);
    const previous = c.facts.find((f) => f.key === key);
    const {
      rows: [row],
    } = await tx.execute<{ stamp: string }>(sql`
    update remote_branch_rules set requires_signed_commits=${required},read_error=null,
    checked_at=greatest(clock_timestamp(),checked_at+interval '1 microsecond')
    where remote_id=${remoteId} and project_id=${projectId} and forge_repo_id=${forgeRepoId} and branch=${branch}
    and requires_signed_commits=${previous?.required ?? true} and checked_at=${previous?.stamp ?? t.stamp}::timestamptz
    returning checked_at::text stamp`);
    ensure(row && pass.until > (await observerClock(tx)));
    const fact = { key, stamp: row.stamp, required };
    c.facts = c.facts.filter((f) => f.key !== key);
    c.facts.push(fact);
    pass.facts.push(fact);
    await saveCheckpoint(tx, c);
  });
}

async function exact(tx: Tx, targets: Target[], facts: SigningFact[]) {
  ensure(facts.length === targets.length);
  for (const t of targets) {
    const fact = facts.find((f) => f.key === t.key);
    ensure(fact);
    const { rows } = await tx.execute(sql`select 1 from remote_branch_rules where
    project_id=${t.projectId} and remote_id=${t.remoteId} and forge_repo_id=${t.forgeRepoId} and branch=${t.branch}
    and checked_at=${fact.stamp}::timestamptz and checked_at>${t.stamp}::timestamptz and requires_signed_commits=${fact.required}`);
    ensure(rows.length === 1);
  }
}

export async function signUpgrade(db: AppDb) {
  const job = await db.transaction(async (tx) => {
    const { c, scope, until, targets, now, base } = await evidence(tx);
    ensure(c.run === upgradeRun() && now < until);
    if (c.signing && c.signing.until > now) return;
    const attempt = randomUUID();
    c.signing = { attempt, scope, at: now, until, facts: [], complete: null, mint: [] };
    await saveCheckpoint(tx, c);
    return { targets, attempt, base, until };
  });
  if (!job) return null;
  await boundedReads(job.targets, async (t) => {
    try {
      await withUpgradeRead(db, job.base, job.until, () => probe(db, t, job.base.run, job.attempt));
    } catch {
      console.warn("[git-upgrade] Signing read incomplete; retaining branch policy.");
    }
  });
  return db.transaction(async (tx) => {
    const { c, scope, targets } = await evidence(tx);
    const pass = c.signing;
    if (!pass || pass.attempt !== job.attempt || pass.scope !== scope) return null;
    if (pass.facts.length !== targets.length) {
      c.signing = null;
      await saveCheckpoint(tx, c);
      return null;
    }
    await exact(tx, targets, pass.facts);
    pass.complete = await observerClock(tx);
    ensure(pass.complete < pass.until);
    pass.mint = [];
    await saveCheckpoint(tx, c);
    if (c.pending.length) return null;
    console.info(
      "[git-upgrade] Repository observation and signing complete; release checks remain.",
    );
    return Math.max(5000, pass.until - pass.complete - 30000);
  });
}

/** One participant only. Boot must check the other holds and recheck the
 * minimum deadline immediately before returning its composite digest. */
export async function verifyUpgradeClearance(tx: Tx, input: BootInput) {
  return tx
    .transaction(async (tx) => {
      const { c, targets, scope, now, until } = await evidence(tx, input);
      const pass = c.signing;
      ensure(
        !c.pending.length &&
          !c.reads.some((r) => r.drain > now) &&
          pass &&
          pass.complete !== null &&
          pass.scope === scope &&
          pass.at <= pass.complete &&
          pass.complete <= now &&
          pass.until <= until &&
          pass.until <= pass.at + GIT_PAT_PROOF_TTL_MS &&
          pass.facts.length === c.facts.length &&
          pass.facts.every((f) => c.facts.some((live) => hash(f) === hash(live))),
      );
      await exact(tx, targets, pass.facts);
      if (await clearanceCurrent(tx, pass.until)) return { until: pass.until };
      return null;
    })
    .catch(() => null);
}
export async function clearanceCurrent(tx: Tx, until: number) {
  return Number.isFinite(until) && (await observerClock(tx)) < until;
}
