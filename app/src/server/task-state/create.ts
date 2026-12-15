import { selectTaskRepository } from "@/server/git/task-repository";
import { historicalLoopScope } from "@/server/db/loop-history";
import {
  invalidateChangedFrozenResultInputs,
  flushFrozenResultInvalidationPostcommit,
  type FrozenResultInvalidationPostcommitCollector,
} from "@/server/engine/results/invalidation";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { registerTaskCreationPublication } from "./creation-publication";
import type { TaskEntityMutationTarget } from "./entity-mutation";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { taskCreationPolicy, taskExecutionPolicySchema } from "@/lib/task-policy";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import {
  classifyCommandReplay,
  commandIdSchema,
  commandIngressSchema,
  type CommandIngress,
  type CommandScope,
} from "@/lib/task-state/commands";
import { taskStateSchema } from "@/lib/task-state/state";
import type { AppDb } from "@/server/db/client";
import { events, taskStates, tasks, taskParticipants, type EventSource } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { registerTaskCardUpsert } from "@/server/task-state/card-cursor";
import {
  lockTaskCardRowById,
  recordTaskCardUpsert,
  type ReservedTaskCardMutation,
} from "@/server/task-state/card-publication";
import { taskStateToRow } from "@/server/task-state/row";
import type { Tx } from "@/server/task-state/tx";
import { taskStateDbNow } from "@/server/task-state/time";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { taskEventIdSql } from "@/server/engine/event-id";

/** Version stamped on every live cycle-1 state created by this package. */
export type TaskWithRequiredCreationPolicy = Omit<
  typeof tasks.$inferInsert,
  | "executionPolicy"
  | "deliveryCode"
  | "resultRequirement"
  | "creationCommandScope"
  | "creationCommandScopeId"
  | "creationCommandId"
  | "creationRequestHash"
> & {
  executionPolicy: NonNullable<(typeof tasks.$inferInsert)["executionPolicy"]>;
  deliveryCode: NonNullable<(typeof tasks.$inferInsert)["deliveryCode"]>;
  resultRequirement: NonNullable<(typeof tasks.$inferInsert)["resultRequirement"]>;
};

export interface CreateTaskWithLifecycleInput {
  task: TaskWithRequiredCreationPolicy;
  requireRepositoryPin?: boolean;
  commandId: string;
  ingress: CommandIngress;
  receipt: { scope: CommandScope; scopeId: string };
  /** Stable caller-owned replay identity when allocation fields are discovered inside the transaction. */
  receiptPayloadHash?: string;
  /** Other accepted encodings of `receiptPayloadHash` for duplicate-claim recovery. */
  legacyReceiptPayloadHashes?: readonly string[];
  /**
   * Task fields derived from mutable defaults (not caller input) that stay out
   * of the generic replay identity, so a retry keeps matching its receipt.
   */
  replayOmittedFields?: readonly string[];
  /**
   * Related rows that must exist after the task insert and before TaskCreated.
   * The callback runs in the creation transaction, while the new task is still
   * invisible outside it.
   */
  beforeLifecycleEvent?: (tx: Tx, task: typeof tasks.$inferSelect) => Promise<void>;
  /**
   * Related ownership that must be acquired after this task exists and before
   * card demand registration. A returned pending intent belongs to the
   * created task; its numeric version binds in the root final phase.
   */
  beforeCardAllocation?: (
    tx: Tx,
    task: typeof tasks.$inferSelect,
  ) => Promise<ReservedTaskCardMutation | null>;
  resultInvalidationPostcommit?: FrozenResultInvalidationPostcommitCollector;
  /** Existing owners changed by this creation, captured with the new task at outer commit. */
  publicationTargets?: readonly TaskEntityMutationTarget[];
}

export class DuplicateCreateClaim extends Error {
  constructor(
    readonly scope: CommandScope,
    readonly scopeId: string,
    readonly commandId: string,
  ) {
    super(`creation command ${scope}/${scopeId}/${commandId} was already claimed`);
    this.name = "DuplicateCreateClaim";
  }
}

export class CreateClaimPayloadConflictError extends Error {
  constructor(
    readonly scope: CommandScope,
    readonly scopeId: string,
    readonly commandId: string,
  ) {
    super(`creation command ${scope}/${scopeId}/${commandId} was reused with a different payload`);
    this.name = "CreateClaimPayloadConflictError";
  }
}

function eventSource(ingress: CommandIngress): EventSource {
  switch (ingress) {
    case "browser":
    case "slack":
      return "user";
    case "mcp_agent":
      return "agent";
    case "runtime_signal":
      return "runtime";
    case "git_webhook":
    case "integration":
    case "scheduler":
    case "effect_callback":
    case "active_agents_reconcile":
    case "projection_repair":
      return "system";
  }
}

function parseInput(input: CreateTaskWithLifecycleInput): CreateTaskWithLifecycleInput {
  commandIdSchema.parse(input.commandId);
  commandIngressSchema.parse(input.ingress);
  const taskInput = input.task as typeof input.task & {
    status?: string;
    finishedAt?: Date | null;
  };
  if (taskInput.status !== undefined && taskInput.status !== "created") {
    throw new Error("task creation requires the created/setup lifecycle state");
  }
  if (taskInput.finishedAt !== undefined && taskInput.finishedAt !== null) {
    throw new Error("task creation cannot carry a terminal timestamp");
  }
  if (input.receipt.scopeId.length === 0) {
    throw new Error("create receipt scopeId must not be empty");
  }
  if (input.receiptPayloadHash !== undefined && !/^[0-9a-f]{64}$/.test(input.receiptPayloadHash)) {
    throw new Error("create receipt payload hash must be a lowercase SHA-256 digest");
  }
  const policyInput = taskInput as {
    deliveryCode?: (typeof tasks.$inferInsert)["deliveryCode"] | null;
    resultRequirement?: (typeof tasks.$inferInsert)["resultRequirement"] | null;
  };
  if (policyInput.deliveryCode == null || policyInput.resultRequirement == null) {
    throw new Error("task creation policy must set deliveryCode and resultRequirement");
  }
  const policy = taskExecutionPolicySchema.parse(taskInput.executionPolicy);
  if (
    taskInput.deliveryCode !== policy.deliveryCode ||
    taskInput.resultRequirement !== policy.resultRequirement ||
    (taskInput.requirePlanApproval ?? true) !== policy.planApproval
  ) {
    throw new Error("task creation policy mirrors must match executionPolicy");
  }
  return input;
}

// Execution policy is derived from hashed inputs; allocation artifacts carry no request identity.
const CREATE_REPLAY_OMITTED_FIELDS = [
  "executionPolicy",
  "id",
  "number",
  "createdAt",
  "updatedAt",
  "cardChangeSeq",
];

/** Identity excludes allocation artifacts while retaining every task semantic. */
export function deriveCreateReplayIdentity(input: CreateTaskWithLifecycleInput): string {
  if (input.receiptPayloadHash !== undefined) return input.receiptPayloadHash;
  const task = Object.fromEntries(
    Object.entries(input.task).filter(
      (entry) =>
        !CREATE_REPLAY_OMITTED_FIELDS.some((field) => field === entry[0]) &&
        !input.replayOmittedFields?.includes(entry[0]),
    ),
  );
  return hashTaskStatePayload({ kind: "create_task", ingress: input.ingress, task });
}

/** MCP create_task infers regular-task product from the project's attachments. */
export function withInferredProductReplay(
  input: CreateTaskWithLifecycleInput,
): CreateTaskWithLifecycleInput {
  if (input.task.kind !== "regular") return input;
  return {
    ...input,
    replayOmittedFields: [
      ...(input.replayOmittedFields ?? []),
      "deliveryCode",
      "resultRequirement",
    ],
    // Earlier receipts include the inferred policy. Compare both encodings
    // without consulting the task's editable policy or current attachments.
    legacyReceiptPayloadHashes: (["code", "other"] as const).map((product) =>
      deriveCreateReplayIdentity({
        ...input,
        task: { ...input.task, ...taskCreationPolicy({ product }) },
      }),
    ),
  };
}

/** Hash only the caller's original request, never the task's mutable current fields. */
function historicalCreateReplayIdentity(input: CreateTaskWithLifecycleInput): string {
  if (input.receiptPayloadHash !== undefined) return input.receiptPayloadHash;
  const task = Object.fromEntries(
    Object.entries(input.task)
      .filter(
        ([key]) =>
          !CREATE_REPLAY_OMITTED_FIELDS.includes(key) && !input.replayOmittedFields?.includes(key),
      )
      .map(([key, value]) => [key === "loopRevisionId" ? "templateRevisionId" : key, value]),
  );
  return hashTaskStatePayload({ kind: "create_task", ingress: input.ingress, task });
}

async function createInsideTransaction(
  tx: Tx,
  rawInput: CreateTaskWithLifecycleInput,
): Promise<string> {
  const input = parseInput(rawInput);
  const replayIdentity = deriveCreateReplayIdentity(input);
  // Check committed receipts before mutable target eligibility. Concurrent
  // losers still roll back through the unique insert and compare the hash.
  const historicalScope =
    input.receipt.scope === "provider" ? historicalLoopScope(input.receipt.scopeId) : null;
  const [receipt] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.creationCommandScope, input.receipt.scope),
        or(
          eq(tasks.creationCommandScopeId, input.receipt.scopeId),
          historicalScope ? eq(tasks.creationCommandScopeId, historicalScope) : undefined,
        ),
        eq(tasks.creationCommandId, input.commandId),
      ),
    )
    .limit(1);
  if (receipt)
    throw new DuplicateCreateClaim(input.receipt.scope, input.receipt.scopeId, input.commandId);
  const selection = await selectTaskRepository(tx, input.task, input.requireRepositoryPin);
  const insertedTasks = await tx
    .insert(tasks)
    .values({
      ...input.task,
      ...selection,
      creationCommandScope: input.receipt.scope,
      creationCommandScopeId: input.receipt.scopeId,
      creationCommandId: input.commandId,
      creationRequestHash: replayIdentity,
    })
    .onConflictDoNothing({
      target: [tasks.creationCommandScope, tasks.creationCommandScopeId, tasks.creationCommandId],
      where: sql`creation_command_id IS NOT NULL`,
    })
    .returning();
  const task = insertedTasks[0];
  if (!task) {
    throw new DuplicateCreateClaim(input.receipt.scope, input.receipt.scopeId, input.commandId);
  }

  await tx
    .insert(taskParticipants)
    .values({ taskId: task.id, userId: task.createdBy, role: "owner" });

  registerTaskCreationPublication(tx, task.id, input.publicationTargets);
  await input.beforeLifecycleEvent?.(tx, task);

  const now = await taskStateDbNow(tx);
  const [lifecycleEvent] = await tx
    .insert(events)
    .values({
      id: taskEventIdSql(task.id),
      taskId: task.id,
      eventType: "TaskCreated",
      source: eventSource(input.ingress),
      payload: { type: "TaskCreated", cycle: 1 },
      createdAt: now,
      dedupeKey: `task-created:${input.commandId}`,
      lifecycleSubjectKind: "task",
      lifecycleTaskId: task.id,
    })
    .returning();
  if (!lifecycleEvent) throw new Error("TaskCreated event insert returned no row");
  const lifecycleEventId = lifecycleEvent.id;
  const state = taskStateSchema.parse({
    revision: 1,
    cycle: 1,
    phase: "setup",
    outcome: null,
    closure: null,
    planGate: "none",
    assessMode: "none",
    attention: [],
    activity: [],
    mode: [],
    transitionId: lifecycleEventId,
    currentPlanId: null,
    activePlanValidationRoundId: null,
    activeResultValidationRoundId: null,
    deliverableReviewOwner: null,
    pendingUserQuestionIds: [],
    pendingRuntimeInputEffectIds: [],
    phaseChangedAt: now,
    finishedAt: null,
    pausedAt: null,
    pausedBy: null,
    health: "healthy",
  });
  await tx.insert(taskStates).values({
    ...taskStateToRow(task.id, state),
    phaseChangedAt: dbNow(),
  });

  // Acquire related task ownership before invalidation and the final card phase.
  if (task.relatedTaskId !== null) await lockTaskCardRowById(tx, task.relatedTaskId);

  const reservation = await input.beforeCardAllocation?.(tx, task);

  if (reservation) {
    if (reservation.projectId !== task.projectId || reservation.taskId !== task.id) {
      throw new Error("task creation card reservation does not match the created task");
    }
    await recordTaskCardUpsert(tx, reservation);
  } else {
    registerTaskCardUpsert(tx, { projectId: task.projectId, taskId: task.id });
  }

  const relatedTaskId = task.relatedTaskId;
  if (relatedTaskId) {
    await invalidateChangedFrozenResultInputs(tx, {
      taskId: relatedTaskId,
      postcommit: input.resultInvalidationPostcommit,
    });
  }
  return task.id;
}

export async function recoverTaskCreateClaim(
  db: AppDb,
  input: CreateTaskWithLifecycleInput,
): Promise<string> {
  const parsed = parseInput(input);
  const commandIdentity = parsed.receipt;
  const replayIdentity = deriveCreateReplayIdentity(parsed);
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        taskId: tasks.id,
        payloadHash: tasks.creationRequestHash,
        scopeId: tasks.creationCommandScopeId,
      })
      .from(tasks)
      .where(
        and(
          eq(tasks.creationCommandScope, commandIdentity.scope),
          or(
            eq(tasks.creationCommandScopeId, commandIdentity.scopeId),
            commandIdentity.scope === "provider" && historicalLoopScope(commandIdentity.scopeId)
              ? eq(
                  tasks.creationCommandScopeId,
                  historicalLoopScope(commandIdentity.scopeId) ?? commandIdentity.scopeId,
                )
              : undefined,
          ),
          eq(tasks.creationCommandId, parsed.commandId),
        ),
      )
      .limit(2);
    if (rows.length > 1) throw new Error("conflicting_loop_creation_receipts");
    const receipt = rows[0] ?? null;
    if (receipt?.payloadHash == null) {
      throw new Error("duplicate create claim has no complete task identity");
    }
    // A receipt committed under an earlier encoding of this request still replays.
    const incomingHash = parsed.legacyReceiptPayloadHashes?.includes(receipt.payloadHash)
      ? receipt.payloadHash
      : replayIdentity;
    const replay = classifyCommandReplay(
      { payloadHash: receipt.payloadHash },
      { payloadHash: incomingHash },
    );
    const historicalReplay = classifyCommandReplay(
      { payloadHash: receipt.payloadHash },
      { payloadHash: historicalCreateReplayIdentity(parsed) },
    );
    if (
      replay === "payload_mismatch_rejected" &&
      historicalReplay === "payload_mismatch_rejected"
    ) {
      throw new CreateClaimPayloadConflictError(
        commandIdentity.scope,
        commandIdentity.scopeId,
        parsed.commandId,
      );
    }
    return receipt.taskId;
  });
}

/**
 * Task creation protocol. With a transaction handle, a losing command claim
 * is thrown so the caller's whole transaction rolls back. With an AppDb, the
 * helper owns that transaction and recovers the winner from a fresh one.
 */
export async function createTaskWithLifecycle(
  dbOrTx: AppDb | Tx,
  rawInput: CreateTaskWithLifecycleInput,
): Promise<string> {
  const input = parseInput(rawInput);
  if (!("$client" in dbOrTx)) return createInsideTransaction(dbOrTx, input);
  const db: AppDb = withDispatchCollection(dbOrTx);
  const resultInvalidationPostcommit: FrozenResultInvalidationPostcommitCollector = [];
  try {
    const taskId = await db.transaction(async (tx) => {
      await lockNormalTaskCreation(tx, input.task.projectId);
      return createInsideTransaction(tx, { ...input, resultInvalidationPostcommit });
    });
    await flushFrozenResultInvalidationPostcommit(db, resultInvalidationPostcommit);
    return taskId;
  } catch (error) {
    if (
      !(error instanceof DuplicateCreateClaim) &&
      (error as Error).name !== "DuplicateCreateClaim"
    ) {
      throw error;
    }
    return recoverTaskCreateClaim(db, input);
  }
}

/**
 * Creation-only: pin an invisible new task before the creation transaction
 * commits, arming its automatic start only when `autoStart` (a user-managed
 * child waits pinned in setup for a member's Start).
 */
export async function setCreatedTaskRouting(
  tx: Tx,
  taskId: string,
  runtimeId: string,
  options: { autoStart: boolean },
): Promise<void> {
  const [task] = await tx
    .update(tasks)
    .set({ runtimeId, autoStartRequestedAt: options.autoStart ? new Date() : null })
    .where(and(eq(tasks.id, taskId), isNull(tasks.runtimeId)))
    .returning({ id: tasks.id });
  if (!task) throw new Error("new task is missing or already has a runtime pin");
}
