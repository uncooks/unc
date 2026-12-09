CREATE TABLE "analytics_archived_agents" (
	"agent_id" integer PRIMARY KEY,
	"task_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"token_usage" jsonb NOT NULL,
	"running_ms" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_archived_memory_calls" (
	"event_id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"agent_id" integer,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_archived_tasks" (
	"task_id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"created_by" text,
	"first_activity_at" timestamp with time zone,
	"archived_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "analytics_archived_agents_task_created_idx" ON "analytics_archived_agents" ("task_id","created_at");--> statement-breakpoint
CREATE INDEX "analytics_archived_memory_calls_task_created_idx" ON "analytics_archived_memory_calls" ("task_id","created_at");--> statement-breakpoint
CREATE INDEX "analytics_archived_tasks_project_id_idx" ON "analytics_archived_tasks" ("project_id");--> statement-breakpoint
CREATE INDEX "analytics_archived_tasks_created_by_idx" ON "analytics_archived_tasks" ("created_by");--> statement-breakpoint
ALTER TABLE "analytics_archived_agents" ADD CONSTRAINT "analytics_archived_agents_tJOZUhYW4Y2B_fkey" FOREIGN KEY ("task_id") REFERENCES "analytics_archived_tasks"("task_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "analytics_archived_memory_calls" ADD CONSTRAINT "analytics_archived_memory_calls_vOgkXutxkFhA_fkey" FOREIGN KEY ("task_id") REFERENCES "analytics_archived_tasks"("task_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "analytics_archived_tasks" ADD CONSTRAINT "analytics_archived_tasks_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "analytics_archived_tasks" ADD CONSTRAINT "analytics_archived_tasks_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;