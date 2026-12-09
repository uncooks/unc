CREATE TABLE "analytics_archived_dreams" (
	"event_id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "analytics_archived_dreams_task_created_idx" ON "analytics_archived_dreams" ("task_id","created_at");--> statement-breakpoint
ALTER TABLE "analytics_archived_dreams" ADD CONSTRAINT "analytics_archived_dreams_SOt09vNCCvMD_fkey" FOREIGN KEY ("task_id") REFERENCES "analytics_archived_tasks"("task_id") ON DELETE CASCADE;