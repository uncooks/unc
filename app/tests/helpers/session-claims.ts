/** Legacy-shaped private JWT claim. Agent-facing task names use canonical UNC refs. */
export function formatTaskSessionClaimForTest(taskNumber: number): string {
  return `task_${String(taskNumber)}`;
}
