DROP TABLE "queues";--> statement-breakpoint
DROP TABLE "task_scheduler_claims";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" DROP COLUMN "queue_id";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "queue_id";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "queued_at";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "queue_position";