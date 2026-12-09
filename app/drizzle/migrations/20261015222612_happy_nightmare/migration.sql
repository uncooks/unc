CREATE TABLE "project_quota_policy_work" (
	"project_id" text PRIMARY KEY,
	"after_task_id" text,
	"available_at" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"claim_token" text,
	"claim_until" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "project_quota_policy_work_due_idx" ON "project_quota_policy_work" ("available_at","project_id") WHERE "available_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_quota_policy_work_claim_idx" ON "project_quota_policy_work" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "project_quota_policy_work" ADD CONSTRAINT "project_quota_policy_work_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;