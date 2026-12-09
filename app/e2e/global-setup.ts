import type { FullConfig } from "@playwright/test";
import {
  acquireRunLock,
  assertServerIdentity,
  releaseRunLock,
  resolveBaseURL,
} from "./harness/server-identity";
import { sweepRuntimeProcesses } from "./harness/runtime-process";

/**
 * Playwright turns `webServer` into a config plugin and runs plugin setup
 * BEFORE global setup, so this executes against a server that is already up and
 * before any spec runs.
 *
 * With `reuseExistingServer` on locally, "the server is up" is not evidence that
 * it is OUR server: a neighbouring worktree's process answering the same URL
 * satisfies Playwright just as well, and the run then reports green (or
 * regenerates screenshot baselines) for code this worktree never built. This
 * probe turns that from silent into a hard stop, and prints the provenance of
 * the server that the run did accept.
 *
 * Two checks, because they answer different questions: the run lock asks
 * "is anyone else driving this server right now?", identity asks "is this the
 * build I meant?".
 */
export default async function globalSetup(config: FullConfig): Promise<void> {
  const baseURL = config.projects[0]?.use.baseURL ?? resolveBaseURL();
  const lock = acquireRunLock(baseURL);
  // Global teardown releases the lock on the happy path; this covers the run
  // dying before it gets there. `releaseRunLock` deletes only a lock this
  // process still owns — back-to-back runs interleave, and an unconditional
  // delete here would remove the NEXT run's live lock and let a third runner in.
  // A hard kill skips this entirely; the next run reclaims the lock once it sees
  // the owning process is gone.
  process.once("exit", () => {
    releaseRunLock(lock);
  });
  let identity;
  try {
    await sweepRuntimeProcesses({ baseURL });
    identity = await assertServerIdentity(baseURL);
  } catch (error) {
    releaseRunLock(lock);
    throw error;
  }
  const build = identity.buildId ?? "no production build id (not compared)";
  console.log(
    `[e2e] server verified: ${baseURL} · worktree ${identity.worktree} · build ${build} · ` +
      `${identity.e2eDb}/${identity.slackOriginScenario} · pid ${String(identity.pid)} started ${identity.startedAt}`,
  );
}
