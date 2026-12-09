ALTER TABLE "plans" ADD COLUMN "is_current" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "task_active" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "plans_current_idx" ON "plans" ("task_id") WHERE "is_current";--> statement-breakpoint
CREATE UNIQUE INDEX "validations_task_active_idx" ON "validations" ("task_id","kind") WHERE "task_active";--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_task_active_running_check" CHECK (NOT "task_active" OR "status" = 'running');