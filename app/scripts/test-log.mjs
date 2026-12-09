/**
 * Full-output capture shared by the test lane runners (`scripts/run-lane.mjs`,
 * which drives `test`, `test:postgres` and `test:e2e`, and
 * `scripts/postgres-concurrency.mjs`).
 *
 * A broad run prints tens of thousands of lines, and the habit that produces is
 * piping it through `grep`/`tail`, which discards the failure detail you needed
 * and hides everything the filter did not match. So the complete stdout+stderr
 * goes to one file and the terminal gets two things: the exit status, and where
 * to read the rest. Open the log for anything more.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

// On CI the log file is unreachable — nobody opens /tmp on a runner, and the
// container is gone by the time anyone looks. There the job log IS the record,
// so everything goes to stdout as well. `CI` is set by GitLab (and by every
// other runner worth naming); `CI=false` opts back out.
export const ON_CI =
  process.env.CI !== undefined && process.env.CI !== "" && process.env.CI !== "false";

/**
 * Open a log file for one lane run.
 *
 * @param {string} name Filename prefix identifying the lane.
 */
export function openTestLog(name) {
  const dir = process.env.UNC_TEST_LOG_DIR ?? path.join(os.tmpdir(), "unc-test-logs");
  fs.mkdirSync(dir, { recursive: true });

  // Many runs share this directory — concurrent agents on one machine, several
  // runs from one agent. The pid and a uuid make the name unique so two runs
  // starting in the same millisecond cannot land on the same file. Nothing here
  // deletes anything: a log belongs to whoever asked for it, and a sweep would
  // take other runs' output with it.
  const file = path.join(
    dir,
    `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}-${String(process.pid)}-${randomUUID().slice(0, 8)}.log`,
  );
  // A file descriptor rather than a write stream: a runner ends on
  // `process.exit`, which drops whatever a stream still has buffered, and the
  // lines lost that way are the last ones — the failure you opened the log for.
  const fd = fs.openSync(file, "a");
  let open = true;

  const record = (chunk, passthrough) => {
    const text = chunk.toString();
    if (open) fs.writeSync(fd, text.replace(ANSI, ""));
    if (ON_CI) passthrough.write(text);
  };

  // On CI the child's stdout reaches the job log line by line, without the
  // Playwright web server's request lines: they fill the job log and bury the
  // failure. The log file keeps them, and stderr passes untouched, so a server
  // that fails to start still shows why.
  let pendingStdout = "";
  const recordStdout = (chunk) => {
    const text = chunk.toString();
    if (open) fs.writeSync(fd, text.replace(ANSI, ""));
    if (!ON_CI) return;
    pendingStdout += text;
    const end = pendingStdout.lastIndexOf("\n");
    if (end === -1) return;
    const complete = pendingStdout.slice(0, end + 1);
    pendingStdout = pendingStdout.slice(end + 1);
    const kept = complete
      .split(/(?<=\n)/)
      .filter((line) => !isWebServerLine(line))
      .join("");
    if (kept !== "") process.stdout.write(kept);
  };
  const flushStdout = () => {
    if (pendingStdout !== "" && !isWebServerLine(pendingStdout))
      process.stdout.write(pendingStdout);
    pendingStdout = "";
  };

  return {
    path: file,

    /** Route a child's piped stdout/stderr into the log. */
    capture(child) {
      child.stdout?.on("data", recordStdout);
      child.stdout?.on("end", flushStdout);
      child.stderr?.on("data", (chunk) => record(chunk, process.stderr));
    },

    /** A runner's own progress line: logged, and echoed only on CI. */
    note(text) {
      record(text, process.stdout);
    },

    /**
     * A runner's own failure text. Always reaches the terminal: a lane that
     * cannot start is usually a setup problem, and the fix for it is in this
     * message rather than in the log.
     */
    alert(text) {
      if (open) fs.writeSync(fd, text.replace(ANSI, ""));
      process.stderr.write(text);
    },

    close() {
      if (open) fs.closeSync(fd);
      open = false;
    },
  };
}

/** A line Playwright relays from its `webServer` process. */
export function isWebServerLine(line) {
  return line.replace(ANSI, "").startsWith("[WebServer] ");
}

/** Colour codes are stripped on the way to the log; suppress them at the source. */
export function childEnv(extra) {
  return { ...process.env, NO_COLOR: "1", ...extra };
}
