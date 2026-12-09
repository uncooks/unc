import { e2eFixturesEnabled } from "@/lib/e2e-mode";

const registry = globalThis as typeof globalThis & {
  __unc_e2e_resultMergeHeldTasks?: Set<string>;
};
const heldTasks = (registry.__unc_e2e_resultMergeHeldTasks ??= new Set<string>());

/** Holds are task-scoped and active only in the E2E server process. */
export function resultMemberMergeHeldForE2e(taskId: string): boolean {
  return e2eFixturesEnabled() && heldTasks.has(taskId);
}

export function setResultMemberMergeHoldForE2e(taskId: string, hold: boolean): void {
  if (!e2eFixturesEnabled()) throw new Error("E2E-only Result merge hold");
  if (hold) heldTasks.add(taskId);
  else heldTasks.delete(taskId);
}
