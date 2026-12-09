/**
 * `pnpm e2e:reset` — clear the e2e port/lock registry.
 *
 * The harness recovers from most crash debris on its own, but not all of it (see
 * "What this does NOT cover" below). This is the escape hatch that turns any
 * remaining wedge from an undiagnosable failure into one command. Every
 * acquisition failure in `server-identity.ts` names it.
 *
 * It first sweeps runtime records. Dead owners have their matching process group
 * terminated and awaited; a live owner makes this command refuse that registry.
 * It then removes the registry root itself at every location the harness would
 * look, including every port claim, reclaim marker, run lock and temp artifact.
 *
 * Safe to run while nothing is testing. If a run IS in flight, it loses its
 * reservation and its lock: two suites could then share one server, which is the
 * contamination the harness exists to prevent. So: only run this when no e2e run
 * is active.
 *
 * ## What IS handled automatically (do not re-fix these)
 *
 * Empty or unreadable claim files, debris of any shape at either reclaim marker,
 * ownerless and legacy-directory locks, dangling symlinks, nested leftovers, and
 * a pid recycled onto a dead owner token all recover without this command. The
 * matrix in `tests/e2e/server-identity.test.ts` asserts each of them repairs and
 * reuses the obstructed path.
 *
 * ## What this does NOT cover (for whoever picks up the hardening task)
 *
 * - **Debris that cannot be removed at all** — a registry inside a read-only
 *   parent, or files owned by another user in a shared `$TMPDIR`. `removePath`
 *   swallows the failure and the path stays occupied; this command hits the same
 *   wall and reports what it could not clear. That case needs the right user or
 *   `sudo`, and it is the only remaining "a human must delete something".
 * - **A claim whose worktree still exists is always live.** Proof of life for a
 *   port claim is "the worktree directory is still there", so a worktree that
 *   stops running e2e keeps its port for as long as it exists on disk. Harmless
 *   — everyone else claims a different port — but nothing ever reclaims it.
 * - **The 30s reclaim-marker TTL is a guess.** A reclaimer somehow slower than
 *   that could have its marker taken by another run. The critical section is
 *   three filesystem calls, so this is theoretical rather than observed.
 * - **No writable registry at all** degrades rather than recovers: the run
 *   derives a port from the hash, takes no lock, and warns. Server identity is
 *   still enforced, so a wrong build is still refused.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sweepRuntimeProcesses } from "./runtime-process";

export interface ResetResult {
  cleared: string[];
  failed: string[];
}

/** Every location `registryDir()` would consider, cleared regardless of shape. */
export async function resetRegistry(candidateOverride?: string[]): Promise<ResetResult> {
  const candidates = [
    ...new Set(
      candidateOverride ??
        [
          process.env.UNC_E2E_PORT_REGISTRY,
          path.join(os.tmpdir(), "unc-e2e-ports"),
          path.join(os.homedir(), ".cache", "unc-e2e-ports"),
        ].filter((c): c is string => c !== undefined && c !== ""),
    ),
  ];

  const exists = (p: string): boolean => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };

  const cleared: string[] = [];
  const failed: string[] = [];
  for (const dir of candidates) {
    if (!exists(dir)) continue;
    try {
      // Process records are obligations, not disposable lock debris. A live
      // owner makes the reset refuse this registry; a dead owner is terminated
      // and awaited before any path containing its workdir is removed.
      await sweepRuntimeProcesses({ registryDirectory: dir });
    } catch {
      failed.push(dir);
      continue;
    }
    try {
      // `recursive` so a file, directory, symlink or nest of leftovers all go.
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Report it below rather than throwing: the other candidates still matter.
    }
    // The filesystem is the judge, not the absence of an exception.
    if (exists(dir)) failed.push(dir);
    else cleared.push(dir);
  }
  return { cleared, failed };
}

async function main(): Promise<void> {
  const { cleared, failed } = await resetRegistry();
  if (cleared.length === 0 && failed.length === 0) {
    console.log("[e2e:reset] nothing to clear — no registry present.");
  }
  for (const dir of cleared) console.log(`[e2e:reset] cleared ${dir}`);
  for (const dir of failed) {
    console.error(
      `[e2e:reset] REFUSED OR COULD NOT CLEAR ${dir} — an e2e worker may still own a runtime, ` +
        `or the registry may not be removable. Stop the live run or check the path permissions.`,
    );
  }
  if (failed.length > 0) process.exitCode = 1;
}

// Only when run as a script, never on import (the tests import `resetRegistry`).
if (process.argv[1]?.endsWith("reset-registry.ts") === true) void main();
