import {
  completeForkContext,
  rejectForkContext,
  rejectForkContextsForRuntime,
} from "@/server/runtime/fork-context-waiter";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  parkReviewDormantFixture,
  seedCiOutcomeDelivery,
  seedVerifiedCi,
} from "../helpers/task-review-state";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { eq, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import {
  agents,
  artifacts,
  events,
  forgeCiHeadStates,
  forkSpawnAttempts,
  integrationInboxDeliveries,
  pendingAgentInputs,
  plans,
  resultAttemptMemberApprovals,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultValidationLinks,
  taskEffects,
  taskFollowupCycleOwners,
  taskResults,
  taskStates,
  tasks,
  todos,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { REVIEW_RELEASE_GRACE_MS } from "@/server/task-state/review-release-grace";
import {
  TASK_ENTITY_LIVE_FIELDS,
  TASK_ENTITY_FIELDS,
  TASK_ENTITY_INTERNAL_FIELDS,
  taskEntityImpactForSources,
  type TaskEntityField,
  type TaskEntityInternalField,
} from "@/server/task-state/entity-dependencies";
import {
  decodeReviewChecks,
  recomputeTaskEntityFields,
  recomputeTaskEntityFieldsBatch,
} from "@/server/task-state/entity-recompute";
import {
  readLifecycleOwnerIds,
  readLifecycleOwnerIdsBatch,
} from "@/server/engine/task-owner-state";
import { agentExecutionStatusSql } from "@/server/task-state/agent-execution-status";
import { agentSlotWaitingSql } from "@/server/task-state/agent-slot-wait";
import { registerTaskCardUpsert } from "@/server/task-state/card-cursor";
import { resolveTaskCard } from "@/server/engine/task-views";
import {
  materializeStoredTaskPresentation,
  storedTaskPresentationSelect,
} from "@/server/task-state/presentation-read";
import { taskStateMark } from "@/lib/task-state/presentation";
import { taskPresentationStateFromEntity } from "@/lib/task-state/presentation-dto";
import type { Tx } from "@/server/task-state/tx";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

const PRESENTATION_ENTITY_FIELDS = [
  "agentWorking",
  "agentDreaming",
  "agentSlotWaiting",
  "degraded",
  "codeTargetPushRefused",
  "openUserQuestion",
  "findingDecisionNeeded",
  "ciRunning",
  "hasAmbiguousRuntimeInputEffect",
  "planValidationRunning",
  "codeValidationRunning",
  "quotaPausedUntil",
  "followup",
  "reviewTargetId",
  "agentInputPending",
  "resultValidationOwed",
  "reviewChecksPending",
  "ciReportDueBy",
  "ciOutcomeHandoff",
] as const satisfies readonly TaskEntityField[];

const PRESENTATION_INTERNAL_FIELDS = [
  "currentPlanId",
  "activePlanValidationRoundId",
  "activeResultValidationRoundId",
  "pendingUserQuestionIds",
  "pendingRuntimeInputEffectIds",
  "deliverableReviewOwner",
] as const satisfies readonly TaskEntityInternalField[];

async function recompute(
  db: TestDb,
  taskId: string,
  entityFields: readonly TaskEntityField[] = PRESENTATION_ENTITY_FIELDS,
  internalFields: readonly TaskEntityInternalField[] = PRESENTATION_INTERNAL_FIELDS,
) {
  const result = await db.transaction((tx) =>
    recomputeTaskEntityFields(tx, taskId, { entityFields, internalFields }),
  );
  if (!result) throw new Error(`task recompute fixture ${taskId} missing`);
  return result;
}

async function seedRuntimeInputEffect(
  db: TestDb | Tx,
  fixture: ScaffoldResult,
  input: { id: string; state: "pending" | "leased" | "ambiguous" | "succeeded" | "dead" },
) {
  await db.insert(taskEffects).values({
    id: input.id,
    originKey: `origin:${input.id}`,
    taskId: fixture.taskId,
    effectKind: "runtime_input",
    target: `target:${input.id}`,
    state: input.state,
    originCycle: 1,
    runtimeId: `runtime:${input.id}`,
    agentId: String(fixture.coordinator.id),
    executionGeneration: 0,
    ...(input.state === "leased"
      ? { leaseToken: `lease:${input.id}`, leaseExpiresAt: new Date("2099-01-01T00:00:00Z") }
      : {}),
    ...(input.state === "ambiguous"
      ? { ambiguousAt: new Date("2026-01-01T00:00:00Z"), ambiguityDetail: { reason: "test" } }
      : {}),
  });
}

async function seedOpenResult(
  db: TestDb,
  fixture: ScaffoldResult,
  input: {
    cycle?: number;
    attemptState?: "submitted" | "changes_requested";
    resultState?: "open" | "accepted";
  } = {},
) {
  const resultId = ulid();
  const attemptId = ulid();
  const cycle = input.cycle ?? 1;
  await db.insert(taskResults).values({
    id: resultId,
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    cycle,
    number: 1,
    state: "open",
  });
  await db.insert(resultAttempts).values({
    id: attemptId,
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    resultId,
    cycle,
    attemptNumber: 1,
    coordinatorAgentId: fixture.coordinator.id,
    commandId: `result:${attemptId}`,
    summary: "Recompute result",
    requestHash: "a".repeat(64),
    validationRequired: false,
    state: input.attemptState ?? "submitted",
  });
  await db
    .update(taskResults)
    .set({ currentAttemptId: attemptId })
    .where(eq(taskResults.id, resultId));
  if (input.resultState === "accepted") {
    await db
      .update(taskResults)
      .set({
        state: "accepted",
        acceptanceCause: "automatic_acceptance",
        acceptedAt: new Date("2026-01-01T00:00:00Z"),
      })
      .where(eq(taskResults.id, resultId));
  }
  return { resultId, attemptId };
}

/*
 * Frozen reference: the review-check scalars as two independent reviewed-Result
 * evaluations, copied from the original selects. The combined entityReviewChecks
 * projection must return what these return.
 */
const originalReviewParkedAssessSql = sql<boolean>`(task_states.phase = 'assess' AND (
  task_states.assess_mode = 'deliverable'
  OR (
    task_states.assess_mode = 'dormant'
    AND EXISTS (
      SELECT 1
      FROM task_dormant_episode_owners
      WHERE task_dormant_episode_owners.task_id = tasks.id
        AND task_dormant_episode_owners.return_phase = 'assess'
    )
  )
))`;

function originalReviewedResultSql<T>(select: SQL<T>): SQL<T | null> {
  return sql<T | null>`CASE WHEN ${originalReviewParkedAssessSql}
    AND NOT EXISTS (
      SELECT 1 FROM validation_rounds live_round
      WHERE live_round.task_id = tasks.id
        AND live_round.target_kind = 'result'
        AND live_round.status NOT IN ('settled', 'cancelled')
    ) THEN (
      SELECT ${select}
      FROM (SELECT 1) review_anchor
      LEFT JOIN LATERAL (
        SELECT task_results.current_attempt_id AS attempt_id
        FROM task_results
        WHERE task_results.task_id = tasks.id AND task_results.state = 'open'
        LIMIT 1
      ) open_result ON true
      LEFT JOIN LATERAL (
        SELECT
          result_attempt_publications.provider_pull_request_number AS pr_number,
          result_attempt_publications.submitted_head_sha AS head_sha,
          result_attempt_publications.created_at AS created_at
        FROM result_attempt_publications
        WHERE result_attempt_publications.task_id = tasks.id
          AND result_attempt_publications.attempt_id = open_result.attempt_id
        ORDER BY result_attempt_publications.created_at DESC
        LIMIT 1
      ) designation ON true
      LEFT JOIN LATERAL (
        SELECT task_effects.state
        FROM task_effects
        WHERE task_effects.task_id = tasks.id
          AND task_effects.effect_kind = 'result_publish'
          AND task_effects.target = open_result.attempt_id
        ORDER BY task_effects.created_at DESC, task_effects.id DESC
        LIMIT 1
      ) publish ON true
      LEFT JOIN LATERAL (
        SELECT artifacts.ref_data
        FROM artifacts
        WHERE artifacts.task_id = tasks.id
          AND artifacts.type = 'pr'
          AND (designation.pr_number IS NULL OR artifacts.pr_number = designation.pr_number)
        ORDER BY artifacts.created_at DESC, artifacts.id DESC
        LIMIT 1
      ) pr ON true
      LEFT JOIN LATERAL (
        SELECT h.inventory_status, h.covered_demand_revision, h.demand_revision
        FROM forge_ci_head_states h
        INNER JOIN projects p ON p.id = tasks.project_id AND p.account_id = h.account_id
        WHERE h.provider = pr.ref_data->'repository'->>'provider'
          AND h.host = pr.ref_data->'repository'->>'host'
          AND h.forge_repo_id = pr.ref_data->'repository'->>'forgeRepoId'
          AND h.head_sha = lower(pr.ref_data->>'headSha')
        LIMIT 1
      ) ci_head ON true
    ) ELSE NULL END`;
}

const originalDesignatedHeadReported = sql`(
  jsonb_typeof(pr.ref_data->'headSha') = 'string'
  AND lower(pr.ref_data->>'headSha') = lower(designation.head_sha)
)`;

const originalReviewChecksPending = sql<boolean>`COALESCE(${originalReviewedResultSql<boolean>(sql<boolean>`CASE
  WHEN pr.ref_data IS NOT NULL AND EXISTS (SELECT 1 FROM project_git_remotes p WHERE p.project_id = tasks.project_id AND p.id=tasks.remote_id AND p.state='attached')
    AND NOT COALESCE(ci_head.covered_demand_revision = ci_head.demand_revision
      AND ci_head.inventory_status IN ('passed', 'empty', 'failed', 'cancelled'), false) THEN true
  WHEN open_result.attempt_id IS NULL THEN false
  WHEN designation.pr_number IS NOT NULL THEN NOT COALESCE(${originalDesignatedHeadReported}, false)
  ELSE COALESCE(publish.state IN ('pending', 'leased'), false)
END`)}, false)`;

const originalReviewGrace = sql`make_interval(secs => ${REVIEW_RELEASE_GRACE_MS / 1000})`;
const originalReviewAnchor = sql`greatest(task_states.phase_changed_at, designation.created_at)`;

const originalCiReportDueBy = originalReviewedResultSql<Date | null>(sql<Date | null>`CASE
  WHEN pr.ref_data IS NULL THEN NULL
  WHEN open_result.attempt_id IS NOT NULL
    AND designation.pr_number IS NULL
    AND publish.state IN ('pending', 'leased') THEN NULL
  WHEN designation.pr_number IS NOT NULL AND NOT COALESCE(${originalDesignatedHeadReported}, false) THEN NULL
  WHEN ci_head.inventory_status IS DISTINCT FROM 'empty'
    OR ci_head.covered_demand_revision IS DISTINCT FROM ci_head.demand_revision THEN NULL
  WHEN pr.ref_data->>'merge_conflict' IN ('true', 'checking') THEN NULL
  WHEN ${originalReviewAnchor} + ${originalReviewGrace} <= ${dbNow()} THEN NULL
  ELSE ${originalReviewAnchor} + ${originalReviewGrace}
END`).mapWith(tasks.updatedAt);

async function originalReviewChecks(db: TestDb, taskId: string) {
  const [row] = await db
    .select({
      reviewChecksPending: originalReviewChecksPending,
      ciReportDueBy: originalCiReportDueBy,
    })
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, taskId));
  if (!row) throw new Error("reference task missing");
  return row;
}

describe("task recompute derivation contracts", () => {
  it("batches correlated full and narrow images with task-local cursors and agent parts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const first = await scaffoldTask(db, { taskStatus: "running" });
      const second = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      const closed = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
      await db.update(tasks).set({ updatedAt: new Date("2026-01-01T00:00:00Z") });
      await db
        .update(taskStates)
        .set({ pausedAt: new Date(), pausedBy: first.userId })
        .where(eq(taskStates.taskId, first.taskId));
      const full = {
        entityFields: TASK_ENTITY_FIELDS,
        internalFields: TASK_ENTITY_INTERNAL_FIELDS,
        includeAgentParts: true,
      };
      const narrow = { entityFields: ["phase", "agentWorking"] as const, internalFields: [] };
      const observed = observeTestDatabase(pglite);
      await observed.db.transaction(async (tx) => {
        const cursor = registerTaskCardUpsert(tx, {
          taskId: first.taskId,
          projectId: first.projectId,
        });
        const requests = [
          { taskId: first.taskId, selection: full },
          { taskId: second.taskId, selection: full },
          { taskId: closed.taskId, selection: narrow },
          { taskId: "missing-task", selection: full },
        ];
        const batch = await recomputeTaskEntityFieldsBatch(tx, requests);
        expect(observed.queries).toHaveLength(2);
        expect(batch.size).toBe(3);
        expect(batch.has("missing-task")).toBe(false);
        expect(batch.get(first.taskId)?.cursorRef).toBe(cursor);
        expect(batch.get(second.taskId)?.cursorRef).toBeUndefined();
        expect(batch.get(first.taskId)?.entity.updatedAt).not.toEqual(
          new Date("2026-01-01T00:00:00Z"),
        );
        expect(batch.get(second.taskId)?.entity.updatedAt).toEqual(
          new Date("2026-01-01T00:00:00Z"),
        );
        expect(batch.get(first.taskId)?.agentParts?.agents).toHaveLength(2);
        expect(batch.get(second.taskId)?.agentParts?.agents).toHaveLength(1);
        for (const request of requests) {
          expect(batch.get(request.taskId) ?? null).toEqual(
            await recomputeTaskEntityFields(tx, request.taskId, request.selection),
          );
        }
        const beforeEmpty = observed.queries.length;
        expect(await recomputeTaskEntityFieldsBatch(tx, [])).toEqual(new Map());
        expect(observed.queries).toHaveLength(beforeEmpty);
        const duplicate = { taskId: first.taskId, selection: full };
        await expect(recomputeTaskEntityFieldsBatch(tx, [duplicate, duplicate])).rejects.toThrow(
          "duplicate task entity recompute request",
        );
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps raw batch lifecycle owner names and values equal to scalar owners", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      const ownerless = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      const cycle = 2;
      await ensureTaskPlanCycleClaimTx(db, fixture.taskId, cycle);
      const planId = ulid();
      await db.insert(plans).values({
        id: planId,
        taskId: fixture.taskId,
        content: "Owner Plan",
        approvalStatus: "pending",
        revision: 1,
        cycle,
        isCurrent: true,
      });
      const result = await seedOpenResult(db, fixture, { cycle });
      const planRound = ulid();
      const resultRound = ulid();
      await db.insert(validationRounds).values([
        {
          id: planRound,
          projectId: fixture.projectId,
          taskId: fixture.taskId,
          targetKind: "plan",
          planId,
          status: "running",
        },
        {
          id: resultRound,
          projectId: fixture.projectId,
          taskId: fixture.taskId,
          targetKind: "result",
          resultId: result.resultId,
          attemptId: result.attemptId,
          status: "running",
        },
      ]);
      const [head] = await db
        .select({ id: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      if (!head) throw new Error("owner fixture missing lifecycle head");
      const reopenedEventId = ulid();
      await db.insert(events).values({
        id: reopenedEventId,
        taskId: fixture.taskId,
        eventType: "TaskReopened",
        source: "system",
        payload: { type: "TaskReopened", cycle, previousCycle: 1 },
        lifecycleSubjectKind: "task",
        lifecycleTaskId: fixture.taskId,
        previousLifecycleEventId: head.id,
      });
      await db.insert(taskFollowupCycleOwners).values({
        taskId: fixture.taskId,
        cycle,
        agentId: fixture.coordinator.id,
        executionGeneration: 0,
        branchName: "",
        closedEventId: head.id,
        reopenedEventId,
      });
      await db.transaction(async (tx) => {
        const expected = {
          followupReopenedEventId: reopenedEventId,
          currentPlanId: planId,
          activePlanValidationRoundId: planRound,
          currentResultId: result.resultId,
          currentResultAttemptId: result.attemptId,
          activeResultValidationRoundId: resultRound,
          currentRepositoryHead: null,
        };
        expect(await readLifecycleOwnerIds(tx, fixture.taskId, cycle)).toEqual(expected);
        const batch = await readLifecycleOwnerIdsBatch(tx, [
          { taskId: fixture.taskId, cycle },
          { taskId: ownerless.taskId, cycle: 1 },
        ]);
        expect(batch.get(fixture.taskId)).toEqual(expected);
        expect(batch.get(ownerless.taskId)).toEqual(
          await readLifecycleOwnerIds(tx, ownerless.taskId, 1),
        );
        const wrongCycle = await readLifecycleOwnerIdsBatch(tx, [
          { taskId: fixture.taskId, cycle: 1 },
        ]);
        expect(wrongCycle.get(fixture.taskId)).toEqual({
          ...expected,
          followupReopenedEventId: null,
          currentResultId: null,
          currentResultAttemptId: null,
        });
        expect(await readLifecycleOwnerIdsBatch(tx, [])).toEqual(new Map());
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps dispatching capture receipts and due-only fork scheduling out of presentation fields", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "unknown",
        withWorker: true,
        workerState: "idle",
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: fixture.accountId,
      });
      const attemptId = crypto.randomUUID();
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: incarnation, pid: null })
        .where(eq(agents.id, fixture.coordinator.id));
      const owner = {
        attemptId,
        taskId: fixture.taskId,
        runtimeId,
        agentId: fixture.coordinator.id,
        generation: 0,
        incarnation,
      };
      await db.insert(forkSpawnAttempts).values({
        ...owner,
        rootAttemptId: attemptId,
        sourceAgentId: fixture.coordinator.id,
        sourceSessionId: "capture-source",
        runtimeCommandId: attemptId,
        repoExpiries: [],
        state: "dispatching",
      });
      const read = () =>
        db.transaction((tx) =>
          recomputeTaskEntityFields(tx, fixture.taskId, {
            entityFields: PRESENTATION_ENTITY_FIELDS,
            internalFields: PRESENTATION_INTERNAL_FIELDS,
            includeAgentParts: true,
          }),
        );
      const before = await read();
      for (const settle of [
        () => completeForkContext(db, runtimeId, { attemptId, agentId: fixture.coordinator.id }),
        () => rejectForkContext(db, owner, "capture failed"),
        () => rejectForkContextsForRuntime(db, runtimeId),
      ]) {
        await db
          .update(forkSpawnAttempts)
          .set({ state: "dispatching", captureError: null })
          .where(eq(forkSpawnAttempts.attemptId, attemptId));
        await settle();
        expect(await read()).toEqual(before);
      }
      await db
        .update(forkSpawnAttempts)
        .set({ state: "waiting_slot", dueAt: new Date("2099-01-01") })
        .where(eq(forkSpawnAttempts.attemptId, attemptId));
      const waiting = await read();
      expect(waiting?.entity.agentSlotWaiting).toBe(true);
      await db
        .update(forkSpawnAttempts)
        .set({ dueAt: new Date("2026-01-01") })
        .where(eq(forkSpawnAttempts.attemptId, attemptId));
      expect(await read()).toEqual(waiting);
      // A live sibling wins over slot-waiting; a task pause suppresses both.
      if (!fixture.worker) throw new Error("missing worker");
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, fixture.worker.id));
      const green = await read();
      expect(green?.entity.agentWorking).toBe(true);
      expect(green?.entity.agentSlotWaiting).toBe(true);
      await db.transaction(async (tx) => {
        await tx
          .update(taskStates)
          .set({ pausedAt: new Date(), pausedBy: fixture.userId })
          .where(eq(taskStates.taskId, fixture.taskId));
        const paused = await recomputeTaskEntityFields(tx, fixture.taskId, {
          entityFields: PRESENTATION_ENTITY_FIELDS,
          internalFields: PRESENTATION_INTERNAL_FIELDS,
          includeAgentParts: true,
        });
        expect(paused?.entity.agentWorking).toBe(false);
        expect(paused?.entity.agentSlotWaiting).toBe(false);
        await tx
          .update(taskStates)
          .set({ pausedAt: null, pausedBy: null })
          .where(eq(taskStates.taskId, fixture.taskId));
        const resumed = await recomputeTaskEntityFields(tx, fixture.taskId, {
          entityFields: PRESENTATION_ENTITY_FIELDS,
          internalFields: PRESENTATION_INTERNAL_FIELDS,
          includeAgentParts: true,
        });
        expect(resumed?.entity.agentWorking).toBe(true);
        expect(resumed?.entity.agentSlotWaiting).toBe(true);
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("agrees with the status function on slot waiting for every owner row shape", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running" });
      const { taskId } = fixture;
      const { runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId });
      const shapes = [null, 4242].flatMap((pid) =>
        [null, runtimeId].flatMap((ownerRuntimeId) =>
          [null, "current"].flatMap((incarnation) =>
            [null, "current", "earlier"].flatMap((terminal) =>
              [null, new Date()].flatMap((stoppedAt) =>
                (["start", "fork"] as const).map((evidence) => ({
                  evidence,
                  agent: {
                    pid,
                    runtimeId: ownerRuntimeId,
                    turnIncarnationId: incarnation,
                    runtimeSpawnTerminalIncarnationId: terminal,
                    intentionalStopAt: stoppedAt,
                  },
                })),
              ),
            ),
          ),
        ),
      );
      const rows = await db
        .insert(agents)
        .values(
          shapes.map(({ agent }, index) => ({
            taskId,
            roleId: fixture.coordinatorRoleId,
            state: "unknown" as const,
            agentConfig: { type: "claude" as const, model: "sonnet" },
            worktreePath: "/w",
            branchName: "b",
            wireName: `shape-${String(index)}`,
            ...agent,
          })),
        )
        .returning({ id: agents.id, wireName: agents.wireName });
      const owners = rows.map((row) => {
        const shape = shapes[Number(row.wireName.slice("shape-".length))];
        if (!shape) throw new Error(`no shape for ${row.wireName}`);
        return { ...shape, id: row.id };
      });
      await db.insert(taskEffects).values(
        owners
          .filter(({ evidence }) => evidence === "start")
          .map(({ id, agent }) => ({
            id: ulid(),
            taskId,
            effectKind: "runtime_spawn" as const,
            target: String(id),
            state: "pending" as const,
            originCycle: 1,
            runtimeId,
            agentId: String(id),
            executionGeneration: 0,
            spawnIncarnationId: agent.turnIncarnationId,
            capacityWaitingSince: new Date(),
          })),
      );
      await db.insert(forkSpawnAttempts).values(
        owners
          .filter(({ evidence }) => evidence === "fork")
          .map(({ id }) => {
            const attemptId = crypto.randomUUID();
            return {
              attemptId,
              rootAttemptId: attemptId,
              runtimeCommandId: attemptId,
              taskId,
              runtimeId,
              agentId: id,
              generation: 0,
              incarnation: "current",
              sourceAgentId: fixture.coordinator.id,
              sourceSessionId: "capture-source",
              repoExpiries: [],
              state: "waiting_slot" as const,
            };
          }),
      );
      const read = await db
        .select({
          id: agents.id,
          projected: agentSlotWaitingSql(),
          status: agentExecutionStatusSql(sql`${agents.id}`),
        })
        .from(agents)
        .where(eq(agents.taskId, taskId));
      for (const row of read)
        expect(row.projected, JSON.stringify(owners.find(({ id }) => id === row.id))).toBe(
          row.status === "slot_waiting",
        );
      const waiting = new Set(read.filter((row) => row.projected).map((row) => row.id));
      const count = (evidence: string) =>
        owners.filter((owner) => owner.evidence === evidence && waiting.has(owner.id)).length;
      // Starts: no process, on the runtime, incarnation not ended, either stop value.
      // Forks: no process, on the runtime, current incarnation, no intentional stop.
      expect({ start: count("start"), fork: count("fork") }).toEqual({ start: 8, fork: 3 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reads current marker metadata with an empty field selection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      await db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId))
          .for("no key update");
        for (const redNotifiedAt of [null, new Date("2026-10-21T07:00:00Z"), null]) {
          await tx.update(tasks).set({ redNotifiedAt }).where(eq(tasks.id, fixture.taskId));
          expect(
            await recomputeTaskEntityFields(tx, fixture.taskId, {
              entityFields: [],
              internalFields: [],
            }),
          ).toEqual({ entity: {}, internal: {}, redNotifiedAt });
        }
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("derives working, dreaming, degraded, and ambiguous independently", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "working",
        workerState: "dreaming",
      });
      expect(
        (
          await recompute(
            db,
            fixture.taskId,
            ["agentWorking", "agentDreaming", "degraded", "hasAmbiguousRuntimeInputEffect"],
            [],
          )
        ).entity,
      ).toEqual({
        agentWorking: true,
        agentDreaming: true,
        degraded: false,
        hasAmbiguousRuntimeInputEffect: false,
      });

      await db
        .update(agents)
        .set({ state: "errored", retryNotBefore: null, retryReason: null })
        .where(eq(agents.taskId, fixture.taskId));
      expect(
        (await recompute(db, fixture.taskId, ["degraded", "hasAmbiguousRuntimeInputEffect"], []))
          .entity,
      ).toEqual({ degraded: true, hasAmbiguousRuntimeInputEffect: false });

      await db.update(agents).set({ state: "unknown" }).where(eq(agents.taskId, fixture.taskId));
      await seedRuntimeInputEffect(db, fixture, { id: "ambiguous-effect", state: "ambiguous" });
      expect(
        (await recompute(db, fixture.taskId, ["degraded", "hasAmbiguousRuntimeInputEffect"], []))
          .entity,
      ).toEqual({ degraded: false, hasAmbiguousRuntimeInputEffect: true });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sorts owner ids and excludes completed questions and settled effects", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      await db.insert(todos).values([
        {
          id: "question-b",
          taskId: fixture.taskId,
          seq: 1,
          content: "B",
          kind: "question",
          targetType: "user",
          targetUser: "testuser",
        },
        {
          id: "question-a",
          taskId: fixture.taskId,
          seq: 2,
          content: "A",
          kind: "question",
          targetType: "user",
          targetUser: "testuser",
        },
        {
          id: "question-completed",
          taskId: fixture.taskId,
          seq: 3,
          content: "Done",
          completed: true,
          completedAt: new Date("2026-01-01T00:00:00Z"),
          kind: "question",
          targetType: "user",
          targetUser: "testuser",
        },
        {
          id: "agent-question",
          taskId: fixture.taskId,
          seq: 4,
          content: "Agent",
          kind: "question",
          targetType: "agent",
          targetAgentId: fixture.coordinator.id,
        },
      ]);
      await seedRuntimeInputEffect(db, fixture, { id: "effect-b", state: "pending" });
      await seedRuntimeInputEffect(db, fixture, { id: "effect-a", state: "leased" });
      await seedRuntimeInputEffect(db, fixture, { id: "effect-ambiguous", state: "ambiguous" });
      await seedRuntimeInputEffect(db, fixture, { id: "effect-succeeded", state: "succeeded" });
      await seedRuntimeInputEffect(db, fixture, { id: "effect-dead", state: "dead" });

      expect(
        await recompute(
          db,
          fixture.taskId,
          ["openUserQuestion", "hasAmbiguousRuntimeInputEffect"],
          ["pendingUserQuestionIds", "pendingRuntimeInputEffectIds"],
        ),
      ).toEqual({
        redNotifiedAt: null,
        entity: { openUserQuestion: true, hasAmbiguousRuntimeInputEffect: true },
        internal: {
          pendingUserQuestionIds: ["question-a", "question-b"],
          pendingRuntimeInputEffectIds: ["effect-a", "effect-ambiguous", "effect-b"],
        },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["a running ci_* key", { ci_build: "running" }],
    ["merge_conflict=checking", { merge_conflict: "checking" }],
  ])("derives CI from %s", async (_label, refData) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      await db.insert(artifacts).values({
        seq: 5,
        id: ulid(),
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        type: "pr",
        title: "CI",
        refData,
      });
      expect((await recompute(db, fixture.taskId, ["ciRunning"], [])).entity).toEqual({
        ciRunning: true,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("requires current-cycle Plan ownership", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      await ensureTaskPlanCycleClaimTx(db, fixture.taskId, 1);
      await db.insert(plans).values({
        id: "current-plan",
        taskId: fixture.taskId,
        content: "Current",
        approvalStatus: "approved",
        revision: 1,
        cycle: 1,
        isCurrent: true,
      });
      expect((await recompute(db, fixture.taskId, [], ["currentPlanId"])).internal).toEqual({
        currentPlanId: "current-plan",
      });

      await ensureTaskPlanCycleClaimTx(db, fixture.taskId, 2);
      await db.update(plans).set({ cycle: 2 }).where(eq(plans.id, "current-plan"));
      expect((await recompute(db, fixture.taskId, [], ["currentPlanId"])).internal).toEqual({
        currentPlanId: null,
      });

      await db
        .update(plans)
        .set({ cycle: 1, isCurrent: false })
        .where(eq(plans.id, "current-plan"));
      const unrelated = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      await ensureTaskPlanCycleClaimTx(db, unrelated.taskId, 1);
      await db.insert(plans).values({
        id: "wrong-task-plan",
        taskId: unrelated.taskId,
        content: "Other",
        approvalStatus: "approved",
        revision: 2,
        cycle: 1,
        isCurrent: true,
      });
      expect((await recompute(db, fixture.taskId, [], ["currentPlanId"])).internal).toEqual({
        currentPlanId: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fences validation activity by marker, kind, validator, task, and generation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "planning" });
      if (!fixture.worker) throw new Error("validator fixture missing");
      await db
        .update(taskStates)
        .set({ phase: "plan", planGate: "validating" })
        .where(eq(taskStates.taskId, fixture.taskId));
      await ensureTaskPlanCycleClaimTx(db, fixture.taskId, 1);
      await db.insert(plans).values({
        id: "candidate-plan",
        taskId: fixture.taskId,
        content: "Candidate",
        approvalStatus: "pending",
        revision: 1,
        cycle: 1,
        isCurrent: true,
      });
      await db.insert(validationRounds).values({
        id: "candidate-round",
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        targetKind: "plan",
        planId: "candidate-plan",
        status: "running",
      });
      await db.insert(validations).values({
        id: "candidate-validation",
        taskId: fixture.taskId,
        projectId: sql`(SELECT project_id FROM tasks WHERE id = ${fixture.taskId})`,
        number: 20001,
        kind: "plan",
        status: "running",
        planId: "candidate-plan",
        roundId: "candidate-round",
        automatic: false,
        validatorAgentId: fixture.worker.id,
        validatorExecutionGeneration: 0,
      });

      expect(
        await recompute(
          db,
          fixture.taskId,
          ["planValidationRunning"],
          ["activePlanValidationRoundId"],
        ),
      ).toEqual({
        redNotifiedAt: null,
        entity: { planValidationRunning: true },
        internal: { activePlanValidationRoundId: "candidate-round" },
      });

      await db
        .update(validations)
        .set({ validatorAgentId: null })
        .where(eq(validations.id, "candidate-validation"));
      expect(
        await recompute(
          db,
          fixture.taskId,
          ["planValidationRunning"],
          ["activePlanValidationRoundId"],
        ),
      ).toEqual({
        redNotifiedAt: null,
        entity: { planValidationRunning: false },
        internal: { activePlanValidationRoundId: "candidate-round" },
      });

      await db
        .update(validations)
        .set({
          validatorAgentId: fixture.worker.id,
          validatorExecutionGeneration: 1,
        })
        .where(eq(validations.id, "candidate-validation"));
      expect((await recompute(db, fixture.taskId, ["planValidationRunning"], [])).entity).toEqual({
        planValidationRunning: false,
      });

      await db
        .update(validations)
        .set({ validatorExecutionGeneration: 0 })
        .where(eq(validations.id, "candidate-validation"));
      expect((await recompute(db, fixture.taskId, ["planValidationRunning"], [])).entity).toEqual({
        planValidationRunning: true,
      });

      await db
        .update(validations)
        .set({ kind: "result" })
        .where(eq(validations.id, "candidate-validation"));
      expect(
        await recompute(
          db,
          fixture.taskId,
          ["planValidationRunning", "codeValidationRunning"],
          ["activePlanValidationRoundId", "activeResultValidationRoundId"],
        ),
      ).toEqual({
        redNotifiedAt: null,
        entity: { planValidationRunning: false, codeValidationRunning: false },
        internal: {
          activePlanValidationRoundId: "candidate-round",
          activeResultValidationRoundId: null,
        },
      });

      const other = await scaffoldTask(db, { taskStatus: "running" });
      if (!other.worker) throw new Error("other validator fixture missing");
      await db.insert(validations).values({
        id: "wrong-task-validation",
        taskId: other.taskId,
        projectId: sql`(SELECT project_id FROM tasks WHERE id = ${other.taskId})`,
        number: 20002,
        kind: "plan",
        status: "running",
        automatic: false,
        validatorAgentId: other.worker.id,
        validatorExecutionGeneration: 0,
      });
      expect((await recompute(db, fixture.taskId, ["planValidationRunning"], [])).entity).toEqual({
        planValidationRunning: false,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses the database clock and excludes overload retries from quota MAX", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running" });
      if (!fixture.worker) throw new Error("quota fixture worker missing");

      await db.transaction(async (tx) => {
        await tx
          .update(agents)
          .set({ retryNotBefore: dbNow(), retryReason: "quota_exceeded" })
          .where(eq(agents.id, fixture.coordinator.id));
        const exact = await recomputeTaskEntityFields(tx, fixture.taskId, {
          entityFields: ["quotaPausedUntil"],
          internalFields: [],
        });
        expect(exact?.entity).toEqual({ quotaPausedUntil: null });
      });

      await db
        .update(agents)
        .set({
          retryNotBefore: sql`${dbNow()} - interval '1 millisecond'`,
          retryReason: "quota_exceeded",
        })
        .where(eq(agents.id, fixture.coordinator.id));
      expect((await recompute(db, fixture.taskId, ["quotaPausedUntil"], [])).entity).toEqual({
        quotaPausedUntil: null,
      });

      const quotaAt = new Date("2099-01-01T00:00:00Z");
      await db
        .update(agents)
        .set({ retryNotBefore: quotaAt, retryReason: "quota_exceeded" })
        .where(eq(agents.id, fixture.coordinator.id));
      await db
        .update(agents)
        .set({ retryNotBefore: new Date("2100-01-01T00:00:00Z"), retryReason: "overloaded" })
        .where(eq(agents.id, fixture.worker.id));
      expect((await recompute(db, fixture.taskId, ["quotaPausedUntil"], [])).entity).toEqual({
        quotaPausedUntil: quotaAt,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("derives follow-up only from the exact current reopen cycle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "unknown",
        withWorker: false,
      });
      const [head] = await db
        .select({ id: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      if (!head) throw new Error("follow-up fixture lifecycle head missing");
      const reopenedAt = new Date("2026-03-01T00:00:00Z");
      const reopenedEventId = ulid();
      await db.insert(events).values({
        id: reopenedEventId,
        taskId: fixture.taskId,
        eventType: "TaskReopened",
        source: "system",
        payload: { type: "TaskReopened", cycle: 2, previousCycle: 1 },
        lifecycleSubjectKind: "task",
        lifecycleTaskId: fixture.taskId,
        previousLifecycleEventId: head.id,
        createdAt: reopenedAt,
      });
      await db.insert(taskFollowupCycleOwners).values({
        taskId: fixture.taskId,
        cycle: 2,
        agentId: fixture.coordinator.id,
        executionGeneration: 0,
        branchName: "",
        closedEventId: head.id,
        reopenedEventId,
      });
      await db
        .update(taskStates)
        .set({ cycle: 2, phaseChangedAt: reopenedAt })
        .where(eq(taskStates.taskId, fixture.taskId));

      expect((await recompute(db, fixture.taskId, ["followup"], [])).entity).toEqual({
        followup: true,
      });

      await db.update(taskStates).set({ cycle: 3 }).where(eq(taskStates.taskId, fixture.taskId));
      expect((await recompute(db, fixture.taskId, ["followup"], [])).entity).toEqual({
        followup: false,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts a queued Result pass whatever its stored generation, and fences a running one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running" });
      if (!fixture.worker) throw new Error("Result validation fixture worker missing");
      const result = await seedOpenResult(db, fixture);
      await db
        .update(taskStates)
        .set({ phase: "assess", assessMode: "deliverable" })
        .where(eq(taskStates.taskId, fixture.taskId));
      // The validator has run a pass before, so its generation has moved past
      // the 0 a deferred pass is stored with until promotion.
      await db
        .update(agents)
        .set({ executionGeneration: 1 })
        .where(eq(agents.id, fixture.worker.id));
      await db.insert(validationRounds).values({
        id: "queued-round",
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        targetKind: "result",
        resultId: result.resultId,
        attemptId: result.attemptId,
        status: "running",
      });
      await db.insert(validations).values({
        id: "queued-validation",
        taskId: fixture.taskId,
        projectId: sql`(SELECT project_id FROM tasks WHERE id = ${fixture.taskId})`,
        number: 20004,
        kind: "result",
        status: "queued",
        roundId: "queued-round",
        attemptId: result.attemptId,
        automatic: true,
        validatorAgentId: fixture.worker.id,
        validatorExecutionGeneration: 0,
      });
      expect((await recompute(db, fixture.taskId, ["codeValidationRunning"], [])).entity).toEqual({
        codeValidationRunning: true,
      });

      await db
        .update(validations)
        .set({ status: "running" })
        .where(eq(validations.id, "queued-validation"));
      expect((await recompute(db, fixture.taskId, ["codeValidationRunning"], [])).entity).toEqual({
        codeValidationRunning: false,
      });

      await db
        .update(validations)
        .set({ validatorExecutionGeneration: 1 })
        .where(eq(validations.id, "queued-validation"));
      expect((await recompute(db, fixture.taskId, ["codeValidationRunning"], [])).entity).toEqual({
        codeValidationRunning: true,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the Result attempt as review target through validation and publication", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running" });
      if (!fixture.worker) throw new Error("Result validation fixture worker missing");
      const result = await seedOpenResult(db, fixture);

      await db
        .update(taskStates)
        .set({ phase: "assess", assessMode: "deliverable" })
        .where(eq(taskStates.taskId, fixture.taskId));
      await db.insert(validationRounds).values({
        id: "result-window-round",
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        targetKind: "result",
        resultId: result.resultId,
        attemptId: result.attemptId,
        status: "running",
      });
      await db.insert(validations).values({
        id: "result-window-validation",
        taskId: fixture.taskId,
        projectId: sql`(SELECT project_id FROM tasks WHERE id = ${fixture.taskId})`,
        number: 20003,
        kind: "result",
        status: "running",
        roundId: "result-window-round",
        attemptId: result.attemptId,
        automatic: true,
        validatorAgentId: fixture.worker.id,
        validatorExecutionGeneration: 0,
      });
      expect(
        await recompute(
          db,
          fixture.taskId,
          ["reviewTargetId", "codeValidationRunning"],
          ["deliverableReviewOwner"],
        ),
      ).toEqual({
        redNotifiedAt: null,
        entity: { codeValidationRunning: true, reviewTargetId: result.attemptId },
        internal: {
          deliverableReviewOwner: { kind: "result_attempt", id: result.attemptId },
        },
      });

      const itemId = ulid();
      await db.insert(resultItems).values({
        id: itemId,
        projectId: fixture.projectId,
        attemptId: result.attemptId,
        position: 0,
        registeredType: "repository_snapshot",
        role: "primary",
        title: "Published snapshot",
        displayMetadata: {},
        snapshotSourceTaskId: fixture.taskId,
        snapshotBranch: "feature/recompute",
        snapshotHeadSha: "b".repeat(40),
        snapshotProvider: "github",
      });
      await db.insert(resultAttemptPublications).values({
        id: ulid(),
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        primaryItemId: itemId,
        provider: "github",
        providerPullRequestId: "pr-recompute",
        providerPullRequestNumber: 42,
        providerPullRequestUrl: "https://example.test/pull/42",
        baseBranch: "main",
        headBranch: "feature/recompute",
        submittedHeadSha: "b".repeat(40),
        publicationCommandId: "publish-recompute",
      });
      expect(
        await recompute(
          db,
          fixture.taskId,
          ["reviewTargetId", "codeValidationRunning"],
          ["deliverableReviewOwner"],
        ),
      ).toEqual({
        redNotifiedAt: null,
        entity: { codeValidationRunning: true, reviewTargetId: result.attemptId },
        internal: {
          deliverableReviewOwner: { kind: "result_attempt", id: result.attemptId },
        },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reads the parked review attempt once for the owner and its attempt-scoped columns", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const parked = await scaffoldTask(db, { taskStatus: "running" });
      const unsubmitted = await scaffoldTask(db, {
        taskStatus: "running",
        accountId: parked.accountId,
        userId: parked.userId,
        withWorker: false,
      });
      const running = await scaffoldTask(db, {
        taskStatus: "running",
        accountId: parked.accountId,
        userId: parked.userId,
        withWorker: false,
      });
      const result = await seedOpenResult(db, parked);
      await seedOpenResult(db, unsubmitted, { attemptState: "changes_requested" });
      const runningResult = await seedOpenResult(db, running);
      for (const fixture of [parked, unsubmitted])
        await db
          .update(taskStates)
          .set({ phase: "assess", assessMode: "deliverable" })
          .where(eq(taskStates.taskId, fixture.taskId));
      for (const [fixture, attemptId] of [
        [parked, result.attemptId],
        [running, runningResult.attemptId],
      ] as const) {
        await db.insert(resultItems).values({
          id: ulid(),
          projectId: fixture.projectId,
          attemptId,
          position: 0,
          registeredType: "repository_snapshot",
          role: "primary",
          title: "Repaired snapshot",
          displayMetadata: {},
          snapshotSourceTaskId: fixture.taskId,
          snapshotBranch: "feature/dedup",
          snapshotHeadSha: "d".repeat(40),
          snapshotProvider: "github",
          snapshotProviderReceipt: {
            source: "result_document_repair",
            repairEventId: `repair-${fixture.taskId}`,
            emptyDiff: "true",
          },
        });
        await db.insert(events).values({
          id: ulid(),
          taskId: fixture.taskId,
          eventType: "TaskReopened",
          source: "system",
          payload: { type: "TaskReopened", cycle: 1, previousCycle: 1 },
          dedupeKey: `result-document-repair:repair-${fixture.taskId}:reopen`,
        });
      }
      await db
        .update(tasks)
        .set({ parentTaskId: running.taskId })
        .where(eq(tasks.id, parked.taskId));
      await db.insert(resultAttemptMemberApprovals).values({
        id: ulid(),
        projectId: parked.projectId,
        taskId: parked.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        parentTaskId: running.taskId,
        actorUserId: parked.userId,
        commandId: "dedup-approval",
        requestHash: "a".repeat(64),
      });

      const select = db
        .select({ id: tasks.id, ...storedTaskPresentationSelect })
        .from(tasks)
        .leftJoin(taskStates, eq(taskStates.taskId, tasks.id));
      // A body fragment only `reviewTargetId` renders: once in the owner, once per attempt column.
      expect(select.toSQL().sql.split("result_attempts.cycle = task_results.cycle")).toHaveLength(
        6,
      );
      const rows = new Map((await select).map((row) => [row.id, row]));
      const columns = (taskId: string) => {
        const row = rows.get(taskId);
        if (!row) throw new Error(`presentation row missing for ${taskId}`);
        return {
          deliverableOwner: row.deliverableOwner,
          primaryResultType: row.primaryResultType,
          resultMemberApproved: row.resultMemberApproved,
          resultPostmergeRepair: row.resultPostmergeRepair,
          resultEmptyRepository: row.resultEmptyRepository,
        };
      };
      const absent = {
        deliverableOwner: null,
        primaryResultType: null,
        resultMemberApproved: false,
        resultPostmergeRepair: false,
        resultEmptyRepository: false,
      };
      expect(columns(parked.taskId)).toEqual({
        deliverableOwner: { kind: "result_attempt", id: result.attemptId },
        primaryResultType: "repository_snapshot",
        resultMemberApproved: true,
        resultPostmergeRepair: true,
        resultEmptyRepository: true,
      });
      expect(columns(unsubmitted.taskId)).toEqual(absent);
      expect(columns(running.taskId)).toEqual(absent);
      const [ownerIsNull] = (
        await db.execute<{ owner_null: boolean }>(
          sql`SELECT (${storedTaskPresentationSelect.deliverableOwner.getSQL()}) IS NULL AS owner_null
            FROM tasks LEFT JOIN task_states ON task_states.task_id = tasks.id
            WHERE tasks.id = ${unsubmitted.taskId}`,
        )
      ).rows;
      expect(ownerIsNull?.owner_null).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("derives pending agent input from deliverable rows of any task agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running", workerState: "unknown" });
      if (!fixture.worker) throw new Error("pending input fixture worker missing");
      const pending = async () =>
        (await recompute(db, fixture.taskId, ["agentInputPending"], [])).entity.agentInputPending;
      expect(await pending()).toBe(false);

      await db.insert(pendingAgentInputs).values({
        id: "worker-input",
        taskId: fixture.taskId,
        targetAgentId: fixture.worker.id,
        payload: "Assignment",
        kind: "assignment",
      });
      expect(await pending()).toBe(true);

      await db
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: new Date(),
          deliveryAttemptId: "attempt-1",
          sentSpawnIncarnationId: "incarnation-1",
        })
        .where(eq(pendingAgentInputs.id, "worker-input"));
      expect(await pending()).toBe(true);

      await db
        .update(agents)
        .set({ intentionalStopAt: new Date(), stopReason: "idle_ttl" })
        .where(eq(agents.id, fixture.worker.id));
      expect(await pending()).toBe(true);

      await db
        .update(agents)
        .set({ stopReason: "user_stop" })
        .where(eq(agents.id, fixture.worker.id));
      expect(await pending()).toBe(false);

      await db
        .update(agents)
        .set({ intentionalStopAt: null, stopReason: null, state: "errored" })
        .where(eq(agents.id, fixture.worker.id));
      expect(await pending()).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds a deferred Result round as owed validation until it is linked or unavailable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running" });
      if (!fixture.worker) throw new Error("Result validation fixture worker missing");
      const result = await seedOpenResult(db, fixture);
      await db
        .update(taskStates)
        .set({ phase: "assess", assessMode: "deliverable" })
        .where(eq(taskStates.taskId, fixture.taskId));
      const owed = async () =>
        (
          await recompute(
            db,
            fixture.taskId,
            ["resultValidationOwed", "codeValidationRunning"],
            ["activeResultValidationRoundId"],
          )
        ).entity;

      expect(await owed()).toEqual({ resultValidationOwed: false, codeValidationRunning: false });

      await db
        .update(resultAttempts)
        .set({ validationRequired: true })
        .where(eq(resultAttempts.id, result.attemptId));
      // No round exists yet, so the round-backed activity stays off.
      expect(await owed()).toEqual({ resultValidationOwed: true, codeValidationRunning: false });

      await db
        .update(resultAttempts)
        .set({ validationStanding: "unavailable" })
        .where(eq(resultAttempts.id, result.attemptId));
      expect(await owed()).toEqual({ resultValidationOwed: false, codeValidationRunning: false });

      await db
        .update(resultAttempts)
        .set({ validationStanding: null })
        .where(eq(resultAttempts.id, result.attemptId));
      await db.insert(validationRounds).values({
        id: "deferred-round",
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        targetKind: "result",
        resultId: result.resultId,
        attemptId: result.attemptId,
        status: "running",
      });
      await db.insert(validations).values({
        id: "deferred-validation",
        taskId: fixture.taskId,
        projectId: fixture.projectId,
        number: 20011,
        kind: "result",
        status: "running",
        roundId: "deferred-round",
        attemptId: result.attemptId,
        automatic: true,
        validatorAgentId: fixture.worker.id,
        validatorExecutionGeneration: 0,
      });
      await db.insert(resultValidationLinks).values({
        id: ulid(),
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        validationId: "deferred-validation",
        validationTaskId: fixture.taskId,
      });
      expect(await owed()).toEqual({ resultValidationOwed: false, codeValidationRunning: true });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("decodes the combined review checks: no reviewed Result, pending, and a real deadline", () => {
    expect(decodeReviewChecks(null)).toEqual({ reviewChecksPending: false, ciReportDueBy: null });
    expect(decodeReviewChecks([null, null])).toEqual({
      reviewChecksPending: false,
      ciReportDueBy: null,
    });
    expect(decodeReviewChecks([true, null])).toEqual({
      reviewChecksPending: true,
      ciReportDueBy: null,
    });
    expect(decodeReviewChecks([false, "2030-01-01T00:00:00.123+00:00"])).toEqual({
      reviewChecksPending: false,
      ciReportDueBy: new Date("2030-01-01T00:00:00.123Z"),
    });
  });

  it("holds review checks until the published head reaches CI", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running" });
      const result = await seedOpenResult(db, fixture);
      await db
        .update(taskStates)
        .set({
          phase: "assess",
          assessMode: "deliverable",
          phaseChangedAt: sql`date_trunc('milliseconds', now())`,
        })
        .where(eq(taskStates.taskId, fixture.taskId));
      const review = async () => {
        const { entity } = await recompute(
          db,
          fixture.taskId,
          ["reviewChecksPending", "ciReportDueBy"],
          [],
        );
        const pending = await recompute(db, fixture.taskId, ["reviewChecksPending"], []);
        const dueBy = await recompute(db, fixture.taskId, ["ciReportDueBy"], []);
        expect({ ...pending.entity, ...dueBy.entity }).toEqual(entity);
        expect(await originalReviewChecks(db, fixture.taskId)).toEqual(entity);
        const card = await resolveTaskCard(db, fixture.taskId);
        expect({
          reviewChecksPending: card?.reviewChecksPending,
          ciReportDueBy: card?.ciReportDueBy,
        }).toEqual(entity);
        const [row] = await db
          .select({ task: tasks, ...storedTaskPresentationSelect })
          .from(tasks)
          .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
          .where(eq(tasks.id, fixture.taskId));
        if (!row || !card) throw new Error("presentation fixture missing");
        expect(materializeStoredTaskPresentation(row.task, row).activity).toEqual(
          taskPresentationStateFromEntity(card).activity,
        );
        return entity;
      };

      await db.insert(taskEffects).values({
        id: "publish-effect",
        taskId: fixture.taskId,
        effectKind: "result_publish",
        target: result.attemptId,
        originCycle: 1,
        resultPublishStage: "intent",
        resultPublishCallAttempts: 0,
      });
      expect(await review()).toEqual({ reviewChecksPending: true, ciReportDueBy: null });

      await db
        .update(taskEffects)
        .set({ state: "succeeded" })
        .where(eq(taskEffects.id, "publish-effect"));
      expect(await review()).toEqual({ reviewChecksPending: false, ciReportDueBy: null });

      const submittedHead = "c".repeat(40);
      const itemId = ulid();
      await db.insert(resultItems).values({
        id: itemId,
        projectId: fixture.projectId,
        attemptId: result.attemptId,
        position: 0,
        registeredType: "repository_snapshot",
        role: "primary",
        title: "Published snapshot",
        displayMetadata: {},
        snapshotSourceTaskId: fixture.taskId,
        snapshotBranch: "feature/review",
        snapshotHeadSha: submittedHead,
        snapshotProvider: "github",
      });
      await db.insert(resultAttemptPublications).values({
        id: ulid(),
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        primaryItemId: itemId,
        provider: "github",
        providerPullRequestId: "pr-review",
        providerPullRequestNumber: 7,
        providerPullRequestUrl: "https://example.test/pull/7",
        baseBranch: "main",
        headBranch: "feature/review",
        submittedHeadSha: submittedHead,
        publicationCommandId: "publish-review",
      });
      expect(await review()).toEqual({ reviewChecksPending: true, ciReportDueBy: null });

      await db.insert(artifacts).values({
        seq: 6,
        id: "review-pr",
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        type: "pr",
        title: "Review PR",
        prNumber: 7,
        refData: { headSha: "d".repeat(40) },
      });
      expect(await review()).toEqual({ reviewChecksPending: true, ciReportDueBy: null });

      await db
        .update(artifacts)
        .set({ refData: { headSha: submittedHead.toUpperCase(), ci_build_err: "lookup failed" } })
        .where(eq(artifacts.id, "review-pr"));
      expect(await review()).toEqual({ reviewChecksPending: true, ciReportDueBy: null });
      await db
        .update(artifacts)
        .set({
          refData: await seedVerifiedCi(db, fixture.taskId, {
            headSha: submittedHead,
            ci_build_err: "lookup failed",
          }),
        })
        .where(eq(artifacts.id, "review-pr"));
      // Exact deadline oracle from the fixture rows: the later of the assess entry and the
      // publication, plus the review release grace.
      const [anchor] = await db
        .select({ phaseChangedAt: taskStates.phaseChangedAt })
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      const [publication] = await db
        .select({ createdAt: resultAttemptPublications.createdAt })
        .from(resultAttemptPublications)
        .where(eq(resultAttemptPublications.attemptId, result.attemptId));
      if (!anchor?.phaseChangedAt || !publication) throw new Error("review anchor missing");
      expect(await review()).toEqual({
        reviewChecksPending: false,
        ciReportDueBy: new Date(
          Math.max(anchor.phaseChangedAt.getTime(), publication.createdAt.getTime()) +
            REVIEW_RELEASE_GRACE_MS,
        ),
      });

      await db
        .update(artifacts)
        .set({
          refData: await seedVerifiedCi(db, fixture.taskId, {
            headSha: submittedHead,
            ci_build: "running",
          }),
        })
        .where(eq(artifacts.id, "review-pr"));
      expect(await review()).toEqual({ reviewChecksPending: true, ciReportDueBy: null });

      await db
        .update(artifacts)
        .set({
          refData: await seedVerifiedCi(db, fixture.taskId, {
            headSha: submittedHead,
            merge_conflict: "checking",
          }),
        })
        .where(eq(artifacts.id, "review-pr"));
      expect(await review()).toEqual({ reviewChecksPending: false, ciReportDueBy: null });

      await db
        .update(artifacts)
        .set({ refData: await seedVerifiedCi(db, fixture.taskId, { headSha: submittedHead }) })
        .where(eq(artifacts.id, "review-pr"));
      await db
        .update(resultAttemptPublications)
        .set({ createdAt: sql`date_trunc('milliseconds', now()) - interval '2 minutes'` })
        .where(eq(resultAttemptPublications.attemptId, result.attemptId));
      await db
        .update(taskStates)
        .set({ phaseChangedAt: sql`date_trunc('milliseconds', now()) - interval '2 minutes'` })
        .where(eq(taskStates.taskId, fixture.taskId));
      expect(await review()).toEqual({ reviewChecksPending: false, ciReportDueBy: null });

      await db
        .update(artifacts)
        .set({ refData: { headSha: "d".repeat(40) } })
        .where(eq(artifacts.id, "review-pr"));
      await db.insert(validationRounds).values({
        id: "review-live-round",
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        targetKind: "result",
        resultId: result.resultId,
        attemptId: result.attemptId,
        status: "running",
      });
      expect(await review()).toEqual({ reviewChecksPending: false, ciReportDueBy: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("carries a dormant parked Result's CI failure to the coordinator as one handoff", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running" });
      await seedOpenResult(db, fixture);
      await parkReviewDormantFixture(db, fixture.taskId);
      // The park stopped the coordinator.
      await db.update(agents).set({ state: "idle" }).where(eq(agents.taskId, fixture.taskId));
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, fixture.taskId)))[0]
          ?.assessMode,
      ).toBe("dormant");
      const read = async () => {
        const { entity } = await recompute(
          db,
          fixture.taskId,
          ["ciOutcomeHandoff", "reviewChecksPending"],
          [],
        );
        expect((await originalReviewChecks(db, fixture.taskId)).reviewChecksPending).toBe(
          entity.reviewChecksPending,
        );
        return entity;
      };
      const headSha = "e".repeat(40);
      // The dot, the snapshot state and the stored presentation read agree.
      const surfaces = async () => {
        const card = await resolveTaskCard(db, fixture.taskId);
        const [row] = await db
          .select({ task: tasks, ...storedTaskPresentationSelect })
          .from(tasks)
          .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
          .where(eq(tasks.id, fixture.taskId));
        if (!card || !row) throw new Error("presentation fixture missing");
        return {
          mark: taskStateMark(card),
          snapshot: taskPresentationStateFromEntity(card).activity,
          stored: materializeStoredTaskPresentation(row.task, row).activity,
        };
      };
      const pulsing = { mark: "green-pulse", snapshot: ["ci"], stored: ["ci"] };
      const setHead = (patch: Partial<typeof forgeCiHeadStates.$inferInsert>) =>
        db.update(forgeCiHeadStates).set(patch);
      const setRefData = async (refData: Record<string, string>) =>
        db
          .update(artifacts)
          .set({ refData: await seedVerifiedCi(db, fixture.taskId, { headSha, ...refData }) })
          .where(eq(artifacts.id, "handoff-pr"));

      await db.insert(artifacts).values({
        seq: 7,
        id: "handoff-pr",
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        type: "pr",
        title: "Handoff PR",
        prNumber: 9,
        refData: await seedVerifiedCi(db, fixture.taskId, { headSha, ci_build: "running" }),
      });
      // Running CI is pending review checks in the parked review, not a handoff.
      expect(await read()).toEqual({ ciOutcomeHandoff: null, reviewChecksPending: true });

      // The failing webhook: the red badge and terminal demand the head has not read yet.
      await setRefData({ ci_build: "failure" });
      await setHead({ demandRevision: 2, terminalDemand: true, dueAt: new Date() });
      expect(await read()).toEqual({
        ciOutcomeHandoff: { headSha, stage: "preparing" },
        reviewChecksPending: true,
      });
      expect(await surfaces()).toEqual(pulsing);
      // The read in flight keeps preparing.
      await setHead({ dueAt: null, claimToken: "read" });
      expect((await read()).ciOutcomeHandoff).toEqual({ headSha, stage: "preparing" });
      // A rerun that is running again is CI activity, not a handoff.
      await setRefData({ ci_build: "failure", ci_lint: "running" });
      expect((await read()).ciOutcomeHandoff).toBeNull();
      await setRefData({ ci_build: "failure", ci_build_err: "failure" });
      await setHead({ demandRevision: 2, terminalDemand: true });

      // Admission settles the demand and opens the delivery in one commit.
      const { deliveryId } = await seedCiOutcomeDelivery(db, {
        accountId: fixture.accountId,
        taskId: fixture.taskId,
      });
      await setHead({ coveredDemandRevision: 2, terminalDemand: false, claimToken: null });
      // A settled failure is not pending checks (option A); the handoff carries it.
      expect(await read()).toEqual({
        ciOutcomeHandoff: { headSha, stage: "sending" },
        reviewChecksPending: false,
      });
      expect(await surfaces()).toEqual(pulsing);

      // An exhausted delivery no longer sends; a settled one has handed off.
      await db
        .update(integrationInboxDeliveries)
        .set({ retryGaveUpAt: new Date() })
        .where(eq(integrationInboxDeliveries.id, deliveryId));
      expect((await read()).ciOutcomeHandoff).toBeNull();
      await db
        .update(integrationInboxDeliveries)
        .set({ retryGaveUpAt: null, status: "settled", settledAt: new Date() })
        .where(eq(integrationInboxDeliveries.id, deliveryId));
      expect(await read()).toEqual({ ciOutcomeHandoff: null, reviewChecksPending: false });
      // Nothing took the failure: the parked Result is the reviewer's again.
      expect(await surfaces()).toEqual({ mark: "amber", snapshot: [], stored: [] });

      // Outstanding demand prepares only while the head is live and red.
      await setHead({ demandRevision: 3, dueAt: new Date() });
      expect((await read()).ciOutcomeHandoff).toEqual({ headSha, stage: "preparing" });
      await setHead({ retryGaveUpAt: new Date() });
      expect((await read()).ciOutcomeHandoff).toBeNull();
      await setHead({ retryGaveUpAt: null });
      await setRefData({ ci_build: "success" });
      expect((await read()).ciOutcomeHandoff).toBeNull();
      await setRefData({ ci_build: "failure" });
      await setHead({ demandRevision: 3, dueAt: new Date() });
      expect((await read()).ciOutcomeHandoff).toEqual({ headSha, stage: "preparing" });
      // Only the PR's own head.
      await db
        .update(artifacts)
        .set({ refData: await seedVerifiedCi(db, fixture.taskId, { headSha: "f".repeat(40) }) })
        .where(eq(artifacts.id, "handoff-pr"));
      expect((await read()).ciOutcomeHandoff).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("derives finding attention from an open finding and its lineage root decision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { taskStatus: "running" });
      const validationId = ulid();
      await db.insert(validations).values({
        id: validationId,
        taskId: fixture.taskId,
        projectId: fixture.projectId,
        number: 20_004,
        kind: "result",
        status: "completed",
      });
      const rootId = ulid();
      const successorId = ulid();
      await db.insert(validationFindings).values({
        id: rootId,
        projectId: fixture.projectId,
        validationId,
        position: 0,
        severity: "MAJOR",
        title: "Owner decision root",
        status: "closed",
        closedReason: "superseded",
        decision: "fix",
        decisionStatus: "pending",
        lineageRootFindingId: rootId,
      });
      await db.insert(validationFindings).values({
        id: successorId,
        projectId: fixture.projectId,
        validationId,
        position: 1,
        severity: "MAJOR",
        title: "Open successor",
        status: "open",
        decision: "fix",
        decisionStatus: "none",
        lineageRootFindingId: rootId,
        supersedesFindingId: rootId,
      });

      expect((await recompute(db, fixture.taskId, ["findingDecisionNeeded"], [])).entity).toEqual({
        findingDecisionNeeded: true,
      });
      await db
        .update(validationFindings)
        .set({ decision: "wont_fix", decisionStatus: "resolved" })
        .where(eq(validationFindings.id, rootId));
      // A dispute waits on the re-verifying validator.
      expect((await recompute(db, fixture.taskId, ["findingDecisionNeeded"], [])).entity).toEqual({
        findingDecisionNeeded: false,
      });
      await db
        .update(validationFindings)
        .set({ decision: "fix" })
        .where(eq(validationFindings.id, rootId));
      expect((await recompute(db, fixture.taskId, ["findingDecisionNeeded"], [])).entity).toEqual({
        findingDecisionNeeded: false,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects closed, rejected, wrong-task, wrong-project, and wrong-cycle Result rows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const rejectedFixture = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      await seedOpenResult(db, rejectedFixture, { attemptState: "changes_requested" });
      expect((await recompute(db, rejectedFixture.taskId, ["reviewTargetId"], [])).entity).toEqual({
        reviewTargetId: null,
      });

      const closedFixture = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      await seedOpenResult(db, closedFixture, { resultState: "accepted" });
      expect((await recompute(db, closedFixture.taskId, ["reviewTargetId"], [])).entity).toEqual({
        reviewTargetId: null,
      });

      const wrongCycle = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      await seedOpenResult(db, wrongCycle, { cycle: 2 });
      expect((await recompute(db, wrongCycle.taskId, ["reviewTargetId"], [])).entity).toEqual({
        reviewTargetId: null,
      });

      const target = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      const foreign = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      await seedOpenResult(db, foreign);
      expect((await recompute(db, target.taskId, ["reviewTargetId"], [])).entity).toEqual({
        reviewTargetId: null,
      });
      expect(foreign.projectId).not.toBe(target.projectId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("suppresses every live and internal owner field when the reducer is closed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "working",
        workerState: "dreaming",
      });
      if (!fixture.worker) throw new Error("closed fixture worker missing");
      await ensureTaskPlanCycleClaimTx(db, fixture.taskId, 2);
      await db.insert(plans).values({
        id: "closed-plan",
        taskId: fixture.taskId,
        content: "Closed",
        approvalStatus: "approved",
        revision: 3,
        cycle: 2,
        isCurrent: true,
      });
      await db.insert(validations).values([
        {
          id: "closed-plan-validation",
          taskId: fixture.taskId,
          projectId: sql`(SELECT project_id FROM tasks WHERE id = ${fixture.taskId})`,
          number: 20004,
          kind: "plan",
          status: "running",
          automatic: false,
          validatorAgentId: fixture.worker.id,
          validatorExecutionGeneration: 0,
        },
        {
          id: "closed-code-validation",
          taskId: fixture.taskId,
          projectId: sql`(SELECT project_id FROM tasks WHERE id = ${fixture.taskId})`,
          number: 20005,
          kind: "result",
          status: "running",
          automatic: false,
          validatorAgentId: fixture.worker.id,
          validatorExecutionGeneration: 0,
        },
      ]);
      await db.insert(agents).values({
        taskId: fixture.taskId,
        roleId: fixture.workerRoleId,
        state: "errored",
        pid: 456,
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/errored",
        branchName: "errored",
        wireName: "errored-worker",
        instanceIndex: 2,
      });
      await db.insert(todos).values({
        id: "closed-question",
        taskId: fixture.taskId,
        seq: 1,
        content: "Closed?",
        kind: "question",
        targetType: "user",
        targetUser: "testuser",
      });
      await seedRuntimeInputEffect(db, fixture, { id: "closed-effect", state: "ambiguous" });
      await db.insert(pendingAgentInputs).values({
        id: "closed-input",
        taskId: fixture.taskId,
        targetAgentId: fixture.coordinator.id,
        payload: "Closed input",
        kind: "assignment",
      });
      await db.insert(artifacts).values({
        seq: 8,
        id: "closed-ci",
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        type: "pr",
        title: "Closed CI",
        refData: { ci_test: "running" },
      });
      await seedOpenResult(db, fixture, { cycle: 2 });

      const [head] = await db
        .select({ id: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      if (!head) throw new Error("closed fixture lifecycle head missing");
      const closedAt = new Date("2026-02-01T00:00:00Z");
      const reopenedId = ulid();
      await db.insert(events).values({
        id: reopenedId,
        taskId: fixture.taskId,
        eventType: "TaskReopened",
        source: "system",
        payload: { type: "TaskReopened", cycle: 2, previousCycle: 1 },
        lifecycleSubjectKind: "task",
        lifecycleTaskId: fixture.taskId,
        previousLifecycleEventId: head.id,
        createdAt: closedAt,
      });
      await db.insert(taskFollowupCycleOwners).values({
        taskId: fixture.taskId,
        cycle: 2,
        agentId: fixture.coordinator.id,
        executionGeneration: 0,
        branchName: "",
        closedEventId: head.id,
        reopenedEventId: reopenedId,
      });
      await db
        .update(agents)
        .set({ retryNotBefore: new Date("2099-01-01T00:00:00Z"), retryReason: "quota_exceeded" })
        .where(eq(agents.id, fixture.coordinator.id));
      await db
        .update(taskStates)
        .set({
          cycle: 2,
          phase: "closed",
          outcome: "success",
          closureCause: "user",
          assessMode: "deliverable",
          phaseChangedAt: closedAt,
          finishedAt: closedAt,
        })
        .where(eq(taskStates.taskId, fixture.taskId));

      const fresh = await recompute(db, fixture.taskId);
      expect(fresh.entity).toEqual({
        agentWorking: false,
        agentDreaming: false,
        agentSlotWaiting: false,
        degraded: false,
        codeTargetPushRefused: false,
        openUserQuestion: false,
        findingDecisionNeeded: false,
        ciRunning: false,
        hasAmbiguousRuntimeInputEffect: false,
        planValidationRunning: false,
        codeValidationRunning: false,
        quotaPausedUntil: null,
        followup: false,
        reviewTargetId: null,
        agentInputPending: false,
        resultValidationOwed: false,
        reviewChecksPending: false,
        ciReportDueBy: null,
        ciOutcomeHandoff: null,
      });
      expect(fresh.internal).toEqual({
        currentPlanId: null,
        activePlanValidationRoundId: null,
        activeResultValidationRoundId: null,
        pendingUserQuestionIds: [],
        pendingRuntimeInputEffectIds: [],
        deliverableReviewOwner: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps agents.live narrow while agents invalidates durable slices", () => {
    const live = taskEntityImpactForSources(["agents.live"]);
    expect(live.entityFields).toEqual([
      "agentWorking",
      "agentDreaming",
      "agentSlotWaiting",
      "degraded",
      "planValidationRunning",
      "codeValidationRunning",
      "quotaPausedUntil",
      "agentInputPending",
    ]);
    expect(live.lazySlices).toEqual([]);
    expect(live.actionsChanged).toBe(false);

    const coarse = taskEntityImpactForSources(["agents"]);
    expect(coarse.lazySlices).toEqual(["agents", "usage", "validation", "joinableRoles"]);
  });

  it("keeps the live-field registry exhaustive", () => {
    expect(TASK_ENTITY_LIVE_FIELDS).toEqual(PRESENTATION_ENTITY_FIELDS);
  });
});
