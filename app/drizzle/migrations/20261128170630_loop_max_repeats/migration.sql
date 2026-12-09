ALTER TABLE "integration_inbox_deliveries" ADD COLUMN "repeat_counted_task_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "loop_repeat_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_repeat_counted_task_idx" ON "integration_inbox_deliveries" ("repeat_counted_task_id") WHERE "repeat_counted_task_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_inbox_deliveries_K6vjZoVIOzUs_fkey" FOREIGN KEY ("repeat_counted_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;