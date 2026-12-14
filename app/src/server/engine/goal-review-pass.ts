/** Goal-owned reviewers retain their original identity for repairs and share the goal cap. */
export function isGoalBackedReviewPass(
  pass: {
    requesterKind: string | null;
    requesterTaskId?: string | null;
    taskId: string;
  },
  targetKind?: string,
): boolean {
  return (
    pass.requesterKind === "goalie" || (pass.requesterKind === "user" && targetKind === "goal")
  );
}
