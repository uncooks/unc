DROP INDEX "validations_task_completed_code_latest_idx";--> statement-breakpoint
DROP INDEX "agents_runtime_auto_resume_idx";--> statement-breakpoint
CREATE INDEX "agents_runtime_auto_resume_idx" ON "agents" ("runtime_id","id") WHERE "state" = 'unknown'
        AND "session_id" IS NOT NULL
        AND "intentional_stop_at" IS NULL
        AND "stop_reason" IS NULL
        AND "shutdown_requested_at" IS NULL
        AND "dreaming_requested_at" IS NULL
        AND "validator_parked_reason" IS NULL
        AND "error_type" IS DISTINCT FROM 'nudge_loop'
        AND "error_type" IS DISTINCT FROM 'execution_repo_invalidated';--> statement-breakpoint
CREATE INDEX "validations_task_completed_result_latest_idx" ON "validations" ("task_id","completed_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "kind" = 'result' AND "status" = 'completed' AND "completed_at" IS NOT NULL;