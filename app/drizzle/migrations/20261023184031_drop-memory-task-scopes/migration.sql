ALTER TABLE "memories" DROP CONSTRAINT "memories_task_id_tasks_id_fkey";--> statement-breakpoint
DROP INDEX "memories_task_id_idx";--> statement-breakpoint
ALTER TABLE "memories" DROP COLUMN "task_id";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "goal_drop_pending_at";