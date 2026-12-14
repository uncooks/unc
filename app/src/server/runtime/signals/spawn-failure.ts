import { and, eq, inArray } from "drizzle-orm";
import { rebindTaskResumeLaunchIncarnationInTransaction } from "@/server/engine/task-pause-terminal";
import {
  credentialRepoIdentity,
  attributedCredentialExpired,
} from "@/server/engine/credential-expiry";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { retryDelayMs } from "@/lib/agent-error-policy";
import { agents, events, taskEffects, spawnCredentialWitnesses } from "@/server/db/schema";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";
import type { Tx } from "@/server/task-state/tx";

/** The start effect a `SpawnFailed` decision read changed before its transaction locked it. */
export class SpawnFailedStartOwnerChangedError extends Error {
  constructor() {
    super("Spawn failure start owner changed before commit");
    this.name = "SpawnFailedStartOwnerChangedError";
  }
}

/**
 * Retry columns for a transient spawn failure, charged like the errored-state
 * retry in `AgentStateChanged`: a consecutive count with no window, reset by
 * every accepted Idle. The caller checks the budget first.
 */
export const TRANSIENT_SPAWN_PARK_MAX = 3;

export function spawnFailureRetryPark(
  agent: Pick<typeof agents.$inferSelect, "restartAttempts">,
  at: Date,
): {
  retryNotBefore: Date;
  retryReason: "network";
  restartAttempts: number;
} {
  const attempt = agent.restartAttempts + 1;
  const delayMs = retryDelayMs("network", attempt);
  if (delayMs === null) throw new Error("network failures always carry a retry delay");
  return {
    retryNotBefore: new Date(at.getTime() + delayMs),
    retryReason: "network",
    restartAttempts: attempt,
  };
}

/**
 * Retry columns for a spawn that terminal runtime shutdown cancelled: due at
 * once, with no charge against the consecutive budget. Dispatch still waits
 * for the next instance's ready snapshot.
 */
export function shutdownCancelledRetryPark(at: Date): {
  retryNotBefore: Date;
  retryReason: "network";
} {
  return { retryNotBefore: at, retryReason: "network" };
}

/** When a first-start transient retry with `retries` charged becomes due. */
export function firstStartRetryAvailableAt(retries: number, now: Date): Date {
  const delayMs = retryDelayMs("network", retries);
  if (delayMs === null) throw new Error("network failures always carry a retry delay");
  return new Date(now.getTime() + delayMs);
}

/**
 * Re-arm a first-start `runtime_spawn` in place after a transient
 * `SpawnFailed`, inside the transaction that appended the failure.
 *
 * The effect retains its origin and first-start parent fields. The agent gets
 * a new incarnation in the same generation. available_at owns the retry timer;
 * no agent retry marker is needed for this in-place first-start retry.
 */
export async function rearmFirstStartAfterTransientFailure(
  tx: Tx,
  input: {
    effect: TaskEffectRow;
    retries: number;
    availableAt: Date;
    spawnFailed: typeof events.$inferSelect;
    signalId: string;
    error: string;
    now: Date;
  },
): Promise<void> {
  const { effect } = input;
  if (
    effect.agentId === null ||
    effect.runtimeId === null ||
    effect.executionGeneration === null ||
    effect.spawnIncarnationId === null
  ) {
    throw new Error("First-start spawn effect is missing its owner identity");
  }
  const agentId = Number(effect.agentId);
  const spawnIncarnationId = crypto.randomUUID();
  const requested = await appendAndProjectAgentLifecycle(tx, {
    taskId: effect.taskId,
    agentId,
    dedupeKey: `runtime-signal:${input.signalId}:first-start-retry`,
    previousLifecycleEventId: input.spawnFailed.id,
    source: "system",
    subjectAlreadyLocked: true,
    payload: {
      type: "AgentLifecycleSpawnRequested",
      agentId,
      runtimeId: effect.runtimeId,
      executionGeneration: effect.executionGeneration,
      spawnIncarnationId,
    },
  });
  if (!requested.applied) throw new Error("First-start retry spawn fact did not apply");
  const payload =
    typeof effect.payload === "object" && effect.payload !== null && !Array.isArray(effect.payload)
      ? effect.payload
      : {};
  const rearmed = await rearmEffect(tx, effect.id, {
    availableAt: input.availableAt,
    now: input.now,
    predicate: and(
      inArray(taskEffects.state, ["leased", "ambiguous"]),
      eq(taskEffects.attemptState, "dispatched"),
      eq(taskEffects.spawnIncarnationId, effect.spawnIncarnationId),
    ),
    changes: {
      spawnIncarnationId,
      autoStartChargedAt: null,
      payload: { ...payload, restartBudget: "charge", transientRetries: input.retries },
      attemptState: null,
      dispatchedAt: null,
      dispatchConnectionSeq: null,
      dispatchInstanceId: null,
      processAbsentAtSeq: null,
      processAbsentInstanceId: null,
      ambiguousAt: null,
      ambiguityDetail: null,
      lastError: sanitizeEffectDiagnostic(input.error),
    },
  });
  if (rearmed.length === 0) throw new SpawnFailedStartOwnerChangedError();
  await rebindTaskResumeLaunchIncarnationInTransaction(tx, effect, spawnIncarnationId);
}

/** Read-only eligibility. The root witness is consumed in the re-arm transaction. */
export async function expiredSpawnWitness(
  db: AppDbOrTx,
  input: {
    agentId: number;
    runtimeId: string;
    generation: number;
    incarnation: string;
    failedRepoUrl?: string;
    now?: Date;
  },
): Promise<typeof spawnCredentialWitnesses.$inferSelect | undefined> {
  const [witness] = await db
    .select()
    .from(spawnCredentialWitnesses)
    .where(
      and(
        eq(spawnCredentialWitnesses.agentId, input.agentId),
        eq(spawnCredentialWitnesses.runtimeId, input.runtimeId),
        eq(spawnCredentialWitnesses.generation, input.generation),
        eq(spawnCredentialWitnesses.incarnation, input.incarnation),
        eq(spawnCredentialWitnesses.reissued, false),
      ),
    )
    .limit(1);
  return witness &&
    attributedCredentialExpired(witness.repoExpiries, input.failedRepoUrl, input.now)
    ? witness
    : undefined;
}

export async function rearmSpawnAfterCredentialExpiry(
  tx: Tx,
  input: {
    effect: TaskEffectRow;
    witness: typeof spawnCredentialWitnesses.$inferSelect;
    failedRepoUrl?: string;
    spawnFailed: typeof events.$inferSelect;
    signalId: string;
    error: string;
    now: Date;
  },
): Promise<void> {
  const { effect, witness } = input;
  if (witness.effectId !== effect.id || witness.incarnation !== effect.spawnIncarnationId)
    throw new SpawnFailedStartOwnerChangedError();
  const [claimed] = await tx
    .update(spawnCredentialWitnesses)
    .set({ reissued: true })
    .where(
      and(
        eq(spawnCredentialWitnesses.commandId, witness.rootCommandId),
        eq(spawnCredentialWitnesses.reissued, false),
      ),
    )
    .returning({ id: spawnCredentialWitnesses.commandId });
  if (!claimed) throw new SpawnFailedStartOwnerChangedError();
  const spawnIncarnationId = crypto.randomUUID();
  const requested = await appendAndProjectAgentLifecycle(tx, {
    taskId: effect.taskId,
    agentId: witness.agentId,
    dedupeKey: `runtime-signal:${input.signalId}:credential-reissue`,
    previousLifecycleEventId: input.spawnFailed.id,
    source: "system",
    subjectAlreadyLocked: true,
    payload: {
      type: "AgentLifecycleSpawnRequested",
      agentId: witness.agentId,
      runtimeId: witness.runtimeId,
      executionGeneration: witness.generation,
      spawnIncarnationId,
    },
  });
  if (!requested.applied) throw new SpawnFailedStartOwnerChangedError();
  const payload =
    typeof effect.payload === "object" && effect.payload !== null && !Array.isArray(effect.payload)
      ? effect.payload
      : {};
  const rearmed = await rearmEffect(tx, effect.id, {
    availableAt: input.now,
    now: input.now,
    reset: true,
    predicate: and(
      inArray(taskEffects.state, ["leased", "ambiguous"]),
      eq(taskEffects.attemptState, "dispatched"),
      eq(taskEffects.spawnIncarnationId, witness.incarnation),
    ),
    changes: {
      spawnIncarnationId,
      autoStartChargedAt: null,
      payload: {
        ...payload,
        restartBudget: "charge",
        credentialReissueRoot: witness.rootCommandId,
        ...(input.failedRepoUrl === undefined
          ? {}
          : { credentialReissueRepo: credentialRepoIdentity(input.failedRepoUrl) }),
      },
      dispatchConnectionSeq: null,
      dispatchInstanceId: null,
      processAbsentAtSeq: null,
      processAbsentInstanceId: null,
      lastError: sanitizeEffectDiagnostic(input.error),
    },
  });
  if (rearmed.length === 0) throw new SpawnFailedStartOwnerChangedError();
  await rebindTaskResumeLaunchIncarnationInTransaction(tx, effect, spawnIncarnationId);
}
