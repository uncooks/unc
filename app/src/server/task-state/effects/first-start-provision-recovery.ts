import {
  assertSelectedBaseProvisionRecipe,
  SelectedBaseProvisionRecipeChanged,
} from "@/server/task-state/goal-base-provision-intent";
import {
  pinnedRepositoryMatchesSnapshot,
  TaskRepositoryExecutionHeld,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import { isJsonObject, jsonValueSchema, type JsonObject } from "@/lib/json-value";
import { and, eq, inArray, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { agents, events, taskEffects, taskStates, tasks } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { newWireCommandId } from "@/server/runtime/command-id";
import { competingSpawnOwnerIdSql } from "@/server/engine/spawn-owner-query";
import { armLifecycleEffects, preallocateEffectIntents } from "./arm";
import type { TaskEffectRow } from "./claim";
import { EFFECT_INTENT_SPECS } from "./intents";
import {
  baseBranchProvisionPayloadSchema,
  firstStartPrerequisiteRefusalSchema,
  firstStartProvisionEffectIdSchema,
  firstStartRecoverySchema,
  LOST_ORIGINAL_FIRST_START,
  type FirstStartPrerequisiteRefusal,
} from "@/lib/task-state/first-start-provision";

function jsonObject(input: TaskEffectRow["payload"]): JsonObject {
  const parsed = jsonValueSchema.safeParse(input);
  return parsed.success && isJsonObject(parsed.data) ? parsed.data : {};
}

export function readFirstStartRecovery(payload: TaskEffectRow["payload"]) {
  const body = jsonObject(payload);
  const retry = firstStartRecoverySchema.safeParse(body.firstStartRecovery);
  return body.firstStart === true && retry.success ? retry.data : null;
}

/** If a provision wait loses its worker, give its launch back to the dependency gate. */
export async function firstStartProvisionWaitAfterLeaseLoss(db: AppDbOrTx, effect: TaskEffectRow) {
  if (
    effect.effectKind !== "runtime_spawn" ||
    effect.dispatchedAt !== null ||
    effect.dispatchConnectionSeq !== null ||
    effect.dispatchInstanceId !== null ||
    effect.attemptState === "dispatched"
  )
    return undefined;
  const payload = jsonObject(effect.payload);
  if (payload.firstStart !== true) return undefined;
  const recovery = readFirstStartRecovery(payload);
  const provisionId = recovery ? recovery.provisionEffectId : payload.firstStartProvisionEffectId;
  if (typeof provisionId !== "string") return undefined;
  const [provision] = await db
    .select({
      state: taskEffects.state,
      availableAt: taskEffects.availableAt,
      retryNotBefore: taskEffects.retryNotBefore,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, provisionId),
        eq(taskEffects.taskId, effect.taskId),
        eq(taskEffects.originCycle, effect.originCycle),
        eq(taskEffects.effectKind, "base_branch_provision"),
      ),
    )
    .limit(1);
  if (provision?.state === "succeeded") return undefined;
  return provision?.state === "pending"
    ? new Date(Math.max(provision.availableAt.getTime(), provision.retryNotBefore?.getTime() ?? 0))
    : null;
}

export function firstStartRecoveryOriginSql(
  owner: { originKey: SQLWrapper; taskId: SQLWrapper; agentId: SQLWrapper },
  kind: "manual" | "resume" | "either",
) {
  const manual = sql`${events.dedupeKey} LIKE 'first-start-prerequisite-retry:%'`;
  const resume = sql`${events.dedupeKey} LIKE 'pause-successor:%'`;
  return sql`EXISTS (
    SELECT 1 FROM ${events}
    WHERE ${owner.originKey} = 'lifecycle:' || ${events.id}
      AND ${events.taskId} = ${owner.taskId}
      AND ${events.agentId}::text = ${owner.agentId}
      AND ${events.lifecycleSubjectKind} = 'agent'
      AND ${events.eventType} = 'AgentLifecycleSpawnRequested'
      AND (${kind === "either" ? sql`${manual} OR ${resume}` : kind === "manual" ? manual : resume})
  )`;
}

export const CATALOG_FIRST_START_RETRY_PREFIX = "catalog-first-start-retry:";

/** The exact effect's catalog rearm fact authorizes its retained Resume origin. */
export function firstStartRetryDispatchOriginSql(effect: TaskEffectRow) {
  const owner = {
    originKey: sql`${effect.originKey}`,
    taskId: sql`${effect.taskId}`,
    agentId: sql`${effect.agentId}`,
  };
  const rearmKeyPrefix = `${CATALOG_FIRST_START_RETRY_PREFIX}${effect.id}:`;
  return sql`(${firstStartRecoveryOriginSql(owner, "manual")} OR (
    ${firstStartRecoveryOriginSql(owner, "resume")} AND EXISTS (
      SELECT 1 FROM ${events}
      WHERE ${events.taskId} = ${effect.taskId}
        AND ${events.agentId}::text = ${effect.agentId}
        AND ${events.lifecycleSubjectKind} = 'agent'
        AND ${events.eventType} = 'AgentLifecycleSpawnRequested'
        AND ${events.source} = 'system'
        AND ${events.payload}->>'runtimeId' = ${effect.runtimeId}
        AND ${events.payload}->>'executionGeneration' = ${String(effect.executionGeneration)}
        AND ${events.dedupeKey} = ${rearmKeyPrefix} || (${events.payload}->>'replacesStoppedIncarnationId')
    )
  ))`;
}

const taskStartKind = ["TaskPlanningStarted", "TaskExecutionStarted"];

function sameCycleCanonicalStart(effect: TaskEffectRow) {
  return and(
    eq(events.taskId, effect.taskId),
    eq(events.lifecycleSubjectKind, "task"),
    inArray(events.eventType, taskStartKind),
    sql`${events.payload}->>'cycle' = ${String(effect.originCycle)}`,
  );
}

/** Only a canonical task-start origin can authorize a legacy provision recipe. */
async function canonicalProvisionRows(db: AppDbOrTx, effect: TaskEffectRow, id?: string) {
  return db
    .select({ provision: taskEffects })
    .from(taskEffects)
    .innerJoin(events, sql`${taskEffects.originKey} = 'lifecycle:' || ${events.id}`)
    .where(
      and(
        eq(taskEffects.taskId, effect.taskId),
        eq(taskEffects.originCycle, effect.originCycle),
        eq(taskEffects.effectKind, "base_branch_provision"),
        sameCycleCanonicalStart(effect),
        id === undefined ? undefined : eq(taskEffects.id, id),
      ),
    )
    .limit(2);
}

async function canonicalSpawnAt(db: AppDbOrTx, effect: TaskEffectRow, originKey?: string) {
  if (effect.agentId === null || effect.runtimeId === null || effect.executionGeneration === null)
    return null;
  const rows = await db
    .select({ id: taskEffects.id, originKey: taskEffects.originKey })
    .from(taskEffects)
    .innerJoin(events, sql`${taskEffects.originKey} = 'lifecycle:' || ${events.id}`)
    .where(
      and(
        eq(taskEffects.taskId, effect.taskId),
        eq(taskEffects.originCycle, effect.originCycle),
        eq(taskEffects.effectKind, "runtime_spawn"),
        eq(taskEffects.agentId, effect.agentId),
        eq(taskEffects.runtimeId, effect.runtimeId),
        eq(taskEffects.executionGeneration, effect.executionGeneration),
        sql`${taskEffects.payload}->>'firstStart' = 'true'`,
        sameCycleCanonicalStart(effect),
        originKey === undefined ? undefined : eq(taskEffects.originKey, originKey),
      ),
    )
    .limit(2);
  return rows.length === 1 ? (rows[0] ?? null) : null;
}

async function resumeOrigin(db: AppDbOrTx, effect: TaskEffectRow) {
  if (!effect.originKey.startsWith("lifecycle:") || effect.agentId === null) return false;
  const [origin] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.id, effect.originKey.slice("lifecycle:".length)),
        eq(events.taskId, effect.taskId),
        eq(events.agentId, Number(effect.agentId)),
        eq(events.lifecycleSubjectKind, "agent"),
        eq(events.eventType, "AgentLifecycleSpawnRequested"),
        sql`${events.dedupeKey} LIKE 'pause-successor:%'`,
      ),
    )
    .limit(1);
  return origin !== undefined;
}

async function validateFrozenProvision(
  db: AppDbOrTx,
  effect: TaskEffectRow,
  provision: TaskEffectRow,
) {
  const parsed = baseBranchProvisionPayloadSchema.safeParse(provision.payload);
  if (!parsed.success || parsed.data.branch !== provision.target) return "unverified" as const;
  const [owner] = await db
    .select({ task: tasks, repo: agents.executionRepo })
    .from(tasks)
    .innerJoin(agents, and(eq(agents.taskId, tasks.id), eq(agents.id, Number(effect.agentId))))
    .where(eq(tasks.id, effect.taskId))
    .limit(1);
  if (
    !owner ||
    owner.task.projectId !== parsed.data.projectId ||
    owner.task.baseBranch !== parsed.data.branch ||
    owner.repo?.kind !== "git" ||
    owner.repo.projectId !== parsed.data.projectId ||
    owner.repo.repoUrl !== parsed.data.repoUrl
  )
    return "unverified" as const;
  if (parsed.data.bound) {
    try {
      const selected = await assertSelectedBaseProvisionRecipe(db, owner.task, parsed.data);
      if (!pinnedRepositoryMatchesSnapshot(selected, owner.repo)) return "unverified" as const;
      // oxlint-disable-next-line unc/no-swallowed-tx-catch -- Only application-level selection refusals become unverified; SQL errors escape.
    } catch (error) {
      if (
        error instanceof SelectedBaseProvisionRecipeChanged ||
        error instanceof TaskRepositoryExecutionHeld ||
        error instanceof TaskRepositoryUnavailable
      )
        return "unverified" as const;
      throw error;
    }
  } else if (owner.task.remoteId !== null) return "unverified" as const;
  return parsed.data;
}

async function readProvisionFromCanonical(
  db: AppDbOrTx,
  effect: TaskEffectRow,
  canonical: Awaited<ReturnType<typeof canonicalSpawnAt>>,
) {
  const rawId = jsonObject(effect.payload).firstStartProvisionEffectId;
  const id = firstStartProvisionEffectIdSchema.safeParse(rawId);
  if (id.success && id.data === null) return null;
  if (rawId !== undefined && !id.success) return undefined;
  const rows = await canonicalProvisionRows(
    db,
    effect,
    id.success ? (id.data ?? undefined) : undefined,
  );
  const matching = canonical
    ? rows.filter(({ provision }) => provision.originKey === canonical.originKey)
    : rows;
  return matching.length === 1 ? matching[0]?.provision : undefined;
}

/** Capture immutable authority before death releases a Resume launch owner. */
export async function freezeFirstStartPrerequisiteRefusal(
  db: AppDbOrTx,
  effect: TaskEffectRow,
  knownProvision?: TaskEffectRow,
): Promise<FirstStartPrerequisiteRefusal> {
  const recovery = readFirstStartRecovery(effect.payload);
  const canonical = recovery ? null : await canonicalSpawnAt(db, effect, knownProvision?.originKey);
  const canonicalSpawnEffectId = recovery?.canonicalSpawnEffectId ?? canonical?.id ?? null;
  const provision =
    knownProvision ??
    (recovery ? undefined : await readProvisionFromCanonical(db, effect, canonical));
  if (provision) {
    return {
      canonicalSpawnEffectId,
      provision: await validateFrozenProvision(db, effect, provision),
    };
  }
  const body = jsonObject(effect.payload);
  const noProvision = recovery
    ? recovery.provisionEffectId === null
    : provision === null ||
      (body.firstStartProvisionEffectId === undefined &&
        (typeof body.firstStartParentBranch === "string" || body.codeTargetLaunch !== undefined));
  return { canonicalSpawnEffectId, provision: noProvision ? null : "unverified" };
}

type RefusedAgent = Pick<
  typeof agents.$inferSelect,
  | "id"
  | "taskId"
  | "runtimeId"
  | "executionGeneration"
  | "turnIncarnationId"
  | "runtimeSpawnAcceptedIncarnationId"
  | "pid"
  | "processUnconfirmedAt"
  | "errorType"
  | "state"
>;

/** Read the exact dead, unsent first-start prerequisite refusal. */
export async function readRefusedFirstStartRecovery(db: AppDbOrTx, agent: RefusedAgent) {
  if (
    agent.errorType !== "spawn_failed" ||
    agent.state !== "errored" ||
    agent.pid !== null ||
    agent.processUnconfirmedAt !== null ||
    !agent.runtimeId ||
    !agent.turnIncarnationId ||
    agent.runtimeSpawnAcceptedIncarnationId === agent.turnIncarnationId
  )
    return null;
  const rows = await db
    .select({ effect: taskEffects })
    .from(taskEffects)
    .innerJoin(
      taskStates,
      and(eq(taskStates.taskId, taskEffects.taskId), eq(taskStates.cycle, taskEffects.originCycle)),
    )
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.agentId, String(agent.id)),
        eq(taskEffects.target, String(agent.id)),
        eq(taskEffects.runtimeId, agent.runtimeId),
        eq(taskEffects.executionGeneration, agent.executionGeneration),
        eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId),
        eq(taskEffects.effectKind, "runtime_spawn"),
        eq(taskEffects.state, "dead"),
        isNull(taskEffects.dispatchedAt),
        isNull(taskEffects.dispatchConnectionSeq),
        isNull(taskEffects.dispatchInstanceId),
        sql`${taskEffects.attemptState} IS DISTINCT FROM 'dispatched'`,
        sql`${taskEffects.payload}->>'firstStart' = 'true'`,
        sql`${taskEffects.result}->>'catalogRefusedBeforeSend' IS DISTINCT FROM 'true'`,
      ),
    )
    .limit(2);
  const effect = rows.length === 1 ? rows[0]?.effect : undefined;
  if (!effect) return null;
  const result = effect.result;
  if (result && "firstStartPrerequisiteRefusal" in result) {
    const proof = firstStartPrerequisiteRefusalSchema.safeParse(
      result.firstStartPrerequisiteRefusal,
    );
    return {
      effect,
      proof: proof.success
        ? proof.data
        : { canonicalSpawnEffectId: null, provision: "unverified" as const },
    };
  }
  const canonical = await canonicalSpawnAt(db, effect);
  const isCanonical = canonical?.id === effect.id;
  const isResume = !isCanonical && (await resumeOrigin(db, effect));
  if (!isCanonical && !isResume) return null;
  const provision = await readProvisionFromCanonical(db, effect, canonical);
  const lostOriginal = isResume && effect.lastError === LOST_ORIGINAL_FIRST_START;
  const terminalProvision =
    provision &&
    (provision.state === "dead" || provision.state === "ambiguous") &&
    effect.lastError === (provision.lastError ?? "Base branch provisioning failed");
  if (!lostOriginal && !terminalProvision) return null;
  return {
    effect,
    proof: await freezeFirstStartPrerequisiteRefusal(db, effect, provision ?? undefined),
  };
}

export async function armFirstStartPrerequisiteRetry(
  tx: Tx,
  agent: typeof agents.$inferSelect,
  refused: NonNullable<Awaited<ReturnType<typeof readRefusedFirstStartRecovery>>>,
  commandId: string,
): Promise<string | null> {
  const { runtimeId, turnIncarnationId, executionGeneration } = agent;
  if (!runtimeId || !turnIncarnationId || refused.proof.provision === "unverified") return null;
  const [competing] = await tx
    .select({
      id: competingSpawnOwnerIdSql({
        taskId: agent.taskId,
        agentId: agent.id,
        executionGeneration,
      }),
    })
    .from(sql`(SELECT 1) AS first_start_retry_owner`);
  if (competing?.id) return null;
  const [provision] = preallocateEffectIntents(
    refused.proof.provision === null
      ? []
      : [
          {
            kind: "base_branch_provision",
            target: refused.proof.provision.branch,
            payload: refused.proof.provision,
          },
        ],
  );
  const spawnIncarnationId = crypto.randomUUID();
  const replaced = new Set([
    "firstStartProvisionEffectId",
    "firstStartRecovery",
    "transientRetries",
    "credentialReissueRoot",
  ]);
  const frozen = Object.fromEntries(
    Object.entries(jsonObject(refused.effect.payload)).filter(([key]) => !replaced.has(key)),
  );
  const payload = EFFECT_INTENT_SPECS.runtime_spawn.payloadSchema.parse({
    ...frozen,
    requestId: newWireCommandId(),
    restartBudget: "manual_reset",
    firstStartRecovery: {
      provisionEffectId: provision?.id ?? null,
      canonicalSpawnEffectId: refused.proof.canonicalSpawnEffectId,
      refusedSpawnEffectId: refused.effect.id,
    },
  });
  const [spawn] = preallocateEffectIntents([
    {
      kind: "runtime_spawn",
      target: String(agent.id),
      runtimeOwner: {
        agentId: String(agent.id),
        runtimeId,
        executionGeneration,
        spawnIncarnationId,
      },
      payload,
    },
  ]);
  if (!spawn) return null;
  const requested = await appendAndProjectAgentLifecycle(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    dedupeKey: `first-start-prerequisite-retry:${commandId}`,
    previousLifecycleEventId: agent.lastLifecycleEventId,
    source: "user",
    subjectAlreadyLocked: true,
    payload: {
      type: "AgentLifecycleSpawnRequested",
      agentId: agent.id,
      runtimeId,
      executionGeneration,
      spawnIncarnationId,
      replacesStoppedIncarnationId: turnIncarnationId,
    },
  });
  if (!requested.applied) return null;
  await armLifecycleEffects(
    tx,
    {
      taskId: agent.taskId,
      lifecycleEventId: requested.event.id,
      originCycle: refused.effect.originCycle,
    },
    [...(provision ? [provision] : []), spawn],
  );
  return spawn.id;
}

/** Replay the original receipt only against its current authorized descendant. */
export async function hasFirstStartRecoverySuccessor(
  db: AppDbOrTx,
  original: TaskEffectRow,
  agent: Pick<
    typeof agents.$inferSelect,
    "id" | "taskId" | "runtimeId" | "executionGeneration" | "turnIncarnationId"
  >,
) {
  if (
    original.state !== "dead" ||
    !agent.turnIncarnationId ||
    !agent.runtimeId ||
    original.taskId !== agent.taskId ||
    original.agentId !== String(agent.id) ||
    original.runtimeId !== agent.runtimeId ||
    original.executionGeneration !== agent.executionGeneration
  )
    return false;
  const [successor] = await db
    .select({ payload: taskEffects.payload })
    .from(taskEffects)
    .innerJoin(events, sql`${taskEffects.originKey} = 'lifecycle:' || ${events.id}`)
    .where(
      and(
        eq(taskEffects.taskId, original.taskId),
        eq(taskEffects.effectKind, "runtime_spawn"),
        eq(taskEffects.agentId, String(agent.id)),
        eq(taskEffects.target, String(agent.id)),
        eq(taskEffects.runtimeId, agent.runtimeId),
        eq(taskEffects.executionGeneration, agent.executionGeneration),
        eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId),
        eq(taskEffects.originCycle, original.originCycle),
        sql`${taskEffects.payload}->'firstStartRecovery'->>'canonicalSpawnEffectId' = ${original.id}`,
        eq(events.taskId, original.taskId),
        eq(events.agentId, agent.id),
        eq(events.eventType, "AgentLifecycleSpawnRequested"),
        eq(events.lifecycleSubjectKind, "agent"),
        sql`(${events.dedupeKey} LIKE 'first-start-prerequisite-retry:%' OR ${events.dedupeKey} LIKE 'pause-successor:%')`,
      ),
    )
    .limit(1);
  return readFirstStartRecovery(successor?.payload)?.canonicalSpawnEffectId === original.id;
}
