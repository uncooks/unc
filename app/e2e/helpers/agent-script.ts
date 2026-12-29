export const AGENT_ERROR_KINDS = [
  "overloaded",
  "rate_limited",
  "quota_exceeded",
  "auth_failure",
  "network",
  "context_exhausted",
  "insufficient_credits",
  "policy_refusal",
  "unknown",
] as const;

type AgentErrorKind = (typeof AGENT_ERROR_KINDS)[number];

export const AGENT_ERROR_DETAILS: Record<
  AgentErrorKind,
  { name: string; statusCode: number; message: string }
> = {
  overloaded: { name: "APIError", statusCode: 529, message: "scripted overload" },
  rate_limited: { name: "APIError", statusCode: 429, message: "scripted rate limit" },
  quota_exceeded: { name: "APIError", statusCode: 429, message: "Usage limit exceeded" },
  auth_failure: { name: "ProviderAuthError", statusCode: 401, message: "bad key" },
  network: { name: "APIError", statusCode: 500, message: "scripted transport failure" },
  context_exhausted: {
    name: "ContextOverflowError",
    statusCode: 413,
    message: "request_too_large",
  },
  insufficient_credits: {
    name: "APIError",
    statusCode: 402,
    message: "scripted credit exhaustion",
  },
  // 418 classifies to no kind and `APIError` declines, so the message decides:
  // "biological risk" is the policy-refusal phrase in `error_classify.rs`.
  policy_refusal: {
    name: "APIError",
    statusCode: 418,
    message: "scripted biological risk",
  },
  unknown: { name: "UnknownError", statusCode: 418, message: "something weird" },
};

type JsonPrimitive = string | number | boolean | null;
export type ScriptValue =
  | JsonPrimitive
  | readonly ScriptValue[]
  | { readonly [key: string]: ScriptValue };

export interface ScriptStep {
  readonly type: string;
  readonly [key: string]: ScriptValue;
}

export interface SerializedMatcher {
  readonly source: string;
  readonly flags: string;
}

export interface ScriptTurn {
  readonly matcher?: SerializedMatcher;
  readonly repeat?: true;
  readonly steps: readonly ScriptStep[];
}

export interface AgentProgram {
  readonly version: 1;
  readonly turns: readonly ScriptTurn[];
}

export type InputMatcher = string | RegExp;

function step(type: string, value: Record<string, ScriptValue> = {}): ScriptStep {
  return { type, ...value };
}

/** Capture the first matched group from this provider turn input. */
export const capturesInputText = (pattern: string, saveAs: string): ScriptStep =>
  step("capturesInputText", { pattern, saveAs });

/** Capture a group from the JSONL history loaded by the Claude resume path. */
export const capturesInheritedText = (pattern: string, saveAs: string): ScriptStep =>
  step("capturesInheritedText", { pattern, saveAs });
export const responds = (text: string, tokens = 100): ScriptStep =>
  step("responds", { text, tokens });
export const runsCommands = (...commands: string[]): ScriptStep =>
  step("runsCommands", { commands });
export const readsMemories = (input: { queries: string[]; ids: number[] }): ScriptStep =>
  step("readsMemories", input);
export const updatesMemories = (
  ...updates: {
    ref: string;
    rationale: string;
    content?: string;
    description?: string;
  }[]
): ScriptStep => step("updatesMemories", { updates });
/** Resolve the runtime-materialized memory file using its exact sidecar token. */
export const resolvesMemoryConflict = (input: {
  seq: number;
  project: string;
  content: string;
  description?: string;
  rationale?: string;
  expectMarkerRefusal?: boolean;
}): ScriptStep => step("resolvesMemoryConflict", input);
export const submitsPlan = (
  markdown: string,
  text?: string,
  options: { currentPlan?: string | null } = {},
): ScriptStep =>
  step("submitsPlan", { markdown, ...(text === undefined ? {} : { text }), ...options });

/** Capture the real provider process worktree for runtime-tool calls. */
export const capturesWorkingDirectory = (saveAs = "cwd"): ScriptStep =>
  step("capturesWorkingDirectory", { saveAs });

/** Resolve a stored tool response field at execution time. */
export const bagRef = (path: string): ScriptValue => ({ $bag: path });
/** Write an MCP file input and retain its absolute path for callsTool. */
export const writesScratchFile = (
  name: string,
  content: string,
  saveAs = "scratchPath",
): ScriptStep => step("writesScratchFile", { name, content, saveAs });
export const callsTool = (
  name: string,
  args: ScriptValue,
  options: { expectError?: string; saveAs?: string; alias?: string } = {},
): ScriptStep => step("callsTool", { name, args, ...options });
export const readsDocument = (ref: ScriptValue, saveAs = "document"): ScriptStep =>
  callsTool("read", { ref }, { saveAs });
export const readsTodoFromNotice = (saveAs: string): ScriptStep =>
  step("readsTodoFromNotice", { saveAs });
export const proposesDocument = (input: {
  ref: ScriptValue;
  body: string;
  rationale: string;
  title?: string;
  saveAs?: string;
}): ScriptStep => {
  const { saveAs = "proposal", ...args } = input;
  return callsTool("update_document", args, { saveAs });
};
export const crashes = (
  options: { gate?: string } & (
    | { exitCode: number; signal?: never }
    | { signal: "SIGKILL"; exitCode?: never }
  ),
): ScriptStep => {
  if (
    options.signal === undefined &&
    (!Number.isInteger(options.exitCode) || options.exitCode < 1 || options.exitCode > 255)
  )
    throw new Error("crash exitCode must be an integer between 1 and 255");
  return step("crashes", {
    ...(options.gate === undefined ? {} : { gate: options.gate }),
    ...(options.signal === undefined ? { exitCode: options.exitCode } : { signal: options.signal }),
  });
};
export const submitsResult = (result: ScriptValue, text?: string): ScriptStep =>
  step("submitsResult", { result, ...(text === undefined ? {} : { text }) });
export const editsFiles = (files: Readonly<Record<string, string>>): ScriptStep =>
  step("editsFiles", { files });
export const holdsDirty = (ms: number): ScriptStep => step("holdsDirty", { ms });
export const commits = (
  message: string,
  paths: string[] = [],
  options: { saveHeadAs?: string } = {},
): ScriptStep => step("commits", { message, paths, ...options });
export const listsTodos = (): ScriptStep => step("listsTodos");
export const listsTools = (
  options: { saveAs?: string; alias?: string; client?: "workers" | "todos" } = {},
): ScriptStep => step("listsTools", options);
export const reportsFindings = (findings: ScriptValue): ScriptStep =>
  step("reportsFindings", { findings });
export const finishesValidation = (summary?: string): ScriptStep =>
  step("finishesValidation", summary === undefined ? {} : { summary });
export const resolvesFindings = (
  source: "assigned" | readonly string[],
  resolution: string,
): ScriptStep => updatesFindings(source, "resolved", resolution);
export const updatesFindings = (
  source: "assigned" | readonly string[],
  outcome: "resolved" | "still_present",
  detail: string,
  options: { saveAs?: string } = {},
): ScriptStep => step("updatesFindings", { source, outcome, detail, ...options });
export const decidesFindings = (
  source: "all" | readonly string[],
  decision: "fixed" | "wont_fix" | "needs_decision",
  comment?: string,
): ScriptStep =>
  step("decidesFindings", { source, decision, ...(comment === undefined ? {} : { comment }) });
/** Goalie owner decision on an exact finding or the finding named by the incoming notice. */
export const decidesFindingAsGoalie = (
  input: { ref?: ScriptValue } & (
    | { decision: "answer"; option: number; answer?: never }
    | { decision: "answer"; answer: string; option?: never }
    | { decision: "reject"; comment: string }
  ),
): ScriptStep =>
  step("decidesFindingAsGoalie", {
    decision: input.decision,
    ...(input.ref === undefined ? {} : { ref: input.ref }),
    ...(input.decision === "reject"
      ? { comment: input.comment }
      : input.option === undefined
        ? { answer: input.answer }
        : { option: input.option }),
  });
export const asksUser = (input: { content: string; choices?: string[] }): ScriptStep =>
  step("asksUser", input);
export const asksAgent = (input: { worker: string; content: string }): ScriptStep =>
  step("asksAgent", input);
export const addsWorker = (input: { agentId: string; assignments: string[] }): ScriptStep =>
  step("addsWorker", input);
export const assigns = (input: { worker: string; content: string }): ScriptStep =>
  step("assigns", input);
export const stopsAgent = (input: { worker: string }): ScriptStep => step("stopsAgent", input);
export const fillsTaskDetails = (input: { title: string; content: string }): ScriptStep =>
  step("fillsTaskDetails", input);

export const createsChild = (input: {
  title: string;
  assignment: string;
  workflow: string;
  requirePlanApproval: boolean;
}): ScriptStep => step("createsChild", input);
/** Goalie `request_validation` on the first ref in the turn input that matches `refPattern`. */
export const requestsValidation = (input: { refPattern: string; assignment: string }): ScriptStep =>
  step("requestsValidation", input);
/** Goalie `accept` on the first ref in the turn input that matches `refPattern`. */
export const accepts = (input: {
  refPattern: string;
  expectError?: string;
  saveAs?: string;
}): ScriptStep => step("accepts", input);
export const finishesAssignment = (input: {
  outcome: string;
  commitSha?: ScriptValue;
}): ScriptStep => step("finishesAssignment", input);
export const answersQuestion = (input: { answer: string }): ScriptStep =>
  step("answersQuestion", input);
export const errors = (
  kind: AgentErrorKind,
  options: { thenIdle?: boolean; resetAt?: string; retryAfterSeconds?: number } = {},
): ScriptStep => {
  if (options.resetAt !== undefined && options.retryAfterSeconds !== undefined)
    throw new Error("Choose one quota reset source per error");
  if (options.resetAt !== undefined && !Number.isFinite(Date.parse(options.resetAt)))
    throw new Error("resetAt must be an RFC3339 timestamp");
  if (
    options.retryAfterSeconds !== undefined &&
    (!Number.isInteger(options.retryAfterSeconds) || options.retryAfterSeconds <= 0)
  )
    throw new Error("retryAfterSeconds must be a positive integer");
  return step("errors", { kind, thenIdle: options.thenIdle ?? true, ...options });
};
export const recovers = (options: { thenIdle?: boolean } = {}): ScriptStep =>
  step("recovers", { thenIdle: options.thenIdle ?? false });
export const awaitsRelease = (
  name: string,
  options: { busy?: boolean; timeoutMs?: number } = {},
): ScriptStep => {
  if (
    options.timeoutMs !== undefined &&
    (!Number.isInteger(options.timeoutMs) ||
      options.timeoutMs < 90_000 ||
      options.timeoutMs > 120_000)
  )
    throw new Error("release gate timeoutMs must be an integer between 90000 and 120000");
  return step("awaitsRelease", {
    name,
    busy: options.busy ?? false,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
};
export const compacts = (
  options: { tokensAfter: number; duplicateCompleted?: boolean; gate?: string } = {
    tokensAfter: 2_000,
  },
): ScriptStep =>
  step("compacts", { ...options, duplicateCompleted: options.duplicateCompleted ?? false });

function serializeMatcher(matcher: InputMatcher): SerializedMatcher {
  return typeof matcher === "string"
    ? { source: matcher.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags: "" }
    : { source: matcher.source, flags: matcher.flags };
}

export class ScriptComposer {
  readonly #turns: ScriptTurn[] = [];

  turn(...steps: ScriptStep[]): this {
    this.#turns.push({ steps });
    return this;
  }

  on(matcher: InputMatcher, ...steps: ScriptStep[]): this {
    this.#turns.push({ matcher: serializeMatcher(matcher), steps });
    return this;
  }

  onEach(matcher: InputMatcher, ...steps: ScriptStep[]): this {
    this.#turns.push({ matcher: serializeMatcher(matcher), repeat: true, steps });
    return this;
  }

  build(): AgentProgram {
    return { version: 1, turns: structuredClone(this.#turns) };
  }
}

export function script(): ScriptComposer {
  return new ScriptComposer();
}

export async function writeAgentProgram(
  fakeAgentDir: string,
  branch: string,
  program: AgentProgram,
): Promise<string> {
  const path = join(fakeAgentDir, "programs", `${branch}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(program, null, 2)}\n`);
  return path;
}

export async function release(fakeAgentDir: string, name: string): Promise<void> {
  const path = join(fakeAgentDir, "control", name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "released\n");
}

export async function releaseAll(fakeAgentDir: string, names: Iterable<string>): Promise<void> {
  await Promise.all([...names].map((name) => release(fakeAgentDir, name)));
}

export interface AgentToolCall {
  readonly alias?: string;
  readonly name: string;
  readonly arguments: ScriptValue;
  readonly result?: ScriptValue;
  readonly error?: string;
  readonly expectedError?: string;
}
export interface AgentTurnRecord {
  readonly index: number;
  readonly matcher: string;
  readonly input: string;
  readonly steps: string[];
  readonly toolCalls: AgentToolCall[];
  readonly error: string | null;
}
export async function readAgentTurns(
  fakeAgentDir: string,
  branch: string,
): Promise<AgentTurnRecord[]> {
  return readJsonLines<AgentTurnRecord>(
    join(fakeAgentDir, "turns", `${agentIdentity(fakeAgentDir, branch)}.jsonl`),
  );
}
async function readJsonLines<T>(path: string): Promise<T[]> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const lines = contents.split("\n");
  if (!contents.endsWith("\n")) lines.pop();
  return lines.filter(Boolean).map((line) => JSON.parse(line) as T);
}

export interface AgentAuditRecord {
  readonly branch: string;
  readonly identity: string;
  readonly sessionId?: string;
  readonly statusCode?: number;
  readonly pid: number;
  readonly sequence: number;
  readonly method: string;
  readonly path: string;
  readonly promptText?: string;
  readonly reason?: string;
  readonly toolNames?: string[];
  readonly client?: "workers" | "todos";
  readonly exitCode?: number | null;
  readonly signal?: string | null;
}

export interface AgentAuditMatcher {
  readonly afterSequence?: number;
  readonly pid?: number;
  readonly method?: string;
  readonly path?: string | RegExp;
  readonly promptText?: string | RegExp;
}

export function agentAuditPath(fakeAgentDir: string, branch: string): string {
  return join(fakeAgentDir, "audit", `${agentIdentity(fakeAgentDir, branch)}.jsonl`);
}

export async function readAgentAudit(
  fakeAgentDir: string,
  branch: string,
): Promise<AgentAuditRecord[]> {
  return (await readJsonLines<AgentAuditRecord>(agentAuditPath(fakeAgentDir, branch))).sort(
    (left, right) => left.sequence - right.sequence,
  );
}

function readAgentMetadata(path: string): Record<string, string> | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function agentIdentity(fakeAgentDir: string, branch: string): string {
  return readAgentMetadata(join(fakeAgentDir, "aliases", `${branch}.json`))?.identity ?? branch;
}

/** Current worktree branch, with the programmed branch as the pre-spawn default. */
export function currentAgentBranch(fakeAgentDir: string, branch: string): string {
  const identity = agentIdentity(fakeAgentDir, branch);
  return readAgentMetadata(join(fakeAgentDir, "agents", `${identity}.json`))?.branch ?? branch;
}

export interface AgentSession<Bag = Record<string, ScriptValue>> {
  id: string;
  bag: Bag;
  messages: { info: { id: string; role: string; sessionID: string }; parts: ScriptValue[] }[];
}

export async function readAgentSession<Bag = Record<string, ScriptValue>>(
  fakeAgentDir: string,
  branch: string,
): Promise<AgentSession<Bag>> {
  const identity = agentIdentity(fakeAgentDir, branch);
  const selected = readAgentMetadata(join(fakeAgentDir, "agents", `${identity}.json`));
  if (!selected?.sessionId) throw new Error(`No session selected for ${branch}`);
  const session = JSON.parse(
    await readFile(join(fakeAgentDir, "sessions", `${selected.sessionId}.json`), "utf8"),
  ) as Omit<AgentSession<Bag>, "bag">;
  const program = JSON.parse(
    await readFile(join(fakeAgentDir, "program-state", `${identity}.json`), "utf8"),
  ) as { bag: Bag };
  return { ...session, bag: program.bag };
}

/** Accepted prompts across every process, or across every agent when branch is omitted. */
export async function readAgentPrompts(
  fakeAgentDir: string,
  branch?: string,
): Promise<AgentAuditRecord[]> {
  let rows: AgentAuditRecord[];
  if (branch !== undefined) rows = await readAgentAudit(fakeAgentDir, branch);
  else {
    let files: string[];
    try {
      files = await readdir(join(fakeAgentDir, "audit"), { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    rows = (
      await Promise.all(
        files
          .filter((file) => file.endsWith(".jsonl"))
          .map((file) => readJsonLines<AgentAuditRecord>(join(fakeAgentDir, "audit", file))),
      )
    ).flat();
  }
  return rows.filter(
    (row) =>
      row.method === "POST" &&
      row.statusCode === 204 &&
      /^\/session\/[^/]+\/prompt_async$/.test(row.path),
  );
}

/** Count literal, non-overlapping marker occurrences, including repeated markers in one prompt. */
export function countPromptOccurrences(
  prompts: readonly AgentAuditRecord[],
  marker: string,
): number {
  if (!marker) throw new Error("Prompt marker must not be empty");
  return prompts.reduce((count, row) => count + (row.promptText ?? "").split(marker).length - 1, 0);
}

export interface AgentSessionHistory {
  createdIds: string[];
  resumedIds: string[];
  processes: { pid: number; postCount: number; createdIds: string[]; resumedIds: string[] }[];
}

/** Successful session creates and resume GETs, plus POST /session counts per PID. */
export async function readAgentSessionHistory(
  fakeAgentDir: string,
  branch: string,
): Promise<AgentSessionHistory> {
  const history: AgentSessionHistory = { createdIds: [], resumedIds: [], processes: [] };
  for (const row of await readAgentAudit(fakeAgentDir, branch)) {
    let process = history.processes.find((candidate) => candidate.pid === row.pid);
    if (!process) {
      process = { pid: row.pid, postCount: 0, createdIds: [], resumedIds: [] };
      history.processes.push(process);
    }
    if (row.method === "POST" && row.path === "/session") process.postCount++;
    if (row.statusCode !== 200 || row.sessionId === undefined) continue;
    if (row.method === "POST" && row.path === "/session") {
      history.createdIds.push(row.sessionId);
      process.createdIds.push(row.sessionId);
    } else if (row.method === "GET" && /^\/session\/[^/]+$/.test(row.path)) {
      history.resumedIds.push(row.sessionId);
      process.resumedIds.push(row.sessionId);
    }
  }
  return history;
}

function matchesAudit(record: AgentAuditRecord, matcher: AgentAuditMatcher): boolean {
  if (matcher.afterSequence !== undefined && record.sequence <= matcher.afterSequence) return false;
  if (matcher.pid !== undefined && record.pid !== matcher.pid) return false;
  if (matcher.method !== undefined && record.method !== matcher.method) return false;
  if (matcher.path instanceof RegExp) {
    matcher.path.lastIndex = 0;
    if (!matcher.path.test(record.path)) return false;
  } else if (matcher.path !== undefined && record.path !== matcher.path) return false;
  if (matcher.promptText instanceof RegExp) {
    matcher.promptText.lastIndex = 0;
    return matcher.promptText.test(record.promptText ?? "");
  }
  return matcher.promptText === undefined || record.promptText === matcher.promptText;
}

export async function waitForAgentAudit(
  fakeAgentDir: string,
  branch: string,
  matcher: AgentAuditMatcher,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<AgentAuditRecord> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  do {
    const record = (await readAgentAudit(fakeAgentDir, branch)).find((candidate) =>
      matchesAudit(candidate, matcher),
    );
    if (record) return record;
    await new Promise((done) => setTimeout(done, intervalMs));
  } while (Date.now() < deadline);
  throw new Error(
    `agent audit timed out for ${branch}: ${JSON.stringify({ ...matcher, promptText: String(matcher.promptText ?? "") })}`,
  );
}

export async function installScriptedOpencode(
  binDir: string,
  fakeAgentDir: string,
): Promise<string> {
  const source = resolve(process.cwd(), "e2e/fake-agent/opencode.mjs");
  const target = join(binDir, "opencode");
  await mkdir(binDir, { recursive: true });
  await copyFile(source, target);
  await writeFile(join(binDir, "opencode-fixture-root"), fakeAgentDir);
  await copyFile(
    resolve(process.cwd(), "e2e/fake-agent/scripted-agent.mjs"),
    join(binDir, "scripted-agent.mjs"),
  );
  await copyFile(
    resolve(process.cwd(), "e2e/fake-agent/heartbeat.mjs"),
    join(binDir, "heartbeat.mjs"),
  );
  await chmod(target, 0o755);
  return target;
}

export async function installScriptedClaude(binDir: string): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const target = join(binDir, "claude");
  await copyFile(resolve(process.cwd(), "e2e/fake-agent/claude.mjs"), target);
  await copyFile(
    resolve(process.cwd(), "e2e/fake-agent/scripted-agent.mjs"),
    join(binDir, "scripted-agent.mjs"),
  );
  await chmod(target, 0o755);
  return target;
}

export interface ProgramCursor {
  consumed: number[];
}

export function resolveScriptTurn(
  program: AgentProgram,
  input: string,
  cursor: ProgramCursor,
): { turn: ScriptTurn | null; index: number; matcher: string } {
  const consumed = new Set(cursor.consumed);
  const matched = program.turns.findIndex(
    (candidate, index) =>
      (candidate.repeat === true || !consumed.has(index)) &&
      candidate.matcher !== undefined &&
      new RegExp(candidate.matcher.source, candidate.matcher.flags).test(input),
  );
  const index =
    matched >= 0
      ? matched
      : program.turns.findIndex(
          (candidate, candidateIndex) =>
            !consumed.has(candidateIndex) && candidate.matcher === undefined,
        );
  if (index < 0) return { turn: null, index: -1, matcher: "fallback" };
  const turn = program.turns[index];
  if (!turn) return { turn: null, index: -1, matcher: "fallback" };
  if (turn.repeat !== true) cursor.consumed.push(index);
  return {
    turn,
    index,
    matcher:
      turn.matcher === undefined ? "positional" : `/${turn.matcher.source}/${turn.matcher.flags}`,
  };
}
import { readFileSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/** Consume a fixed number of launches before the fake binds its HTTP listener. */
export async function configureAgentStartupFailure(
  root: string,
  branch: string,
  options: { count: number; exitCode: number },
): Promise<void> {
  if (!Number.isInteger(options.count) || options.count < 0)
    throw new Error("startup failure count must be a nonnegative integer");
  if (!Number.isInteger(options.exitCode) || options.exitCode < 1 || options.exitCode > 255)
    throw new Error("startup failure exitCode must be between 1 and 255");
  const path = join(root, "startup-failures", `${agentIdentity(root, branch)}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(options)}\n`);
}
