ALTER TABLE "task_initial_assignment_intents" ADD COLUMN "consumed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "replacement_source_attempt_id" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "carried_to_task_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_replacement_source_attempt_uidx" ON "tasks" ("project_id","replacement_source_attempt_id") WHERE "replacement_source_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "validation_findings_carried_to_task_idx" ON "validation_findings" ("carried_to_task_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_replacement_source_attempt_fkey" FOREIGN KEY ("project_id","replacement_source_attempt_id") REFERENCES "result_attempts"("project_id","id");--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_carried_to_task_id_tasks_id_fkey" FOREIGN KEY ("carried_to_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;