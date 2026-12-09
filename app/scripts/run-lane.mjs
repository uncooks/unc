#!/usr/bin/env node
/**
 * `node scripts/run-lane.mjs <lane> <command> [args...]` — run one test lane
 * with its full output captured to a log file.
 *
 * The terminal gets the exit status and the log path (on CI, the status alone);
 * everything else is in the file. See `scripts/test-log.mjs` for why. `<lane>` names the log file, so a
 * directory holding several runs still says which lane each one came from.
 *
 * Everything after `<command>` is passed through unchanged, and pnpm appends
 * the caller's own arguments after those, so `pnpm test path/to/file.test.ts`,
 * `pnpm test -t "name"` and `pnpm test:e2e some.spec.ts` all still work.
 *
 * The watch lanes (`test:watch`, `test:e2e:ui`) do not come through here: they
 * are interactive, and their output belongs on the terminal driving them.
 * `test:postgres-concurrency` has its own runner because it preflights a real
 * server and clones a schema template before it can start.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  coreDumpCommand,
  crashReportHeader,
  listCores,
  newCores,
  reportCores,
} from "./crash-report.mjs";
import { childEnv, ON_CI, openTestLog } from "./test-log.mjs";

const [lane, command, ...args] = process.argv.slice(2);

if (!lane || !command) {
  process.stderr.write("usage: run-lane.mjs <lane> <command> [args...]\n");
  process.exit(2);
}

const log = openTestLog(lane);

// A vitest fork that dies on a signal gets a native crash report on CI; see
// crash-report.mjs. Other lanes and local runs are left alone.
const crashReports = ON_CI && lane === "vitest";
const header = crashReports ? `[${lane}] ${crashReportHeader()}` : "";
if (crashReports) process.stdout.write(`${header}\n`);
let coresBefore = new Map();
try {
  if (crashReports) coresBefore = listCores(process.cwd());
} catch {
  // Best-effort: an unreadable cwd only means every core counts as new.
}
const [file, argv] = crashReports ? coreDumpCommand(command, args) : [command, args];

const child = spawn(file, argv, {
  stdio: ["inherit", "pipe", "pipe"],
  env: childEnv(),
});
log.capture(child);

child.on("error", (err) => {
  log.alert(`[${lane}] could not start ${command}: ${err.message}\n`);
  log.close();
  process.exit(1);
});

child.on("close", (code, signal) => {
  log.close();
  if (crashReports) {
    try {
      reportCores({
        cores: newCores(process.cwd(), coresBefore),
        // The test-map schedule archives the coverage output's directory.
        dir: process.env.TEST_MAP_COVERAGE_OUT
          ? path.dirname(path.resolve(process.env.TEST_MAP_COVERAGE_OUT))
          : path.resolve("test-results/crash-reports"),
        header,
        write: (text) => fs.writeSync(1, text),
      });
    } catch (err) {
      // Best-effort: the lane's exit status below is the child's either way.
      try {
        fs.writeSync(1, `[${lane}] crash report failed: ${String(err)}\n`);
      } catch {}
    }
  }
  const status = signal ? `killed by ${signal}` : `exit ${String(code ?? 0)}`;
  // The runner's log file is gone with the container, so CI gets no path to it:
  // the job log above already holds the output.
  process.stdout.write(
    ON_CI ? `[${lane}] ${status}\n` : `[${lane}] ${status} — full output: ${log.path}\n`,
  );
  process.exit(code ?? (signal ? 1 : 0));
});
