import { activeConversationBranchRolloverSql } from "@/server/engine/results/conversation-branch-rollover-query";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { freezeDocumentAwareInput } from "@/server/engine/document-manifest";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { validatorMentionRefusal, chatMentionWitness } from "@/server/engine/validator-mention";
export { validatorMentionRefusal } from "@/server/engine/validator-mention";
import type { ChatMentionWitness } from "@/server/task-state/effects/intents";
import {
  assertChatRoutingActive,
  chatRoutingContext,
  assertChatValidationWitness,
  ChatRoutingRefused,
} from "@/server/engine/chat-routing-context";
import type { Tx } from "@/server/task-state/tx";
/**
 * Colleagues a user adds to a task from outside its workflow: the sidebar
 * Agents `+` and task-chat `@` mentions.
 *
 * A joined colleague is an ordinary `unknown` agent row. Nothing spawns it;
 * its first assignment does. The row itself is the record that the role is on
 * the task: validator topology and the joinable list both
 * read agent rows next to `workflow_roles`.
 */
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { TaskEntityMutationSettlementProof } from "@/server/task-state/entity-mutation";
import {
  agents,
  projects,
  roles,
  tasks,
  events,
  pendingAgentInputs,
  todos,
  validations,
  workflows,
} from "@/server/db/schema";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import {
  heldTaskPhase,
  mentionOwners,
  projectRoleRows,
  taskAgentRows,
  taskCoordinatorId,
} from "@/server/engine/mention-owners";
import { memoizeOwnerValue, type OwnerContext } from "@/server/task-state/owner-context";
import {
  McpToolError,
  deliverOrQueueToAgent,
  type DroppedInputCause,
  type DeliveryResult,
} from "@/server/engine/delivery";
import { assertForkConfigAvailable } from "@/server/engine/lifecycle";
import {
  formatAssignmentLine,
  formatValidationQuestionLine,
  formatColleagueJoinedNotice,
} from "@/server/engine/messages";
import { resolveNewAgentExecutionTarget } from "@/server/engine/agent-execution-repo";
import { resolveWorkerAgentConfig } from "@/server/engine/goal-validator-instances";
import { stableOwnerId } from "@/server/engine/plan-validation";
import { assertUnderCompactionCap, createSystemAssignment } from "@/server/engine/todo-create";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
  publishTaskEntitySources,
} from "@/server/engine/user-signals";
import { requestValidation } from "@/server/engine/validation";
import {
  replayValidationAdmissionTail,
  userRequestValidationId,
} from "@/server/engine/validation-rounds";
import { appendAgentCreatedBaseline } from "@/server/lifecycle/projector";
import { resolveTaskState } from "@/server/task-state/resolve";
import type { TaskPhase } from "@/lib/task-state/axes";
import { isManagerKind } from "@/lib/manager-task";

type AgentRow = typeof agents.$inferSelect;
type TaskRow = typeof tasks.$inferSelect;
type RoleRow = typeof roles.$inferSelect;

export interface JoinableRole {
  id: string;
  name: string;
  description: string;
  isValidator: boolean;
}

/** Phases in which a colleague may join or receive user work. */
export function colleaguePhaseOpen(phase: TaskPhase): boolean {
  return phase !== "setup" && phase !== "closed";
}

/** Coordinator notices are sent only here: any input in `assess` ends the review. */
export function coordinatorNoticePhase(phase: TaskPhase): boolean {
  return phase === "plan" || phase === "execute";
}

export function roleSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

/**
 * Project roles that may join this task. Empty before start, after close, for
 * a task with no workflow or coordinator, and for a Manager task, which never
 * takes colleagues.
 */
export async function listJoinableRoles(
  db: AppDb | Tx,
  taskId: string,
  options: { lockRows?: boolean; owners?: OwnerContext } = {},
): Promise<JoinableRole[]> {
  const bound = options.lockRows ? undefined : mentionOwners(db, options.owners);
  if (bound)
    return memoizeOwnerValue(bound.tx, bound.owners, `joinable-roles:${taskId}`, () =>
      readJoinableRoles(db, taskId, { owners: bound.owners }),
    );
  return readJoinableRoles(db, taskId, options);
}

async function loadJoinTask(
  db: AppDb | Tx,
  taskId: string,
): Promise<Pick<TaskRow, "kind" | "workflowId" | "projectId">> {
  const [task] = await db
    .select({ kind: tasks.kind, workflowId: tasks.workflowId, projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!task) throw new McpToolError("task not found");
  return task;
}

async function readJoinableRoles(
  db: AppDb | Tx,
  taskId: string,
  options: { lockRows?: boolean; owners?: OwnerContext },
): Promise<JoinableRole[]> {
  const bound = mentionOwners(db, options.owners);
  const task =
    bound?.owners.held(bound.tx, "task", taskId, {
      lock: "none",
      fields: ["kind", "workflowId", "projectId"],
    }) ?? (await loadJoinTask(db, taskId));
  if (task.workflowId === null || isManagerKind(task)) return [];
  const phase =
    heldTaskPhase(db, options.owners, taskId) ??
    (await resolveTaskState(db, taskId, options))?.phase;
  if (!phase || !colleaguePhaseOpen(phase)) return [];
  if ((await taskCoordinatorId(db, options.owners, taskId)) === null) return [];

  const [project] = await db
    .select({ managerRoleId: projects.managerRoleId })
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  const coordinatorRoles = await db
    .select({ id: workflows.coordinatorRoleId })
    .from(workflows)
    .where(eq(workflows.projectId, task.projectId));
  const excluded = new Set<string>(coordinatorRoles.map((row) => row.id));
  if (project?.managerRoleId) excluded.add(project.managerRoleId);
  const onTask = bound
    ? await taskAgentRows(db, options.owners, taskId)
    : await db.select({ roleId: agents.roleId }).from(agents).where(eq(agents.taskId, taskId));
  for (const row of onTask) excluded.add(row.roleId);

  const candidates = bound
    ? (await projectRoleRows(db, options.owners, task.projectId))
        .filter((role) => role.deletedAt === null)
        .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    : await db
        .select({
          id: roles.id,
          name: roles.name,
          description: roles.description,
          isValidator: roles.isValidator,
        })
        .from(roles)
        .where(and(eq(roles.projectId, task.projectId), isNull(roles.deletedAt)))
        .orderBy(roles.name);
  return candidates
    .filter((role) => !excluded.has(role.id))
    .map((role) => ({
      id: role.id,
      name: role.name,
      description: role.description,
      isValidator: role.isValidator,
    }));
}

export interface JoinOutcome {
  agent: AgentRow;
  role: RoleRow;
  /** False when the role already had an agent on the task. */
  joined: boolean;
}

/**
 * The adapter and model a joining `role` would run with on this task. Throws
 * `McpToolError` when the task's runtime does not offer them.
 */
export async function resolveColleagueAgentConfig(
  db: AppDb | Tx,
  task: Pick<
    TaskRow,
    "id" | "projectId" | "workflowId" | "workerAgentOverrides" | "runtimeId" | "createdBy"
  >,
  role: Pick<RoleRow, "id" | "agent">,
): Promise<AgentRow["agentConfig"]> {
  if (task.workflowId === null) throw new McpToolError("task has no workflow");
  const [wf] = await db
    .select({ agentOverrides: workflows.agentOverrides })
    .from(workflows)
    .where(eq(workflows.id, task.workflowId))
    .limit(1);
  const agentConfig = resolveWorkerAgentConfig(
    task.workerAgentOverrides,
    wf?.agentOverrides ?? null,
    role.id,
    role.agent,
  );
  await assertForkConfigAvailable(db, task, agentConfig);
  return agentConfig;
}

/**
 * Add an agent of `roleId` to the task. Idempotent per role: when the role
 * already has an agent here, that agent is returned and nothing is written.
 */
export async function joinColleague(
  db: AppDb,
  input: { taskId: string; roleId: string; participantUserId?: string },
): Promise<JoinOutcome> {
  const first = db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.taskId, tasks.id), eq(agents.roleId, roles.id)))
    .orderBy(agents.instanceIndex, agents.id)
    .limit(1);
  const [owner] = await db
    .select({ task: tasks, role: roles, existing: agents })
    .from(tasks)
    .leftJoin(roles, and(eq(roles.id, input.roleId), eq(roles.projectId, tasks.projectId)))
    .leftJoin(agents, eq(agents.id, first))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (!owner) throw new McpToolError("task not found");
  const { task, role, existing } = owner;
  if (!role) throw new McpToolError("role not found");
  if (existing) return { agent: existing, role, joined: false };

  const joinable = await listJoinableRoles(db, input.taskId);
  if (!joinable.some((candidate) => candidate.id === role.id)) {
    throw new McpToolError(`${role.name} cannot join this task`);
  }
  const agentConfig = await resolveColleagueAgentConfig(db, task, role);

  const takenWires = new Set(
    (
      await db.select({ wireName: agents.wireName }).from(agents).where(eq(agents.taskId, task.id))
    ).map((row) => row.wireName),
  );
  const slug = roleSlug(role.name);
  let wireName = slug;
  for (let n = 2; takenWires.has(wireName); n++) wireName = `${slug}_${String(n)}`;

  const boundary = productionTaskEntityMutationBoundary(db);
  const publishJoined = async (root: AppDb, settlement: TaskEntityMutationSettlementProof) => {
    await publishCommittedTaskMutation(root, {
      taskId: task.id,
      signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
      settlement,
    });
    if (task.goalTaskId) {
      await publishTaskEntitySources(root, [
        { taskId: task.goalTaskId, sources: ["agents.goal_execution"] },
      ]);
    }
  };
  // The join's publications belong to its commit's publication group.
  const publication = { collected: false };
  const settlement = await boundary.settleForPublication(
    db.transaction(async (tx) => {
      const commit = await boundary.mutateInTransaction(tx, task.id, async (tx) => {
        await assertChatRoutingActive(tx, task.id);
        // The task lock serializes joins and rollover arming.
        const [owner] = await tx
          .select({
            task: tasks,
            agent: agents,
            rolloverActive: activeConversationBranchRolloverSql(tasks.id),
          })
          .from(tasks)
          .leftJoin(agents, and(eq(agents.taskId, tasks.id), eq(agents.roleId, role.id)))
          .where(eq(tasks.id, task.id))
          .limit(1);
        if (!owner) throw new McpToolError("task not found");
        if (owner.agent) return { value: { agent: owner.agent, joined: false }, sources: [] };
        const executionTarget = await resolveNewAgentExecutionTarget(
          tx,
          owner.task.projectId,
          role.id,
          owner.task.codeTarget ? "required" : owner.task.deliveryCode,
          owner.task,
        );
        if (
          executionTarget.snapshot.kind === "git" &&
          !executionTarget.snapshot.readOnly &&
          owner.rolloverActive
        )
          throw new McpToolError(
            "Wait for conversation branch rollover before joining a writable colleague",
          );
        const [row] = await tx
          .insert(agents)
          .values({
            taskId: task.id,
            roleId: role.id,
            state: "unknown",
            agentConfig,
            worktreePath: "",
            branchName: "",
            wireName,
            instanceIndex: 1,
            executionRepo: executionTarget.snapshot,
            executionProjectId: executionTarget.snapshot.projectId,
          })
          .returning();
        if (!row) throw new Error("joinColleague: agent insert returned no row");
        if (input.participantUserId)
          await recordHumanTaskAction(tx, { taskId: task.id, userId: input.participantUserId });

        await appendAgentCreatedBaseline(tx, {
          taskId: task.id,
          agentId: row.id,
          executionGeneration: row.executionGeneration,
          source: "system",
        });
        return { value: { agent: row, joined: true }, sources: ["agents"] };
      });
      if (commit.value.joined)
        publication.collected = boundary.publishAfterCommit(
          tx,
          commit,
          [task.id],
          "join",
          publishJoined,
        );
      return commit;
    }),
    [task.id],
  );
  const inserted = settlement.value;
  if (inserted.joined && !publication.collected) await publishJoined(db, settlement);
  return { agent: inserted.agent, role, joined: inserted.joined };
}

export async function firstAgentOfRole(
  db: AppDb,
  taskId: string,
  roleId: string,
): Promise<AgentRow | null> {
  const [row] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.roleId, roleId)))
    .orderBy(agents.instanceIndex, agents.id)
    .limit(1);
  return row ?? null;
}

/**
 * Tell the coordinator a colleague joined. Skipped outside `plan`/`execute`
 * and for a validator on a non-goal task: the control plane drives those.
 */
export async function notifyColleagueJoined(
  db: AppDb,
  input: { task: TaskRow; agent: AgentRow; role: RoleRow; userWire: string },
): Promise<DeliveryResult | undefined> {
  const goalValidator = input.role.isValidator && input.task.kind === "goal";
  if (input.role.isValidator && !goalValidator) return;
  const state = await resolveTaskState(db, input.task.id);
  if (!state || !coordinatorNoticePhase(state.phase)) return;
  const coordinator = await getCoordinatorAgentForTask(db, input.task.id);
  if (!coordinator) return;
  return deliverOrQueueToAgent(db, {
    taskId: input.task.id,
    targetAgentId: coordinator.id,
    payload: formatColleagueJoinedNotice({
      userWire: input.userWire,
      agentWire: input.agent.wireName,
      roleName: input.role.name,
      roleDescription: input.role.description,
      goalValidator,
    }),
    interruptAfterInput: false,
    kind: "colleague_joined_notice",
    notificationId: `colleague-joined:${String(input.agent.id)}`,
  });
}

/**
 * Refuse a user-made worker assignment before anything is written: the phase
 * must be open, the target a worker, and under its compaction cap.
 */
export async function assertUserAssignable(
  db: AppDb | Tx,
  input: {
    task: Pick<TaskRow, "id" | "projectId">;
    phase: TaskPhase;
    agent: Pick<AgentRow, "id" | "wireName" | "agentConfig">;
    isValidator: boolean;
  },
): Promise<void> {
  if (!colleaguePhaseOpen(input.phase)) {
    throw new McpToolError(
      `cannot assign @${input.agent.wireName} while the task is ${input.phase}`,
    );
  }
  if (input.agent.wireName === "coordinator") {
    throw new McpToolError("the coordinator cannot be assigned from chat");
  }
  if (input.isValidator) {
    throw new McpToolError(`@${input.agent.wireName} is a validator`);
  }
  await assertUnderCompactionCap(db, {
    projectId: input.task.projectId,
    taskId: input.task.id,
    agent: input.agent,
  });
}

/**
 * Open an assignment on a worker in the coordinator's name. Idempotent per
 * chat command and worker: the todo id is derived from both.
 */
export async function assignFromUser(
  db: AppDb,
  input: {
    task: TaskRow;
    coordinator: AgentRow;
    agent: AgentRow;
    content: string;
    commandId: string;
    userId: string;
  },
): Promise<{ seq: number; dropped?: DroppedInputCause }> {
  const context = chatRoutingContext.getStore();
  const retry = context && context.origin.attemptId !== context.origin.userChatEventId;
  const commands = context
    ? await routingAttemptIds(db, input.task.id, context.origin.userChatEventId)
    : [];
  const base = `mention-assign:${input.commandId}:${String(input.agent.id)}`;
  const candidates = [
    stableOwnerId("todo", base),
    ...commands.map((id) => stableOwnerId("todo", `${base}:${id}`)),
  ];
  const existingRows = await db
    .select()
    .from(todos)
    .where(inArray(todos.id, candidates))
    .orderBy(todos.createdAt, todos.seq);
  const existing = existingRows.at(-1);
  let todoId = stableOwnerId("todo", base);
  if (existing) {
    if (!retry) {
      const [covered] = await db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.taskId, input.task.id),
            eq(events.agentId, input.agent.id),
            eq(events.eventType, "SystemInput"),
            sql`${events.payload}->>'kind' = 'assignment'`,
            sql`(${events.payload}->>'todoSeq')::integer = ${existing.seq}`,
          ),
        )
        .limit(1);
      if (!covered && context && !existing.completed) {
        const delivery = await redeliverRoutingTodo(db, {
          taskId: input.task.id,
          todoId: existing.id,
          targetAgentId: input.agent.id,
          coordinator: input.coordinator,
          attemptId: context.origin.attemptId,
        });
        if (delivery?.outcome === "dropped") return { seq: existing.seq, dropped: delivery.cause };
      }
      return { seq: existing.seq };
    }
    if (!existing.completed) {
      const delivery = await redeliverRoutingTodo(db, {
        taskId: input.task.id,
        todoId: existing.id,
        targetAgentId: input.agent.id,
        coordinator: input.coordinator,
        attemptId: context.origin.attemptId,
      });
      if (delivery)
        return delivery.outcome === "dropped"
          ? { seq: existing.seq, dropped: delivery.cause }
          : { seq: existing.seq };
    }
    todoId = stableOwnerId("todo", `${base}:${context.origin.attemptId}`);
  }
  const { seq, delivery } = await createSystemAssignment(db, {
    taskId: input.task.id,
    assignerAgentId: input.coordinator.id,
    assignerWire: input.coordinator.wireName,
    targetAgentId: input.agent.id,
    content: input.content,
    todoId,
    delivery: {
      assessmentResume: { userId: input.userId, source: "user", ingress: "browser" },
    },
    reviveAsUser: { commandId: input.commandId },
  });
  return delivery.outcome === "dropped" ? { seq, dropped: delivery.cause } : { seq };
}

export type UserValidationOutcome =
  /** `validatorWire` names the fresh instance the pass runs on. */
  | { kind: "started"; validation: "plan" | "result"; validatorWire: string }
  | { kind: "warning"; message: string; cause?: ChatRoutingRefused["causeCode"] };

/**
 * Run the validation flow for a validator mentioned with text: plan validation
 * in `plan`, code review of the current Result attempt otherwise. A round that
 * already runs on that target takes a fresh instance of the validator's role as one more pass; a parked
 * review admits the pass and its assignment wakes the task. Every refusal
 * becomes a warning so the rest of the message still routes.
 */
export async function requestUserValidation(
  db: AppDb,
  input: {
    task: TaskRow;
    validator: AgentRow;
    text: string;
    commandId: string;
    eventId: string;
    userId?: string;
    witness?: ChatMentionWitness;
    requireWitness?: boolean;
  },
): Promise<UserValidationOutcome> {
  const { task, validator } = input;
  const context = chatRoutingContext.getStore();
  const retry = context && context.origin.attemptId !== context.origin.userChatEventId;
  const previous = context
    ? await routingAttemptIds(db, task.id, context.origin.userChatEventId)
    : [];
  const ids = [input.commandId, ...previous];
  const ownRows = await db
    .select()
    .from(validations)
    .where(
      inArray(
        validations.id,
        ids.map((id) => userRequestValidationId(`mention:${id}:${String(validator.id)}`)),
      ),
    )
    .orderBy(validations.createdAt, validations.number);
  const own = ownRows.at(-1);
  if (own && (!retry || own.status === "queued" || own.status === "running")) {
    // Retained admissions replay before legacy witness checks.
    const replay = async (): Promise<UserValidationOutcome> => {
      await db.transaction(async (tx) => {
        await assertChatRoutingActive(tx, task.id);
        if (context)
          await tx
            .update(pendingAgentInputs)
            .set({ chatOrigin: context.origin })
            .where(
              and(
                eq(pendingAgentInputs.taskId, task.id),
                eq(pendingAgentInputs.notificationId, `validation:${own.id}:assignment`),
                isNull(pendingAgentInputs.chatOrigin),
              ),
            );
      });
      if (retry && own.assignmentTodoId) {
        const coordinator = await getCoordinatorAgentForTask(db, task.id);
        if (coordinator) {
          const delivery = await redeliverRoutingTodo(db, {
            taskId: task.id,
            todoId: own.assignmentTodoId,
            targetAgentId: own.validatorAgentId ?? validator.id,
            coordinator,
            attemptId: context.origin.attemptId,
            validationId: own.id,
          });
          if (!delivery)
            return {
              kind: "warning",
              cause: "validation_refused",
              message: "The validation assignment is no longer open",
            };
        }
      }
      await replayValidationAdmissionTail(db, own.id);
      return {
        kind: "started",
        validation: own.kind,
        validatorWire: await passValidatorWire(db, own.validatorAgentId, validator.wireName),
      };
    };
    return context
      ? chatRoutingContext.run({ ...context, validateWitness: false }, replay)
      : replay();
  }
  const refusal = await validatorMentionRefusal(db, { task });
  if (refusal && !input.requireWitness)
    return { kind: "warning", cause: "validation_refused", message: refusal };
  const witness = input.requireWitness
    ? input.witness
    : (input.witness ?? (await chatMentionWitness(db, task.id)));
  try {
    await assertChatValidationWitness(db, task.id, witness);
  } catch (error) {
    if (error instanceof ChatRoutingRefused)
      return { kind: "warning", cause: error.causeCode, message: error.message };
    throw error;
  }
  if (refusal) return { kind: "warning", cause: "validation_refused", message: refusal };
  if (!witness) throw new Error("validation witness is required");
  const coordinator = await getCoordinatorAgentForTask(db, task.id);
  if (!coordinator)
    return { kind: "warning", cause: "validation_refused", message: "The task has no coordinator" };
  const kind = witness.kind === "plan" ? "plan" : "result";
  const target = witness;
  const commandId = `mention:${retry ? context.origin.attemptId : input.commandId}:${String(validator.id)}`;
  let validationId: string;
  try {
    ({ validationId } = await requestValidation(db, {
      taskId: task.id,
      kind,
      automatic: false,
      commandId,
      ingress: "browser",
      renderedRequest: {
        target,
        coordinator: { id: coordinator.id, executionGeneration: coordinator.executionGeneration },
        validatorRoleId: validator.roleId,
      },
      userInstructions: input.text,
      validatorAgentId: validator.id,
      joinActiveRound: true,
      ...(input.userId === undefined ? {} : { requesterUserId: input.userId }),
    }));
  } catch (error) {
    if (error instanceof McpToolError) {
      return {
        kind: "warning",
        message: `@${validator.wireName}: ${error.message.replace(/\.$/, "")}; no validation was started`,
      };
    }
    throw error;
  }
  const [pass] = await db
    .select({ validatorAgentId: validations.validatorAgentId })
    .from(validations)
    .where(eq(validations.id, validationId))
    .limit(1);
  return {
    kind: "started",
    validation: kind,
    validatorWire: await passValidatorWire(db, pass?.validatorAgentId ?? null, validator.wireName),
  };
}

/** Wire name of the instance a pass runs on, else the mentioned validator's. */
async function passValidatorWire(
  db: AppDb,
  validatorAgentId: number | null,
  fallback: string,
): Promise<string> {
  if (validatorAgentId === null) return fallback;
  const [agent] = await db
    .select({ wireName: agents.wireName })
    .from(agents)
    .where(eq(agents.id, validatorAgentId))
    .limit(1);
  return agent?.wireName ?? fallback;
}

/** Retry identities retained by this chat, in journal order. */
async function routingAttemptIds(db: AppDb, taskId: string, eventId: string): Promise<string[]> {
  const rows = await db
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.eventType, "UserChatRouteRetried"),
        sql`${events.payload}->>'triggeringEventId' = ${eventId}`,
      ),
    )
    .orderBy(events.id);
  return rows.flatMap((row) =>
    row.payload.type === "UserChatRouteRetried" ? [row.payload.attemptId] : [],
  );
}

/** Reserve an open obligation again, while preserving its todo/pass identity. */
async function redeliverRoutingTodo(
  db: AppDb,
  input: {
    taskId: string;
    todoId: string;
    targetAgentId: number;
    coordinator: AgentRow;
    attemptId: string;
    validationId?: string;
  },
): Promise<Awaited<ReturnType<typeof deliverOrQueueToAgent>> | null> {
  const notificationId = `chat-redelivery:${input.attemptId}:${input.todoId}`;
  const reserved = await db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK);
    await assertChatRoutingActive(tx, input.taskId);
    const [todo] = await tx
      .select()
      .from(todos)
      .where(and(eq(todos.id, input.todoId), eq(todos.taskId, input.taskId)))
      .for("update")
      .limit(1);
    if (!todo || todo.completed) return null;
    if (input.validationId) {
      const [pass] = await tx
        .select({ status: validations.status })
        .from(validations)
        .where(eq(validations.id, input.validationId))
        .for("update")
        .limit(1);
      if (!pass || (pass.status !== "queued" && pass.status !== "running")) return null;
    }
    const [existing] = await tx
      .select()
      .from(pendingAgentInputs)
      .where(
        or(
          eq(pendingAgentInputs.notificationId, notificationId),
          and(
            eq(pendingAgentInputs.taskId, input.taskId),
            eq(pendingAgentInputs.refId, input.todoId),
            sql`${pendingAgentInputs.chatOrigin}->>'attemptId' = ${input.attemptId}`,
          ),
        ),
      )
      .limit(1);
    if (existing)
      return {
        todo,
        payload: existing.payload,
        event: undefined,
        notificationId: existing.notificationId ?? notificationId,
      };
    const payload = input.validationId
      ? formatValidationQuestionLine(input.coordinator.wireName, todo.content, todo.seq)
      : formatAssignmentLine(input.coordinator.wireName, todo.content, todo.seq);
    const [target] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, input.targetAgentId), eq(agents.taskId, input.taskId)))
      .for("update")
      .limit(1);
    if (!target) throw new McpToolError("assignment target not found");
    const frozen = await freezeDocumentAwareInput(tx, {
      taskId: input.taskId,
      agentId: target.id,
      agentWireName: target.wireName,
      payload,
    });

    const queued = await insertPendingAgentInput(
      tx,
      {
        id: notificationId,
        taskId: input.taskId,
        targetAgentId: input.targetAgentId,
        payload: frozen.payload,
        documentManifest: frozen.documentManifest,
        kind: input.validationId ? "question" : "assignment",
        refId: todo.id,
        notificationId,
      },
      {
        emit: {
          kind: input.validationId ? "validation_assignment" : "assignment",
          sender: { agentId: input.coordinator.id, wire: input.coordinator.wireName },
          todoSeq: todo.seq,
          body: todo.content,
        },
      },
    );
    return { todo, payload: frozen.payload, event: queued.event, notificationId };
  });
  if (!reserved) return null;
  if (reserved.event) await publishInsertedTaskEvent(db, reserved.event);
  return deliverOrQueueToAgent(db, {
    taskId: input.taskId,
    targetAgentId: input.targetAgentId,
    payload: reserved.payload,
    interruptAfterInput: false,
    kind: input.validationId ? "question" : "assignment",
    refId: input.todoId,
    notificationId: reserved.notificationId,
    reservedNotificationId: reserved.notificationId,
  });
}
