/**
 * In-memory set of task IDs awaiting plan approval.
 *
 * Populated lazily on the first `WorktreeChanged` signal with `dirty=true`
 * for a task that has `requirePlanApproval: true` and `status: "planning"`.
 * Cleared when the plan is approved via the `approvePlan` tRPC route.
 *
 * Plan approval is a one-way transition (`planning → running`), so each entry
 * only ever needs to be removed once per task lifetime.
 */
const _awaitingApproval = new Set<string>();

export function clearTaskAwaitingApproval(taskId: string): void {
  _awaitingApproval.delete(taskId);
}
