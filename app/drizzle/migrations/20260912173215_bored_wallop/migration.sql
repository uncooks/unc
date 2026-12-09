INSERT INTO "validation_findings" (
  "id",
  "project_id",
  "validation_id",
  "attempt_id",
  "submitted_head_sha",
  "position",
  "severity",
  "title",
  "detail",
  "path",
  "artifact_ids",
  "status",
  "decision_status"
)
SELECT
  'legacy-validation-finding:' || v."id" || ':' || item.ordinality::text,
  v."project_id",
  v."id",
  v."attempt_id",
  v."commit_sha",
  (item.ordinality - 1)::integer,
  item.value->>'severity',
  item.value->>'title',
  NULLIF(item.value->>'detail', ''),
  NULLIF(item.value->>'path', ''),
  resolved."artifact_ids",
  'open',
  'none'
FROM "validations" v
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(v."items") = 'array' THEN v."items" ELSE '[]'::jsonb END
) WITH ORDINALITY AS item(value, ordinality)
CROSS JOIN LATERAL (
  SELECT COALESCE(jsonb_agg(a."id" ORDER BY artifact_ref.ordinality), '[]'::jsonb) AS "artifact_ids"
  FROM jsonb_array_elements_text(
    CASE
      WHEN jsonb_typeof(item.value->'artifact_refs') = 'array' THEN item.value->'artifact_refs'
      ELSE '[]'::jsonb
    END
  ) WITH ORDINALITY AS artifact_ref(value, ordinality)
  INNER JOIN "projects" p ON p."id" = v."project_id"
  INNER JOIN "artifacts" a
    ON a."project_id" = v."project_id"
   AND a."seq" IS NOT NULL
   AND artifact_ref.value = 'unc://' || p."slug" || '/artifact/' || a."seq"::text
) resolved
WHERE v."status" = 'completed'
  AND NOT EXISTS (
    SELECT 1
    FROM "validation_findings" existing
    WHERE existing."validation_id" = v."id"
      AND existing."position" = (item.ordinality - 1)::integer
  );--> statement-breakpoint
UPDATE "validation_findings" finding
SET "project_id" = validation."project_id"
FROM "validations" validation
WHERE finding."validation_id" = validation."id"
  AND finding."project_id" IS NULL;--> statement-breakpoint
UPDATE "validation_findings"
SET "lineage_root_finding_id" = "id"
WHERE "lineage_root_finding_id" IS NULL;--> statement-breakpoint
UPDATE "result_attempts" attempt
SET
  "state" = CASE
    WHEN EXISTS (
      SELECT 1
      FROM "result_reviews" review
      WHERE review."attempt_id" = attempt."id"
        AND review."decision" = 'provider_close'
    ) THEN 'cancelled'
    ELSE 'changes_requested'
  END,
  "validation_standing" = CASE
    WHEN EXISTS (
      SELECT 1
      FROM "result_reviews" review
      WHERE review."attempt_id" = attempt."id"
        AND review."decision" = 'provider_close'
    ) THEN NULL
    ELSE attempt."validation_standing"
  END,
  "updated_at" = now()
WHERE attempt."state" = 'rejected';--> statement-breakpoint
UPDATE "task_states" state
SET "plan_gate" = 'authoring'
WHERE state."plan_gate" = 'validating'
  AND EXISTS (
    SELECT 1
    FROM "validations" validation
    WHERE validation."task_id" = state."task_id"
      AND validation."kind" = 'plan'
      AND validation."status" = 'running'
  );--> statement-breakpoint
UPDATE "result_attempts" attempt
SET "validation_standing" = NULL, "updated_at" = now()
WHERE attempt."validation_standing" = 'running'
  AND EXISTS (
    SELECT 1
    FROM "validations" validation
    WHERE validation."attempt_id" = attempt."id"
      AND validation."status" = 'running'
  );--> statement-breakpoint
UPDATE "agents" agent
SET
  "session_id" = NULL,
  "session_provisional" = false,
  "prompt_snapshot" = NULL,
  "prompt_snapshot_fingerprint" = NULL,
  "validator_parked_reason" = NULL
WHERE EXISTS (
  SELECT 1
  FROM "goal_validation_requests" request
  WHERE request."validator_agent_id" = agent."id"
    AND request."status" = 'running'
);--> statement-breakpoint
UPDATE "validations"
SET
  "status" = 'cancelled',
  "task_active" = false,
  "reserved_runtime_id" = NULL,
  "completed_at" = COALESCE("completed_at", now())
WHERE "status" = 'running';--> statement-breakpoint
UPDATE "validations"
SET "kind" = 'result'
WHERE "kind" = 'code';--> statement-breakpoint
UPDATE "events"
SET "payload" = jsonb_set("payload", '{kind}', '"result"'::jsonb, false)
WHERE "event_type" IN ('ValidationStarted', 'ValidationCompleted', 'ValidationErrored', 'ValidationCancelled')
  AND "payload"->>'kind' = 'code';--> statement-breakpoint
UPDATE "task_effects"
SET "effect_kind" = 'validation_runtime_deleted_notice'
WHERE "effect_kind" = 'goal_validation_runtime_deleted_notice';--> statement-breakpoint
ALTER TABLE "goal_review_repair_items" DROP CONSTRAINT "goal_review_repair_items_qcfBPIg5Y4gb_fkey";--> statement-breakpoint
ALTER TABLE "goal_validation_requests" DROP CONSTRAINT "goal_validation_requests_plan_id_goal_validation_plans_id_fkey";--> statement-breakpoint
DROP TABLE "goal_review_finding_decisions";--> statement-breakpoint
DROP TABLE "goal_review_repair_items";--> statement-breakpoint
DROP TABLE "goal_validation_plans";--> statement-breakpoint
DROP TABLE "goal_validation_requests";--> statement-breakpoint
ALTER TABLE "validations" DROP CONSTRAINT "validations_task_active_running_check";--> statement-breakpoint
DROP INDEX "validations_task_active_idx";--> statement-breakpoint
ALTER TABLE "validation_findings" DROP COLUMN "topic";--> statement-breakpoint
ALTER TABLE "validations" DROP COLUMN "task_active";--> statement-breakpoint
ALTER TABLE "validations" DROP COLUMN "verdict";--> statement-breakpoint
ALTER TABLE "validations" DROP COLUMN "items";--> statement-breakpoint
ALTER TABLE "validation_findings" ALTER COLUMN "project_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "validation_findings" ALTER COLUMN "lineage_root_finding_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "result_attempts" DROP CONSTRAINT "result_attempts_state_check", ADD CONSTRAINT "result_attempts_state_check" CHECK ("state" IN ('submitted', 'accepted', 'changes_requested', 'invalidated', 'cancelled'));--> statement-breakpoint
DROP TYPE "validation_verdict";