CREATE TABLE "result_member_merge_commands" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL CONSTRAINT "result_member_merge_commands_attempt_uidx" UNIQUE,
	"cycle" integer NOT NULL,
	"expected_revision" integer NOT NULL,
	"actor_user_id" text NOT NULL,
	"command_id" text NOT NULL,
	"request_hash" char(64) NOT NULL,
	"provider" text NOT NULL,
	"pr_number" integer NOT NULL,
	"branch" text NOT NULL,
	"submitted_head_sha" text NOT NULL,
	"accepted_head_sha" text,
	"merge_sha" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"review_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"committed_at" timestamp with time zone,
	CONSTRAINT "result_member_merge_commands_actor_command_uidx" UNIQUE("task_id","actor_user_id","command_id"),
	CONSTRAINT "result_member_merge_commands_cycle_check" CHECK ("cycle" >= 1),
	CONSTRAINT "result_member_merge_commands_revision_check" CHECK ("expected_revision" >= 1),
	CONSTRAINT "result_member_merge_commands_pr_check" CHECK ("pr_number" > 0),
	CONSTRAINT "result_member_merge_commands_state_check" CHECK ("state" IN ('pending', 'committed')),
	CONSTRAINT "result_member_merge_commands_completion_check" CHECK (("state" = 'committed') = ("review_id" IS NOT NULL AND "committed_at" IS NOT NULL AND "accepted_head_sha" IS NOT NULL AND "merge_sha" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD CONSTRAINT "result_member_merge_commands_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD CONSTRAINT "result_member_merge_commands_review_id_result_reviews_id_fkey" FOREIGN KEY ("review_id") REFERENCES "result_reviews"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD CONSTRAINT "result_member_merge_commands_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;