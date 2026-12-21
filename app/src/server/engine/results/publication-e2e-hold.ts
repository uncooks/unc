import { e2eFixturesEnabled } from "@/lib/e2e-mode";

type Checkpoint = "beforeRefund" | "beforeSend" | "push" | "linkedRead";
interface LandingGate {
  checkpoint: Checkpoint;
  release: PromiseWithResolvers<undefined>;
  pushId: string | null;
}
const registry = globalThis as typeof globalThis & {
  __unc_e2e_resultPublishHeldTasks?: Set<string>;
  __unc_e2e_landingGates?: Map<string, LandingGate>;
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

const landingGates = (registry.__unc_e2e_landingGates ??= new Map<string, LandingGate>());

export function setLandingHoldForE2e(taskId: string, hold: boolean, checkpoint: Checkpoint) {
  if (!e2eFixturesEnabled()) throw new Error("E2E-only landing hold");
  const gate = landingGates.get(taskId);
  if (!hold) {
    landingGates.delete(taskId);
    gate?.release.resolve(undefined);
  } else if (!gate) {
    landingGates.set(taskId, {
      checkpoint,
      release: Promise.withResolvers<undefined>(),
      pushId: null,
    });
  }
  return gate?.pushId ?? null;
}

/** Outside transactions, before the next ownership check. */
export function landingHoldForE2e(taskId: string, pushId: string, checkpoint: Checkpoint) {
  const gate = e2eFixturesEnabled() && landingGates.get(taskId);
  if (!gate || gate.checkpoint !== checkpoint) return;
  gate.pushId = pushId;
  return gate.release.promise;
}
