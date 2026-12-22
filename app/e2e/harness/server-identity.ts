import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import { readCertificateFingerprint, oauthConfigFingerprint } from "@/server/e2e/server-identity";
import { skipE2EBranchOperations } from "@/server/git/e2e-branch-operations";
import {
  ACCOUNT_SUBDOMAINS_HOST,
  accountSubdomainsFlag,
  accountSubdomainsRollback,
  accountSubdomainsScenario,
} from "./account-subdomains";
import { remoteScenario, cutoverCase } from "./remote-scenarios";

/**
 * Single source of truth for "which server does this e2e run own?".
 *
 * Several worktrees share this machine. Playwright keeps `reuseExistingServer`
 * on locally (a rebuild per run costs minutes, and the pre-built-server
 * workaround for RAM pressure depends on reuse), so the only things that stop
 * one worktree's run from silently executing against another worktree's server
 * are (a) a URL that cannot collide and (b) a positive identity check on
 * whatever answered that URL. This module owns both.
 */

// Port window: above the conventional dev ports (3000/3001) and below Linux's
// ephemeral range (`net.ipv4.ip_local_port_range` starts at 32768), so a
// claimed port can never be taken by a kernel-assigned client port.
const PORT_BASE = 20_000;
const PORT_SPAN = 10_000;

/**
 * Where claims and locks are recorded — the first candidate we can actually
 * create, or null if none works.
 *
 * A read-only or missing temp dir must not stop anyone from running e2e: the
 * registry buys cross-worktree exclusion, and losing it costs isolation, not
 * the ability to test. Callers degrade (a derived port, no lock) and say so.
 */
export function registryDir(): string | null {
  const candidates = [
    process.env.UNC_E2E_PORT_REGISTRY,
    path.join(os.tmpdir(), "unc-e2e-ports"),
    path.join(os.homedir(), ".cache", "unc-e2e-ports"),
  ].filter((c): c is string => c !== undefined && c !== "");
  for (const dir of candidates) {
    // A file, symlink or unwritable directory at the registry path is debris
    // like any other: repair the path rather than quietly moving elsewhere, so
    // the same worktree keeps the same port across runs.
    reclaimUnlessLive(dir, REGISTRY_KIND);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {
      // Genuinely unusable (an unwritable parent): try the next candidate.
    }
  }
  return null;
}

/**
 * Where probing starts. A hash alone cannot promise uniqueness — 10 000 slots
 * collide — so this only picks the starting slot; `claimPort` does the
 * excluding.
 */
export function startSlotFor(key: string): number {
  return createHash("sha256").update(key).digest().readUInt32BE(0) % PORT_SPAN;
}

/** The directory a claim key points at (the part before the first `#`). */
function claimOwnerDir(key: string): string {
  return key.split("#")[0] ?? key;
}

/**
 * ## Every path this harness creates, reads or removes
 *
 * | # | path                                     | owner it holds | proof of life |
 * |---|------------------------------------------|----------------|---------------|
 * | 1 | the registry root itself                 | n/a (a usable directory) | it IS a writable directory |
 * | 2 | `<registry>/<port>`                      | server key     | the key's worktree directory still exists |
 * | 3 | `<registry>/<port>.reclaiming`           | a reclaim in progress | created within the TTL |
 * | 4 | `<registry>/<slug>.run-lock`             | owner token    | that process is still running |
 * | 5 | `<registry>/<slug>.run-lock/owner`       | owner token (legacy directory lock) | as #4 |
 * | 6 | `<registry>/<slug>.run-lock.reclaiming`  | a reclaim in progress | created within the TTL |
 * | 7 | `<registry>/<slug>.run-lock.<pid>.tmp`   | nothing — ours, transient | never alive |
 * | 8 | `<appRoot>/.next/unc-build-inputs.json`  | nothing — data we rewrite | never alive |
 * | 9 | `<registry>/<hash>.gitlab-ca`            | CA for one server key | certificate is unexpired |
 * | 10 | `<registry>/<hash>.gitlab-ca.minting`   | a CA mint in progress | created within the TTL |
 * | 11 | `<registry>/<hash>.gitlab-ca.*.tmp`     | nothing — ours, transient | never alive |
 * | 12 | `<registry>/<hash>.launch-lock`         | owner token    | as #4 |
 * | 13 | `<registry>/<hash>.launch-lock.reclaiming` | a reclaim in progress | created within the TTL |
 * | 14 | `<registry>/<hash>.launch-lock.<pid>.tmp` | nothing — ours, transient | never alive |
 *
 * ## One predicate, one action
 *
 * Five rounds of review found the same defect five times, each a different path,
 * because each site kept its own idea of what it might find and what to do about
 * it. So there is now exactly one question — **is this a valid, parseable owner
 * that is provably alive?** — and exactly one answer for everything else:
 * reclaim it. Absent, empty, junk, wrong shape, unreadable, dangling symlink,
 * unparseable, parseable-but-dead: all one category, no path exempt. What
 * differs between paths is only WHAT counts as proof of life, and that is a
 * parameter (`PathKind`), not a code path.
 *
 * `tests/e2e/server-identity.test.ts` drives that table against every shape a
 * crash can leave, asserting the obstructed path itself is repaired and reused.
 */
type PathShape = "absent" | "file" | "dir" | "other";

function shapeOf(p: string): PathShape {
  try {
    const stat = fs.lstatSync(p);
    if (stat.isDirectory()) return "dir";
    if (stat.isFile()) return "file";
    return "other"; // Symlink (dangling or not), socket, device…
  } catch {
    return "absent";
  }
}

/**
 * Remove whatever is at `p` — file, directory, symlink, or nothing.
 * `recursive` is what makes this shape-blind: a plain `rmSync` on a directory
 * throws EISDIR, which is how "recover from debris" became "every run in this
 * worktree fails until a human intervenes".
 */
function removePath(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    // Unremovable (a read-only parent, say). Callers treat the path as occupied
    // rather than pretending it is free.
  }
}

/** Text at a path, or null for anything that is not readable text with content. */
function readTextAt(p: string): string | null {
  try {
    const raw = fs.readFileSync(p, "utf8").trim();
    return raw === "" ? null : raw;
  } catch {
    return null; // Absent, a directory, unreadable, or a dangling symlink.
  }
}

/**
 * How far AHEAD of us a timestamp may sit and still count as "just now".
 *
 * `Date.now()` truncates to whole milliseconds while `mtimeMs` carries the
 * kernel's sub-millisecond fraction, so a path created microseconds ago
 * legitimately reads a few TENTHS negative — measured at ~70% of fresh
 * `mkdir`s on ext4. Treating that as future-dated made a marker taken moments
 * ago look INFINITELY old, so the next reclaimer walked straight through it:
 * precisely the double-reclaim race the marker exists to close.
 *
 * A second is orders of magnitude above timestamp precision and far below any
 * clock skew worth expiring a marker for, so it separates the two cleanly.
 */
const FUTURE_SLACK_MS = 1_000;

function ageMsOf(p: string): number {
  try {
    const age = Date.now() - fs.statSync(p).mtimeMs;
    // Genuinely future-dated (a skewed clock on a shared registry): expired, so
    // it can never pin the path forever. Merely sub-millisecond ahead: fresh.
    if (age < -FUTURE_SLACK_MS) return Number.POSITIVE_INFINITY;
    return Math.max(0, age);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * What "alive" means at a given path. The only thing that varies between the
 * eight paths above; everything else about recovery is shared.
 */
interface PathKind {
  readOwner: (p: string) => string | null;
  isAlive: (owner: string, p: string) => boolean;
}

/** #2 — a claim is alive while the worktree that made it still exists. */
const CLAIM_KIND: PathKind = {
  readOwner: readTextAt,
  isAlive: (owner) => fs.existsSync(claimOwnerDir(owner)),
};

/** #4/#5/#12 — a lock is alive while its owning PROCESS is. */
const LOCK_KIND: PathKind = {
  readOwner: (p) =>
    readTextAt(p) ?? (shapeOf(p) === "dir" ? readTextAt(path.join(p, "owner")) : null),
  isAlive: (owner) => tokenIsAlive(owner),
};

/** #3/#6/#13 — a reclaim marker is alive only while it is young. */
function markerKind(ttlMs: number): PathKind {
  return {
    readOwner: (p) => (shapeOf(p) === "dir" ? "reclaiming" : null),
    isAlive: (_owner, p) => ageMsOf(p) <= ttlMs,
  };
}

/** #7/#8/#14 — ours and transient: nothing here is ever worth keeping. */
const TRANSIENT_KIND: PathKind = { readOwner: () => null, isAlive: () => false };

/** #1 — the registry root is "alive" exactly when it is a usable directory. */
const REGISTRY_KIND: PathKind = {
  readOwner: (p) => {
    if (shapeOf(p) !== "dir") return null;
    try {
      fs.accessSync(p, fs.constants.W_OK);
      return "registry";
    } catch {
      return null;
    }
  },
  isAlive: () => true,
};

/**
 * The one predicate. Everything that is not a provably-live owner is
 * reclaimable — there is no third category.
 */
export function classifyPath(p: string, kind: PathKind): "free" | "live" | "reclaimable" {
  if (shapeOf(p) === "absent") return "free";
  const owner = kind.readOwner(p);
  if (owner === null) return "reclaimable";
  return kind.isAlive(owner, p) ? "live" : "reclaimable";
}

/**
 * The one action. Leaves live state strictly alone; clears everything else.
 * Returns true when the path is now free to use.
 */
export function reclaimUnlessLive(p: string, kind: PathKind): boolean {
  const state = classifyPath(p, kind);
  if (state === "free") return true;
  if (state === "live") return false;
  removePath(p);
  return shapeOf(p) === "absent";
}

/**
 * Create a path holding `content`, atomically, or fail because someone else
 * holds it.
 *
 * The content is written to a temp file first and `link`ed into place, so the
 * path is observable only once it already holds its owner. Both claims and locks
 * use this: a `wx`-create writes AFTER creating, which leaves an empty file if
 * the process dies in between — an owner nobody can identify, which no amount of
 * downstream tolerance can attribute, and which therefore leaked a slot forever.
 */
export function createExclusive(p: string, content: string): boolean {
  // Deterministic: one temp per (path, process). Unique across concurrent
  // processes by pid and across targets by `p`, so it needs no clock — which
  // also means a test can name it and assert it was cleaned up.
  const temp = `${p}.${String(process.pid)}.tmp`;
  reclaimUnlessLive(temp, TRANSIENT_KIND);
  try {
    fs.writeFileSync(temp, `${content}\n`);
    fs.linkSync(temp, p);
    return true;
  } catch {
    return false;
  } finally {
    removePath(temp);
  }
}

/**
 * Take a reclaim marker, clearing a dead one first. Returns false only when a
 * LIVE marker is held by another process.
 */
function acquireMarker(marker: string, ttlMs: number): boolean {
  if (!reclaimUnlessLive(marker, markerKind(ttlMs))) return false;
  try {
    fs.mkdirSync(marker);
    return true;
  } catch {
    return false;
  }
}

/** Write a file over whatever is at the path — including a directory. */
function writeFileOverAnyShape(p: string, data: string): void {
  reclaimUnlessLive(p, TRANSIENT_KIND);
  fs.writeFileSync(p, data);
}

/** Sleep without going async: acquisition is a synchronous config-time step. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export type ReclaimOutcome = "free" | "live" | "busy";

/**
 * THE reclaim routine for contended owner paths (#2 claims, #4/#5 locks).
 *
 * Classify → if not live, re-classify inside a marker and only then remove. The
 * marker closes the window where two reclaimers both see dead state, both
 * delete, and both believe they took the path; the re-read inside it means a
 * path that was retaken meanwhile is left alone. `createExclusive` decides the
 * winner afterwards, so this never has to hand out ownership itself.
 *
 * Policy — what proves life, and how long a reclaim may run — is passed in.
 */
export function reclaimGuarded(p: string, kind: PathKind, ttlMs: number): ReclaimOutcome {
  const state = classifyPath(p, kind);
  if (state === "free") return "free";
  if (state === "live") return "live";

  const marker = `${p}.reclaiming`;
  if (!acquireMarker(marker, ttlMs)) return "busy";
  try {
    // Re-read under the marker: the path may have been retaken since.
    const now = classifyPath(p, kind);
    if (now === "live") return "live";
    if (now === "free") return "free";
    removePath(p);
    return shapeOf(p) === "absent" ? "free" : "live";
  } finally {
    removePath(marker);
  }
}

/**
 * Claim a port for `key`, atomically and idempotently.
 *
 * `writeFileSync(..., { flag: "wx" })` is a filesystem-level compare-and-set:
 * exactly one process can create a given claim file. Everyone else reads it and
 * either recognises their own key (same run, another process) or walks on. Two
 * different keys therefore cannot end up on one port, hash collision or not.
 *
 * The same key intentionally gets the same port — the runner and its workers,
 * and sequential runs of one worktree, all mean one server. Two runs of the same
 * key at the SAME time would mean one server driven by two runners, which
 * `acquireRunLock` refuses separately.
 */
export function claimPort(key: string, dir: string | null = registryDir()): number {
  const start = startSlotFor(key);
  if (dir === null) {
    // Nowhere to record a claim. Fall back to the hash alone: it still separates
    // worktrees in the common case, and the identity guard still refuses a
    // server that is not this build. Better than refusing to run at all.
    console.warn(
      "[e2e] no writable registry directory: falling back to a hash-derived port with no " +
        "cross-worktree reservation. Set UNC_E2E_PORT_REGISTRY to a writable path to restore it.",
    );
    return PORT_BASE + start;
  }
  // One pass over the window, with a little headroom for slots that need a
  // reclaim first. No "wait for a half-written claim" retry exists any more:
  // `createExclusive` means a claim is never observable without its owner.
  const maxAttempts = PORT_SPAN * 2;
  let slot = 0;
  for (let attempt = 0; attempt < maxAttempts && slot < PORT_SPAN; attempt++) {
    const port = PORT_BASE + ((start + slot) % PORT_SPAN);
    const claimFile = path.join(dir, String(port));

    if (createExclusive(claimFile, key)) return port;

    const owner = readTextAt(claimFile);
    if (owner === key) return port; // Ours already: same runner, another process.

    const outcome = reclaimGuarded(claimFile, CLAIM_KIND, RECLAIM_TTL_MS);
    if (outcome === "free") continue; // Debris cleared — retake this very slot.
    // "live": a worktree that still exists holds it. "busy": someone else is
    // mid-reclaim and will win the create. Either way, try the next slot.
    slot++;
  }
  throw new Error(
    `[e2e] could not claim a port in ${String(PORT_BASE)}-${String(PORT_BASE + PORT_SPAN - 1)} for ${key}. ` +
      `Registry ${dir} appears full. Run \`pnpm e2e:reset\` to clear it (safe when no e2e run is ` +
      `active), or set PLAYWRIGHT_BASE_URL explicitly.`,
  );
}

/**
 * The `app/` package directory, resolved through symlinks so both sides of the
 * identity comparison are spelled the same way. `process.cwd()` is already
 * load-bearing for the harness (`E2E_MIGRATIONS_FOLDER`); this makes the
 * assumption explicit instead of silently deriving a wrong port from a wrong
 * directory.
 */
export function resolveAppRoot(): string {
  const cwd = fs.realpathSync(process.cwd());
  if (!fs.existsSync(path.join(cwd, "playwright.config.ts"))) {
    throw new Error(
      `[e2e] working directory ${cwd} is not the app/ package (no playwright.config.ts). ` +
        `Run the suite from app/, e.g. \`pnpm test:e2e\` or \`pnpm -C app test:e2e\`.`,
    );
  }
  return cwd;
}

export function e2eDbMode(): string {
  return process.env.E2E_DB ?? "pglite";
}

export function slackOriginScenario(): string {
  return process.env.E2E_SLACK_ORIGIN_SCENARIO ?? "unhealthy";
}

/**
 * The worktree and process-level scenarios identify the app, scratch DB, CA,
 * fake providers and locks for a run.
 */
export function serverKey(appRoot: string = resolveAppRoot()): string {
  const realGit = process.env.E2E_DB && !skipE2EBranchOperations() ? "#real-git" : "";
  const tenant = accountSubdomainsRollback()
    ? "#account-subdomains-rollback"
    : accountSubdomainsScenario()
      ? "#account-subdomains"
      : "";
  const scenario = remoteScenario();
  const variant = scenario === "cutover" ? `#${cutoverCase()}` : "";
  const remote = scenario === null ? "" : `#remote-${scenario}${variant}`;
  return `${appRoot}#${e2eDbMode()}#${slackOriginScenario()}${tenant}${remote}${realGit}`;
}

/** Stable CA storage for the server identified by `key`. */
export function fakeGitLabCaDirectory(
  key: string = serverKey(),
  dir: string | null = registryDir(),
): string | null {
  if (dir === null) return null;
  const slug = createHash("sha256").update(key).digest("hex");
  return path.join(dir, `${slug}.gitlab-ca`);
}

/**
 * Base URL for the run.
 *
 * The resolved value is written back to `process.env.PLAYWRIGHT_BASE_URL` so
 * every worker process (forked from the runner, inheriting its env) and the
 * webServer child agree on one URL instead of re-resolving against a registry
 * that could have changed underneath them.
 */
export function resolveBaseURL(): string {
  const override = process.env.PLAYWRIGHT_BASE_URL;
  const tenant = accountSubdomainsScenario();
  if (override !== undefined && override !== "") {
    if (tenant) {
      const url = URL.parse(override);
      if (
        !url?.port ||
        url.port === "0" ||
        override !== `http://${ACCOUNT_SUBDOMAINS_HOST}:${url.port}`
      ) {
        throw new Error(
          `The account-subdomains scenario requires PLAYWRIGHT_BASE_URL=http://${ACCOUNT_SUBDOMAINS_HOST}:<port> (or unset it for a claimed port).`,
        );
      }
    }
    return override;
  }
  const hostname = tenant ? ACCOUNT_SUBDOMAINS_HOST : "127.0.0.1";
  const baseURL = `http://${hostname}:${String(claimPort(serverKey()))}`;
  process.env.PLAYWRIGHT_BASE_URL = baseURL;
  return baseURL;
}

/** Before Chromium starts, the runner connects directly to the bound socket. */
export function serverProbeBaseURL(baseURL: string): string {
  if (!accountSubdomainsScenario()) return baseURL;
  const url = new URL(baseURL);
  url.hostname = "127.0.0.1";
  return url.origin;
}

/**
 * Exclusive right to DRIVE the server at `baseURL` for the length of a run.
 *
 * Identity answers "is this the build I meant?" but not "is someone else
 * already using it?". Two runs of the same worktree, mode and scenario resolve
 * to the same port on purpose (sequential reuse is the point), and both would
 * pass every identity check while mutating one PGlite process: two onboarding
 * projects racing on first-run state, two suites seeding over each other.
 *
 * ## Crash safety
 *
 * This lock stands between every developer and their ability to run e2e, so the
 * question for each step is "SIGKILL here — does the next run recover with no
 * human intervention?".
 *
 *   acquire: write temp (token inside) → stray temp, swept when its token dies
 *            link(temp → lock)         → ATOMIC. Before: no lock. After: a
 *                                        complete lock owned by a dead process,
 *                                        reclaimed by token liveness.
 *            unlink temp               → stray temp only.
 *   reclaim: mkdir(mutex)              → leaked mutex, bounded by RECLAIM_TTL_MS
 *            unlink stale lock         → no lock; anyone can acquire
 *            link(temp → lock)         → as above
 *            rmdir(mutex)              → leaked mutex, bounded
 *   release: read owner, unlink if ours→ lock with a dead token, reclaimed
 *
 * The lock is a FILE created by `link`, never a directory created and then
 * filled in: `mkdir` + write leaves an OWNERLESS lock if the process dies
 * between them, and an ownerless lock is unreclaimable — every later run reports
 * that "a starting run" holds the server until a human deletes it. `link` makes
 * the lock observable only once it already contains its owner.
 *
 * The owner token is boot id + pid + process start time, because pids are
 * recycled: a lock remembering only a number can be inherited by an unrelated
 * process and held hostage.
 *
 * The one timeout in the design is the reclaim mutex, which exists so two
 * runners cannot both unlink a stale lock and both believe they took it. Its
 * critical section is three filesystem calls — no I/O wait, no network, no
 * build — so 30s is about four orders of magnitude more than it can legitimately
 * need, and a crashed reclaimer unblocks everyone within that bound.
 */
const RECLAIM_TTL_MS = 30_000;

export function runLockFor(baseURL: string, dir: string): string {
  return path.join(dir, `${baseURL.replace(/[^a-zA-Z0-9]+/g, "-")}.run-lock`);
}

function bootId(): string {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "no-boot-id";
  }
}

/**
 * Start time of `pid` in clock ticks since boot (`/proc/<pid>/stat` field 22),
 * or null when the process does not exist. Read past the comm field, which may
 * itself contain spaces and parentheses.
 */
export function processStartTime(pid: number): string | null {
  return processStat(pid)?.startTime ?? null;
}

/**
 * The `/proc/<pid>/stat` fields this harness reads: state (field 3), process
 * group (field 5) and start time (field 22). Null when the process does not
 * exist or there is no `/proc`.
 */
export function processStat(
  pid: number,
): { state: string; pgrp: number; startTime: string | null } | null {
  let stat: string;
  try {
    stat = fs.readFileSync(`/proc/${String(pid)}/stat`, "utf8");
  } catch {
    return null;
  }
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return {
    state: fields[0] ?? "",
    pgrp: Number.parseInt(fields[2] ?? "", 10),
    startTime: fields[19] ?? null,
  };
}

/**
 * A zombie (`Z`) or dead (`X`) entry has exited; its `/proc` entry lingers only
 * until a parent reaps it, which an orphan in a container may wait on forever.
 */
export function processStateIsExited(state: string): boolean {
  return state === "Z" || state === "X";
}

/** Identity of a process that cannot be reused, unlike a bare pid. */
export function ownerToken(pid: number = process.pid): string | null {
  const started = processStartTime(pid);
  if (started === null) return null;
  return `${bootId()}:${String(pid)}:${started}`;
}

/**
 * The token actually written into a lock. Off Linux there is no `/proc`, so
 * `ownerToken()` is null for every pid and this degrades to a bare pid — which
 * accepts the pid-reuse window `ownerToken` exists to close, the best available
 * where the kernel exposes no start time.
 *
 * Callers must go through this rather than spelling the fallback themselves:
 * a lock written with one form and compared against the other never matches,
 * so the lock silently stops working on exactly the platforms that need it.
 */
export function lockOwnerToken(): string {
  return ownerToken() ?? `no-proc:${String(process.pid)}:0`;
}

export function tokenIsAlive(token: string): boolean {
  const parts = token.split(":");
  const pid = Number.parseInt(parts[1] ?? "", 10);
  if (!Number.isFinite(pid)) return false;
  const current = ownerToken(pid);
  if (current === null) {
    // No /proc entry. On Linux that means gone; where /proc is absent for every
    // pid, fall back to signal-0 liveness and accept the pid-reuse window.
    if (processStartTime(process.pid) !== null) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }
  if (current !== token) return false;
  const stat = processStat(pid);
  return stat !== null && !processStateIsExited(stat.state);
}

/**
 * What a contended owner lock does when a LIVE run holds it: return to retry
 * (after the caller has waited however it chooses), or throw to refuse.
 */
type OnLiveHolder = (holder: string | null) => void;

/**
 * The one acquisition loop behind every owner lock (#4 run lock, #12 launch
 * lock): create it, or clear debris / a dead owner and retry, or defer to
 * `onLive` while a live owner holds it.
 */
function acquireOwnerLock(lock: string, ttlMs: number, onLive: OnLiveHolder): string {
  const mine = lockOwnerToken();
  // A crashed reclaimer leaves a mutex that expires after ttlMs. Waiting across
  // that window costs a rare few seconds; NOT waiting costs an innocent run a
  // spurious failure with a baffling cause, which is worse.
  let deadline = Date.now() + ttlMs + 5_000;
  for (;;) {
    if (createExclusive(lock, mine)) return lock;

    const holder = LOCK_KIND.readOwner(lock);
    if (holder === null && shapeOf(lock) === "absent") {
      // No token in either shape: debris from an interrupted create, or a
      // directory left by the earlier directory-based implementation. Remove it
      // rather than letting it wedge the worktree forever.
      removePath(lock);
      if (Date.now() < deadline) continue;
      throw new Error(
        `[e2e] could not clear an unreadable run lock at ${lock}. Run \`pnpm e2e:reset\` and re-run.`,
      );
    }
    const outcome = reclaimGuarded(lock, LOCK_KIND, ttlMs);
    if (outcome === "free") continue;
    if (outcome === "live") {
      onLive(holder);
      // A live holder is not a stuck reclaim: restart the reclaim budget.
      deadline = Date.now() + ttlMs + 5_000;
      continue;
    }

    // Another process is mid-reclaim. It either finishes in milliseconds or it
    // died holding the mutex, in which case the mutex expires on its own.
    if (Date.now() >= deadline) {
      throw new Error(
        `[e2e] a crashed run's lock at ${lock} is being reclaimed and the reclaim did not ` +
          `finish within ${String(Math.round((ttlMs + 5_000) / 1000))}s.\n` +
          `This clears itself — the stale marker expires on its own — so simply re-run. ` +
          `If it somehow persists, \`pnpm e2e:reset\` clears the registry outright.`,
      );
    }
    sleepSync(250);
  }
}

export function acquireRunLock(
  baseURL: string,
  dir: string | null = registryDir(),
  opts: { reclaimTtlMs?: number } = {},
): string | null {
  if (dir === null) {
    console.warn(
      "[e2e] no writable registry directory: running WITHOUT the concurrent-run lock. " +
        "Server identity is still enforced; avoid running two suites against one server.",
    );
    return null;
  }
  return acquireOwnerLock(
    runLockFor(baseURL, dir),
    opts.reclaimTtlMs ?? RECLAIM_TTL_MS,
    (holder) => {
      throw new Error(
        `[e2e] ANOTHER RUN OWNS ${baseURL}: ${holder ?? "a live run"} is already driving that server.\n` +
          `Two runners against one server share its database, so both results are worthless — the ` +
          `second run would seed over the first's fixtures and race its onboarding state.\n` +
          `Wait for that run to finish, or give this run its own server with ` +
          `PLAYWRIGHT_BASE_URL=http://127.0.0.1:<port>. If you are sure no other run is active, ` +
          `this is stale state: \`pnpm e2e:reset\` clears it.`,
      );
    },
  );
}

export function launchLockFor(key: string, dir: string): string {
  return path.join(dir, `${createHash("sha256").update(key).digest("hex")}.launch-lock`);
}

/**
 * Exclusive right to LAUNCH a run of the server identified by `key`, taken by
 * `run-playwright.ts` before anything the runs of one key share: the fake
 * GitLab CA, the OAuth port claims, and the fakes listening on them. Held until
 * Playwright has exited and both fakes are closed.
 *
 * Unlike the run lock this WAITS for a live holder instead of refusing: the
 * runs of one key cannot run side by side (one port, one fake origin baked into
 * the reused server's OAuth fingerprint, one database), so the second queues.
 * Release with `releaseRunLock` — ownership is checked the same way.
 */
export function acquireLaunchLock(
  key: string = serverKey(),
  dir: string | null = registryDir(),
  opts: { reclaimTtlMs?: number; pollMs?: number } = {},
): string | null {
  if (dir === null) {
    console.warn(
      "[e2e] no writable registry directory: launching WITHOUT the launch queue. " +
        "A concurrent run of this worktree will fail to bind the OAuth fixture ports.",
    );
    return null;
  }
  const pollMs = opts.pollMs ?? 1_000;
  let announced = false;
  return acquireOwnerLock(
    launchLockFor(key, dir),
    opts.reclaimTtlMs ?? RECLAIM_TTL_MS,
    (holder) => {
      if (!announced) {
        announced = true;
        console.log(
          `[e2e] another run of ${key} (${holder ?? "a live run"}) is active; ` +
            `waiting for it to finish…`,
        );
      }
      sleepSync(pollMs);
    },
  );
}

/**
 * Release only OUR lock.
 *
 * Teardown and the process-exit backstop both call this, and back-to-back runs
 * interleave: the next run can take the lock after this run's teardown and
 * before this process actually exits. An unconditional delete would then remove
 * a live run's lock and quietly re-open the door to two runners on one server.
 * Both callers recompute the same token from their own process, so nothing has
 * to be passed between them.
 */
export function releaseRunLock(lock: string | null): void {
  if (lock === null) return;
  const holder = LOCK_KIND.readOwner(lock);
  const mine = lockOwnerToken();
  if (holder !== null && holder !== mine) return; // Someone else's run now.
  removePath(lock);
}

/**
 * What actually gets baked into the server build.
 *
 * An allow-list, not a deny-list: "everything tracked except e2e/ and tests/"
 * counts `README.md` as a build input, so editing a doc refuses a perfectly good
 * server and forces a pointless rebuild. People route around a guard that costs
 * them minutes for nothing, and a routed-around guard protects no one.
 *
 * `drizzle/` is in because the server executes those migrations at startup;
 * `package.json`/lockfile/tsconfig are in because they change what the bundle
 * contains. Specs, unit tests, scripts and configs for other tools are out:
 * they run in the runner process, never inside the built server.
 */
const BUILD_INPUT_DIRS = ["src/", "public/", "drizzle/"];
const BUILD_INPUT_FILES = [
  "server.ts",
  "scripts/build-server.mjs",
  "next.config.ts",
  "postcss.config.mjs",
  "tsconfig.json",
  "tsconfig.build.json",
  "package.json",
  "pnpm-lock.yaml",
  "components.json",
];

export function isBuildInput(file: string): boolean {
  return BUILD_INPUT_DIRS.some((dir) => file.startsWith(dir)) || BUILD_INPUT_FILES.includes(file);
}

export const BUILD_MANIFEST_FILE = ".next/unc-build-inputs.json";
export const CUSTOM_SERVER_ENTRY = ".next/unc-server/server.cjs";

/** The linked map and its JS must both be regular files. */
export function missingCustomServerArtifact(appRoot: string): string | undefined {
  return [CUSTOM_SERVER_ENTRY, `${CUSTOM_SERVER_ENTRY}.map`].find(
    (file) => shapeOf(path.join(appRoot, file)) !== "file",
  );
}

/**
 * Build inputs that exist on disk, as git sees the tree (tracked + new). A
 * tracked file deleted from the working tree is left out, which the comparison
 * reports as a removal.
 */
function listBuildInputs(appRoot: string): string[] | null {
  let listed: string;
  try {
    listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: appRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    return null; // No git here; the build-id check still applies.
  }
  const files = listed
    .split("\0")
    .filter((file) => file !== "" && isBuildInput(file) && fs.existsSync(path.join(appRoot, file)));
  return files.length === 0 ? null : files;
}

/**
 * Current build inputs: path → git blob id of the working-tree content.
 *
 * Content, not mtime, so a build made in one checkout is accepted by another
 * checkout of the same tree: CI builds once and hands `.next` to every shard,
 * and a checkout or rebase that leaves a file's content alone keeps its build.
 */
export function buildInputs(appRoot: string): Record<string, string> | null {
  const files = listBuildInputs(appRoot);
  if (files === null) return null;
  const withNewline = files.find((file) => file.includes("\n"));
  if (withNewline !== undefined) {
    throw new Error(
      `[e2e] build input ${JSON.stringify(withNewline)} has a newline in its name, which ` +
        `\`git hash-object --stdin-paths\` cannot take. Rename it.`,
    );
  }
  // Absolute paths: --stdin-paths resolves relative ones against the repository
  // top level, not the cwd, and the app is a subdirectory of the repository.
  const hashes = execFileSync("git", ["hash-object", "--stdin-paths"], {
    cwd: appRoot,
    encoding: "utf8",
    input: files.map((file) => path.join(appRoot, file)).join("\n"),
    maxBuffer: 32 * 1024 * 1024,
  })
    .trim()
    .split("\n");
  if (hashes.length !== files.length) {
    throw new Error(
      `[e2e] git hash-object returned ${String(hashes.length)} ids for ${String(files.length)} build inputs.`,
    );
  }
  const inputs: Record<string, string> = {};
  files.forEach((file, i) => {
    inputs[file] = hashes[i] ?? "";
  });
  return inputs;
}

/** Current build inputs: path → mtime. Only for a build that has no manifest. */
export function buildInputMtimes(appRoot: string): Record<string, number> | null {
  const files = listBuildInputs(appRoot);
  if (files === null) return null;
  const inputs: Record<string, number> = {};
  for (const file of files) inputs[file] = fs.statSync(path.join(appRoot, file)).mtimeMs;
  return inputs;
}

/**
 * Persist build inputs for later content comparisons, including deleted files.
 * The harness supplies its pre-build snapshot after compilation. Manual callers
 * can omit the snapshot to capture the current inputs.
 */
export function writeBuildManifest(
  appRoot: string = resolveAppRoot(),
  inputs: Record<string, string> | null = buildInputs(appRoot),
): void {
  if (inputs === null) return;
  writeFileOverAnyShape(path.join(appRoot, BUILD_MANIFEST_FILE), JSON.stringify(inputs));
}

export function readBuildManifest(appRoot: string): Record<string, string> | null {
  try {
    const parsed: JsonValue = JSON.parse(
      fs.readFileSync(path.join(appRoot, BUILD_MANIFEST_FILE), "utf8"),
    );
    const shape = z.record(z.string(), z.string()).safeParse(parsed);
    return shape.success ? shape.data : null;
  } catch {
    return null;
  }
}

export interface BuildDrift {
  removed: string[];
  added: string[];
  modified: string[];
  /** True when comparing against mtimes only, which cannot see removals. */
  degraded: boolean;
}

/** Compare the build's recorded input contents with what is on disk now. */
export function compareBuildInputs(
  manifest: Record<string, string>,
  current: Record<string, string> | null,
): BuildDrift | null {
  if (current === null) return null;
  const removed = Object.keys(manifest).filter((file) => !(file in current));
  const added = Object.keys(current).filter((file) => !(file in manifest));
  const modified = Object.entries(current)
    .filter(([file, hash]) => file in manifest && hash !== manifest[file])
    .map(([file]) => file);
  return { removed, added, modified, degraded: false };
}

/**
 * The check for a server built outside the harness (a manual `next build`),
 * which left no manifest: "is anything newer than the build". It still catches
 * edits, but a deletion is invisible to it, so the drift says it is degraded.
 */
export function compareBuildMtimes(
  current: Record<string, number> | null,
  buildMtimeMs: number | null,
): BuildDrift | null {
  if (current === null || buildMtimeMs === null) return null;
  const modified = Object.entries(current)
    .filter(([, mtime]) => mtime > buildMtimeMs)
    .map(([file]) => file);
  return { removed: [], added: [], modified, degraded: true };
}

function sample(files: string[]): string {
  const shown = files.slice(0, 3).join(", ");
  return files.length > 3 ? `${shown} (+${String(files.length - 3)} more)` : shown;
}

/** Pure half of the check, so every branch is testable without a worktree. */
export function describeBuildDrift(baseURL: string, drift: BuildDrift | null): string | null {
  if (drift === null) return null;
  const parts: string[] = [];
  if (drift.removed.length > 0) parts.push(`deleted: ${sample(drift.removed)}`);
  if (drift.added.length > 0) parts.push(`added: ${sample(drift.added)}`);
  if (drift.modified.length > 0) parts.push(`modified: ${sample(drift.modified)}`);
  if (parts.length === 0) return null;
  return (
    `[e2e] SOURCE DOES NOT MATCH BUILD on ${baseURL}:\n  ${parts.join("\n  ")}\n` +
    `The build id still matches, so nothing else would have noticed — the specs, and any ` +
    `screenshot baseline they record, would exercise code this worktree no longer contains.\n` +
    `Stop the running server so Playwright rebuilds (or rebuild it yourself), then re-run.` +
    (drift.degraded
      ? `\nNote: with no build manifest this compares mtimes, and git restamps them, so a ` +
        `checkout/rebase trips this even when content is unchanged. The fix is the same rebuild.`
      : "")
  );
}

/** Build id of the production build sitting in this worktree, if any. */
export function readLocalBuildId(appRoot: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(appRoot, ".next", "BUILD_ID"), "utf8").trim();
    return raw === "" ? null : raw;
  } catch {
    return null;
  }
}

export const serverIdentitySchema = z.object({
  worktree: z.string(),
  buildId: z.string().nullable(),
  caFingerprint: z.string().nullable(),
  oauthConfigFingerprint: z.string(),
  e2eDb: z.string(),
  slackOriginScenario: z.string(),
  pid: z.number(),
  startedAt: z.string(),
});
export type ServerIdentity = z.infer<typeof serverIdentitySchema>;

export interface ExpectedIdentity {
  worktree: string;
  buildId: string | null;
  caFingerprint: string | null;
  oauthConfigFingerprint: string;
  e2eDb: string;
  slackOriginScenario: string;
}

/** What THIS run intends to test, mirroring playwright.config.ts's defaults. */
export function expectedIdentity(): ExpectedIdentity {
  const appRoot = resolveAppRoot();
  return {
    worktree: appRoot,
    buildId: readLocalBuildId(appRoot),
    caFingerprint: readCertificateFingerprint(process.env.NODE_EXTRA_CA_CERTS),
    // Cloud origin and access come from the runner environment, just like
    // webServerEnv(); config pins the callback origin and account subdomains.
    oauthConfigFingerprint: oauthConfigFingerprint({
      ...process.env,
      UNC_PUBLIC_URL: new URL(resolveBaseURL()).origin,
      UNC_ACCOUNT_SUBDOMAINS: accountSubdomainsFlag(),
    }),
    e2eDb: e2eDbMode(),
    slackOriginScenario: slackOriginScenario(),
  };
}

function killHint(actual: ServerIdentity): string {
  return (
    `The server answering is pid ${String(actual.pid)}, started ${actual.startedAt}, ` +
    `serving ${actual.worktree}. Kill that process (or point this run elsewhere with ` +
    `PLAYWRIGHT_BASE_URL=http://127.0.0.1:<port>) and re-run.`
  );
}

/**
 * Pure comparison, so every failure mode is unit-testable without a server.
 * Returns null when the run may proceed.
 */
export function describeIdentityMismatch(
  baseURL: string,
  expected: ExpectedIdentity,
  actual: ServerIdentity,
): string | null {
  if (actual.worktree !== expected.worktree) {
    return (
      `[e2e] FOREIGN SERVER on ${baseURL}: it was started from a different worktree.\n` +
      `  this run's worktree: ${expected.worktree}\n` +
      `  answering worktree:  ${actual.worktree}\n` +
      `Every spec would have run against that worktree's build, and any regenerated screenshot ` +
      `baseline would have been captured from its code.\n${killHint(actual)}`
    );
  }
  if (actual.e2eDb !== expected.e2eDb) {
    return (
      `[e2e] WRONG SERVER MODE on ${baseURL}: E2E_DB mismatch.\n` +
      `  this run expects: ${expected.e2eDb}\n  server was started with: ${actual.e2eDb}\n` +
      killHint(actual)
    );
  }
  if (actual.slackOriginScenario !== expected.slackOriginScenario) {
    return (
      `[e2e] WRONG SERVER SCENARIO on ${baseURL}: E2E_SLACK_ORIGIN_SCENARIO mismatch.\n` +
      `  this run expects: ${expected.slackOriginScenario}\n` +
      `  server was started with: ${actual.slackOriginScenario}\n` +
      `The origin-health branches are a server-process configuration, so a reused server from the ` +
      `other branch silently tests the opposite scenario.\n${killHint(actual)}`
    );
  }
  if (actual.oauthConfigFingerprint !== expected.oauthConfigFingerprint) {
    return (
      `[e2e] WRONG SERVER OAUTH CONFIG on ${baseURL}: OAuth routing, provider configuration, or unc cloud access differs.\n` +
      `Restart the app through pnpm test:e2e so it uses this run's fake forge.\n` +
      killHint(actual)
    );
  }
  if (actual.caFingerprint !== expected.caFingerprint) {
    return (
      `[e2e] WRONG SERVER CA on ${baseURL}: NODE_EXTRA_CA_CERTS fingerprint mismatch.\n` +
      `  this run expects: ${expected.caFingerprint ?? "no CA"}\n` +
      `  server trusts: ${actual.caFingerprint ?? "no CA"}\n` +
      `The fake GitLab leaf would be signed by a CA the reused server does not trust.\n` +
      killHint(actual)
    );
  }
  if (expected.buildId !== null && actual.buildId !== null && actual.buildId !== expected.buildId) {
    return (
      `[e2e] STALE BUILD on ${baseURL}: the server is serving an older build of this worktree.\n` +
      `  build in .next/BUILD_ID: ${expected.buildId}\n` +
      `  build the server booted: ${actual.buildId}\n` +
      `Playwright reused a running server instead of building, so the specs would have exercised ` +
      `code this worktree no longer contains.\n${killHint(actual)}`
    );
  }
  return null;
}

export const IDENTITY_PATH = "/api/e2e/server-identity";

async function fetchIdentity(baseURL: string): Promise<ServerIdentity> {
  const url = new URL(IDENTITY_PATH, baseURL).toString();
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    throw new Error(
      `[e2e] ${url} did not answer (${error instanceof Error ? error.message : String(error)}). ` +
        `This probe runs only after Playwright reported the web server ready, so something is ` +
        `listening on ${baseURL} that is not this app.`,
    );
  }
  if (!response.ok) {
    throw new Error(
      `[e2e] ${url} answered ${String(response.status)}. A server with no e2e identity is either a ` +
        `production build, an unrelated process, or a server started before this guard existed — ` +
        `either way it is not a server this run started. Kill it and re-run.`,
    );
  }
  const body: JsonValue = await response.json().catch(() => null);
  const parsed = serverIdentitySchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(
      `[e2e] ${url} answered something that is not an e2e server identity: ${JSON.stringify(body)}`,
    );
  }
  return parsed.data;
}

/**
 * Fail the whole run — before any spec executes — unless the process answering
 * the base URL is this worktree's build in this run's configuration.
 */
export async function assertServerIdentity(baseURL: string): Promise<ServerIdentity> {
  const expected = expectedIdentity();
  const actual = await fetchIdentity(serverProbeBaseURL(baseURL));
  const mismatch = describeIdentityMismatch(baseURL, expected, actual);
  if (mismatch !== null) throw new Error(mismatch);
  if (actual.buildId !== null) {
    const missing = missingCustomServerArtifact(expected.worktree);
    if (missing !== undefined) {
      throw new Error(
        `[e2e] INCOMPLETE BUILD on ${baseURL}: ${missing} is missing or not a regular file.\n` +
          `Stop the reused server and let Playwright rebuild.\n${killHint(actual)}`,
      );
    }
  }
  // The build the server serves is the build on disk — but was that build made
  // from the code that is here now? Compare the inputs recorded at build time
  // with the tree as it stands, so a DELETED file counts as drift too.
  const manifest = readBuildManifest(expected.worktree);
  let drift: BuildDrift | null;
  if (manifest === null) {
    let buildMtimeMs: number | null = null;
    try {
      buildMtimeMs = fs.statSync(path.join(expected.worktree, ".next", "BUILD_ID")).mtimeMs;
    } catch {
      buildMtimeMs = null;
    }
    drift = compareBuildMtimes(buildInputMtimes(expected.worktree), buildMtimeMs);
  } else {
    drift = compareBuildInputs(manifest, buildInputs(expected.worktree));
  }
  const stale = describeBuildDrift(baseURL, drift);
  if (stale !== null) throw new Error(stale);
  if (drift?.degraded === true) {
    console.warn(
      `[e2e] no build manifest in ${BUILD_MANIFEST_FILE}: this server was built outside the ` +
        `harness, so source drift is judged by mtime alone and a DELETED file is invisible. ` +
        `Let Playwright build the server, or run \`pnpm exec tsx e2e/harness/record-build-inputs.ts\` ` +
        `right after your manual build.`,
    );
  }
  return actual;
}
