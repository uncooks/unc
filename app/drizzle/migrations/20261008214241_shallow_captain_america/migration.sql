DROP TABLE "scheduler_pass_cursors";--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "usage_probe_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "usage_probe_task_id" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "usage_probe_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "runtimes_usage_probe_due_idx" ON "runtimes" ("usage_probe_due_at") WHERE "usage_probe_due_at" IS NOT NULL;