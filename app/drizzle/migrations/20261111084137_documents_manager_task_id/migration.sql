ALTER TABLE "documents" ADD COLUMN "manager_task_id" text;--> statement-breakpoint
CREATE INDEX "documents_manager_task_id_idx" ON "documents" ("manager_task_id");--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_manager_task_id_tasks_id_fkey" FOREIGN KEY ("manager_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;