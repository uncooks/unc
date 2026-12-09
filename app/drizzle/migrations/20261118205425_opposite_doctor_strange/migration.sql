ALTER TABLE "git_push_requests" ADD COLUMN "preparation_failure" text;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "failure_cause" text;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "failure_notice" jsonb;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD CONSTRAINT "git_push_requests_preparation_failure_check" CHECK ("preparation_failure" IN ('credential'));--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD CONSTRAINT "git_push_requests_failure_cause_check" CHECK ("failure_cause" IN ('credential_preparation_failed', 'push_not_started', 'runtime_no_report'));