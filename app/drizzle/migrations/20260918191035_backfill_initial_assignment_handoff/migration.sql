-- Step G repeats this backfill immediately before dropping the intent table, so rows
-- consumed between the two deployments are included. Per-task null gating keeps both runs safe.
UPDATE "tasks" AS "task"
SET "initial_assignment_handed_off_at" = "source"."consumed_at"
FROM (
  SELECT "task_id", min("consumed_at") AS "consumed_at"
  FROM "task_initial_assignment_intents"
  WHERE "consumed_at" IS NOT NULL
  GROUP BY "task_id"
) AS "source"
WHERE "task"."id" = "source"."task_id"
  AND "task"."initial_assignment_handed_off_at" IS NULL;
