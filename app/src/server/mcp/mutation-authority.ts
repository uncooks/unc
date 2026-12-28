import { mcpToolBlockedByPause } from "./pause-gate";
import {
  assertMcpExecutionUnpaused,
  assertMcpPauseOwnerSetHeld,
  lockMcpPauseTaskOwners,
  McpPauseScopeChangedError,
  withMcpPauseScopeRetry,
} from "./pause-authority";
import {
  ValidationCancellationConflictError,
  reviewExitOwnerPrelock,
} from "@/server/engine/validation-rounds";
import { lockMemoryStageOwnerGroups } from "@/server/engine/memory/stage-store";
import { taskCardSelect } from "@/server/engine/task-views";
import { materializeSelectedTaskEntity } from "@/server/task-state/card-projection";
import { seedCommittedTaskCard } from "@/server/engine/user-signals";
import {
  OwnerContext,
  lockTaskPolicyOwners,
  lockAgentOwner,
} from "@/server/task-state/owner-context";
import { seedTaskOwnerForPublication } from "@/server/task-state/entity-publication";
import {
  lockNormalTaskCreation,
  NormalWorkPreparationChangedError,
} from "@/server/db/normal-work-authority";
import { withDeferredSpawnScope } from "@/server/task-state/effects/deferred-dispatch";
import { withOutboxRetryBoundary } from "@/server/integrations/outbound/errors";
import {
  resolveMemoryWriteDestination,
  MemoryRoutingChangedError,
} from "@/server/engine/memory/stage-context";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { disableTransactionJit } from "@/server/db/jit";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { planGateError } from "@/server/mcp/plan-gate";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { Pool } from "pg";
import type { AppDb } from "@/server/db/client";
import { agents, taskStates, tasks } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import {
  LOCK_TIMEOUT_CONTENTION_RETRY,
  withDbRetry,
  withTaskTerminalLeaseRetry,
} from "@/server/db/retry";
import { lockCanvasTasksInTransaction } from "@/server/integrations/slack/canvas-lock";
import { withDeferredSpawnDispatch } from "@/server/engine/spawn-repair";
import { withResultInputInvalidationDrain } from "@/server/engine/results/input-invalidation-intents";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";
import { lockProjectRow } from "@/server/engine/project-row-lock";

/**
 * The complete inventory of MCP tools whose production path can create or
 * change durable state. Runtime JWT calls to these tools enter through the
 * transaction fence below. Client-MCP/PAT calls keep their existing DB-only
 * behavior except for the runtime-I/O family, whose two phases fence every
 * authentication source.
 */
export const RUNTIME_BACKED_MCP_MUTATION_TOOLS = [
  "add_worker",
  "answer_question",
  "ask_agent",
  "ask_child",
  "ask_user",
  "assign",
  "cancel_child",
  "cancel_task",
  "accept",
  "complete_todo",
  "create_loop",
  "create_document",
  "create_document_kind",
  "create_child",
  "create_memory_kind",
  "create_model_compaction",
  "create_prompt_rule",
  "create_role",
  "create_task",
  "create_task_label",
  "create_todo",
  "create_workflow",
  "delete_document_kind",
  "delete_memory",
  "delete_memory_kind",
  "delete_model_compaction",
  "delete_prompt_rule",
  "delete_role",
  "delete_task_label",
  "delete_workflow",
  "fill_task_details",
  "finish_assignment",
  "finding_decision",
  "fork_agent",
  "get_todo",
  "patch_memory",
  "post_to_channel",
  "present_file",
  "present_wireframe",
  "promote_task_to_backlog",
  "raise_blocker",
  "reorder_prompt_rules",
  "resolve_blocker",
  "restore_role",
  "restore_workflow",
  "repair_memory_conflict",
  "request_changes",
  "request_document_access",
  "request_channel_attachment",
  "request_validation",
  "run_dev_server",
  "save_memory",
  "set_progress",
  "set_task_progress",
  "set_project_description",
  "stop_agent",
  "stop_dev_server",
  "submit_plan",
  "submit_result",
  "report_finding",
  "update_finding",
  "complete_validation",
  "update_document",
  "update_document_kind",
  "update_child",
  "update_memory",
  "update_memory_kind",
  "update_model_compaction",
  "update_model_policy",
  "update_prompt_rule",
  "update_role",
  "update_task",
  "update_task_label",
  "update_loop",
  "update_workflow",
] as const;

export type RuntimeBackedMcpMutationTool = (typeof RUNTIME_BACKED_MCP_MUTATION_TOOLS)[number];

/** Result submission performs bounded runtime/provider I/O between two short DB fences. */
export const RUNTIME_RESULT_MCP_MUTATION_TOOLS = [
  "submit_result",
] as const satisfies readonly RuntimeBackedMcpMutationTool[];
export type RuntimeResultMcpMutationTool = (typeof RUNTIME_RESULT_MCP_MUTATION_TOOLS)[number];

export const RUNTIME_MCP_MEMORY_MUTATION_TOOLS = [
  "patch_memory",
  "save_memory",
  "update_memory",
] as const satisfies readonly RuntimeBackedMcpMutationTool[];

export type RuntimeMcpMemoryMutationTool = (typeof RUNTIME_MCP_MEMORY_MUTATION_TOOLS)[number];

export interface RuntimeMcpMemoryPreparation<T> {
  value: T;
}

/**
 * Mutations whose handler owns a runtime command, a waiter, or a provider
 * round trip. Their I/O must run between two short exact-generation
 * authorization transactions. The document writers are here for the Canvas
 * case only: against a native document they take the plain mutation fence.
 * `accept` is here for Result attempts only: the goal-child writer freeze stops
 * the child coordinator and waits for its exit, and the lineage checks probe
 * the goalie worktree. Plan acceptance takes the plain mutation fence.
 */
export const RUNTIME_IO_MCP_MUTATION_TOOLS = [
  "accept",
  "diff_document",
  "present_file",
  "present_wireframe",
  "read",
  "run_dev_server",
  "stop_dev_server",
  "update_document",
] as const satisfies readonly (RuntimeBackedMcpMutationTool | "read" | "diff_document")[];

export type RuntimeIoMcpMutationTool = (typeof RUNTIME_IO_MCP_MUTATION_TOOLS)[number];

/** Exact execution authority captured while phase 1 holds the agent row lock. */
export interface RuntimeMcpIoAuthoritySnapshot {
  agentId: number;
  taskId: string;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  worktreePath: string;
  devServerId: string | null;
  devServerUrl: string | null;
}

export interface RuntimeMcpIoPhase2Expectation {
  /** The new dev-server identity minted by run_dev_server before dispatch. */
  startedDevServerId?: string;
}

export type SetRuntimeMcpIoPhase2Expectation = (expectation: RuntimeMcpIoPhase2Expectation) => void;

const runtimeIoMutationTools = new Set<string>(RUNTIME_IO_MCP_MUTATION_TOOLS);

/** Read-only tools still write poll-guardrail episode state before execution. */
export const RUNTIME_BACKED_MCP_READ_ONLY_TOOLS = [
  "get_agent",
  "diff_document",
  "get_memory",
  "get_models",
  "get_model_policy",
  "get_project",
  "get_role",
  "get_loop",
  "list_agents",
  "list_document_kinds",
  "list_documents",
  "list_linked_dev_targets",
  "list_memory_kinds",
  "list_memory_projects",
  "list_participants",
  "list_prompt_rules",
  "list_task_labels",
  "list_channels",
  "list_roles",
  "list_tasks",
  "list_loop_options",
  "list_loops",
  "list_todos",
  "list_workflows",
  "memory_changelog",
  "memory_search",
  "read",
  "read_channel",
  "uncover_read",
  "uncover_search",
] as const;

/** External service mutations use normal MCP call admission. */
export const RUNTIME_BACKED_MCP_EXTERNAL_WRITE_TOOLS = [
  "uncover_create_post",
  "uncover_create_topic",
  "uncover_feedback",
  "uncover_propose",
] as const;

export type RuntimeBackedMcpReadOnlyTool = (typeof RUNTIME_BACKED_MCP_READ_ONLY_TOOLS)[number];
export type RuntimeBackedMcpTool =
  | RuntimeBackedMcpMutationTool
  | RuntimeBackedMcpReadOnlyTool
  | (typeof RUNTIME_BACKED_MCP_EXTERNAL_WRITE_TOOLS)[number];

export const RUNTIME_BACKED_MCP_TOOLS: readonly RuntimeBackedMcpTool[] = [
  ...RUNTIME_BACKED_MCP_MUTATION_TOOLS,
  ...RUNTIME_BACKED_MCP_READ_ONLY_TOOLS,
  ...RUNTIME_BACKED_MCP_EXTERNAL_WRITE_TOOLS,
];
const memoryMutationTools = new Set<string>(RUNTIME_MCP_MEMORY_MUTATION_TOOLS);
const runtimeBackedTools = new Set<string>(RUNTIME_BACKED_MCP_TOOLS);

export function isRuntimeBackedMcpTool(toolName: string): toolName is RuntimeBackedMcpTool {
  return runtimeBackedTools.has(toolName);
}

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

/**
 * Rows a fenced tool body will lock that sit BEFORE the task row in the kernel
 * order, so the fence has to take them first.
 *
 * `runtimes` discovers the runtime rows whose capacity the body takes. The
 * fence runs it twice: once before the transaction to know what to lock, and
 * once more after the task rows are held to prove the set did not move. Every
 * live writer locks an agent's task before the agent, so once the fence holds
 * every task the discovery reads, its second answer is final; a mismatch means
 * the placement moved between the two reads and the attempt is retried with the
 * fresh set rather than letting the body lock a runtime after the task row.
 *
 * `runtimeGates` discovers runtimes the body references without taking their
 * capacity. The fence shares their authority gate, which holds off deletion and
 * connection takeover until commit, and leaves the runtime row free for
 * heartbeats and other tasks' submissions. Discovery is proven like `runtimes`.
 *
 * `ownerTasks` names the other task rows that discovery reads (a child
 * submission's goal task, whose validators may be the candidates). They are
 * locked between the runtimes and the session task, the runtime, goal, child
 * order `prelockSubmissionValidators` and the kernel already use. Tools whose
 * discovery reads only their own task leave it out and hold no extra row.
 *
 * `canvasTasks` names the tasks whose Canvas advisory lock the body takes. A
 * direct write to a task-owned document takes its owner's Canvas lock, and
 * mirror editable conversion and task retention take that lock before the
 * task row. The fence reads them without a lock at the start of each attempt
 * and locks them first, before runtimes and task rows. A document's owner
 * changes only under the old owner's Canvas lock, so the read repeated after
 * the task rows are held is final; a task missing from the held set retries.
 */
export interface RuntimeMcpMutationPrelock {
  canvasTasks?: (db: AppDbOrTx) => Promise<readonly string[]>;
  runtimes?: (db: AppDbOrTx) => Promise<readonly string[]>;
  runtimeGates?: (db: AppDbOrTx) => Promise<readonly string[]>;
  ownerTasks?: (db: AppDbOrTx) => Promise<readonly string[]>;
  /** Goal owner groups lock after capacity and before the session task. */
  ownerGroups?: (db: AppDbOrTx) => Promise<void>;
  /** Validator agents a Result validation cancellation in the body would lock. */
  validatorAgents?: (db: AppDbOrTx) => Promise<readonly number[]>;
}

function mergePrelocks(
  left: RuntimeMcpMutationPrelock | undefined,
  right: RuntimeMcpMutationPrelock,
): RuntimeMcpMutationPrelock {
  if (!left) return right;
  const union = <K>(
    a?: (db: AppDbOrTx) => Promise<readonly K[]>,
    b?: (db: AppDbOrTx) => Promise<readonly K[]>,
  ) =>
    a && b ? async (db: AppDbOrTx) => [...new Set([...(await a(db)), ...(await b(db))])] : (a ?? b);
  return {
    ownerGroups: async (db) => {
      await left.ownerGroups?.(db);
      await right.ownerGroups?.(db);
    },
    canvasTasks: union(left.canvasTasks, right.canvasTasks),
    runtimes: union(left.runtimes, right.runtimes),
    runtimeGates: union(left.runtimeGates, right.runtimeGates),
    ownerTasks: union(left.ownerTasks, right.ownerTasks),
    validatorAgents: union(left.validatorAgents, right.validatorAgents),
  };
}

export interface RuntimeMcpMutationFenceOptions {
  /** Opt in only for DB-only mutation bodies; publication and dispatch remain outside retry. */
  retryTerminalLease?: boolean;
  /** Authority rows (link/member) precede task locks. No provider I/O or mutations. */
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  prelock?: RuntimeMcpMutationPrelock;
  /**
   * Lock the session project (and the normal-work batch) before the session
   * task, for a body that locks the project and then task rows, as
   * `mutateProjectQuotaPolicy` does.
   */
  projectLock?: "no key update";
  /** Runs against the root DB only after the fenced owner transaction commits. */
  postCommit?: (db: AppDb) => Promise<void>;
}

/**
 * One short fenced transaction inside a phased tool body. Under the runtime
 * fence it runs as `withRuntimeMcpMutationFence`; on the direct/PGlite path it
 * calls the body on the root handle.
 */
export type FencedMutation = <U>(
  fn: (toolDb: AppDb) => Promise<U>,
  options?: RuntimeMcpMutationFenceOptions,
) => Promise<U>;

/** The direct-call fence: the body runs on `db` with no execution-generation check. */
export function unfencedMutation(db: AppDb): FencedMutation {
  return async (body, options) => {
    const committed = await body(db);
    await options?.postCommit?.(db);
    return committed;
  };
}

/** The runtimes one fence attempt locks before its task rows, sorted. */
interface FenceRuntimeSet {
  /** Gate and capacity row. */
  capacity: readonly string[];
  /** Gate only. May overlap `capacity`. */
  gates: readonly string[];
}

/**
 * Discovery named a runtime, owner task or Canvas task the attempt did not lock
 * first; retry with the new runtime set. Owner and Canvas tasks are discovered
 * again on every attempt.
 */
export class McpFencePrelockStaleError extends Error {
  constructor(readonly runtimes: FenceRuntimeSet) {
    super("prelocked rows changed while locking");
    this.name = "McpFencePrelockStaleError";
  }
}

const PRELOCK_ATTEMPTS = 3;

function sortedUnique(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

async function discoverFenceRuntimes(
  prelock: RuntimeMcpMutationPrelock | undefined,
  db: AppDbOrTx,
): Promise<FenceRuntimeSet> {
  return {
    capacity: sortedUnique((await prelock?.runtimes?.(db)) ?? []),
    gates: sortedUnique((await prelock?.runtimeGates?.(db)) ?? []),
  };
}

async function runWithLockedRuntimeMcpExecutionGeneration<T>(
  rawTx: Tx,
  session: ResolvedMcpSession,
  mutate: (tx: AppDb) => Promise<T>,
  gatedTool?: string,
  prelocked?: { prelock: RuntimeMcpMutationPrelock; runtimes: FenceRuntimeSet },
  projectLock?: "share" | "no key update",
  beforeTaskLock?: (tx: Tx) => Promise<void>,
): Promise<T> {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle's $client marker.
  const tx = rawTx as unknown as AppDb;
  let heldPauseTasks: readonly string[] = [];
  const pauseGated = gatedTool !== undefined && mcpToolBlockedByPause(gatedTool);
  let heldOwnerTasks = new Set<string>();
  let heldCanvasTasks = new Set<string>();
  let heldValidatorAgents = new Set<number>();
  let sessionTaskValidatorAgents: number[] = [];
  const heldGates = sortedUnique(
    prelocked ? [...prelocked.runtimes.capacity, ...prelocked.runtimes.gates] : [],
  );
  if (prelocked) {
    const canvasTasks = sortedUnique((await prelocked.prelock.canvasTasks?.(rawTx)) ?? []);
    await lockCanvasTasksInTransaction(rawTx, canvasTasks);
    heldCanvasTasks = new Set(canvasTasks);
    await lockRuntimeAuthorityGates(rawTx, heldGates);
    if (heldGates.length > 0) await disableTransactionJit(rawTx);
    for (const runtimeId of prelocked.runtimes.capacity)
      await lockRuntimeCapacity(rawTx, runtimeId);
  }
  // Project before any task row: quota policy holds the project and then
  // waits on task rows, so a body reading project settings under the task
  // lock would close a cycle with it.
  if (projectLock) {
    // A nonempty gate prefix installs a lock timeout. Move project contention
    // to the existing fresh-transaction retry only for those attempts.
    const nonWaiting = heldGates.length > 0 ? true : undefined;
    // The normal-work batch takes the final mode: a held SHARE upgraded below
    // would deadlock two writers of one project.
    if (projectLock === "no key update")
      await lockNormalTaskCreation(rawTx, session.projectId, {
        projectRowLock: projectLock,
        nonWaiting,
      });
    await lockProjectRow(rawTx, session.projectId, projectLock, nonWaiting ? { nonWaiting } : {});
  }
  // Global order: Canvas/runtime authority → link/member authority → task rows.
  // Member removal takes its runtime prefix and membership lock before owner tasks.
  await beforeTaskLock?.(rawTx);
  if (prelocked) {
    await prelocked.prelock.ownerGroups?.(rawTx);
    const ownerTasks = prelocked.prelock.ownerTasks
      ? sortedUnique(await prelocked.prelock.ownerTasks(rawTx)).filter(
          (taskId) => taskId !== session.taskId,
        )
      : [];
    if (pauseGated) {
      heldPauseTasks = await lockMcpPauseTaskOwners(rawTx, session, ownerTasks, {
        recheck: false,
        deferSingleTaskLocks: true,
      });
    } else if (ownerTasks.length > 0) {
      await rawTx
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.id, ownerTasks))
        .orderBy(...parentFirstTaskOrder)
        .for(TASK_ROW_LOCK);
    }
    heldOwnerTasks = new Set(ownerTasks);
    // Validators follow their owner tasks. A cross-task pause fence already
    // holds the complete policy task group; other bookkeeping fences acquire
    // foreign validator owners before the session task, then local agents.
    const validatorAgents = prelocked.prelock.validatorAgents
      ? [...new Set(await prelocked.prelock.validatorAgents(rawTx))]
          .filter((agentId) => agentId !== session.agentId)
          .sort((left, right) => left - right)
      : [];
    const validatorTasks =
      validatorAgents.length === 0
        ? []
        : await rawTx
            .select({ id: agents.id, taskId: agents.taskId })
            .from(agents)
            .where(inArray(agents.id, validatorAgents));
    const sessionTaskAgents = new Set(
      validatorTasks.flatMap((agent) => (agent.taskId === session.taskId ? [agent.id] : [])),
    );
    const otherTaskValidatorAgents = validatorAgents.filter(
      (agentId) => !sessionTaskAgents.has(agentId),
    );
    sessionTaskValidatorAgents = validatorAgents.filter((agentId) =>
      sessionTaskAgents.has(agentId),
    );
    if (otherTaskValidatorAgents.length > 0) {
      await rawTx
        .select({ id: agents.id })
        .from(agents)
        .where(inArray(agents.id, otherTaskValidatorAgents))
        .orderBy(agents.id)
        .for("update");
    }
    heldValidatorAgents = new Set(validatorAgents);
  }
  if (pauseGated && !prelocked) {
    heldPauseTasks = await lockMcpPauseTaskOwners(rawTx, session, [], {
      recheck: false,
      deferSingleTaskLocks: true,
    });
  }
  const owners = OwnerContext.open(rawTx);
  const lockedTask = await lockTaskPolicyOwners(rawTx, owners, session.taskId, session.projectId);
  if (!lockedTask)
    throw new McpToolError(`Task ${session.taskId} has no policy owner in the session project`);
  const { task, state } = lockedTask;
  if (pauseGated && state.phase === "assess" && state.assessMode === "dormant") {
    throw new McpToolError(
      `Task ${session.taskId} refuses agent mutations (phase: ${state.phase}, assess mode: ${state.assessMode})`,
    );
  }
  const gateError = gatedTool
    ? planGateError(gatedTool, { ...task, ...state, childParent: session.childParent })
    : null;
  if (gateError) throw new McpToolError(gateError);
  seedTaskOwnerForPublication(rawTx, task.id, {
    projectId: task.projectId,
    accountId: session.accountId,
  });
  if (sessionTaskValidatorAgents.length > 0) {
    await rawTx
      .select({ id: agents.id })
      .from(agents)
      .where(inArray(agents.id, sessionTaskValidatorAgents))
      .orderBy(agents.id)
      .for("update");
  }
  const runtimeId = session.agentRuntimeId;
  const owner = await lockAgentOwner(rawTx, owners, session.agentId, "update");
  if (!owner) throw new McpToolError(`Agent ${session.agentId} has no execution owner`);
  if (owner.taskId !== session.taskId)
    throw new McpToolError(
      `Agent ${session.agentId} does not belong to session task ${session.taskId}`,
    );
  if (session.source === "runtime" && owner.runtimeId !== runtimeId)
    throw new McpToolError(
      `Agent ${session.agentId} runtime changed (expected: ${runtimeId ?? "none"}, current: ${owner.runtimeId ?? "none"})`,
    );
  if (session.source === "runtime" && owner.executionGeneration !== session.executionGeneration)
    throw new McpToolError(
      `Agent ${session.agentId} generation changed (expected: ${session.executionGeneration}, current: ${owner.executionGeneration})`,
    );

  if (prelocked) {
    // Every task the discovery reads is now held, so this answer is final.
    const current = await discoverFenceRuntimes(prelocked.prelock, rawTx);
    if (
      current.capacity.some((id) => !prelocked.runtimes.capacity.includes(id)) ||
      current.gates.some((id) => !heldGates.includes(id))
    )
      throw new McpFencePrelockStaleError(current);
    if (prelocked.prelock.canvasTasks) {
      const currentCanvas = await prelocked.prelock.canvasTasks(rawTx);
      if (currentCanvas.some((taskId) => !heldCanvasTasks.has(taskId))) {
        throw new McpFencePrelockStaleError(current);
      }
    }
    // An owner task discovered only now (a validation round that started
    // between discovery and lock) would be locked after the session task.
    // Retry; the next attempt discovers and locks it first.
    if (prelocked.prelock.ownerTasks) {
      const currentOwners = (await prelocked.prelock.ownerTasks(rawTx)).filter(
        (taskId) => taskId !== session.taskId,
      );
      if (currentOwners.some((taskId) => !heldOwnerTasks.has(taskId))) {
        throw new McpFencePrelockStaleError(current);
      }
    }
    // A validator assigned between discovery and the session-task lock would
    // be locked after it by the body's cancellation. Retry and lock it first.
    if (prelocked.prelock.validatorAgents) {
      const currentAgents = (await prelocked.prelock.validatorAgents(rawTx)).filter(
        (agentId) => agentId !== session.agentId,
      );
      if (currentAgents.some((agentId) => !heldValidatorAgents.has(agentId))) {
        throw new McpFencePrelockStaleError(current);
      }
    }
  }

  if (pauseGated) await assertMcpPauseOwnerSetHeld(rawTx, session, heldPauseTasks);
  if (gatedTool) await assertMcpExecutionUnpaused(rawTx, session, gatedTool);
  return mutate(tx);
}

async function withRuntimeMcpExecutionGenerationFence<T>(
  db: AppDb,
  session: ResolvedMcpSession,
  mutate: (tx: AppDb) => Promise<T>,
  gatedTool?: string,
  options: RuntimeMcpMutationFenceOptions = {},
  projectLock?: "share" | "no key update",
  lockNonRuntimeMemory = false,
): Promise<T> {
  return withOutboxRetryBoundary(async () => {
    if (session.source !== "runtime" && !lockNonRuntimeMemory) {
      if (gatedTool) await assertMcpExecutionUnpaused(db, session, gatedTool);
      return mutate(db);
    }

    // PGlite has one backend behind one exclusive JS mutex. Holding its outer
    // transaction while a mutation schedules a follow-up DB write deadlocks that
    // single backend, and there is no second session capable of the takeover race
    // this fence addresses. Production and the real-Postgres concurrency lane use
    // node-postgres Pool-backed handles and always take the lock path below.
    if (!(db.$client instanceof Pool)) {
      if (gatedTool) await assertMcpExecutionUnpaused(db, session, gatedTool);
      return mutate(db);
    }

    const prelock = options.prelock;
    let runtimes = await discoverFenceRuntimes(prelock, db);
    for (let attempt = 1; ; attempt += 1) {
      try {
        // Spawn claims the body arms are queued and run only after the commit,
        // on the root handle: the fence holds the task row, and converting a
        // claim takes `runtimes FOR NO KEY UPDATE`, which must never follow a task lock.
        // UI/task publications from helpers whose own transaction is a savepoint
        // here wait in the same scope and go out after the commit.
        // The scope sits inside the retry, so each database attempt has its own
        // queue and a rolled-back attempt (deadlock retry, stale prelock)
        // dispatches and publishes nothing.
        // Result input invalidation intents armed by the body drain after the
        // commit for the same reason: each one locks the tasks it invalidates.
        return await withDbRetry(
          () =>
            withResultInputInvalidationDrain(db, () =>
              withDeferredSpawnDispatch(db, () =>
                (() => {
                  const transact = () =>
                    db.transaction(async (rawTx) => {
                      return runWithLockedRuntimeMcpExecutionGeneration(
                        rawTx,
                        session,
                        mutate,
                        gatedTool,
                        prelock ? { prelock, runtimes } : undefined,
                        projectLock,
                        options.beforeTaskLock,
                      );
                    });
                  return options.retryTerminalLease
                    ? withTaskTerminalLeaseRetry(db, () => withDeferredSpawnScope(transact))
                    : transact();
                })(),
              ),
            ),
          { extraRetryableCodes: new Set(["55P03"]), ...LOCK_TIMEOUT_CONTENTION_RETRY },
        );
      } catch (error) {
        const cancellationConflict = error instanceof ValidationCancellationConflictError;
        const pauseScopeChanged = error instanceof McpPauseScopeChangedError;
        const preparationChanged = error instanceof NormalWorkPreparationChangedError;
        if (
          !(error instanceof McpFencePrelockStaleError) &&
          !cancellationConflict &&
          !pauseScopeChanged &&
          !preparationChanged
        )
          throw error;
        if (attempt >= PRELOCK_ATTEMPTS) {
          if (cancellationConflict) throw error;
          if (preparationChanged) throw new McpToolError("cited refs changed; retry");
          throw new McpToolError(
            `Runtime placement or document owner changed during ${PRELOCK_ATTEMPTS} lock attempts; retry`,
          );
        }
        const fresh =
          cancellationConflict || pauseScopeChanged || preparationChanged
            ? await discoverFenceRuntimes(prelock, db)
            : error.runtimes;
        runtimes = {
          capacity: sortedUnique([...runtimes.capacity, ...fresh.capacity]),
          gates: sortedUnique([...runtimes.gates, ...fresh.gates]),
        };
      }
    }
  });
}

/**
 * Fence the poll-guardrail writer used by every registered MCP tool. The
 * order is the session project `FOR SHARE`, the task, the exact runtime
 * owner, then episode state. The observer reads the project's settings, and
 * the project lock has to come before the task (see `lockProjectRow`).
 */
export async function withRuntimeMcpPollGuardrailFence<T>(
  db: AppDb,
  session: ResolvedMcpSession,
  toolName: string,
  mutate: (tx: AppDb) => Promise<T>,
): Promise<T> {
  if (!isRuntimeBackedMcpTool(toolName)) {
    throw new McpToolError(`unclassified runtime-backed MCP tool: ${toolName}`);
  }
  return withRuntimeMcpExecutionGenerationFence(db, session, mutate, undefined, {}, "share");
}

/**
 * Admit a runtime-authenticated MCP mutation while holding the task and exact
 * agent incarnation locks through commit. Task comes first, matching the
 * task-state kernel's canonical order. A generation-N request that waited
 * behind an N+1 takeover observes the replacement row and writes nothing.
 *
 * Two rules keep this fence out of the `runtimes`/`tasks` lock cycle that the
 * runtime-signal transactions (runtime row first, then task) would otherwise
 * form with it:
 * - A body that takes runtime capacity declares it through `options.prelock`,
 *   and the fence locks those runtime rows before the task row. Review exit
 *   declares only `runtimeGates`, so it never holds a runtime row.
 * - A body never converts or sends a spawn claim itself; claims armed under the
 *   fence are queued and run after the commit (`deferred-dispatch.ts`). UI/task
 *   publications made under the fence are queued the same way.
 */
export async function withRuntimeMcpMutationFence<T>(
  db: AppDb,
  session: ResolvedMcpSession,
  toolName: RuntimeBackedMcpMutationTool,
  mutate: (tx: AppDb) => Promise<T>,
  options: RuntimeMcpMutationFenceOptions = {},
): Promise<T> {
  // Any tool body can take the session task out of Result review, which
  // cancels the attempt's running validation. Its owners lock before the task.

  const committed = await withRuntimeMcpExecutionGenerationFence(
    db,
    session,
    mutate,
    toolName,
    {
      ...options,
      prelock: mergePrelocks(options.prelock, reviewExitOwnerPrelock(session.taskId)),
    },
    options.projectLock,
  );
  await options.postCommit?.(db);
  return committed;
}

/**
 * Direct memory order for every authentication source: read-only preparation, runtime gates,
 * the session project FOR NO KEY UPDATE, review-exit owners,
 * then the session-task/agent identity and runtime-only generation fence. Publications
 * and runtime dispatch drain only after the owning attempt commits.
 * Project before task matches quota policy
 * and the project lock every memory write takes in `writeAndSyncConnections`.
 */
export async function withRuntimeMcpMemoryMutationFence<P, T>(
  db: AppDb,
  session: ResolvedMcpSession,
  toolName: RuntimeMcpMemoryMutationTool,
  prepare: (db: AppDb) => Promise<RuntimeMcpMemoryPreparation<P>>,
  mutate: (db: AppDb, prepared: P) => Promise<T>,
): Promise<T> {
  if (!memoryMutationTools.has(toolName)) {
    throw new McpToolError(`unclassified runtime memory MCP mutation: ${toolName}`);
  }
  await assertMcpExecutionUnpaused(db, session, toolName);
  const prepared = await prepare(db);
  if (!(db.$client instanceof Pool)) {
    const route = await resolveMemoryWriteDestination(db, session);
    if (route.kind !== "shared") throw new MemoryRoutingChangedError();
    await assertMcpExecutionUnpaused(db, session, toolName);
    return mutate(db, prepared.value);
  }
  let lockedGoalTaskId: string | null = null;

  return withRuntimeMcpExecutionGenerationFence(
    db,
    session,
    async (fencedDb) => {
      const route = await resolveMemoryWriteDestination(fencedDb, session);
      if (route.kind !== "shared" || route.goalTaskId !== lockedGoalTaskId)
        throw new MemoryRoutingChangedError();
      return mutate(fencedDb, prepared.value);
    },
    toolName,
    {
      prelock: mergePrelocks(reviewExitOwnerPrelock(session.taskId), {
        ownerGroups: async (tx) => {
          const route = await resolveMemoryWriteDestination(tx as never as AppDb, session);

          await lockMemoryStageOwnerGroups(tx, session, route);
          lockedGoalTaskId = route.goalTaskId;
        },
      }),
    },
    "no key update",
    true,
  );
}

/** Stage writes never acquire or escalate into a project lock. */
export async function withRuntimeMcpStagedMemoryMutationFence<T>(
  db: AppDb,
  session: ResolvedMcpSession,
  mutate: (tx: AppDb) => Promise<T>,
  ownerGroups: (tx: AppDbOrTx) => Promise<void>,
): Promise<T> {
  return withRuntimeMcpExecutionGenerationFence(db, session, mutate, "save_memory", {
    prelock: { ownerGroups },
  });
}

async function readRuntimeMcpIoAuthority(
  db: AppDb,
  session: ResolvedMcpSession,
  lock: boolean,
): Promise<RuntimeMcpIoAuthoritySnapshot> {
  const runtimeId = session.agentRuntimeId;
  const where =
    session.source === "runtime"
      ? and(
          eq(agents.id, session.agentId),
          eq(agents.taskId, session.taskId),
          runtimeId === null ? isNull(agents.runtimeId) : eq(agents.runtimeId, runtimeId),
          eq(agents.executionGeneration, session.executionGeneration),
        )
      : and(eq(agents.id, session.agentId), eq(agents.taskId, session.taskId));
  const query = db
    .select({
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      spawnIncarnationId: agents.turnIncarnationId,
      worktreePath: agents.worktreePath,
      devServerId: agents.devServerId,
      devServerUrl: agents.devServerUrl,
    })
    .from(agents)
    .where(where)
    .limit(1);
  const rows = lock ? await query.for("update") : await query;
  const owner = rows[0];
  if (!owner) {
    throw new McpToolError(
      `Agent ${session.agentId} has no execution owner matching task ${session.taskId}, runtime ${session.agentRuntimeId ?? "none"}, and generation ${session.executionGeneration}`,
    );
  }
  if (!owner.runtimeId) {
    throw new McpToolError(`Agent ${session.agentId} has no runtime assigned (runtime: none)`);
  }
  if (!owner.spawnIncarnationId) {
    throw new McpToolError(
      `Agent ${session.agentId} has no spawn incarnation (generation: ${owner.executionGeneration})`,
    );
  }
  return {
    agentId: session.agentId,
    taskId: session.taskId,
    runtimeId: owner.runtimeId,
    executionGeneration: owner.executionGeneration,
    spawnIncarnationId: owner.spawnIncarnationId,
    worktreePath: owner.worktreePath,
    devServerId: owner.devServerId,
    devServerUrl: owner.devServerUrl,
  };
}

/** Each I/O phase acquires its own task and policy projection locks. */
async function lockRuntimeMcpIoTask(
  tx: Tx,
  session: ResolvedMcpSession,
  toolName: string,
  prepareCard = false,
) {
  if (mcpToolBlockedByPause(toolName)) await lockMcpPauseTaskOwners(tx, session);
  await assertMcpExecutionUnpaused(tx, session, toolName);
  const [policy] = await tx
    .select({
      ...(prepareCard ? { card: taskCardSelect } : {}),
      phase: taskStates.phase,
      planGate: taskStates.planGate,
      requirePlanApproval: tasks.requirePlanApproval,
      validationEffort: tasks.validationEffort,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(and(eq(tasks.id, session.taskId), eq(tasks.projectId, session.projectId)))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!policy)
    throw new McpToolError(`Task ${session.taskId} has no policy owner in the session project`);
  const error = planGateError(toolName, { ...policy, childParent: session.childParent });
  if (error) throw new McpToolError(error);
  if (policy.card) seedCommittedTaskCard(tx, materializeSelectedTaskEntity(policy.card));
}

/** Test/direct-registration compatibility path. Production uses the locked phase below. */
export async function loadRuntimeMcpIoAuthoritySnapshot(
  db: AppDb,
  session: ResolvedMcpSession,
): Promise<RuntimeMcpIoAuthoritySnapshot> {
  return readRuntimeMcpIoAuthority(db, session, false);
}

/** Separate from delivery owner-context columns; read only after the phase-2 locks. */
const RUNTIME_MCP_IO_AUTHORITY_COLUMNS = {
  taskId: agents.taskId,
  runtimeId: agents.runtimeId,
  executionGeneration: agents.executionGeneration,
  turnIncarnationId: agents.turnIncarnationId,
  worktreePath: agents.worktreePath,
  devServerId: agents.devServerId,
};
type LockedRuntimeMcpIoAuthority = Pick<
  typeof agents.$inferSelect,
  keyof typeof RUNTIME_MCP_IO_AUTHORITY_COLUMNS
>;

/**
 * Two short authorization phases around runtime I/O. Phase 1 commits before
 * the callback can send or wait. Phase 2 rechecks the exact owner before the
 * caller may report success. The second phase compares the complete runtime,
 * generation, spawn, worktree-owner/path, and applicable dev-server identity
 * snapshot. Signal handlers own their generation-fenced durable projections
 * independently while the MCP call is waiting.
 */
export async function withRuntimeMcpIoMutationPhases<T>(
  db: AppDb,
  session: ResolvedMcpSession,
  toolName: RuntimeIoMcpMutationTool,
  runIo: (
    ioDb: AppDb,
    authority: RuntimeMcpIoAuthoritySnapshot,
    setPhase2Expectation: SetRuntimeMcpIoPhase2Expectation,
  ) => Promise<T>,
  options: Pick<RuntimeMcpMutationFenceOptions, "beforeTaskLock"> & {
    /** Receipt-backed accept only; runs inside the successful post-I/O transaction. */
    afterRevalidate?: (tx: AppDb, result: T) => Promise<void>;
  } = {},
): Promise<T> {
  if (!runtimeIoMutationTools.has(toolName)) {
    throw new McpToolError(`unclassified runtime-I/O MCP tool: ${toolName}`);
  }
  if (options.afterRevalidate && toolName !== "accept")
    throw new McpToolError("post-I/O journal requires a receipt-backed accept invocation");
  await assertMcpExecutionUnpaused(db, session, toolName);
  const authority =
    db.$client instanceof Pool
      ? await withMcpPauseScopeRetry(() =>
          withDbRetry(
            () =>
              db.transaction(async (rawTx) => {
                await options.beforeTaskLock?.(rawTx);
                await lockRuntimeMcpIoTask(rawTx, session, toolName);
                // eslint-disable-next-line @typescript-eslint/no-restricted-types -- phase 1 reads from the transaction handle before committing.
                return readRuntimeMcpIoAuthority(rawTx as unknown as AppDb, session, true);
              }),
            { extraRetryableCodes: new Set(["55P03"]), ...LOCK_TIMEOUT_CONTENTION_RETRY },
          ),
        )
      : await loadRuntimeMcpIoAuthoritySnapshot(db, session);
  let phase2Expectation: RuntimeMcpIoPhase2Expectation = {};
  const result = await runIo(db, authority, (expectation) => {
    phase2Expectation = expectation;
  });

  const revalidate = async (
    phase2Db: AppDb,
    held?: { owner: LockedRuntimeMcpIoAuthority },
  ): Promise<T> => {
    await assertMcpExecutionUnpaused(phase2Db, session, toolName);
    if (!held) {
      const [task] = await phase2Db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, authority.taskId), eq(tasks.projectId, session.projectId)))
        .limit(1);
      if (!task)
        throw new McpToolError(
          `Runtime I/O task ${authority.taskId} is absent from the session project`,
        );
    }
    const owner =
      held?.owner ??
      (
        await phase2Db
          .select(RUNTIME_MCP_IO_AUTHORITY_COLUMNS)
          .from(agents)
          .where(eq(agents.id, authority.agentId))
          .limit(1)
      )[0];
    if (!owner)
      throw new McpToolError(`Runtime I/O owner for agent ${authority.agentId} is absent`);
    if (owner.taskId !== authority.taskId)
      throw new McpToolError(
        `Runtime I/O agent ${authority.agentId} no longer belongs to task ${authority.taskId}`,
      );
    if (owner.runtimeId !== authority.runtimeId)
      throw new McpToolError(
        `Runtime I/O runtime changed (expected: ${authority.runtimeId}, current: ${owner.runtimeId ?? "none"})`,
      );
    if (owner.executionGeneration !== authority.executionGeneration)
      throw new McpToolError(
        `Runtime I/O generation changed (expected: ${authority.executionGeneration}, current: ${owner.executionGeneration})`,
      );
    if (owner.turnIncarnationId !== authority.spawnIncarnationId)
      throw new McpToolError(
        `Runtime I/O incarnation changed for agent ${authority.agentId} (expected: ${authority.spawnIncarnationId}, current: ${owner.turnIncarnationId ?? "none"})`,
      );
    // Reads materialize into the agent directory, not the worktree. The first
    // AgentSpawned publication may assign a path while that I/O is in flight;
    // runtime, generation and incarnation still fence the exact process owner.
    const initialReadWorktreePublication =
      toolName === "read" && authority.worktreePath === "" && owner.worktreePath !== "";
    if (owner.worktreePath !== authority.worktreePath && !initialReadWorktreePublication)
      throw new McpToolError(
        `Runtime I/O worktree assignment changed for agent ${authority.agentId} (assigned: ${Boolean(owner.worktreePath)})`,
      );

    if (toolName === "run_dev_server") {
      if (
        !phase2Expectation.startedDevServerId ||
        owner.devServerId !== phase2Expectation.startedDevServerId
      ) {
        throw new McpToolError(
          `Dev-server authority for agent ${authority.agentId} does not match (expected: ${phase2Expectation.startedDevServerId ?? "none"}, current: ${owner.devServerId ?? "none"})`,
        );
      }
    } else if (toolName === "stop_dev_server" && owner.devServerId !== authority.devServerId) {
      throw new McpToolError(
        `Dev-server authority for agent ${authority.agentId} does not match (expected: ${authority.devServerId ?? "none"}, current: ${owner.devServerId ?? "none"})`,
      );
    }
    return result;
  };

  const afterRevalidate = options.afterRevalidate;
  if (!(db.$client instanceof Pool)) {
    await revalidate(db);
    if (afterRevalidate)
      await withDeferredSpawnDispatch(db, () =>
        db.transaction(async (tx) => {
          // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the callback receives the committed-phase transaction query surface.
          await afterRevalidate(tx as unknown as AppDb, result);
        }),
      );
    return result;
  }
  const phase2 = () =>
    db.transaction(async (rawTx) => {
      await options.beforeTaskLock?.(rawTx);
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions intentionally omit only the root handle's $client marker.
      const tx = rawTx as unknown as AppDb;
      await lockRuntimeMcpIoTask(rawTx, session, toolName, afterRevalidate !== undefined);
      // Immutable routing only; subscriber membership is revalidated at fanout.
      seedTaskOwnerForPublication(rawTx, session.taskId, {
        projectId: session.projectId,
        accountId: session.accountId,
      });
      if (afterRevalidate) {
        // This separate projection belongs only to the exact post-I/O transaction.
        const [owner] = await rawTx
          .select(RUNTIME_MCP_IO_AUTHORITY_COLUMNS)
          .from(agents)
          .where(eq(agents.id, authority.agentId))
          .for("update")
          .limit(1);
        if (!owner)
          throw new McpToolError(`Runtime I/O owner for agent ${authority.agentId} is absent`);
        await revalidate(tx, { owner });
        await afterRevalidate(tx, result);
        return result;
      }
      const [owner] = await rawTx
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, authority.agentId))
        .for("update")
        .limit(1);
      if (!owner)
        throw new McpToolError(`Runtime I/O owner for agent ${authority.agentId} is absent`);
      return revalidate(tx);
    });
  return withMcpPauseScopeRetry(() =>
    withDbRetry(() => (afterRevalidate ? withDeferredSpawnDispatch(db, phase2) : phase2())),
  );
}

/** Capture a read result and its runtime owner in one DB-only authorization fence. */
export function withRuntimeMcpMaterializationFence<T>(
  db: AppDb,
  session: ResolvedMcpSession,
  toolName: "read" | "diff_document" | "get_loop" | "read_channel",
  prepare: (tx: AppDb) => Promise<T>,
  options: Pick<RuntimeMcpMutationFenceOptions, "beforeTaskLock"> = {},
): Promise<T> {
  return withRuntimeMcpExecutionGenerationFence(db, session, prepare, toolName, options);
}
