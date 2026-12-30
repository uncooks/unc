import { gitlabReaderSql } from "@/server/git/remote-automation-winner";
import { currentRequests } from "@/server/integrations/forge/current-requests";
import {
  adoptedGitlabMrHostSql,
  adoptedProgressSql,
  adoptedReaderSql,
  artifactCiHostSql,
  retainedGitlabMrSql,
} from "@/server/engine/results/pinned-pr-key";
import { runningCiPredicate } from "./owners";
import { agentExecutionStatusSql } from "./agent-execution-status";
import { agentSlotWaitingSql } from "./agent-slot-wait";
import { taskHasSucceededWakeCandidateSql } from "@/server/engine/spawn-owner-query";
import {
  latestTaskCardCursor,
  taskCardTouchesUpdatedAt,
  type CursorRef,
} from "./card-cursor-intents";
import {
  isErroredWithoutEnabledRetrySql,
  quotaAutoResumeForProjectSql,
} from "@/server/db/agent-retry";
import { eq, inArray, sql, type SQL } from "drizzle-orm";
import type { TaskClosure } from "@/lib/task-state/axes";
import type { TaskStateDeliverableReviewOwner } from "@/lib/task-state/state";
import type { CiOutcomeHandoff } from "@/lib/task-state/entity";
import { agents, taskStates, tasks } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type {
  TaskEntityField,
  TaskEntityInternalField,
  TaskEntityInternalRecomputeFields,
  TaskEntityRecomputeFields,
} from "@/server/task-state/entity-dependencies";
import {
  TASK_ENTITY_FIELDS,
  TASK_ENTITY_INTERNAL_FIELDS,
} from "@/server/task-state/entity-dependencies";
import { REVIEW_RELEASE_GRACE_MS } from "@/server/task-state/review-release-grace";
import type { Tx } from "@/server/task-state/tx";
import {
  taskEntityAgentReadRowsSql,
  decodeTaskEntityAgentReadRows,
  type TaskEntityAgentReadRows,
} from "./entity-agent-read";

export const TASK_BRIEF_EXCERPT_MAX_LENGTH = 200;

export const taskParticipantUserIdsSql = sql<string[]>`coalesce((
  SELECT array_agg(participation.user_id ORDER BY participation.user_id)
  FROM task_participants participation WHERE participation.task_id = tasks.id
), ARRAY[]::text[])`;

const currentPlanId = sql<string | null>`CASE WHEN task_states.phase <> 'closed' THEN (
  SELECT plans.id
  FROM plans
  WHERE plans.task_id = tasks.id
    AND plans.is_current = true
    AND plans.cycle = task_states.cycle
  LIMIT 1
) ELSE NULL END`;

function activeValidationRoundId(kind: "plan" | "result") {
  return sql<string | null>`CASE WHEN task_states.phase <> 'closed' THEN (
    SELECT validation_rounds.id
    FROM validation_rounds
    WHERE validation_rounds.task_id = tasks.id
      AND validation_rounds.target_kind = ${kind}
      AND validation_rounds.status = 'running'
  ) ELSE NULL END`;
}

const activePlanValidationRoundId = activeValidationRoundId("plan");
const activeResultValidationRoundId = activeValidationRoundId("result");

function validationRunning(kind: "plan" | "result") {
  const planGate =
    kind === "plan"
      ? sql`AND task_states.phase = 'plan' AND task_states.plan_gate = 'validating'`
      : sql`AND task_states.phase <> 'closed'`;
  return sql<boolean>`EXISTS (
    SELECT 1
    FROM validation_rounds
    JOIN validations ON validations.round_id = validation_rounds.id
    JOIN agents validator_agent
      ON validator_agent.id = validations.validator_agent_id
      -- A deferred pass is stored at generation 0 and takes the validator's
      -- generation on promotion, so only a running pass is fenced by it.
      AND (
        validations.status = 'queued'
        OR validator_agent.execution_generation = validations.validator_execution_generation
      )
    WHERE validation_rounds.task_id = tasks.id
      AND validation_rounds.target_kind = ${kind}
      AND validation_rounds.status = 'running'
      AND validations.kind = ${kind}
      AND validations.status IN ('queued', 'running')
      ${planGate}
  )`;
}

/**
 * The SQL twin of `deferredResultRoundOwed` (`engine/results/deferred-round-state.ts`):
 * the open Result's current attempt requires validation, no round of this task
 * was ever linked to it, and no `ValidationUnavailable` fact settled it (that
 * fact sets `validation_standing` in its transaction). A solo Result waits here
 * for the coordinator review dream before its round opens; the dot reads it as
 * validation, not as the user's turn. No round exists yet, so it stays off
 * `codeValidationRunning`, whose activity requires an active round ref.
 */
const resultValidationOwed = sql<boolean>`task_states.phase <> 'closed' AND EXISTS (
  SELECT 1
  FROM task_results owed_result
  JOIN result_attempts owed_attempt
    ON owed_attempt.id = owed_result.current_attempt_id
    AND owed_attempt.result_id = owed_result.id
    AND owed_attempt.task_id = owed_result.task_id
  WHERE owed_result.task_id = tasks.id
    AND owed_result.state = 'open'
    AND owed_attempt.state = 'submitted'
    AND owed_attempt.validation_required
    AND owed_attempt.validation_standing IS DISTINCT FROM 'unavailable'
    AND NOT EXISTS (
      SELECT 1 FROM result_validation_links owed_link
      WHERE owed_link.attempt_id = owed_attempt.id
        AND owed_link.validation_task_id = tasks.id
    )
)`;

/**
 * An agent of the task has input it has not started on yet: claimed rows count
 * until runtime consumption deletes them in the transaction that projects
 * `working`. Errored targets and stops only a person reverses (user stop,
 * retirement, archive failure) leave the row waiting on a human, so only the
 * reversible automatic stops (idle rest, dormancy park) count.
 */
const agentInputPending = sql<boolean>`task_states.phase <> 'closed' AND EXISTS (
  SELECT 1
  FROM agents input_target
  JOIN pending_agent_inputs ON pending_agent_inputs.target_agent_id = input_target.id
  WHERE input_target.task_id = tasks.id
    AND input_target.state <> 'errored'
    AND NOT ${agentSlotWaitingSql("input_target")}
    AND (
      input_target.intentional_stop_at IS NULL
      OR input_target.stop_reason IN ('idle_ttl', 'dormancy_park')
    )
)`;

/**
 * The task waits in a Result review: deliverable assessment, or dormancy parked
 * from it (an exact episode returning to assess).
 */
const reviewParkedAssessSql = sql<boolean>`(task_states.phase = 'assess' AND (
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

/**
 * The reviewed Result's publication and PR facts, the SQL twin of
 * `readReviewReadiness` (`engine/review-readiness.ts`). Only a parked deliverable
 * with no live Result round has one; the select reads from the lateral row set
 * `open_result` (current attempt), `designation` (its newest publication),
 * `publish` (its newest `result_publish` effect) and `pr` (the designated PR, or
 * the newest PR without a designation).
 */
function reviewedResultSql<T>(select: SQL<T>, withReader: boolean): SQL<T | null> {
  return sql<T | null>`CASE WHEN ${reviewParkedAssessSql}
    AND NOT EXISTS (
      SELECT 1 FROM validation_rounds live_round
      WHERE live_round.task_id = tasks.id
        AND live_round.target_kind = 'result'
        AND live_round.status NOT IN ('settled', 'cancelled')
    ) THEN (
      SELECT ${select}
      FROM (SELECT 1) review_anchor
      LEFT JOIN LATERAL (
        SELECT current_attempt_id AS attempt_id FROM ci_open
      ) open_result ON true
      LEFT JOIN LATERAL (
        SELECT
          result_attempt_publications.id AS designation_id,
          result_attempt_publications.provider_pull_request_id AS request_id,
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
        SELECT (${retainedGitlabMrSql(sql`artifacts`, sql`tasks`)} AND tasks.remote_id IS NOT NULL) AS retained, artifacts.id, artifacts.pr_url, artifacts.ref_data, artifacts.pr_number, ${artifactCiHostSql(sql`artifacts`, withReader ? "live" : "ordinary", sql`tasks`, ciReader)} AS ci_host
        FROM artifacts
        WHERE artifacts.task_id = tasks.id
          AND artifacts.type = 'pr'
          AND (designation.pr_number IS NULL OR artifacts.pr_number = designation.pr_number)
        ORDER BY artifacts.created_at DESC, artifacts.id DESC
        LIMIT 1
      ) pr ON true
      LEFT JOIN LATERAL (
        SELECT i.access_target#>>'{frozen,status}' AS status,i.access_target#>'{frozen,gitlabCiProof}' AS proof,i.payload->>'artifactId' artifact_id,i.forge_repo_id,i.git_provider,i.origin
        FROM ${currentRequests({ projection: "review" })} i
        WHERE (designation.designation_id IS NULL AND pr.retained AND i.payload->>'artifactId'=pr.id AND i.payload->>'designationId' IS NULL)
            OR (i.payload->>'designationId'=designation.designation_id
          AND i.payload->>'requestId'=designation.request_id AND i.payload->>'sha'=designation.head_sha)
        LIMIT 1
      ) machine ON true
      LEFT JOIN LATERAL (
        SELECT CASE WHEN h.provider='gitlab' AND tasks.remote_id IS NOT NULL
            THEN mr.w->>'status' ELSE h.inventory_status END AS inventory_status,
          CASE WHEN h.provider='gitlab' AND tasks.remote_id IS NOT NULL THEN
            CASE WHEN mr.w->>'revision'=h.demand_revision::text THEN h.demand_revision END
            ELSE h.covered_demand_revision END AS covered_demand_revision,h.demand_revision
        FROM forge_ci_head_states h
        INNER JOIN projects p ON p.id = tasks.project_id AND p.account_id = h.account_id
        LEFT JOIN LATERAL (
          SELECT w FROM (SELECT CASE WHEN machine.status IS NOT NULL AND machine.artifact_id IS NULL
            THEN machine.proof ELSE pr.ref_data->'gitlabCiProof' END w) binding
          WHERE h.provider='gitlab' AND tasks.remote_id IS NOT NULL
            AND w->>'head'=h.id::text
            AND w->>'mr'=coalesce(designation.pr_number,pr.pr_number)::text
            AND w->>'requestId'=coalesce(designation.request_id,pr.ref_data->>'providerId')
            AND ((machine.status IS NOT NULL AND machine.artifact_id IS NULL)
                 OR w->>'requestId'=pr.ref_data->>'providerId')
        ) mr ON true
        WHERE h.provider = coalesce(machine.git_provider::text,pr.ref_data->'repository'->>'provider')
          AND h.host = CASE WHEN machine.status IS NOT NULL AND machine.artifact_id IS NULL THEN split_part(machine.origin,'://',2) ELSE pr.ci_host END
          AND (machine.artifact_id IS NULL OR machine.artifact_id=pr.id)
          AND h.forge_repo_id = coalesce(machine.forge_repo_id,pr.ref_data->'repository'->>'forgeRepoId')
          AND h.head_sha = lower(CASE WHEN machine.status IS NOT NULL AND designation.head_sha IS NOT NULL THEN designation.head_sha ELSE pr.ref_data->>'headSha' END)
        LIMIT 1
      ) ci_head ON true
    ) ELSE NULL END`;
}

/** The designated PR records the submitted head, the way `readReviewReadiness` compares it. */
const designatedHeadReported = sql`(
  jsonb_typeof(pr.ref_data->'headSha') = 'string'
  AND lower(pr.ref_data->>'headSha') = lower(designation.head_sha)
)`;

/**
 * The Result is not yet in front of CI: its publication is still running, the
 * designated PR does not record the submitted head yet, or the head's CI has not
 * settled. A settled failure is not pending: `ciOutcomeHandoff` covers its way
 * to the coordinator, and after that it is the reviewer's call.
 */
const reviewChecksPendingCase = sql<boolean>`CASE
  WHEN designation.designation_id IS NULL AND publish.state IN ('pending', 'leased') THEN true
  WHEN pr.retained AND machine.status IS NULL THEN true
  WHEN machine.status IS NOT NULL THEN machine.status<>'mergeable' OR NOT COALESCE(
   ci_head.covered_demand_revision=ci_head.demand_revision
   AND ci_head.inventory_status IN ('passed','empty','failed','cancelled'),false)
  WHEN pr.ref_data IS NOT NULL AND tasks.remote_id IS NOT NULL
    AND NOT COALESCE(ci_head.covered_demand_revision = ci_head.demand_revision
      AND ci_head.inventory_status IN ('passed', 'empty', 'failed', 'cancelled'), false) THEN true
  WHEN open_result.attempt_id IS NULL THEN false
  WHEN designation.pr_number IS NOT NULL THEN NOT COALESCE(${designatedHeadReported}, false)
  ELSE false
END`;

const reviewGrace = sql`make_interval(secs => ${REVIEW_RELEASE_GRACE_MS / 1000})`;
const reviewAnchor = sql`greatest(task_states.phase_changed_at, designation.created_at)`;

/**
 * Until when the reviewed PR may still receive its first CI report: the
 * `isCiSettled` no-CI-data dwell. Null without a reviewed PR at the submitted
 * head, once any CI gate or merge-conflict state is recorded, and once the
 * deadline passed.
 */
const ciReportDueByCase = sql<Date | null>`CASE
  WHEN machine.status IS NOT NULL THEN CASE WHEN machine.status='mergeable' AND ci_head.inventory_status='empty'
   AND ci_head.covered_demand_revision=ci_head.demand_revision AND ${reviewAnchor}+${reviewGrace}>${dbNow()} THEN ${reviewAnchor}+${reviewGrace} END
  WHEN pr.ref_data IS NULL THEN NULL
  WHEN open_result.attempt_id IS NOT NULL
    AND designation.pr_number IS NULL
    AND publish.state IN ('pending', 'leased') THEN NULL
  WHEN designation.pr_number IS NOT NULL AND NOT COALESCE(${designatedHeadReported}, false) THEN NULL
  WHEN ci_head.inventory_status IS DISTINCT FROM 'empty'
    OR ci_head.covered_demand_revision IS DISTINCT FROM ci_head.demand_revision THEN NULL
  WHEN pr.ref_data->>'merge_conflict' IN ('true', 'checking') THEN NULL
  WHEN ${reviewAnchor} + ${reviewGrace} <= ${dbNow()} THEN NULL
  ELSE ${reviewAnchor} + ${reviewGrace}
END`;

/** `[reviewChecksPending, ciReportDueBy]` from one reviewed-Result evaluation; NULL when the gate does not apply. */
type EntityReviewChecks = [boolean | null, string | null] | null;

const reviewChecksSql = (withReader: boolean) =>
  reviewedResultSql<EntityReviewChecks>(
    sql`json_build_array(${reviewChecksPendingCase}, ${ciReportDueByCase})`,
    withReader,
  );

/** Decode `entityReviewChecks`: no reviewed Result is `false`/`null`. */
export function decodeReviewChecks(raw: EntityReviewChecks): {
  reviewChecksPending: boolean;
  ciReportDueBy: Date | null;
} {
  const dueBy = raw?.[1] ?? null;
  return {
    reviewChecksPending: raw?.[0] === true,
    ciReportDueBy: dueBy === null ? null : new Date(dueBy),
  };
}

const ciKeyHasValue = (value: "failure" | "running") =>
  sql.raw(
    `'$.keyvalue() ? (@.key like_regex "^ci_" && !(@.key like_regex "_err$") && @.value == "${value}")'`,
  );

// An invalidated episode can finish already admitted inputs, never unsent recipients.
const sendingGitlabFailure = (mr: SQL, requestId: SQL) => sql`EXISTS (
        SELECT 1 FROM integration_inbox i JOIN integration_inbox_deliveries d ON d.inbox_id=i.id
        WHERE i.account_id=h.account_id AND i.connection_key='forge_machine:ci:v1'
          AND i.access_target#>>'{frozen,head}'=h.id::text
          AND i.access_target#>>'{frozen,mr}'=${mr}
          AND i.access_target#>>'{frozen,requestId}'=${requestId}
          AND i.payload->>'outcome'='failed' AND d.status<>'settled' AND d.retry_gave_up_at IS NULL

          AND (i.access_target#>>'{frozen,fingerprint}' IS NOT NULL OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(i.access_target#>'{frozen,recipients}') recipient
            WHERE recipient->>'disposition'='pending' AND recipient ? 'inputId'
          ))
      )`;

const runningSql = (withReader: boolean) => sql<boolean>`task_states.phase <> 'closed' AND EXISTS (
  SELECT 1 FROM artifacts
  WHERE artifacts.task_id = tasks.id
    AND artifacts.type = 'pr'
    AND ${runningCiPredicate}
    AND CASE WHEN ${retainedGitlabMrSql(sql`artifacts`, sql`tasks`)}
      THEN ${withReader ? sql`${adoptedGitlabMrHostSql(sql`artifacts`, sql`tasks`)} IS NOT NULL AND ${adoptedProgressSql(sql`artifacts`, sql`tasks`, ciReader)}` : sql`false`}
      ELSE true END
)`;

/**
 * A failed CI outcome for one of the task's PR heads on its way to the
 * coordinator, in every assess mode. `sending` while the delivery admitted for
 * the head's failed generation is open; `preparing` while a live head has not
 * settled the demand that the failing webhook merged (terminal debounce,
 * inventory read, log and artifact upload). The webhook writes the red badge and
 * that demand in one transaction, and admission clears the demand in the
 * transaction that opens the delivery, whose settlement commits the
 * coordinator's pending input.
 */
const handoffSql = (
  withReader: boolean,
) => sql<CiOutcomeHandoff | null>`CASE WHEN task_states.phase <> 'closed' THEN COALESCE((
  -- Enqueue can request changes and end the submitted designation. The
  -- exact queued input owns its handoff until transport consumes or drops it.
  SELECT jsonb_build_object('headSha', i.payload->>'headSha', 'stage', 'sending')
  FROM pending_agent_inputs queued
  JOIN integration_inbox_deliveries d ON d.id=queued.integration_delivery_id
  JOIN integration_inbox i ON i.id=d.inbox_id
  WHERE tasks.code_target IS NOT NULL AND queued.task_id=tasks.id
    AND d.status='pending' AND i.provider='gitlab' AND i.connection_key='forge_machine:ci:v1'
    AND i.payload->>'outcome'='failed' AND i.access_target#>>'{frozen,requestId}' IS NOT NULL
    AND i.access_target#>'{frozen,recipients}' @> jsonb_build_array(jsonb_build_object(
      'taskId',tasks.id,'inputId',queued.id::text,'disposition','pending','remoteId',tasks.remote_id))
  ORDER BY i.created_at DESC, i.id DESC LIMIT 1
), (
  SELECT jsonb_build_object('headSha', h.head_sha, 'stage', 'sending')
  FROM ${currentRequests({ projection: "linked" })} req
  JOIN forge_ci_head_states h ON h.account_id=req.account_id AND h.provider='gitlab'
    AND h.host=split_part(req.origin,'://',2) AND h.forge_repo_id=req.forge_repo_id
    AND h.head_sha=req.payload->>'sha'
  WHERE req.task_id=tasks.id AND req.connection_key='forge_machine:request:v1'
    AND req.provider='gitlab' AND req.payload->>'artifactId' IS NULL
    AND req.payload->>'designationId' IS NOT NULL
    AND req.access_target#>>'{frozen,gitlabCiProof,status}' IS DISTINCT FROM 'displaced'
    AND ${sendingGitlabFailure(sql`req.payload->>'number'`, sql`req.payload->>'requestId'`)}
  LIMIT 1
), (
  SELECT jsonb_build_object('headSha', handoff_head.head_sha, 'stage', handoff_head.stage)
  FROM artifacts handoff_pr
  INNER JOIN projects handoff_project ON handoff_project.id = tasks.project_id
  CROSS JOIN LATERAL (
    SELECT h.head_sha, CASE
      WHEN h.provider='gitlab' AND ${sendingGitlabFailure(sql`handoff_pr.pr_number::text`, sql`handoff_pr.ref_data->>'providerId'`)} THEN 'sending'
      WHEN h.provider='gitlab' AND (
        handoff_pr.ref_data#>>'{gitlabCiScope,status}' IN ('success','running')
        OR exact_scope.state IN ('passed','empty','failed','cancelled','displaced')
      ) THEN NULL
      WHEN h.last_outcome = 'failed' AND h.outcome_delivery_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM integration_inbox_deliveries handoff_delivery
        JOIN integration_inbox receipt ON receipt.id=handoff_delivery.inbox_id
        WHERE handoff_delivery.id = h.outcome_delivery_id
          AND (h.provider <> 'gitlab' OR receipt.connection_key <> 'forge_machine:ci:v1'
            OR receipt.access_target#>>'{frozen,mr}' IS NULL)
          AND handoff_delivery.status <> 'settled'
          AND handoff_delivery.retry_gave_up_at IS NULL
      ) THEN 'sending'
      WHEN h.retry_gave_up_at IS NULL
        AND (h.host=handoff_pr.ref_data#>>'{repository,host}' OR ${withReader ? adoptedReaderSql(sql`handoff_pr`, sql`tasks`, ciReader) : sql`false`})
        AND ((h.due_at IS NOT NULL AND (tasks.remote_id IS NULL OR h.runtime_unplaceable_since IS NULL)) OR h.claim_token IS NOT NULL)
        AND (
          (h.provider='gitlab' AND tasks.remote_id IS NOT NULL AND exact_scope.state IS NULL) OR h.terminal_demand
          OR h.covered_demand_revision IS DISTINCT FROM h.demand_revision
          OR h.inventory_status IS NULL
          OR h.inventory_status IN ('pending', 'unknown')
        )
        AND CASE WHEN h.provider='gitlab' AND handoff_pr.ref_data#>>'{gitlabCiScope,status}' IN ('success','running','failure')
          THEN handoff_pr.ref_data#>>'{gitlabCiScope,status}'='failure'
          ELSE jsonb_path_exists(handoff_pr.ref_data, ${ciKeyHasValue("failure")})
            AND NOT jsonb_path_exists(handoff_pr.ref_data, ${ciKeyHasValue("running")})
        END
        THEN 'preparing'
    END AS stage
    FROM forge_ci_head_states h
    LEFT JOIN LATERAL (
      SELECT w->>'status' state FROM (select handoff_pr.ref_data->'gitlabCiProof' w) proof
      WHERE h.provider='gitlab' AND w->>'mr'=handoff_pr.pr_number::text
        AND w->>'head'=h.id::text AND w->>'requestId'=handoff_pr.ref_data->>'providerId'
        AND w->>'revision'=h.demand_revision::text
    ) exact_scope ON true
    WHERE h.account_id = handoff_project.account_id
      AND h.provider = handoff_pr.ref_data->'repository'->>'provider'
      AND h.host = ${artifactCiHostSql(sql`handoff_pr`, "structural", sql`tasks`)}
      AND h.forge_repo_id = handoff_pr.ref_data->'repository'->>'forgeRepoId'
      AND h.head_sha = lower(handoff_pr.ref_data->>'headSha')
    LIMIT 1
  ) handoff_head
  WHERE handoff_pr.task_id = tasks.id
    AND handoff_pr.type = 'pr'
    AND handoff_head.stage IS NOT NULL
  ORDER BY handoff_pr.created_at DESC, handoff_pr.id DESC
  LIMIT 1
)) ELSE NULL END`;

// These CTEs belong to one task in this statement. The reader is demanded
// only by adopted artifacts. A task has at most one open Result; keep it
// visible for publication lookup even when its attempt is not submitted.
const ciReader = sql`(SELECT allowed FROM ci_reader)`;
const ciOpen = sql`ci_open AS MATERIALIZED (
  SELECT cr.task_id, cr.state, cr.current_attempt_id, EXISTS (
    SELECT 1 FROM result_attempts ca
    WHERE ca.id=cr.current_attempt_id AND ca.task_id=cr.task_id
      AND ca.result_id=cr.id AND ca.state='submitted'
  ) submitted
  FROM task_results cr WHERE cr.task_id=tasks.id AND cr.state='open'
)`;

export type EntityCi = [boolean, EntityReviewChecks, CiOutcomeHandoff | null];

export function decodeEntityCi([ciRunning, review, ciOutcomeHandoff]: EntityCi) {
  return { ciRunning, ...decodeReviewChecks(review), ciOutcomeHandoff };
}

function ciProjection(fields: ReadonlySet<TaskEntityField>, withReader: boolean) {
  const running = fields.has("ciRunning");
  const review = fields.has("reviewChecksPending") || fields.has("ciReportDueBy");
  const handoff = fields.has("ciOutcomeHandoff");
  if (!running && !review && !handoff) return undefined;
  const sources: SQL[] = [];
  if (review || handoff) sources.push(ciOpen);
  if (withReader)
    sources.push(
      sql`ci_reader AS MATERIALIZED (SELECT ${gitlabReaderSql(sql`tasks.remote_id`)} allowed)`,
    );
  return sql<EntityCi>`(
    ${sources.length ? sql`WITH ${sql.join(sources, sql`, `)}` : sql.empty()}
    SELECT json_build_array(
      ${running ? runningSql(withReader) : sql`false`},
      ${review ? reviewChecksSql(withReader) : sql`null`},
      ${handoff ? handoffSql(withReader) : sql`null`}
    )
  )`;
}

const pendingUserQuestionIds = sql<readonly string[]>`CASE
  WHEN task_states.phase = 'closed' THEN '[]'::jsonb
  ELSE COALESCE((
    SELECT jsonb_agg(todos.id ORDER BY todos.id)
    FROM todos
    WHERE todos.task_id = tasks.id
      AND todos.kind = 'question'
      AND todos.target_type = 'user'
      AND todos.completed = false
  ), '[]'::jsonb)
END`;

const pendingRuntimeInputEffectIds = sql<readonly string[]>`CASE
  WHEN task_states.phase = 'closed' THEN '[]'::jsonb
  ELSE COALESCE((
    SELECT jsonb_agg(task_effects.id ORDER BY task_effects.id)
    FROM task_effects
    WHERE task_effects.task_id = tasks.id
      AND task_effects.effect_kind = 'runtime_input'
      AND task_effects.state IN ('pending', 'leased', 'ambiguous')
  ), '[]'::jsonb)
END`;

// Only a pending root waits on a person. A coordinator `wont_fix` is the case
// it puts to the validator that re-verifies the finding, so it asks nothing of
// the owner and raises no owner notification.
const findingDecisionNeeded = sql<boolean>`task_states.phase <> 'closed' AND EXISTS (
  SELECT 1
  FROM validation_findings decision_finding
  JOIN validations decision_pass ON decision_pass.id = decision_finding.validation_id
  JOIN validation_findings decision_root
    ON decision_root.id = decision_finding.lineage_root_finding_id
  WHERE decision_pass.task_id = tasks.id
    AND decision_finding.status = 'open'
    AND decision_root.decision_status = 'pending'
)`;

function reviewTargetSql<T>(select: SQL<T>): SQL<T | null> {
  return sql`(
  SELECT ${select}
  FROM task_results
  JOIN result_attempts
    ON result_attempts.id = task_results.current_attempt_id
    AND result_attempts.result_id = task_results.id
    AND result_attempts.task_id = task_results.task_id
    AND result_attempts.project_id = task_results.project_id
    AND result_attempts.cycle = task_results.cycle
  WHERE task_results.task_id = tasks.id
    AND task_results.project_id = tasks.project_id
    AND task_results.cycle = task_states.cycle
    AND task_results.state = 'open'
    AND result_attempts.state = 'submitted'
  LIMIT 1
)`;
}

const currentReviewAttemptId = reviewTargetSql(sql<string>`result_attempts.id`);
const reviewTargetId = sql<string | null>`CASE WHEN task_states.phase <> 'closed'
  THEN ${currentReviewAttemptId}
END`;

/**
 * A parked deliverable review keeps its owner: the member decides on the
 * submitted attempt without waking the coordinator first, so the owner also
 * derives while the task is dormant with an exact episode returning to assess.
 */
const deliverableReviewOwner = sql<TaskStateDeliverableReviewOwner | null>`CASE
  WHEN ${reviewParkedAssessSql}
    THEN ${reviewTargetSql(sql<TaskStateDeliverableReviewOwner>`jsonb_build_object('kind', 'result_attempt', 'id', result_attempts.id)`)}
END`;

/** The parked deliverable review's attempt id: the owner's `id`, NULL included. */
export const deliverableReviewAttemptIdSql = sql<string | null>`CASE
  WHEN ${reviewParkedAssessSql} THEN ${currentReviewAttemptId}
END`;

export interface TaskEntityRecomputeSelection {
  entityFields: Iterable<TaskEntityField>;
  internalFields: Iterable<TaskEntityInternalField>;
  includeAgentParts?: boolean;
  agentPartsForWakeInputOnly?: boolean;
}

export interface TaskEntityRecomputeResult {
  /** Pending in-root fence; SQL version remains the committed pre-image until finalization. */
  cursorRef?: CursorRef;
  /** Current notification marker for locked reconciliation; excluded from entity snapshots. */
  redNotifiedAt: Date | null;
  entity: Partial<TaskEntityRecomputeFields>;
  internal: Partial<TaskEntityInternalRecomputeFields>;
  agentParts?: TaskEntityAgentReadRows | null;
}

/**
 * Build the correlated Drizzle selection shared by task-scoped recompute and
 * bulk entity readers. Callers supply their own FROM, joins and WHERE clause.
 */
export function taskEntityRecomputeSelect(
  selection: TaskEntityRecomputeSelection,
  withReader = true,
) {
  const entityFields = new Set(selection.entityFields);
  const internalFields = new Set(selection.internalFields);
  const entityCi = ciProjection(entityFields, withReader);

  return {
    ...(entityFields.has("id") ? { entityId: tasks.id } : {}),
    ...(entityFields.has("projectId") ? { entityProjectId: tasks.projectId } : {}),
    ...(entityFields.has("number") ? { entityNumber: tasks.number } : {}),
    ...(entityFields.has("slug") ? { entitySlug: tasks.slug } : {}),
    ...(entityFields.has("kind") ? { entityKind: tasks.kind } : {}),
    ...(entityFields.has("source") ? { entitySource: tasks.source } : {}),
    ...(entityFields.has("loopId")
      ? {
          entityLoopId: sql<string | null>`(
          SELECT loop_id FROM project_loop_revisions
          WHERE id = ${tasks.loopRevisionId}
        )`,
        }
      : {}),
    ...(entityFields.has("title") ? { entityTitle: tasks.title } : {}),
    ...(entityFields.has("briefExcerpt")
      ? {
          entityBriefExcerpt: sql<
            string | null
          >`NULLIF(left(btrim(${tasks.brief}), ${TASK_BRIEF_EXCERPT_MAX_LENGTH}), '')`,
        }
      : {}),
    ...(entityFields.has("deliveryCode") ? { entityDeliveryCode: tasks.deliveryCode } : {}),
    ...(entityFields.has("createdBy") ? { entityCreatedBy: tasks.createdBy } : {}),
    ...(entityFields.has("participantUserIds")
      ? { entityParticipantUserIds: taskParticipantUserIdsSql }
      : {}),
    ...(entityFields.has("relatedTaskId") ? { entityRelatedTaskId: tasks.relatedTaskId } : {}),
    ...(entityFields.has("labelId") ? { entityLabelId: tasks.labelId } : {}),
    ...(entityFields.has("textSeq") ? { entityTextSeq: tasks.textSeq } : {}),
    ...(entityFields.has("goalTaskId") ? { entityGoalTaskId: tasks.goalTaskId } : {}),
    ...(entityFields.has("parentTaskId") ? { entityParentTaskId: tasks.parentTaskId } : {}),
    ...(entityFields.has("userManaged") ? { entityUserManaged: tasks.userManaged } : {}),
    ...(entityFields.has("errorArchived")
      ? { entityErrorArchived: sql<boolean>`${tasks.errorArchivedAt} IS NOT NULL` }
      : {}),
    ...(entityFields.has("promotedToBacklogAt")
      ? { entityPromotedToBacklogAt: tasks.promotedToBacklogAt }
      : {}),
    ...(entityFields.has("progressPct") ? { entityProgressPct: tasks.progressPct } : {}),
    ...(entityFields.has("progressNote") ? { entityProgressNote: tasks.progressNote } : {}),
    ...(entityFields.has("cycle") ? { entityCycle: taskStates.cycle } : {}),
    ...(entityFields.has("phase") ? { entityPhase: taskStates.phase } : {}),
    ...(entityFields.has("outcome") ? { entityOutcome: taskStates.outcome } : {}),
    ...(entityFields.has("closure")
      ? {
          entityClosure: sql<TaskClosure | null>`CASE
            WHEN ${taskStates.outcome} IS NULL OR ${taskStates.closureCause} IS NULL THEN NULL
            ELSE jsonb_build_object('outcome', ${taskStates.outcome}, 'cause', ${taskStates.closureCause})
          END`,
        }
      : {}),
    ...(entityFields.has("planGate") ? { entityPlanGate: taskStates.planGate } : {}),
    ...(entityFields.has("assessMode") ? { entityAssessMode: taskStates.assessMode } : {}),
    ...(entityFields.has("phaseChangedAt")
      ? { entityPhaseChangedAt: taskStates.phaseChangedAt }
      : {}),
    ...(entityFields.has("pausedAt") ? { entityPausedAt: taskStates.pausedAt } : {}),
    ...(entityFields.has("pausedBy") ? { entityPausedBy: taskStates.pausedBy } : {}),
    ...(entityFields.has("finishedAt") ? { entityFinishedAt: taskStates.finishedAt } : {}),
    ...(entityFields.has("agentSlotWaiting")
      ? {
          entityAgentSlotWaiting: sql<boolean>`task_states.phase <> 'closed' AND EXISTS (
        SELECT 1 FROM agents WHERE agents.task_id = tasks.id AND ${agentSlotWaitingSql()}
      )`,
        }
      : {}),
    ...(entityFields.has("agentWorking")
      ? {
          entityAgentWorking: sql<boolean>`task_states.phase <> 'closed' AND task_states.paused_at IS NULL AND EXISTS (
            SELECT 1 FROM agents
            WHERE agents.task_id = tasks.id
              AND agents.state = 'working' AND ${agentExecutionStatusSql(sql`agents.id`)} = 'active'
              AND (agents.pid IS NOT NULL OR agents.state NOT IN ('unknown', 'errored'))
          )`,
        }
      : {}),
    ...(entityFields.has("agentDreaming")
      ? {
          entityAgentDreaming: sql<boolean>`task_states.phase <> 'closed' AND task_states.paused_at IS NULL AND EXISTS (
            SELECT 1 FROM agents
            WHERE agents.task_id = tasks.id
              AND agents.state = 'dreaming' AND ${agentExecutionStatusSql(sql`agents.id`)} = 'active'
              AND (agents.pid IS NOT NULL OR agents.state NOT IN ('unknown', 'errored'))
          )`,
        }
      : {}),
    ...(entityFields.has("codeTargetPushRefused")
      ? {
          entityCodeTargetPushRefused: sql<boolean>`task_states.phase <> 'closed' AND tasks.code_target_push_refused_at IS NOT NULL`,
        }
      : {}),
    ...(entityFields.has("degraded")
      ? {
          entityDegraded: sql<boolean>`task_states.phase <> 'closed' AND EXISTS (
            SELECT 1 FROM agents
            WHERE agents.task_id = tasks.id
              AND ${isErroredWithoutEnabledRetrySql("agents", quotaAutoResumeForProjectSql(sql`tasks.project_id`))}
          )`,
        }
      : {}),
    ...(entityFields.has("openUserQuestion")
      ? {
          entityOpenUserQuestion: sql<boolean>`task_states.phase <> 'closed' AND EXISTS (
            SELECT 1 FROM todos
            WHERE todos.task_id = tasks.id
              AND todos.kind = 'question'
              AND todos.target_type = 'user'
              AND todos.completed = false
          )`,
        }
      : {}),
    ...(entityFields.has("findingDecisionNeeded")
      ? { entityFindingDecisionNeeded: findingDecisionNeeded }
      : {}),
    ...(entityCi ? { entityCi } : {}),
    ...(entityFields.has("hasAmbiguousRuntimeInputEffect")
      ? {
          entityHasAmbiguousRuntimeInputEffect: sql<boolean>`task_states.phase <> 'closed' AND EXISTS (
            SELECT 1 FROM task_effects
            WHERE task_effects.task_id = tasks.id
              AND task_effects.effect_kind = 'runtime_input'
              AND task_effects.state = 'ambiguous'
          )`,
        }
      : {}),
    ...(entityFields.has("planValidationRunning")
      ? { entityPlanValidationRunning: validationRunning("plan") }
      : {}),
    ...(entityFields.has("codeValidationRunning")
      ? { entityCodeValidationRunning: validationRunning("result") }
      : {}),
    ...(entityFields.has("quotaPausedUntil")
      ? {
          entityQuotaPausedUntil: sql<Date | null>`CASE WHEN task_states.phase <> 'closed' THEN (
            SELECT max(agents.retry_not_before)
            FROM agents
            WHERE agents.task_id = tasks.id
              AND agents.retry_not_before > ${dbNow()}
              AND (agents.retry_reason = 'quota_exceeded' OR agents.retry_reason IS NULL)
          ) ELSE NULL END`.mapWith(agents.retryNotBefore),
        }
      : {}),
    ...(entityFields.has("followup")
      ? {
          entityFollowup: sql<boolean>`task_states.phase = 'execute' AND EXISTS (
            SELECT 1
            FROM task_followup_cycle_owners followup_owner
            JOIN events reopened_event
              ON reopened_event.id = followup_owner.reopened_event_id
              AND reopened_event.task_id = followup_owner.task_id
              AND reopened_event.lifecycle_subject_kind = 'task'
              AND reopened_event.lifecycle_task_id = followup_owner.task_id
              AND reopened_event.event_type = 'TaskReopened'
            WHERE followup_owner.task_id = tasks.id
              AND followup_owner.cycle = task_states.cycle
              AND (reopened_event.payload->>'cycle')::integer = task_states.cycle
              AND (reopened_event.payload->>'previousCycle')::integer = task_states.cycle - 1
          )`,
        }
      : {}),
    ...(entityFields.has("reviewTargetId") ? { entityReviewTargetId: reviewTargetId } : {}),
    ...(entityFields.has("agentInputPending")
      ? { entityAgentInputPending: agentInputPending }
      : {}),
    ...(entityFields.has("resultValidationOwed")
      ? { entityResultValidationOwed: resultValidationOwed }
      : {}),
    ...(entityFields.has("version") ? { entityVersion: tasks.cardChangeSeq } : {}),
    ...(entityFields.has("updatedAt") ? { entityUpdatedAt: tasks.updatedAt } : {}),
    ...(internalFields.has("currentPlanId") ? { internalCurrentPlanId: currentPlanId } : {}),
    ...(internalFields.has("activePlanValidationRoundId")
      ? { internalActivePlanValidationRoundId: activePlanValidationRoundId }
      : {}),
    ...(internalFields.has("activeResultValidationRoundId")
      ? { internalActiveResultValidationRoundId: activeResultValidationRoundId }
      : {}),
    ...(internalFields.has("pendingUserQuestionIds")
      ? { internalPendingUserQuestionIds: pendingUserQuestionIds }
      : {}),
    ...(internalFields.has("pendingRuntimeInputEffectIds")
      ? { internalPendingRuntimeInputEffectIds: pendingRuntimeInputEffectIds }
      : {}),
    ...(internalFields.has("deliverableReviewOwner")
      ? { internalDeliverableReviewOwner: deliverableReviewOwner }
      : {}),
  };
}

type TaskEntityRecomputeSelectMap = ReturnType<typeof taskEntityRecomputeSelect>;
/** CI fields share one task-scoped projection. */
type EntitySelectionKey =
  | Exclude<
      `entity${Capitalize<TaskEntityField>}`,
      | "entityReviewChecksPending"
      | "entityCiReportDueBy"
      | "entityCiRunning"
      | "entityCiOutcomeHandoff"
    >
  | "entityCi";
type InternalSelectionKey = `internal${Capitalize<TaskEntityInternalField>}`;

/** Every entity and internal fragment, with optional builder keys made concrete. */
export const completeTaskEntityRecomputeSelect = taskEntityRecomputeSelect({
  entityFields: TASK_ENTITY_FIELDS,
  internalFields: TASK_ENTITY_INTERNAL_FIELDS,
}) as Required<Pick<TaskEntityRecomputeSelectMap, EntitySelectionKey | InternalSelectionKey>>;

function selectedValue<T>(value: T | undefined, field: string): T {
  if (value === undefined) throw new Error(`Task entity recompute omitted selected field ${field}`);
  return value;
}

/** One selection is shared by all tasks in this statement; owner subqueries correlate to tasks.id. */
export function taskEntityRowsQuery(
  tx: Tx,
  taskIds: readonly string[],
  selection: TaskEntityRecomputeSelection,
) {
  const selected = taskEntityRecomputeSelect(selection, false);

  const touched = new Set(selection.entityFields).has("updatedAt")
    ? taskIds.filter((taskId) => taskCardTouchesUpdatedAt(tx, taskId))
    : [];
  const taskId = sql`tasks.id`;
  return tx
    .select({
      ...selected,
      taskId: tasks.id,
      ...(selected.entityCi
        ? {
            checkReader: sql<boolean>`tasks.remote_id IS NOT NULL AND EXISTS (
        SELECT FROM artifacts a WHERE a.task_id=tasks.id AND ${retainedGitlabMrSql(sql`a`, sql`tasks`)})`,
          }
        : {}),
      ...(touched.length
        ? {
            entityUpdatedAt:
              sql<Date>`CASE WHEN ${inArray(tasks.id, touched)} THEN ${dbNow()} ELSE ${tasks.updatedAt} END`.mapWith(
                tasks.updatedAt,
              ),
          }
        : {}),
      redNotifiedAt: tasks.redNotifiedAt,
      ...(selection.includeAgentParts
        ? {
            agentParts: selection.agentPartsForWakeInputOnly
              ? sql<
                  Parameters<typeof decodeTaskEntityAgentReadRows>[0] | null
                >`CASE WHEN ${taskHasSucceededWakeCandidateSql(taskId)} THEN ${taskEntityAgentReadRowsSql(taskId)} ELSE NULL END`.mapWith(
                  decodeTaskEntityAgentReadRows,
                )
              : taskEntityAgentReadRowsSql(taskId),
          }
        : {}),
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(inArray(tasks.id, taskIds));
}

export function taskEntityReaderQuery(
  tx: Tx,
  candidates: readonly string[],
  fields: Iterable<TaskEntityField>,
) {
  return tx
    .select({
      taskId: tasks.id,
      entityCi: selectedValue(ciProjection(new Set(fields), true), "ci"),
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(inArray(tasks.id, candidates));
}

function decodeTaskEntityRow(
  tx: Tx,
  row: Awaited<ReturnType<typeof taskEntityRowsQuery>>[number],
  selection: TaskEntityRecomputeSelection,
): TaskEntityRecomputeResult {
  const taskId = row.taskId;
  const entityFields = new Set(selection.entityFields);
  const internalFields = new Set(selection.internalFields);
  const entity: Partial<TaskEntityRecomputeFields> = {};
  if (entityFields.has("id")) entity.id = selectedValue(row.entityId, "id");
  if (entityFields.has("projectId"))
    entity.projectId = selectedValue(row.entityProjectId, "projectId");
  if (entityFields.has("number")) entity.number = selectedValue(row.entityNumber, "number");
  if (entityFields.has("slug")) entity.slug = selectedValue(row.entitySlug, "slug");
  if (entityFields.has("kind")) entity.kind = selectedValue(row.entityKind, "kind");
  if (entityFields.has("source")) entity.source = selectedValue(row.entitySource, "source");
  if (entityFields.has("loopId")) entity.loopId = selectedValue(row.entityLoopId, "loopId");
  if (entityFields.has("title")) entity.title = selectedValue(row.entityTitle, "title");
  if (entityFields.has("briefExcerpt"))
    entity.briefExcerpt = selectedValue(row.entityBriefExcerpt, "briefExcerpt");
  if (entityFields.has("deliveryCode"))
    entity.deliveryCode = selectedValue(row.entityDeliveryCode, "deliveryCode");
  if (entityFields.has("createdBy"))
    entity.createdBy = selectedValue(row.entityCreatedBy, "createdBy");
  if (entityFields.has("participantUserIds"))
    entity.participantUserIds = selectedValue(row.entityParticipantUserIds, "participantUserIds");
  if (entityFields.has("relatedTaskId"))
    entity.relatedTaskId = selectedValue(row.entityRelatedTaskId, "relatedTaskId");
  if (entityFields.has("labelId")) entity.labelId = selectedValue(row.entityLabelId, "labelId");
  if (entityFields.has("textSeq")) entity.textSeq = selectedValue(row.entityTextSeq, "textSeq");
  if (entityFields.has("parentTaskId"))
    entity.parentTaskId = selectedValue(row.entityParentTaskId, "parentTaskId");
  if (entityFields.has("userManaged"))
    entity.userManaged = selectedValue(row.entityUserManaged, "userManaged");
  if (entityFields.has("goalTaskId"))
    entity.goalTaskId = selectedValue(row.entityGoalTaskId, "goalTaskId");
  if (entityFields.has("errorArchived"))
    entity.errorArchived = selectedValue(row.entityErrorArchived, "errorArchived");
  if (entityFields.has("promotedToBacklogAt"))
    entity.promotedToBacklogAt = selectedValue(
      row.entityPromotedToBacklogAt,
      "promotedToBacklogAt",
    );
  if (entityFields.has("progressPct"))
    entity.progressPct = selectedValue(row.entityProgressPct, "progressPct");
  if (entityFields.has("progressNote"))
    entity.progressNote = selectedValue(row.entityProgressNote, "progressNote");
  if (entityFields.has("cycle")) entity.cycle = selectedValue(row.entityCycle, "cycle");
  if (entityFields.has("phase")) entity.phase = selectedValue(row.entityPhase, "phase");
  if (entityFields.has("outcome")) entity.outcome = selectedValue(row.entityOutcome, "outcome");
  if (entityFields.has("closure")) entity.closure = selectedValue(row.entityClosure, "closure");
  if (entityFields.has("planGate")) entity.planGate = selectedValue(row.entityPlanGate, "planGate");
  if (entityFields.has("assessMode"))
    entity.assessMode = selectedValue(row.entityAssessMode, "assessMode");
  if (entityFields.has("phaseChangedAt"))
    entity.phaseChangedAt = selectedValue(row.entityPhaseChangedAt, "phaseChangedAt");
  if (entityFields.has("pausedAt")) entity.pausedAt = selectedValue(row.entityPausedAt, "pausedAt");
  if (entityFields.has("pausedBy")) entity.pausedBy = selectedValue(row.entityPausedBy, "pausedBy");
  if (entityFields.has("finishedAt"))
    entity.finishedAt = selectedValue(row.entityFinishedAt, "finishedAt");
  if (entityFields.has("agentSlotWaiting"))
    entity.agentSlotWaiting = selectedValue(row.entityAgentSlotWaiting, "agentSlotWaiting");
  if (entityFields.has("agentWorking"))
    entity.agentWorking = selectedValue(row.entityAgentWorking, "agentWorking");
  if (entityFields.has("agentDreaming"))
    entity.agentDreaming = selectedValue(row.entityAgentDreaming, "agentDreaming");
  if (entityFields.has("codeTargetPushRefused"))
    entity.codeTargetPushRefused = selectedValue(
      row.entityCodeTargetPushRefused,
      "codeTargetPushRefused",
    );
  if (entityFields.has("degraded")) entity.degraded = selectedValue(row.entityDegraded, "degraded");
  if (entityFields.has("openUserQuestion"))
    entity.openUserQuestion = selectedValue(row.entityOpenUserQuestion, "openUserQuestion");
  if (entityFields.has("findingDecisionNeeded"))
    entity.findingDecisionNeeded = selectedValue(
      row.entityFindingDecisionNeeded,
      "findingDecisionNeeded",
    );

  if (entityFields.has("hasAmbiguousRuntimeInputEffect"))
    entity.hasAmbiguousRuntimeInputEffect = selectedValue(
      row.entityHasAmbiguousRuntimeInputEffect,
      "hasAmbiguousRuntimeInputEffect",
    );
  if (entityFields.has("planValidationRunning"))
    entity.planValidationRunning = selectedValue(
      row.entityPlanValidationRunning,
      "planValidationRunning",
    );
  if (entityFields.has("codeValidationRunning"))
    entity.codeValidationRunning = selectedValue(
      row.entityCodeValidationRunning,
      "codeValidationRunning",
    );
  if (entityFields.has("quotaPausedUntil"))
    entity.quotaPausedUntil = selectedValue(row.entityQuotaPausedUntil, "quotaPausedUntil");
  if (entityFields.has("followup")) entity.followup = selectedValue(row.entityFollowup, "followup");
  if (entityFields.has("reviewTargetId"))
    entity.reviewTargetId = selectedValue(row.entityReviewTargetId, "reviewTargetId");
  if (entityFields.has("agentInputPending"))
    entity.agentInputPending = selectedValue(row.entityAgentInputPending, "agentInputPending");
  if (entityFields.has("resultValidationOwed"))
    entity.resultValidationOwed = selectedValue(
      row.entityResultValidationOwed,
      "resultValidationOwed",
    );
  if (
    entityFields.has("ciRunning") ||
    entityFields.has("reviewChecksPending") ||
    entityFields.has("ciReportDueBy") ||
    entityFields.has("ciOutcomeHandoff")
  ) {
    const ci = decodeEntityCi(selectedValue(row.entityCi, "ci"));
    if (entityFields.has("ciRunning")) entity.ciRunning = ci.ciRunning;
    if (entityFields.has("reviewChecksPending"))
      entity.reviewChecksPending = ci.reviewChecksPending;
    if (entityFields.has("ciReportDueBy")) entity.ciReportDueBy = ci.ciReportDueBy;
    if (entityFields.has("ciOutcomeHandoff")) entity.ciOutcomeHandoff = ci.ciOutcomeHandoff;
  }
  if (entityFields.has("version")) entity.version = selectedValue(row.entityVersion, "version");
  if (entityFields.has("updatedAt"))
    entity.updatedAt = selectedValue(row.entityUpdatedAt, "updatedAt");

  const internal: Partial<TaskEntityInternalRecomputeFields> = {};
  if (internalFields.has("currentPlanId"))
    internal.currentPlanId = selectedValue(row.internalCurrentPlanId, "currentPlanId");
  if (internalFields.has("activePlanValidationRoundId"))
    internal.activePlanValidationRoundId = selectedValue(
      row.internalActivePlanValidationRoundId,
      "activePlanValidationRoundId",
    );
  if (internalFields.has("activeResultValidationRoundId"))
    internal.activeResultValidationRoundId = selectedValue(
      row.internalActiveResultValidationRoundId,
      "activeResultValidationRoundId",
    );
  if (internalFields.has("pendingUserQuestionIds"))
    internal.pendingUserQuestionIds = selectedValue(
      row.internalPendingUserQuestionIds,
      "pendingUserQuestionIds",
    );
  if (internalFields.has("pendingRuntimeInputEffectIds"))
    internal.pendingRuntimeInputEffectIds = selectedValue(
      row.internalPendingRuntimeInputEffectIds,
      "pendingRuntimeInputEffectIds",
    );
  if (internalFields.has("deliverableReviewOwner"))
    internal.deliverableReviewOwner = selectedValue(
      row.internalDeliverableReviewOwner,
      "deliverableReviewOwner",
    );

  return {
    entity,
    internal,
    redNotifiedAt: row.redNotifiedAt,
    agentParts: row.agentParts,
    cursorRef: latestTaskCardCursor(tx, taskId),
  };
}

export interface TaskEntityRecomputeRequest {
  taskId: string;
  selection: TaskEntityRecomputeSelection;
}

/** True set reads: each distinct field selection compiles and executes once. */
export async function recomputeTaskEntityFieldsBatch(
  tx: Tx,
  requests: readonly TaskEntityRecomputeRequest[],
): Promise<Map<string, TaskEntityRecomputeResult>> {
  const groups = new Map<string, { selection: TaskEntityRecomputeSelection; taskIds: string[] }>();
  const seen = new Set<string>();
  for (const { taskId, selection: requested } of requests) {
    const selection = {
      ...requested,
      entityFields: [...requested.entityFields],
      internalFields: [...requested.internalFields],
    };
    if (seen.has(taskId)) throw new Error(`duplicate task entity recompute request ${taskId}`);
    seen.add(taskId);
    const key = JSON.stringify([
      [...selection.entityFields].sort(),
      [...selection.internalFields].sort(),
      selection.includeAgentParts === true,
      selection.agentPartsForWakeInputOnly === true,
    ]);
    const group = groups.get(key) ?? { selection, taskIds: [] };
    group.taskIds.push(taskId);
    groups.set(key, group);
  }
  const results = new Map<string, TaskEntityRecomputeResult>();
  for (const { selection, taskIds } of groups.values()) {
    const rows = await taskEntityRowsQuery(tx, taskIds, selection);
    // Keep ordinary recomputes (including fast CI parking) credential-free.
    // Re-evaluate only adoption candidates, in one batch with current access.
    const candidates = rows.filter((row) => row.checkReader).map((row) => row.taskId);
    if (candidates.length) {
      const live = await taskEntityReaderQuery(tx, candidates, selection.entityFields);
      const byId = new Map(live.map((row) => [row.taskId, row]));
      for (const row of rows) if (row.checkReader) Object.assign(row, byId.get(row.taskId));
    }
    for (const row of rows) results.set(row.taskId, decodeTaskEntityRow(tx, row, selection));
  }
  return results;
}

export async function recomputeTaskEntityFields(
  tx: Tx,
  taskId: string,
  selection: TaskEntityRecomputeSelection,
): Promise<TaskEntityRecomputeResult | null> {
  return (await recomputeTaskEntityFieldsBatch(tx, [{ taskId, selection }])).get(taskId) ?? null;
}
