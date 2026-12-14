/**
 * How long a parked deliverable with no CI data waits for a first check report
 * before the review counts as settled. The review notification
 * and the task entity's `ciReportDueBy` share it.
 */
export const REVIEW_RELEASE_GRACE_MS = 60_000;
