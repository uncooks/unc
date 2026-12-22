import { createServer, request as httpsRequest } from "node:https";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { createLocalJWKSet, jwtVerify } from "jose";
import { Agent, request } from "undici";
import { z } from "zod";
import {
  UNCOVER_API_PATHS,
  uncoverCreateTopicResponseSchema,
  uncoverRejectionSchema,
  uncoverSearchResponseSchema,
} from "@/server/uncover/protocol";
import {
  createFakeGitLabCertificateAuthority,
  createLoopbackTlsCertificate,
} from "../../e2e/helpers/fake-gitlab";
import { startFakeForgeOAuth } from "../../e2e/helpers/fake-forge-oauth";
import {
  FAKE_UNC_CLOUD_CONTROL_KEY_ENV,
  FAKE_UNC_CLOUD_CONTROL_PATH,
  FAKE_UNC_CLOUD_IDENTITY_COOKIE,
  startFakeUncCloud,
} from "../../e2e/helpers/fake-unc-cloud";
import { oauthConfigFingerprint } from "../../src/server/e2e/server-identity";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireLaunchLock,
  acquireRunLock,
  assertServerIdentity,
  BUILD_MANIFEST_FILE,
  CUSTOM_SERVER_ENTRY,
  buildInputs,
  readBuildManifest,
  registryDir,
  writeBuildManifest,
  claimPort,
  compareBuildInputs,
  compareBuildMtimes,
  describeBuildDrift,
  describeIdentityMismatch,
  expectedIdentity,
  fakeGitLabCaDirectory,
  isBuildInput,
  launchLockFor,
  lockOwnerToken,
  ownerToken,
  reclaimGuarded,
  releaseRunLock,
  runLockFor,
  startSlotFor,
  type ExpectedIdentity,
  type ServerIdentity,
} from "../../e2e/harness/server-identity";
import { must } from "../helpers/assert";

const created: string[] = [];

function registry(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "unc-e2e-registry-"));
  created.push(dir);
  return dir;
}

function worktree(name: string): string {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "unc-e2e-worktree-")), name);
  mkdirSync(dir, { recursive: true });
  created.push(dir);
  return dir;
}

afterEach(() => {
  while (created.length > 0) rmSync(created.pop() ?? "", { recursive: true, force: true });
});

describe("claimPort", () => {
  it("is idempotent for the same key — the runner and its workers get one port", () => {
    const dir = registry();
    const key = `${worktree("alpha")}#pglite#healthy`;
    expect(claimPort(key, dir)).toBe(claimPort(key, dir));
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("never hands two different keys the same port, even from the same start slot", () => {
    const dir = registry();
    const a = `${worktree("alpha")}#pglite#healthy`;
    const b = `${worktree("beta")}#pglite#healthy`;
    const portA = claimPort(a, dir);
    expect(claimPort(b, dir)).not.toBe(portA);

    // The pathological case a hash collision would produce: B's OWN start slot
    // is already owned by A, so B must probe past it. (Writing at A's slot
    // instead would prove nothing — B almost never starts there.)
    const dir2 = registry();
    const bStart = 20_000 + startSlotFor(b);
    writeFileSync(path.join(dir2, String(bStart)), `${a}\n`);
    const collided = claimPort(b, dir2);
    expect(collided).not.toBe(bStart);
    expect(readFileSync(path.join(dir2, String(collided)), "utf8").trim()).toBe(b);
    // A's claim on B's start slot is untouched.
    expect(readFileSync(path.join(dir2, String(bStart)), "utf8").trim()).toBe(a);
  });

  it("repairs and reuses a slot holding an empty claim instead of leaking it", () => {
    const dir = registry();
    const key = `${worktree("alpha")}#pglite#healthy`;
    const start = 20_000 + startSlotFor(key);
    // The state a crash leaves between creating a claim and writing its owner.
    // This used to be honoured as "a claim mid-write" and skipped forever — one
    // leaked slot per crash, until the registry reported itself full. Claims are
    // now created complete (temp + link), so an empty file can only be debris.
    writeFileSync(path.join(dir, String(start)), "");

    const port = claimPort(key, dir);

    expect(port).toBe(start);
    expect(readFileSync(path.join(dir, String(start)), "utf8").trim()).toBe(key);
  });

  it("still gives two keys two ports when both race for one slot", () => {
    const dir = registry();
    const a = `${worktree("alpha")}#pglite#healthy`;
    const b = `${worktree("beta")}#pglite#healthy`;
    // Exclusion no longer relies on a `wx` create — `link` decides the winner —
    // so prove it still holds when both start from the same slot.
    const shared = 20_000 + startSlotFor(a);
    const portA = claimPort(a, dir);
    expect(portA).toBe(shared);
    expect(claimPort(b, dir)).not.toBe(portA);
    expect(readFileSync(path.join(dir, String(shared)), "utf8").trim()).toBe(a);
  });

  it("does not delete a claim that replaced the stale one while reclamation was in flight", () => {
    const dir = registry();
    const gone = path.join(tmpdir(), "unc-e2e-worktree-deleted-by-test-2");
    rmSync(gone, { recursive: true, force: true });
    const winner = `${worktree("winner")}#pglite#healthy`;
    const key = `${worktree("late")}#pglite#healthy`;
    const slot = 20_000 + startSlotFor(key);
    writeFileSync(path.join(dir, String(slot)), `${gone}#pglite#healthy\n`);
    // Stand in for another process already inside the reclaim critical section:
    // its mutex is held, so this claimant must leave the slot alone entirely.
    mkdirSync(path.join(dir, `${String(slot)}.reclaiming`));
    // That other process finishes by putting its own claim there.
    writeFileSync(path.join(dir, String(slot)), `${winner}\n`);

    const port = claimPort(key, dir);

    expect(port).not.toBe(slot);
    expect(readFileSync(path.join(dir, String(slot)), "utf8").trim()).toBe(winner);
  });

  it("separates the same worktree's db modes and Slack-origin scenarios", () => {
    const dir = registry();
    const root = worktree("alpha");
    const ports = new Set([
      claimPort(`${root}#pglite#healthy`, dir),
      claimPort(`${root}#pglite#unhealthy`, dir),
      claimPort(`${root}#postgres#healthy`, dir),
    ]);
    expect(ports.size).toBe(3);
  });

  it("reclaims a port whose worktree no longer exists", () => {
    const dir = registry();
    const gone = path.join(tmpdir(), "unc-e2e-worktree-deleted-by-test");
    rmSync(gone, { recursive: true, force: true });
    const key = `${worktree("alpha")}#pglite#healthy`;
    const slot = 20_000 + startSlotFor(key);
    writeFileSync(path.join(dir, String(slot)), `${gone}#pglite#healthy\n`);

    expect(claimPort(key, dir)).toBe(slot);
    expect(readFileSync(path.join(dir, String(slot)), "utf8").trim()).toBe(key);
  });

  it("claims inside the window that avoids dev ports and the ephemeral range", () => {
    const dir = registry();
    for (let i = 0; i < 25; i++) {
      const port = claimPort(`${worktree(`w${String(i)}`)}#pglite#healthy`, dir);
      expect(port).toBeGreaterThanOrEqual(20_000);
      expect(port).toBeLessThan(30_000);
    }
    expect(new Set(readdirSync(dir)).size).toBe(25);
  });
});

describe("fakeGitLabCaDirectory", () => {
  it("is stable for one server key and separates every server identity axis", () => {
    const dir = registry();
    const root = worktree("alpha");
    const key = `${root}#pglite#healthy`;

    expect(fakeGitLabCaDirectory(key, dir)).toBe(fakeGitLabCaDirectory(key, dir));
    expect(fakeGitLabCaDirectory(`${root}#postgres#healthy`, dir)).not.toBe(
      fakeGitLabCaDirectory(key, dir),
    );
    expect(fakeGitLabCaDirectory(`${root}#pglite#unhealthy`, dir)).not.toBe(
      fakeGitLabCaDirectory(key, dir),
    );
  });

  it("has no path when the registry is unavailable", () => {
    expect(fakeGitLabCaDirectory("/worktree#pglite#healthy", null)).toBeNull();
  });
});

/**
 * Debris matrix: every path the harness creates (the enumeration in
 * `server-identity.ts`) against every shape a crashed run can leave there.
 *
 * Each cell asserts the OBSTRUCTED PATH ITSELF is repaired and reused — not
 * that some other slot was found, which is how a leaked port passed for green.
 * The invariant under test: no state left by a crashed run may require a human
 * to delete anything, and recovery never touches live state.
 */
describe("crash debris recovery (enumerated paths × shapes)", () => {
  const url = "http://127.0.0.1:24242";
  const LONG_AGO = new Date("2020-01-01T00:00:00.000Z");
  // chmod cannot make a file unreadable to root, so that one cell is inert there.
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  const shapes: Record<string, (p: string) => void> = {
    absent: () => {
      /* nothing planted: the ordinary case, and a cell worth asserting */
    },
    "empty file": (p) => {
      writeFileSync(p, "");
    },
    "junk file": (p) => {
      writeFileSync(p, "\u0000not-a-token\n");
    },
    "unreadable file": (p) => {
      writeFileSync(p, "secret\n");
      chmodSync(p, 0o000);
    },
    "dangling symlink": (p) => {
      symlinkSync(path.join(tmpdir(), "unc-e2e-nonexistent-target"), p);
    },
    "empty directory": (p) => {
      mkdirSync(p, { recursive: true });
      utimesSync(p, LONG_AGO, LONG_AGO);
    },
    "directory with nested leftovers": (p) => {
      mkdirSync(path.join(p, "nested", "deeper"), { recursive: true });
      writeFileSync(path.join(p, "owner"), "boot:2147483647:1\n");
      writeFileSync(path.join(p, "nested", "deeper", "junk"), "x\n");
      utimesSync(p, LONG_AGO, LONG_AGO);
    },
  };

  /**
   * One case per enumerated path. `plantAt` locates the obstruction, `run`
   * exercises the harness, `expectRepaired` asserts that exact path is usable
   * again.
   */
  interface PathCase {
    name: string;
    setUp: (dir: string) => {
      target: string;
      run: () => void;
      expectRepaired: (target: string) => void;
    };
  }

  const cases: PathCase[] = [
    {
      name: "#2 port claim",
      setUp: (dir) => {
        const key = `${worktree("alpha")}#pglite#healthy`;
        const target = path.join(dir, String(20_000 + startSlotFor(key)));
        let port = 0;
        return {
          target,
          run: () => {
            port = claimPort(key, dir);
          },
          expectRepaired: () => {
            expect(port).toBe(20_000 + startSlotFor(key));
            expect(readFileSync(target, "utf8").trim()).toBe(key);
          },
        };
      },
    },
    {
      name: "#3 claim reclaim marker",
      setUp: (dir) => {
        const key = `${worktree("alpha")}#pglite#healthy`;
        const slot = path.join(dir, String(20_000 + startSlotFor(key)));
        const gone = path.join(tmpdir(), "unc-e2e-worktree-vanished");
        rmSync(gone, { recursive: true, force: true });
        writeFileSync(slot, `${gone}#pglite#healthy\n`);
        let port = 0;
        return {
          target: `${slot}.reclaiming`,
          run: () => {
            port = claimPort(key, dir);
          },
          expectRepaired: (target) => {
            expect(port).toBe(20_000 + startSlotFor(key));
            expect(readFileSync(slot, "utf8").trim()).toBe(key);
            expect(existsSync(target)).toBe(false);
          },
        };
      },
    },
    {
      name: "#4 run lock",
      setUp: (dir) => ({
        target: runLockFor(url, dir),
        run: () => {
          acquireRunLock(url, dir, { reclaimTtlMs: 200 });
        },
        expectRepaired: (target) => {
          expect(readFileSync(target, "utf8").trim()).toBe(lockOwnerToken());
        },
      }),
    },
    {
      name: "#5 legacy owner child inside a directory lock",
      setUp: (dir) => {
        const lock = runLockFor(url, dir);
        mkdirSync(lock, { recursive: true });
        utimesSync(lock, LONG_AGO, LONG_AGO);
        return {
          target: path.join(lock, "owner"),
          run: () => {
            acquireRunLock(url, dir, { reclaimTtlMs: 200 });
          },
          expectRepaired: () => {
            // The legacy directory is gone and the lock is a file we own.
            expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
          },
        };
      },
    },
    {
      name: "#6 lock reclaim marker",
      setUp: (dir) => {
        const lock = runLockFor(url, dir);
        writeFileSync(lock, "boot:2147483647:1\n"); // dead owner → reclaim needed
        return {
          target: `${lock}.reclaiming`,
          run: () => {
            acquireRunLock(url, dir, { reclaimTtlMs: 200 });
          },
          expectRepaired: (target) => {
            expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
            expect(existsSync(target)).toBe(false);
          },
        };
      },
    },
    {
      name: "#12 launch lock",
      setUp: (dir) => {
        const key = `${worktree("alpha")}#pglite#healthy`;
        return {
          target: launchLockFor(key, dir),
          run: () => {
            acquireLaunchLock(key, dir, { reclaimTtlMs: 200 });
          },
          expectRepaired: (target) => {
            expect(readFileSync(target, "utf8").trim()).toBe(lockOwnerToken());
          },
        };
      },
    },
    {
      name: "#13 launch lock reclaim marker",
      setUp: (dir) => {
        const key = `${worktree("alpha")}#pglite#healthy`;
        const lock = launchLockFor(key, dir);
        writeFileSync(lock, "boot:2147483647:1\n"); // dead owner → reclaim needed
        return {
          target: `${lock}.reclaiming`,
          run: () => {
            acquireLaunchLock(key, dir, { reclaimTtlMs: 200 });
          },
          expectRepaired: (target) => {
            expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
            expect(existsSync(target)).toBe(false);
          },
        };
      },
    },
    {
      name: "#7 link temp",
      setUp: (dir) => {
        const lock = runLockFor(url, dir);
        return {
          target: `${lock}.${String(process.pid)}.tmp`,
          run: () => {
            acquireRunLock(url, dir, { reclaimTtlMs: 200 });
          },
          expectRepaired: (target) => {
            expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
            // The obstructed path itself, not merely the outcome next door.
            expect(existsSync(target)).toBe(false);
          },
        };
      },
    },
    {
      name: "#8 build manifest",
      setUp: () => {
        const appRoot = registry();
        execFileSync("git", ["init", "--quiet"], { cwd: appRoot });
        mkdirSync(path.join(appRoot, "src"));
        writeFileSync(path.join(appRoot, "src", "fixture.ts"), "export const fixture = true;\n");
        execFileSync("git", ["add", "src/fixture.ts"], { cwd: appRoot });
        const target = path.join(appRoot, BUILD_MANIFEST_FILE);
        mkdirSync(path.dirname(target), { recursive: true });
        rmSync(target, { recursive: true, force: true });
        return {
          target,
          run: () => {
            writeBuildManifest(appRoot);
          },
          expectRepaired: (t) => {
            const parsed = JSON.parse(readFileSync(t, "utf8")) as Record<string, string>;
            // A rewritten manifest, not just any parseable leftover.
            expect(Object.keys(parsed).length).toBeGreaterThan(0);
            expect(Object.keys(parsed).some((f) => f.startsWith("src/"))).toBe(true);
          },
        };
      },
    },
    {
      name: "#1 registry root",
      setUp: () => {
        const target = path.join(mkdtempSync(path.join(tmpdir(), "unc-e2e-root-")), "registry");
        created.push(path.dirname(target));
        let resolved: string | null = null;
        return {
          target,
          run: () => {
            const previous = process.env.UNC_E2E_PORT_REGISTRY;
            process.env.UNC_E2E_PORT_REGISTRY = target;
            try {
              resolved = registryDir();
            } finally {
              if (previous === undefined) delete process.env.UNC_E2E_PORT_REGISTRY;
              else process.env.UNC_E2E_PORT_REGISTRY = previous;
            }
          },
          expectRepaired: (t) => {
            // Repaired and REUSED: the configured path itself, not a fallback,
            // so a worktree keeps its port across runs.
            expect(resolved).toBe(t);
            expect(statSync(t).isDirectory()).toBe(true);
          },
        };
      },
    },
  ];

  for (const pathCase of cases) {
    for (const [shapeName, plant] of Object.entries(shapes)) {
      const inert = shapeName === "unreadable file" && isRoot;
      const label = `${pathCase.name} recovers from ${shapeName}`;
      it(inert ? `${label} (inert as root: chmod cannot deny root)` : label, () => {
        const dir = registry();
        const { target, run, expectRepaired } = pathCase.setUp(dir);
        if (inert) {
          expect(isRoot).toBe(true); // Explicit: the cell exists, it just cannot bite here.
          return;
        }
        if (shapeName !== "absent") {
          rmSync(target, { recursive: true, force: true });
          plant(target);
        }

        expect(run).not.toThrow();

        expectRepaired(target);
      });
    }
  }
});

describe("acquireRunLock", () => {
  const url = "http://127.0.0.1:24242";

  it("refuses a second concurrent run against the same server", () => {
    const dir = registry();
    acquireRunLock(url, dir);

    expect(() => acquireRunLock(url, dir)).toThrow(/ANOTHER RUN OWNS/);
  });

  it("lets the next run in once the lock is released", () => {
    const dir = registry();
    releaseRunLock(acquireRunLock(url, dir));

    expect(() => acquireRunLock(url, dir)).not.toThrow();
  });

  it("does not block a run against a different server", () => {
    const dir = registry();
    acquireRunLock(url, dir);

    expect(() => acquireRunLock("http://127.0.0.1:25252", dir)).not.toThrow();
  });

  it("reclaims a lock whose owning run is gone, so a hard kill cannot wedge a worktree", () => {
    const dir = registry();
    const lock = runLockFor(url, dir);
    // A pid that cannot be running: the kernel rejects it outright.
    writeFileSync(lock, "boot:2147483647:1\n");

    expect(() => acquireRunLock(url, dir)).not.toThrow();
    expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
  });

  // Detecting reuse needs a process START TIME to compare, which comes from
  // `/proc/<pid>/stat`. Where the kernel does not expose one (macOS), the
  // harness documents that it falls back to signal-0 liveness and accepts the
  // pid-reuse window — so this case cannot hold there, and asserting it would
  // fail every local run for a property the code never claimed off Linux.
  it.skipIf(ownerToken() === null)(
    "reclaims a lock whose pid was RECYCLED by an unrelated live process",
    () => {
      const dir = registry();
      const lock = runLockFor(url, dir);
      // Our own pid, but the start time of a process that no longer exists: this
      // is what pid reuse looks like. A pid-only lock would refuse every run in
      // this worktree until that unrelated process happened to exit.
      writeFileSync(lock, `boot:${String(process.pid)}:1\n`);

      expect(() => acquireRunLock(url, dir)).not.toThrow();
      expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
    },
  );

  it("recovers from an OWNERLESS lock instead of wedging the worktree forever", () => {
    const dir = registry();
    const lock = runLockFor(url, dir);
    // Debris an older create-then-write implementation could leave behind if it
    // was killed between the two steps. Nothing can identify its owner, so
    // nothing would ever reclaim it — every later run refused until a human
    // deleted the file. `link`-from-temp cannot produce this state; recovering
    // from it anyway costs one branch.
    writeFileSync(lock, "");

    expect(() => acquireRunLock(url, dir)).not.toThrow();
    expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
  });

  it("recovers from a DIRECTORY left at the lock path by the earlier implementation", () => {
    const dir = registry();
    const lock = runLockFor(url, dir);
    // An ownerless directory: what a SIGKILL between mkdir and the owner write
    // left behind before locks became link()-created files. Anyone who ran that
    // revision has one on disk, and removing it as if it were a file throws
    // EISDIR — which failed every later run until a human deleted it.
    mkdirSync(lock, { recursive: true });

    expect(() => acquireRunLock(url, dir)).not.toThrow();
    expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
  });

  it("honours an old-style directory lock whose owner is still alive", () => {
    const dir = registry();
    const lock = runLockFor(url, dir);
    mkdirSync(lock, { recursive: true });
    // Owner recorded the old way: inside the directory. A live run holding it
    // must not have its server stolen just because the shape changed.
    writeFileSync(path.join(lock, "owner"), `${lockOwnerToken()}\n`);

    expect(() => acquireRunLock(url, dir)).toThrow(/ANOTHER RUN OWNS/);
  });

  it("reclaims an old-style directory lock whose owner is gone", () => {
    const dir = registry();
    const lock = runLockFor(url, dir);
    mkdirSync(lock, { recursive: true });
    writeFileSync(path.join(lock, "owner"), "boot:2147483647:1\n");

    expect(() => acquireRunLock(url, dir)).not.toThrow();
    expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
  });

  it("waits out a reclaim mutex left by a crashed reclaimer instead of failing the run", () => {
    const dir = registry();
    const lock = runLockFor(url, dir);
    writeFileSync(lock, "boot:2147483647:1\n"); // dead owner, so reclaim is needed
    // A SIGKILL immediately after the mutex was created. Burning the retries
    // instantly would fail an innocent run; the marker expires on its own.
    mkdirSync(`${lock}.reclaiming`);

    let now = Math.ceil(statSync(`${lock}.reclaiming`).mtimeMs);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const wait = vi.spyOn(Atomics, "wait").mockImplementation((_array, _index, _value, ms) => {
      now += ms ?? 0;
      return "timed-out";
    });
    try {
      expect(() => acquireRunLock(url, dir, { reclaimTtlMs: 300 })).not.toThrow();
      expect(wait.mock.calls.map((args) => args[3])).toEqual([250, 250]);
      expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
      expect(existsSync(`${lock}.reclaiming`)).toBe(false);
    } finally {
      wait.mockRestore();
      clock.mockRestore();
    }
  });

  it.each([
    [-1000.5, "free"],
    [-1000, "busy"],
    [-0.5, "busy"],
    [0, "busy"],
    [5000, "busy"],
    [5000.5, "free"],
  ] as const)("classifies a reclaim marker at age %sms as %s", (age, outcome) => {
    const dir = registry();
    const target = path.join(dir, "contended");
    writeFileSync(target, "dead\n");
    mkdirSync(`${target}.reclaiming`);
    const mtime = statSync(`${target}.reclaiming`).mtimeMs;
    const clock = vi.spyOn(Date, "now").mockReturnValue(mtime + age);
    try {
      expect(reclaimGuarded(target, { readOwner: () => "dead", isAlive: () => false }, 5000)).toBe(
        outcome,
      );
      expect(existsSync(target)).toBe(outcome === "busy");
    } finally {
      clock.mockRestore();
    }
  });

  it("never deletes a lock that now belongs to another run", () => {
    const dir = registry();
    const lock = runLockFor(url, dir);
    // The next run already took this lock while our teardown/exit was pending.
    writeFileSync(lock, "boot:999999:12345\n");

    releaseRunLock(lock);

    // Still theirs — deleting it would let a third runner onto the same server.
    expect(readFileSync(lock, "utf8").trim()).toBe("boot:999999:12345");
  });

  it("is never observable without an owner: the lock appears complete or not at all", () => {
    const dir = registry();
    const lock = runLockFor(url, dir);

    acquireRunLock(url, dir);

    // Created by link() from a fully-written temp file, so there is no window
    // in which the lock exists but has no owner inside it.
    expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("is a no-op when the run never held a lock (no writable registry)", () => {
    expect(() => {
      releaseRunLock(null);
    }).not.toThrow();
  });
});

describe("acquireLaunchLock", () => {
  const key = "/worktree/app#pglite#unhealthy";

  it("queues a second launcher of the same key until the first releases, announcing once", () => {
    const dir = registry();
    const lock = launchLockFor(key, dir);
    // A live holder that is not this process: the parent of the test runner.
    const holder = ownerToken(process.ppid) ?? `no-proc:${String(process.ppid)}:0`;
    writeFileSync(lock, `${holder}\n`);
    let polls = 0;
    const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
      polls += 1;
      if (polls === 3) rmSync(lock); // The first run finishes and releases.
      return "timed-out";
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(acquireLaunchLock(key, dir, { pollMs: 5 })).toBe(lock);
      expect(polls).toBe(3);
      expect(wait.mock.calls.map((args) => args[3])).toEqual([5, 5, 5]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(String(log.mock.calls[0]?.[0])).toContain("waiting for it to finish");
      expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
    } finally {
      log.mockRestore();
      wait.mockRestore();
    }
  });

  it("does not wait for a launcher of a different server key", () => {
    const dir = registry();
    acquireLaunchLock(key, dir);
    const wait = vi.spyOn(Atomics, "wait");
    try {
      expect(acquireLaunchLock(`${key}#real-git`, dir)).toBe(launchLockFor(`${key}#real-git`, dir));
      expect(wait).not.toHaveBeenCalled();
    } finally {
      wait.mockRestore();
    }
  });

  it("takes over a lock whose launcher is gone without waiting", () => {
    const dir = registry();
    const lock = launchLockFor(key, dir);
    writeFileSync(lock, "boot:2147483647:1\n");
    const wait = vi.spyOn(Atomics, "wait");
    try {
      expect(acquireLaunchLock(key, dir)).toBe(lock);
      expect(wait).not.toHaveBeenCalled();
      expect(readFileSync(lock, "utf8").trim()).toBe(lockOwnerToken());
    } finally {
      wait.mockRestore();
    }
  });

  it("is released by the launcher so the next one proceeds", () => {
    const dir = registry();
    releaseRunLock(acquireLaunchLock(key, dir));

    expect(existsSync(launchLockFor(key, dir))).toBe(false);
    expect(acquireLaunchLock(key, dir)).toBe(launchLockFor(key, dir));
  });
});

describe("build-input drift", () => {
  const url = "http://127.0.0.1:24242";

  it("persists an explicit snapshot after the input content changes", () => {
    const root = registry();
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    mkdirSync(path.join(root, "src"));
    mkdirSync(path.join(root, ".next"));
    const source = path.join(root, "src/a.ts");
    writeFileSync(source, "export const a = 1;\n");
    const captured = buildInputs(root);
    expect(captured).not.toBeNull();
    writeFileSync(source, "export const a = 2;\n");

    writeBuildManifest(root, captured);

    expect(readBuildManifest(root)).toEqual(captured);
    expect(readBuildManifest(root)).not.toEqual(buildInputs(root));
  });

  it("counts only what the server build is actually made of", () => {
    expect(isBuildInput("src/app/page.tsx")).toBe(true);
    expect(isBuildInput("server.ts")).toBe(true);
    expect(isBuildInput("scripts/build-server.mjs")).toBe(true);
    expect(isBuildInput("drizzle/migrations/20260101120000_x/migration.sql")).toBe(true);
    expect(isBuildInput("package.json")).toBe(true);
    expect(isBuildInput("tsconfig.build.json")).toBe(true);
    // Editing a doc or a spec must not force a rebuild — a guard that costs
    // minutes for no safety is a guard people route around.
    expect(isBuildInput("README.md")).toBe(false);
    expect(isBuildInput("e2e/auth.spec.ts")).toBe(false);
    expect(isBuildInput("tests/api/health.test.ts")).toBe(false);
    expect(isBuildInput("scripts/seed-dev.ts")).toBe(false);
    expect(isBuildInput("playwright.config.ts")).toBe(false);
  });

  it("rejects a build after its production TypeScript config changes", () => {
    const root = registry();
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    const configPath = path.join(root, "tsconfig.build.json");
    const original = JSON.stringify({ extends: "./tsconfig.json", exclude: ["tests/**"] });
    writeFileSync(configPath, original);
    execFileSync("git", ["add", "tsconfig.build.json"], { cwd: root });
    mkdirSync(path.join(root, ".next"));
    writeBuildManifest(root);
    const manifest = readBuildManifest(root);
    const blobId = execFileSync("git", ["hash-object", "tsconfig.build.json"], {
      cwd: root,
      encoding: "utf8",
    }).trim();

    expect(manifest).toEqual({ "tsconfig.build.json": blobId });
    if (manifest === null) throw new Error("manifest was not written");
    expect(describeBuildDrift(url, compareBuildInputs(manifest, buildInputs(root)))).toBeNull();

    // Restamped with the same content, as a fresh checkout leaves it: still this build.
    utimesSync(configPath, new Date(2_000), new Date(2_000));
    expect(describeBuildDrift(url, compareBuildInputs(manifest, buildInputs(root)))).toBeNull();

    writeFileSync(
      configPath,
      JSON.stringify({ extends: "./tsconfig.json", exclude: ["tests/**", "e2e/**"] }),
    );
    const drift = compareBuildInputs(manifest, buildInputs(root));

    expect(drift).toEqual({
      added: [],
      removed: [],
      modified: ["tsconfig.build.json"],
      degraded: false,
    });
    expect(describeBuildDrift(url, drift)).toContain("modified: tsconfig.build.json");
  });

  it("treats a DELETED build input as drift — the case an mtime sweep cannot see", () => {
    const drift = compareBuildInputs(
      { "src/app/page.tsx": "a1", "src/app/gone.tsx": "b1" },
      { "src/app/page.tsx": "a1" },
    );

    expect(drift?.removed).toEqual(["src/app/gone.tsx"]);
    expect(describeBuildDrift(url, drift)).toContain("deleted: src/app/gone.tsx");
  });

  it("catches an added and an edited input", () => {
    const drift = compareBuildInputs({ "src/a.ts": "a1" }, { "src/a.ts": "a2", "src/b.ts": "b1" });

    expect(drift?.modified).toEqual(["src/a.ts"]);
    expect(drift?.added).toEqual(["src/b.ts"]);
  });

  it("passes when the tree still matches the recorded build", () => {
    const drift = compareBuildInputs({ "src/a.ts": "a1" }, { "src/a.ts": "a1" });

    expect(describeBuildDrift(url, drift)).toBeNull();
    expect(drift?.degraded).toBe(false);
  });

  it("degrades to mtime comparison — flagged as such — when no manifest was recorded", () => {
    const drift = compareBuildMtimes({ "src/a.ts": 2_000, "src/b.ts": 500 }, 1_000);

    expect(drift?.degraded).toBe(true);
    expect(drift?.modified).toEqual(["src/a.ts"]);
    // Honest about the weaker guarantee: with no manifest, removals are invisible.
    expect(drift?.removed).toEqual([]);
  });

  it("says nothing when neither a manifest nor a build exists", () => {
    expect(describeBuildDrift(url, compareBuildMtimes({ "src/a.ts": 1 }, null))).toBeNull();
    expect(describeBuildDrift(url, compareBuildMtimes(null, 1_000))).toBeNull();
  });
});

const BASE_URL = "http://127.0.0.1:24242";

const expected: ExpectedIdentity = {
  worktree: "/home/joe/repos/worktrees/alpha/app",
  buildId: "build-alpha",
  caFingerprint: "AA:BB:CC",
  oauthConfigFingerprint: "oauth-fingerprint",
  e2eDb: "pglite",
  slackOriginScenario: "healthy",
};

function serverSaying(overrides: Partial<ServerIdentity> = {}): ServerIdentity {
  return {
    worktree: expected.worktree,
    buildId: expected.buildId,
    caFingerprint: expected.caFingerprint,
    oauthConfigFingerprint: expected.oauthConfigFingerprint,
    e2eDb: expected.e2eDb,
    slackOriginScenario: expected.slackOriginScenario,
    pid: 4242,
    startedAt: "2026-01-02T03:04:05.000Z",
    ...overrides,
  };
}

describe("describeIdentityMismatch", () => {
  it("rejects a reused server with different OAuth provider routing", () => {
    expect(
      describeIdentityMismatch(
        BASE_URL,
        expected,
        serverSaying({ oauthConfigFingerprint: "another-config" }),
      ),
    ).toContain("WRONG SERVER OAUTH CONFIG");
  });

  it("passes the run when the server is this worktree's build", () => {
    expect(describeIdentityMismatch(BASE_URL, expected, serverSaying())).toBeNull();
  });

  it("rejects a server started from another worktree", () => {
    const message = describeIdentityMismatch(
      BASE_URL,
      expected,
      serverSaying({ worktree: "/home/joe/repos/worktrees/beta/app" }),
    );
    expect(message).toContain("FOREIGN SERVER");
    expect(message).toContain("/home/joe/repos/worktrees/beta/app");
    expect(message).toContain("pid 4242");
  });

  it("rejects a server serving an older build of the same worktree", () => {
    const message = describeIdentityMismatch(
      BASE_URL,
      expected,
      serverSaying({ buildId: "build-older" }),
    );
    expect(message).toContain("STALE BUILD");
    expect(message).toContain("build-older");
  });

  it("rejects a server running the other Slack origin scenario", () => {
    expect(
      describeIdentityMismatch(
        BASE_URL,
        expected,
        serverSaying({ slackOriginScenario: "unhealthy" }),
      ),
    ).toContain("WRONG SERVER SCENARIO");
  });

  it("rejects a server running the other database mode", () => {
    expect(
      describeIdentityMismatch(BASE_URL, expected, serverSaying({ e2eDb: "postgres" })),
    ).toContain("WRONG SERVER MODE");
  });

  it("rejects a reused server that trusts a different fake GitLab CA", () => {
    const message = describeIdentityMismatch(
      BASE_URL,
      expected,
      serverSaying({ caFingerprint: "DD:EE:FF" }),
    );

    expect(message).toContain("WRONG SERVER CA");
    expect(message).toContain("AA:BB:CC");
    expect(message).toContain("DD:EE:FF");
    expect(message).toContain("pid 4242");
  });

  it("does not compare build ids when the server reports none (dev-mode server)", () => {
    expect(
      describeIdentityMismatch(BASE_URL, expected, serverSaying({ buildId: null })),
    ).toBeNull();
  });

  it("does not compare build ids when this worktree has no production build", () => {
    expect(
      describeIdentityMismatch(
        BASE_URL,
        { ...expected, buildId: null },
        serverSaying({ buildId: "build-whatever" }),
      ),
    ).toBeNull();
  });
});

describe("assertServerIdentity", () => {
  it.each([CUSTOM_SERVER_ENTRY, `${CUSTOM_SERVER_ENTRY}.map`])(
    "refuses to reuse a production server missing %s but does not require it for dev",
    async (missing) => {
      const root = registry();
      writeFileSync(path.join(root, "playwright.config.ts"), "");
      mkdirSync(path.dirname(path.join(root, CUSTOM_SERVER_ENTRY)), { recursive: true });
      writeFileSync(path.join(root, ".next", "BUILD_ID"), "fixture-build");
      for (const file of [CUSTOM_SERVER_ENTRY, `${CUSTOM_SERVER_ENTRY}.map`]) {
        if (file !== missing) writeFileSync(path.join(root, file), "");
      }

      const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
      vi.stubEnv("PLAYWRIGHT_BASE_URL", BASE_URL);
      vi.stubEnv("UNC_E2E_ACCOUNT_SUBDOMAINS", undefined);
      try {
        const actual: ServerIdentity = {
          ...expectedIdentity(),
          pid: 4242,
          startedAt: "2026-01-01T00:00:00.000Z",
        };
        expect(actual.buildId).toBe("fixture-build");
        vi.stubGlobal("fetch", () => Promise.resolve(Response.json(actual)));
        await expect(assertServerIdentity(BASE_URL)).rejects.toThrow(
          `${missing} is missing or not a regular file`,
        );
        actual.buildId = null;
        await expect(assertServerIdentity(BASE_URL)).resolves.toEqual(actual);
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        cwd.mockRestore();
      }
    },
  );
});

describe("oauthConfigFingerprint", () => {
  it("distinguishes servers with different parsed account-subdomain flags on the same origin", () => {
    const env = { UNC_PUBLIC_URL: "https://unc.test" };
    const disabled = oauthConfigFingerprint(env);
    const enabled = oauthConfigFingerprint({ ...env, UNC_ACCOUNT_SUBDOMAINS: "true" });
    expect(enabled).not.toBe(disabled);
    expect(oauthConfigFingerprint({ ...env, UNC_ACCOUNT_SUBDOMAINS: "false" })).toBe(disabled);
    expect(oauthConfigFingerprint({ ...env, UNC_ACCOUNT_SUBDOMAINS: "1" })).toBe(enabled);
  });

  it("tracks endpoint routing and provider availability without hashing secrets", () => {
    const env = {
      UNC_E2E_FORGE_OAUTH_ORIGIN: "https://127.0.0.1:12345",
      UNC_PUBLIC_URL: "http://127.0.0.1:23456",
      GITHUB_APP_ID: "123",
      GITHUB_APP_CLIENT_ID: "github-client",
      GITHUB_APP_CLIENT_SECRET: "first-secret",
      GITHUB_APP_PRIVATE_KEY: "first-key",
      GITLAB_COM_OAUTH_CLIENT_ID: "gitlab-client",
      GITLAB_COM_OAUTH_CLIENT_SECRET: "secret",
    };
    const fingerprint = oauthConfigFingerprint(env);
    expect(
      oauthConfigFingerprint({
        ...env,
        GITHUB_APP_CLIENT_SECRET: "second-secret",
        GITHUB_APP_PRIVATE_KEY: "second-key",
        GITLAB_COM_OAUTH_CLIENT_SECRET: "second-secret",
      }),
    ).toBe(fingerprint);
    expect(
      oauthConfigFingerprint({ ...env, UNC_E2E_FORGE_OAUTH_ORIGIN: "https://127.0.0.1:54321" }),
    ).not.toBe(fingerprint);
    expect(oauthConfigFingerprint({ ...env, GITLAB_COM_OAUTH_CLIENT_SECRET: undefined })).not.toBe(
      fingerprint,
    );
    expect(oauthConfigFingerprint({ ...env, GITHUB_APP_CLIENT_ID: "other-client" })).not.toBe(
      fingerprint,
    );
    expect(oauthConfigFingerprint({ ...env, UNC_PUBLIC_URL: "http://127.0.0.1:34567" })).not.toBe(
      fingerprint,
    );
  });

  it("checks the cloud origin and access policy but not the fake control key", () => {
    const env = {
      UNC_CLOUD_URL: "https://127.0.0.1:34567",
      UNC_CLOUD_ACCESS: "runtimes",
      [FAKE_UNC_CLOUD_CONTROL_KEY_ENV]: "runner-control-key",
    };
    const digest = oauthConfigFingerprint(env);
    expect(oauthConfigFingerprint({ ...env, UNC_CLOUD_URL: "https://127.0.0.1:34568" })).not.toBe(
      digest,
    );
    expect(oauthConfigFingerprint({ ...env, UNC_CLOUD_ACCESS: "none" })).not.toBe(digest);
    expect(oauthConfigFingerprint({ ...env, [FAKE_UNC_CLOUD_CONTROL_KEY_ENV]: "next-run" })).toBe(
      digest,
    );
  });

  it("compares the reused server against the launcher's cloud config and app base URL", () => {
    vi.stubEnv("PLAYWRIGHT_BASE_URL", "http://127.0.0.1:4567");
    vi.stubEnv("UNC_PUBLIC_URL", "https://unrelated.example.test");
    vi.stubEnv("UNC_CLOUD_URL", "https://127.0.0.1:4568");
    vi.stubEnv("UNC_CLOUD_ACCESS", "runtimes");
    try {
      const runner = expectedIdentity();
      const serverEnv = { ...process.env, UNC_PUBLIC_URL: "http://127.0.0.1:4567" };
      expect(runner.oauthConfigFingerprint).toBe(oauthConfigFingerprint(serverEnv));
      for (const change of [
        { UNC_CLOUD_ACCESS: "none" },
        { UNC_CLOUD_URL: "https://127.0.0.1:4569" },
      ]) {
        expect(
          describeIdentityMismatch("http://127.0.0.1:4567", runner, {
            ...runner,
            pid: 123,
            startedAt: "2026-01-01T00:00:00Z",
            oauthConfigFingerprint: oauthConfigFingerprint({ ...serverEnv, ...change }),
          }),
        ).toContain("WRONG SERVER OAUTH CONFIG");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("fake forge OAuth", () => {
  it("binds scripted identities to single-use PKCE grants on both providers", async () => {
    const ca = createFakeGitLabCertificateAuthority();
    const fake = await startFakeForgeOAuth(ca.directory, 0, "http://127.0.0.1:23456");
    const certificate = readFileSync(ca.certificatePath);
    async function call(
      route: string,
      opts: { body?: string; cookie?: string; token?: string } = {},
    ) {
      return new Promise<{ status: number; location: string | undefined; body: string }>(
        (resolve, reject) => {
          const req = httpsRequest(
            `${fake.origin}${route}`,
            {
              ca: certificate,
              method: opts.body === undefined ? "GET" : "POST",
              headers: {
                ...(opts.cookie ? { cookie: opts.cookie } : {}),
                ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.once("end", () => {
                resolve({
                  status: res.statusCode ?? 0,
                  location: res.headers.location,
                  body: Buffer.concat(chunks).toString(),
                });
              });
              res.once("error", reject);
            },
          );
          req.once("error", reject);
          req.end(opts.body);
        },
      );
    }
    try {
      for (const token of [undefined, "invalid-app-token"]) {
        expect((await call("/app", { token })).status).toBe(401);
        expect((await call("/app/installations/42", { token })).status).toBe(401);
        expect(
          (await call("/app/installations/42/access_tokens", { token, body: "{}" })).status,
        ).toBe(401);
      }
      for (const github of [true, false]) {
        const identity = {
          id: github ? 1001 : 1002,
          login: github ? "octocat" : "tanuki",
          email: github ? "github@example.com" : "gitlab@example.com",
          verified: true,
        };
        const scripted = await call("/__e2e/identities", { body: JSON.stringify(identity) });
        expect(scripted.status).toBe(201);
        const key = z.object({ key: z.string() }).parse(JSON.parse(scripted.body)).key;
        const verifier = `verifier-${key}`;
        const redirectUri = `http://127.0.0.1:23456/api/auth/callback/${github ? "github" : "gitlab"}`;
        const params = new URLSearchParams({
          client_id: "client",
          redirect_uri: redirectUri,
          state: "state-fixture",
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
          scope: github ? "" : "openid email read_user write_repository",
        });
        const authorizePath = github ? "/login/oauth/authorize" : "/oauth/authorize";
        const authorize = await call(`${authorizePath}?${params}`, {
          cookie: `unc_e2e_forge_identity=${key}`,
        });
        expect(authorize.status).toBe(302);
        const callback = new URL(authorize.location ?? "");
        expect(callback.searchParams.get("state")).toBe("state-fixture");
        const body = new URLSearchParams({
          code: callback.searchParams.get("code") ?? "",
          client_id: "client",
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }).toString();
        const tokenPath = github ? "/login/oauth/access_token" : "/oauth/token";
        const exchanged = await call(tokenPath, { body });
        expect(exchanged.status).toBe(200);
        const token = z
          .object({ access_token: z.string() })
          .parse(JSON.parse(exchanged.body)).access_token;
        const user = await call(github ? "/user" : "/api/v4/user", { token });
        expect(user.status).toBe(200);
        expect(JSON.parse(user.body)).toMatchObject({
          id: identity.id,
          ...(github
            ? { login: identity.login }
            : { username: identity.login, email: identity.email }),
        });
        if (github)
          expect(JSON.parse((await call("/user/emails", { token })).body)).toEqual([
            { email: identity.email, primary: true, verified: true },
          ]);
        expect((await call(tokenPath, { body })).status).toBe(400);
        const next = await call(`${authorizePath}?${params}`, {
          cookie: `unc_e2e_forge_identity=${key}`,
        });
        const wrongProof = new URLSearchParams(body);
        wrongProof.set("code", new URL(next.location ?? "").searchParams.get("code") ?? "");
        wrongProof.set("code_verifier", "wrong-proof");
        expect((await call(tokenPath, { body: wrongProof.toString() })).status).toBe(400);
        params.set("redirect_uri", "http://127.0.0.1:34567/api/auth/callback/gitlab");
        expect(
          (
            await call(`${authorizePath}?${params}`, {
              cookie: `unc_e2e_forge_identity=${key}`,
            })
          ).status,
        ).toBe(400);
      }
      expect((await call("/user", { token: "unknown" })).status).toBe(401);
      expect((await call("/oauth/authorize")).status).toBe(400);
    } finally {
      await fake.close();
      rmSync(ca.directory, { recursive: true, force: true });
    }
  });
});

describe("fake unc cloud OAuth", () => {
  const auth = "/api/auth/oauth2";
  const cloud = "/api/cloud/v1";
  const proofPath = "/api/unc-cloud/v1/instance";
  const callbackPath = "/api/auth/callback/unc_cloud";
  const baseScope = "openid profile email offline_access";
  const runtimeScope = `${baseScope} unc.runtimes`;
  const verifier = "synthetic-proof-key-".repeat(3);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const originalTime = Date.parse("2026-06-01T12:00:00Z");
  const day = 86_400_000;
  const owner = { id: "org-a", slug: "alpha", role: "owner" };
  const member = { id: "org-b", slug: "beta", role: "member" };
  const person = {
    sub: "subject",
    email: "cloud-user@example.test",
    orgs: [owner, member],
    consentOrgId: owner.id,
  };
  const bundleSchema = z.object({
    client_id: z.uuid(),
    client_secret: z.string().min(1),
    registration_access_token: z.string().min(1),
    registration_client_uri: z.url(),
  });
  const grantSchema = z.object({
    gid: z.uuid(),
    gen: z.int().positive(),
    id_token: z.string().min(1),
    access_token: z.string().min(1),
    refresh_token: z.string().min(1),
    token_type: z.literal("Bearer"),
    expires_in: z.int().positive(),
    scope: z.string(),
  });
  type Bundle = z.infer<typeof bundleSchema>;

  let fixture: Awaited<ReturnType<typeof startFakeUncCloud>>;
  let dispatcher: Agent;
  let app: string;
  let otherApp: string;
  let caDirectory: string | undefined;
  const cleanups: (() => Promise<void>)[] = [];
  const proofBundles = new Map<string, Bundle>();
  const proofs: { origin: string; nonce: string }[] = [];

  beforeAll(async () => {
    const ca = createFakeGitLabCertificateAuthority();
    caDirectory = ca.directory;
    const tls = createLoopbackTlsCertificate(ca.directory, ca.directory, Date.now());
    dispatcher = new Agent({ connect: { ca: readFileSync(ca.certificatePath) } });
    cleanups.push(() => dispatcher.destroy());
    async function startProofServer() {
      const server = createServer(tls, (req, res) => {
        const origin = `https://127.0.0.1:${String(req.socket.localPort)}`;
        const url = new URL(req.url ?? "/", origin);
        const nonce = url.searchParams.get("nonce");
        const bundle = proofBundles.get(origin);
        if (req.method !== "GET" || url.pathname !== proofPath || nonce === null) {
          res.writeHead(404).end();
          return;
        }
        proofs.push({ origin, nonce });
        if (!bundle || !/^[a-z0-9_-]{16,128}$/i.test(nonce)) {
          res.writeHead(404).end();
          return;
        }
        const payload = `${nonce}\n${bundle.client_id}\n${origin}`;
        const proof = createHmac("sha256", bundle.client_secret)
          .update(payload)
          .digest("base64url");
        res
          .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
          .end(JSON.stringify({ clientId: bundle.client_id, proof }));
      });
      cleanups.push(
        () =>
          new Promise<void>((resolve, reject) => {
            server.close((error) => {
              if (error) reject(error);
              else resolve();
            });
            server.closeAllConnections();
          }),
      );
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing HTTPS proof listener");
      return `https://127.0.0.1:${String(address.port)}`;
    }
    app = await startProofServer();
    otherApp = await startProofServer();
    fixture = await startFakeUncCloud(ca.directory);
    cleanups.push(() => fixture.close());
  });

  beforeEach(() => {
    fixture.control.reset();
    fixture.control.setClock(originalTime);
    proofBundles.clear();
    proofs.length = 0;
  });

  afterAll(async () => {
    try {
      const results = await Promise.allSettled(cleanups.map((close) => close()));
      const failure = results.find((result) => result.status === "rejected");
      if (failure)
        throw new Error("Could not close unc cloud test fixtures", { cause: failure.reason });
    } finally {
      if (caDirectory) rmSync(caDirectory, { recursive: true, force: true });
    }
  });

  function metadata(origin: string) {
    return {
      redirect_uris: [origin + callbackPath],
      client_name: "unc",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_basic",
      scope: runtimeScope,
      software_id: "unc",
      software_version: "1.2.3",
      unc_runtime_protocol_version: 42,
    };
  }

  function basic(bundle: Bundle) {
    return `Basic ${Buffer.from(`${bundle.client_id}:${bundle.client_secret}`).toString("base64")}`;
  }

  async function call(
    route: string,
    opts: {
      method?: "GET" | "POST" | "PUT";
      body?: object | URLSearchParams;
      authorization?: string;
      cookie?: string;
      idempotencyKey?: string;
    } = {},
  ) {
    const data = opts.body;
    const form = data instanceof URLSearchParams;
    const body = data === undefined ? undefined : form ? data.toString() : JSON.stringify(data);
    const response = await request(new URL(route, fixture.origin), {
      dispatcher,
      method: opts.method ?? "GET",
      headers: {
        ...(opts.authorization && { authorization: opts.authorization }),
        ...(opts.cookie && { cookie: opts.cookie }),
        ...(opts.idempotencyKey && { "idempotency-key": opts.idempotencyKey }),
        ...(opts.body && {
          "content-type": form ? "application/x-www-form-urlencoded" : "application/json",
        }),
      },
      ...(body !== undefined && { body }),
      signal: AbortSignal.timeout(5_000),
    });
    const text = await response.body.text();
    return {
      status: response.statusCode,
      body: text ? z.json().parse(JSON.parse(text)) : null,
      location: response.headers.location,
    };
  }

  function expectError(response: Awaited<ReturnType<typeof call>>, status: number, error: string) {
    expect(response).toMatchObject({ status, body: { error } });
  }

  function post(route: string, body?: object | URLSearchParams, authorization?: string) {
    return call(route, { method: "POST", body, authorization });
  }

  async function register(origin = app) {
    const reply = await post(`${auth}/register`, metadata(origin));
    expect(reply.status).toBe(201);
    const bundle = bundleSchema.parse(reply.body);
    expect(new URL(bundle.registration_client_uri).origin).toBe(fixture.origin);
    return bundle;
  }

  function verify(bundle: Bundle) {
    return post(`${cloud}/instance/verify`, undefined, basic(bundle));
  }

  async function active(origin = app) {
    const bundle = await register(origin);
    proofBundles.set(origin, bundle);
    expect(await verify(bundle)).toMatchObject({ status: 200, body: { state: "active" } });
    return bundle;
  }

  function replace(bundle: Bundle, origin: string, rat = bundle.registration_access_token) {
    return call(bundle.registration_client_uri, {
      method: "PUT",
      authorization: `Bearer ${rat}`,
      body: {
        ...metadata(origin),
        client_id: bundle.client_id,
        client_secret: bundle.client_secret,
      },
    });
  }

  function authorize(bundle: Bundle, key?: string, scope = baseScope, origin = app) {
    const params = new URLSearchParams({
      client_id: bundle.client_id,
      redirect_uri: origin + callbackPath,
      response_type: "code",
      state: "unchanged-state",
      scope,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    return call(`${auth}/authorize?${params}`, {
      cookie: key && `unrelated=value; ${FAKE_UNC_CLOUD_IDENTITY_COOKIE}=${key}`,
    });
  }

  function redirect(reply: Awaited<ReturnType<typeof authorize>>) {
    expect(reply.status).toBe(302);
    const url = new URL(z.string().parse(reply.location));
    expect(url.pathname).toBe(callbackPath);
    expect(url.searchParams.get("state")).toBe("unchanged-state");
    return url.searchParams;
  }

  async function issueCode(bundle: Bundle, scope = baseScope, identity = person, origin = app) {
    const { key } = fixture.control.scriptIdentity(identity);
    const params = redirect(await authorize(bundle, key, scope, origin));
    expect(params.has("error")).toBe(false);
    return must(params.get("code"), "Authorization code");
  }

  function exchange(bundle: Bundle, code: string, proof = verifier, origin = app) {
    return post(
      `${auth}/token`,
      new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: proof,
        redirect_uri: origin + callbackPath,
      }),
      basic(bundle),
    );
  }

  async function issue(bundle: Bundle, scope = baseScope, identity = person, origin = app) {
    const result = await exchange(
      bundle,
      await issueCode(bundle, scope, identity, origin),
      verifier,
      origin,
    );
    expect(result.status).toBe(200);
    return grantSchema.parse(result.body);
  }

  function refresh(bundle: Bundle, token: string) {
    return post(
      `${auth}/token`,
      new URLSearchParams({ grant_type: "refresh_token", refresh_token: token }),
      basic(bundle),
    );
  }

  function ack(bundle: Bundle, gid: string) {
    return post(`${cloud}/grants/${gid}/ack`, undefined, basic(bundle));
  }

  function revoke(bundle: Bundle, token: string) {
    return post(
      `${auth}/revoke`,
      new URLSearchParams({ token, token_type_hint: "refresh_token" }),
      basic(bundle),
    );
  }

  function billing(token: string) {
    return call(`${cloud}/billing?orgId=${member.id}`, { authorization: `Bearer ${token}` });
  }

  it("requires issued uncover scope and replays a committed write after its reply drops", async () => {
    const bundle = await active();
    const unscoped = await issue(bundle);
    expect((await ack(bundle, unscoped.gid)).status).toBe(200);
    const send = (route: string, body: object, token: string, idempotencyKey?: string) =>
      call(route, { method: "POST", body, authorization: `Bearer ${token}`, idempotencyKey });
    for (const token of ["fabricated", unscoped.access_token]) {
      expectError(await send(UNCOVER_API_PATHS.search, {}, token), 401, "unauthorized");
    }

    const scope = `${baseScope} unc.uncover`;
    const grant = await issue(bundle, scope);
    expect((await ack(bundle, grant.gid)).status).toBe(200);
    const invoke = (route: string, body: object, key?: string) =>
      send(route, body, grant.access_token, key);
    const create = (body: object, key?: string) => invoke(UNCOVER_API_PATHS.createTopic, body, key);
    const input = { hub_ref: "/npm/react", board: "issues", title: "First", post: "Details" };
    expectError(await create(input), 400, "invalid_request");
    expectError(await create({ ...input, board: "unknown" }, "invalid"), 400, "invalid_request");

    fixture.control.queueFault({ endpoint: "uncoverCreateTopic", drop: true });
    await expect(create(input, "first")).rejects.toMatchObject({ code: "UND_ERR_SOCKET" });
    const replay = await create(input, "first");
    const { ref } = uncoverCreateTopicResponseSchema.parse(replay.body);
    expect(await create({ ...input, title: "Changed request" }, "first")).toEqual(replay);

    const second = { ...input, title: "Second", post: "Other details" };
    fixture.control.queueFault({ endpoint: "uncoverCreateTopic", echoBearer: true });
    const refusal = await create(second, "duplicate-check");
    expect(refusal.status).toBe(409);
    expect(uncoverRejectionSchema.parse(refusal.body)).toMatchObject({
      rule: "possible_duplicates",
      possible_duplicates: [{ ref, title: input.title, rank: 1 }],
      hint: `Bearer ${grant.access_token}`,
    });
    const distinct = { ...second, distinct_from: [ref] };
    expectError(await create(distinct, "duplicate-check"), 409, "possible_duplicates");
    expect((await create(distinct, "second")).status).toBe(201);
    expect(await create({ ...input, distinct_from: [ref] }, "identical")).toMatchObject({
      status: 409,
      body: {
        rule: "duplicate",
        hint: "Use the existing item or give feedback on it.",
        duplicate_of: ref,
      },
    });

    fixture.control.queueFault({ endpoint: "uncoverSearch", echoBearer: true });
    const search = await invoke(UNCOVER_API_PATHS.search, { ref: input.hub_ref });
    const results = uncoverSearchResponseSchema.parse(search.body).results;
    expect(results.map(({ title }) => title).toSorted()).toEqual(["First", "Second"]);
    expect(results[0]?.snippet).toBe(`Bearer ${grant.access_token}`);

    const topic_ref = ref;
    const post = await invoke(UNCOVER_API_PATHS.createPost, { topic_ref, post: "Reply" }, "post");
    expect(post).toMatchObject({ status: 201, body: { id: "1", ref: `${topic_ref}/1` } });
    expect(
      await invoke(UNCOVER_API_PATHS.propose, { topic_ref, post: "Edit" }, "proposal"),
    ).toMatchObject({ status: 201, body: { id: "p1", ref: `${topic_ref}/p1` } });
    expect(await invoke(UNCOVER_API_PATHS.read, { ref })).toMatchObject({
      status: 200,
      body: {
        kind: "topic",
        topic: { head: { text: input.post } },
        posts: [{ text: "Reply" }],
        proposals: [{ post: "Edit" }],
      },
    });
    expect(await invoke(UNCOVER_API_PATHS.read, { ref: `${ref}/missing` })).toMatchObject({
      status: 422,
      body: { error: "unknown_ref", rule: "unknown_ref", hint: "Use a ref returned by uncover." },
    });
    expectError(await invoke("/over/api/v1/missing", { ref }), 404, "unknown_endpoint");
    expect(
      await invoke(
        UNCOVER_API_PATHS.feedback,
        { topic_ref, target: "1", kind: "confirmed" },
        "feedback",
      ),
    ).toMatchObject({ status: 200, body: { target: "1", kind: "confirmed" } });

    const state = fixture.control.inspect();
    expect(state.requests.filter((entry) => entry.idempotencyKey === "first")).toMatchObject(
      Array.from({ length: 3 }, () => ({
        endpoint: "uncoverCreateTopic",
        subject: person.sub,
        scope,
        idempotencyKey: "first",
      })),
    );
    expect(JSON.stringify(state)).not.toContain(grant.access_token);
  });

  it("issues fresh pending clients, proves activation once, and distinguishes expiry, revoke and bad credentials", async () => {
    expectError(
      await post(`${auth}/register`, { ...metadata(app), client_id: "caller-supplied" }),
      400,
      "invalid_client_metadata",
    );
    const bundle = await register();
    const unused = await register();
    expect(unused.client_id).not.toBe(bundle.client_id);
    expect(fixture.control.inspect().instances).toMatchObject([
      { clientId: bundle.client_id, state: "pending" },
      { clientId: unused.client_id, state: "pending" },
    ]);
    expect(proofs).toEqual([]);
    expectError(await verify({ ...bundle, client_secret: "wrong-secret" }), 401, "invalid_client");
    expect(proofs).toEqual([]);
    proofBundles.set(app, { ...bundle, client_secret: "wrong-proof-key" });
    expectError(await verify(bundle), 503, "instance_unreachable");
    expect(fixture.control.inspect().instances[0]?.state).toBe("pending");
    proofBundles.set(app, bundle);
    expect(await verify(bundle)).toMatchObject({ status: 200, body: { state: "active" } });
    expect(proofs.map(({ origin }) => origin)).toEqual([app, app]);
    expect(proofs[0]?.nonce).not.toBe(proofs[1]?.nonce);
    proofBundles.clear();
    expect(await verify(bundle)).toMatchObject({ status: 200, body: { state: "active" } });
    expect(proofs).toHaveLength(2);

    fixture.control.advanceClock(day);
    expectError(await verify(unused), 410, "registration_expired");
    expectError(await replace(unused, otherApp), 410, "registration_expired");
    expect(fixture.control.revokeInstance(bundle.client_id)).toBe(true);
    expectError(await verify(bundle), 403, "registration_revoked");
    expectError(await replace(bundle, otherApp), 403, "registration_revoked");
    expect(proofs).toHaveLength(2);
  });

  it.each([false, true])(
    "replaces the proven origin without rotating credentials (active=%s)",
    async (wasActive) => {
      const bundle = wasActive ? await active() : await register();
      proofs.length = 0;
      expectError(
        await replace(bundle, otherApp, "wrong-registration-token"),
        401,
        "invalid_client",
      );
      expect(proofs).toEqual([]);
      expectError(await replace(bundle, otherApp), 503, "instance_unreachable");
      expect(fixture.control.inspect().instances[0]?.origin).toBe(app);
      proofBundles.set(otherApp, bundle);
      const updated = await replace(bundle, otherApp);
      expect(updated).toMatchObject({
        status: 200,
        body: { ...metadata(otherApp), ...bundle },
      });
      expect(await replace(bundle, otherApp)).toEqual(updated);
      expect(proofs.map(({ origin }) => origin)).toEqual([otherApp, otherApp]);
      expect(fixture.control.inspect().instances).toMatchObject([
        { origin: otherApp, state: wasActive ? "active" : "pending" },
      ]);
      expect(await verify(bundle)).toMatchObject({ status: 200, body: { state: "active" } });
      const { key } = fixture.control.scriptIdentity(person);
      expectError(await authorize(bundle, key), 400, "invalid_redirect_uri");
      const result = await authorize(bundle, key, baseScope, otherApp);
      expect(new URL(z.string().parse(result.location)).origin).toBe(otherApp);
      expect(redirect(result).has("code")).toBe(true);
    },
  );

  it("serves anonymous capabilities and applies overrides only to a valid active client", async () => {
    const defaults = {
      features: { account: true, runtimes: true, uncover: false },
      cloudRuntimeProtocolVersions: [2, 17],
      ttlSeconds: 101,
    };
    fixture.control.setCapabilities(defaults);
    const bundle = await active();
    fixture.control.setInstanceFeatures(bundle.client_id, { runtimes: false });
    expect(await call(`${cloud}/capabilities`)).toMatchObject({ status: 200, body: defaults });
    const capabilities = (client: Bundle) =>
      call(`${cloud}/capabilities`, { authorization: basic(client) });
    expect(await capabilities(bundle)).toMatchObject({
      status: 200,
      body: { ...defaults, features: { ...defaults.features, runtimes: false } },
    });
    expectError(await capabilities(await register()), 401, "invalid_client");
    fixture.control.revokeInstance(bundle.client_id);
    expectError(await capabilities(bundle), 403, "registration_revoked");
  });

  it("requires a consent identity, runtime role and fresh origin proof before issuing a code", async () => {
    const bundle = await active();
    expectError(await authorize(bundle), 400, "unscripted_authorization");
    const canceled = fixture.control.scriptIdentity({ ...person, cancel: true });
    expect(Object.fromEntries(redirect(await authorize(bundle, canceled.key)))).toEqual({
      state: "unchanged-state",
      error: "access_denied",
    });
    const selectedMember = fixture.control.scriptIdentity({ ...person, consentOrgId: member.id });
    expect(
      Object.fromEntries(redirect(await authorize(bundle, selectedMember.key, runtimeScope))),
    ).toEqual({
      state: "unchanged-state",
      error: "access_denied",
      error_description: "insufficient_org_role",
    });
    proofBundles.clear();
    expect(Object.fromEntries(redirect(await authorize(bundle, selectedMember.key)))).toEqual({
      state: "unchanged-state",
      error: "instance_unreachable",
    });
    expect(fixture.control.inspect()).toMatchObject({ consents: [], grants: [], heads: [] });
    proofBundles.set(app, bundle);
    expect(redirect(await authorize(bundle, selectedMember.key)).has("code")).toBe(true);
    expect(fixture.control.inspect().consents).toMatchObject([{ org: member, state: "consented" }]);
  });

  it("changes OAuth state only when scripted, without altering the registered callback or losing the code", async () => {
    const bundle = await active();
    for (const identity of [person, { ...person, tamperState: true }]) {
      const { key } = fixture.control.scriptIdentity(identity);
      const reply = await authorize(bundle, key);
      expect(reply.status).toBe(302);
      const location = new URL(z.string().parse(reply.location));
      expect(location.origin).toBe(app);
      expect(location.pathname).toBe(callbackPath);
      expect(location.searchParams.get("code")).toMatch(/.+/);
      expect(location.searchParams.has("error")).toBe(false);
      expect(location.searchParams.get("state")).toBe(
        "tamperState" in identity ? "unchanged-state-mismatch" : "unchanged-state",
      );
    }
  });

  it("binds redemption to S256 and signs verifiable claims with per-client-subject generations", async () => {
    const bundle = await active();
    const other = await active(otherApp);
    const code = await issueCode(bundle, runtimeScope);
    const proof = await exchange(bundle, code, "x".repeat(43));
    expectError(proof, 400, "invalid_grant");
    expectError(await exchange(other, code), 400, "invalid_grant");
    expectError(await exchange(bundle, code, verifier, otherApp), 400, "invalid_grant");
    expect(fixture.control.inspect().grants).toEqual([]);

    const reply = await exchange(bundle, code);
    expect(reply.status).toBe(200);
    const grant = grantSchema.parse(reply.body);
    expect(grant).toMatchObject({ gen: 1, scope: runtimeScope });
    const jwks = z
      .object({
        keys: z.array(
          z.object({
            kty: z.literal("EC"),
            crv: z.literal("P-256"),
            x: z.string(),
            y: z.string(),
            kid: z.string(),
          }),
        ),
      })
      .parse((await call("/api/auth/jwks")).body);
    const { payload, protectedHeader } = await jwtVerify(grant.id_token, createLocalJWKSet(jwks), {
      issuer: fixture.origin,
      audience: bundle.client_id,
      algorithms: ["ES256"],
      requiredClaims: ["exp", "sub"],
      currentDate: new Date(originalTime),
    });
    expect(protectedHeader.alg).toBe("ES256");
    expect(payload).toMatchObject({
      sub: person.sub,
      unc_org: owner.id,
      unc_org_slug: owner.slug,
      gid: grant.gid,
      gen: 1,
    });
    expectError(await exchange(bundle, code), 400, "invalid_grant");
    expect(await issue(bundle)).toMatchObject({ gen: 2 });
    expect(await issue(bundle, baseScope, { ...person, sub: "second-subject" })).toMatchObject({
      gen: 1,
    });
    expect(await issue(other, baseScope, person, otherApp)).toMatchObject({ gen: 1 });
    expect(fixture.control.inspect().grants.map(({ state }) => state)).toEqual([
      "issued",
      "issued",
      "issued",
      "issued",
    ]);
  });

  it("fences stale acknowledgements even after revoke and expires unacked grants after 24 hours", async () => {
    const bundle = await active();
    const a = await issue(bundle);
    const b = await issue(bundle);
    const later = await issue(bundle);
    expect(await billing(b.access_token)).toMatchObject({ status: 403 });
    expectError(await refresh(bundle, b.refresh_token), 400, "invalid_grant");
    fixture.control.advanceClock(b.expires_in * 1_000);
    expect(await ack(bundle, b.gid)).toMatchObject({ status: 200 });
    expect(await ack(bundle, b.gid)).toMatchObject({ status: 200 });
    expectError(await ack(bundle, a.gid), 409, "stale_grant");
    expect(fixture.control.inspect()).toMatchObject({
      grants: [{ state: "superseded" }, { state: "active" }, { state: "issued" }],
      heads: [{ ackedGen: b.gen }],
    });
    expect(await revoke(bundle, b.refresh_token)).toMatchObject({ status: 200 });
    expect(await revoke(bundle, b.refresh_token)).toMatchObject({ status: 200 });
    expectError(await ack(bundle, a.gid), 409, "stale_grant");
    fixture.control.setClock(originalTime + day);
    expectError(await ack(bundle, later.gid), 410, "grant_expired");
    expect(fixture.control.inspect()).toMatchObject({
      grants: [{ state: "superseded" }, { state: "revoked" }, { state: "expired" }],
      heads: [{ ackedGen: b.gen }],
    });
  });

  it("binds non-rotating refresh and runtime billing to the active grant and current org role", async () => {
    const bundle = await active();
    const other = await active(otherApp);
    const base = await issue(bundle);
    expect(await ack(bundle, base.gid)).toMatchObject({ status: 200 });
    expect(await billing(base.access_token)).toMatchObject({ status: 403 });
    const grant = await issue(bundle, runtimeScope);
    expect(await billing(grant.access_token)).toMatchObject({ status: 403 });
    expect(await ack(other, grant.gid)).toMatchObject({ status: 404 });
    expect(await ack(bundle, grant.gid)).toMatchObject({ status: 200 });
    fixture.control.setBilling(owner.id, false);
    expect(await billing(grant.access_token)).toMatchObject({
      status: 200,
      body: { orgSlug: owner.slug, canProvision: false },
    });
    fixture.control.setMemberships(person.sub, [
      { ...owner, role: "member" },
      { ...member, role: "owner" },
    ]);
    expect(await billing(grant.access_token)).toMatchObject({ status: 403 });
    fixture.control.setMemberships(person.sub, []);
    expect(await billing(grant.access_token)).toMatchObject({ status: 403 });
    fixture.control.setMemberships(person.sub, person.orgs);

    expectError(await refresh(other, grant.refresh_token), 400, "invalid_grant");
    expectError(
      await refresh({ ...bundle, client_secret: "bad-client" }, grant.refresh_token),
      401,
      "invalid_client",
    );
    expect(await revoke(other, grant.refresh_token)).toMatchObject({ status: 200 });
    fixture.control.advanceClock(1_000);
    fixture.control.queueFault({ endpoint: "token", drop: true });
    await expect(refresh(bundle, grant.refresh_token)).rejects.toMatchObject({
      code: "UND_ERR_SOCKET",
    });
    expect(fixture.control.inspect().grants.find(({ gid }) => gid === grant.gid)).toMatchObject({
      state: "active",
      lastRefreshAt: originalTime + 1_000,
    });
    const recovered = await refresh(bundle, grant.refresh_token);
    const next = await refresh(bundle, grant.refresh_token);
    expect(recovered).toMatchObject({
      status: 200,
      body: { refresh_token: grant.refresh_token, scope: runtimeScope },
    });
    expect(next).toMatchObject({
      status: 200,
      body: { refresh_token: grant.refresh_token, scope: runtimeScope },
    });
    const access = z.object({ access_token: z.string().min(1) });
    const recoveredToken = access.parse(recovered.body).access_token;
    expect(recoveredToken).not.toBe(access.parse(next.body).access_token);
    expect(await billing(recoveredToken)).toMatchObject({ status: 200 });
    expect(await revoke(bundle, grant.refresh_token)).toMatchObject({ status: 200 });
    expect(await billing(recoveredToken)).toMatchObject({ status: 403 });
    expectError(await refresh(bundle, grant.refresh_token), 400, "invalid_grant");
  });

  it("guards HTTP controls and scripts one-shot overrides, barriers, committed drops and field omissions", async () => {
    const route = FAKE_UNC_CLOUD_CONTROL_PATH;
    const access = `Bearer ${fixture.controlKey}`;
    const state = (authorization?: string) => call(`${route}/state`, { authorization });
    const script = (action: string, data?: object) => post(`${route}/${action}`, data, access);
    expect(await state()).toMatchObject({ status: 403 });
    expect(await state("Bearer wrong-control-key")).toMatchObject({ status: 403 });
    expect(
      await post(`${route}/faults`, {
        endpoint: "register",
        response: { status: 503, body: { error: "unavailable" } },
      }),
    ).toMatchObject({ status: 403 });
    const bundle = await register();
    proofBundles.set(app, bundle);
    expect(
      await script("faults", {
        endpoint: "verify",
        response: { status: 429, body: { error: "try_again" } },
      }),
    ).toMatchObject({ status: 200 });
    expectError(await verify(bundle), 429, "try_again");
    expect(proofs).toEqual([]);
    expect(
      await script("faults", {
        endpoint: "verify",
        before: "prove",
        after: "activated",
        drop: true,
      }),
    ).toMatchObject({ status: 200 });
    const verifyResult = verify(bundle);
    const settled = Promise.allSettled([verifyResult]);
    try {
      expect(await script("barriers/wait", { name: "prove" })).toMatchObject({
        status: 200,
        body: { reached: true },
      });
      expect((await state(access)).body).toMatchObject({ instances: [{ state: "pending" }] });
      expect(proofs).toEqual([]);
      expect(await script("barriers/release", { name: "prove" })).toMatchObject({ status: 200 });
      expect(await fixture.control.waitForBarrier("activated", AbortSignal.timeout(5_000))).toBe(
        true,
      );
      expect((await state(access)).body).toMatchObject({ instances: [{ state: "active" }] });
      expect(proofs).toHaveLength(1);
    } finally {
      fixture.control.releaseBarrier("prove");
      fixture.control.releaseBarrier("activated");
      await settled;
    }
    await expect(verifyResult).rejects.toMatchObject({ code: "UND_ERR_SOCKET" });
    expect(await verify(bundle)).toMatchObject({ status: 200, body: { state: "active" } });
    expect(proofs).toHaveLength(1);

    expect(
      await script("faults", { endpoint: "token", omit: ["id_token", "refresh_token"] }),
    ).toMatchObject({ status: 200 });
    const identityReply = await script("identities", person);
    expect(identityReply.status).toBe(201);
    const { key } = z.object({ key: z.string() }).parse(identityReply.body);
    const code = must(redirect(await authorize(bundle, key)).get("code"), "Authorization code");
    const stripped = await exchange(bundle, code);
    expect(stripped.status).toBe(200);
    expect(stripped.body).not.toHaveProperty("id_token");
    expect(stripped.body).not.toHaveProperty("refresh_token");
    expect(fixture.control.inspect().grants).toMatchObject([{ gen: 1, state: "issued" }]);
    const grant = await issue(bundle);
    expect(grant.gen).toBe(2);

    await replace(bundle, app);
    await refresh(bundle, grant.refresh_token);
    await billing(grant.access_token);
    const inspected = await state(access);
    expect(inspected.status).toBe(200);
    expect(inspected.body).toEqual(fixture.control.inspect());
    expect(fixture.control.inspect().requests.slice(-3)).toEqual([
      { endpoint: "replace", auth: "bearer", clientId: bundle.client_id, grantType: null },
      { endpoint: "token", auth: "basic", clientId: bundle.client_id, grantType: "refresh_token" },
      { endpoint: "billing", auth: "bearer", clientId: null, grantType: null },
    ]);
    const evidence = JSON.stringify(inspected.body);
    for (const secret of [
      fixture.controlKey,
      key,
      code,
      verifier,
      challenge,
      bundle.client_secret,
      basic(bundle),
      bundle.registration_access_token,
      grant.access_token,
      grant.refresh_token,
      grant.id_token,
    ]) {
      expect(evidence).not.toContain(secret);
    }
    expect(await script("reset")).toMatchObject({ status: 200 });
    expect((await state(access)).body).toMatchObject({
      instances: [],
      consents: [],
      grants: [],
      heads: [],
      requests: [],
    });
  });
});
