-- 1. Domain backfills run before their source tables disappear.
-- The initial-assignment backfill is in 20260918205412, immediately before its
-- source table drop. The provider-message backfill is at the start of
-- 20260918210804, immediately before its receipt table drop.

-- 2a. Remove legacy-delivered rows, except an open replacement's claimed,
-- sent-but-unconsumed first assignment. The dispatch claim tuple already
-- carries its delivery attempt and spawn incarnation into the new lifecycle.
DELETE FROM "pending_agent_inputs" AS "pending"
USING "tasks" AS "task"
WHERE "pending"."task_id" = "task"."id"
  AND "pending"."delivered_at" IS NOT NULL
  AND NOT (
    "pending"."notification_id" LIKE 'first-start-assignment:%'
    AND "task"."replacement_source_attempt_id" IS NOT NULL
    AND "task"."initial_assignment_handed_off_at" IS NULL
    AND "pending"."dispatch_claimed_at" IS NOT NULL
    AND "pending"."delivery_attempt_id" IS NOT NULL
    AND "pending"."sent_spawn_incarnation_id" IS NOT NULL
  );--> statement-breakpoint

-- 2b. A held closed-success follow-up has not passed the replacement lifecycle.
-- Removing the candidate leaves its source event eligible for the live repair
-- sweep, which reopens the task and inserts only after authorization succeeds.
DELETE FROM "pending_agent_inputs"
WHERE "hold_reason" = 'followup_disposition';--> statement-breakpoint

-- 2c. Keep a plan-release candidate only while its exact approved plan remains
-- current in the owning lifecycle. Valid rows remain queued behind agent state
-- until the approved-plan release path moves the task into execution.
DELETE FROM "pending_agent_inputs" AS "pending"
WHERE "pending"."hold_reason" = 'plan_release'
  AND NOT EXISTS (
    SELECT 1
    FROM "plans" AS "plan"
    INNER JOIN "task_states" AS "state" ON "state"."task_id" = "plan"."task_id"
    INNER JOIN "agents" AS "agent" ON "agent"."id" = "pending"."target_agent_id"
    WHERE "plan"."id" = "pending"."ref_id"
      AND "plan"."task_id" = "pending"."task_id"
      AND "plan"."is_current" = true
      AND "plan"."approval_status" = 'approved'
      AND "plan"."cycle" = "state"."cycle"
      AND "state"."phase" IN ('plan', 'execute')
      AND "agent"."task_id" = "pending"."task_id"
      AND "agent"."wire_name" = 'coordinator'
  );--> statement-breakpoint

-- 3. Collapse each target-scoped content identity after cleanup. The earliest
-- row wins by (created_at, id). Each discarded UserChat owner receives the
-- same durable failure event as terminal runtime removal.
WITH "ranked" AS (
  SELECT
    "id",
    row_number() OVER (
      PARTITION BY "target_agent_id", "content_hash"
      ORDER BY "created_at", "id"
    ) AS "position"
  FROM "pending_agent_inputs"
  WHERE "content_hash" IS NOT NULL
),
"discarded" AS (
  DELETE FROM "pending_agent_inputs" AS "pending"
  USING "ranked"
  WHERE "pending"."id" = "ranked"."id"
    AND "ranked"."position" > 1
  RETURNING
    "pending"."id",
    "pending"."task_id",
    "pending"."target_agent_id",
    "pending"."triggering_event_id"
)
INSERT INTO "events" (
  "id",
  "task_id",
  "agent_id",
  "event_type",
  "source",
  "payload",
  "dedupe_key"
)
SELECT
  '0' || upper(substr(md5('pending-input-duplicate:' || "discarded"."id"), 1, 25)),
  "discarded"."task_id",
  "discarded"."target_agent_id",
  'UserChatDeliveryFailed',
  'system',
  jsonb_build_object(
    'type', 'UserChatDeliveryFailed',
    'triggeringEventId', "discarded"."triggering_event_id",
    'reason', 'dropped'
  ),
  'pending-input-terminal:' || "discarded"."id" || ':dropped'
FROM "discarded"
INNER JOIN "events" AS "trigger"
  ON "trigger"."id" = "discarded"."triggering_event_id"
 AND "trigger"."task_id" = "discarded"."task_id"
 AND "trigger"."event_type" = 'UserChat'
ON CONFLICT ("task_id", "dedupe_key") DO NOTHING;
