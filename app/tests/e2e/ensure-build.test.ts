import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { ensureBuild } from "../../e2e/harness/ensure-build";
import {
  BUILD_MANIFEST_FILE,
  CUSTOM_SERVER_ENTRY,
  buildInputs,
  readBuildManifest,
  writeBuildManifest,
} from "../../e2e/harness/server-identity";

const created: string[] = [];
const workers: ChildProcess[] = [];

function buildWorker(root: string, tag: string) {
  const script = path.join(root, "build-worker.mts");
  writeFileSync(
    script,
    `
    import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
    import path from "node:path";
    import { ensureBuild } from ${JSON.stringify(path.resolve("e2e/harness/ensure-build.ts"))};
    const [root, tag] = process.argv.slice(2);
    // The test's afterEach SIGKILLs a worker left waiting here.
    function waitFor(file) {
      while (!existsSync(path.join(root, file))) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    const rebuilt = await ensureBuild(root, {
      log(message) {
        if (message.includes("waiting")) writeFileSync(path.join(root, "waiting-" + tag), "waiting");
      },
      runBuild() {
        appendFileSync(path.join(root, "compilations"), tag + "\\n");
        rmSync(path.join(root, ".next"), { recursive: true, force: true });
        mkdirSync(path.join(root, ".next"));
        writeFileSync(path.join(root, "in-build-" + tag), "building");
        if (tag === "A") waitFor("release-A");
        writeFileSync(path.join(root, ".next", "BUILD_ID"), "built-" + tag);
        const entry = path.join(root, ${JSON.stringify(CUSTOM_SERVER_ENTRY)});
        mkdirSync(path.dirname(entry), { recursive: true });
        writeFileSync(entry, "");
        writeFileSync(entry + ".map", "{}");
      },
    });
    writeFileSync(path.join(root, "result-" + tag), JSON.stringify(rebuilt));
    // Keep the completed caller alive to prove the lock ends at publication.
    if (tag === "A") waitFor("exit-A");
  `,
  );
  const child = spawn(process.execPath, ["--import", "tsx", script, root, tag], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  workers.push(child);
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0 || signal === "SIGKILL") resolve();
      else reject(new Error(`Build worker failed: ${String(code)}\n${output}`));
    });
  });
  return { child, done, output: () => output };
}

async function waitForWorkerFile(
  root: string,
  name: string,
  worker: ReturnType<typeof buildWorker>,
) {
  // A cold worker start (tsx plus native Next bindings) can take over 30s on a
  // loaded CI shard, so only the test timeout bounds this wait.
  while (!existsSync(path.join(root, name))) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
      throw new Error(`Build worker did not write ${name}\n${worker.output()}`);
    }
    await delay(20);
  }
}

function appRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "unc-e2e-build-"));
  created.push(root);
  mkdirSync(path.join(root, "src"), { recursive: true });
  mkdirSync(path.join(root, ".next"), { recursive: true });
  writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(path.join(root, "src", "b.ts"), "export const b = 2;\n");
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["add", "src/a.ts", "src/b.ts"], { cwd: root });
  return root;
}

function writeBuildOutput(root: string, id: string): void {
  const entry = path.join(root, CUSTOM_SERVER_ENTRY);
  mkdirSync(path.dirname(entry), { recursive: true });
  writeFileSync(entry, "");
  writeFileSync(entry + ".map", "{}");
  writeFileSync(path.join(root, ".next", "BUILD_ID"), id);
}

function recordBuild(root: string): void {
  writeBuildOutput(root, "test-build\n");
  writeBuildManifest(root);
}

afterEach(async () => {
  await Promise.all(
    workers.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = new Promise<void>((resolve) => {
        child.once("close", () => {
          resolve();
        });
      });
      child.kill("SIGKILL");
      await closed;
    }),
  );
  while (created.length > 0) rmSync(created.pop() ?? "", { recursive: true, force: true });
});

describe("ensureBuild", () => {
  it.each(["completed", "crashed"])(
    "rechecks freshness after the lock holder %s",
    async (outcome) => {
      const root = appRoot();
      const first = buildWorker(root, "A");
      await waitForWorkerFile(root, "in-build-A", first);
      const second = buildWorker(root, "B");
      await waitForWorkerFile(root, "waiting-B", second);
      expect(existsSync(path.join(root, "in-build-B"))).toBe(false);

      if (outcome === "crashed") {
        first.child.kill("SIGKILL");
        await first.done;
      } else {
        writeFileSync(path.join(root, "release-A"), "release");
        await waitForWorkerFile(root, "result-A", first);
        expect(readFileSync(path.join(root, "result-A"), "utf8")).toBe("true");
      }
      await second.done;
      expect(readFileSync(path.join(root, "result-B"), "utf8")).toBe(
        outcome === "completed" ? "false" : "true",
      );
      expect(readFileSync(path.join(root, "compilations"), "utf8")).toBe(
        outcome === "completed" ? "A\n" : "A\nB\n",
      );
      expect(readBuildManifest(root)).toEqual(buildInputs(root));
      expect(
        await ensureBuild(root, {
          log: () => undefined,
          runBuild: () => {
            throw new Error("Unexpected compilation");
          },
        }),
      ).toBe(false);
      if (outcome === "completed") {
        // B completed while A still has its process alive after publication.
        expect(first.child.exitCode).toBeNull();
        writeFileSync(path.join(root, "exit-A"), "exit");
        await first.done;
      }
    },
    120_000,
  );

  it("releases the lock and removes a manifest written by a failed compiler", async () => {
    const root = appRoot();
    recordBuild(root);
    writeFileSync(path.join(root, "src/a.ts"), "export const a = 3;\n");
    await expect(
      ensureBuild(root, {
        log: () => undefined,
        runBuild: () => {
          writeBuildManifest(root);
          throw new Error("Compilation failed");
        },
      }),
    ).rejects.toThrow("Compilation failed");
    expect(readBuildManifest(root)).toBeNull();
    expect(await ensureBuild(root, { log: () => undefined, runBuild: () => undefined })).toBe(true);
  });

  describe.each(["missing build", "missing manifest", "source drift"])("%s", (trigger) => {
    it.each(["modified", "added", "deleted"])(
      "refuses inputs %s during compilation and rebuilds after restoring the inputs",
      async (change) => {
        const root = appRoot();
        if (trigger === "missing manifest") {
          writeBuildOutput(root, "unrecorded\n");
        } else if (trigger === "source drift") {
          recordBuild(root);
          writeFileSync(path.join(root, "src", "a.ts"), "export const a = 3;\n");
        }
        const captured = buildInputs(root);
        const changedFile = change === "added" ? "src/c.ts" : "src/b.ts";
        let builds = 0;
        const runBuild = () => {
          builds += 1;
          // Next clears its output directory during compilation.
          rmSync(path.join(root, ".next"), { recursive: true, force: true });
          mkdirSync(path.join(root, ".next"));
          if (change === "deleted") {
            unlinkSync(path.join(root, changedFile));
          } else {
            writeFileSync(path.join(root, changedFile), "export const changed = true;\n");
          }
          writeBuildOutput(root, "changed-during-build\n");
        };

        await expect(ensureBuild(root, { log: () => undefined, runBuild })).rejects.toThrow(
          new RegExp(
            `build inputs changed during next build --webpack[\\s\\S]*${change}: ${changedFile}`,
          ),
        );
        expect(builds).toBe(1);
        expect(readBuildManifest(root)).toBeNull();
        expect(existsSync(path.join(root, BUILD_MANIFEST_FILE))).toBe(false);
        if (change === "added") {
          unlinkSync(path.join(root, changedFile));
        } else {
          writeFileSync(path.join(root, changedFile), "export const b = 2;\n");
        }
        expect(buildInputs(root)).toEqual(captured);

        const stableBuild = () => {
          builds += 1;
          writeBuildOutput(root, "stable\n");
        };
        expect(await ensureBuild(root, { log: () => undefined, runBuild: stableBuild })).toBe(true);
        expect(builds).toBe(2);
        expect(await ensureBuild(root, { log: () => undefined, runBuild: stableBuild })).toBe(
          false,
        );
        expect(builds).toBe(2);
      },
    );
  });

  it("refuses startup when build inputs become unavailable during compilation", async () => {
    const root = appRoot();
    let builds = 0;

    await expect(
      ensureBuild(root, {
        log: () => undefined,
        runBuild: () => {
          builds += 1;
          rmSync(path.join(root, ".git"), { recursive: true });
          writeBuildOutput(root, "unverifiable\n");
        },
      }),
    ).rejects.toThrow("build inputs became unavailable during next build --webpack");
    expect(builds).toBe(1);
    expect(readBuildManifest(root)).toBeNull();
  });

  it("builds when BUILD_ID is missing and records the resulting inputs", async () => {
    const root = appRoot();
    let builds = 0;

    expect(
      await ensureBuild(root, {
        log: () => undefined,
        runBuild: () => {
          builds += 1;
          writeBuildOutput(root, "built\n");
        },
      }),
    ).toBe(true);
    expect(builds).toBe(1);
    expect(await ensureBuild(root, { log: () => undefined, runBuild: () => (builds += 1) })).toBe(
      false,
    );
    expect(builds).toBe(1);
  });

  it("skips a matching build and explains the recorded-input match", async () => {
    const root = appRoot();
    const messages: string[] = [];
    recordBuild(root);

    expect(await ensureBuild(root, { log: (message) => messages.push(message) })).toBe(false);
    expect(messages).toEqual([
      "[e2e] skipping next build --webpack: the recorded build inputs have no drift.",
    ]);
  });

  it.each([CUSTOM_SERVER_ENTRY, `${CUSTOM_SERVER_ENTRY}.map`])(
    "rebuilds when %s is missing despite a matching manifest",
    async (file) => {
      const root = appRoot();
      recordBuild(root);
      unlinkSync(path.join(root, file));
      const messages: string[] = [];

      expect(
        await ensureBuild(root, {
          log: (message) => messages.push(message),
          runBuild: () => {
            writeBuildOutput(root, "rebuilt\n");
          },
        }),
      ).toBe(true);
      expect(messages.join("\n")).toContain(`${file} is missing`);
      expect(readBuildManifest(root)).toEqual(buildInputs(root));
    },
  );

  it("does not reuse or publish a build with a directory in place of its map", async () => {
    const root = appRoot();
    recordBuild(root);
    rmSync(path.join(root, ".git"), { recursive: true });
    const map = path.join(root, `${CUSTOM_SERVER_ENTRY}.map`);
    unlinkSync(map);
    mkdirSync(map);

    await expect(
      ensureBuild(root, { log: () => undefined, runBuild: () => undefined }),
    ).rejects.toThrow(`build did not produce ${CUSTOM_SERVER_ENTRY}.map as a regular file`);
    expect(readBuildManifest(root)).toBeNull();
  });

  it("keeps a build whose inputs were restamped but not changed, as a fresh checkout does", async () => {
    const root = appRoot();
    recordBuild(root);
    const future = new Date(Date.now() + 10_000);
    utimesSync(path.join(root, "src", "a.ts"), future, future);
    let builds = 0;

    expect(await ensureBuild(root, { log: () => undefined, runBuild: () => (builds += 1) })).toBe(
      false,
    );
    expect(builds).toBe(0);
  });

  it("rebuilds after a source edit and refreshes the manifest", async () => {
    const root = appRoot();
    recordBuild(root);
    writeFileSync(path.join(root, "src", "a.ts"), "export const a = 3;\n");
    let builds = 0;

    expect(
      await ensureBuild(root, {
        log: () => undefined,
        runBuild: () => {
          builds += 1;
          writeBuildOutput(root, `build-${String(builds)}\n`);
        },
      }),
    ).toBe(true);
    expect(await ensureBuild(root, { log: () => undefined, runBuild: () => (builds += 1) })).toBe(
      false,
    );
    expect(builds).toBe(1);
  });

  it("rebuilds when a recorded source file has been deleted", async () => {
    const root = appRoot();
    recordBuild(root);
    unlinkSync(path.join(root, "src", "b.ts"));
    let builds = 0;

    expect(
      await ensureBuild(root, {
        log: () => undefined,
        runBuild: () => {
          builds += 1;
        },
      }),
    ).toBe(true);
    expect(builds).toBe(1);
  });

  it("rebuilds a BUILD_ID left without a manifest by an interrupted build", async () => {
    const root = appRoot();
    // An interrupted `next build` leaves BUILD_ID newer than every source file
    // and no manifest.
    writeBuildOutput(root, "partial\n");
    const messages: string[] = [];
    let builds = 0;

    expect(
      await ensureBuild(root, {
        log: (message) => messages.push(message),
        runBuild: () => {
          builds += 1;
          writeBuildOutput(root, "complete\n");
        },
      }),
    ).toBe(true);
    expect(builds).toBe(1);
    expect(messages).toEqual([
      "[e2e] rebuilding with next build --webpack: .next/BUILD_ID has no build manifest " +
        "(the build was interrupted or ran outside the harness).",
    ]);
    expect(existsSync(path.join(root, BUILD_MANIFEST_FILE))).toBe(true);
    expect(await ensureBuild(root, { log: () => undefined, runBuild: () => (builds += 1) })).toBe(
      false,
    );
    expect(builds).toBe(1);
  });

  it("rebuilds when the manifest cannot be parsed", async () => {
    const root = appRoot();
    writeBuildOutput(root, "test-build\n");
    writeFileSync(path.join(root, BUILD_MANIFEST_FILE), "{not json");
    let builds = 0;

    expect(
      await ensureBuild(root, {
        log: () => undefined,
        runBuild: () => {
          builds += 1;
        },
      }),
    ).toBe(true);
    expect(builds).toBe(1);
  });

  it("skips when build inputs cannot be listed outside a git repository", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "unc-e2e-build-nogit-"));
    created.push(root);
    mkdirSync(path.join(root, ".next"), { recursive: true });
    writeBuildOutput(root, "test-build\n");
    let builds = 0;

    expect(
      await ensureBuild(root, {
        log: () => undefined,
        runBuild: () => {
          builds += 1;
        },
      }),
    ).toBe(false);
    expect(builds).toBe(0);
  });
});
