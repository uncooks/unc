import type { AppDb } from "@/server/db/client";
import { createRemoteAutomation } from "@/server/git/remote-automation";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { appRouter } from "./router";

/** Construction neither registers workers nor starts ingress. */
export function createRepositoryRoot(db: AppDb) {
  const automation = createRemoteAutomation(db);
  const machine = createForgeMachine(db, {
    upgrade: (...args) => automation.registration.upgrade(...args),
  });
  return { router: appRouter, automation, machine };
}

const roots = new WeakMap<AppDb, ReturnType<typeof createRepositoryRoot>>();

export function getRepositoryRoot(db: AppDb) {
  const existing = roots.get(db);
  if (existing) return existing;
  const root = createRepositoryRoot(db);
  roots.set(db, root);
  return root;
}
