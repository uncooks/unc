/**
 * Is a `setup` draft unseen by the viewer? True when the viewer has no
 * `user_task_seen` row for it, or its text (`textSeq`) moved past the revision
 * the viewer last saw. Only drafts are ever shown as unseen.
 */
export function isDraftUnseen(
  task: { phase: string; textSeq: number },
  seenSeq: number | undefined,
): boolean {
  if (task.phase !== "setup") return false;
  return seenSeq === undefined || task.textSeq > seenSeq;
}
