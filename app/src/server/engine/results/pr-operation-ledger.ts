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
