import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { automaticRestartBudget } from "@/server/engine/idle-agent-rest";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
/* oxlint-disable unc/no-owner-write-outside-task-boundary -- DB-only kernels execute inside the complete locked batch boundary below; runtime settlement callers hold their own process-owner boundary. */
import { and, eq, inArray, isNull, sql, getColumns } from "drizzle-orm";
import type { PgInsertValue } from "drizzle-orm/pg-core";
import { ulid } from "ulid";
import { isJsonObject, jsonValueSchema, type JsonObject, type JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  taskAgentPauseScopes,
  taskAgentResumeOwners,
  taskEffects,
  taskStates,
  projects,
  validations,
} from "@/server/db/schema";
import { lifecycleTaskPrefixFromLockedRows } from "@/server/lifecycle/owner-locks";
import { automaticRecoveryRefusal, isRetiredStopReason } from "@/server/db/lifecycle";
import { dbNow } from "@/server/db/sql-clock";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectAgentStopBatch,
  type AgentStopBatchInput,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import {
  browserCommandMetadata,
  withBrowserCommandAttempt,
} from "@/server/task-state/browser-command-context";
import { registerTaskCardUpsert } from "@/server/task-state/card-cursor";
import {
  armLifecycleEffects,
  armOriginKeyEffects,
  armOriginKeyEffectSets,
  lifecycleEffectOriginKey,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { EFFECT_INTENT_SPECS, runtimeStopPayloadSchema } from "@/server/task-state/effects/intents";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { reserveRuntimeSlotsAllOrNothing } from "@/server/task-state/runtime-capacity";
import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import type { Tx } from "@/server/task-state/tx";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { newWireCommandId } from "@/server/runtime/command-id";
import { resolveForkContext } from "@/server/runtime/fork-context-waiter";
import { agentIncarnationStarted, cancelUnstartedForksForPauseInTransaction } from "./fork-pause";
import {
  discoverPauseOwners,
  lockPauseOwners,
  PauseOwnersChanged,
  type LockedPauseOwners,
} from "./task-pause-locks";
import { enqueueTaskPauseForkCancellationNotices } from "./task-pause-fork-notices";
import { EmittedSystemInputs, insertPendingAgentInput } from "./pending-input-insert";
import { rearmStaleClaimsInTransaction } from "./delivery";
import { GOALIE_RESUME_CONTINUE_NUDGE, RESUME_CONTINUE_NUDGE } from "./messages";
import { insertTaskEventRowIfAbsent } from "./events";
import { productionTaskEntityMutationBoundary } from "./user-signals";
import { legacyParkedResume } from "./legacy-park";
import { TaskRepositoryUnavailable } from "@/server/git/task-repository";

export interface TaskExecutionCommandInput {
  taskId: string;
  userId: string;
  commandId: string;
}
export interface TaskExecutionCommandResult {
  taskId: string;
  paused: boolean;
  affectedTaskIds: string[];
  effectIds: string[];
  replayed: boolean;
}
export class TaskExecutionCommandError extends Error {
  constructor(
    readonly code:
      | "invalid_state"
      | "paused_goal"
      | "paused_scope"
      | "command_conflict"
      | "owners_changed",
    message: string,
  ) {
    super(message);
    this.name = "TaskExecutionCommandError";
  }
}
export class TaskResumeCapacityError extends Error {
  constructor(
    readonly runtimeId: string,
    readonly requested: number,
    readonly free: number,
    readonly reason: "exceeds_limit" | "insufficient_slots",
  ) {
    super(
      `Cannot resume: runtime ${runtimeId} needs ${requested} agent slots, but only ${free} are free${reason === "exceeds_limit" ? " (the resume set exceeds maxAgents)" : ""}.`,
    );
    this.name = "TaskResumeCapacityError";
  }
}
export interface TaskPauseProcessIdentity {
  agentId: number;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  resumeOwnerId?: string;
  cancelledForkRootAttemptId?: string;
}
export interface TaskPausePostcommitWork {
  taskIds: string[];
  runtimeIds: string[];
  effectIds: string[];
}
const active = ["pending", "leased", "ambiguous"] as const;
const emptyWork = (): TaskPausePostcommitWork => ({ taskIds: [], runtimeIds: [], effectIds: [] });
const pauseKey = (id: string) => `task-execution-pause:${id}`;
const resumeKey = (id: string) => `task-execution-resume:${id}`;
const spawnPayload = EFFECT_INTENT_SPECS.runtime_spawn.payloadSchema;

/** Attempt-scoped retry facts of the remembered launch never carry into a fresh launch. */
const ATTEMPT_SCOPED_LAUNCH_KEYS = new Set(["transientRetries", "credentialReissueRoot"]);
function acceptedLaunchIntent(launch: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries(launch).filter(([key]) => !ATTEMPT_SCOPED_LAUNCH_KEYS.has(key)),
  );
}

export function isTaskPauseStop(payload: JsonValue): boolean {
  const parsed = runtimeStopPayloadSchema.safeParse(payload);
  return parsed.success && "taskPause" in parsed.data && parsed.data.taskPause !== undefined;
}
async function markChanged(tx: Tx, owners: LockedPauseOwners) {
  for (const task of owners.taskRows) {
    await declareTaskEntitySources(tx, task.id, [
      "reducer",
      "agents",
      "task_agent_resume_owners",
      "task_agent_pause_scopes",
      "task_effects",
      "fork_spawn_attempts",
      "pending_agent_inputs",
    ]);
    registerTaskCardUpsert(tx, { projectId: task.projectId, taskId: task.id });
  }
}
async function commandReplay(tx: Tx, input: TaskExecutionCommandInput, paused: boolean) {
  const [row] = await tx
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        inArray(events.dedupeKey, [pauseKey(input.commandId), resumeKey(input.commandId)]),
      ),
    );
  if (!row) return null;
  if (
    (row.eventType !== (paused ? "TaskExecutionPaused" : "TaskExecutionResumed") &&
      !(row.payload.type === "TaskExecutionCommandAccepted" && row.payload.paused === paused)) ||
    !("userId" in row.payload) ||
    row.payload.userId !== input.userId
  )
    throw new TaskExecutionCommandError("command_conflict", "Command identity conflict.");
  const metadata = browserCommandMetadata(input.commandId);
  if (
    metadata &&
    (!("command" in row.payload) ||
      row.payload.command?.actorId !== metadata.actorId ||
      row.payload.command.requestHash !== metadata.requestHash)
  )
    throw new TaskExecutionCommandError("command_conflict", "Command identity conflict.");
  return {
    taskId: input.taskId,
    paused,
    affectedTaskIds: [input.taskId],
    effectIds: [],
    replayed: true,
  };
}
async function appendTaskPauseFact(
  tx: Tx,
  taskId: string,
  input: TaskExecutionCommandInput,
  paused: boolean,
  owners: LockedPauseOwners,
) {
  const state = owners.states.find((s) => s.taskId === taskId);
  if (!state) throw new Error("Task lifecycle missing.");
  const owner = owners.lifecycleOwners.get(taskId);
  const task = owners.taskRows.find((t) => t.id === taskId);
  if (!owner || !task) throw new PauseOwnersChanged();
  const fact = await appendAndProjectTaskLifecycle(tx, {
    taskId,
    lockedTaskPrefix: lifecycleTaskPrefixFromLockedRows(tx, task, state),
    lockOwners: () => Promise.resolve(owner),
    previousLifecycleEventId: state.lastLifecycleEventId,
    dedupeKey:
      taskId === input.taskId
        ? paused
          ? pauseKey(input.commandId)
          : resumeKey(input.commandId)
        : `${paused ? pauseKey(input.commandId) : resumeKey(input.commandId)}:${taskId}`,
    source: "user",
    payload: {
      type: paused ? "TaskExecutionPaused" : "TaskExecutionResumed",
      cycle: state.cycle,
      userId: input.userId,
      ...(taskId === input.taskId ? { command: browserCommandMetadata(input.commandId) } : {}),
    },
  });
  if (fact.applied)
    await tx
      .update(taskStates)
      .set({ lifecycleVersion: sql`${taskStates.lifecycleVersion}+1` })
      .where(eq(taskStates.taskId, taskId));
  return fact.event.id;
}
async function cancelUnsent(tx: Tx, effects: readonly TaskEffectRow[]) {
  const ids = effects
    .filter((e) => e.dispatchedAt === null && e.state !== "ambiguous")
    .map((e) => e.id);
  if (ids.length)
    await tx
      .update(taskEffects)
      .set({
        state: "dead",
        leaseToken: null,
        leaseExpiresAt: null,
        capacityWaitingSince: null,
        lastError: "Task paused by user.",
        updatedAt: dbNow(),
      })
      .where(
        and(
          inArray(taskEffects.id, ids),
          inArray(taskEffects.state, ["pending", "leased"]),
          isNull(taskEffects.dispatchedAt),
        ),
      );
}
async function exactAbsenceProof(tx: Tx, agent: typeof agents.$inferSelect) {
  const [proof] = await tx
    .select({ id: events.id, at: events.createdAt })
    .from(events)
    .where(
      and(
        eq(events.lifecycleAgentId, agent.id),
        eq(events.source, "runtime"),
        sql`${events.payload}->>'runtimeId'=${agent.runtimeId}`,
        sql`${events.payload}->>'streamObsoleteReason' IS NULL`,
        sql`NOT (${events.eventType}='AgentLifecycleSpawnFailed' AND coalesce(${events.payload}->>'error','') LIKE '%agent already exists%')`,
        inArray(events.eventType, ["AgentLifecycleExited", "AgentLifecycleSpawnFailed"]),
        sql`${events.payload}->>'executionGeneration'=${String(agent.executionGeneration)}`,
        sql`${events.payload}->>'spawnIncarnationId' IS NOT DISTINCT FROM ${agent.turnIncarnationId}`,
      ),
    )
    .orderBy(sql`${events.id} DESC`)
    .limit(1);
  return proof;
}
async function readPauseProcessFacts(tx: Tx, agentIds: number[]) {
  const [proofId, proofAt] = [events.id, events.createdAt].map((column) =>
    tx
      .select({ value: column })
      .from(events)
      .where(
        and(
          eq(events.lifecycleAgentId, agents.id),
          eq(events.source, "runtime"),
          sql`${events.payload}->>'runtimeId'=${agents.runtimeId}`,
          sql`${events.payload}->>'streamObsoleteReason' IS NULL`,
          sql`NOT (${events.eventType}='AgentLifecycleSpawnFailed' AND coalesce(${events.payload}->>'error','') LIKE '%agent already exists%')`,
          inArray(events.eventType, ["AgentLifecycleExited", "AgentLifecycleSpawnFailed"]),
          sql`${events.payload}->>'executionGeneration'=${agents.executionGeneration}::text`,
          sql`${events.payload}->>'spawnIncarnationId' IS NOT DISTINCT FROM ${agents.turnIncarnationId}`,
        ),
      )
      .orderBy(sql`${events.id} DESC`)
      .limit(1),
  );
  const started = tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.lifecycleAgentId, agents.id),
        eq(events.eventType, "AgentLifecycleSpawned"),
        sql`${events.payload}->>'executionGeneration'=${agents.executionGeneration}::text`,
        sql`${events.payload}->>'spawnIncarnationId' IS NOT DISTINCT FROM ${agents.turnIncarnationId}`,
      ),
    );
  const rows = await tx
    .select({
      id: agents.id,
      started: sql<boolean>`exists (${started})`,
      proofId: sql<string | null>`(${proofId})`,
      proofAt: sql`(${proofAt})`.mapWith(events.createdAt),
    })
    .from(agents)
    .where(inArray(agents.id, agentIds));
  return new Map(
    rows.map((row) => [
      row.id,
      {
        started: row.started,
        ...(row.proofId ? { proof: { id: row.proofId, at: row.proofAt } } : {}),
      },
    ]),
  );
}

async function runCommand(
  db: AppDb,
  input: TaskExecutionCommandInput,
  paused: boolean,
): Promise<TaskExecutionCommandResult> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const hints = await discoverPauseOwners(db, input.taskId);
    try {
      const result = await withBrowserCommandAttempt(() =>
        db.transaction(async (tx) => {
          const owners = await lockPauseOwners(tx, hints);
          const replay = await commandReplay(tx, input, paused);
          if (replay) return { ...replay, captureWaiters: [] };
          const rootState = owners.states.find((s) => s.taskId === input.taskId);
          if (!rootState || rootState.phase === "closed" || rootState.phase === "setup")
            throw new TaskExecutionCommandError(
              "invalid_state",
              "Only started non-terminal tasks can pause or resume.",
            );
          if ((rootState.pausedAt !== null) === paused) {
            const metadata = browserCommandMetadata(input.commandId);
            await insertTaskEventRowIfAbsent(tx, {
              taskId: input.taskId,
              source: "user",
              eventType: "TaskExecutionCommandAccepted",
              agentId: null,
              dedupeKey: paused ? pauseKey(input.commandId) : resumeKey(input.commandId),
              payload: {
                type: "TaskExecutionCommandAccepted",
                paused,
                userId: input.userId,
                ...(metadata ? { command: metadata } : {}),
              },
            });
            return {
              taskId: input.taskId,
              paused,
              affectedTaskIds: owners.selectedIds,
              effectIds: [],
              replayed: false,
              captureWaiters: [],
            };
          }
          const boundary = productionTaskEntityMutationBoundary(db);
          const commit = await boundary.mutateBatchInTransaction(
            tx,
            owners.ownerTasks,
            async (ownerTx) => ({
              value: await (paused
                ? pauseLocked(ownerTx, owners, input)
                : resumeLocked(ownerTx, owners, input)),
              targets: owners.ownerTasks.map((taskId) => ({ taskId, sources: [] })),
            }),
          );
          boundary.publishAfterCommit(
            tx,
            commit,
            owners.ownerTasks,
            "task-execution-command",
            async () => {
              /* Entity frames are the complete publication. */
            },
          );
          return commit.value;
        }),
      );
      for (const hint of result.captureWaiters) resolveForkContext(hint.attemptId, hint.agentId);
      if (result.effectIds.length)
        await runEffectSweep(db, {
          kinds: NORMAL_RUNTIME_EFFECT_KINDS,
          effectIds: result.effectIds,
          limit: result.effectIds.length,
        });
      return {
        taskId: result.taskId,
        paused: result.paused,
        affectedTaskIds: result.affectedTaskIds,
        effectIds: result.effectIds,
        replayed: result.replayed,
      };
    } catch (error) {
      if (error instanceof PauseOwnersChanged && attempt < 4) continue;
      throw error;
    }
  }
  throw new TaskExecutionCommandError("owners_changed", "Task pause owners kept changing; retry.");
}
export function pauseTaskExecution(db: AppDb, input: TaskExecutionCommandInput) {
  return runCommand(db, input, true);
}
export function resumeTaskExecution(db: AppDb, input: TaskExecutionCommandInput) {
  return runCommand(db, input, false);
}

async function pauseLocked(tx: Tx, owners: LockedPauseOwners, input: TaskExecutionCommandInput) {
  const pauseEvents = new Map<string, string>();
  for (const taskId of owners.selectedIds) {
    const state = owners.states.find((s) => s.taskId === taskId);
    // An already-paused descendant retains its existing scope and stop owner.
    // It still participates in the cascade's locked owner set and later Resume.
    if (state && state.phase !== "closed" && state.pausedAt === null)
      pauseEvents.set(taskId, await appendTaskPauseFact(tx, taskId, input, true, owners));
  }
  const forks = await cancelUnstartedForksForPauseInTransaction(tx, { owners, pauseEvents });
  const cancelled = new Set(forks.cancelled.map((c) => c.agent.id));
  const effectIds: string[] = [];
  const effectSets: Parameters<typeof armOriginKeyEffectSets>[1][number][] = [];
  const stops: {
    input: AgentStopBatchInput;
    pauseEventId: string;
    tag?: { resumeOwnerId: string } | { cancelledForkRootAttemptId: string };
  }[] = [];
  const queueStop = (
    agent: typeof agents.$inferSelect,
    pauseEventId: string,
    tag?: { resumeOwnerId: string } | { cancelledForkRootAttemptId: string },
  ) => {
    if (!agent.runtimeId || !agent.turnIncarnationId) return;
    const state = owners.states.find((s) => s.taskId === agent.taskId);
    const task = owners.taskRows.find((t) => t.id === agent.taskId);
    if (!state || !task) throw new PauseOwnersChanged();
    stops.push({
      pauseEventId,
      tag,
      input: {
        taskId: agent.taskId,
        agentId: agent.id,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        dedupeKey: `${tag ? "pause-stop" : "pause-unsent"}:${pauseEventId}:${agent.id}`,
        lockedTaskPrefix: lifecycleTaskPrefixFromLockedRows(tx, task, state),
        stopReason: tag && "cancelledForkRootAttemptId" in tag ? "retired" : "task_paused",
        payload: {
          type: "AgentLifecycleStopRequested",
          agentId: agent.id,
          runtimeId: agent.runtimeId,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: agent.turnIncarnationId,
          reason: "task paused by user",
          ...(!tag ? { state: "unknown" as const } : {}),
        },
      },
    });
  };
  const existingOwners = owners.agentIds.length
    ? await tx
        .select()
        .from(taskAgentResumeOwners)
        .where(inArray(taskAgentResumeOwners.agentId, owners.agentIds))
        .orderBy(taskAgentResumeOwners.id)
        .for("update")
    : [];
  const processFacts = owners.agentIds.length
    ? await readPauseProcessFacts(tx, owners.agentIds)
    : new Map<number, { started: boolean; proof?: { id: string; at: Date } }>();
  // Fork cancellation can advance an exact agent predecessor in this transaction.
  if (owners.agentIds.length)
    owners.lockedAgents = await tx
      .select()
      .from(agents)
      .where(inArray(agents.id, owners.agentIds))
      .orderBy(agents.id);
  const ownerValues: PgInsertValue<typeof taskAgentResumeOwners>[] = [];
  const scopeValues: (typeof taskAgentPauseScopes.$inferInsert)[] = [];
  const cancelEffects: TaskEffectRow[] = [];
  const effects = owners.agentIds.length
    ? await tx
        .select()
        .from(taskEffects)
        .where(
          and(
            inArray(taskEffects.taskId, owners.ownerTasks),
            inArray(taskEffects.state, [...active]),
          ),
        )
        .for("update")
    : [];
  for (const item of forks.cancelled) {
    cancelEffects.push(
      ...effects.filter(
        (e) =>
          (e.agentId === String(item.agent.id) &&
            e.executionGeneration === item.agent.executionGeneration) ||
          (e.effectKind === "agent_spawn_request" &&
            e.target === `${item.agent.id}:${item.agent.executionGeneration}`),
      ),
    );
    if (item.absenceProved) continue;
    const fresh = owners.lockedAgents.find((a) => a.id === item.agent.id);
    if (!fresh) throw new PauseOwnersChanged();
    queueStop(fresh, item.pauseEventId, { cancelledForkRootAttemptId: item.attempt.rootAttemptId });
  }
  // An old paired source wake may outlive the source's current turn. Retain
  // that exact stop without replacing the source's ordinary Continue owner.
  for (const child of forks.batches.flatMap((batch) => batch.sourceWakeChildren)) {
    if (child.disposition !== "sent_or_ambiguous") continue;
    const source = owners.lockedAgents.find((a) => a.id === child.agentId);
    const cancelledFork = forks.cancelled.find((c) => c.attempt.sourceAgentId === child.agentId);
    if (!source || !cancelledFork) throw new PauseOwnersChanged();
    const state = owners.states.find((s) => s.taskId === source.taskId);
    if (!state) throw new PauseOwnersChanged();
    effectSets.push({
      origin: {
        taskId: source.taskId,
        originCycle: state.cycle,
        originKey: stableTaskEffectOriginKey(
          "task_pause_source_stop",
          `${cancelledFork.pauseEventId}:${child.effectId}`,
        ),
      },
      intents: preallocateEffectIntents([
        {
          kind: "runtime_stop",
          target: String(source.id),
          payload: {
            reason: "task paused by user",
            taskPause: {
              pauseEventId: cancelledFork.pauseEventId,
              cancelledForkRootAttemptId: cancelledFork.attempt.rootAttemptId,
            },
          },
          runtimeOwner: {
            runtimeId: child.runtimeId,
            agentId: String(child.agentId),
            executionGeneration: child.executionGeneration,
            spawnIncarnationId: child.spawnIncarnationId,
          },
        },
      ]),
    });
  }
  for (const agent of owners.lockedAgents) {
    if (cancelled.has(agent.id) || isRetiredStopReason(agent.stopReason)) continue;
    const runtimeId =
      agent.runtimeId ?? owners.taskRows.find((t) => t.id === agent.taskId)?.runtimeId;
    if (!runtimeId) continue;
    const owned = effects.filter(
      (e) =>
        (e.agentId === String(agent.id) ||
          e.target === `${agent.id}:${agent.executionGeneration}`) &&
        (e.executionGeneration === agent.executionGeneration ||
          (e.effectKind === "agent_spawn_request" &&
            e.target === `${agent.id}:${agent.executionGeneration}`)) &&
        ["runtime_spawn", "runtime_wake", "agent_spawn_request", "runtime_input"].includes(
          e.effectKind,
        ),
    );
    const existing = existingOwners.find((o) => o.agentId === agent.id);
    const started = agent.lastSpawnAt !== null || processFacts.get(agent.id)?.started === true;
    const live =
      agent.pid !== null ||
      agent.processUnconfirmedAt !== null ||
      ["idle", "working", "dreaming"].includes(agent.state);
    if (!live && owned.length === 0 && !existing && agent.retryNotBefore === null) continue;
    const ownState = owners.states.find((s) => s.taskId === agent.taskId);
    if (
      ownState?.phase === "assess" &&
      ownState.assessMode === "dormant" &&
      !live &&
      !existing &&
      !owned.some((e) => e.effectKind !== "runtime_input")
    )
      continue;
    const pausedScopes = owners.selectedIds.filter(
      (id) =>
        id === agent.taskId ||
        owners.forks.some((f) => f.sourceAgentId === agent.id && f.taskId === id),
    );
    const validationScopes = owners.passes
      .filter((v) => v.validatorAgentId === agent.id)
      .map((v) => v.taskId);
    const scopes = [...new Set([...pausedScopes, ...validationScopes])].filter((id) =>
      pauseEvents.has(id),
    );
    if (scopes.length === 0) continue;
    const firstScope = scopes[0];
    const pauseEventId = firstScope ? pauseEvents.get(firstScope) : undefined;
    if (!pauseEventId) throw new PauseOwnersChanged();
    // Shared agents can acquire another pause scope while already remembered.
    // Only the scope is new: retain the exact predecessor, proof and stop.
    if (existing?.state === "remembered") {
      for (const taskId of scopes) {
        const scopeEventId = pauseEvents.get(taskId);
        if (!scopeEventId) throw new PauseOwnersChanged();
        scopeValues.push({ taskId, pauseEventId: scopeEventId, resumeOwnerId: existing.id });
      }
      continue;
    }
    const id = existing?.id ?? ulid();
    const priorSpawn = owned.find((e) => e.effectKind === "runtime_spawn");
    const decodedLaunch = jsonValueSchema.safeParse(priorSpawn?.payload);
    const rememberedPayload =
      decodedLaunch.success && isJsonObject(decodedLaunch.data) ? decodedLaunch.data : null;
    const proof = processFacts.get(agent.id)?.proof;
    const physical =
      live ||
      agent.pid !== null ||
      agent.processUnconfirmedAt !== null ||
      owned.some((e) => e.dispatchedAt !== null || e.state === "ambiguous");
    if (physical && !agent.turnIncarnationId)
      throw new TaskExecutionCommandError(
        "invalid_state",
        "Cannot pause a physical process without an exact incarnation; reconnect its runtime first.",
      );
    const noSend =
      !physical &&
      owned.some(
        (e) =>
          e.effectKind !== "runtime_input" && e.dispatchedAt === null && e.state !== "ambiguous",
      );
    const values = {
      id,
      agentId: agent.id,
      taskId: agent.taskId,
      runtimeId,
      mode: started ? ("continue" as const) : (existing?.mode ?? ("rearm" as const)),
      state: "remembered" as const,
      predecessorExecutionGeneration: agent.executionGeneration,
      predecessorSpawnIncarnationId: agent.turnIncarnationId,
      stopEffectId: null,
      stopProvenAt: proof?.at ?? (noSend ? new Date() : null),
      stopProofId: proof?.id ?? (noSend ? `unsent:${owned[0]?.id ?? id}` : null),
      demandAt: sql`coalesce((SELECT demand_at FROM task_agent_resume_owners WHERE id=${id}), (SELECT demand_at FROM task_effects WHERE id=${owned[0]?.id ?? null}), now())`,
      demandOrderId: sql`coalesce((SELECT demand_order_id FROM task_agent_resume_owners WHERE id=${id}), (SELECT coalesce(demand_order_id,id) FROM task_effects WHERE id=${owned[0]?.id ?? null}), ${id})`,
      acceptedLaunch: existing?.acceptedLaunch ?? rememberedPayload,
      admittedAt: null,
      admittedCommandId: null,
      successorExecutionGeneration: null,
      successorSpawnIncarnationId: null,
      launchEffectId: null,
      continueNotificationId: existing?.continueNotificationId ?? `pause-continue:${id}`,
    };
    ownerValues.push(values);
    for (const taskId of scopes) {
      const scopeEventId = pauseEvents.get(taskId);
      if (!scopeEventId) throw new PauseOwnersChanged();
      scopeValues.push({ taskId, pauseEventId: scopeEventId, resumeOwnerId: id });
    }
    cancelEffects.push(...owned.filter((e) => e.effectKind !== "runtime_input"));
    if (noSend) queueStop(agent, pauseEventId);
    if (!proof && !noSend) queueStop(agent, pauseEventId, { resumeOwnerId: id });
  }
  if (ownerValues.length)
    await tx
      .insert(taskAgentResumeOwners)
      .values(ownerValues)
      .onConflictDoUpdate({
        target: taskAgentResumeOwners.agentId,
        set: Object.fromEntries(
          Object.keys(ownerValues[0] ?? {}).map((key) => [
            key,
            sql`excluded.${sql.identifier(getColumns(taskAgentResumeOwners)[key as keyof typeof taskAgentResumeOwners.$inferInsert].name)}`,
          ]),
        ),
      });
  if (scopeValues.length)
    await tx.insert(taskAgentPauseScopes).values(scopeValues).onConflictDoNothing();
  await cancelUnsent(tx, cancelEffects);
  const stopped = await appendAndProjectAgentStopBatch(
    tx,
    owners.ownerContext,
    stops.map((s) => s.input),
  );
  const associations: { ownerId: string; effectId: string }[] = [];
  for (const [index, fact] of stopped.entries()) {
    const stop = stops[index];
    if (!stop?.tag || !fact.applied) continue;
    const state = owners.states.find((s) => s.taskId === stop.input.taskId);
    if (!state) throw new PauseOwnersChanged();
    const intents = preallocateEffectIntents([
      {
        kind: "runtime_stop",
        target: String(stop.input.agentId),
        payload: {
          reason: "task paused by user",
          taskPause: { pauseEventId: stop.pauseEventId, ...stop.tag },
        },
        runtimeOwner: {
          runtimeId: stop.input.payload.runtimeId,
          agentId: String(stop.input.agentId),
          executionGeneration: stop.input.payload.executionGeneration,
          spawnIncarnationId: stop.input.payload.spawnIncarnationId ?? undefined,
        },
      },
    ]);
    effectSets.push({
      origin: {
        taskId: stop.input.taskId,
        originCycle: state.cycle,
        originKey: lifecycleEffectOriginKey(fact.event.id),
      },
      intents,
    });
    if ("resumeOwnerId" in stop.tag && intents[0])
      associations.push({ ownerId: stop.tag.resumeOwnerId, effectId: intents[0].id });
  }
  const armedSets = await armOriginKeyEffectSets(tx, effectSets);
  effectIds.push(...armedSets.flatMap((rows) => rows.map((row) => row.id)));
  if (associations.length)
    await tx
      .update(taskAgentResumeOwners)
      .set({
        stopEffectId: sql`CASE ${sql.join(
          associations.map(
            (a) => sql`WHEN ${taskAgentResumeOwners.id}=${a.ownerId} THEN ${a.effectId}`,
          ),
          sql` `,
        )} ELSE ${taskAgentResumeOwners.stopEffectId} END`,
      })
      .where(
        inArray(
          taskAgentResumeOwners.id,
          associations.map((a) => a.ownerId),
        ),
      );

  for (const runtimeId of owners.runtimeIds) await requestRuntimeSlotWake(tx, runtimeId);
  await markChanged(tx, owners);
  return {
    taskId: input.taskId,
    paused: true,
    affectedTaskIds: owners.selectedIds,
    effectIds,
    replayed: false,
    captureWaiters: forks.batches.flatMap((b) => b.captureWaiters),
  };
}

async function resumeLocked(tx: Tx, owners: LockedPauseOwners, input: TaskExecutionCommandInput) {
  const outside = owners.states.filter(
    (s) => !owners.selectedIds.includes(s.taskId) && s.pausedAt !== null,
  );
  if (outside.some((s) => owners.taskRows.find((t) => t.id === s.taskId)?.kind === "goal"))
    throw new TaskExecutionCommandError(
      "paused_goal",
      "Cannot resume a child while its goal is paused.",
    );
  const scopes = await tx
    .select()
    .from(taskAgentPauseScopes)
    .where(inArray(taskAgentPauseScopes.taskId, owners.selectedIds));
  const ownerIds = [...new Set(scopes.map((s) => s.resumeOwnerId))];
  const remembered = ownerIds.length
    ? await tx
        .select()
        .from(taskAgentResumeOwners)
        .where(inArray(taskAgentResumeOwners.id, ownerIds))
        .for("update")
    : [];
  const blockers = ownerIds.length
    ? await tx
        .select()
        .from(taskAgentPauseScopes)
        .where(inArray(taskAgentPauseScopes.resumeOwnerId, ownerIds))
    : [];
  if (blockers.some((s) => !owners.selectedIds.includes(s.taskId)))
    throw new TaskExecutionCommandError(
      "paused_scope",
      "Cannot resume agents still blocked by another paused task.",
    );
  const admission = await reserveRuntimeSlotsAllOrNothing(
    tx,
    remembered.map((o) => ({ runtimeId: o.runtimeId, agentIds: [o.agentId] })),
  );
  if (!admission.ok)
    throw new TaskResumeCapacityError(
      admission.runtimeId,
      admission.requested,
      admission.free,
      admission.reason,
    );
  const effectIds: string[] = [];
  const repairSets: Parameters<typeof armOriginKeyEffectSets>[1][number][] = [];
  if (remembered.length)
    await tx
      .update(taskAgentResumeOwners)
      .set({ state: "admitted", admittedAt: new Date(), admittedCommandId: input.commandId })
      .where(
        inArray(
          taskAgentResumeOwners.id,
          remembered.map((o) => o.id),
        ),
      );
  for (const owner of remembered) {
    const state = owners.states.find((s) => s.taskId === owner.taskId);
    if (!state) throw new PauseOwnersChanged();
    repairSets.push({
      origin: {
        taskId: owner.taskId,
        originCycle: state.cycle,
        originKey: stableTaskEffectOriginKey("task_pause_resume", `${owner.id}:${input.commandId}`),
      },
      intents: preallocateEffectIntents([
        {
          kind: "db_repair",
          target: String(owner.agentId),
          payload: {
            repairKey: `task_pause_resume:${owner.id}`,
            taskPauseResume: { resumeOwnerId: owner.id },
          },
        },
      ]),
    });
  }
  effectIds.push(
    ...(await armOriginKeyEffectSets(tx, repairSets)).flatMap((rows) => rows.map((row) => row.id)),
  );

  for (const taskId of owners.selectedIds)
    if (owners.states.find((s) => s.taskId === taskId)?.pausedAt !== null)
      await appendTaskPauseFact(tx, taskId, input, false, owners);
  await tx
    .delete(taskAgentPauseScopes)
    .where(inArray(taskAgentPauseScopes.taskId, owners.selectedIds));
  await enqueueTaskPauseForkCancellationNotices(tx, {
    selectedTaskIds: owners.selectedIds,
    lockedAgents: owners.lockedAgents,
    commandId: input.commandId,
    invalidState: (message) => new TaskExecutionCommandError("invalid_state", message),
  });
  const { repairRollover } = await import("./results/conversation-branch-rollover");
  for (const id of owners.selectedIds) {
    const task = owners.taskRows.find((row) => row.id === id);
    if (task?.executionPolicy.retention === "conversation") await repairRollover(tx, id);
  }
  await markChanged(tx, owners);
  // Retained input owns an ordinary dormant wake; clearing pause only makes
  // that demand eligible for the runtime's fresh admission pass.
  await requestDispatch(tx, owners.runtimeIds);
  return {
    taskId: input.taskId,
    paused: false,
    affectedTaskIds: owners.selectedIds,
    effectIds,
    replayed: false,
    captureWaiters: [],
  };
}

/** Called only with exact authoritative exit/absence evidence under the process-owner locks. */
export async function settlePauseStopProofInTransaction(
  tx: Tx,
  identity: TaskPauseProcessIdentity,
  proof: { kind: "exited" | "stopped" | "absent"; id: string },
): Promise<TaskPausePostcommitWork> {
  const work = emptyWork();
  if (!identity.resumeOwnerId) return work;
  const [owner] = await tx
    .select()
    .from(taskAgentResumeOwners)
    .where(eq(taskAgentResumeOwners.id, identity.resumeOwnerId))
    .for("update");
  if (
    !owner ||
    owner.agentId !== identity.agentId ||
    owner.runtimeId !== identity.runtimeId ||
    owner.predecessorExecutionGeneration !== identity.executionGeneration ||
    owner.predecessorSpawnIncarnationId !== identity.spawnIncarnationId
  )
    return work;
  await tx
    .update(taskAgentResumeOwners)
    .set({ stopProvenAt: new Date(), stopProofId: proof.id })
    .where(eq(taskAgentResumeOwners.id, owner.id));
  if (owner.state === "admitted") {
    const repair = await tx
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, owner.taskId),
          sql`${taskEffects.payload}->'taskPauseResume'->>'resumeOwnerId'=${owner.id}`,
          inArray(taskEffects.state, [...active]),
        ),
      );
    if (repair.length) {
      await tx
        .update(taskEffects)
        .set({ availableAt: new Date(), retryNotBefore: null })
        .where(
          inArray(
            taskEffects.id,
            repair.map((e) => e.id),
          ),
        );
      work.effectIds = repair.map((e) => e.id);
      wakeDueWorkJobs(["socket-free-effects"]);
    }
  }
  work.taskIds = [owner.taskId];
  work.runtimeIds = [owner.runtimeId];
  await declareTaskEntitySources(tx, owner.taskId, ["task_agent_resume_owners"]);
  return work;
}

async function transferUnsentInputs(
  tx: Tx,
  owner: typeof taskAgentResumeOwners.$inferSelect,
  successor: string,
  successorGeneration: number,
) {
  const inputs = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.agentId, String(owner.agentId)),
        eq(taskEffects.runtimeId, owner.runtimeId),
        eq(taskEffects.executionGeneration, owner.predecessorExecutionGeneration),
        eq(taskEffects.effectKind, "runtime_input"),
        inArray(taskEffects.state, ["pending", "leased"]),
        isNull(taskEffects.dispatchedAt),
        sql`${taskEffects.spawnIncarnationId} IS NOT DISTINCT FROM ${owner.predecessorSpawnIncarnationId}`,
      ),
    )
    .for("update");
  const armedIds: string[] = [];
  for (const input of inputs) {
    const [source] = await tx.select().from(taskStates).where(eq(taskStates.taskId, input.taskId));
    if (!source || source.phase === "closed") continue;
    const payload = EFFECT_INTENT_SPECS.runtime_input.payloadSchema.parse(input.payload);
    const armed = await armOriginKeyEffects(
      tx,
      {
        taskId: input.taskId,
        originCycle: source.cycle,
        originKey: stableTaskEffectOriginKey("task_pause_input", `${owner.id}:${input.id}`),
      },
      preallocateEffectIntents([
        {
          kind: "runtime_input",
          target: String(owner.agentId),
          payload,
          runtimeOwner: {
            runtimeId: owner.runtimeId,
            agentId: String(owner.agentId),
            executionGeneration: successorGeneration,
            spawnIncarnationId: successor,
          },
        },
      ]),
    );
    armedIds.push(...armed.map((e) => e.id));
    await tx
      .update(taskEffects)
      .set({
        state: "dead",
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: "Proved-unsent input transferred to exact resumed successor.",
        updatedAt: dbNow(),
      })
      .where(eq(taskEffects.id, input.id));
    await declareTaskEntitySources(tx, input.taskId, ["task_effects.runtime_input"]);
  }
  return armedIds;
}

/** Durable repair, not a postcommit raw respawn. Admission already owns this capacity. */
export async function reconcileAdmittedTaskResumeOwner(
  db: AppDb,
  resumeOwnerId: string,
): Promise<EffectHandlerResult> {
  const [hint] = await db
    .select()
    .from(taskAgentResumeOwners)
    .where(eq(taskAgentResumeOwners.id, resumeOwnerId));
  if (!hint) return { outcome: "succeeded" };
  for (let attempt = 0; attempt < 5; attempt++) {
    const emitted = new EmittedSystemInputs();
    const discovery = await discoverPauseOwners(db, hint.taskId);
    try {
      const result = await db.transaction(async (tx) => {
        const owners = await lockPauseOwners(tx, discovery);
        const boundary = productionTaskEntityMutationBoundary(db);
        const commit = await boundary.mutateBatchInTransaction(
          tx,
          owners.ownerTasks,
          async (ownerTx) => {
            const value = await (async () => {
              const tx = ownerTx;
              const [owner] = await tx
                .select()
                .from(taskAgentResumeOwners)
                .where(eq(taskAgentResumeOwners.id, resumeOwnerId))
                .for("update");
              if (!owner) return { outcome: "succeeded" as const, effectIds: [] };
              if (owner.state === "launching")
                return { outcome: "succeeded" as const, effectIds: [] };
              const agent = owners.lockedAgents.find((a) => a.id === owner.agentId);
              const state = owners.states.find((s) => s.taskId === owner.taskId);
              if (
                !agent ||
                !state ||
                state.phase === "closed" ||
                isRetiredStopReason(agent.stopReason) ||
                agent.executionGeneration !== owner.predecessorExecutionGeneration ||
                agent.turnIncarnationId !== owner.predecessorSpawnIncarnationId
              ) {
                await tx
                  .delete(taskAgentResumeOwners)
                  .where(eq(taskAgentResumeOwners.id, owner.id));
                await requestRuntimeSlotWake(tx, owner.runtimeId);
                return { outcome: "succeeded" as const, effectIds: [] };
              }
              if (
                owner.state !== "admitted" ||
                (await readTaskExecutionPaused(tx, {
                  taskId: owner.taskId,
                  agentId: owner.agentId,
                }))
              )
                return { outcome: "waiting" as const, reason: "Task is paused.", effectIds: [] };
              const task = owners.taskRows.find((t) => t.id === owner.taskId);
              const [project] = task
                ? await tx
                    .select({ autoResumeOnQuota: projects.autoResumeOnQuota })
                    .from(projects)
                    .where(eq(projects.id, task.projectId))
                : [];
              const refusal = automaticRecoveryRefusal(
                agent,
                new Date(),
                project?.autoResumeOnQuota ?? false,
              );
              if (refusal)
                return {
                  outcome: "waiting" as const,
                  reason: `Resume retains execution gate: ${refusal}.`,
                  effectIds: [],
                };
              const proof =
                owner.stopProvenAt && owner.stopProofId
                  ? { at: owner.stopProvenAt, id: owner.stopProofId }
                  : await exactAbsenceProof(tx, agent);
              if (!proof)
                return {
                  outcome: "waiting" as const,
                  reason: "Waiting for exact predecessor stop proof.",
                  effectIds: [],
                };
              if (!owner.stopProvenAt)
                await tx
                  .update(taskAgentResumeOwners)
                  .set({ stopProvenAt: proof.at, stopProofId: proof.id })
                  .where(eq(taskAgentResumeOwners.id, owner.id));
              const started =
                agent.lastSpawnAt !== null || (await agentIncarnationStarted(tx, agent));
              const mode = started ? "continue" : owner.mode;
              // The admitted owner still identifies the stopped predecessor here.
              // Prepare its retained checkout before rotating the incarnation; the
              // successor's mark/send checks consume the generation-bound proof.
              let parked: Awaited<ReturnType<typeof legacyParkedResume>>;
              if (mode === "continue" && task && !proof.id.startsWith("unsent:")) {
                try {
                  parked = await legacyParkedResume(tx, task, agent, owner.runtimeId, true);
                } catch (error) {
                  if (!(error instanceof TaskRepositoryUnavailable)) throw error;
                  parked = null;
                }
              }
              if (parked === null)
                return {
                  outcome: "waiting" as const,
                  reason:
                    "Parked checkout cannot start: its original repository or execution could not be verified.",
                  effectIds: [],
                };
              const successor = crypto.randomUUID();
              const successorGeneration =
                mode === "continue" ? agent.executionGeneration + 1 : agent.executionGeneration;
              const fact = await appendAndProjectAgentLifecycle(tx, {
                taskId: agent.taskId,
                agentId: agent.id,
                previousLifecycleEventId: agent.lastLifecycleEventId,
                dedupeKey: `pause-successor:${owner.id}:${owner.admittedCommandId}`,
                source: "user",
                subjectAlreadyLocked: true,
                payload: {
                  type: "AgentLifecycleSpawnRequested",
                  agentId: agent.id,
                  runtimeId: owner.runtimeId,
                  executionGeneration: successorGeneration,
                  spawnIncarnationId: successor,
                  replacesStoppedIncarnationId:
                    successorGeneration === owner.predecessorExecutionGeneration
                      ? (owner.predecessorSpawnIncarnationId ?? undefined)
                      : undefined,
                },
              });
              if (!fact.applied) throw new Error("Resume successor lifecycle admission failed.");
              const accepted =
                mode === "rearm" && owner.acceptedLaunch
                  ? spawnPayload.safeParse(acceptedLaunchIntent(owner.acceptedLaunch))
                  : null;
              if (
                mode === "rearm" &&
                owner.acceptedLaunch &&
                (owner.acceptedLaunch.firstStart === true ||
                  "firstStartRecovery" in owner.acceptedLaunch ||
                  "firstStartProvisionEffectId" in owner.acceptedLaunch) &&
                !accepted?.success
              )
                throw new Error("Invalid frozen first-start Resume intent.");
              const payload = spawnPayload.parse({
                ...(accepted?.success ? accepted.data : {}),
                requestId: newWireCommandId(),
                restartBudget: automaticRestartBudget(agent),
                ...(mode === "continue" ? { firstStart: false } : {}),
              });
              const armed = await armLifecycleEffects(
                tx,
                { taskId: agent.taskId, lifecycleEventId: fact.event.id, originCycle: state.cycle },
                preallocateEffectIntents([
                  {
                    kind: "runtime_spawn",
                    target: String(agent.id),
                    payload,
                    runtimeOwner: {
                      runtimeId: owner.runtimeId,
                      agentId: String(agent.id),
                      executionGeneration: successorGeneration,
                      spawnIncarnationId: successor,
                    },
                  },
                ]),
              );
              const launch = armed[0];
              if (!launch) throw new Error("Resume launch effect missing.");
              await tx
                .update(taskEffects)
                .set({
                  demandAt: sql`(SELECT demand_at FROM task_agent_resume_owners WHERE id=${owner.id})`,
                  demandOrderId: sql`(SELECT demand_order_id FROM task_agent_resume_owners WHERE id=${owner.id})`,
                })
                .where(eq(taskEffects.id, launch.id));
              await tx
                .update(taskAgentResumeOwners)
                .set({
                  state: "launching",
                  mode,
                  successorExecutionGeneration: successorGeneration,
                  successorSpawnIncarnationId: successor,
                  launchEffectId: launch.id,
                  stopProvenAt: proof.at,
                  stopProofId: proof.id,
                })
                .where(eq(taskAgentResumeOwners.id, owner.id));
              await tx
                .update(agents)
                .set({
                  intentionalStopAt: null,
                  stopReason: null,
                  shutdownRequestedAt: null,
                  dreamingRequestedAt: null,
                  dreamingQueuedAt: null,
                  ...(parked ? { executionRepo: parked } : {}),
                })
                .where(eq(agents.id, agent.id));
              if (successorGeneration !== owner.predecessorExecutionGeneration) {
                const boundPasses = await tx
                  .select()
                  .from(validations)
                  .where(
                    and(
                      eq(validations.validatorAgentId, agent.id),
                      eq(
                        validations.validatorExecutionGeneration,
                        owner.predecessorExecutionGeneration,
                      ),
                      eq(validations.status, "running"),
                    ),
                  )
                  .for("update");
                if (
                  boundPasses.length > 1 ||
                  boundPasses.some((pass) => !owners.ownerTasks.includes(pass.taskId))
                )
                  throw new PauseOwnersChanged();
                for (const pass of boundPasses) {
                  const rebound = await tx
                    .update(validations)
                    .set({ validatorExecutionGeneration: successorGeneration })
                    .where(
                      and(
                        eq(validations.id, pass.id),
                        eq(validations.taskId, pass.taskId),
                        eq(validations.roundId, pass.roundId ?? ""),
                        eq(validations.validatorAgentId, agent.id),
                        eq(
                          validations.validatorExecutionGeneration,
                          owner.predecessorExecutionGeneration,
                        ),
                        eq(validations.status, "running"),
                      ),
                    )
                    .returning({ id: validations.id });
                  if (rebound.length !== 1) throw new PauseOwnersChanged();
                  await declareTaskEntitySources(tx, pass.taskId, ["validations"]);
                }
              }
              await rearmStaleClaimsInTransaction(tx, {
                id: agent.id,
                runtimeId: owner.runtimeId,
                turnIncarnationId: successor,
              });
              if (mode === "continue" && owner.continueInputEnqueuedAt === null) {
                const inserted = await insertPendingAgentInput(
                  tx,
                  {
                    id: ulid(),
                    taskId: agent.taskId,
                    targetAgentId: agent.id,
                    payload:
                      task?.kind === "goal" && agent.wireName === "coordinator"
                        ? GOALIE_RESUME_CONTINUE_NUDGE
                        : RESUME_CONTINUE_NUDGE,
                    kind: "resume_continue_nudge",
                    notificationId: owner.continueNotificationId,
                  },
                  { emit: { kind: "resume_continue_nudge" } },
                  { ignoreConflict: true, taskResumeOwnerId: owner.id },
                );
                emitted.add(inserted.event);
                await tx
                  .update(taskAgentResumeOwners)
                  .set({ continueInputEnqueuedAt: new Date() })
                  .where(eq(taskAgentResumeOwners.id, owner.id));
              }
              const inputIds = await transferUnsentInputs(
                tx,
                owner,
                successor,
                successorGeneration,
              );
              await markChanged(tx, owners);
              return { outcome: "succeeded" as const, effectIds: [launch.id, ...inputIds] };
            })();
            return { value, targets: owners.ownerTasks.map((taskId) => ({ taskId, sources: [] })) };
          },
        );
        boundary.publishAfterCommit(
          tx,
          commit,
          owners.ownerTasks,
          "task-execution-resume-launch",
          async () => {
            /* Entity frames are the complete publication. */
          },
        );
        return commit.value;
      });
      await emitted.publish(db);
      if (result.effectIds.length)
        await runEffectSweep(db, {
          kinds: NORMAL_RUNTIME_EFFECT_KINDS,
          effectIds: result.effectIds,
          limit: result.effectIds.length,
        });
      return result.outcome === "waiting"
        ? { outcome: "waiting", reason: result.reason }
        : { outcome: "succeeded" };
    } catch (error) {
      if (error instanceof PauseOwnersChanged && attempt < 4) continue;
      throw error;
    }
  }
  return { outcome: "waiting", reason: "Resume owner set changed." };
}

/** Runtime calls this after projecting exact successor reality, never after a mere ACK. */
export async function settleTaskResumeLaunchInTransaction(
  tx: Tx,
  identity: Omit<TaskPauseProcessIdentity, "resumeOwnerId" | "cancelledForkRootAttemptId">,
  outcome: "spawned" | "permanent_failure",
): Promise<TaskPausePostcommitWork> {
  const [owner] = await tx
    .select()
    .from(taskAgentResumeOwners)
    .where(
      and(
        eq(taskAgentResumeOwners.agentId, identity.agentId),
        eq(taskAgentResumeOwners.runtimeId, identity.runtimeId),
        eq(taskAgentResumeOwners.state, "launching"),
        eq(taskAgentResumeOwners.successorExecutionGeneration, identity.executionGeneration),
        eq(taskAgentResumeOwners.successorSpawnIncarnationId, identity.spawnIncarnationId),
      ),
    )
    .for("update");
  if (!owner) return emptyWork();
  await tx.delete(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, owner.id));
  if (outcome === "permanent_failure") await requestRuntimeSlotWake(tx, owner.runtimeId);
  await declareTaskEntitySources(tx, owner.taskId, ["task_agent_resume_owners", "agents.status"]);
  return { taskIds: [owner.taskId], runtimeIds: [owner.runtimeId], effectIds: [] };
}
