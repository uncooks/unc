ALTER TABLE "forge_self_operations" ADD COLUMN "task_id" text;--> statement-breakpoint
ALTER TABLE "forge_self_operations" ADD COLUMN "owner_key" text;--> statement-breakpoint
ALTER TABLE "forge_self_operations" ADD COLUMN "pr_evidence" jsonb;--> statement-breakpoint
DROP INDEX "forge_self_operations_expiry_idx";--> statement-breakpoint
CREATE INDEX "forge_self_operations_expiry_idx" ON "forge_self_operations" ("created_at","id") WHERE "push_request_id" IS NULL AND "task_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "forge_self_operations_task_owner_idx" ON "forge_self_operations" ("task_id","kind","owner_key") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "forge_self_operations_task_repo_idx" ON "forge_self_operations" ("provider","host","repo_id","kind","target") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "forge_self_operations" ADD CONSTRAINT "forge_self_operations_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;