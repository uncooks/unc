DROP TABLE "validator_session_purge_intents";--> statement-breakpoint
ALTER TABLE "agents" DROP CONSTRAINT "agents_validator_recycle_disposition_check";--> statement-breakpoint
ALTER TABLE "agents" DROP CONSTRAINT "agents_validator_recycle_disposition_owner_check";--> statement-breakpoint
DROP INDEX "agents_runtime_auto_resume_idx";--> statement-breakpoint
CREATE INDEX "agents_runtime_auto_resume_idx" ON "agents" ("runtime_id","id") WHERE "state" = 'unknown'
        AND "session_id" IS NOT NULL
        AND "intentional_stop_at" IS NULL
        AND "stop_reason" IS NULL
        AND "shutdown_requested_at" IS NULL
        AND "dreaming_requested_at" IS NULL
        AND NOT ("validator_recycle_stop_confirmed_at" IS NOT NULL
          AND ("last_spawn_at" IS NULL OR "last_spawn_at" <= "validator_recycle_stop_confirmed_at"))
        AND "error_type" IS DISTINCT FROM 'nudge_loop'
        AND "error_type" IS DISTINCT FROM 'execution_repo_invalidated';