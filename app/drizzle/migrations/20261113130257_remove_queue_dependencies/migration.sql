ALTER TABLE "task_scheduler_claims" DROP CONSTRAINT "task_scheduler_claims_project_queue_fkey";--> statement-breakpoint
ALTER TABLE "tasks" DROP CONSTRAINT "tasks_queue_id_fkey";--> statement-breakpoint
DROP INDEX "tasks_queue_scheduler_dispatch_idx";--> statement-breakpoint
DROP INDEX "tasks_queue_runtime_dispatch_idx";