import { afterAll, expect } from "vitest";
import { closeAllPostgresFilePools } from "./postgres-pool-ownership";

// This registry imports no server graph and retains owners across vi.resetModules.
afterAll(async () => {
  await closeAllPostgresFilePools(expect.getState().testPath);
});
