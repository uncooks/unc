ALTER TABLE "project_integrations" DROP COLUMN "queue_id";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ALTER COLUMN "runtime_routing" SET DEFAULT 'runtime';--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ADD CONSTRAINT "project_loop_revisions_create_setup_check" CHECK ("action" = 'follow_up' OR ("workflow_id" IS NOT NULL AND "run_as_user_id" IS NOT NULL AND "workflow_kind" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "project_loop_revisions" ADD CONSTRAINT "project_loop_revisions_runtime_routing_check" CHECK ("runtime_routing" IN ('runtime', 'initiator'));