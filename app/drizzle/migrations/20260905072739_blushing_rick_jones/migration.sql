CREATE TABLE "task_dormant_wake_receipts" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"authority_kind" text NOT NULL,
	"authority_event_id" text NOT NULL,
	"pending_input_id" text NOT NULL CONSTRAINT "task_dormant_wake_receipts_pending_input_uidx" UNIQUE,
	"dormant_event_id" text NOT NULL,
	"coordinator_agent_id" integer NOT NULL,
	"coordinator_execution_generation" integer NOT NULL,
	"coordinator_spawn_incarnation_id" text,
	"target_agent_id" integer NOT NULL,
	"target_execution_generation" integer NOT NULL,
	"target_spawn_incarnation_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_dormant_wake_receipts_task_authority_uidx" UNIQUE("task_id","authority_event_id"),
	CONSTRAINT "task_dormant_wake_receipts_kind_check" CHECK ("authority_kind" IN ('member_action', 'provider_message')),
	CONSTRAINT "task_dormant_wake_receipts_generation_check" CHECK ("coordinator_execution_generation" >= 0 AND "target_execution_generation" >= 0)
);
--> statement-breakpoint
ALTER TABLE "task_dormant_wake_receipts" ADD CONSTRAINT "task_dormant_wake_receipts_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_dormant_wake_receipts" ADD CONSTRAINT "task_dormant_wake_receipts_authority_event_id_events_id_fkey" FOREIGN KEY ("authority_event_id") REFERENCES "events"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_dormant_wake_receipts" ADD CONSTRAINT "task_dormant_wake_receipts_episode_fkey" FOREIGN KEY ("task_id","dormant_event_id") REFERENCES "events"("lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "task_dormant_wake_receipts" ADD CONSTRAINT "task_dormant_wake_receipts_coordinator_fkey" FOREIGN KEY ("task_id","coordinator_agent_id") REFERENCES "agents"("task_id","id");--> statement-breakpoint
ALTER TABLE "task_dormant_wake_receipts" ADD CONSTRAINT "task_dormant_wake_receipts_target_fkey" FOREIGN KEY ("task_id","target_agent_id") REFERENCES "agents"("task_id","id");