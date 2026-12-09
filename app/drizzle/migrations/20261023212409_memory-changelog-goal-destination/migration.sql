ALTER TABLE "memory_changelog" ADD COLUMN "staged_goal_task_id" text;--> statement-breakpoint
CREATE INDEX "memory_changelog_staged_goal_idx" ON "memory_changelog" ("staged_goal_task_id","seq");