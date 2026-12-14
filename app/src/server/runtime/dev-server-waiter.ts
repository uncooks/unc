import type { AppDb } from "@/server/db/client";
import {
  completionStore,
  sameCompletionOwner,
  type CompletionOutcome,
} from "@/server/replica/completions";
import type { SessionAuthority } from "./session-authority";
import type { RuntimeSignal } from "./protocol";
import {
  withCompletionOwner,
  CompletionOwnerChangedError,
  CompletionExpiredError,
} from "./completion-owner";
import {
  createCompletionHints,
  pollRuntimeCompletion,
  type CompletionHints,
} from "./completion-hints";

export const DEV_SERVER_START_TIMEOUT_MS = 120_000;
export class DevServerStartFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DevServerStartFailedError";
  }
}

export class DevServerStartTimeoutError extends Error {
  constructor(id: string) {
    super(`Dev server ${id} timed out after ${String(DEV_SERVER_START_TIMEOUT_MS)}ms`);
    this.name = "DevServerStartTimeoutError";
  }
}

export interface DevServerRequestOwner {
  id: string;
  taskId: string;
  agentId: number;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
}
const globalHints = globalThis as { __devServerCompletionHints?: CompletionHints };
const hints =
  process.env.VITEST === "true"
    ? createCompletionHints()
    : (globalHints.__devServerCompletionHints ??= createCompletionHints());
export const createDevServerWaiter = createCompletionHints;
export function registerDevServerHint(id: string, timeoutMs = DEV_SERVER_START_TIMEOUT_MS) {
  return hints.register(id, timeoutMs);
}
export function resolveDevServerWaiter(id: string): void {
  hints.wake(id);
}
export function pendingDevServerWaiterCount(): number {
  return hints.count();
}

export async function waitForDevServer(
  _db: AppDb,
  owner: DevServerRequestOwner,
  hint: Promise<void>,
  deadline: number,
  onPending?: () => void,
): Promise<string> {
  const store = completionStore();
  const url = await pollRuntimeCompletion(
    async () => {
      const row = await store.read("dev-server", owner.id);
      if (!row || !sameCompletionOwner(row.owner, owner)) return null;
      if (row.outcome.state === "failed") throw new DevServerStartFailedError(row.outcome.error);
      return row.outcome.state === "succeeded" ? row.outcome.value : null;
    },
    hint,
    deadline,
    onPending,
  );
  if (url === null) throw new DevServerStartTimeoutError(owner.id);
  return url;
}

export async function reserveDevServerRequest(owner: DevServerRequestOwner): Promise<void> {
  const { id, ...identity } = owner;
  await completionStore().reserve("dev-server", id, identity);
}

/** Runs after receipt commit and before the socket acknowledges the envelope. */
export async function completeDevServerRequest(
  db: AppDb,
  runtimeId: string,
  signal: Extract<RuntimeSignal, { type: "DevServerStarted" | "DevServerFailed" }>,
  authority: SessionAuthority,
): Promise<void> {
  const store = completionStore();
  const record = await store.read("dev-server", signal.devServerId);
  if (record?.outcome.state !== "pending") return;
  const owner = record.owner;
  if (
    owner.runtimeId !== runtimeId ||
    owner.agentId !== Number(signal.agentId) ||
    owner.executionGeneration !== (signal.executionGeneration ?? 0) ||
    (signal.spawnIncarnationId !== undefined &&
      owner.spawnIncarnationId !== signal.spawnIncarnationId)
  )
    return;
  let result: CompletionOutcome;
  try {
    result = await withCompletionOwner(
      db,
      record,
      authority,
      record.expiresAt - (await store.now()),
      () =>
        Promise.resolve(
          signal.type === "DevServerStarted"
            ? { state: "succeeded" as const, value: signal.url }
            : { state: "failed" as const, errorType: "startup", error: signal.error },
        ),
    );
  } catch (error) {
    if (error instanceof CompletionExpiredError) return;
    if (!(error instanceof CompletionOwnerChangedError)) throw error;
    result = { state: "failed", errorType: "stale-owner", error: error.message };
  }
  await store.finish(record, result);
  resolveDevServerWaiter(record.id);
}
