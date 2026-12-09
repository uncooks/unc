CREATE TABLE "git_push_requests" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"project_id" text NOT NULL,
	"runtime_id" text NOT NULL,
	"coordinator_agent_id" integer NOT NULL,
	"repo_url" text NOT NULL,
	"git_provider" text NOT NULL,
	"default_branch" text NOT NULL,
	"branch" text NOT NULL,
	"origin" text NOT NULL,
	"owner_effect_id" text,
	"timeout_seconds" integer NOT NULL,
	"state" text DEFAULT 'dispatching' NOT NULL,
	"send_attempts" integer DEFAULT 0 NOT NULL,
	"head_sha" text,
	"error" text,
	"deadline_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "git_push_requests_origin_check" CHECK ("origin" IN ('auto', 'manual', 'ssh', 'goal', 'publication')),
	CONSTRAINT "git_push_requests_state_check" CHECK ("state" IN ('dispatching', 'awaiting_result', 'running', 'succeeded', 'failed')),
	CONSTRAINT "git_push_requests_send_attempts_check" CHECK ("send_attempts" >= 0),
	CONSTRAINT "git_push_requests_terminal_check" CHECK (("state" IN ('succeeded', 'failed')) = ("completed_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "pre_push_hook_timeout_seconds" integer DEFAULT 600 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "git_push_requests_task_active_uidx" ON "git_push_requests" ("task_id") WHERE "state" IN ('dispatching', 'awaiting_result', 'running');--> statement-breakpoint
CREATE INDEX "git_push_requests_state_deadline_idx" ON "git_push_requests" ("state","deadline_at");--> statement-breakpoint
CREATE INDEX "git_push_requests_owner_effect_idx" ON "git_push_requests" ("owner_effect_id");--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD CONSTRAINT "git_push_requests_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD CONSTRAINT "git_push_requests_owner_effect_id_task_effects_id_fkey" FOREIGN KEY ("owner_effect_id") REFERENCES "task_effects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_pre_push_hook_timeout_check" CHECK ("pre_push_hook_timeout_seconds" BETWEEN 60 AND 7200);