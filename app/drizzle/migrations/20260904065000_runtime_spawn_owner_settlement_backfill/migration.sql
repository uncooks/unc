-- A live `runtime_spawn` / `runtime_wake` is the attempt that owns its agent's
-- current incarnation: arming one writes the new `spawn_incarnation_id` onto
-- the agent row in the same transaction. An effect whose owner evidence no
-- longer agrees is superseded, so the pre-execution fence rejects it on
-- `spawn_incarnation`, and a kind that retries after owner reconciliation
-- rather than manually classifies that rejection as `dead`.
--
-- Settling them is what leaves at most one live attempt per
-- (task, agent, execution generation), which is the invariant
-- `task_effects_live_runtime_spawn_owner_uidx` then enforces.
LOCK TABLE "task_effects" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
UPDATE "task_effects" AS "effect"
   SET "state" = 'dead',
       "lease_token" = NULL,
       "lease_expires_at" = NULL,
       "last_error" = 'superseded spawn incarnation',
       "updated_at" = now()
 WHERE "effect"."effect_kind" IN ('runtime_spawn', 'runtime_wake')
   AND "effect"."state" IN ('pending', 'leased', 'ambiguous')
   AND NOT EXISTS (
     SELECT 1
       FROM "agents" AS "owner"
      WHERE "owner"."id"::text = "effect"."agent_id"
        AND "owner"."task_id" = "effect"."task_id"
        AND "owner"."runtime_id" = "effect"."runtime_id"
        AND "owner"."execution_generation" = "effect"."execution_generation"
        AND "owner"."turn_incarnation_id" = "effect"."spawn_incarnation_id"
   );--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM "task_effects"
     WHERE "effect_kind" IN ('runtime_spawn', 'runtime_wake')
       AND "state" IN ('pending', 'leased', 'ambiguous')
     GROUP BY "task_id", "agent_id", "execution_generation"
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'live runtime spawn owners remain duplicated after settlement backfill';
  END IF;
END
$$;
