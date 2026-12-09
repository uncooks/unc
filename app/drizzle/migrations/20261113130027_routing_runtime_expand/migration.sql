ALTER TABLE "project_integrations" DROP CONSTRAINT "project_integrations_project_queue_fkey";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" DROP CONSTRAINT "project_loop_revisions_queue_id_queues_id_fkey";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" DROP CONSTRAINT "project_loop_revisions_create_setup_check";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" DROP CONSTRAINT "project_loop_revisions_runtime_routing_check";--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "runtime_id" text;--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ADD COLUMN "runtime_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "auto_start_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_integrations" ALTER COLUMN "queue_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_auto_start_requested_idx" ON "tasks" ("auto_start_requested_at","id") WHERE "auto_start_requested_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD CONSTRAINT "project_integrations_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ADD CONSTRAINT "project_loop_revisions_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE SET NULL;