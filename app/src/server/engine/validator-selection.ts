import { lockGoalChildParentRows } from "./goal-child-locks";
import {
  isRootCollabTask,
  lockRootCollabTaskRows,
  lockTaskBatch,
  parentFirstTaskOrder,
} from "@/server/task-state/task-batch-locks";
import {
  readTaskExecutionPaused,
  readTaskPauseApplicabilityTaskIds,
} from "@/server/task-state/pause-policy";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { isReversibleIdleRest } from "./idle-agent-rest";
import { and, asc, eq, inArray, notExists } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  roles,
  taskStates,
  tasks,
  validations,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { automaticRecoveryRefusal } from "@/server/db/lifecycle";
import { McpToolError } from "@/server/engine/delivery";
import { roleSlug } from "@/server/ids/wire";
import { lockRuntimeCapacityId } from "@/server/task-state/runtime-capacity";
import type { Tx } from "@/server/task-state/tx";

export interface ValidatorRoleTarget {
  id: string;
  name: string;
  slug: string;
}

export interface ValidatorTopology {
  taskId: string;
  workflowId: string;
  eligibleRoles: ValidatorRoleTarget[];
  defaultRole: ValidatorRoleTarget | null;
}

export type ValidatorTargetRefusalCode =
  | "target_task_not_found"
  | "validator_owner_task_not_found"
  | "project_mismatch"
  | "no_validator_roles"
  | "ambiguous_validator_role"
  | "validator_role_not_found";

export interface ValidatorRoleRefusal {
  ok: false;
  code: ValidatorTargetRefusalCode;
  message: string;
  eligibleRoles: ValidatorRoleTarget[];
}

/** Validator role selectors normalize like every other role slug. */
export const normalizeValidatorRoleSlug = roleSlug;

/**
 * Validator roles a task may run passes with. None for a Manager task: it
 * never takes a validator, even one that joined before that rule.
 */
async function readValidatorRoleRows(
  db: AppDb | Tx,
  input: { taskId: string; workflowId: string },
): Promise<{
  workflowRows: { id: string; name: string }[];
  /** Validator roles of agents on the task, earliest agent first. */
  joinedRows: { id: string; name: string }[];
}> {
  const notManagerTask = notExists(
    db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, input.taskId), eq(tasks.kind, "manager"))),
  );
  const workflowRows = await db
    .select({ id: roles.id, name: roles.name })
    .from(workflowRoles)
    .innerJoin(roles, eq(roles.id, workflowRoles.roleId))
    .where(
      and(
        eq(workflowRoles.workflowId, input.workflowId),
        eq(roles.isValidator, true),
        notManagerTask,
      ),
    );
  const agentRows = await db
    .select({ id: roles.id, name: roles.name })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(and(eq(agents.taskId, input.taskId), eq(roles.isValidator, true), notManagerTask))
    .orderBy(asc(agents.id));
  const seen = new Set<string>();
  const joinedRows = agentRows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
  return { workflowRows, joinedRows };
}

function mergeValidatorRoles(
  ...groups: { id: string; name: string }[][]
): { id: string; name: string }[] {
  const byId = new Map<string, { id: string; name: string }>();
  for (const row of groups.flat()) byId.set(row.id, row);
  return [...byId.values()].sort((a, b) =>
    a.name === b.name ? a.id.localeCompare(b.id) : a.name.localeCompare(b.name),
  );
}

/** The workflow's own default validator: its configured default when that is
 *  one of its validator roles, else its sole validator role. */
function workflowDefaultValidatorRoleId(
  defaultValidatorRoleId: string | null,
  validatorRoleIds: readonly string[],
): string | null {
  return (
    validatorRoleIds.find((id) => id === defaultValidatorRoleId) ??
    (validatorRoleIds.length === 1 ? (validatorRoleIds[0] ?? null) : null)
  );
}

/** Workflows a new regular task would validate on: those with their own
 *  default validator. Two queries for any number of workflows. */
export async function workflowsWithDefaultValidator(
  db: AppDb | Tx,
  workflowIds: readonly string[],
): Promise<Set<string>> {
  if (workflowIds.length === 0) return new Set();
  const defaults = await db
    .select({ id: workflows.id, defaultValidatorRoleId: workflows.defaultValidatorRoleId })
    .from(workflows)
    .where(inArray(workflows.id, [...workflowIds]));
  const validatorRows = await db
    .select({ workflowId: workflowRoles.workflowId, roleId: roles.id })
    .from(workflowRoles)
    .innerJoin(roles, eq(roles.id, workflowRoles.roleId))
    .where(and(inArray(workflowRoles.workflowId, [...workflowIds]), eq(roles.isValidator, true)));
  return new Set(
    defaults
      .filter(
        (wf) =>
          workflowDefaultValidatorRoleId(
            wf.defaultValidatorRoleId,
            validatorRows.filter((row) => row.workflowId === wf.id).map((row) => row.roleId),
          ) !== null,
      )
      .map((wf) => wf.id),
  );
}

/**
 * Validator topology of a task under `workflowId`, readable before the task
 * row exists or while a workflow switch is pending. The default is the
 * workflow's default validator, else its sole validator role, else (for a
 * workflow with no validator role) the first validator added to the task.
 */
export async function validatorTopologyForWorkflow(
  db: AppDb | Tx,
  input: { taskId: string; workflowId: string },
): Promise<ValidatorTopology> {
  const [workflow] = await db
    .select({ defaultValidatorRoleId: workflows.defaultValidatorRoleId })
    .from(workflows)
    .where(eq(workflows.id, input.workflowId))
    .limit(1);
  const { workflowRows, joinedRows } = await readValidatorRoleRows(db, input);
  const eligibleRoles = mergeValidatorRoles(workflowRows, joinedRows).map((role) => ({
    ...role,
    slug: normalizeValidatorRoleSlug(role.name),
  }));
  const defaultRoleId =
    workflowDefaultValidatorRoleId(
      workflow?.defaultValidatorRoleId ?? null,
      workflowRows.map((role) => role.id),
    ) ?? (workflowRows.length === 0 ? joinedRows[0]?.id : undefined);
  const defaultRole = eligibleRoles.find((role) => role.id === defaultRoleId) ?? null;
  return { taskId: input.taskId, workflowId: input.workflowId, eligibleRoles, defaultRole };
}

export async function validatorTopologyFor(
  db: AppDb | Tx,
  taskId: string,
): Promise<ValidatorTopology> {
  const [owner] = await db
    .select({ workflowId: tasks.workflowId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!owner?.workflowId) throw new Error("validator owner task not found");
  return validatorTopologyForWorkflow(db, { taskId, workflowId: owner.workflowId });
}

function refusal(
  code: ValidatorTargetRefusalCode,
  message: string,
  eligibleRoles: ValidatorRoleTarget[] = [],
): ValidatorRoleRefusal {
  return { ok: false, code, message, eligibleRoles };
}

export type ValidatorRoleResolution =
  | { ok: true; role: ValidatorRoleTarget; topology: ValidatorTopology }
  | ValidatorRoleRefusal;

/** Resolve the validator role a request names, or the default, without picking an agent. */
export async function resolveValidatorRole(
  db: AppDb | Tx,
  input: {
    targetTaskId: string;
    validatorOwnerTaskId: string;
    roleSlug?: string;
  },
): Promise<ValidatorRoleResolution> {
  const [target] = await db
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, input.targetTaskId))
    .limit(1);
  const [owner] = await db
    .select({ id: tasks.id, projectId: tasks.projectId, workflowId: tasks.workflowId })
    .from(tasks)
    .where(eq(tasks.id, input.validatorOwnerTaskId))
    .limit(1);
  if (!target) return refusal("target_task_not_found", "validation target task not found");
  if (!owner) {
    return refusal("validator_owner_task_not_found", "validator owner task not found");
  }
  if (owner.workflowId === null) {
    return refusal("no_validator_roles", "validator owner task has no workflow");
  }
  if (target.projectId !== owner.projectId) {
    return refusal(
      "project_mismatch",
      "validation target and validator owner are in different projects",
    );
  }

  const topology = await validatorTopologyFor(db, input.validatorOwnerTaskId);
  if (topology.eligibleRoles.length === 0) {
    return refusal("no_validator_roles", "workflow has no validator role");
  }
  const requestedSlug =
    input.roleSlug === undefined ? undefined : normalizeValidatorRoleSlug(input.roleSlug);
  const matches = requestedSlug
    ? topology.eligibleRoles.filter((role) => role.slug === requestedSlug)
    : [];
  if (requestedSlug && matches.length === 0) {
    return refusal(
      "validator_role_not_found",
      `validator role '${input.roleSlug}' is unavailable; eligible roles: ${topology.eligibleRoles.map((role) => role.slug).join(", ")}`,
      topology.eligibleRoles,
    );
  }
  if (requestedSlug && matches.length > 1) {
    return refusal(
      "ambiguous_validator_role",
      `validator role '${input.roleSlug}' is ambiguous; eligible roles: ${topology.eligibleRoles.map((role) => role.slug).join(", ")}`,
      topology.eligibleRoles,
    );
  }
  const selected =
    matches[0] ??
    topology.defaultRole ??
    (topology.eligibleRoles.length === 1 ? topology.eligibleRoles[0] : null);
  if (!selected) {
    return refusal(
      "ambiguous_validator_role",
      `this task has several validator roles and no default; choose one of: ${topology.eligibleRoles.map((role) => role.slug).join(", ")}`,
      topology.eligibleRoles,
    );
  }
  return { ok: true, role: selected, topology };
}

/** The live (queued or running) pass this validator already owns, if any. */
export async function validatorBusyPass(
  db: AppDb | Tx,
  agentId: number,
): Promise<{ id: string } | null> {
  const [busy] = await db
    .select({ id: validations.id })
    .from(validations)
    .where(
      and(
        eq(validations.validatorAgentId, agentId),
        inArray(validations.status, ["queued", "running"]),
      ),
    )
    .limit(1);
  return busy ?? null;
}

/**
 * An armed provider-retry marker: the retry-parked resume owns this validator
 * and brings it back, so passes for it wait instead of failing.
 */
export function validatorRetryParked(agent: Pick<typeof agents.$inferSelect, "retryNotBefore">) {
  return agent.retryNotBefore !== null;
}

/**
 * Caller holds the agent lock before admission. Reservations are not an
 * ownership fence. `ignoreBusy` leaves the one-live-pass check to a caller that
 * queues behind a busy validator instead of refusing it. `allowRetryParked`
 * admits a retry-parked validator for a caller that defers the pass.
 */
export async function validatorAdmissionRefusal(
  db: AppDb | Tx,
  agent: typeof agents.$inferSelect,
  options: {
    allowRecyclePending?: boolean;
    ignoreBusy?: boolean;
    allowRetryParked?: boolean;
    allowPausePending?: boolean;
  } = {},
): Promise<string | null> {
  if (
    !options.allowPausePending &&
    (await readTaskExecutionPaused(db, { taskId: agent.taskId, agentId: agent.id }))
  )
    return "Task paused by user.";
  const retryParked = options.allowRetryParked === true && validatorRetryParked(agent);
  const errored = agent.state === "errored" && !isReversibleIdleRest(agent);
  const recovery = automaticRecoveryRefusal(agent, new Date());
  if (errored && !retryParked) return "validator agent is errored";
  if (
    recovery &&
    !(options.allowRecyclePending && recovery === "recycle_stop_pending") &&
    !(retryParked && recovery === "quota_delay")
  )
    return `validator recovery unavailable: ${recovery}`;
  if (options.ignoreBusy) return null;
  const busy = await validatorBusyPass(db, agent.id);
  return busy ? `validator already running or queued on pass '${busy.id}'` : null;
}

/**
 * The tasks whose agents are validator candidates for a submission on `taskId`:
 * the task itself and, for a goal child, its goal. Everything a submission
 * admission reads placement from, so a fence that holds both rows can trust a
 * placement read taken under them.
 */
export async function submissionValidatorOwnerTaskIds(
  db: AppDb | Tx,
  taskId: string,
): Promise<string[]> {
  const [task] = await db
    .select({ goalTaskId: tasks.goalTaskId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  return task?.goalTaskId ? [taskId, task.goalTaskId] : [taskId];
}

/**
 * Runtimes hosting a submission's validator candidates, sorted. The MCP
 * mutation fence locks these before the task row (`prelock.runtimes`), and
 * `prelockSubmissionValidators` re-locks them inside the body for callers that
 * do not run under that fence.
 */
export async function submissionValidatorRuntimeIds(
  db: AppDb | Tx,
  taskId: string,
): Promise<string[]> {
  const ownerIds = await submissionValidatorOwnerTaskIds(db, taskId);
  const candidates = await db
    .select({ runtimeId: agents.runtimeId })
    .from(agents)
    .where(inArray(agents.taskId, ownerIds));
  const placementTasks = await db
    .select({ runtimeId: tasks.runtimeId })
    .from(tasks)
    .where(inArray(tasks.id, ownerIds));
  return [
    ...new Set([
      ...candidates.flatMap((agent) => agent.runtimeId ?? []),
      ...placementTasks.flatMap((task) => task.runtimeId ?? []),
    ]),
  ].sort();
}

/**
 * Fence options for a submission-admission MCP tool (`submit_plan`,
 * `request_validation`): validator runtimes locked before the task row, and
 * the goal row before the child row, so the candidate set the fence reads
 * cannot move under the body.
 */
export function submissionValidatorPrelock(taskId: string): {
  prelock: {
    runtimes: (db: AppDb | Tx) => Promise<string[]>;
    ownerTasks: (db: AppDb | Tx) => Promise<string[]>;
  };
} {
  return {
    prelock: {
      runtimes: (db) => submissionValidatorRuntimeIds(db, taskId),
      ownerTasks: (db) => submissionValidatorOwnerTaskIds(db, taskId),
    },
  };
}

/** Fresh placement or pause applicability exceeded the discovered owner prefix. */
class SubmissionPrelockGrewError extends Error {
  constructor(readonly runtimeIds: readonly string[]) {
    super("validator placement changed while locking");
  }
}

const SUBMISSION_PRELOCK_ATTEMPTS = 3;

/**
 * Lock a submission's validator candidates in the kernel order: runtime
 * capacity, complete goal/task/state/goalie ownership, then candidate agents
 * sorted by id. Every live writer locks an agent's task before the agent, so a user
 * command holding the task row and waiting on the coordinator cannot close a
 * cycle with a submission.
 *
 * Placement read before the task lock can move until the task row is held, so
 * the owners and runtimes are read again under it. A grown runtime or policy
 * owner set rolls the attempt's savepoint back before rediscovery. Runtime
 * capacity and newly discovered parent locks are never acquired late.
 */
export async function prelockSubmissionValidators(
  tx: Tx,
  taskId: string,
  options: { beforeTaskLocks?: (tx: Tx) => Promise<void> } = {},
): Promise<void> {
  let runtimeIds: readonly string[] = await submissionValidatorRuntimeIds(tx, taskId);
  for (let attempt = 0; attempt < SUBMISSION_PRELOCK_ATTEMPTS; attempt += 1) {
    try {
      await tx.transaction(async (savepoint) => {
        await lockRuntimeAuthorityGates(savepoint, runtimeIds);
        for (const runtimeId of runtimeIds) await lockRuntimeCapacityId(savepoint, runtimeId);
        await options.beforeTaskLocks?.(savepoint);
        const ownerIds = await submissionValidatorOwnerTaskIds(savepoint, taskId);
        const policyIds = await readTaskPauseApplicabilityTaskIds(savepoint, { taskId });
        const prefixIds = [...new Set([...ownerIds, ...policyIds])];
        // Root collabs, then goal prefixes, then the full batch.
        const parents = await savepoint
          .select({
            id: tasks.id,
            kind: tasks.kind,
            parentTaskId: tasks.parentTaskId,
            goalTaskId: tasks.goalTaskId,
          })
          .from(tasks)
          .where(and(inArray(tasks.id, prefixIds), inArray(tasks.kind, ["collab", "goal"])))
          .orderBy(...parentFirstTaskOrder);
        await lockRootCollabTaskRows(
          savepoint,
          parents.filter(isRootCollabTask).map((task) => task.id),
        );
        const goals = parents.filter((task) => task.kind === "goal");
        for (const goal of goals) {
          const [goalie] = await savepoint
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.taskId, goal.id), eq(agents.wireName, "coordinator")));
          await lockGoalChildParentRows(savepoint, {
            goalTaskId: goal.id,
            goalieAgentId: goalie?.id ?? null,
          });
        }
        await lockTaskBatch(savepoint, prefixIds);
        await savepoint
          .select({ taskId: taskStates.taskId })
          .from(taskStates)
          .where(inArray(taskStates.taskId, prefixIds))
          .orderBy(taskStates.taskId)
          .for("update");
        if (
          (await readTaskPauseApplicabilityTaskIds(savepoint, { taskId })).some(
            (id) => !prefixIds.includes(id),
          )
        )
          throw new SubmissionPrelockGrewError(runtimeIds);
        const lockedOwnerIds = await submissionValidatorOwnerTaskIds(savepoint, taskId);
        const candidates = await savepoint
          .select({ id: agents.id, runtimeId: agents.runtimeId })
          .from(agents)
          .where(inArray(agents.taskId, lockedOwnerIds));
        const ownerPlacement = await savepoint
          .select({ runtimeId: tasks.runtimeId })
          .from(tasks)
          .where(inArray(tasks.id, lockedOwnerIds));
        const placed = [
          ...candidates.flatMap((agent) => agent.runtimeId ?? []),
          ...ownerPlacement.flatMap((task) => task.runtimeId ?? []),
        ];
        const grown =
          lockedOwnerIds.join("\u0000") !== ownerIds.join("\u0000") ||
          placed.some((runtimeId) => !runtimeIds.includes(runtimeId));
        if (grown) {
          throw new SubmissionPrelockGrewError([...new Set([...runtimeIds, ...placed])].sort());
        }
        if (candidates.length > 0)
          await savepoint
            .select({ id: agents.id })
            .from(agents)
            .where(
              inArray(
                agents.id,
                candidates.map((agent) => agent.id),
              ),
            )
            .orderBy(agents.id)
            .for("update");
      });
      return;
    } catch (error) {
      if (!(error instanceof SubmissionPrelockGrewError)) throw error;
      runtimeIds = error.runtimeIds;
    }
  }
  throw new McpToolError("validator placement kept changing during submission; retry");
}
