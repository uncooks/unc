import { afterAll, beforeEach, expect } from "vitest";
import { closeAllPostgresFilePools, postgresCaseGuard } from "./postgres-pool-ownership";

// This registry imports no server graph and retains owners across vi.resetModules.
afterAll(async () => {
  await closeAllPostgresFilePools(expect.getState().testPath);
});

// Registered before any spec hook, so it runs after every `afterEach` and every
// `onTestFinished` callback of the spec, which can all still use the sessions.
beforeEach(({ onTestFinished, task }) => {
  onTestFinished(postgresCaseGuard().begin(task.name));
});
