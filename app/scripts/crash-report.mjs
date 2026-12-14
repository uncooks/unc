/**
 * Native crash reports for the CI vitest lane (`scripts/run-lane.mjs`).
 *
 * A forks-pool worker that dies on a signal (SIGSEGV, SIGBUS, ...) leaves the
 * job log nothing but "Worker exited unexpectedly with signal ...". To find out
 * what crashed, the lane runs its child with the soft core limit raised to the
 * hard one, so the kernel writes a core for a crashing fork. After the run,
 * every new core in the lane's cwd is turned into a gdb text report: native
 * stack, faulting instruction, registers, every thread's stack and the loaded
 * libraries. The report is written to a directory CI archives and echoed into
 * the job log. The core itself is never archived: it holds process memory.
 *
 * Everything here is best-effort. A failure to find, symbolize or write
 * leaves a note in the job log and never changes the lane's exit status.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** `apt-get update && apt-get install gdb` on a CI container that lacks it. */
export const GDB_INSTALL_TIMEOUT_MS = 180_000;
/** One gdb batch run over one core. */
export const GDB_TIMEOUT_MS = 120_000;
const CORE_NAME = /^core(\.\d+)?$/;
const RAISE_CORE_LIMIT = 'ulimit -c "$(ulimit -Hc)" 2>/dev/null';

/**
 * argv that runs `command args...` with the soft core limit raised to the hard
 * limit; children (vitest forks) inherit it.
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {[string, string[]]}
 */
export function coreDumpCommand(command, args) {
  return ["sh", ["-c", `${RAISE_CORE_LIMIT}; exec "$@"`, "sh", command, ...args]];
}

/** The line that tells a reader of the job log what a crash would produce. */
export function crashReportHeader() {
  let pattern = "unknown";
  try {
    pattern = fs.readFileSync("/proc/sys/kernel/core_pattern", "utf8").trim();
  } catch {
    // Not Linux, or /proc is not mounted.
  }
  const limit = spawnSync("sh", ["-c", `${RAISE_CORE_LIMIT}; ulimit -c`], { encoding: "utf8" });
  return (
    `native crash reports: node ${process.versions.node}, v8 ${process.versions.v8}, ` +
    `core limit ${limit.stdout?.trim() || "unknown"}, pattern ${pattern}`
  );
}

/**
 * Core files in `dir`, with their modification times.
 *
 * @param {string} dir
 * @returns {Map<string, number>}
 */
export function listCores(dir) {
  return new Map(
    fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && CORE_NAME.test(entry.name))
      .map((entry) => path.join(dir, entry.name))
      .map((file) => [file, fs.statSync(file).mtimeMs]),
  );
}

/**
 * Cores the kernel wrote into `dir` since `before` was listed: new files, and
 * files it overwrote. Compared by mtime, not against a start time, so a core
 * left by an earlier run is never reported again however soon this one began.
 *
 * @param {string} dir
 * @param {Map<string, number>} before
 * @returns {string[]}
 */
export function newCores(dir, before) {
  return [...listCores(dir)]
    .filter(([file, mtimeMs]) => before.get(file) !== mtimeMs)
    .map(([file]) => file);
}

/** gdb on PATH, installing it when this is a root container with apt-get. */
function ensureGdb() {
  if (!spawnSync("gdb", ["--version"]).error) return "";
  if (process.getuid?.() !== 0) return "gdb is not installed and this is not root";
  const install = spawnSync(
    "sh",
    ["-c", "apt-get update && apt-get install -y --no-install-recommends gdb"],
    { encoding: "utf8", timeout: GDB_INSTALL_TIMEOUT_MS },
  );
  if (install.error || install.status !== 0) {
    const reason = install.error?.message ?? `exit ${String(install.status)}`;
    return `gdb install failed (${reason}): ${(install.stderr ?? "").slice(-2000)}`;
  }
  return spawnSync("gdb", ["--version"]).error ? "gdb install left no gdb on PATH" : "";
}

function symbolize(core) {
  const commands = [
    "bt 64",
    "info symbol $pc",
    "x/8i $pc",
    "info registers",
    "thread apply all bt 32",
    "info sharedlibrary",
  ];
  const run = spawnSync(
    "gdb",
    ["-batch", "-nx", ...commands.flatMap((c) => ["-ex", c]), process.execPath, core],
    { encoding: "utf8", timeout: GDB_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
  );
  const failure = run.error ? `gdb failed: ${run.error.message}\n` : "";
  return `${failure}${run.stdout ?? ""}${run.stderr ?? ""}`;
}

/**
 * Write one report per core into `dir` and pass each report to `write`.
 * Never throws.
 *
 * @param {{ cores: string[], dir: string, header: string, write: (text: string) => void }} options
 */
export function reportCores({ cores, dir, header, write }) {
  if (cores.length === 0) return;
  let gdbMissing;
  try {
    gdbMissing = ensureGdb();
  } catch (err) {
    gdbMissing = `gdb setup failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  for (const core of cores) {
    let text = `${header}\ncore ${core}`;
    try {
      text += ` (${String(fs.statSync(core).size)} bytes)\n`;
      text += gdbMissing ? `${gdbMissing}\n` : symbolize(core);
    } catch (err) {
      text += `\nreport failed: ${err instanceof Error ? err.message : String(err)}\n`;
    }
    const file = path.join(dir, `crash-${path.basename(core)}.txt`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, text);
      text += `\nreport written to ${file}\n`;
    } catch (err) {
      text += `\nreport not written to ${file}: ${err instanceof Error ? err.message : String(err)}\n`;
    }
    try {
      write(text);
    } catch {
      // The job log is gone; the report file is all there is.
    }
  }
}
