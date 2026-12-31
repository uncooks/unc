import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";

const registry = globalThis as typeof globalThis & {
  __unc_e2e_remoteHookHeldProjects?: Set<string>;
};
const heldProjects = (registry.__unc_e2e_remoteHookHeldProjects ??= new Set<string>());

export function heldRemoteHookProjectsForE2e(): string[] {
  return e2eFixturesEnabled() ? [...heldProjects] : [];
}

export function setRemoteHookHoldForE2e(projectId: string, hold: boolean): void {
  if (!e2eFixturesEnabled()) throw new Error("E2E-only remote hook hold");
  if (hold) heldProjects.add(projectId);
  else if (heldProjects.delete(projectId)) wakeDueWorkJobs(["remote-hook-reconcile"]);
}
