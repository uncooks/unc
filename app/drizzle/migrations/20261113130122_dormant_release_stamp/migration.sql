ALTER TABLE "tasks" RENAME COLUMN "queue_released_at" TO "dormant_released_at";--> statement-breakpoint
DROP INDEX "tasks_scheduler_queue_release_candidates_idx";--> statement-breakpoint
CREATE INDEX "tasks_scheduler_queue_release_candidates_idx" ON "tasks" ("id","queue_id") WHERE "dormant_released_at" IS NULL AND "queue_id" IS NOT NULL;