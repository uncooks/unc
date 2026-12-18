import type { AppDb } from "@/server/db/client";
import { createRemoteAutomation } from "@/server/git/remote-automation";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { router } from "./init";
import { appRouter } from "./router";
import { createRemoteCutoverRouter } from "./routers/remote-cutover";

/** Candidate bindings only. Construction neither registers workers nor starts ingress. */
export function createRepositoryRoot(db: AppDb) {
  const automation = createRemoteAutomation(db);
  const machine = createForgeMachine(db, {
    upgrade: (...args) => automation.registration.upgrade(...args),
  });
  const base = appRouter._def.record;
  const { project, account } = automation.deletion.procedures;
  const remoteCutover = createRemoteCutoverRouter(
    (): Readonly<Record<string, object>> => root._def.procedures,
  );
  const root = router({
    ...base,
    project: router({ ...base.project, ...project._def.record }),
    account: router({ ...base.account, ...account._def.record }),
    projectRemotes: automation.router,
    remoteCutover,
  });
  return { router: root, automation, machine };
}

const fixtures = new WeakMap<AppDb, ReturnType<typeof createRepositoryRoot>>();

export function repositoryFixtureRoot(db: AppDb) {
  const existing = fixtures.get(db);
  if (existing) return existing;
  const root = createRepositoryRoot(db);
  fixtures.set(db, root);
  return root;
}
