import { lockProjectCoverage, lockRemoteFenceTarget } from "@/server/git/remote-connection";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { projects } from "@/server/db/schema";
import { requestsFor } from "@/server/integrations/forge/request-fence";
import { lockedCiTask } from "@/server/integrations/forge/ci-pinned-owners";
import { pinnedPrCovered } from "@/server/integrations/forge/ci-readiness";
import { and, desc, eq, notInArray } from "drizzle-orm";
import { isManagerTask } from "@/lib/manager-task";
import { hasConversationRetention } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import {
  artifacts,
  resultAttemptPublications,
  taskEffects,
  taskResults,
  tasks,
  validationRounds,
} from "@/server/db/schema";
import { deferredResultRoundOwed } from "@/server/engine/results/deferred-round-state";
import { readRemoteAuthoritativeCiReadiness } from "@/server/integrations/forge/ci-readiness";
import type { Tx } from "@/server/task-state/tx";

type PreviewTask = Pick<
  typeof tasks.$inferSelect,
  "kind" | "workflowId" | "executionPolicy" | "deliveryCode" | "runDevServer"
>;

export function devServerNudgeTaskAllows(task: PreviewTask): boolean {
  return (
    task.runDevServer &&
    task.deliveryCode === "required" &&
    (!hasConversationRetention(task) || isManagerTask(task))
  );
}

/** Reads the same exact owner that the notification mutation locks. */
export async function readReviewReadiness(
  db: AppDb | Tx,
  taskId: string,
  phaseChangedAt: Date,
  now: Date,
  expectedAttemptId?: string,
): Promise<boolean> {
  return db.transaction((tx) =>
    machineReviewReady(tx, taskId, phaseChangedAt, now, expectedAttemptId),
  );
}

async function liveResultRound(db: AppDb | Tx, taskId: string) {
  const [liveRound] = await db
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, taskId),
        eq(validationRounds.targetKind, "result"),
        notInArray(validationRounds.status, ["settled", "cancelled"]),
      ),
    )
    .limit(1);
  return !!liveRound;
}
async function publishing(db: AppDb | Tx, taskId: string, attemptId: string) {
  const [publish] = await db
    .select({ state: taskEffects.state })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "result_publish"),
        eq(taskEffects.target, attemptId),
      ),
    )
    .orderBy(desc(taskEffects.createdAt), desc(taskEffects.id))
    .limit(1);
  return publish?.state === "pending" || publish?.state === "leased";
}

/** @public Only the exact published attempt can pass this gate. */
export async function readPinnedReviewReadiness(
  tx: Tx,
  input: {
    taskId: string;
    attemptId: string;
    sha: string;
    phaseChangedAt: Date;
    now: Date;
    requireRequest?: true;
  },
) {
  const { taskId, attemptId, sha, phaseChangedAt, now } = input;
  const owner = await lockedCiTask(tx, taskId, sha);
  const attempt = owner?.attempt;
  if (
    !owner ||
    !attempt?.designation ||
    attempt.link.attemptId !== attemptId ||
    (await liveResultRound(tx, taskId)) ||
    (await deferredResultRoundOwed(tx, { taskId, attemptId })) ||
    (await publishing(tx, taskId, attemptId))
  )
    return false;
  const d = attempt.designation;
  const pr = attempt.pr ?? {
    taskId,
    prNumber: d.providerPullRequestNumber,
    refData: { providerId: d.providerPullRequestId },
  };
  if (!attempt.pr || input.requireRequest) {
    const { requestReady } = await import("@/server/integrations/forge/request-work");
    const request = requestsFor(owner, sha, d.baseBranch).find((r) => r.designationId === d.id);
    if (!request || !(await requestReady(tx, request))) return false;
  }
  return pinnedPrCovered(
    tx,
    owner.pin,
    pr,
    sha,
    attempt.designation.createdAt > phaseChangedAt ? attempt.designation.createdAt : phaseChangedAt,
    now,
  );
}

/** Called before any notification task lock; the current attempt is checked again under ownership. */
export async function machineReviewReady(
  tx: Tx,
  taskId: string,
  phaseChangedAt: Date,
  now: Date,
  expectedAttemptId?: string,
) {
  const [sample] = await tx
    .select({ accountId: projects.accountId, projectId: tasks.projectId, remoteId: tasks.remoteId })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(eq(tasks.id, taskId));
  if (!sample) return false;
  await lockProjectCoverage(tx, sample.accountId, [sample.projectId]);
  if (sample.remoteId) await lockRemoteFenceTarget(tx, { ...sample, remoteId: sample.remoteId });
  const [locked] = await tx
    .select({ remoteId: tasks.remoteId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for(TASK_ROW_LOCK, { noWait: true });
  if (locked?.remoteId !== sample.remoteId) return false;
  const [result] = await tx
    .select({ id: taskResults.currentAttemptId })
    .from(taskResults)
    .where(and(eq(taskResults.taskId, taskId), eq(taskResults.state, "open")));
  const attemptId = result?.id;
  if (expectedAttemptId !== undefined && attemptId !== expectedAttemptId) return false;
  if (attemptId) {
    const [publication] = await tx
      .select()
      .from(resultAttemptPublications)
      .where(
        and(
          eq(resultAttemptPublications.taskId, taskId),
          eq(resultAttemptPublications.attemptId, attemptId),
        ),
      );
    if (publication)
      return readPinnedReviewReadiness(tx, {
        taskId,
        attemptId,
        sha: publication.submittedHeadSha,
        phaseChangedAt,
        now,
        requireRequest: true,
      });
    if (
      (await publishing(tx, taskId, attemptId)) ||
      (await deferredResultRoundOwed(tx, { taskId, attemptId }))
    )
      return false;
  }
  if (await liveResultRound(tx, taskId)) return false;
  const [pr] = await tx
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr")))
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
    .limit(1);
  if (!pr) return readRemoteAuthoritativeCiReadiness(tx, taskId, {}, phaseChangedAt, now);
  if (typeof pr.refData.headSha !== "string") return false;
  const owner = await lockedCiTask(tx, taskId, pr.refData.headSha);
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
  if (!owner || !task) return false;
  const request = requestsFor(owner, pr.refData.headSha, task.baseBranch).find(
    (r) => r.artifactId === pr.id,
  );
  const { requestReady } = await import("@/server/integrations/forge/request-work");
  return (
    !!request &&
    (await requestReady(tx, request)) &&
    pinnedPrCovered(tx, owner.pin, pr, request.sha, phaseChangedAt, now)
  );
}
