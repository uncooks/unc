import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  createExclusive,
  lockOwnerToken,
  ownerToken,
  processStat,
  processStateIsExited,
  registryDir,
  serverKey,
  tokenIsAlive,
} from "./server-identity";

const runtimeProcessRecordSchema = z.object({
  version: z.literal(1),
  owner: z.string().min(1),
  child: z.string().min(1),
  pid: z.number().int().positive(),
  pgid: z.number().int().positive(),
  runtimeId: z.string().min(1),
  baseURL: z.url(),
  workdir: z.string().min(1),
  createdAt: z.iso.datetime(),
});

export type RuntimeProcessRecord = z.infer<typeof runtimeProcessRecordSchema>;

export interface StartRuntimeProcessOptions {
  baseURL: string;
  /** Explicitly enabled fake adapters; defaults to opencode. */
  adapters?: readonly ("opencode" | "claude")[];
  /** Override only the runtime websocket; MCP stays on baseURL. */
  runtimeWsURL?: string;
  /** Explicit loopback upstream admission for secret-operation specs. */
  allowPrivateUpstreams?: boolean;
  /** Additional upstream trust roots supplied by the spec. */
  upstreamCaBundle?: string;
  /** Run-owned loopback CONNECT proxy for the canonical GitHub smart-Git fixture. */
  githubGitProxy?: string;
  runtimeId: string;
  apiKey: string;
  workdir: string;
  reposDir: string;
  pathPrefix: string;
  fakeAgentDir: string;
  /** User handle used by scripted coordination steps such as ask_user. */
  scenarioUser?: string;
  /** The spec start time used by the shared lane-log prefix. */
  startedAt?: number;
  /** Test seam. Production e2e specs use ../target/debug/runtime. */
  runtimeBinary?: string;
  /** Test seam. Normal callers use registryDir(). */
  registryDirectory?: string | null;
}

export interface RuntimeProcessHandle {
  runtimeId: string;
  crash: () => Promise<void>;
  shutdown: () => Promise<void>;
  restart: () => Promise<void>;
  dispose: () => Promise<void>;
  stop: () => Promise<void>;
}

const ISOLATED_ENVIRONMENT_DIRECTORIES = {
  HOME: "home",
  XDG_DATA_HOME: "xdg-data",
  XDG_CONFIG_HOME: "xdg-config",
  XDG_CACHE_HOME: "xdg-cache",
  TMPDIR: "tmp",
  CODEX_HOME: "codex-home",
  CLAUDE_CONFIG_DIR: "claude-config",
} as const;

export interface SweepRuntimeProcessOptions {
  /** Limit recovery to the server used by this Playwright run. Omit to sweep every server. */
  baseURL?: string;
  registryDirectory?: string | null;
  termTimeoutMs?: number;
  killTimeoutMs?: number;
}

const DEFAULT_TERM_TIMEOUT_MS = 10_000;
const DEFAULT_KILL_TIMEOUT_MS = 2_000;

function serverDirectoryName(key: string = serverKey()): string {
  return createHash("sha256").update(key).digest("hex");
}

export function runtimeProcessRoot(directory: string | null = registryDir()): string | null {
  return directory === null ? null : path.join(directory, "runtime-processes");
}

export function runtimeProcessDirectory(
  directory: string | null = registryDir(),
  key: string = serverKey(),
): string | null {
  const root = runtimeProcessRoot(directory);
  return root === null ? null : path.join(root, serverDirectoryName(key));
}

export function readRuntimeProcessRecord(recordPath: string): RuntimeProcessRecord {
  const parsed: object = JSON.parse(fs.readFileSync(recordPath, "utf8")) as object;
  const result = runtimeProcessRecordSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Invalid runtime process record ${recordPath}: ${result.error.message}`);
  }
  return result.data;
}

export function writeRuntimeProcessRecord(
  record: RuntimeProcessRecord,
  directory: string | null = registryDir(),
  recordId: string = randomUUID(),
): string {
  const checked = runtimeProcessRecordSchema.parse(record);
  const records = runtimeProcessDirectory(directory);
  if (records === null) {
    throw new Error("Cannot supervise an e2e runtime without a writable process registry");
  }
  fs.mkdirSync(records, { recursive: true });
  const recordPath = path.join(records, `${recordId}.json`);
  if (!createExclusive(recordPath, JSON.stringify(checked))) {
    throw new Error(`Runtime process record already exists: ${recordPath}`);
  }
  return recordPath;
}

function removeAfterExit(recordPath: string, workdir: string): void {
  fs.rmSync(workdir, { recursive: true, force: true });
  fs.rmSync(recordPath, { force: true });
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") throw error;
  }
}

async function waitUntilGone(childToken: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (tokenIsAlive(childToken)) {
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
  return true;
}

/**
 * Whether any process in group `pgid` is still running. A SIGKILL to the group
 * reaches every member at once, but each exits on its own schedule: the leader
 * going first says nothing about a descendant that ignored SIGTERM. Without
 * `/proc`, signal 0 to the group stands in.
 */
function processGroupAlive(pgid: number): boolean {
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = processStat(Number(entry));
    if (stat?.pgrp === pgid && !processStateIsExited(stat.state)) return true;
  }
  return false;
}

/** The leader and every other member of its group have exited. */
async function waitUntilGroupGone(
  record: RuntimeProcessRecord,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (tokenIsAlive(record.child) || processGroupAlive(record.pgid)) {
    if (Date.now() >= deadline) return false;
    await delay(25);
  }
  return true;
}

async function terminateProcessGroup(
  record: RuntimeProcessRecord,
  opts: Pick<SweepRuntimeProcessOptions, "termTimeoutMs" | "killTimeoutMs">,
): Promise<void> {
  signalGroup(record.pgid, "SIGTERM");
  if (await waitUntilGroupGone(record, opts.termTimeoutMs ?? DEFAULT_TERM_TIMEOUT_MS)) return;

  signalGroup(record.pgid, "SIGKILL");
  if (await waitUntilGroupGone(record, opts.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS)) return;
  throw new Error(
    `Runtime ${record.runtimeId} pid ${String(record.pid)} survived SIGKILL; its record and workdir were retained`,
  );
}

async function recoverRecord(
  recordPath: string,
  opts: Pick<SweepRuntimeProcessOptions, "termTimeoutMs" | "killTimeoutMs">,
): Promise<void> {
  const record = readRuntimeProcessRecord(recordPath);
  if (tokenIsAlive(record.owner)) {
    throw new Error(
      `Refusing to reclaim runtime ${record.runtimeId}: owner ${record.owner} is still alive`,
    );
  }

  const currentChild = ownerToken(record.pid);
  if (currentChild !== record.child) {
    removeAfterExit(recordPath, record.workdir);
    return;
  }
  if (record.pid === process.pid || record.pgid === process.pid) {
    throw new Error(`Refusing to signal the current process from runtime record ${recordPath}`);
  }

  await terminateProcessGroup(record, opts);
  removeAfterExit(recordPath, record.workdir);
}

function recordPaths(root: string): string[] {
  let serverDirectories: fs.Dirent[];
  try {
    serverDirectories = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  const records: string[] = [];
  for (const serverDirectory of serverDirectories) {
    if (!serverDirectory.isDirectory()) continue;
    const directory = path.join(root, serverDirectory.name);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".json")) {
        records.push(path.join(directory, entry.name));
      }
    }
  }
  return records.sort();
}

/** Recover runtimes whose Playwright worker died without running teardown. */
export async function sweepRuntimeProcesses(opts: SweepRuntimeProcessOptions = {}): Promise<void> {
  const directory = opts.registryDirectory === undefined ? registryDir() : opts.registryDirectory;
  if (directory === null) return;
  const root = runtimeProcessRoot(directory);
  if (root === null) return;
  const paths =
    opts.baseURL === undefined ? recordPaths(root) : recordPathsForServer(opts.baseURL, directory);
  for (const recordPath of paths) await recoverRecord(recordPath, opts);
}

function recordPathsForServer(baseURL: string, directory: string): string[] {
  const serverDirectory = runtimeProcessDirectory(directory);
  if (serverDirectory === null) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(serverDirectory, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => path.join(serverDirectory, entry.name))
    .filter(
      (recordPath) => readRuntimeProcessRecord(recordPath).baseURL === new URL(baseURL).origin,
    )
    .sort();
}

function lineLogger(stream: NodeJS.ReadableStream, startedAt: number): void {
  let pending = "";
  const writeLines = (flush: boolean): void => {
    const lines = pending.split(/\r?\n/);
    const remainder = lines.pop() ?? "";
    pending = flush ? "" : remainder;
    for (const line of lines) {
      if (line.length === 0) continue;
      const offset = String(Date.now() - startedAt).padStart(5, "0");
      console.log(`[+${offset}ms][runtime] ${line}`);
    }
    if (flush && remainder.length > 0) {
      const offset = String(Date.now() - startedAt).padStart(5, "0");
      console.log(`[+${offset}ms][runtime] ${remainder}`);
    }
  };
  stream.on("data", (chunk: Buffer | string) => {
    pending += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
    writeLines(false);
  });
  stream.on("end", () => {
    writeLines(true);
  });
}

function waitForSpawn(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
}

async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Start one real runtime for a spec and register crash recovery before returning. */
export async function startRuntimeProcess(
  opts: StartRuntimeProcessOptions,
): Promise<RuntimeProcessHandle> {
  let current = await startRuntimeIncarnation(opts);
  let disposed = false;
  let disposePromise: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    disposed = true;
    disposePromise ??= current.dispose();
    return disposePromise;
  };
  return {
    runtimeId: opts.runtimeId,
    crash: () => current.crash(),
    shutdown: () => current.shutdown(),
    restart: async () => {
      if (disposed) throw new Error("Cannot restart a disposed runtime");
      await current.shutdown();
      current = await startRuntimeIncarnation(opts);
    },
    dispose,
    stop: dispose,
  };
}

function fakeProviderTokens(root: string): string[] {
  const directory = path.join(root, "agents");
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    if (!entry.isFile() || !entry.name.endsWith(".json")) return [];
    const row = z
      .object({ pid: z.number().int().positive() })
      .parse(JSON.parse(fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8")));
    const token = ownerToken(row.pid);
    return token === null ? [] : [token];
  });
}

async function startRuntimeIncarnation(
  opts: StartRuntimeProcessOptions,
): Promise<Omit<RuntimeProcessHandle, "restart">> {
  const startedAt = opts.startedAt ?? Date.now();
  const base = new URL(opts.baseURL);
  const runtimeBinary =
    opts.runtimeBinary ?? path.resolve(process.cwd(), "..", "target", "debug", "runtime");
  const wsProtocol = base.protocol === "https:" ? "wss:" : "ws:";
  const wsURL = opts.runtimeWsURL ?? `${wsProtocol}//${base.host}/ws/runtime`;
  const mcpURL = `${base.protocol}//${base.host}/mcp`;
  const disabledDockerSocket = path.join(opts.workdir, ".docker-unavailable.sock");
  const isolatedEnvironment = Object.fromEntries(
    Object.entries(ISOLATED_ENVIRONMENT_DIRECTORIES).map(([name, directory]) => [
      name,
      path.join(opts.workdir, directory),
    ]),
  );
  for (const directory of Object.values(isolatedEnvironment)) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(disabledDockerSocket, "");
  const inheritedEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("OTEL_") && !name.startsWith("HYPERDX_"),
    ),
  ) as NodeJS.ProcessEnv;
  const childEnvironment: NodeJS.ProcessEnv = {
    ...inheritedEnvironment,
    ...isolatedEnvironment,
    PATH: `${opts.pathPrefix}${path.delimiter}${process.env.PATH ?? ""}`,
    // The fixture chooses its adapters independently of host configuration.
    UNC_RUNTIME_ADAPTERS: (opts.adapters ?? ["opencode"]).join(","),
    ...(process.env.NODE_EXTRA_CA_CERTS ? { GIT_SSL_CAINFO: process.env.NODE_EXTRA_CA_CERTS } : {}),
    UNC_E2E_FAKE_AGENT_DIR: opts.fakeAgentDir,
    UNC_DOCKER_SOCKET: disabledDockerSocket,
    UNC_RUNTIME_API_KEY: opts.apiKey,
    ...(opts.scenarioUser ? { UNC_E2E_SCENARIO_USER: opts.scenarioUser } : {}),
  };
  if (opts.githubGitProxy) {
    const proxy = new URL(opts.githubGitProxy);
    if (
      proxy.protocol !== "http:" ||
      proxy.hostname !== "127.0.0.1" ||
      proxy.username ||
      proxy.password
    )
      throw new Error("Runtime Git fixture proxy must be credential-free loopback HTTP");
    for (const key of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"])
      childEnvironment[key] = proxy.origin;
    childEnvironment.NO_PROXY = childEnvironment.no_proxy = "127.0.0.1,localhost";
  }
  if (opts.adapters?.includes("claude")) delete childEnvironment.ANTHROPIC_API_KEY;
  delete childEnvironment.UNC_DOCKER_OWNED;
  delete childEnvironment.DOCKER_HOST;
  delete childEnvironment.UNC_UPSTREAM_CA_BUNDLE;
  // The runtime image names a toolchain hook that seeds and prunes the shared caches of a hosted
  // store. This runtime's caches are the empty isolated directories above, so the hook has nothing
  // to do.
  delete childEnvironment.UNC_TOOLCHAIN_HOOK;
  if (!opts.scenarioUser) delete childEnvironment.UNC_E2E_SCENARIO_USER;
  const child = spawn(
    "setpriv",
    [
      "--pdeathsig",
      "TERM",
      "--",
      runtimeBinary,
      "connect",
      "--url",
      wsURL,
      "--runtime-id",
      opts.runtimeId,
      "--mcp-url",
      mcpURL,
      "--workdir",
      opts.workdir,
      "--repos-dir",
      opts.reposDir,
      ...(opts.allowPrivateUpstreams ? ["--allow-private-upstreams"] : []),
      ...(opts.upstreamCaBundle ? ["--upstream-ca-bundle", opts.upstreamCaBundle] : []),
      "--agent-env-passthrough",
      "UNC_E2E_FAKE_AGENT_DIR",
      "--agent-env-passthrough",
      "UNC_E2E_SCENARIO_USER",
      "--agent-env-passthrough",
      "GIT_SSL_CAINFO",
    ],
    {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnvironment,
    },
  );
  lineLogger(child.stdout, startedAt);
  lineLogger(child.stderr, startedAt);

  try {
    await waitForSpawn(child);
  } catch (error) {
    fs.rmSync(opts.workdir, { recursive: true, force: true });
    throw error;
  }
  const pid = child.pid;
  if (pid === undefined) {
    fs.rmSync(opts.workdir, { recursive: true, force: true });
    throw new Error("setpriv started without a process id");
  }
  const childToken = ownerToken(pid);
  if (childToken === null) {
    signalGroup(pid, "SIGKILL");
    if (await waitForChildExit(child, DEFAULT_KILL_TIMEOUT_MS)) {
      fs.rmSync(opts.workdir, { recursive: true, force: true });
    }
    throw new Error(`Cannot record runtime pid ${String(pid)} without a process identity token`);
  }

  const record: RuntimeProcessRecord = {
    version: 1,
    owner: lockOwnerToken(),
    child: childToken,
    pid,
    pgid: pid,
    runtimeId: opts.runtimeId,
    baseURL: base.origin,
    workdir: opts.workdir,
    createdAt: new Date().toISOString(),
  };
  let recordPath: string;
  try {
    recordPath = writeRuntimeProcessRecord(record, opts.registryDirectory);
  } catch (error) {
    signalGroup(pid, "SIGKILL");
    if (await waitUntilGone(childToken, DEFAULT_KILL_TIMEOUT_MS)) {
      fs.rmSync(opts.workdir, { recursive: true, force: true });
    }
    throw error;
  }

  let ended = false;
  const end = async (mode: "crash" | "shutdown" | "dispose"): Promise<void> => {
    if (ended) return;
    const providers = fakeProviderTokens(opts.fakeAgentDir);
    if (ownerToken(pid) === childToken) {
      if (mode === "crash") {
        signalGroup(pid, "SIGKILL");
      } else if (mode === "shutdown") {
        process.kill(pid, "SIGTERM");
      } else {
        await terminateProcessGroup(record, {});
      }
      if (!(await waitUntilGone(childToken, DEFAULT_TERM_TIMEOUT_MS))) {
        signalGroup(pid, "SIGKILL");
        await waitUntilGone(childToken, DEFAULT_KILL_TIMEOUT_MS);
        throw new Error(`Runtime ${opts.runtimeId} required SIGKILL during ${mode}`);
      }
    }
    for (const token of providers) {
      if (!(await waitUntilGone(token, DEFAULT_TERM_TIMEOUT_MS)))
        throw new Error(`Fake provider ${token} survived runtime ${mode}`);
    }
    ended = true;
    fs.rmSync(recordPath, { force: true });
  };
  const dispose = async (): Promise<void> => {
    await end("dispose");
    fs.rmSync(opts.workdir, { recursive: true, force: true });
  };
  return {
    runtimeId: opts.runtimeId,
    crash: () => end("crash"),
    shutdown: () => end("shutdown"),
    dispose,
    stop: dispose,
  };
}
