import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Lockfile } from "next/dist/build/lockfile";
import { loadBindings } from "next/dist/build/swc";
import {
  BUILD_MANIFEST_FILE,
  buildInputs,
  compareBuildInputs,
  describeBuildDrift,
  missingCustomServerArtifact,
  readBuildManifest,
  resolveAppRoot,
  writeBuildManifest,
} from "./server-identity";

interface EnsureBuildOptions {
  log?: (message: string) => void;
  runBuild?: (appRoot: string) => void;
}

function runNextBuild(appRoot: string): void {
  // The local bin shim keeps `next build` in the web server's process group, so
  // Playwright's teardown SIGKILL reaches it. `pnpm exec` starts a new group.
  execFileSync(path.join(appRoot, "node_modules", ".bin", "next"), ["build", "--webpack"], {
    cwd: appRoot,
    env: process.env,
    stdio: "inherit",
  });
  // The custom server lives under .next, which Next clears during the build.
  execFileSync(process.execPath, ["scripts/build-server.mjs"], {
    cwd: appRoot,
    env: process.env,
    stdio: "inherit",
  });
}

/** Build the production app when the server-identity guard would reject it. */
export async function ensureBuild(
  appRoot: string = resolveAppRoot(),
  options: EnsureBuildOptions = {},
): Promise<boolean> {
  const bindings = await loadBindings();
  if (bindings.isWasm) {
    throw new Error("[e2e] build freshness locking requires native Next.js bindings.");
  }
  // Next clears .next during compilation. Keep this lock outside that directory.
  // Native handle ownership lets the OS release it even after SIGKILL.
  const lockPath = path.join(appRoot, ".unc-e2e-build.lock");
  const deadline = Date.now() + 600_000;
  let lock = Lockfile.tryAcquire(lockPath);
  if (lock === undefined) {
    (options.log ?? console.log)("[e2e] waiting for another build's freshness check to finish.");
  }
  while (lock === undefined) {
    if (Date.now() >= deadline) {
      throw new Error(
        `[e2e] timed out waiting for the build freshness lock at ${lockPath}. Rerun after the other build finishes.`,
      );
    }
    await delay(100);
    lock = Lockfile.tryAcquire(lockPath);
  }
  try {
    return ensureBuildUnderLock(appRoot, options);
  } finally {
    lock.unlockSync();
  }
}

function ensureBuildUnderLock(appRoot: string, options: EnsureBuildOptions): boolean {
  const log = options.log ?? console.log;
  const runBuild = options.runBuild ?? runNextBuild;
  const build = (): boolean => {
    const manifestPath = path.join(appRoot, BUILD_MANIFEST_FILE);
    fs.rmSync(manifestPath, { recursive: true, force: true });
    const inputs = buildInputs(appRoot);
    try {
      runBuild(appRoot);
      const missing = missingCustomServerArtifact(appRoot);
      if (missing !== undefined) {
        throw new Error(`[e2e] build did not produce ${missing} as a regular file.`);
      }
      if (inputs !== null) {
        const afterBuild = buildInputs(appRoot);
        if (afterBuild === null) {
          throw new Error(
            "[e2e] build inputs became unavailable during next build --webpack. " +
              "Restore access to the inputs and rerun Playwright to rebuild before starting the server.",
          );
        }
        const drift = describeBuildDrift(
          "the local .next build",
          compareBuildInputs(inputs, afterBuild),
        );
        if (drift !== null) {
          throw new Error(
            "[e2e] build inputs changed during next build --webpack. " +
              "Rerun Playwright to rebuild before starting the server.\n" +
              drift,
          );
        }
      }
      writeBuildManifest(appRoot, inputs);
      return true;
    } catch (error) {
      // A failed bundle must require rebuilding even if its source edits are reverted.
      fs.rmSync(manifestPath, { recursive: true, force: true });
      throw error;
    }
  };
  if (!fs.existsSync(path.join(appRoot, ".next", "BUILD_ID"))) {
    log("[e2e] building with next build --webpack: .next/BUILD_ID is missing.");
    return build();
  }
  const missing = missingCustomServerArtifact(appRoot);
  if (missing !== undefined) {
    log(`[e2e] rebuilding with next build --webpack: ${missing} is missing or not a regular file.`);
    return build();
  }

  const manifest = readBuildManifest(appRoot);
  const current = buildInputs(appRoot);
  if (current === null) {
    log(
      "[e2e] skipping next build --webpack: build inputs could not be listed, matching the server-identity guard.",
    );
    return false;
  }
  if (manifest === null) {
    // `next build` clears `.next` and writes BUILD_ID before it finishes, and the
    // manifest lands only after it returns. BUILD_ID without a manifest is a build
    // that was killed partway, or one made outside the harness.
    log(
      "[e2e] rebuilding with next build --webpack: .next/BUILD_ID has no build manifest " +
        "(the build was interrupted or ran outside the harness).",
    );
    return build();
  }

  const drift = compareBuildInputs(manifest, current);
  const driftDescription = describeBuildDrift("the local .next build", drift);
  if (driftDescription !== null) {
    const summary = driftDescription.split("\n", 1)[0] ?? "build inputs changed";
    log(`[e2e] rebuilding with next build --webpack: ${summary}`);
    return build();
  }

  log("[e2e] skipping next build --webpack: the recorded build inputs have no drift.");
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  ensureBuild().catch((error: Error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
