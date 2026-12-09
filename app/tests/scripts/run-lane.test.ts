import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const RUN_LANE = path.resolve(import.meta.dirname, "../../scripts/run-lane.mjs");

// A child that prints Playwright-style web server lines between its own, with
// one line split across two writes.
const CHILD = [
  'process.stdout.write("Running 1 test\\n[WebServer] GET /api 200\\n");',
  'process.stdout.write("  1 fail");',
  'setTimeout(() => { process.stdout.write("ed\\n[WebServer] [span:1] done"); process.stderr.write("[WebServer] crash\\n"); }, 20);',
].join("\n");

describe("run-lane on CI", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function run(ci: string) {
    dir = mkdtempSync(path.join(os.tmpdir(), "run-lane-"));
    const result = spawnSync(process.execPath, [RUN_LANE, "demo", process.execPath, "-e", CHILD], {
      encoding: "utf8",
      env: { ...process.env, CI: ci, UNC_TEST_LOG_DIR: dir },
    });
    const [file] = readdirSync(dir);
    return { ...result, log: readFileSync(path.join(dir, file ?? ""), "utf8") };
  }

  it("passes stdout without web server lines and prints no log path", () => {
    const { stdout, stderr, log, status } = run("true");
    expect(status).toBe(0);
    expect(stdout).toBe("Running 1 test\n  1 failed\n[demo] exit 0\n");
    expect(stderr).toBe("[WebServer] crash\n");
    expect(log).toContain("[WebServer] GET /api 200");
    expect(log).toContain("[WebServer] [span:1] done");
  });

  it("keeps the terminal quiet and names the log off CI", () => {
    const { stdout, log } = run("false");
    expect(stdout).toMatch(/^\[demo\] exit 0 — full output: .*demo-.*\.log\n$/);
    expect(log).toContain("  1 failed");
  });
});

describe("run-lane native crash reports", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  // A temp cwd holding a fake `gdb` on PATH, which logs its arguments and
  // prints a stack, so a report never depends on a real debugger or core.
  function setup() {
    dir = mkdtempSync(path.join(os.tmpdir(), "run-lane-crash-"));
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "gdb"),
      `#!/bin/sh\necho "$@" >> "${path.join(dir, "gdb-calls")}"\necho "#0 0xdead in fake_frame ()"\n`,
    );
    chmodSync(path.join(bin, "gdb"), 0o755);
    const cwd = path.join(dir, "app");
    mkdirSync(cwd);
    return { bin, cwd };
  }

  function run(
    lane: string,
    child: string,
    env: Record<string, string> = {},
    seed: Record<string, string> = {},
  ) {
    const { bin, cwd } = setup();
    for (const [name, text] of Object.entries(seed)) writeFileSync(path.join(cwd, name), text);
    const result = spawnSync(process.execPath, [RUN_LANE, lane, process.execPath, "-e", child], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        CI: "true",
        UNC_TEST_LOG_DIR: path.join(dir, "logs"),
        // The test-map schedule runs this file with its own coverage output set;
        // only the case that tests that directory opts in.
        TEST_MAP_COVERAGE_OUT: "",
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        ...env,
      },
    });
    const calls = existsSync(path.join(dir, "gdb-calls"))
      ? readFileSync(path.join(dir, "gdb-calls"), "utf8")
      : "";
    return { ...result, cwd, calls };
  }

  const CRASHED_CORE = 'require("node:fs").writeFileSync("core", "x"); process.exit(3);';

  it("runs the vitest child with the soft core limit raised to the hard limit", () => {
    const hard = spawnSync("sh", ["-c", "ulimit -Hc"], { encoding: "utf8" }).stdout.trim();
    const { stdout, status } = run(
      "vitest",
      'process.stdout.write("limit " + require("node:child_process").execSync("ulimit -c", { shell: "/bin/sh" }));',
    );
    expect(status).toBe(0);
    expect(stdout).toContain(`limit ${hard}\n`);
    expect(stdout).toMatch(
      new RegExp(
        `^\\[vitest\\] native crash reports: node ${process.versions.node}, v8 \\S+, core limit ${hard}, pattern .+\\n`,
      ),
    );
  });

  it("reports a new core and keeps the child's exit status", () => {
    const { stdout, status, cwd, calls } = run("vitest", CRASHED_CORE);
    expect(status).toBe(3);
    const report = readFileSync(
      path.join(cwd, "test-results/crash-reports/crash-core.txt"),
      "utf8",
    );
    expect(report).toContain("#0 0xdead in fake_frame ()");
    expect(report).toContain(`core ${path.join(cwd, "core")} (1 bytes)`);
    expect(stdout).toContain("#0 0xdead in fake_frame ()");
    expect(stdout).toContain("report written to");
    expect(calls).toContain(`${process.execPath} ${path.join(cwd, "core")}`);
    expect(stdout.trimEnd().endsWith("[vitest] exit 3")).toBe(true);
  });

  it("writes the report beside TEST_MAP_COVERAGE_OUT on the test-map schedule", () => {
    const { status, cwd } = run("vitest", CRASHED_CORE, {
      TEST_MAP_COVERAGE_OUT: "../test-map/cov.json",
    });
    expect(status).toBe(3);
    expect(readFileSync(path.join(cwd, "../test-map/crash-core.txt"), "utf8")).toContain(
      "fake_frame",
    );
  });

  it("keeps the child's exit status when the report cannot be written", () => {
    const { stdout, status } = run(
      "vitest",
      `require("node:fs").writeFileSync("test-results", "not a dir"); ${CRASHED_CORE}`,
    );
    expect(status).toBe(3);
    expect(stdout).toContain("report not written to");
    expect(stdout).toContain("fake_frame");
  });

  it("ignores cores left before the lane started and files that only look like cores", () => {
    const { status, calls } = run(
      "vitest",
      'require("node:fs").writeFileSync("corefile", "x"); process.exit(2);',
      {},
      { "core.12": "earlier run" },
    );
    expect(status).toBe(2);
    expect(calls).toBe("");
  });

  it("reports a core the run overwrote", () => {
    const { status, calls, cwd } = run(
      "vitest",
      [
        'const fs = require("node:fs");',
        'fs.writeFileSync("core", "this run"); fs.utimesSync("core", new Date(), new Date(Date.now() + 60_000));',
        "process.exit(4);",
      ].join("\n"),
      {},
      { core: "earlier run" },
    );
    expect(status).toBe(4);
    expect(calls).toContain(path.join(cwd, "core"));
  });

  it.each([
    ["e2e", "true"],
    ["vitest", "false"],
  ])("leaves the %s lane with CI=%s alone", (lane, ci) => {
    const { stdout, status, calls } = run(lane, CRASHED_CORE, { CI: ci });
    expect(status).toBe(3);
    expect(stdout).not.toContain("native crash reports");
    expect(calls).toBe("");
  });
});
