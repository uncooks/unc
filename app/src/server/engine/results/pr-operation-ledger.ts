import { randomUUID } from "node:crypto";
import { or, inArray } from "drizzle-orm";
import { artifacts } from "@/server/db/schema";
import { authorizesPrArtifactRepository } from "../pr-artifact-repository";
import { PINNED_PR_PREFIX, pinnedKey, legacyGitlabHost } from "./pinned-pr-key";
import {
  lockPinnedPublication,
  PinnedGoalOwnerRefusal,
  operationForCall,
  type PinnedFence,
} from "./pinned-publication-fence";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { GitProviderError, GitProviderRateLimitedError } from "@/server/git/errors";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { ProviderDispatchLeaseExpired } from "@/server/db/provider-dispatch-contract";
import type { AppDb } from "@/server/db/client";
import type { PullRequestOperationEvidence } from "@/server/db/json-types";
import { forgeSelfOperations, gitPushRequests, tasks, taskStates } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { CreatePullRequestResult, PullRequestStatus } from "@/server/git/schemas";
import type { GitProvider } from "@/server/git/provider-types";
import type { Tx } from "@/server/task-state/tx";
import { fencePublicationFence, type PreparedPublicationFence } from "./publication-fence";
import { armLatePrCleanup } from "./pr-cleanup";

export type PrOperation = typeof forgeSelfOperations.$inferSelect;
type RequestIdentity = NonNullable<PullRequestOperationEvidence["request"]>;
const PROVIDER_CALL_MS = 20_000;

export function isPrMutationKnownUnsent(error: object): boolean {
  return (
    error instanceof UnsentDispatchContentionError ||
    error instanceof ProviderDispatchLeaseExpired ||
    error instanceof GitProviderRateLimitedError ||
    (error instanceof RuntimeRequiredError && error.mutationUnsent) ||
    (error instanceof GitProviderError &&
      (error.mutationUnsent || [400, 401, 403, 404, 405].includes(error.statusCode ?? 0)))
  );
}

export function taskRepositoryPullRequest(
  status: Pick<PullRequestStatus, "sourceRepositoryId" | "targetRepositoryId">,
  repositoryId: string,
): boolean {
  return status.sourceRepositoryId === repositoryId && status.targetRepositoryId === repositoryId;
}

export function prRequestIdentity(
  request: CreatePullRequestResult,
  repositoryId: string,
): RequestIdentity | null {
  if (!taskRepositoryPullRequest(request, repositoryId)) return null;
  return {
    id: request.id,
    number: request.number,
    url: request.webUrl,
    sourceRepositoryId: repositoryId,
    targetRepositoryId: repositoryId,
  };
}

/** A create acknowledgement without fork evidence must be corroborated by an exact GET. */
export async function verifyCreatedPullRequest(
  provider: Pick<GitProvider, "getPullRequestStatus">,
  created: CreatePullRequestResult,
  repositoryId: string,
  headBranch: string,
  baseBranch: string,
): Promise<CreatePullRequestResult> {
  if (taskRepositoryPullRequest(created, repositoryId)) return created;
  const live = await provider.getPullRequestStatus({ number: created.number });
  if (
    live.id !== created.id ||
    live.number !== created.number ||
    live.headBranch !== headBranch ||
    live.targetBranch !== baseBranch ||
    !taskRepositoryPullRequest(live, repositoryId)
  )
    throw new Error("Created pull request repository identity could not be verified");
  return { ...live, headSha: created.headSha };
}

interface PrOwner {
  taskId: string;
  cycle: number;
  ownerKey: string;
  pushRequestId?: string;
  prepared: PreparedPublicationFence;
  headBranch: string;
  baseBranch: string;
  headSha: string;
}

export async function lockPrTask(tx: Tx, taskId: string) {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
  if (!task) return null;
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("update");
  return state ? { task, state } : null;
}

async function ownsSucceededPush(tx: Tx, input: PrOwner): Promise<boolean> {
  if (!input.pushRequestId) return true;
  const [push] = await tx
    .select()
    .from(gitPushRequests)
    .where(eq(gitPushRequests.id, input.pushRequestId));
  return (
    push?.state === "succeeded" &&
    push.taskId === input.taskId &&
    push.projectId === input.prepared.projectId &&
    push.gitProvider === input.prepared.repository.provider &&
    push.repoUrl === input.prepared.repository.repoUrl &&
    push.forgeRepoId === input.prepared.repository.forgeRepoId &&
    push.branch === input.headBranch &&
    push.headSha === input.headSha
  );
}

function evidence(input: PrOwner, at: Date): PullRequestOperationEvidence {
  return {
    projectId: input.prepared.projectId,
    cycle: input.cycle,
    repoUrl: input.prepared.repository.repoUrl,
    headBranch: input.headBranch,
    baseBranch: input.baseBranch,
    deadlineAt: new Date(at.getTime() + PROVIDER_CALL_MS).toISOString(),
  };
}

function operationValues(input: PrOwner) {
  return {
    taskId: input.taskId,
    ownerKey: input.ownerKey,
    accountId: input.prepared.resolution.accountId,
    provider: input.prepared.repository.provider,
    host: input.prepared.repository.host,
    repoId: input.prepared.repository.forgeRepoId,
    target: input.headBranch,
    sha: input.headSha,
  };
}

/** Same task/state lock as terminal arming; the committed row precedes external IO. */
export async function admitPrCreate(
  tx: Tx,
  input: PrOwner,
  stillOwned: (tx: Tx) => Promise<boolean>,
): Promise<PrOperation | null> {
  await fencePublicationFence(tx, input.prepared);
  const locked = await lockPrTask(tx, input.taskId);
  if (
    !locked ||
    locked.task.codeTarget ||
    locked.state.phase === "closed" ||
    locked.state.cycle !== input.cycle ||
    !(await ownsSucceededPush(tx, input)) ||
    !(await stillOwned(tx))
  )
    return null;
  const [prior] = await tx
    .select()
    .from(forgeSelfOperations)
    .where(
      and(
        eq(forgeSelfOperations.taskId, input.taskId),
        eq(forgeSelfOperations.kind, "pr_open"),
        eq(forgeSelfOperations.ownerKey, input.ownerKey),
      ),
    );
  if (prior && !prior.prEvidence?.knownUnsent) {
    throw new Error("Pull request create is awaiting reconciliation");
  }
  const at = new Date();
  const values = {
    ...operationValues(input),
    kind: "pr_open" as const,
    dispatchedAt: at,
    prEvidence: evidence(input, at),
  };
  const [row] = prior
    ? await tx
        .update(forgeSelfOperations)
        .set(values)
        .where(eq(forgeSelfOperations.id, prior.id))
        .returning()
    : await tx.insert(forgeSelfOperations).values(values).returning();
  if (!row) throw new Error("Pull request create admission missing");
  return row;
}

/** A lost response is intentionally unresolved; only certified unsent/definitive refusals release it. */
export async function markPrCreateUnsent(db: AppDb, operation: PrOperation): Promise<void> {
  if (!operation.prEvidence) return;
  const prior = operation.prEvidence;
  await db.transaction(async (tx) => {
    if (!operation.taskId || !(await lockPrTask(tx, operation.taskId))) return;
    await tx
      .update(forgeSelfOperations)
      .set({
        prEvidence: { ...prior, knownUnsent: true, completedAt: new Date().toISOString() },
      })
      .where(
        and(
          eq(forgeSelfOperations.id, operation.id),
          eq(forgeSelfOperations.dispatchedAt, operation.dispatchedAt),
          sql`${forgeSelfOperations.prEvidence}->'request' IS NULL`,
        ),
      );
  });
}

/** Positive provider evidence settles even when the publisher's original owner lost to cancellation. */
export async function recordCreatedPr(
  db: AppDb,
  operation: PrOperation,
  created: CreatePullRequestResult,
): Promise<void> {
  if (!operation.taskId || !operation.prEvidence) return;
  const taskId = operation.taskId;
  const request = prRequestIdentity(created, operation.repoId);
  if (!request) throw new Error("Pull request source/target repository does not match");
  await db.transaction(async (tx) => {
    const locked = await lockPrTask(tx, taskId);
    if (!locked) return;
    const [current] = await tx
      .select()
      .from(forgeSelfOperations)
      .where(eq(forgeSelfOperations.id, operation.id));
    if (!current?.prEvidence || current.dispatchedAt.getTime() !== operation.dispatchedAt.getTime())
      return;
    const [settled] = await tx
      .update(forgeSelfOperations)
      .set({
        prEvidence: { ...current.prEvidence, request, completedAt: new Date().toISOString() },
      })
      .where(eq(forgeSelfOperations.id, operation.id))
      .returning();
    if (settled) await armLatePrCleanup(tx, locked, settled);
  });
}

export async function recordAdoptedPr(
  db: AppDb,
  input: PrOwner,
  status: PullRequestStatus,
  stillOwned: (tx: Tx) => Promise<boolean>,
): Promise<boolean> {
  const request = prRequestIdentity(status, input.prepared.repository.forgeRepoId);
  if (
    !request ||
    status.headBranch !== input.headBranch ||
    status.targetBranch !== input.baseBranch
  )
    return false;
  return db.transaction(async (tx) => {
    await fencePublicationFence(tx, input.prepared);
    const locked = await lockPrTask(tx, input.taskId);
    if (
      !locked ||
      locked.task.codeTarget ||
      locked.state.cycle !== input.cycle ||
      !(await ownsSucceededPush(tx, input))
    )
      return false;
    if (locked.state.phase !== "closed" && !(await stillOwned(tx))) return false;
    const at = new Date();
    // Resolve any create witness for this same producer before recording adoption.
    const [pending] = await tx
      .select()
      .from(forgeSelfOperations)
      .where(
        and(
          eq(forgeSelfOperations.taskId, input.taskId),
          eq(forgeSelfOperations.ownerKey, input.ownerKey),
          eq(forgeSelfOperations.kind, "pr_open"),
          isNotNull(forgeSelfOperations.prEvidence),
        ),
      );
    let settled: PrOperation | undefined;
    if (
      pending?.prEvidence &&
      !pending.prEvidence.knownUnsent &&
      pending.repoId === input.prepared.repository.forgeRepoId &&
      pending.prEvidence.headBranch === input.headBranch &&
      pending.prEvidence.baseBranch === input.baseBranch &&
      pending.sha?.toLowerCase() === status.headSha.toLowerCase() &&
      (!pending.prEvidence.request || pending.prEvidence.request.id === request.id)
    ) {
      [settled] = await tx
        .update(forgeSelfOperations)
        .set({
          prEvidence: { ...pending.prEvidence, request, completedAt: at.toISOString() },
        })
        .where(eq(forgeSelfOperations.id, pending.id))
        .returning();
    } else {
      [settled] = await tx
        .insert(forgeSelfOperations)
        .values({
          ...operationValues(input),
          kind: "pr_adopt",
          // Distinct observations by the same producer cannot erase an earlier owned PR.
          ownerKey: `${input.ownerKey}:${request.id}`,
          dispatchedAt: at,
          prEvidence: { ...evidence(input, at), request, completedAt: at.toISOString() },
        })
        .onConflictDoNothing()
        .returning();
    }
    if (settled) await armLatePrCleanup(tx, locked, settled);
    return locked.state.phase !== "closed";
  });
}

/** Only the promotion winner can certify refusal of a possible send. A reserved row
 * may instead be displaced under the task/branch fence before it becomes sendable. */
export async function releasePinnedAttempt(tx: Tx, id: string, phase: "reserved" | "possible") {
  const [row] = await tx
    .update(forgeSelfOperations)
    .set({
      prEvidence: sql`${forgeSelfOperations.prEvidence} || jsonb_build_object('knownUnsent',true,'completedAt',clock_timestamp())`,
    })
    .where(
      and(
        eq(forgeSelfOperations.id, id),
        eq(forgeSelfOperations.kind, "pr_open"),
        eq(forgeSelfOperations.ownerKey, pinnedKey(phase, id)),
        sql`${forgeSelfOperations.prEvidence}->'request' IS NULL AND ${forgeSelfOperations.prEvidence}->'completedAt' IS NULL`,
      ),
    )
    .returning();
  return !!row;
}

type Evidence =
  | { kind: "empty" | "blocked" | "defer_goal_owner" | "skip_goal_owner" }
  | {
      kind: "known";
      id: string;
      number: number;
      url: string;
      operationId?: string;
      adoptedArtifact?: true;
    }
  | { kind: "recover" | "create"; operation: PrOperation };

/** Task and physical branch locks span inspection and optional reservation. */
export async function pinnedEvidence(
  tx: Tx,
  f: PinnedFence,
  intent: "read" | "reserve" | { verified: PullRequestStatus } = "read",
): Promise<Evidence> {
  const { owner: o, repository: r } = f;
  const live = await lockPinnedPublication(tx, f);
  if (live.mode === "defer_goal_owner" || live.mode === "skip_goal_owner")
    return { kind: live.mode };
  const blocked = { kind: "blocked" } as const;
  if ("operationId" in o) {
    const row = await operationForCall(tx, f.anchor, o, o.operationId);
    return row.ownerKey === pinnedKey("possible", row.id) && !row.prEvidence?.request
      ? { kind: "recover", operation: row }
      : blocked;
  }
  if ("terminal" in o || live.task.codeTarget) return blocked;
  const logicalHost = legacyGitlabHost(r.provider, r.repoUrl, r.host);
  const legacyBranches = new Set<string>();
  const rows = await tx
    .select()
    .from(forgeSelfOperations)
    .where(
      and(
        inArray(forgeSelfOperations.kind, ["pr_open", "pr_adopt"]),
        isNotNull(forgeSelfOperations.taskId),
        or(
          eq(forgeSelfOperations.taskId, o.taskId),
          and(
            eq(forgeSelfOperations.provider, r.provider),
            or(
              eq(forgeSelfOperations.host, r.host),
              logicalHost
                ? and(
                    eq(forgeSelfOperations.host, logicalHost),
                    sql`${forgeSelfOperations.prEvidence}->>'repoUrl' = ${r.repoUrl}`,
                  )
                : undefined,
            ),
            eq(forgeSelfOperations.repoId, r.forgeRepoId),
            eq(forgeSelfOperations.target, o.headBranch),
          ),
        ),
      ),
    );
  let known: Extract<Evidence, { kind: "known" }> | undefined;
  let pending: PrOperation | undefined;
  const history = new Map<string, RequestIdentity & { baseBranch: string }>();
  for (const row of rows) {
    const ev = row.prEvidence;
    if (ev?.knownUnsent) continue;
    const staged = row.ownerKey?.startsWith(PINNED_PR_PREFIX);
    if (
      !ev ||
      row.taskId !== o.taskId ||
      row.accountId !== f.anchor.accountId ||
      row.provider !== r.provider ||
      (row.host !== r.host && (staged || row.host !== logicalHost)) ||
      row.repoId !== r.forgeRepoId ||
      ev.repoUrl !== r.repoUrl ||
      ev.projectId !== o.projectId ||
      row.target !== ev.headBranch
    )
      return blocked;
    const req = ev.request;
    if (req && !staged && row.host === logicalHost) legacyBranches.add(row.target);
    // Rollover retains the previous request for cleanup. Only completed,
    // repository-proven history can be separated from this branch's ownership.
    if (row.target !== o.headBranch) {
      if (!req || !ev.completedAt || !taskRepositoryPullRequest(req, r.forgeRepoId)) return blocked;
      const prior = history.get(row.target);
      if (
        prior &&
        (prior.baseBranch !== ev.baseBranch ||
          prior.id !== req.id ||
          prior.number !== req.number ||
          prior.url !== req.url)
      )
        return blocked;
      history.set(row.target, { ...req, baseBranch: ev.baseBranch });
      continue;
    }
    if (ev.baseBranch !== o.baseBranch) return blocked;
    if (!req) {
      if (pending) return blocked;
      pending = row;
    } else {
      if (
        !ev.completedAt ||
        !taskRepositoryPullRequest(req, r.forgeRepoId) ||
        (known && (known.id !== req.id || known.number !== req.number || known.url !== req.url))
      )
        return blocked;
      // Legacy evidence authorizes inspection, not staged ownership. Prefer
      // the staged UUID regardless of the order of the matching rows.
      known ??= { kind: "known", ...req };
      if (staged) {
        if (known.operationId && known.operationId !== row.id) return blocked;
        known.operationId = row.id;
      }
    }
  }
  const existing = await tx
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.type, "pr"),
        or(
          eq(artifacts.taskId, o.taskId),
          and(
            sql`${artifacts.refData}->>'headBranch'=${o.headBranch}`,
            sql`${artifacts.refData}->'repository' @> ${JSON.stringify({ provider: r.provider, host: r.host, forgeRepoId: r.forgeRepoId })}::jsonb`,
          ),
        ),
      ),
    );
  for (const item of existing) {
    const id = item.refData.providerId;
    const branch = item.refData.headBranch;
    if (
      item.taskId !== o.taskId ||
      item.projectId !== o.projectId ||
      typeof branch !== "string" ||
      (!authorizesPrArtifactRepository(item, r) &&
        !(
          logicalHost &&
          legacyBranches.has(branch) &&
          authorizesPrArtifactRepository(item, { ...r, host: logicalHost })
        ))
    )
      return blocked;
    const previous = history.get(branch);
    if (
      previous &&
      previous.id === id &&
      previous.number === item.prNumber &&
      previous.url === item.prUrl
    )
      continue;
    if (
      item.refData.headBranch !== o.headBranch ||
      typeof id !== "string" ||
      !id ||
      !item.prNumber ||
      !item.prUrl ||
      (known && (known.id !== id || known.number !== item.prNumber || known.url !== item.prUrl))
    )
      return blocked;
    known ??= { kind: "known", id, number: item.prNumber, url: item.prUrl };
  }
  if (pending) {
    if (known) return blocked;
    if (pending.ownerKey === pinnedKey("possible", pending.id))
      return { kind: "recover", operation: pending };
    if (pending.ownerKey !== pinnedKey("reserved", pending.id)) return blocked;
  }
  // Re-read legacy evidence and all competing owners under the reservation locks.
  // Never synthesize an adoption to bypass a possible send.
  let adoption: RequestIdentity | null = null;
  if (known) {
    if (known.operationId || typeof intent !== "object") return known;
    adoption = prRequestIdentity(intent.verified, r.forgeRepoId);
    if (
      !adoption ||
      adoption.id !== known.id ||
      adoption.number !== known.number ||
      adoption.url !== known.url
    )
      return blocked;
  } else {
    if (live.mode === "inspect") return { kind: "defer_goal_owner" };
    if (intent !== "reserve") return { kind: "empty" };
    if (pending && !(await releasePinnedAttempt(tx, pending.id, "reserved"))) return blocked;
  }
  const id = randomUUID();
  const at = new Date();
  const [operation] = await tx
    .insert(forgeSelfOperations)
    .values({
      id,
      accountId: f.anchor.accountId,
      taskId: o.taskId,
      provider: r.provider,
      host: r.host,
      repoId: r.forgeRepoId,
      target: o.headBranch,
      sha: o.headSha,
      kind: adoption ? "pr_adopt" : "pr_open",
      ownerKey: pinnedKey(adoption ? "adopt" : "reserved", id),
      dispatchedAt: at,
      prEvidence: {
        projectId: o.projectId,
        repoUrl: r.repoUrl,
        ...(!adoption ? { firstPushId: o.pushRequestId } : {}),
        cycle: o.cycle,
        headBranch: o.headBranch,
        baseBranch: o.baseBranch,
        deadlineAt: new Date(at.getTime() + PROVIDER_CALL_MS).toISOString(),
        ...(adoption ? { request: adoption, completedAt: at.toISOString() } : {}),
      },
    })
    .returning();
  if (!operation) throw new Error("Missing publication reservation");
  if (known) {
    const adoptedArtifact =
      logicalHost &&
      existing.some(
        (item) =>
          item.refData.headBranch === o.headBranch &&
          authorizesPrArtifactRepository(item, { ...r, host: logicalHost }),
      );
    return { ...known, operationId: id, ...(adoptedArtifact && { adoptedArtifact: true }) };
  }
  return { kind: "create", operation };
}

/** Direct CREATE acknowledgments survive lost publication ownership. Recovery
 * without an ACK must prove the live reader before binding the original row. */
export async function settlePinnedRequest(
  db: AppDb,
  f: PinnedFence,
  operation: PrOperation,
  pr: CreatePullRequestResult,
  recovery: boolean,
) {
  const request = prRequestIdentity(pr, f.repository.forgeRepoId);
  if (!request?.id || !operation.prEvidence) throw new Error("Missing request evidence");
  await db.transaction(async (tx) => {
    if (recovery) {
      const live = await lockPinnedPublication(tx, f);
      if (live.mode === "skip_goal_owner" || live.mode === "defer_goal_owner")
        throw new PinnedGoalOwnerRefusal(live.mode);
      if (live.mode === "cleanup") return;
    } else if (!(await lockPrTask(tx, f.owner.taskId))) throw new Error("Publication task missing");
    await settleJournalProof(tx, f, operation.id, pr);
    if (!recovery) {
      const locked = await lockPrTask(tx, f.owner.taskId);
      const [current] = await tx
        .select()
        .from(forgeSelfOperations)
        .where(eq(forgeSelfOperations.id, operation.id));
      if (locked && current) await armLatePrCleanup(tx, locked, current);
    }
  });
}

/** Also used by terminal owners inside their receipt or cleanup transaction. */
export async function settleJournalProof(
  tx: Tx,
  f: PinnedFence,
  id: string,
  pr: CreatePullRequestResult,
) {
  const request = prRequestIdentity(pr, f.repository.forgeRepoId);
  if (!request?.id) throw new Error("Missing request evidence");
  const row = await operationForCall(tx, f.anchor, f.owner, id);
  const ev = row.prEvidence;
  if (
    !ev ||
    (row.ownerKey !== pinnedKey("possible", row.id) &&
      !(row.ownerKey === pinnedKey("adopt", row.id) && ev.request)) ||
    (ev.request &&
      (ev.request.id !== request.id ||
        ev.request.number !== request.number ||
        ev.request.url !== request.url))
  )
    throw new Error("Publication identity changed");
  if (ev.request) return;
  await tx
    .update(forgeSelfOperations)
    .set({ prEvidence: { ...ev, request, completedAt: new Date().toISOString() } })
    .where(eq(forgeSelfOperations.id, row.id));
}
