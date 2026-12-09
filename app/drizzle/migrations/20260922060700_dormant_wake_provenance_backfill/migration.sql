WITH "live_wakes" AS (
  SELECT "effect"."id", "effect"."task_id", "effect"."target", "effect"."origin_key"
  FROM "task_effects" AS "effect"
  WHERE "effect"."effect_kind" = 'db_repair'
    AND "effect"."state" IN ('pending', 'leased', 'ambiguous')
    AND "effect"."origin_key" LIKE 'conversation_wake:conversation_wake:%'
),
"matching_receipts" AS (
  SELECT
    "wake"."id" AS "effect_id",
    "wake"."task_id",
    "receipt"."pending_input_id",
    "receipt"."dormant_event_id",
    "receipt"."target_agent_id"
  FROM "live_wakes" AS "wake"
  INNER JOIN "task_dormant_wake_receipts" AS "receipt"
    ON "receipt"."task_id" = "wake"."task_id"
   AND "wake"."target" = "receipt"."coordinator_agent_id"::text
   AND "wake"."origin_key" =
      'conversation_wake:conversation_wake:'
      || "receipt"."coordinator_agent_id"::text
      || ':'
      || "receipt"."coordinator_execution_generation"::text
      || ':'
      || encode(sha256(convert_to("receipt"."dormant_event_id", 'UTF8')), 'hex')
),
"receipt_candidates" AS (
  SELECT
    "receipt"."effect_id",
    "pending_input"."id" AS "pending_input_id",
    "receipt"."dormant_event_id"
  FROM "matching_receipts" AS "receipt"
  INNER JOIN "task_dormant_episode_owners" AS "episode"
    ON "episode"."task_id" = "receipt"."task_id"
   AND "episode"."dormant_event_id" = "receipt"."dormant_event_id"
  INNER JOIN "pending_agent_inputs" AS "pending_input"
    ON "pending_input"."id" = "receipt"."pending_input_id"
   AND "pending_input"."task_id" = "receipt"."task_id"
   AND "pending_input"."target_agent_id" = "receipt"."target_agent_id"
   AND "pending_input"."dispatch_claimed_at" IS NULL
),
"fallback_candidates" AS (
  SELECT
    "wake"."id" AS "effect_id",
    "pending_input"."id" AS "pending_input_id",
    "episode"."dormant_event_id"
  FROM "live_wakes" AS "wake"
  INNER JOIN "task_dormant_episode_owners" AS "episode"
    ON "episode"."task_id" = "wake"."task_id"
  INNER JOIN "pending_agent_inputs" AS "pending_input"
    ON "pending_input"."task_id" = "wake"."task_id"
   AND "pending_input"."target_agent_id"::text = "wake"."target"
   AND "pending_input"."dispatch_claimed_at" IS NULL
  WHERE NOT EXISTS (
    SELECT 1
    FROM "matching_receipts" AS "receipt"
    WHERE "receipt"."effect_id" = "wake"."id"
  )
),
"candidates" AS (
  SELECT * FROM "receipt_candidates"
  UNION
  SELECT * FROM "fallback_candidates"
),
"stamped" AS (
  UPDATE "pending_agent_inputs" AS "pending_input"
  SET "dormant_wake_event_id" = "candidate"."dormant_event_id"
  FROM "candidates" AS "candidate"
  WHERE "pending_input"."id" = "candidate"."pending_input_id"
    AND "pending_input"."dispatch_claimed_at" IS NULL
    AND "pending_input"."dormant_wake_event_id" IS NULL
  RETURNING "pending_input"."id"
)
UPDATE "task_effects" AS "effect"
SET "conversation_wake_requires_pending_input" = EXISTS (
  SELECT 1
  FROM "candidates" AS "candidate"
  WHERE "candidate"."effect_id" = "effect"."id"
)
WHERE "effect"."id" IN (SELECT "id" FROM "live_wakes");
