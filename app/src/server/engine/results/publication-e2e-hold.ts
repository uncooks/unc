import { e2eFixturesEnabled } from "@/lib/e2e-mode";

const registry = globalThis as typeof globalThis & {
  __unc_e2e_resultPublishHeldTasks?: Set<string>;
};
const heldTasks = (registry.__unc_e2e_resultPublishHeldTasks ??= new Set<string>());

/** Task-scoped claim holds shared by all E2E server module instances. */
export function heldResultPublishTasksForE2e(): string[] {
  return e2eFixturesEnabled() ? [...heldTasks] : [];
}

export function setResultPublishHoldForE2e(taskId: string, hold: boolean): void {
  if (!e2eFixturesEnabled()) throw new Error("E2E-only Result publication hold");
  if (hold) heldTasks.add(taskId);
  else heldTasks.delete(taskId);
}
