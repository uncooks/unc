import type { AppDb } from "@/server/db/client";

const globalAdmissionRegistry = globalThis as typeof globalThis & {
  __unc_schedulerAdmissionRoots?: WeakMap<AppDb, AppDb>;
};

/** Admitted database handle → its unadmitted root (`withSchedulerAdmission`). */
export const schedulerAdmissionRoots = (globalAdmissionRegistry.__unc_schedulerAdmissionRoots ??=
  new WeakMap<AppDb, AppDb>());

/** True when `db` wraps every root transaction in scheduler admission hooks. */
export function isSchedulerAdmitted(db: AppDb): boolean {
  return schedulerAdmissionRoots.has(db);
}
