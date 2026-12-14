import type { AppDb } from "@/server/db/client";
import { z } from "zod";
import {
  completionStore,
  sameCompletionOwner,
  type CompletionOutcome,
} from "@/server/replica/completions";
import {
  commitPresentedWireframe,
  findAgentWireframeCommandRevision,
  getWireframeRevision,
  WireframeConflictError,
  WireframeNotFoundError,
  WireframeValidationError,
  type WireframeRevisionView,
} from "@/server/engine/wireframes";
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

export const PRESENT_WIREFRAME_TIMEOUT_MS = 120_000;
export interface WireframeRequestOwner {
  id: string;
  projectId: string;
  taskId: string;
  agentId: number;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  commandId: string;
  path: string;
  baseRef: string | null;
  rationale: string;
}
const globalHints = globalThis as { __wireframeCompletionHints?: CompletionHints };
const hints =
  process.env.VITEST === "true"
    ? createCompletionHints()
    : (globalHints.__wireframeCompletionHints ??= createCompletionHints());
export const createWireframeWaiter = createCompletionHints;
export function registerWireframeHint(id: string, timeoutMs = PRESENT_WIREFRAME_TIMEOUT_MS) {
  return hints.register(id, timeoutMs);
}
export function resolveWireframePresentation(id: string): void {
  hints.wake(id);
}
export function pendingWireframePresentationCount(): number {
  return hints.count();
}
export function clearWireframePresentationWaitersForTest(): void {
  if (process.env.VITEST !== "true") throw new Error("test-only wireframe hint reset");
  hints.clear();
}

export async function reserveWireframePresentationRequest(
  _db: AppDb,
  input: WireframeRequestOwner,
): Promise<
  WireframeRequestOwner & { state: "pending" | "succeeded" | "failed"; dispatch: boolean }
> {
  const { id, commandId, path, baseRef, rationale, ...owner } = input;
  try {
    const record = await completionStore().reserve("wireframe", id, owner, {
      commandId,
      path,
      baseRef,
      rationale,
    });
    return { ...input, id: record.id, state: record.outcome.state, dispatch: record.created };
  } catch (error) {
    if (error instanceof Error && error.name === "CompletionConflictError")
      throw new WireframeConflictError(error.message);
    throw error;
  }
}
export async function waitForWireframePresentation(
  db: AppDb,
  owner: WireframeRequestOwner,
  hint: Promise<void>,
  deadline: number,
  onPending?: () => void,
): Promise<WireframeRevisionView> {
  const store = completionStore();
  const ref = await pollRuntimeCompletion(
    async () => {
      const committed = await findAgentWireframeCommandRevision(db, owner);
      if (committed) return committed.ref;
      const record = await store.read("wireframe", owner.id);
      if (!record || !sameCompletionOwner(record.owner, owner)) return null;
      if (record.outcome.state === "failed")
        throw new WireframeValidationError(record.outcome.error);
      return record.outcome.state === "succeeded" ? record.outcome.value : null;
    },
    hint,
    deadline,
    onPending,
  );
  if (ref === null) throw new Error("wireframe presentation timed out");
  return getWireframeRevision(db, { projectId: owner.projectId, ref });
}

export function releaseUndispatchedWireframePresentation(id: string): Promise<void> {
  return completionStore().releaseUndispatched("wireframe", id);
}

/** The runtime outbox retries this finalizer until the committed result can be acknowledged. */
export async function completeWireframePresentation(
  db: AppDb,
  runtimeId: string,
  signal: Extract<RuntimeSignal, { type: "WireframePresented" }>,
  authority: SessionAuthority,
): Promise<void> {
  const store = completionStore();
  const record = await store.read("wireframe", signal.presentId);
  if (record?.outcome.state !== "pending") return;
  const owner = record.owner,
    metadata = record.metadata;
  if (
    !metadata ||
    !owner.projectId ||
    owner.runtimeId !== runtimeId ||
    owner.agentId !== Number(signal.agentId) ||
    owner.executionGeneration !== signal.executionGeneration ||
    owner.spawnIncarnationId !== signal.spawnIncarnationId
  )
    return;
  let outcome: CompletionOutcome;
  try {
    const projectId = owner.projectId;
    const revision = await withCompletionOwner(
      db,
      record,
      authority,
      record.expiresAt - (await store.now()),
      async (tx) => {
        return (
          (await findAgentWireframeCommandRevision(tx, {
            ...owner,
            projectId,
            commandId: metadata.commandId,
          })) ??
          (await commitPresentedWireframe(tx, {
            ...owner,
            projectId,
            ...metadata,
            baseRef: metadata.baseRef ?? undefined,
            contents: signal.contents,
          }))
        );
      },
    );
    outcome = { state: "succeeded", value: revision.ref };
  } catch (error) {
    if (error instanceof CompletionExpiredError) return;
    if (
      !(
        error instanceof WireframeValidationError ||
        error instanceof WireframeConflictError ||
        error instanceof WireframeNotFoundError ||
        error instanceof CompletionOwnerChangedError ||
        error instanceof z.ZodError
      )
    )
      throw error;
    outcome = {
      state: "failed",
      errorType: error instanceof CompletionOwnerChangedError ? "stale-owner" : "validation",
      error: error.message,
    };
  }
  await store.finish(record, outcome);
  resolveWireframePresentation(record.id);
}
