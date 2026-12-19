import type { AppDb } from "@/server/db/client";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { getRepositoryRoot } from "@/server/trpc/repository-root";

const instances = new WeakMap<AppDb, ReturnType<typeof createForgeMachineJobs>>();

export function getScheduledForgeJobs(db: AppDb) {
  const existing = instances.get(db);
  if (existing) return existing;
  const jobs = createForgeMachineJobs(db, getRepositoryRoot(db).machine);
  instances.set(db, jobs);
  return jobs;
}
