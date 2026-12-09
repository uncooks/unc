CREATE TABLE "task_followup_cycle_owners" (
	"task_id" text,
	"cycle" integer,
	"agent_id" integer NOT NULL,
	"execution_generation" integer NOT NULL,
	"branch_name" text NOT NULL,
	"closed_transition_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_followup_cycle_owners_pkey" PRIMARY KEY("task_id","cycle"),
	CONSTRAINT "task_followup_cycle_owners_cycle_check" CHECK ("cycle" > 1),
	CONSTRAINT "task_followup_cycle_owners_generation_check" CHECK ("execution_generation" >= 0)
);
--> statement-breakpoint
CREATE TABLE "task_input_receipts" (
	"id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"project_id" text NOT NULL,
	"cycle" integer NOT NULL,
	"source_kind" text NOT NULL,
	"actor_id" text NOT NULL,
	"command_id" text NOT NULL,
	"payload_hash" char(64) NOT NULL,
	"event_id" text NOT NULL CONSTRAINT "task_input_receipts_event_uidx" UNIQUE,
	"todo_id" text,
	"pending_input_id" text CONSTRAINT "task_input_receipts_pending_input_uidx" UNIQUE,
	"intent" text NOT NULL,
	"status" text NOT NULL,
	"delivery_lease_token" text,
	"delivery_lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "task_input_receipts_source_command_uidx" UNIQUE("source_kind","command_id"),
	CONSTRAINT "task_input_receipts_cycle_check" CHECK ("cycle" >= 1),
	CONSTRAINT "task_input_receipts_source_kind_check" CHECK ("source_kind" IN ('composer', 'git_webhook_comment')),
	CONSTRAINT "task_input_receipts_intent_check" CHECK ("intent" IN ('current_cycle', 'closed_success_followup')),
	CONSTRAINT "task_input_receipts_status_check" CHECK ("status" IN ('queued', 'delivered')),
	CONSTRAINT "task_input_receipts_completion_check" CHECK (("status" = 'delivered') = ("delivered_at" IS NOT NULL)),
	CONSTRAINT "task_input_receipts_lease_check" CHECK (("delivery_lease_token" IS NULL) = ("delivery_lease_expires_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "runtime_delivery_id" text;--> statement-breakpoint
CREATE INDEX "task_followup_cycle_owners_agent_idx" ON "task_followup_cycle_owners" ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_input_receipts_todo_uidx" ON "task_input_receipts" ("todo_id") WHERE "todo_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_input_receipts_task_cycle_idx" ON "task_input_receipts" ("task_id","cycle");--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ADD CONSTRAINT "task_followup_cycle_owners_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ADD CONSTRAINT "task_followup_cycle_owners_9UgxY32u589o_fkey" FOREIGN KEY ("closed_transition_id") REFERENCES "task_transitions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ADD CONSTRAINT "task_followup_cycle_owners_task_agent_fkey" FOREIGN KEY ("task_id","agent_id") REFERENCES "agents"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_input_receipts" ADD CONSTRAINT "task_input_receipts_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_input_receipts" ADD CONSTRAINT "task_input_receipts_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_input_receipts" ADD CONSTRAINT "task_input_receipts_event_id_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id");--> statement-breakpoint
ALTER TABLE "task_input_receipts" ADD CONSTRAINT "task_input_receipts_todo_id_todos_id_fkey" FOREIGN KEY ("todo_id") REFERENCES "todos"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_input_receipts" ADD CONSTRAINT "task_input_receipts_I63ZOUWbfgQp_fkey" FOREIGN KEY ("pending_input_id") REFERENCES "pending_agent_inputs"("id") ON DELETE SET NULL;