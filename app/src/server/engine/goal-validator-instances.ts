import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { taskExecutionUnpausedSql } from "@/server/task-state/pause-policy";
import { and, eq, exists, inArray, isNull, max, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type {
  AgentConfig,
  WorkerAgentOverrides,
  WorkflowAgentOverrides,
} from "@/server/db/json-types";
import {
  agents,
  roles,
  taskEffects,
  tasks,
  validations,
  workflows,
  type AgentExecutionRepo,
} from "@/server/db/schema";
import {
  ExecutionRepoUnavailableError,
  legacyAgentExecutionSnapshot,
  resolveNewAgentExecutionTarget,
  resolveStoredReadOnlyExecutionTarget,
  snapshotsMatch,
} from "@/server/engine/agent-execution-repo";
import { McpToolError } from "@/server/engine/delivery";
import { assertForkConfigAvailable } from "@/server/engine/lifecycle";
import { formatGoalAgentCapRefusal } from "@/server/engine/messages";
import {
  normalizeValidatorRoleSlug,
  resolveValidatorRole,
  validatorAdmissionRefusal,
  type ValidatorRoleTarget,
} from "@/server/engine/validator-selection";
import { appendAgentCreatedBaseline } from "@/server/lifecycle/projector";
import type { Tx } from "@/server/task-state/tx";

/**
 * Live agents a goal may hold on the goal task itself: the goalie plus three
 * concurrent validators. This goal-local cap is independent of
 * runtime-wide physical capacity.
 */
export const GOALIE_LIVE_AGENT_CAP = 4;

/** Resolve the config used by every worker instance created for a task. */
export function resolveWorkerAgentConfig(
  taskOverrides: WorkerAgentOverrides | null,
  workflowOverrides: WorkflowAgentOverrides | null,
  roleId: string,
  roleDefault: AgentConfig,
): AgentConfig {
  return taskOverrides?.[roleId] ?? workflowOverrides?.[roleId] ?? roleDefault;
}

/**
 * Agents on the goal task that hold a slot under {@link GOALIE_LIVE_AGENT_CAP}.
 *
 * The goalie (the goal workflow's coordinator role) always holds one, live or
 * not: its Start path checks no cap, so a slot freed by an errored or stopped
 * goalie would let a restart exceed the cap.
 *
 * A stopping agent (`shutdownRequestedAt`) holds none: the row stays `working`
 * until AgentExited lands, and counting it would fail a stop-then-replace on a
 * slot already surrendered. An `unknown` or `errored` row with a live spawn
 * owner (`agent_spawn_request`, or the `runtime_spawn`/`runtime_wake` it
 * converted into) is reserved: it will be live, and two admissions in a row
 * must both see it.
 *
 * Admission reads this under the goal task row lock, so every writer that adds
 * or revives a goal agent serializes on the same count.
 */
export async function liveGoalAgentIds(db: AppDb | Tx, goalTaskId: string): Promise<number[]> {
  const goalieRole = db
    .select({ id: workflows.coordinatorRoleId })
    .from(tasks)
    .innerJoin(workflows, eq(workflows.id, tasks.workflowId))
    .where(eq(tasks.id, goalTaskId));
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.taskId, goalTaskId),
        or(
          inArray(agents.roleId, goalieRole),
          and(
            isNull(agents.shutdownRequestedAt),
            or(
              inArray(agents.state, ["idle", "working", "dreaming"]),
              and(
                inArray(agents.state, ["unknown", "errored"]),
                exists(
                  db
                    .select({ id: taskEffects.id })
                    .from(taskEffects)
                    .where(
                      and(
                        eq(taskEffects.taskId, agents.taskId),
                        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
                        or(
                          and(
                            eq(taskEffects.effectKind, "agent_spawn_request"),
                            eq(
                              taskEffects.target,
                              sql`${agents.id}::text || ':' || ${agents.executionGeneration}::text`,
                            ),
                          ),
                          and(
                            inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
                            eq(taskEffects.agentId, sql`${agents.id}::text`),
                            eq(taskEffects.executionGeneration, agents.executionGeneration),
                          ),
                        ),
                      ),
                    ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  return rows.map((row) => row.id);
}

/** The refusal text when `requested` more agents would exceed the goal cap, else null. */
export function goalAgentCapRefusal(live: number, requested: number): string | null {
  return live + requested > GOALIE_LIVE_AGENT_CAP
    ? formatGoalAgentCapRefusal({ live, requested, cap: GOALIE_LIVE_AGENT_CAP })
    : null;
}

/** Everything a fresh round validator instance needs, read before it is acquired. */
export interface PreparedValidatorInstance {
  role: ValidatorRoleTarget;
  agentConfig: AgentConfig;
  executionRepo: AgentExecutionRepo;
}

/**
 * Resolve the requested validator role on its owner task, the config its next
 * instance runs with and the execution snapshot it is born on. The runtime's
 * adapter and model are checked by {@link acquireValidatorInstance} when it
 * births an instance.
 */
export async function prepareValidatorInstance(
  db: AppDb | Tx,
  input: { targetTaskId: string; ownerTaskId: string; roleSlug?: string },
): Promise<PreparedValidatorInstance> {
  const resolution = await resolveValidatorRole(db, {
    targetTaskId: input.targetTaskId,
    validatorOwnerTaskId: input.ownerTaskId,
    ...(input.roleSlug === undefined ? {} : { roleSlug: input.roleSlug }),
  });
  if (!resolution.ok) throw new McpToolError(resolution.message);
  return prepareValidatorInstanceForRole(db, {
    ownerTaskId: input.ownerTaskId,
    role: resolution.role,
  });
}

/**
 * {@link prepareValidatorInstance}, or null when the default (or named) role
 * cannot be resolved: a dispatchability read, not a refusal.
 */
async function preparedValidatorInstanceOrNull(
  db: AppDb | Tx,
  input: { targetTaskId: string; ownerTaskId: string; roleSlug?: string },
): Promise<PreparedValidatorInstance | null> {
  // Role/owner resolution and execution-repository policy can decline after a read.
  if (!("$client" in db)) {
    const prepared = await bestEffortInSavepoint(
      db,
      "prepare validator availability",
      (sp) => prepareValidatorInstance(sp, input),
      { isExpected: isValidatorPreparationRefusal },
    );
    return prepared.ok ? prepared.value : null;
  }
  return prepareAvailableValidatorOnRoot(db, input);
}

async function prepareAvailableValidatorOnRoot(
  root: AppDb,
  input: Parameters<typeof prepareValidatorInstance>[1],
): Promise<PreparedValidatorInstance | null> {
  try {
    return await prepareValidatorInstance(root, input);
  } catch (error) {
    if (error instanceof Error && isValidatorPreparationRefusal(error)) return null;
    throw error;
  }
}

function isValidatorPreparationRefusal(error: Error): boolean {
  return isValidatorAvailabilityRefusal(error) || error instanceof ExecutionRepoUnavailableError;
}

function isValidatorAvailabilityRefusal(error: Error): boolean {
  return error instanceof McpToolError && !error.failure && error.cause === undefined;
}

/** {@link prepareValidatorInstance} for a role the caller already resolved. */
export async function prepareValidatorInstanceForRole(
  db: AppDb | Tx,
  input: { ownerTaskId: string; role: ValidatorRoleTarget },
): Promise<PreparedValidatorInstance> {
  const [owner] = await db.select().from(tasks).where(eq(tasks.id, input.ownerTaskId)).limit(1);
  if (!owner) throw new McpToolError("validator owner task not found");
  const [role] = await db.select().from(roles).where(eq(roles.id, input.role.id)).limit(1);
  if (!role) throw new McpToolError("validator role not found");
  const [workflow] =
    owner.workflowId === null
      ? []
      : await db
          .select({ agentOverrides: workflows.agentOverrides })
          .from(workflows)
          .where(eq(workflows.id, owner.workflowId))
          .limit(1);
  const agentConfig = resolveWorkerAgentConfig(
    owner.workerAgentOverrides,
    workflow?.agentOverrides ?? null,
    role.id,
    role.agent,
  );
  const target = await resolveNewAgentExecutionTarget(
    db,
    owner.projectId,
    role.id,
    owner.codeTarget ? "required" : owner.deliveryCode,
    owner,
  );
  return { role: input.role, agentConfig, executionRepo: target.snapshot };
}

/**
 * The lowest-index instance of the prepared role on the owner task that no
 * pass ever used, is admissible, and whose execution snapshot (a null one is
 * the task's writable host) matches the prepared one; null when none is.
 */
async function pristineValidatorInstance(
  db: AppDb | Tx,
  input: {
    ownerTaskId: string;
    prepared: PreparedValidatorInstance;
    agents: readonly (typeof agents.$inferSelect)[];
    excludedAgentIds?: readonly number[];
    admitDeferrable?: boolean;
  },
): Promise<typeof agents.$inferSelect | null> {
  const candidates = input.agents.filter(
    (agent) =>
      agent.taskId === input.ownerTaskId &&
      agent.roleId === input.prepared.role.id &&
      !input.excludedAgentIds?.includes(agent.id),
  );
  const legacySnapshot = candidates.some((agent) => agent.executionRepo === null)
    ? await legacyAgentExecutionSnapshot(db, input.ownerTaskId)
    : null;
  const pristine = candidates
    .filter((agent) => {
      const snapshot = agent.executionRepo ?? legacySnapshot;
      return snapshot !== null && snapshotsMatch(snapshot, input.prepared.executionRepo);
    })
    .sort((a, b) => a.instanceIndex - b.instanceIndex || a.id - b.id);
  for (const candidate of pristine) {
    const [reviewed] = await db
      .select({ id: validations.id })
      .from(validations)
      .where(eq(validations.validatorAgentId, candidate.id))
      .limit(1);
    if (reviewed) continue;
    const refusal = await validatorAdmissionRefusal(
      db,
      candidate,
      input.admitDeferrable ? { allowRecyclePending: true, allowRetryParked: true } : {},
    );
    if (!refusal) return candidate;
  }
  return null;
}

/**
 * The prepared default (or named) role when an automatic pass on it can run:
 * a pristine instance is reusable, or the task's runtime offers the config a
 * new instance is born with. Null otherwise, so a gate does not hold for a
 * validation nothing can run.
 */
export async function dispatchableValidatorInstance(
  db: AppDb | Tx,
  input: { targetTaskId: string; ownerTaskId: string; roleSlug?: string },
): Promise<PreparedValidatorInstance | null> {
  const prepared = await preparedValidatorInstanceOrNull(db, input);
  if (!prepared) return null;
  const roleAgents = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, input.ownerTaskId), eq(agents.roleId, prepared.role.id)));
  const reusable = await pristineValidatorInstance(db, {
    ownerTaskId: input.ownerTaskId,
    prepared,
    agents: roleAgents,
    admitDeferrable: true,
  });
  if (reusable) return prepared;
  const [owner] = await db.select().from(tasks).where(eq(tasks.id, input.ownerTaskId)).limit(1);
  if (!owner) return null;
  if (!("$client" in db)) {
    const availability = await bestEffortInSavepoint(
      db,
      "validator runtime config availability",
      (sp) => assertForkConfigAvailable(sp, owner, prepared.agentConfig),
      // Missing runtime placement or adapter/model is an application refusal.
      { isExpected: isValidatorAvailabilityRefusal },
    );
    return availability.ok ? prepared : null;
  }
  return validatePreparedConfigOnRoot(db, owner, prepared);
}

async function validatePreparedConfigOnRoot(
  root: AppDb,
  owner: typeof tasks.$inferSelect,
  prepared: PreparedValidatorInstance,
): Promise<PreparedValidatorInstance | null> {
  try {
    await assertForkConfigAvailable(root, owner, prepared.agentConfig);
  } catch (error) {
    if (error instanceof Error && isValidatorAvailabilityRefusal(error)) return null;
    throw error;
  }
  return prepared;
}

/**
 * The validator instance a new round pass runs on: the lowest-index instance
 * of the role on the owner task that no pass ever used (the pre-created row),
 * when the caller already holds its lock, it is admissible and its immutable
 * execution snapshot (a null one is the task's writable host) matches the
 * prepared one; otherwise a new `slug_N`
 * instance, `unknown` with no session, spawned by the assignment delivered to
 * it. Caller holds the owner task row lock, which serializes instance
 * numbering, and passes every candidate agent row it locked. A Manager owner
 * task gets no instance, new or reused.
 */
export async function acquireValidatorInstance(
  tx: Tx,
  input: {
    ownerTaskId: string;
    prepared: PreparedValidatorInstance;
    lockedAgents: readonly (typeof agents.$inferSelect)[];
    excludedAgentIds?: readonly number[];
    /**
     * Reuse a pristine instance that is recycle-armed or retry-parked, for a
     * caller that defers its pass until the instance is back.
     */
    admitDeferrable?: boolean;
  },
): Promise<{ agent: typeof agents.$inferSelect; created: boolean }> {
  // One read gates both reuse and birth: a paused owner, and a Manager owner,
  // which has no validation.
  const [gate] = await tx
    .select({
      kind: tasks.kind,
      unpaused: taskExecutionUnpausedSql({ taskId: sql`${input.ownerTaskId}` }),
    })
    .from(tasks)
    .where(eq(tasks.id, input.ownerTaskId))
    .limit(1);
  if (!gate) throw new McpToolError("validator owner task not found");
  if (!gate.unpaused) throw new McpToolError("Task paused by user.");
  if (gate.kind === "manager") throw new McpToolError("A Manager task has no validation");
  const reusable = await pristineValidatorInstance(tx, {
    ownerTaskId: input.ownerTaskId,
    prepared: input.prepared,
    agents: input.lockedAgents,
    ...(input.excludedAgentIds ? { excludedAgentIds: input.excludedAgentIds } : {}),
    ...(input.admitDeferrable ? { admitDeferrable: true } : {}),
  });
  if (reusable) return { agent: reusable, created: false };
  // Only a birth needs the runtime to offer the adapter and model; a reused
  // row was checked when it was born. An asleep runtime is placeable, so the
  // assignment brings it online.
  const [owner] = await tx.select().from(tasks).where(eq(tasks.id, input.ownerTaskId)).limit(1);
  if (!owner) throw new McpToolError("validator owner task not found");
  if (input.prepared.executionRepo.readOnly) {
    await readTaskExecutionRepository(tx, owner);
    await resolveStoredReadOnlyExecutionTarget(tx, owner.projectId, input.prepared.executionRepo);
  } else {
    const current = await resolveNewAgentExecutionTarget(
      tx,
      owner.projectId,
      input.prepared.role.id,
      owner.codeTarget ? "required" : owner.deliveryCode,
      owner,
    );
    if (!snapshotsMatch(current.snapshot, input.prepared.executionRepo))
      throw new ExecutionRepoUnavailableError("Validator execution repository changed");
  }
  await assertForkConfigAvailable(tx, owner, input.prepared.agentConfig);
  const [last] = await tx
    .select({ value: max(agents.instanceIndex) })
    .from(agents)
    .where(and(eq(agents.taskId, input.ownerTaskId), eq(agents.roleId, input.prepared.role.id)));
  const taken = new Set(
    (
      await tx
        .select({ wireName: agents.wireName })
        .from(agents)
        .where(eq(agents.taskId, input.ownerTaskId))
    ).map((row) => row.wireName),
  );
  const slug = normalizeValidatorRoleSlug(input.prepared.role.name);
  let instanceIndex = (last?.value ?? 0) + 1;
  const wireFor = (index: number) => (index === 1 ? slug : `${slug}_${String(index)}`);
  while (taken.has(wireFor(instanceIndex))) instanceIndex += 1;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Minting runs inside the caller's validation admission transaction under the owner task lock, like the rest of validation-rounds.ts.
  const [row] = await tx
    .insert(agents)
    .values({
      taskId: input.ownerTaskId,
      roleId: input.prepared.role.id,
      state: "unknown",
      agentConfig: input.prepared.agentConfig,
      worktreePath: "",
      branchName: "",
      wireName: wireFor(instanceIndex),
      instanceIndex,
      executionRepo: input.prepared.executionRepo,
      executionProjectId: input.prepared.executionRepo.projectId,
    })
    .returning();
  if (!row) throw new Error("validator instance insert returned no row");
  await appendAgentCreatedBaseline(tx, {
    taskId: input.ownerTaskId,
    agentId: row.id,
    executionGeneration: row.executionGeneration,
    source: "system",
  });
  return { agent: row, created: true };
}
