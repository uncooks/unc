-- Bind each converged conversation_wake repair to the runtime_wake it armed:
-- the wake's TaskResumed carries `dormancy-resume:<repairKey>` and the wake's
-- origin is that lifecycle event.
UPDATE "task_effects" AS "repair"
SET "result" = jsonb_build_object(
    'childEffectId', "wake"."id",
    'spawnIncarnationId', "wake"."spawn_incarnation_id",
    'executionGeneration', "wake"."execution_generation"
  ),
  "updated_at" = now()
FROM "events" AS "resumed"
JOIN "task_effects" AS "wake"
  ON "wake"."task_id" = "resumed"."task_id"
  AND "wake"."origin_key" = 'lifecycle:' || "resumed"."id"
  AND "wake"."effect_kind" = 'runtime_wake'
WHERE "repair"."effect_kind" = 'db_repair'
  AND "repair"."payload"->>'repairKey' LIKE 'conversation_wake:%'
  AND "repair"."result" IS NULL
  AND "resumed"."task_id" = "repair"."task_id"
  AND "resumed"."dedupe_key" = 'dormancy-resume:' || ("repair"."payload"->>'repairKey')
  AND "wake"."target" = "repair"."target"
  AND "wake"."spawn_incarnation_id" IS NOT NULL
  AND "wake"."execution_generation" IS NOT NULL;
