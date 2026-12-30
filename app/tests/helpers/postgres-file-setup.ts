import { afterAll, beforeEach, expect } from "vitest";
import { closeAllPostgresFilePools, postgresCaseGuard } from "./postgres-pool-ownership";

// This registry imports no server graph and retains owners across vi.resetModules.
afterAll(async () => {
  await closeAllPostgresFilePools(expect.getState().testPath);
});

// The first `onTestFinished` callback of a case runs last, after every
// `afterEach` and every callback of the spec, so those can still use the sessions.
beforeEach(({ onTestFinished, task }) => {
  onTestFinished(postgresCaseGuard().begin(task.name));
});
