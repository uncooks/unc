import fs from "node:fs";
import type { FullConfig } from "@playwright/test";
import { registryDir, releaseRunLock, runLockFor } from "./harness/server-identity";
import { testMapCoverageTakes } from "./harness/test-map-coverage-reporter";

/**
 * Hand the server back. Paired with `acquireRunLock` in global setup so the next
 * run of this worktree/mode/scenario can take it immediately instead of waiting
 * for a pid-liveness reclaim. The test map's coverage takes finish first: they
 * need the server, which stops after global teardown.
 */
export default async function globalTeardown(config: FullConfig): Promise<void> {
  await testMapCoverageTakes();
  const runDir = process.env.UNC_TEST_RUN_DIR;
  if (runDir) fs.rmSync(runDir, { recursive: true, force: true });
  const baseURL = config.projects[0]?.use.baseURL;
  if (baseURL === undefined) return;
  const dir = registryDir();
  if (dir === null) return; // Ran without a lock; nothing to hand back.
  // Ownership-checked inside `releaseRunLock`: by the time a slow teardown runs,
  // the lock at this path may already belong to the next run.
  releaseRunLock(runLockFor(baseURL, dir));
}
