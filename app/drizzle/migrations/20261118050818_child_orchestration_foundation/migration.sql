CREATE TABLE "result_attempt_member_approvals" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"parent_task_id" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"command_id" text NOT NULL,
	"request_hash" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "parent_task_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "user_managed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "result_attempt_member_approvals_replay_uidx" ON "result_attempt_member_approvals" ("task_id","actor_user_id","command_id");--> statement-breakpoint
CREATE INDEX "result_attempt_member_approvals_attempt_idx" ON "result_attempt_member_approvals" ("attempt_id");--> statement-breakpoint
CREATE INDEX "tasks_parent_task_id_idx" ON "tasks" ("parent_task_id");--> statement-breakpoint
ALTER TABLE "result_attempt_member_approvals" ADD CONSTRAINT "result_attempt_member_approvals_parent_task_id_tasks_id_fkey" FOREIGN KEY ("parent_task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_attempt_member_approvals" ADD CONSTRAINT "result_attempt_member_approvals_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_attempt_member_approvals" ADD CONSTRAINT "result_attempt_member_approvals_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_parent_task_id_fkey" FOREIGN KEY ("parent_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP CONSTRAINT "pending_agent_inputs_goal_child_shape_check", ADD CONSTRAINT "pending_agent_inputs_goal_child_shape_check" CHECK (("kind" IN ('goal_child_notice', 'child_status_notice')) = ("source_child_task_id" IS NOT NULL));