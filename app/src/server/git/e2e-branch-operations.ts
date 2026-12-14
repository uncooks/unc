/**
 * Real repository operations are opt-in for the loopback runtime specs.
 *
 * Kept free of imports: the e2e harness reads it from processes that must not
 * load the server graph (a nested runtime launcher pays for every module it
 * transforms before it can start the runtime).
 */
export function skipE2EBranchOperations(): boolean {
  return Boolean(process.env.E2E_DB) && process.env.UNC_E2E_REAL_GIT !== "1";
}
