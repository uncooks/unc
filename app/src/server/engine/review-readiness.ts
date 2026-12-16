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
import { readAuthoritativeCiReadiness } from "@/server/integrations/forge/ci-readiness";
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

/**
 * CI on the newest PR artifact: running/failed checks or an in-flight merge
 * conflict hold, all green passes, no CI data passes once `anchor` is
 * `REVIEW_RELEASE_GRACE_MS` old (a first check webhook may still be on its way).
 */
async function isNewestPrCiSettled(
  db: AppDb | Tx,
  taskId: string,
  anchor: Date,
  now: Date,
): Promise<boolean> {
  const [pr] = await db
    .select({ refData: artifacts.refData })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr")))
    .orderBy(desc(artifacts.createdAt))
    .limit(1);
  return readAuthoritativeCiReadiness(db, taskId, pr?.refData ?? {}, anchor, now);
}

/**
 * Whether the review notification may be raised for this task's current
 * Result. False while:
 *   - a Result validation round is live (`queued` deferred passes live inside a
 *     running round);
 *   - the current attempt still owes the Result round a solo workflow defers
 *     until the coordinator review dream (`deferredResultRoundOwed`): no round,
 *     publication or PR exists yet to hold it;
 *   - the current attempt's `result_publish` effect is pending or leased,
 *     retries included. A dead effect with no designation does not hold: no PR
 *     will appear without a manual retry, and the user has to act;
 *   - CI on the designated PR is not settled for the published head. The
 *     designated PR artifact must record `headSha` equal to the submitted head;
 *     the no-CI dwell runs from the later of the phase change and designation.
 * With no designation, CI falls back to the newest PR artifact.
 */
export async function readReviewReadiness(
  db: AppDb | Tx,
  taskId: string,
  phaseChangedAt: Date,
  now: Date,
  expectedAttemptId?: string,
): Promise<boolean> {
  if (await liveResultRound(db, taskId)) return false;
  const [result] = await db
    .select({ attemptId: taskResults.currentAttemptId })
    .from(taskResults)
    .where(and(eq(taskResults.taskId, taskId), eq(taskResults.state, "open")))
    .limit(1);
  const attemptId = result?.attemptId ?? null;
  if (expectedAttemptId !== undefined && attemptId !== expectedAttemptId) return false;
  if (attemptId === null) return isNewestPrCiSettled(db, taskId, phaseChangedAt, now);
  if (await deferredResultRoundOwed(db, { taskId, attemptId })) return false;

  const [designation] = await db
    .select({
      prNumber: resultAttemptPublications.providerPullRequestNumber,
      submittedHeadSha: resultAttemptPublications.submittedHeadSha,
      createdAt: resultAttemptPublications.createdAt,
    })
    .from(resultAttemptPublications)
    .where(
      and(
        eq(resultAttemptPublications.taskId, taskId),
        eq(resultAttemptPublications.attemptId, attemptId),
      ),
    )
    .orderBy(desc(resultAttemptPublications.createdAt))
    .limit(1);
  if (!designation) {
    if (await publishing(db, taskId, attemptId)) return false;
    return isNewestPrCiSettled(db, taskId, phaseChangedAt, now);
  }

  const [pr] = await db
    .select({ refData: artifacts.refData })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, taskId),
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, designation.prNumber),
      ),
    )
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id))
    .limit(1);
  if (!pr) return false;
  const headSha = pr.refData.headSha;
  if (
    typeof headSha !== "string" ||
    headSha.toLowerCase() !== designation.submittedHeadSha.toLowerCase()
  ) {
    return false;
  }
  const anchor =
    designation.createdAt.getTime() > phaseChangedAt.getTime()
      ? designation.createdAt
      : phaseChangedAt;
  return readAuthoritativeCiReadiness(db, taskId, pr.refData, anchor, now);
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
  input: { taskId: string; attemptId: string; sha: string; phaseChangedAt: Date; now: Date },
) {
  const { taskId, attemptId, sha, phaseChangedAt, now } = input;
  const owner = await lockedCiTask(tx, taskId, sha);
  const attempt = owner?.attempt;
  if (
    !owner ||
    !attempt?.pr ||
    attempt.link.attemptId !== attemptId ||
    (await liveResultRound(tx, taskId)) ||
    (await deferredResultRoundOwed(tx, { taskId, attemptId })) ||
    (await publishing(tx, taskId, attemptId))
  )
    return false;
  return pinnedPrCovered(
    tx,
    owner.pin,
    attempt.pr.refData,
    sha,
    attempt.designation.createdAt > phaseChangedAt ? attempt.designation.createdAt : phaseChangedAt,
    now,
  );
}
