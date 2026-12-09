-- A launching resume owner whose bound launch is dead (or gone) can never settle: release the hold.
DELETE FROM "task_agent_resume_owners" o
WHERE o."state" = 'launching'
  AND NOT EXISTS (
    SELECT 1 FROM "task_effects" e
    WHERE e."id" = o."launch_effect_id" AND e."state" <> 'dead'
  );--> statement-breakpoint
-- An in-place re-arm moved the live bound launch and its agent to a new incarnation: follow it exactly.
UPDATE "task_agent_resume_owners" o
SET "successor_spawn_incarnation_id" = e."spawn_incarnation_id"
FROM "task_effects" e, "agents" a
WHERE o."state" = 'launching'
  AND e."id" = o."launch_effect_id"
  AND e."state" IN ('pending', 'leased')
  AND e."agent_id" = o."agent_id"::text
  AND e."runtime_id" = o."runtime_id"
  AND e."execution_generation" = o."successor_execution_generation"
  AND e."spawn_incarnation_id" IS NOT NULL
  AND e."spawn_incarnation_id" IS DISTINCT FROM o."successor_spawn_incarnation_id"
  AND a."id" = o."agent_id"
  AND a."runtime_id" = o."runtime_id"
  AND a."execution_generation" = e."execution_generation"
  AND a."turn_incarnation_id" = e."spawn_incarnation_id";
--> statement-breakpoint
-- An unsent, bound rearm successor with an identity-only payload whose retained launch carries
-- attempt-scoped retry keys gets the retained intent without those keys, keeping its own
-- requestId and restartBudget.
UPDATE "task_effects" e
SET "payload" = (o."accepted_launch" - 'transientRetries' - 'credentialReissueRoot') || e."payload"
FROM "task_agent_resume_owners" o
WHERE o."state" = 'launching'
  AND o."mode" = 'rearm'
  AND e."id" = o."launch_effect_id"
  AND e."effect_kind" = 'runtime_spawn'
  AND e."state" IN ('pending', 'leased')
  AND e."dispatched_at" IS NULL
  AND o."accepted_launch" ?| ARRAY['transientRetries', 'credentialReissueRoot']
  AND (e."payload" - 'requestId' - 'restartBudget') = '{}'::jsonb;
