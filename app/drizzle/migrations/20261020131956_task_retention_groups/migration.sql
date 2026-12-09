ALTER TABLE "task_retention_claims" ADD COLUMN "lease_owner_task_id" text;--> statement-breakpoint
CREATE INDEX "result_items_accepted_result_id_idx" ON "result_items" ("accepted_result_id");--> statement-breakpoint
CREATE INDEX "result_reviews_task_id_idx" ON "result_reviews" ("task_id");--> statement-breakpoint
CREATE INDEX "task_retention_claims_lease_owner_idx" ON "task_retention_claims" ("lease_owner_task_id");--> statement-breakpoint
ALTER TABLE "task_retention_claims" ADD CONSTRAINT "task_retention_claims_lease_owner_task_id_tasks_id_fkey" FOREIGN KEY ("lease_owner_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;