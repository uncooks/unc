import type { SchedulerWakeupLane } from "@/server/scheduler/wakeups";
import { externalEffectKinds, externalEffectSuppressedSql } from "./external-selection";
import { taskRuntimeCandidateIdsSql } from "@/server/engine/runtime-candidates";
import { sql, type SQL } from "drizzle-orm";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import type { DreamWakeDemand } from "@/server/engine/dream-wake";
import { currentPushIdSql, currentPushSeedSql, effectivePushIdSql } from "./current-push";

const socketFree = sql<string | null>`NULL::text`;
const frozenOwner = sql<string | null>`task_effects.runtime_id`;
const positiveAgentIdSql = (value: SQL) =>
  sql`(regexp_match(${value}, '^[1-9][0-9]{0,9}$'))[1]::bigint`;
const taskHost = sql`(SELECT coalesce(t.runtime_id, (
    SELECT a.runtime_id FROM agents a WHERE a.task_id = t.id AND a.wire_name = 'coordinator'
  )) FROM tasks t WHERE t.id = task_effects.task_id)`;
function conversationPlacementSql(now?: Date | SQL): SQL {
  return sql`(SELECT candidate.id FROM (${taskRuntimeCandidateIdsSql({
    presence: "placeable",
    taskId: sql`task_effects.task_id`,
    agentId: positiveAgentIdSql(sql`task_effects.target`),
    preferAffinity: sql`${repairPrefix} = 'conversation_revive'`,
    now,
  })}) candidate LIMIT 1)`;
}
// These effects share one route instance so mixed claims plan the fallback once.
const taskOrAgentHost = sql`coalesce((SELECT t.runtime_id FROM tasks t WHERE t.id = task_effects.task_id),
  (SELECT a.runtime_id FROM agents a WHERE a.id = ${positiveAgentIdSql(sql`task_effects.payload->>'agentId'`)}))`;
const repairPrefix = sql`split_part(task_effects.payload->>'repairKey', ':', 1)`;
/** Revive prefers the agent's affinity host; wake does not. Both share one candidate subquery. */
function conversationHostSql(now?: Date | SQL): SQL {
  return sql`CASE WHEN task_effects.payload ? 'invalidationBinding' THEN NULL::text ELSE
    coalesce((SELECT t.runtime_id FROM tasks t WHERE t.id = task_effects.task_id),
    ${conversationPlacementSql(now)}) END`;
}
const dreamHost = sql`(SELECT a.runtime_id FROM agents a
  WHERE a.id = ${positiveAgentIdSql(sql`task_effects.payload->'dreamWake'->>'agentId'`)} AND a.pid IS NOT NULL)`;

const DREAM_MODE_ROUTING = {
  dormancy: dreamHost,
  coordinator_review: dreamHost,
  worker_shutdown: dreamHost,
  fork_source: dreamHost,
} satisfies Record<DreamWakeDemand["mode"], SQL>;
const dreamModeSupported = sql`task_effects.payload->'dreamWake'->>'mode' IN (${sql.join(
  Object.keys(DREAM_MODE_ROUTING).map((mode) => sql`${mode}`),
  sql`, `,
)})`;
/** Each repair prefix's recipient. Both conversation prefixes share one route object. */
function dbRepairRouting(now?: Date | SQL) {
  const conversationHost = conversationHostSql(now);
  return {
    dream_wake: sql`CASE WHEN ${dreamModeSupported} THEN ${dreamHost} END`,
    fork_batch: socketFree,
    validation_cancellation: socketFree,
    runtime_agent_exit: socketFree,
    task_pause_resume: socketFree,
    manual_replacement: socketFree,
    conversation_revive: conversationHost,
    conversation_wake: conversationHost,
    agent_spawn: socketFree,
    goal_plan_review: socketFree,
    goal_result_review: socketFree,
    terminal_teardown_backfill: socketFree,
    replacement_start_failure: socketFree,
    chunk_graph: socketFree,
  } satisfies Record<
    | "fork_batch"
    | "dream_wake"
    | "validation_cancellation"
    | "runtime_agent_exit"
    | "task_pause_resume"
    | "manual_replacement"
    | "conversation_revive"
    | "conversation_wake"
    | "agent_spawn"
    | "goal_plan_review"
    | "goal_result_review"
    | "terminal_teardown_backfill"
    | "replacement_start_failure"
    | "chunk_graph",
    SQL
  >;
}

/**
 * One CASE arm per distinct route, matching every key that shares it. Socket-free
 * keys fall through to ELSE NULL, so each route subquery is planned once.
 */
function groupedCaseSql(subject: SQL, routes: readonly (readonly [string, SQL])[]): SQL {
  const groups = new Map<SQL, string[]>();
  for (const [key, route] of routes) {
    if (route === socketFree) continue;
    groups.set(route, [...(groups.get(route) ?? []), key]);
  }
  if (groups.size === 0) return socketFree;
  return sql`CASE ${sql.join(
    [...groups].map(
      ([route, keys]) =>
        sql`WHEN ${subject} IN (${sql.join(
          keys.map((key) => sql`${key}`),
          sql`, `,
        )}) THEN ${route}`,
    ),
    sql` `,
  )} ELSE NULL::text END`;
}

type RepairPrefix = keyof ReturnType<typeof dbRepairRouting>;

function dbRepairRoutingSql(now?: Date | SQL, prefixes?: readonly RepairPrefix[]): SQL {
  const routes = dbRepairRouting(now);
  return groupedCaseSql(
    repairPrefix,
    prefixes ? prefixes.map((prefix) => [prefix, routes[prefix]]) : Object.entries(routes),
  );
}

type PublicationKind = "result_publish" | "goal_reached_publish";
function terminalGoalPushSql(kind?: PublicationKind): SQL {
  return kind === "result_publish"
    ? sql`false`
    : sql`(${kind === undefined ? sql`task_effects.effect_kind = 'goal_reached_publish' AND ` : sql``}
        (SELECT 1 FROM git_push_requests p WHERE p.owner_effect_id = task_effects.id
          AND p.state = 'failed' AND p.error_class IN ('redaction_capacity_exceeded', 'credential_reissue_exhausted')
          LIMIT 1) IS NOT NULL)`;
}

/** No push yet routes to the task host; an existing push routes only while dispatching. */
function publicationRoutingSql(kind?: PublicationKind): SQL {
  return sql`(SELECT CASE WHEN ${terminalGoalPushSql(kind)} THEN NULL::text
      WHEN p.id IS NULL THEN ${taskHost}
      WHEN p.state = 'dispatching' AND NOT (p.send_attempts > 0 AND coalesce(p.credential_fence ? 'checkout',false)) THEN p.runtime_id END
    FROM (SELECT ${currentPushIdSql(kind)} AS id OFFSET 0) wanted_push
    LEFT JOIN LATERAL (SELECT id, state, runtime_id, send_attempts, credential_fence FROM git_push_requests
      WHERE id = wanted_push.id LIMIT 1) p ON true)`;
}

function gitPushRoutingSql(runtimeId?: string | SQL): SQL {
  return sql`(SELECT p.runtime_id FROM git_push_requests p
    WHERE p.id = ${effectivePushIdSql(sql`task_effects.payload->>'pushId'`)}
      AND p.state = 'dispatching' AND NOT (p.send_attempts > 0 AND coalesce(p.credential_fence ? 'checkout',false)) AND p.origin <> 'ssh'
      ${runtimeId === undefined ? sql`` : sql`AND p.runtime_id = ${runtimeId}`})`;
}

/** Native push and publication routes consult the same effective dispatch row. */
function effectPushProbeRoutingSql(): SQL {
  const native = sql`task_effects.effect_kind = 'git_push'`;
  const pushId = effectivePushIdSql(sql`CASE WHEN ${native} THEN task_effects.payload->>'pushId'
    ELSE ${currentPushSeedSql()} END`);
  return sql`(SELECT CASE WHEN ${terminalGoalPushSql()} THEN NULL::text
      WHEN ${native} THEN CASE WHEN p.state = 'dispatching' AND NOT (p.send_attempts > 0 AND coalesce(p.credential_fence ? 'checkout',false)) AND p.origin <> 'ssh' THEN p.runtime_id END
      WHEN p.id IS NULL THEN ${taskHost}
      WHEN p.state = 'dispatching' AND NOT (p.send_attempts > 0 AND coalesce(p.credential_fence ? 'checkout',false)) THEN p.runtime_id END
    FROM (SELECT ${pushId} AS id OFFSET 0) wanted_push
    LEFT JOIN LATERAL (SELECT id, state, runtime_id, send_attempts, credential_fence, origin FROM git_push_requests
      WHERE id = wanted_push.id LIMIT 1) p ON true)`;
}

const EFFECT_ROUTING = {
  memory_repair_coordinator: socketFree,
  terminal_memory_repair: socketFree,
  memory_conflict_materialize: sql`(SELECT a.runtime_id FROM agents a WHERE a.id = (task_effects.payload->>'recipientAgentId')::integer)`,
  memory_stage_discard: socketFree,
  memory_stage_publish_direct: socketFree,
  webhook_merge_conflict_notice: socketFree,
  webhook_ci_completion: socketFree,

  runtime_spawn: frozenOwner,
  runtime_wake: frozenOwner,
  runtime_stop: frozenOwner,
  runtime_input: frozenOwner,
  input_interrupt: frozenOwner,
  replanning_interrupt: frozenOwner,
  worktree_cleanup: sql`task_effects.payload->>'runtimeId'`,
  task_data_purge: socketFree,
  pr_close: socketFree,
  agent_session_purge: sql`task_effects.payload->>'runtimeId'`,
  repository_mergeability_probe: taskOrAgentHost,
  repository_lineage_probe: sql`(SELECT coalesce(
      (SELECT t.runtime_id FROM tasks t WHERE t.id = ra.task_id),
      (SELECT a.runtime_id FROM agents a WHERE a.id = ra.coordinator_agent_id)
    ) FROM result_attempts ra
    WHERE ra.id = task_effects.payload->>'attemptId' AND ra.task_id = task_effects.task_id)`,
  commit_artifact_reconcile: taskOrAgentHost,
  git_push: gitPushRoutingSql(),
  result_publish: publicationRoutingSql("result_publish"),
  goal_reached_publish: publicationRoutingSql("goal_reached_publish"),
  provider_merge_reconcile: socketFree,
  result_member_merge: socketFree,
  agent_spawn_request: socketFree,
  approved_plan_release: socketFree,
  automatic_plan_approval: socketFree,
  automatic_validation_kick: socketFree,
  goal_cascade: socketFree,
  validation_runtime_deleted_notice: socketFree,
  queue_hint: socketFree,
  db_repair: dbRepairRoutingSql(),
  result_document_apply: socketFree,
  chat_mention_route: socketFree,
  conversation_branch_rollover: socketFree,
  base_branch_provision: socketFree,
  web_push: socketFree,
  goal_child_replacement_retire: socketFree,
  validation_budget_failure: socketFree,
  coordinator_exhaustion_failure: socketFree,
  runtime_processing_failure: socketFree,
} satisfies Record<TaskEffectKind, SQL>;

interface CandidateArm {
  /** Runtime-owned keys, if this family gets ownership from another relation. */
  owners?: (runtimeId: string | SQL) => SQL;
  /** Optional owner coordinate in addition to task_id. */
  ownerKey?: "agent_id" | "attempt_id";
  scope?: SQL;
  /** Equality against the owner key (or the runtime itself for direct ownership). */
  match: (runtimeId: string | SQL) => SQL;
  /** Residual routing only: match already proves the indexed part of the route. */
  eligible?: (runtimeId: string | SQL, now?: Date | SQL) => SQL;
}

const runtimeTasks = (runtimeId: string | SQL): SQL =>
  sql`SELECT t.id AS task_id FROM tasks t WHERE t.runtime_id = ${runtimeId}`;

const taskPinArm: CandidateArm = {
  owners: runtimeTasks,
  match: () => sql`task_effects.task_id = owner.task_id`,
  eligible: () => sql`(task_effects.effect_kind <> 'repository_lineage_probe' OR
    (SELECT ra.task_id FROM result_attempts ra WHERE ra.id = task_effects.payload->>'attemptId'
      LIMIT 1) = task_effects.task_id)`,
};

// The owner scan follows the runtime/agent index even with a dense local
// history; the due EXISTS can stop at the first successful owner probe.
const unpinnedAgentTasks = (runtimeId: string | SQL, condition: SQL): SQL =>
  sql`SELECT a.id AS agent_id, a.task_id FROM (
      SELECT a.id, a.task_id, a.runtime_id, a.wire_name FROM agents a
      WHERE a.runtime_id = ${runtimeId} OFFSET 0
    ) a WHERE ${condition}
      AND (SELECT t.runtime_id IS NULL FROM tasks t WHERE t.id = a.task_id) IS TRUE`;

const taskAgentArm: CandidateArm = {
  ownerKey: "agent_id",
  owners: (runtimeId) => unpinnedAgentTasks(runtimeId, sql`a.runtime_id IS NOT NULL`),
  match: () => sql`task_effects.task_id = owner.task_id
    AND ${positiveAgentIdSql(sql`task_effects.payload->>'agentId'`)} = owner.agent_id`,
};

const attemptAgentArm: CandidateArm = {
  ownerKey: "attempt_id",
  owners: (runtimeId) => sql`SELECT attempt.attempt_id, attempt.task_id FROM agents a
    CROSS JOIN LATERAL (SELECT ra.id AS attempt_id, ra.task_id FROM result_attempts ra
      WHERE ra.coordinator_agent_id = a.id
        AND (SELECT t.runtime_id IS NULL FROM tasks t WHERE t.id = ra.task_id) IS TRUE
      OFFSET 0) attempt
    WHERE a.runtime_id = ${runtimeId} ORDER BY a.id`,
  match: () => sql`task_effects.task_id = owner.task_id
    AND task_effects.payload->>'attemptId' = owner.attempt_id`,
};

const dispatchingPushTasks = (runtimeId: string | SQL) =>
  sql`SELECT p.task_id FROM git_push_requests p
    WHERE p.runtime_id = ${runtimeId} AND p.state = 'dispatching' AND NOT (p.send_attempts > 0 AND coalesce(p.credential_fence ? 'checkout',false))`;

// The exact push-chain decision is common to all three ways to reach a
// publication. The owner union supplies only task keys, not routing policy.
const publicationArm: CandidateArm = {
  owners: (runtimeId) => sql`${runtimeTasks(runtimeId)} UNION ALL
    SELECT task_id FROM (${unpinnedAgentTasks(runtimeId, sql`a.wire_name = 'coordinator'`)}) coordinator
    UNION ALL ${dispatchingPushTasks(runtimeId)}`,
  match: taskPinArm.match,
  eligible: (runtimeId) => sql`${publicationRoutingSql()} = ${runtimeId}`,
};

const memoryRecipientArm: CandidateArm = {
  ownerKey: "agent_id",
  owners: (runtimeId) => sql`SELECT a.id AS agent_id, a.task_id FROM agents a
    WHERE a.runtime_id = ${runtimeId} ORDER BY a.id`,
  match: () => sql`task_effects.task_id = owner.task_id
    AND (task_effects.payload->>'recipientAgentId')::integer = owner.agent_id`,
};

const frozenOwnerArm: CandidateArm = {
  match: (runtimeId) => sql`task_effects.runtime_id = ${runtimeId}`,
};

const payloadRuntimeArm: CandidateArm = {
  match: (runtimeId) => sql`task_effects.payload->>'runtimeId' = ${runtimeId}`,
};

/**
 * Push continuations retain their owner (and task). The task key also admits
 * an unowned push on that task; the exact recheck follows the credential chain.
 */
const dispatchingPushArm: CandidateArm = {
  owners: dispatchingPushTasks,
  match: taskPinArm.match,
  eligible: (runtimeId) => sql`${gitPushRoutingSql(runtimeId)} = ${runtimeId}`,
};

const dreamRepairArm: CandidateArm = {
  ownerKey: "agent_id",
  owners: (runtimeId) => sql`SELECT a.id AS agent_id, a.task_id FROM agents a
    WHERE a.runtime_id = ${runtimeId} AND a.pid IS NOT NULL`,
  scope: sql`${repairPrefix} = 'dream_wake'`,
  match: () => sql`task_effects.task_id = owner.task_id
    AND ${positiveAgentIdSql(sql`task_effects.payload->'dreamWake'->>'agentId'`)} = owner.agent_id`,
  eligible: () => dreamModeSupported,
};

const conversationRepairScope = sql`${repairPrefix} IN ('conversation_revive', 'conversation_wake') AND NOT (task_effects.payload ? 'invalidationBinding')`;
const pinnedConversationRepairArm: CandidateArm = {
  owners: runtimeTasks,
  scope: conversationRepairScope,
  match: taskPinArm.match,
};

// An unpinned conversation can pick a different placeable host, even if its
// agent has a retained affinity. The prefix-specific global due index keeps
// this exception scoped to active conversation repairs.
const unpinnedConversationRepairArm: CandidateArm = {
  scope: conversationRepairScope,
  match: () =>
    sql`(SELECT t.runtime_id IS NULL FROM tasks t WHERE t.id = task_effects.task_id) IS TRUE`,
  eligible: (runtimeId, now) => sql`${conversationPlacementSql(now)} = ${runtimeId}`,
};

const REPAIR_CANDIDATE_ARMS = {
  fork_batch: [],
  dream_wake: [dreamRepairArm],
  validation_cancellation: [],
  runtime_agent_exit: [],
  task_pause_resume: [],
  manual_replacement: [],
  conversation_revive: [pinnedConversationRepairArm, unpinnedConversationRepairArm],
  conversation_wake: [pinnedConversationRepairArm, unpinnedConversationRepairArm],
  agent_spawn: [],
  goal_plan_review: [],
  goal_result_review: [],
  terminal_teardown_backfill: [],
  replacement_start_failure: [],
  chunk_graph: [],
} satisfies Record<keyof ReturnType<typeof dbRepairRouting>, CandidateArm[]>;

const EFFECT_CANDIDATE_ARMS = {
  memory_repair_coordinator: [],
  terminal_memory_repair: [],
  memory_conflict_materialize: [memoryRecipientArm],
  memory_stage_discard: [],
  memory_stage_publish_direct: [],
  webhook_merge_conflict_notice: [],
  webhook_ci_completion: [],
  runtime_spawn: [frozenOwnerArm],
  runtime_wake: [frozenOwnerArm],
  runtime_stop: [frozenOwnerArm],
  runtime_input: [frozenOwnerArm],
  input_interrupt: [frozenOwnerArm],
  replanning_interrupt: [frozenOwnerArm],
  worktree_cleanup: [payloadRuntimeArm],
  task_data_purge: [],
  pr_close: [],
  agent_session_purge: [payloadRuntimeArm],
  repository_mergeability_probe: [taskPinArm, taskAgentArm],
  repository_lineage_probe: [taskPinArm, attemptAgentArm],
  commit_artifact_reconcile: [taskPinArm, taskAgentArm],
  git_push: [dispatchingPushArm],
  result_publish: [publicationArm],
  goal_reached_publish: [publicationArm],
  provider_merge_reconcile: [],
  result_member_merge: [],
  agent_spawn_request: [],
  approved_plan_release: [],
  automatic_plan_approval: [],
  automatic_validation_kick: [],
  goal_cascade: [],
  validation_runtime_deleted_notice: [],
  queue_hint: [],
  db_repair: [...new Set(Object.values(REPAIR_CANDIDATE_ARMS).flat())],
  result_document_apply: [],
  chat_mention_route: [],
  conversation_branch_rollover: [],
  base_branch_provision: [],
  web_push: [],
  goal_child_replacement_retire: [],
  validation_budget_failure: [],
  coordinator_exhaustion_failure: [],
  runtime_processing_failure: [],
} satisfies Record<TaskEffectKind, CandidateArm[]>;

interface RuntimeEffectCandidateOptions {
  runtimeId: string | SQL;
  now?: Date | SQL;
  kinds: readonly TaskEffectKind[];
  clock: SQL;
  state: "pending" | "leased";
  query: "due" | "deadline" | "page";
  after?: string | SQL;
}

function candidateArms(kinds: readonly TaskEffectKind[]): Map<CandidateArm, TaskEffectKind[]> {
  const candidates = new Map<CandidateArm, TaskEffectKind[]>();
  for (const kind of kinds) {
    for (const arm of EFFECT_CANDIDATE_ARMS[kind]) {
      const related = candidates.get(arm) ?? [];
      if (!related.includes(kind)) related.push(kind);
      candidates.set(arm, related);
    }
  }
  return candidates;
}

function effectCandidateRange(
  {
    clock,
    state,
    query,
    after,
  }: Pick<RuntimeEffectCandidateOptions, "clock" | "state" | "query" | "after">,
  arm: CandidateArm,
  armKinds: readonly TaskEffectKind[],
) {
  const due =
    state === "pending"
      ? sql`greatest(task_effects.available_at, task_effects.retry_not_before)`
      : sql`task_effects.lease_expires_at`;
  const stateSql = state === "pending" ? sql`'pending'` : sql`'leased'`;
  const dueBound = query === "deadline" ? sql`${due} > ${clock}` : sql`${due} <= ${clock}`;
  const readiness = sql`task_effects.state = ${stateSql} AND task_effects.retry_gave_up_at IS NULL
      AND ${dueBound}
      ${state === "pending" && query !== "deadline" ? sql`AND task_effects.available_at <= ${clock}` : sql``}
      ${arm.scope === undefined ? sql`` : sql`AND ${arm.scope}`}
      ${after === undefined ? sql`` : sql`AND task_effects.id > ${after}`}`;
  const ready = armKinds.length
    ? sql`task_effects.effect_kind IN (${sql.join(
        armKinds.map((kind) => sql`'${sql.raw(kind)}'`),
        sql`, `,
      )}) AND ${readiness}`
    : readiness;
  // A sparse global range probe avoids walking historical runtime owners
  // when this family has nothing on the requested side of the clock. Fixing
  // one kind per probe allows the kind-specific index to seek by deadline.
  const splitRange = state === "pending" && query === "deadline";
  const someReady = splitRange
    ? sql.join(
        armKinds.map(
          (kind) => sql`coalesce((
      SELECT true FROM task_effects WHERE task_effects.effect_kind = '${sql.raw(kind)}'
        AND ${readiness} ORDER BY ${due} LIMIT 1
    ), false)`,
        ),
        sql` OR `,
      )
    : // Keep the lease-time range on the index when a repair prefix also has
      // a full-key identity index; a preflight only needs the first lease.
      state === "leased"
      ? sql`coalesce((SELECT true FROM task_effects WHERE ${ready} ORDER BY ${due} LIMIT 1), false)`
      : sql`EXISTS (SELECT 1 FROM task_effects WHERE ${ready})`;
  return { due, ready, someReady };
}

function candidateEligibleSql(
  arm: CandidateArm,
  armKinds: readonly TaskEffectKind[],
  runtimeId: string | SQL,
  now?: Date | SQL,
): SQL {
  const route = arm.eligible?.(runtimeId, now) ?? sql`true`;
  return sql`(${route}) ${armKinds.some((kind) => externalEffectKinds[kind]) ? sql`AND NOT ${externalEffectSuppressedSql()}` : sql``}`;
}

/** Each arm can stop after its first eligible effect for a flag or deadline. */
export function runtimeEffectCandidateArmsSql(options: RuntimeEffectCandidateOptions): SQL {
  const { runtimeId, now, kinds, query } = options;
  const arms = [...candidateArms(kinds)].map(([arm, armKinds]) => {
    const { due, ready, someReady } = effectCandidateRange(options, arm, armKinds);
    const rows = sql`SELECT task_effects.id, ${due} AS due FROM task_effects
      WHERE ${ready} AND ${arm.match(runtimeId)} AND ${candidateEligibleSql(arm, armKinds, runtimeId, now)}
      ${query === "due" && arm.owners ? sql`LIMIT 1` : query === "page" ? sql`OFFSET 0` : sql`ORDER BY ${due} LIMIT 1`}`;
    if (!arm.owners) return sql`(${rows})`;
    return sql`(SELECT candidate.id, candidate.due FROM (${arm.owners(runtimeId)}) owner
      CROSS JOIN LATERAL (${rows}) candidate
      WHERE (${someReady})
      ${query === "due" ? sql`LIMIT 1` : sql``})`;
  });
  return arms.length
    ? sql.join(arms, sql` UNION ALL `)
    : sql`SELECT NULL::text AS id, NULL::timestamptz AS due WHERE false`;
}

/**
 * The pending clock windows share one ordered range plan. Leased work has a
 * separate index predicate and lease-expiry key.
 */
export function runtimeEffectProbeArmsSql(
  options: {
    runtimeId: string | SQL;
    now?: Date | SQL;
    kinds: readonly TaskEffectKind[];
  } & ({ dueClock: SQL; futureClock?: SQL } | { dueClock?: never; futureClock: SQL }),
): SQL {
  const { runtimeId, now, kinds, dueClock, futureClock } = options;
  const phaseValues = sql.join(
    [...(dueClock ? [sql`(0)`] : []), ...(futureClock ? [sql`(1), (2)`] : [])],
    sql`, `,
  );
  // The prefix/time range drives both pinned and placeable conversation
  // probes. The canonical route chooses the pin before attempting placement.
  const conversationProbe: CandidateArm = {
    scope: conversationRepairScope,
    match: () => sql`true`,
    eligible: (runtimeId, now) => sql`${conversationHostSql(now)} = ${runtimeId}`,
  };
  const owners = [...candidateArms(kinds)].flatMap(([arm, armKinds]) =>
    arm === pinnedConversationRepairArm
      ? []
      : [[arm === unpinnedConversationRepairArm ? conversationProbe : arm, armKinds] as const],
  );
  const asKind = (kind: TaskEffectKind) => sql`'${sql.raw(kind)}'`;
  interface OrderedRange {
    due: SQL;
    ready: SQL;
  }
  const ranges = (
    phase: SQL,
    scope: SQL | undefined,
    kinds: readonly TaskEffectKind[],
  ): [OrderedRange, ...OrderedRange[]] => {
    const kindScope = kinds.length
      ? sql`AND task_effects.effect_kind IN (${sql.join(kinds.map(asKind), sql`, `)})`
      : sql``;
    const core = sql`task_effects.retry_gave_up_at IS NULL ${kindScope}
      ${scope === undefined ? sql`` : sql`AND ${scope}`}`;
    const pendingDue = sql`greatest(task_effects.available_at, task_effects.retry_not_before)`;
    // Both windows retain an index lower/upper bound. At the deadline the
    // residual strict test excludes equality; a positive probe includes it.
    const pendingRange =
      dueClock && futureClock
        ? sql`
      ${phase} < 2
      AND ${pendingDue} >= CASE WHEN ${phase} = 0 THEN '-infinity'::timestamptz ELSE ${futureClock} END
      AND ${pendingDue} <= CASE WHEN ${phase} = 0 THEN ${dueClock} ELSE 'infinity'::timestamptz END
      AND CASE WHEN ${phase} = 1 THEN ${pendingDue} > ${futureClock} ELSE true END`
        : dueClock
          ? sql`${pendingDue} <= ${dueClock} AND task_effects.available_at <= ${dueClock}`
          : sql`${phase} = 1 AND ${pendingDue} > ${futureClock}`;
    return [
      {
        due: pendingDue,
        ready: sql`task_effects.state = 'pending' AND ${core} AND ${pendingRange}`,
      },
      ...(futureClock
        ? [
            {
              due: sql`task_effects.lease_expires_at`,
              ready: sql`${phase} = 2 AND task_effects.state = 'leased'
          AND ${core} AND task_effects.lease_expires_at > ${futureClock}`,
            },
          ]
        : []),
    ];
  };
  const firstReady = (
    phase: SQL,
    scope: SQL | undefined,
    kinds: readonly TaskEffectKind[],
    extra = sql`true`,
  ) => {
    const [pending, leased] = ranges(phase, scope, kinds);
    const hasRow = ({ due, ready }: OrderedRange) => sql`coalesce((
      SELECT true FROM task_effects WHERE ${ready} AND ${extra} ORDER BY ${due} LIMIT 1
    ), false)`;
    return leased
      ? sql`CASE WHEN ${phase} = 2 THEN ${hasRow(leased)} ELSE ${hasRow(pending)} END`
      : hasRow(pending);
  };
  const guardedKinds = [
    ...new Set(owners.filter(([arm]) => arm.owners && !arm.scope).flatMap(([, kinds]) => kinds)),
  ];
  // An ordered, per-kind point probe is planned once per index lane, even
  // when several owner or routing families depend on the same kind.
  const readiness = guardedKinds.length
    ? sql`WITH ready_effect_kinds AS MATERIALIZED (
      SELECT phase.n, kind.effect_kind
      FROM (VALUES ${phaseValues}) phase(n)
      CROSS JOIN (VALUES ${sql.join(
        guardedKinds.map((kind) => sql`(${asKind(kind)}::text)`),
        sql`, `,
      )}) kind(effect_kind)
      WHERE ${firstReady(sql`phase.n`, undefined, [], sql`task_effects.effect_kind = kind.effect_kind`)}
    )`
    : sql``;
  const probePhase = futureClock ? sql`effect_probe_phase.n` : sql`0`;
  const someReady = (arm: CandidateArm, armKinds: readonly TaskEffectKind[]) =>
    !arm.scope
      ? sql`EXISTS (SELECT 1 FROM ready_effect_kinds
        WHERE n = ${probePhase}
          AND effect_kind IN (${sql.join(armKinds.map(asKind), sql`, `)}))`
      : firstReady(probePhase, arm.scope, armKinds);
  const taskOwners = owners.flatMap(([arm, armKinds], index) =>
    arm.owners
      ? [{ arm, armKinds, route: sql.raw(String(index)), keys: arm.owners(runtimeId) }]
      : [],
  );
  const hasBothPushRoutes =
    taskOwners.some(({ arm }) => arm === publicationArm) &&
    taskOwners.some(({ arm }) => arm === dispatchingPushArm);
  const sharedPushRoute = (arm: CandidateArm) =>
    hasBothPushRoutes && (arm === publicationArm || arm === dispatchingPushArm);
  const taskKinds = [...new Set(taskOwners.flatMap(({ armKinds }) => armKinds))];
  const taskScope = sql`task_effects.task_id = owner.task_id`;
  const taskProjection = sql`task_effects.id, task_effects.task_id, task_effects.effect_kind,
    task_effects.target, task_effects.payload, task_effects.result_publish_push_sequence`;
  const firstCandidate = (
    orderedRanges: ReturnType<typeof ranges>,
    projection: SQL,
    scope: SQL,
    exact: SQL,
  ) => {
    if (orderedRanges.length === 1) {
      const [range] = orderedRanges;
      return sql`SELECT task_effects.id, ${range.due} AS due FROM task_effects
        WHERE ${range.ready} AND ${scope} AND ${exact} ORDER BY ${range.due} LIMIT 1`;
    }
    // The clock bounds select one live arm. Keep its ordered physical index
    // path and share the exact route across both physical states.
    const candidates = sql.join(
      orderedRanges.map(
        ({ due, ready }) =>
          sql`(SELECT ${projection}, ${due} AS due FROM task_effects
        WHERE ${ready} AND ${scope} ORDER BY ${due} OFFSET 0)`,
      ),
      sql` UNION ALL `,
    );
    return sql`SELECT task_effects.id, task_effects.due FROM (${candidates}) task_effects
      WHERE ${exact} ORDER BY task_effects.due LIMIT 1`;
  };
  const taskEligible = sql`CASE owner.route ${sql.join(
    taskOwners.map(
      ({ arm, armKinds, route }) =>
        sql`WHEN ${route} THEN CASE WHEN task_effects.effect_kind IN (${sql.join(armKinds.map(asKind), sql`, `)})
        ${arm.scope === undefined ? sql`` : sql`AND ${arm.scope}`}
        THEN ${arm.match(runtimeId)} AND (${(sharedPushRoute(arm) ? undefined : arm.eligible?.(runtimeId, now)) ?? sql`true`}) ELSE false END`,
    ),
    sql` `,
  )} ELSE false END
    ${
      hasBothPushRoutes
        ? sql`AND CASE WHEN task_effects.effect_kind IN ('git_push', 'result_publish', 'goal_reached_publish')
        THEN ${effectPushProbeRoutingSql()} = ${runtimeId} ELSE true END`
        : sql``
    }
    ${taskKinds.some((kind) => externalEffectKinds[kind]) ? sql`AND NOT ${externalEffectSuppressedSql()}` : sql``}`;
  const limitDue = futureClock ? sql`LIMIT CASE WHEN ${probePhase} = 0 THEN 1 END` : sql`LIMIT 1`;
  // Indirect routes all carry the task key from a work-driving owner. Keep each
  // owner discovery and phase gate, then plan the task/time index path once.
  const taskOwnerCandidates = taskOwners.length
    ? sql`(SELECT candidate.id, candidate.due
      FROM (${sql.join(
        taskOwners.map(
          ({ arm, armKinds, route, keys }) =>
            sql`(SELECT owner_keys.task_id, ${route} AS route,
            ${arm.ownerKey === "agent_id" ? sql`owner_keys.agent_id::bigint` : sql`NULL::bigint`} AS agent_id,
            ${arm.ownerKey === "attempt_id" ? sql`owner_keys.attempt_id` : sql`NULL::text`} AS attempt_id
            FROM (${keys}) owner_keys WHERE ${someReady(arm, armKinds)})`,
        ),
        sql` UNION ALL `,
      )}) owner
      CROSS JOIN LATERAL (${firstCandidate(ranges(probePhase, undefined, taskKinds), taskProjection, taskScope, taskEligible)}) candidate
      ${limitDue})`
    : undefined;
  const arms = owners
    .filter(([arm]) => !arm.owners)
    .map(([arm, armKinds]) => {
      const armRanges = ranges(probePhase, arm.scope, armKinds);
      const match = arm.match(runtimeId);
      const eligible = candidateEligibleSql(arm, armKinds, runtimeId, now);
      if (!arm.eligible)
        return sql.join(
          armRanges.map(
            ({ due, ready }) =>
              sql`(SELECT task_effects.id, ${due} AS due FROM task_effects WHERE ${ready} AND ${match} AND ${eligible}
              ORDER BY ${due} LIMIT 1)`,
          ),
          sql` UNION ALL `,
        );
      const projection = sql`task_effects.id, task_effects.task_id, task_effects.effect_kind,
        task_effects.target, task_effects.payload, task_effects.result_publish_push_sequence`;
      return sql`(${firstCandidate(armRanges, projection, match, eligible)})`;
    });
  if (taskOwnerCandidates) arms.push(taskOwnerCandidates);
  const candidates = arms.length
    ? sql.join(arms, sql` UNION ALL `)
    : sql`SELECT NULL::text AS id, NULL::timestamptz AS due WHERE false`;
  if (!futureClock)
    return sql`${readiness}
    SELECT true AS ready, candidates.due FROM (${candidates}) candidates LIMIT 1`;
  return sql`${readiness}
    SELECT ${probePhase} = 0 AS ready, candidates.due
    FROM (VALUES ${phaseValues}) effect_probe_phase(n)
    CROSS JOIN LATERAL (
      SELECT * FROM (${candidates}) phase_candidates ${limitDue}
    ) candidates`;
}

export const SERVICE_EFFECT_KINDS = ["worktree_cleanup", "agent_session_purge"] as const;

export function effectSchedulerLane(kind: TaskEffectKind): SchedulerWakeupLane {
  return SERVICE_EFFECT_KINDS.some((serviceKind) => serviceKind === kind) ? "service" : "normal";
}

/** All non-service kinds, including socket-free kinds used by eager handoffs. */
export const NORMAL_RUNTIME_EFFECT_KINDS = (Object.keys(EFFECT_ROUTING) as TaskEffectKind[]).filter(
  (kind) => effectSchedulerLane(kind) === "normal",
);

export interface EffectRouteOptions {
  now?: Date | SQL;
  /** Optional narrowing known by the caller's candidate arm. */
  repairPrefixes?: readonly RepairPrefix[];
  recipientRuntimeId?: string | SQL;
  /**
   * Only these kinds get a routing arm; every other kind routes to NULL. A
   * caller passing a subset must also restrict `effect_kind` to it.
   */
  kinds?: readonly TaskEffectKind[];
}

/**
 * Pinned recipient id before the runtime-row check. Each route subquery appears
 * once; compare it through one `runtimes` lookup.
 */
export function effectRouteSql(options: EffectRouteOptions = {}): SQL<string | null> {
  const routing: Record<TaskEffectKind, SQL> = {
    ...EFFECT_ROUTING,
    db_repair: dbRepairRoutingSql(options.now, options.repairPrefixes),
    git_push: gitPushRoutingSql(options.recipientRuntimeId),
  };
  const kinds = options.kinds ?? (Object.keys(routing) as TaskEffectKind[]);
  if (kinds.includes("result_publish") && kinds.includes("goal_reached_publish")) {
    // Unnarrowed, native push and publication share one walk to the dispatch row.
    const oneWalk = kinds.includes("git_push") && options.recipientRuntimeId === undefined;
    const publication = oneWalk ? effectPushProbeRoutingSql() : publicationRoutingSql();
    if (oneWalk) routing.git_push = publication;
    routing.result_publish = publication;
    routing.goal_reached_publish = publication;
  }
  return sql<string | null>`(${groupedCaseSql(
    sql`task_effects.effect_kind`,
    kinds.map((kind) => [kind, routing[kind]] as const),
  )})`;
}

/** Recipient from current DB facts. Deleted runtimes have no socket work. */
export function effectRoutingSql(
  kind?: TaskEffectKind,
  options: EffectRouteOptions = {},
): SQL<string | null> {
  const route = kind
    ? { ...EFFECT_ROUTING, db_repair: dbRepairRoutingSql(options.now, options.repairPrefixes) }[
        kind
      ]
    : effectRouteSql(options);
  return sql<
    string | null
  >`(SELECT recipient.id FROM runtimes recipient WHERE ${options.recipientRuntimeId === undefined ? sql`` : sql`recipient.id = ${options.recipientRuntimeId} AND `}
    recipient.id = (${route}) AND ${kind ? (externalEffectKinds[kind] ? sql`NOT ${externalEffectSuppressedSql()}` : sql`true`) : options.kinds && !options.kinds.some((kind) => externalEffectKinds[kind]) ? sql`true` : sql`NOT ${externalEffectSuppressedSql()}`})`;
}
