import type { AppDb } from "@/server/db/client";
import {
  ASSESSMENT_RESUME_SIGNALS,
  prelockReviewExitValidation,
  publishAssessmentResumePostcommit,
  resumeTaskFromReviewInTransaction,
  withReviewExitPrelockRetry,
} from "@/server/engine/review";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";

export async function resumeReviewForTest(
  db: AppDb,
  taskId: string,
  opts: Omit<Parameters<typeof resumeTaskFromReviewInTransaction>[2], "validationPrelock">,
): Promise<boolean> {
  const transition = await withReviewExitPrelockRetry(db, () =>
    withNotificationPublicationTransaction(db, async (tx) =>
      resumeTaskFromReviewInTransaction(tx, taskId, {
        ...opts,
        validationPrelock: await prelockReviewExitValidation(tx, taskId),
      }),
    ),
  );
  if (transition === null || transition.replayed) return false;
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId,
    signals: [...ASSESSMENT_RESUME_SIGNALS],
  });
  await publishAssessmentResumePostcommit(db, taskId, transition, { dispatchNotice: true });
  return true;
}
