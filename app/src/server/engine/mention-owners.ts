/**
 * Mention admission reads through the chat transaction's owner context: the
 * task's agents and the project's roles load once per context, the phase and
 * coordinator come from the post-lock facts. Every helper falls back to its own
 * query when no context (or no fresh entry) is available.
 */
import { and, desc, eq, isNotNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, plans, roles, taskResults, tasks } from "@/server/db/schema";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import type { ChatMentionWitness } from "@/server/task-state/effects/intents";
import {
  memoizeOwnerValue,
  type OwnerContext,
  type TaskStateOwner,
} from "@/server/task-state/owner-context";
import type { Tx } from "@/server/task-state/tx";

/** The agent fields mention admission and joinability read. */
const MENTION_AGENT_COLUMNS = {
  id: agents.id,
  roleId: agents.roleId,
  wireName: agents.wireName,
  instanceIndex: agents.instanceIndex,
  agentConfig: agents.agentConfig,
  validatorRecycleToken: agents.validatorRecycleToken,
  validatorRecycleStopConfirmedAt: agents.validatorRecycleStopConfirmedAt,
};
export type MentionAgent = Pick<typeof agents.$inferSelect, keyof typeof MENTION_AGENT_COLUMNS>;

/** The role fields mention admission and joinability read. */
const MENTION_ROLE_COLUMNS = {
  id: roles.id,
  name: roles.name,
  description: roles.description,
  isValidator: roles.isValidator,
  deletedAt: roles.deletedAt,
  agent: roles.agent,
};
export type MentionRole = Pick<typeof roles.$inferSelect, keyof typeof MENTION_ROLE_COLUMNS>;

/** The task fields mention admission reads (kind, workflow overrides, runtime placement). */
const MENTION_TASK_COLUMNS = {
  id: tasks.id,
  projectId: tasks.projectId,
  kind: tasks.kind,
  workflowId: tasks.workflowId,
  workerAgentOverrides: tasks.workerAgentOverrides,
  runtimeId: tasks.runtimeId,
  createdBy: tasks.createdBy,
};
export type MentionTask = Pick<typeof tasks.$inferSelect, keyof typeof MENTION_TASK_COLUMNS>;

export async function readMentionTask(
  db: AppDb | Tx,
  taskId: string,
): Promise<MentionTask | undefined> {
  const [task] = await db
    .select(MENTION_TASK_COLUMNS)
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  return task;
}

/** The context, only when it is bound to exactly this handle. */
export function mentionOwners(
  db: AppDb | Tx,
  owners: OwnerContext | undefined,
): { tx: Tx; owners: OwnerContext } | undefined {
  return owners?.tx === db ? { tx: owners.tx, owners } : undefined;
}

/** Current phase from the held task-state row, or undefined to resolve it. */
export function heldTaskPhase(
  db: AppDb | Tx,
  owners: OwnerContext | undefined,
  taskId: string,
): TaskStateOwner["phase"] | undefined {
  const bound = mentionOwners(db, owners);
  return bound?.owners.held(bound.tx, "taskState", taskId, { lock: "none", fields: ["phase"] })
    ?.phase;
}

/** The coordinator id from post-lock facts, or the coordinator lookup. */
export async function taskCoordinatorId(
  db: AppDb | Tx,
  owners: OwnerContext | undefined,
  taskId: string,
): Promise<number | null> {
  const bound = mentionOwners(db, owners);
  const facts = bound?.owners.held(bound.tx, "taskFacts", taskId, {
    lock: "none",
    fields: ["coordinatorId"],
  });
  if (facts) return facts.coordinatorId;
  return (await getCoordinatorAgentForTask(db, taskId))?.id ?? null;
}

export function taskAgentRows(
  db: AppDb | Tx,
  owners: OwnerContext | undefined,
  taskId: string,
): Promise<MentionAgent[]> {
  const load = () =>
    db
      .select(MENTION_AGENT_COLUMNS)
      .from(agents)
      .where(eq(agents.taskId, taskId))
      .orderBy(agents.instanceIndex, agents.id);
  const bound = mentionOwners(db, owners);
  return bound ? memoizeOwnerValue(bound.tx, bound.owners, `task-agents:${taskId}`, load) : load();
}

export function projectRoleRows(
  db: AppDb | Tx,
  owners: OwnerContext | undefined,
  projectId: string,
): Promise<MentionRole[]> {
  const load = () =>
    db.select(MENTION_ROLE_COLUMNS).from(roles).where(eq(roles.projectId, projectId));
  const bound = mentionOwners(db, owners);
  return bound
    ? memoizeOwnerValue(bound.tx, bound.owners, `project-roles:${projectId}`, load)
    : load();
}

/** Phase and cycle from the held task-state row, or undefined to resolve them. */
export function heldTaskPhaseCycle(
  db: AppDb | Tx,
  owners: OwnerContext | undefined,
  taskId: string,
): Pick<TaskStateOwner, "phase" | "cycle"> | undefined {
  const bound = mentionOwners(db, owners);
  return (
    bound?.owners.held(bound.tx, "taskState", taskId, {
      lock: "none",
      fields: ["phase", "cycle"],
    }) ?? undefined
  );
}

/**
 * The submitted plan or Result attempt a validator mention would review, for a
 * task that is not closed: the current plan of this cycle, else the newest open
 * Result with a current attempt.
 */
export async function readChatMentionWitness(
  db: AppDb | Tx,
  taskId: string,
  state: Pick<TaskStateOwner, "phase" | "cycle">,
): Promise<ChatMentionWitness | undefined> {
  if (state.phase === "plan") {
    const [plan] = await db
      .select({ id: plans.id })
      .from(plans)
      .where(and(eq(plans.taskId, taskId), eq(plans.isCurrent, true), eq(plans.cycle, state.cycle)))
      .limit(1);
    return plan ? { kind: "plan", planId: plan.id } : undefined;
  }
  const [result] = await db
    .select({ id: taskResults.id, currentAttemptId: taskResults.currentAttemptId })
    .from(taskResults)
    .where(
      and(
        eq(taskResults.taskId, taskId),
        eq(taskResults.state, "open"),
        isNotNull(taskResults.currentAttemptId),
      ),
    )
    .orderBy(desc(taskResults.number))
    .limit(1);
  return result?.currentAttemptId
    ? { kind: "result_attempt", resultId: result.id, attemptId: result.currentAttemptId }
    : undefined;
}
