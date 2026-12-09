CREATE TABLE "forge_comment_commands" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"host" text NOT NULL,
	"repo_key" text NOT NULL,
	"source" text NOT NULL,
	"comment_id" text NOT NULL,
	"target_kind" text NOT NULL,
	"target_number" integer NOT NULL,
	"author_user_id" text,
	"outcome" text NOT NULL,
	"task_id" text,
	"reply_project_id" text,
	"source_repo_url" text NOT NULL,
	"source_repo_provider" text NOT NULL,
	"source_forge_repo_id" text,
	"reply_body" text,
	"reply_state" text,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "forge_comment_commands_target_number_check" CHECK ("target_number" > 0),
	CONSTRAINT "forge_comment_commands_retry_check" CHECK ("retry_attempts" >= 0),
	CONSTRAINT "forge_comment_commands_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "task_pending_comments" (
	"id" text PRIMARY KEY,
	"sequence" bigserial,
	"task_id" text NOT NULL,
	"project_id" text NOT NULL,
	"comment_key" text NOT NULL,
	"comment" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "forge_comment_commands_comment_uidx" ON "forge_comment_commands" ("account_id","provider","host","repo_key","source","comment_id");--> statement-breakpoint
CREATE INDEX "forge_comment_commands_target_idx" ON "forge_comment_commands" ("account_id","provider","host","repo_key","target_kind","target_number") WHERE "outcome" = 'task_created';--> statement-breakpoint
CREATE INDEX "forge_comment_commands_due_idx" ON "forge_comment_commands" ("due_at","id") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "forge_comment_commands_claim_idx" ON "forge_comment_commands" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_pending_comments_comment_uidx" ON "task_pending_comments" ("task_id","comment_key");--> statement-breakpoint
CREATE INDEX "task_pending_comments_pending_idx" ON "task_pending_comments" ("task_id","sequence") WHERE "delivered_at" IS NULL;--> statement-breakpoint
ALTER TABLE "forge_comment_commands" ADD CONSTRAINT "forge_comment_commands_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_comment_commands" ADD CONSTRAINT "forge_comment_commands_author_user_id_users_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "forge_comment_commands" ADD CONSTRAINT "forge_comment_commands_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "forge_comment_commands" ADD CONSTRAINT "forge_comment_commands_reply_project_id_projects_id_fkey" FOREIGN KEY ("reply_project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_pending_comments" ADD CONSTRAINT "task_pending_comments_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_pending_comments" ADD CONSTRAINT "task_pending_comments_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;