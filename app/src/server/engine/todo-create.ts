import { ForgeItemsError } from "@/server/integrations/forge/items";
import { formatChannelAttachmentRequestQuestion } from "@/server/engine/messages/channels";
import { prepareForgeItemAttachment } from "@/server/integrations/routing/manual-attachment";
import { notDetachedTombstone } from "@/server/db/task-channel-identity";
import type { FencedMutation } from "@/server/mcp/mutation-authority";
import { descendantContentRoutesToParent } from "@/server/engine/child-routing";
import { hasManagerAuthority } from "@/lib/manager-authority";
import {
  publishAssessmentResumePostcommit,
  prelockReviewExitValidation,
  withReviewExitPrelockRetry,
} from "@/server/engine/review";
import { mirrorChildQuestionToGoalie } from "@/server/engine/goal-bridge";
import { parseAgentWire, parseUserWire } from "@/server/ids/wire";
import { OwnerContext } from "@/server/task-state/owner-context";
import { markOutboxBearingTx } from "@/server/integrations/outbound/errors";
import { takeOverTerminalMemoryRepairCycle } from "./memory/terminal-repair-owner";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { assertChatRoutingActive } from "@/server/engine/chat-routing-context";
import { and, asc, desc, eq, exists, isNotNull, isNull, max, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type {
  ChannelAttachmentRequestJson,
  DocumentAccessRequestJson,
  UserQuestionItemsJson,
} from "@/server/db/json-types";
import type { FrozenDocumentManifestEntry } from "@/server/db/schema";
import {
  agents,
  type events,
  members,
  pendingAgentInputs,
  projectModels,
  projects,
  taskChannels,
  roles,
  tasks,
  todos,
  users,
} from "@/server/db/schema";
import { resolveTaskAgentIdFromHandle } from "@/server/engine/agent-handles";
import { resolveRequestableDocuments } from "@/server/engine/document-attachments";
import {
  McpToolError,
  deliverOrQueueToAgent,
  describeDroppedInput,
  reserveRevivedTargetInputInTransaction,
  type DeliverOpts,
  type DeliveryResult,
} from "@/server/engine/delivery";
import {
  prepareNewTodoTargetInTransaction,
  type NewTodoTargetOptions,
  type NewTodoTargetOutcome,
} from "@/server/engine/todo-target-revival";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import {
  formatAssignmentCompactionCapError,
  formatAssignmentLine,
  formatQuestionLine,
  formatBlockerLine,
  USER_QUESTION_REPLACED_BY_ASK_USER,
  type AskUserReplyOutcome,
  type DocumentAccessReplyOutcome,
} from "@/server/engine/messages";
import {
  resolveModelCompactionPolicy,
  selectModelCompactionPolicy,
  type ModelCompactionPolicyRow,
} from "@/server/engine/model-compaction-policy";
import type { ResolvedModelCompactionPolicy } from "@/lib/model-compaction-policy";
import { loadLatestContextLengths } from "@/server/engine/task-views";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import type { TaskEntityMutationSettlementProof } from "@/server/task-state/entity-mutation";
import {
  collectNotificationPublicationKeys,
  raiseNotification,
  resolveNotificationSubjects,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import { buildTaskPath } from "@/server/routing/task-url";
import {
  TaskOwnerMutationConflictError,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { mutateTaskPresentation } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { commitTaskCardMutation } from "@/server/task-state/card-publication";
import { freezeDocumentAwareInput } from "@/server/engine/document-manifest";
import { associateWireframeReferencesInTransaction } from "@/server/engine/wireframe-ref-ingress";

/**
 * Resolve an `ask_user` target handle to a real user, SCOPED TO THE TASK'S
 * ACCOUNT.
 *
 * `users.name` is a handle, not a key: it has an index, not a unique
 * constraint, and nothing in signup enforces global uniqueness. An unscoped
 * `where(eq(users.name, handle)).limit(1)` would pick an arbitrary row across
 * every tenant in the database, so the question todo and its web-push
 * notification could land on a stranger in another account.
 *
 * Two same-named users in one account is still possible, and there is no right
 * answer to guess: by default prefer the task creator if they are one of them,
 * otherwise refuse and say so. Callers binding authority (loop run-as) pass
 * `duplicates: "refuse"` so a shared handle never silently resolves.
 */
export async function resolveUserTargetForTask(
  db: AppDb,
  args: {
    accountId: string;
    taskId: string;
    handle: string;
    /** `refuse` rejects every shared handle, including one the task creator holds. */
    duplicates?: "prefer_creator" | "refuse";
  },
): Promise<{ id: string; name: string }> {
  const matches = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .innerJoin(members, eq(members.userId, users.id))
    .where(and(eq(members.organizationId, args.accountId), eq(users.name, args.handle)));

  if (matches.length === 0) throw new McpToolError("user not found");
  const first = matches[0];
  if (!first) throw new McpToolError("user not found");
  if (matches.length === 1) return first;
  if (args.duplicates === "refuse") {
    throw new McpToolError(
      `ambiguous user handle: ${String(matches.length)} members of this account are named "${args.handle}"`,
    );
  }

  const [task] = await db
    .select({ createdBy: tasks.createdBy })
    .from(tasks)
    .where(eq(tasks.id, args.taskId))
    .limit(1);
  const creatorMatch = task ? matches.find((m) => m.id === task.createdBy) : undefined;
  if (creatorMatch) return creatorMatch;

  throw new McpToolError(
    `ambiguous user handle: ${String(matches.length)} members of this account are named "${args.handle}" — ask the person to be identified another way`,
  );
}

/**
 * Resolve an `assign` / `ask_agent` target, and refuse a validator.
 *
 * A validator can run NO tool without an exact active validation assignment —
 * `registerMcpTools` gates every single one on `loadActiveValidatorAuthority`,
 * which is a `running` `validations` row joined to the todo through
 * `assignment_todo_id` at the validator's own execution generation. The todos
 * created here carry no such row, and a validator holds no tool that answers,
 * finishes or completes a todo: the target could not act on one, while
 * `incomplete_todos_nudge` woke it to try again on every idle transition.
 *
 * Only a validation pass puts work on a validator: automatic validation, a
 * member's request or a goalie's `request_validation` links the question todo
 * to the `validations` row that authorizes the tools.
 */
async function resolveAgentTarget(
  db: AppDb,
  session: ResolvedMcpSession,
  agentIdWire: string,
  includeCompactionPolicy = false,
): Promise<{
  id: number;
  wireName: string;
  agentConfig: (typeof agents.$inferSelect)["agentConfig"];
  compactionPolicy?: ResolvedModelCompactionPolicy;
}> {
  const wireName = parseAgentWire(agentIdWire.trim().replace(/^@/, ""));
  const selection = {
    id: agents.id,
    wireName: agents.wireName,
    agentConfig: agents.agentConfig,
    isValidator: roles.isValidator,
    ...(includeCompactionPolicy
      ? {
          compactionPolicies: sql<ModelCompactionPolicyRow[]>`coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', ${projectModels.id}, 'modelMatch', ${projectModels.modelMatch},
          'enabled', ${projectModels.enabled}, 'autoCompactTokens', ${projectModels.autoCompactTokens},
          'maxCompactions', ${projectModels.maxCompactions}
        )) from ${projectModels} where ${projectModels.projectId} = ${session.projectId}
      ), '[]'::jsonb)`,
        }
      : {}),
  };
  const [byWire] =
    wireName === null
      ? []
      : await db
          .select(selection)
          .from(agents)
          .innerJoin(roles, eq(roles.id, agents.roleId))
          .where(and(eq(agents.taskId, session.taskId), eq(agents.wireName, wireName)))
          .limit(1);
  const targetAgentId =
    byWire?.id ?? (await resolveTaskAgentIdFromHandle(db, session.taskId, agentIdWire));
  const target =
    byWire ??
    (
      await db
        .select(selection)
        .from(agents)
        .innerJoin(roles, eq(roles.id, agents.roleId))
        .where(and(eq(agents.id, targetAgentId), eq(agents.taskId, session.taskId)))
        .limit(1)
    )[0];
  if (target?.isValidator === true) {
    throw new McpToolError(
      `${target.wireName} is a validator and acts only on validation passes${session.isGoalie ? " — use request_validation instead" : ""}`,
    );
  }
  if (!target) throw new McpToolError("agent not found");
  return {
    id: targetAgentId,
    wireName: target.wireName,
    agentConfig: target.agentConfig,
    ...(includeCompactionPolicy && target.compactionPolicies
      ? {
          compactionPolicy: selectModelCompactionPolicy(
            target.compactionPolicies,
            target.agentConfig.model,
          ),
        }
      : {}),
  };
}

/** What the todo transaction did to a stopped target (see `todo-target-revival.ts`). */
interface NewTodoTargetCommit {
  outcome: NewTodoTargetOutcome;
  /** SystemInput written with the reserved row, when the target was revived. */
  systemInput: typeof events.$inferSelect | undefined;
}

/** The target a new todo is opened on, checked in the todo transaction. */
type NewTodoTargetInput = NewTodoTargetOptions & { agentId: number; notificationId: string };

/**
 * Inside the todo transaction, after the target check: reserve a revived
 * row's input together with the lifecycle owner that starts it.
 */
async function reserveRevivedInput(
  tx: Tx,
  outcome: NewTodoTargetOutcome | null,
  delivery: DeliverOpts & { notificationId: string },
): Promise<NewTodoTargetCommit | null> {
  if (outcome === null) return null;
  if (!outcome.reserve) return { outcome, systemInput: undefined };
  const reserved = await reserveRevivedTargetInputInTransaction(tx, delivery);
  return { outcome, systemInput: reserved.event };
}

/** Signals for what the target check changed, published with the todo. */
function newTodoTargetSignals(committed: NewTodoTargetCommit | null) {
  if (!committed?.outcome.agentChanged) return [];
  return [
    { tag: "agentChanged" as const },
    { tag: "taskChanged" as const },
    ...(committed.outcome.resumed
      ? [{ tag: "taskStateChanged" as const }, { tag: "validationChanged" as const }]
      : []),
  ];
}

/**
 * After the todo commits and publishes: publish the events the target check
 * wrote, then route the input. A reserved row goes through
 * `deliverOrQueueToAgent` as already owned, which adopts and dispatches the
 * owner armed in the todo transaction.
 */
export async function deliverNewTodoInput(
  db: AppDb,
  delivery: DeliverOpts & { notificationId: string },
  committed: NewTodoTargetCommit | null,
): Promise<DeliveryResult> {
  if (committed === null) return deliverOrQueueToAgent(db, delivery);
  const { outcome, systemInput } = committed;
  for (const event of outcome.events) await publishInsertedTaskEvent(db, event);
  if (outcome.reviewExit !== null) {
    await publishAssessmentResumePostcommit(db, delivery.taskId, outcome.reviewExit, {
      dispatchNotice: true,
    });
  }
  if (systemInput) await publishInsertedTaskEvent(db, systemInput);
  if (!outcome.reserve) return deliverOrQueueToAgent(db, delivery);
  return deliverOrQueueToAgent(db, {
    ...delivery,
    reservedNotificationId: delivery.notificationId,
    assessmentOwnershipPrepared: true,
  });
}

/**
 * The todo exists, so a dropped delivery must not read as success: the caller
 * would wait on work nobody starts. Only a stop racing the new todo gets here;
 * the target check refuses every stop it can see before the todo commits.
 */
function queuedOrThrow(delivery: DeliveryResult, wire: string, seq: number): boolean {
  if (delivery.outcome === "dropped") {
    throw new McpToolError(
      `todo #${String(seq)} was created, but ${describeDroppedInput(wire, delivery.cause)}. It stopped while the todo was being created; cancel the todo or start ${wire} and try again`,
    );
  }
  return delivery.outcome === "queued";
}

/**
 * Translate the MCP-wire todo id (per-task `seq` integer) to the internal ULID.
 * Throws if not found on the given task.
 */
export async function todoSeqToId(db: AppDb, taskId: string, seq: number): Promise<string> {
  if (!Number.isFinite(seq) || seq <= 0) throw new McpToolError("invalid todo id");
  const rows = await db
    .select({ id: todos.id })
    .from(todos)
    .where(and(eq(todos.taskId, taskId), eq(todos.seq, seq)))
    .limit(1);
  const row = rows[0];
  if (!row) throw new McpToolError("todo not found");
  return row.id;
}

async function validateParentBlockerSeq(
  db: AppDb,
  session: ResolvedMcpSession,
  parentSeq: number,
): Promise<string> {
  const rows = await db
    .select({ id: todos.id, kind: todos.kind, targetAgentId: todos.targetAgentId })
    .from(todos)
    .where(and(eq(todos.taskId, session.taskId), eq(todos.seq, parentSeq)))
    .limit(1);
  const parent = rows[0];
  if (!parent) throw new McpToolError("parent_id must reference a todo on this task");
  if (parent.kind !== "blocker") throw new McpToolError("parent_id must reference a blocker todo");
  if (parent.targetAgentId !== session.agentId) {
    throw new McpToolError("parent_id must reference a blocker todo held by you");
  }
  return parent.id;
}

type InsertRow = Omit<typeof todos.$inferInsert, "seq">;

/**
 * Insert a todo with a freshly allocated per-task `seq`.
 *
 * The entity mutation boundary holds the task row lock while running the
 * optional pre-insert check, allocating the sequence, and inserting the row.
 *
 * Exported for the `e2e.injectTodo` test-only injector, which needs the same
 * seq allocation without going through any of the MCP-session-bound `mcp*`
 * wrappers above.
 */
export async function insertTodoWithSeq<TPrepared = undefined>(
  db: AppDb,
  taskId: string,
  row: InsertRow,
  authority?: SessionAuthority,
  beforeInsert?: (tx: Tx) => Promise<void>,
  prepare?: (tx: Tx, seq: number, target: NewTodoTargetOutcome | null) => Promise<TPrepared>,
  /** Apply the stopped-target rules of `todo-target-revival.ts` to this target. */
  newTodoTarget?: NewTodoTargetInput,
  /**
   * The insert's committed publication. It is registered in the insert's
   * transaction (one publication group with its commit); without a collecting
   * transaction it runs after `settle` instead.
   */
  publish?: (
    root: AppDb,
    settlement: TaskEntityMutationSettlementProof,
    prepared: TPrepared,
  ) => Promise<void>,
): Promise<{ seq: number; settlement: TaskEntityMutationSettlementProof; prepared: TPrepared }> {
  const heldTask = OwnerContext.bound(db)?.held(db, "task", taskId, {
    lock: "no_key_update",
    fields: ["projectId"],
  });
  const task =
    heldTask ??
    (
      await db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
    )[0];
  if (!task) throw new McpToolError("task not found");
  const boundary = productionTaskEntityMutationBoundary(db);
  // A revived target can take the task out of Result review, which cancels the
  // attempt's running validation. On a root handle its owners lock here,
  // before the task boundary; an enclosing transaction (the MCP fence) has
  // already locked them, and the exit falls back to NOWAIT otherwise.
  const prelockReviewExit = newTodoTarget !== undefined && "$client" in db;

  const publication = { collected: false };
  const settlement = await withReviewExitPrelockRetry(db, () =>
    boundary.settleForPublication(
      (async () => {
        const run = async (tx: Tx) => {
          publication.collected = false;
          const validationPrelock = prelockReviewExit
            ? await prelockReviewExitValidation(tx, taskId)
            : undefined;
          const commit = await boundary.mutateInTransaction(tx, taskId, async (ownerTx, locks) => {
            if (authority) await authority.assertHeld(ownerTx);
            // The entity boundary holds the task lock through this check and insert.
            await assertChatRoutingActive(ownerTx, taskId, locks);
            await beforeInsert?.(ownerTx);
            const rows = await ownerTx
              .select({ m: max(todos.seq) })
              .from(todos)
              .where(eq(todos.taskId, taskId));
            const seq = (rows[0]?.m ?? 0) + 1;
            let target: NewTodoTargetOutcome | null = null;
            if (newTodoTarget) {
              target = await prepareNewTodoTargetInTransaction(ownerTx, {
                ...newTodoTarget,
                taskId,
                ...(validationPrelock === undefined ? {} : { validationPrelock }),
              });
            }
            if (newTodoTarget && target?.write === "cancel_queued_shutdown") {
              await ownerTx
                .update(agents)
                .set({ dreamingQueuedAt: null })
                .where(eq(agents.id, newTodoTarget.agentId));
            } else if (newTodoTarget && target?.write === "clear_stop") {
              await ownerTx
                .update(agents)
                .set({
                  intentionalStopAt: null,
                  stopReason: null,
                  workspaceCleanedAt: null,
                  workspaceCleanClaimId: null,
                  workspaceCleanClaimedAt: null,
                  shutdownRequestedAt: null,
                  dreamingQueuedAt: null,
                  dreamingRequestedAt: null,
                })
                .where(eq(agents.id, newTodoTarget.agentId));
            }
            const prepared = prepare
              ? await prepare(ownerTx, seq, target)
              : (undefined as TPrepared);
            await takeOverTerminalMemoryRepairCycle(ownerTx, taskId);
            await ownerTx.insert(todos).values({ ...row, seq });
            // Coarse on purpose: a new row can open a user question, change the
            // pending-question ids, invalidate the todos slice and move the actions.
            const sources: TaskEntityDependencySource[] = ["todos"];
            if (target?.agentChanged) sources.push("agents", "agents.live", "agents.detail");
            if (target?.resumed) sources.push("reducer", "validations");
            return { value: { seq, prepared }, sources };
          });
          if (publish)
            publication.collected = boundary.publishAfterCommit(
              tx,
              commit,
              [taskId],
              "todo",
              (root, proof) => publish(root, proof, commit.value.prepared),
            );
          return commit;
        };
        // A fenced caller owns the commit; failures abort that owner.
        return "$client" in db ? db.transaction(run) : run(db);
      })(),
      [taskId],
    ),
  );
  if (publish && !publication.collected) await publish(db, settlement, settlement.value.prepared);
  return { seq: settlement.value.seq, prepared: settlement.value.prepared, settlement };
}

/**
 * Insert an `assignment`-kind todo on behalf of an agent WITHOUT delivering
 * anything to the target. Used by callers that need a custom delivery payload
 * (e.g. `mcpForkAgent`, which prepends a fork-note preamble to the assignment
 * line). Returns the new todo's per-task seq + ULID so the caller can pass the
 * id as `refId` on its own `deliverOrQueueToAgent` call.
 */
export async function createAssignmentTodo(
  db: AppDb,
  args: {
    taskId: string;
    assignerAgentId: number;
    targetAgentId: number;
    content: string;
    parentTodoId?: string | null;
    /** Build and freeze the exact runtime payload before the todo commits. */
    deliveryPayload: (seq: number) => string;
    /** Caller-supplied todo id (lets the caller persist a link before delivery). */
    todoId?: string;
    associateAgentWireframes?: boolean;
    /**
     * Apply the stopped-target rules in the todo transaction. `delivery` is
     * the rest of the assignment's `DeliverOpts`, reserved there when the
     * target is revived.
     */
    newTodoTarget?: NewTodoTargetOptions & {
      delivery: Pick<DeliverOpts, "sender" | "authorControlledWireframeText">;
    };
  },
): Promise<{
  seq: number;
  todoId: string;
  payload: string;
  documentManifest: readonly FrozenDocumentManifestEntry[];
  /** Assignment `DeliverOpts`, ready for `deliverNewTodoInput`. */
  delivery: DeliverOpts & { notificationId: string };
  target: NewTodoTargetCommit | null;
}> {
  const todoId = args.todoId ?? ulid();
  const { seq, prepared } = await insertTodoWithSeq(
    db,
    args.taskId,
    {
      id: todoId,
      taskId: args.taskId,
      content: args.content,
      createdByAgentId: args.assignerAgentId,
      kind: "assignment",
      parentTodoId: args.parentTodoId ?? null,
      targetType: "agent",
      targetAgentId: args.targetAgentId,
    },
    undefined,
    args.associateAgentWireframes
      ? async (tx) => {
          await associateWireframeReferencesInTransaction(tx, {
            kind: "author_controlled_wireframe_text",
            markdown: args.content,
            taskId: args.taskId,
            actor: { kind: "agent" },
          });
        }
      : undefined,
    async (tx, seq, targetOutcome) => {
      const [target] = targetOutcome?.agentWireName
        ? [{ wireName: targetOutcome.agentWireName }]
        : await tx
            .select({ wireName: agents.wireName })
            .from(agents)
            .where(and(eq(agents.id, args.targetAgentId), eq(agents.taskId, args.taskId)))
            .limit(1);
      if (!target) throw new McpToolError("assignment target not found");
      const frozen = await freezeDocumentAwareInput(tx, {
        taskId: args.taskId,
        agentId: args.targetAgentId,
        agentWireName: target.wireName,
        payload: args.deliveryPayload(seq),
      });
      const delivery: DeliverOpts & { notificationId: string } = {
        taskId: args.taskId,
        targetAgentId: args.targetAgentId,
        payload: frozen.payload,
        documentManifest: frozen.documentManifest,
        interruptAfterInput: false,
        kind: "assignment",
        refId: todoId,
        notificationId: `assignment:${todoId}`,
        todoSeq: seq,
        body: args.content,
        ...args.newTodoTarget?.delivery,
      };
      const committed = await reserveRevivedInput(tx, targetOutcome, delivery);
      return { ...frozen, delivery, target: committed };
    },
    args.newTodoTarget
      ? {
          ...args.newTodoTarget,
          agentId: args.targetAgentId,
          notificationId: `assignment:${todoId}`,
        }
      : undefined,
    (root, settlement, committed) =>
      publishCommittedTaskMutation(root, {
        taskId: args.taskId,
        signals: [{ tag: "todoChanged" }, ...newTodoTargetSignals(committed.target)],
        settlement,
      }),
  );

  return {
    seq,
    todoId,
    ...prepared,
  };
}

/**
 * Create an assignment todo on behalf of an agent without an MCP session —
 * used by control-plane-driven flows (e.g. validation passes). Mirrors
 * `mcpAssign`'s insert + deliver, but the assigner/target are passed as
 * resolved numeric agent ids and the assigner wire is provided for the
 * delivered line. Returns the new todo's seq + ULID.
 */
export async function createSystemAssignment(
  db: AppDb,
  args: {
    taskId: string;
    assignerAgentId: number;
    assignerWire: string;
    targetAgentId: number;
    content: string;
    /** Caller-supplied todo id (lets the caller persist a link before delivery). */
    todoId?: string;
    /** Review-resume authority for a user-originated assignment. */
    delivery?: Pick<DeliverOpts, "assessmentResume">;
    /** A user's chat assignment: revive a stopped target (`todo-target-revival.ts`). */
    reviveAsUser?: { commandId: string };
  },
): Promise<{ seq: number; todoId: string; delivery: DeliveryResult }> {
  const sender = { agentId: args.assignerAgentId, wire: args.assignerWire };
  const created = await createAssignmentTodo(db, {
    taskId: args.taskId,
    assignerAgentId: args.assignerAgentId,
    targetAgentId: args.targetAgentId,
    content: args.content,
    todoId: args.todoId,
    deliveryPayload: (assignedSeq) =>
      formatAssignmentLine(args.assignerWire, args.content, assignedSeq),
    ...(args.reviveAsUser
      ? {
          newTodoTarget: {
            actor: "user" as const,
            commandId: args.reviveAsUser.commandId,
            ...(args.delivery?.assessmentResume
              ? { assessmentResume: args.delivery.assessmentResume }
              : {}),
            delivery: { sender },
          },
        }
      : {}),
  });

  const delivery = await deliverNewTodoInput(
    db,
    { ...created.delivery, sender, ...args.delivery },
    created.target,
  );
  return { seq: created.seq, todoId: created.todoId, delivery };
}

/**
 * Refuse a new assignment for a worker whose completed compactions have reached
 * its model's cap. Shared by the coordinator's `assign` and user-made
 * assignments from task chat, so neither path can overload a saturated worker.
 */
export async function assertUnderCompactionCap(
  db: AppDb | Tx,
  input: {
    projectId: string;
    taskId: string;
    compactionPolicy?: ResolvedModelCompactionPolicy;
    agent: {
      id: number;
      wireName: string;
      agentConfig: (typeof agents.$inferSelect)["agentConfig"];
    };
  },
): Promise<void> {
  // Sequential: `mcpAssign` runs inside the MCP mutation fence's transaction,
  // which is one connection.
  const policy =
    input.compactionPolicy ??
    (await resolveModelCompactionPolicy(db, input.projectId, input.agent.agentConfig.model));
  const contextRows = await loadLatestContextLengths(db, input.taskId);
  const compactions = contextRows.find((row) => row.agentId === input.agent.id)?.compactions ?? 0;
  if (compactions >= policy.maxCompactions) {
    throw new McpToolError(
      formatAssignmentCompactionCapError(input.agent.wireName, compactions, policy.maxCompactions),
    );
  }
}

export async function mcpAssign(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { agent_id: string; content: string; parent_id?: number },
): Promise<{ id: number; todoId: string; queued?: boolean }> {
  if (session.role !== "coordinator") {
    throw new McpToolError("todos assign is coordinator-only");
  }
  const target = await resolveAgentTarget(db, session, input.agent_id, true);
  const targetAgentId = target.id;
  if (targetAgentId === session.agentId) {
    throw new McpToolError(
      "cannot assign to yourself; use `todos create --content TEXT` to track your own work",
    );
  }
  await assertUnderCompactionCap(db, {
    projectId: session.projectId,
    taskId: session.taskId,
    agent: target,
    compactionPolicy: target.compactionPolicy,
  });
  const parentTodoId =
    input.parent_id !== undefined
      ? await validateParentBlockerSeq(db, session, input.parent_id)
      : null;

  const created = await createAssignmentTodo(db, {
    taskId: session.taskId,
    assignerAgentId: session.agentId,
    targetAgentId,
    content: input.content,
    parentTodoId,
    associateAgentWireframes: true,
    deliveryPayload: (assignedSeq) =>
      formatAssignmentLine(session.agentWire, input.content, assignedSeq),
    newTodoTarget: {
      actor: "agent",
      delivery: {
        sender: { agentId: session.agentId, wire: session.agentWire },
        authorControlledWireframeText: {
          kind: "author_controlled_wireframe_text",
          markdown: input.content,
        },
      },
    },
  });
  const delivery = await deliverNewTodoInput(db, created.delivery, created.target);
  return {
    id: created.seq,
    todoId: created.todoId,
    queued: queuedOrThrow(delivery, target.wireName, created.seq),
  };
}

export async function mcpAskAgent(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { agent_id: string; content: string; parent_id?: number },
): Promise<{ id: number; todoId: string; queued?: boolean }> {
  const target = await resolveAgentTarget(db, session, input.agent_id);
  const targetAgentId = target.id;
  const parentTodoId =
    input.parent_id !== undefined
      ? await validateParentBlockerSeq(db, session, input.parent_id)
      : null;

  const todoId = ulid();
  const questionDelivery = (seq: number): DeliverOpts & { notificationId: string } => ({
    taskId: session.taskId,
    targetAgentId,
    payload: formatQuestionLine(session.agentWire, input.content, seq),
    interruptAfterInput: false,
    kind: "question",
    refId: todoId,
    notificationId: `question:${todoId}`,
    sender: { agentId: session.agentId, wire: session.agentWire },
    todoSeq: seq,
    body: input.content,
    authorControlledWireframeText: {
      kind: "author_controlled_wireframe_text",
      markdown: input.content,
    },
  });
  const { seq, prepared } = await insertTodoWithSeq(
    db,
    session.taskId,
    {
      id: todoId,
      taskId: session.taskId,
      content: input.content,
      createdByAgentId: session.agentId,
      kind: "question",
      parentTodoId,
      targetType: "agent",
      targetAgentId,
    },
    undefined,
    async (tx) => {
      await associateWireframeReferencesInTransaction(tx, {
        kind: "author_controlled_wireframe_text",
        markdown: input.content,
        taskId: session.taskId,
        actor: { kind: "agent" },
      });
      const [outstanding] = await tx
        .select({ seq: todos.seq })
        .from(todos)
        .where(
          and(
            eq(todos.taskId, session.taskId),
            eq(todos.createdByAgentId, session.agentId),
            eq(todos.kind, "question"),
            eq(todos.targetType, "agent"),
            eq(todos.targetAgentId, targetAgentId),
            or(
              eq(todos.completed, false),
              exists(
                tx
                  .select({ id: pendingAgentInputs.id })
                  .from(pendingAgentInputs)
                  .where(
                    and(
                      eq(pendingAgentInputs.taskId, session.taskId),
                      eq(pendingAgentInputs.targetAgentId, session.agentId),
                      eq(pendingAgentInputs.kind, "question_answered"),
                      eq(pendingAgentInputs.refId, todos.id),
                    ),
                  ),
              ),
            ),
          ),
        )
        .orderBy(asc(todos.seq))
        .limit(1);
      if (outstanding) {
        throw new McpToolError(
          `You already have an outstanding question for this colleague: todo #${outstanding.seq}. Continue independent work or end your turn; their response will be delivered when ready.`,
        );
      }
    },
    (tx, assignedSeq, targetOutcome) =>
      reserveRevivedInput(tx, targetOutcome, questionDelivery(assignedSeq)),
    { actor: "agent", agentId: targetAgentId, notificationId: `question:${todoId}` },
    (root, settlement, committed) =>
      publishCommittedTaskMutation(root, {
        taskId: session.taskId,
        signals: [{ tag: "todoChanged" }, ...newTodoTargetSignals(committed)],
        settlement,
      }),
  );

  const delivery = await deliverNewTodoInput(db, questionDelivery(seq), prepared);
  return { id: seq, todoId, queued: queuedOrThrow(delivery, target.wireName, seq) };
}

/** The `ask_user` result before the tool turns it into a note. */
export interface AskUserResult {
  id: number;
  todoId: string;
  outcome: AskUserReplyOutcome;
}

/** Questions on one todo: the cap the `ask_user` input schema enforces per call. */
const ASK_USER_MAX_QUESTIONS = 20;

function userQuestionContent(questions: UserQuestionItemsJson): string {
  return questions.length === 1
    ? (questions[0]?.content ?? "")
    : `${String(questions.length)} questions from coordinator`;
}

type UserQuestionRow = typeof todos.$inferSelect;

/**
 * The caller's latest open question to this recipient that a new `ask_user`
 * may merge into or replace: same asker, same recipient, same parent, not
 * claimed by a Slack answer in flight, not mirrored to a goalie.
 */
async function findOpenUserQuestionForMerge(
  db: AppDb,
  args: {
    taskId: string;
    agentId: number;
    targetUserId: string;
    parentTodoId: string | null;
    /** An access request only ever merges with an access request, and a question with a question. */
    variant: "ask_user" | "document_access" | "channel_attachment";
  },
): Promise<UserQuestionRow | null> {
  const [row] = await db
    .select()
    .from(todos)
    .where(
      and(
        eq(todos.taskId, args.taskId),
        eq(todos.kind, "question"),
        eq(todos.targetType, "user"),
        eq(todos.createdByAgentId, args.agentId),
        eq(todos.targetUserId, args.targetUserId),
        eq(todos.completed, false),
        isNull(todos.pendingAnswer),
        isNull(todos.linkedTodoId),
        args.variant === "document_access"
          ? isNotNull(todos.documentAccess)
          : isNull(todos.documentAccess),
        args.variant === "channel_attachment"
          ? isNotNull(todos.channelAttachment)
          : isNull(todos.channelAttachment),
        args.parentTodoId === null
          ? isNull(todos.parentTodoId)
          : eq(todos.parentTodoId, args.parentTodoId),
      ),
    )
    .orderBy(desc(todos.seq))
    .limit(1);
  return row ?? null;
}

function storedQuestions(row: UserQuestionRow): UserQuestionItemsJson {
  return (
    row.questions ?? [
      { content: row.content, ...(row.choices ? { choices: [...row.choices] } : {}) },
    ]
  );
}

/** Raise (or refresh) the asked user's pending question notification. Caller holds the task row. */
async function raiseUserQuestionNotification(
  tx: Tx,
  args: { session: ResolvedMcpSession; targetUserId: string; todoId: string; content: string },
): Promise<void> {
  const url = await buildTaskPath(tx, args.session.taskId);
  if (!url) return;
  collectNotificationPublicationKeys(
    tx,
    await raiseNotification(tx, {
      userId: args.targetUserId,
      taskId: args.session.taskId,
      category: args.session.isGoalie ? "goalInput" : "question",
      subjectRef: `todo:${args.todoId}`,
      title: args.session.isGoalie ? "Goal needs your input" : "Question",
      body: args.content,
      url,
    }),
  );
}

export async function mcpAskUser(
  db: AppDb,
  session: ResolvedMcpSession,
  input: {
    user: string;
    questions: UserQuestionItemsJson;
    parent_id?: number;
    replace?: boolean;
  },
): Promise<AskUserResult> {
  if (
    session.role !== "coordinator" &&
    !(hasManagerAuthority(session) && session.source === "runtime")
  ) {
    throw new McpToolError("ask_user is available to coordinators and the runtime manager only");
  }
  const requestedHandle = parseUserWire(input.user) ?? input.user;
  const requested = await resolveUserTargetForTask(db, {
    accountId: session.accountId,
    taskId: session.taskId,
    handle: requestedHandle,
  });

  const targetUser = requested.name;
  const targetUserId = requested.id;
  const parentTodoId =
    input.parent_id !== undefined
      ? await validateParentBlockerSeq(db, session, input.parent_id)
      : null;

  // A goal child's question routes to the goalie, whose single answer fans out
  // to every question on the child todo. Appending there would hand that
  // answer to questions the goalie never saw, so escalations never merge.
  const isGoalChildEscalation =
    !session.isGoalie &&
    (session.contentParentTaskId != null ||
      (session.goalEscalationTaskId != null &&
        (await descendantContentRoutesToParent(db, session.taskId, session.goalEscalationTaskId))));
  const candidate = isGoalChildEscalation
    ? null
    : await findOpenUserQuestionForMerge(db, {
        taskId: session.taskId,
        agentId: session.agentId,
        targetUserId,
        parentTodoId,
        variant: "ask_user",
      });

  if (input.replace === true) {
    const created = await createUserQuestion(db, session, {
      questions: input.questions,
      parentTodoId,
      targetUser,
      targetUserId,
      replaced: candidate,
    });
    return {
      ...created,
      outcome: created.replacedSeq
        ? { kind: "replaced", replacedSeq: created.replacedSeq }
        : { kind: "nothing_to_replace" },
    };
  }

  if (candidate) {
    const merged = await appendToUserQuestion(db, session, {
      candidate,
      questions: input.questions,
      targetUserId,
    });
    if (merged) return merged;
  }

  const created = await createUserQuestion(db, session, {
    questions: input.questions,
    parentTodoId,
    targetUser,
    targetUserId,
    replaced: null,
  });
  return {
    ...created,
    outcome: { kind: "created" },
  };
}

/**
 * Append questions to an open question todo. Null when the candidate cannot
 * take them: too many questions, a different recipient, or a lost
 * CAS because an answer, dismissal or another append won first.
 */
async function appendToUserQuestion(
  db: AppDb,
  session: ResolvedMcpSession,
  args: {
    candidate: UserQuestionRow;
    questions: UserQuestionItemsJson;
    targetUserId: string;
  },
): Promise<AskUserResult | null> {
  const { candidate } = args;
  const existing = storedQuestions(candidate);
  const questions = [...existing, ...args.questions];
  if (questions.length > ASK_USER_MAX_QUESTIONS) return null;

  const content = userQuestionContent(questions);
  const boundary = productionTaskEntityMutationBoundary(db);
  const settlement = await boundary.settleForPublication(
    withNotificationPublicationTransaction(db, (tx) =>
      boundary.mutateInTransaction(tx, session.taskId, async (ownerTx) => {
        markOutboxBearingTx(ownerTx);
        await ownerTx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, session.taskId))
          .for(TASK_ROW_LOCK);
        const [updated] = await ownerTx
          .update(todos)
          .set({
            questions,
            content,
            choices: questions[0]?.choices ?? null,
          })
          .where(
            and(
              eq(todos.id, candidate.id),
              eq(todos.taskId, session.taskId),
              eq(todos.completed, false),
              isNull(todos.pendingAnswer),
              sql`${todos.questions} IS NOT DISTINCT FROM ${candidate.questions === null ? null : JSON.stringify(candidate.questions)}::jsonb`,
            ),
          )
          .returning({ id: todos.id });
        if (!updated) return { value: null, sources: [] };
        await raiseUserQuestionNotification(ownerTx, {
          session,
          targetUserId: args.targetUserId,
          todoId: candidate.id,
          content,
        });
        return {
          value: true,
          sources: ["todos", "todos.detail", "todos.questions"] as const,
        };
      }),
    ),
    [session.taskId],
  );
  if (settlement.value === null) return null;
  await publishCommittedTaskMutation(db, {
    taskId: session.taskId,
    signals: [{ tag: "todoChanged" }, { tag: "userQuestionChanged" }],
    settlement,
  });

  return {
    id: candidate.seq,
    todoId: candidate.id,
    outcome: { kind: "merged", addedCount: args.questions.length, totalCount: questions.length },
  };
}

/** Refuse a runtime caller whose agent row has moved past its session's generation. */
async function assertAskerExecutionGeneration(tx: Tx, session: ResolvedMcpSession): Promise<void> {
  if (session.source !== "runtime") return;
  const [asker] = await tx
    .select({ executionGeneration: agents.executionGeneration })
    .from(agents)
    .where(and(eq(agents.id, session.agentId), eq(agents.taskId, session.taskId)))
    .for("update")
    .limit(1);
  if (asker?.executionGeneration !== session.executionGeneration) {
    throw new McpToolError("stale agent execution generation");
  }
}

async function createUserQuestion(
  db: AppDb,
  session: ResolvedMcpSession,
  args: {
    questions: UserQuestionItemsJson;
    parentTodoId: string | null;
    targetUser: string;
    targetUserId: string;
    replaced: UserQuestionRow | null;
    documentAccess?: DocumentAccessRequestJson;
    channelAttachment?: ChannelAttachmentRequestJson;
  },
): Promise<{
  id: number;
  todoId: string;
  replacedSeq: number | null;
}> {
  const content = userQuestionContent(args.questions);
  const insert = async (replaced: UserQuestionRow | null) => {
    const todoId = ulid();
    const ownerMutations: TaskOwnerMutation[] = [];
    if (replaced) {
      ownerMutations.push({
        ownerKind: "todo",
        ownerId: replaced.id,
        expected: {
          completed: false,
          pendingAnswer: null,
          resolution: replaced.resolution,
          completedAt: replaced.completedAt,
        },
        changes: {
          completed: true,
          pendingAnswer: null,
          resolution: USER_QUESTION_REPLACED_BY_ASK_USER,
          completedAt: new Date(),
        },
      });
    }
    ownerMutations.push({
      ownerKind: "user_question_create",
      ownerId: todoId,
      values: {
        content,
        createdByAgentId: session.agentId,
        parentTodoId: args.parentTodoId,
        targetUser: args.targetUser,
        targetUserId: args.targetUserId,
        choices: args.questions[0]?.choices ?? null,
        questions: args.questions,
        documentAccess: args.documentAccess ?? null,
        channelAttachment: args.channelAttachment ?? null,
      },
    });
    await mutateTaskPresentation(
      db,
      {
        taskId: session.taskId,
        commandId: `ask-user:${todoId}`,
        outboxBearing: true,
        kind: "recompute_projections",
        ingress: "mcp_agent",
        payloadHash: hashTaskStatePayload({ todoId, replaced: replaced?.id ?? null }),
        onApplied: async (tx: Tx) => {
          // Under the task lock: a runtime caller whose incarnation a
          // conversation reset already fenced must not leave a question behind.
          await assertAskerExecutionGeneration(tx, session);
          // Resolve the replaced question notification in the same transaction.
          if (!replaced) return;

          collectNotificationPublicationKeys(
            tx,
            await resolveNotificationSubjects(tx, [`todo:${replaced.id}`]),
          );
        },
      },
      serializeProjectionMutationInput({ ownerMutations }),
      [{ tag: "todoChanged" }, { tag: "userQuestionChanged" }],
    );
    return todoId;
  };

  let replacedSeq: number | null = args.replaced?.seq ?? null;
  let todoId: string;
  try {
    todoId = await insert(args.replaced);
  } catch (error) {
    // The question was answered, dismissed or claimed between the lookup and
    // the command. Nothing is left to replace; ask the new questions anyway.
    if (!(args.replaced && error instanceof TaskOwnerMutationConflictError)) throw error;
    replacedSeq = null;
    todoId = await insert(null);
  }
  const [createdTodo] = await db
    .select({ seq: todos.seq })
    .from(todos)
    .where(and(eq(todos.taskId, session.taskId), eq(todos.id, todoId)))
    .limit(1);
  if (!createdTodo) throw new McpToolError("question projection insert did not persist");
  const seq = createdTodo.seq;

  // Goal-escalation bridge: a goal child's coordinator (`scopeTaskId` set but not
  // the goalie itself) asking a question routes to the GOALIE, not the human —
  // context-isolation escalation: the goalie is the sole active
  // responder and only it re-escalates to the human via its own ask_user. We
  // mirror the question onto the owning goal task (targeting the goalie) and
  // KEEP the child-side todo (the propagated answer completes it and unblocks
  // the child), but SKIP the human-facing web-push below. A goalie's own
  // ask_user (`isGoalie`) is a genuine human escalation — left untouched.
  const isGoalChildEscalation =
    !session.isGoalie &&
    (session.contentParentTaskId != null ||
      (session.goalEscalationTaskId != null &&
        (await descendantContentRoutesToParent(db, session.taskId, session.goalEscalationTaskId))));
  // Whether the child question was actually routed to a live goalie. If the
  // mirror declines (e.g. no goalie exists), fall through to the human web-push
  // so the question still reaches someone.
  let mirroredToGoalie = false;
  if (isGoalChildEscalation) {
    const childTodoRows = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    const childTodo = childTodoRows[0];
    if (childTodo) {
      try {
        mirroredToGoalie = await mirrorChildQuestionToGoalie(db, childTodo);
      } catch (err) {
        if (!("$client" in db)) throw err;
        console.warn(`[goal-bridge] mirror child question ${todoId} to goalie:`, err);
      }
    }
  }

  // Fire-and-forget push notification to the asked user. Suppressed for a goal
  // child's question ONLY when it was successfully mirrored to a live goalie (the
  // goalie mirror is then the single active notification); if there was no goalie
  // to route to, the human is the fallback responder and must be pinged. A
  // goalie's OWN ask_user is a goal-level human escalation, so it uses the
  // dedicated `goalInput` category (Goals B4) instead of the generic `question`
  // one, letting the user tune goal noise independently.
  const reachesAHuman = !isGoalChildEscalation || !mirroredToGoalie;

  if (reachesAHuman) {
    await withNotificationPublicationTransaction(db, async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, session.taskId))
        .for(TASK_ROW_LOCK);
      const [question] = await tx
        .select({ id: todos.id })
        .from(todos)
        .where(
          and(
            eq(todos.id, todoId),
            eq(todos.taskId, session.taskId),
            eq(todos.completed, false),
            eq(todos.targetType, "user"),
            eq(todos.targetUserId, args.targetUserId),
          ),
        )
        .limit(1);
      if (!question) return;
      await raiseUserQuestionNotification(tx, {
        session,
        targetUserId: args.targetUserId,
        todoId,
        content,
      });
    });
  }

  return { id: seq, todoId, replacedSeq };
}

/** Documents on one access request: the cap the tool input schema enforces per call. */
const DOCUMENT_ACCESS_MAX_DOCUMENTS = 20;

/** The `request_document_access` result before the tool turns it into a note. */
export interface DocumentAccessResult {
  id: number;
  todoId: string;
  outcome: DocumentAccessReplyOutcome;
}

/**
 * The single question an access request carries. It holds every message and
 * the full document list, so the todo's content, notification and `read`
 * all show the whole request.
 */
function documentAccessContent(request: DocumentAccessRequestJson): string {
  const documents = request.documents
    .map((document) => `- ${document.title} (${document.ref})`)
    .join("\n");
  return `${request.messages.join("\n\n")}\n\nDocuments:\n${documents}`;
}

function documentAccessQuestions(request: DocumentAccessRequestJson): UserQuestionItemsJson {
  return [{ content: documentAccessContent(request) }];
}

/**
 * Ask a user to grant this task documents. Coordinators only, and never a goal
 * goalie-owned child: its goalie asks, and a grant on the goal reaches every child. Merges
 * into and replaces the caller's open access request the way `ask_user` does
 * with questions; the two kinds never mix.
 */
export async function mcpRequestDocumentAccess(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { user: string; refs: readonly string[]; message: string; replace?: boolean },
): Promise<DocumentAccessResult> {
  if (session.role !== "coordinator") {
    throw new McpToolError("request_document_access is available to coordinators only");
  }
  if (
    !session.isGoalie &&
    session.goalEscalationTaskId != null &&
    (await descendantContentRoutesToParent(db, session.taskId, session.goalEscalationTaskId))
  ) {
    throw new McpToolError(
      "request_document_access is not available on a goal child; ask the goalie through ask_user",
    );
  }
  const requested = await resolveUserTargetForTask(db, {
    accountId: session.accountId,
    taskId: session.taskId,
    handle: parseUserWire(input.user) ?? input.user,
  });
  const documents = await resolveRequestableDocuments(db, session, input.refs);
  const candidate = await findOpenUserQuestionForMerge(db, {
    taskId: session.taskId,
    agentId: session.agentId,
    targetUserId: requested.id,
    parentTodoId: null,
    variant: "document_access",
  });
  const fresh: DocumentAccessRequestJson = { version: 1, documents, messages: [input.message] };
  const create = (replaced: UserQuestionRow | null) =>
    createUserQuestion(db, session, {
      questions: documentAccessQuestions(fresh),
      parentTodoId: null,
      targetUser: requested.name,
      targetUserId: requested.id,
      replaced,
      documentAccess: fresh,
    });

  if (input.replace === true) {
    const created = await create(candidate);
    return {
      id: created.id,
      todoId: created.todoId,
      outcome: created.replacedSeq
        ? { kind: "replaced", replacedSeq: created.replacedSeq }
        : { kind: "nothing_to_replace" },
    };
  }
  if (candidate?.documentAccess) {
    const merged = await appendToDocumentAccessRequest(db, session, {
      candidate,
      current: candidate.documentAccess,
      documents,
      message: input.message,
      targetUserId: requested.id,
    });
    if (merged) return merged;
  }
  const created = await create(null);
  return { id: created.id, todoId: created.todoId, outcome: { kind: "created" } };
}

/**
 * Append documents and a message to an open access request. Null when the
 * request cannot take them: the document list would pass the cap, or an answer,
 * dismissal or another append won the CAS first.
 */
async function appendToDocumentAccessRequest(
  db: AppDb,
  session: ResolvedMcpSession,
  args: {
    candidate: UserQuestionRow;
    current: DocumentAccessRequestJson;
    documents: DocumentAccessRequestJson["documents"];
    message: string;
    targetUserId: string;
  },
): Promise<DocumentAccessResult | null> {
  const { candidate, current } = args;
  const known = new Set(current.documents.map((document) => document.documentId));
  const added = args.documents.filter((document) => !known.has(document.documentId));
  const next: DocumentAccessRequestJson = {
    version: current.version + 1,
    documents: [...current.documents, ...added],
    messages: [...current.messages, args.message],
  };
  if (next.documents.length > DOCUMENT_ACCESS_MAX_DOCUMENTS) return null;
  const questions = documentAccessQuestions(next);
  const content = userQuestionContent(questions);
  const boundary = productionTaskEntityMutationBoundary(db);
  const settlement = await boundary.settleForPublication(
    withNotificationPublicationTransaction(db, (tx) =>
      boundary.mutateInTransaction(tx, session.taskId, async (ownerTx) => {
        markOutboxBearingTx(ownerTx);
        await ownerTx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, session.taskId))
          .for(TASK_ROW_LOCK);
        const [updated] = await ownerTx
          .update(todos)
          .set({ questions, content, choices: null, documentAccess: next })
          .where(
            and(
              eq(todos.id, candidate.id),
              eq(todos.taskId, session.taskId),
              eq(todos.completed, false),
              isNull(todos.pendingAnswer),
              sql`${todos.questions} IS NOT DISTINCT FROM ${candidate.questions === null ? null : JSON.stringify(candidate.questions)}::jsonb`,
              sql`${todos.documentAccess} = ${JSON.stringify(current)}::jsonb`,
            ),
          )
          .returning({ id: todos.id });
        if (!updated) return { value: null, sources: [] };
        await raiseUserQuestionNotification(ownerTx, {
          session,
          targetUserId: args.targetUserId,
          todoId: candidate.id,
          content,
        });
        return {
          value: true,
          sources: ["todos", "todos.detail", "todos.questions"] as const,
        };
      }),
    ),
    [session.taskId],
  );
  if (settlement.value === null) return null;
  await publishCommittedTaskMutation(db, {
    taskId: session.taskId,
    signals: [{ tag: "todoChanged" }, { tag: "userQuestionChanged" }],
    settlement,
  });
  return {
    id: candidate.seq,
    todoId: candidate.id,
    outcome: { kind: "merged", addedCount: added.length, totalCount: next.documents.length },
  };
}

const CHANNEL_ATTACHMENT_MAX_ITEMS = 20;

function channelAttachmentQuestions(request: ChannelAttachmentRequestJson): UserQuestionItemsJson {
  return [{ content: formatChannelAttachmentRequestQuestion(request) }];
}

/** Prepare repository items on the root handle, then enter the MCP mutation fence. */
export async function mcpRequestChannelAttachment(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { user: string; refs: readonly string[]; message: string; replace?: boolean },
  fence: FencedMutation,
) {
  if (session.role !== "coordinator" || (!session.isGoalie && session.goalEscalationTaskId != null))
    throw new McpToolError("request_channel_attachment is not available for this coordinator");
  if (!input.refs.length || input.refs.length > CHANNEL_ATTACHMENT_MAX_ITEMS)
    throw new McpToolError("Select between 1 and 20 forge items");
  const [scope] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(tasks.id, session.taskId),
        eq(tasks.projectId, session.projectId),
        eq(projects.accountId, session.accountId),
      ),
    );
  if (!scope) throw new McpToolError("Task not found");
  const requested = await resolveUserTargetForTask(db, {
    accountId: session.accountId,
    taskId: session.taskId,
    handle: parseUserWire(input.user) ?? input.user,
  });
  const prepared = await Promise.all(
    [...new Set(input.refs)].map(async (ref) => {
      try {
        return await prepareForgeItemAttachment(db, {
          projectId: session.projectId,
          taskId: session.taskId,
          ref,
        });
      } catch (error) {
        if (error instanceof ForgeItemsError) throw new McpToolError(error.code);
        throw error;
      }
    }),
  );
  return fence(async (writer) => {
    const attached = await writer
      .select({ logicalKey: taskChannels.logicalKey })
      .from(taskChannels)
      .where(
        and(
          eq(taskChannels.taskId, session.taskId),
          eq(taskChannels.status, "active"),
          notDetachedTombstone(taskChannels),
        ),
      );
    const known = new Set(attached.map(({ logicalKey }) => logicalKey));
    const items = [
      ...new Map(
        prepared
          .filter((result) => !known.has(result.logicalKey))
          .map(({ logicalKey, frozen, coordinates, item, ref, url }) => [
            logicalKey,
            {
              ref,
              url,
              title: item.title,
              provider: frozen.provider,
              host: coordinates.host,
              repoId: coordinates.repoId,
              targetKind: coordinates.targetKind,
              number: coordinates.number,
            },
          ]),
      ).values(),
    ];
    if (!items.length) return { note: "All requested channels are already attached." };
    const candidate = await findOpenUserQuestionForMerge(writer, {
      taskId: session.taskId,
      agentId: session.agentId,
      targetUserId: requested.id,
      parentTodoId: null,
      variant: "channel_attachment",
    });
    const fresh: ChannelAttachmentRequestJson = { version: 1, items, messages: [input.message] };
    if (!input.replace && candidate?.channelAttachment) {
      const current = candidate.channelAttachment;
      const sameRepository = current.items.every((item) =>
        items.some(
          ({ host, repoId, provider }) =>
            item.host === host && item.repoId === repoId && item.provider === provider,
        ),
      );
      const byRef = new Map(current.items.map((item) => [item.ref, item]));
      if (sameRepository) for (const item of items) byRef.set(item.ref, item);
      const next: ChannelAttachmentRequestJson = {
        version: current.version + 1,
        items: [...byRef.values()],
        messages: [...current.messages, input.message],
      };
      if (
        sameRepository &&
        next.items.length <= CHANNEL_ATTACHMENT_MAX_ITEMS &&
        (await appendToChannelAttachmentRequest(
          writer,
          session,
          candidate,
          current,
          next,
          requested.id,
        ))
      ) {
        return {
          id: candidate.seq,
          todoId: candidate.id,
          note: `Updated channel attachment request todo #${candidate.seq}.`,
        };
      }
    }
    const created = await createUserQuestion(writer, session, {
      questions: channelAttachmentQuestions(fresh),
      parentTodoId: null,
      targetUser: requested.name,
      targetUserId: requested.id,
      replaced: input.replace ? candidate : null,
      channelAttachment: fresh,
    });
    return {
      id: created.id,
      todoId: created.todoId,
      note: created.replacedSeq
        ? `Closed todo #${created.replacedSeq} and replaced it with channel attachment request todo #${created.id}.`
        : `Created channel attachment request todo #${created.id}. The user can attach all, some, or none of the requested channels.`,
    };
  });
}

async function appendToChannelAttachmentRequest(
  db: AppDb,
  session: ResolvedMcpSession,
  candidate: UserQuestionRow,
  current: ChannelAttachmentRequestJson,
  next: ChannelAttachmentRequestJson,
  targetUserId: string,
) {
  const questions = channelAttachmentQuestions(next);
  const content = userQuestionContent(questions);
  const boundary = productionTaskEntityMutationBoundary(db);
  const settlement = await boundary.settleForPublication(
    withNotificationPublicationTransaction(db, (tx) =>
      boundary.mutateInTransaction(tx, session.taskId, async (ownerTx) => {
        markOutboxBearingTx(ownerTx);
        await ownerTx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, session.taskId))
          .for(TASK_ROW_LOCK);
        await assertAskerExecutionGeneration(ownerTx, session);
        const [updated] = await ownerTx
          .update(todos)
          .set({ questions, content, choices: null, channelAttachment: next })
          .where(
            and(
              eq(todos.id, candidate.id),
              eq(todos.taskId, session.taskId),
              eq(todos.completed, false),
              isNull(todos.pendingAnswer),
              sql`${todos.channelAttachment} = ${JSON.stringify(current)}::jsonb`,
            ),
          )
          .returning({ id: todos.id });
        if (!updated) return { value: false, sources: [] };
        await raiseUserQuestionNotification(ownerTx, {
          session,
          targetUserId,
          todoId: candidate.id,
          content,
        });
        return { value: true, sources: ["todos", "todos.detail", "todos.questions"] as const };
      }),
    ),
    [session.taskId],
  );
  if (settlement.value)
    await publishCommittedTaskMutation(db, {
      taskId: session.taskId,
      signals: [{ tag: "todoChanged" }, { tag: "userQuestionChanged" }],
      settlement,
    });
  return settlement.value;
}

export async function mcpRaiseBlocker(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { content: string },
): Promise<{ id: number; todoId: string; queued?: boolean }> {
  if (session.role === "coordinator") {
    throw new McpToolError(
      "coordinator cannot raise a blocker; use ask_user or `todos assign AGENT --content TEXT`",
    );
  }
  const coordinator = await getCoordinatorAgentForTask(db, session.taskId);
  if (!coordinator) {
    throw new McpToolError("coordinator not found for this task");
  }
  const coordAgentId = coordinator.id;

  const coordRows = await db.select().from(agents).where(eq(agents.id, coordAgentId)).limit(1);
  const coord = coordRows[0];
  if (!coord) throw new McpToolError("coordinator not found");
  // Errored coordinators are no longer rejected here — deliverOrQueueToAgent
  // queues the blocker and triggers a guarded auto-respawn via tryAutoRespawn.

  const todoId = ulid();
  const seq = await commitTaskCardMutation(
    db,
    {
      taskId: session.taskId,
      writerKind: "todo",
      signals: [{ tag: "todoChanged" }],
    },
    async (tx) => {
      const rows = await tx
        .select({ m: max(todos.seq) })
        .from(todos)
        .where(eq(todos.taskId, session.taskId));
      const nextSeq = (rows[0]?.m ?? 0) + 1;
      await tx.insert(todos).values({
        id: todoId,
        taskId: session.taskId,
        seq: nextSeq,
        content: input.content,
        createdByAgentId: session.agentId,
        kind: "blocker",
        targetType: "agent",
        targetAgentId: coordAgentId,
      });
      await associateWireframeReferencesInTransaction(tx, {
        kind: "author_controlled_wireframe_text",
        markdown: input.content,
        taskId: session.taskId,
        actor: { kind: "agent" },
      });
      return nextSeq;
    },
  );

  const line = formatBlockerLine(session.agentWire, input.content, seq);
  const delivery = await deliverOrQueueToAgent(db, {
    taskId: session.taskId,
    targetAgentId: coordAgentId,
    payload: line,
    interruptAfterInput: false,
    kind: "blocker",
    refId: todoId,
    notificationId: `blocker:${todoId}`,
    sender: { agentId: session.agentId, wire: session.agentWire },
    todoSeq: seq,
    body: input.content,
    authorControlledWireframeText: {
      kind: "author_controlled_wireframe_text",
      markdown: input.content,
    },
  });
  return { id: seq, todoId, queued: queuedOrThrow(delivery, coord.wireName, seq) };
}
