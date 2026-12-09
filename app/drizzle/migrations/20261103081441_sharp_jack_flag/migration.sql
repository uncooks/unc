CREATE TABLE "presented_artifact_failures" (
	"present_id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"error" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "presented_artifact_failures_expiry" ON "presented_artifact_failures" ("created_at");--> statement-breakpoint
ALTER TABLE "presented_artifact_failures" ADD CONSTRAINT "presented_artifact_failures_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "presented_artifact_failures" ADD CONSTRAINT "presented_artifact_failures_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;