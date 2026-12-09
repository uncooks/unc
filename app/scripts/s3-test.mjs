#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { externalS3Environment, startS3Fixture } from "./s3-test-fixture.mjs";
import { childEnv, openTestLog } from "./test-log.mjs";

const log = openTestLog("s3");
function collect(root) {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(root, entry.name);
    return entry.isDirectory() ? collect(full) : entry.name.endsWith(".s3.test.ts") ? [full] : [];
  });
}
let fixture;
let child;
const cancellation = new AbortController();
const abort = () => {
  cancellation.abort();
  if (!child?.pid) return;
  try {
    if (process.platform === "win32") child.kill("SIGTERM");
    else process.kill(-child.pid, "SIGTERM");
  } catch {
    /* The child may have exited before signal delivery. */
  }
};
process.once("SIGINT", abort);
process.once("SIGTERM", abort);
let exit = 1;
try {
  const all = collect("tests").sort();
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const selected = new Set();
  for (const arg of args) {
    if (arg.startsWith("-")) throw new Error("S3 lane accepts only spec file or directory paths");
    const target = path.resolve(arg);
    const matching = all.filter(
      (spec) => path.resolve(spec) === target || path.resolve(spec).startsWith(target + path.sep),
    );
    if (!matching.length) throw new Error("S3 lane path matches no .s3.test.ts spec");
    for (const spec of matching) selected.add(spec);
  }
  const specs = args.length ? [...selected] : all;
  if (!specs.length) throw new Error("S3 lane selected zero specs");
  let env = externalS3Environment(process.env);
  if (!env) {
    fixture = await startS3Fixture();
    env = fixture.env;
  }
  const preflight = await fetch(env.UNC_TEST_S3_ENDPOINT, {
    signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(5000)]),
  });
  if (preflight.status !== 403) throw new Error("S3 fixture must deny unsigned requests");
  cancellation.signal.throwIfAborted();
  child = spawn("pnpm", ["exec", "vitest", "run", ...specs, "--maxWorkers=1"], {
    detached: process.platform !== "win32",
    stdio: ["inherit", "pipe", "pipe"],
    env: { ...childEnv(), ...env, UNC_REQUIRE_S3: "1" },
  });
  log.capture(child);
  exit = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
} catch (error) {
  if (cancellation.signal.aborted) exit = 130;
  // Fixture/config errors contain field names or operation names, never values or SDK messages.
  log.alert(`[s3] ${error instanceof Error ? error.message : "S3 lane failed"}\n`);
} finally {
  await fixture?.close();
  process.removeListener("SIGINT", abort);
  process.removeListener("SIGTERM", abort);
  log.close();
}
process.stdout.write(`[s3] exit ${exit} — full output: ${log.path}\n`);
process.exit(exit);
