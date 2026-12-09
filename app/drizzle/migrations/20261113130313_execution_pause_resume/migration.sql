CREATE TABLE "task_agent_pause_scopes" (
	"task_id" text,
	"pause_event_id" text NOT NULL,
	"resume_owner_id" text,
	CONSTRAINT "task_agent_pause_scopes_pkey" PRIMARY KEY("task_id","resume_owner_id")
);
--> statement-breakpoint
CREATE TABLE "task_agent_resume_owners" (
	"id" text PRIMARY KEY,
	"agent_id" integer NOT NULL,
	"task_id" text NOT NULL,
	"runtime_id" text NOT NULL,
	"mode" text NOT NULL,
	"state" text NOT NULL,
	"predecessor_execution_generation" integer NOT NULL,
	"predecessor_spawn_incarnation_id" text,
	"stop_effect_id" text,
	"stop_proven_at" timestamp with time zone,
	"stop_proof_id" text,
	"demand_at" timestamp with time zone DEFAULT now() NOT NULL,
	"demand_order_id" text NOT NULL,
	"accepted_launch" jsonb,
	"admitted_command_id" text,
	"admitted_at" timestamp with time zone,
	"successor_execution_generation" integer,
	"successor_spawn_incarnation_id" text,
	"launch_effect_id" text,
	"continue_notification_id" text NOT NULL,
	"continue_input_enqueued_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_agent_resume_owners_mode_check" CHECK ("mode" IN ('continue','rearm')),
	CONSTRAINT "task_agent_resume_owners_state_check" CHECK ("state" IN ('remembered','admitted','launching')),
	CONSTRAINT "task_agent_resume_owners_proof_pair_check" CHECK (("stop_proven_at" IS NULL) = ("stop_proof_id" IS NULL)),
	CONSTRAINT "task_agent_resume_owners_admission_check" CHECK (("state" = 'remembered' AND "admitted_at" IS NULL AND "admitted_command_id" IS NULL) OR ("state" IN ('admitted','launching') AND "admitted_at" IS NOT NULL AND "admitted_command_id" IS NOT NULL)),
	CONSTRAINT "task_agent_resume_owners_successor_check" CHECK ("state" <> 'launching' OR ("successor_execution_generation" IS NOT NULL AND "successor_spawn_incarnation_id" IS NOT NULL AND "launch_effect_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "task_pause_fork_cancellations" (
	"pause_event_id" text,
	"root_attempt_id" text,
	"attempt_id" text NOT NULL,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"wire_name" text NOT NULL,
	"reason" text DEFAULT 'cancelled: task paused' NOT NULL,
	"notification_id" text,
	"notice_enqueued_at" timestamp with time zone,
	CONSTRAINT "task_pause_fork_cancellations_pkey" PRIMARY KEY("pause_event_id","root_attempt_id"),
	CONSTRAINT "task_pause_fork_cancellations_reason_check" CHECK ("reason" = 'cancelled: task paused'),
	CONSTRAINT "task_pause_fork_cancellations_notice_pair_check" CHECK (("notification_id" IS NULL) = ("notice_enqueued_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "task_states" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_states" ADD COLUMN "paused_by" text;--> statement-breakpoint
CREATE INDEX "task_agent_pause_scopes_owner_idx" ON "task_agent_pause_scopes" ("resume_owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_agent_resume_owners_agent_uidx" ON "task_agent_resume_owners" ("agent_id");--> statement-breakpoint
CREATE INDEX "task_agent_resume_owners_task_idx" ON "task_agent_resume_owners" ("task_id");--> statement-breakpoint
CREATE INDEX "task_agent_resume_owners_admitted_runtime_idx" ON "task_agent_resume_owners" ("runtime_id","agent_id") WHERE "state" IN ('admitted','launching');--> statement-breakpoint
CREATE INDEX "task_pause_fork_cancellations_task_idx" ON "task_pause_fork_cancellations" ("task_id");--> statement-breakpoint
ALTER TABLE "task_agent_pause_scopes" ADD CONSTRAINT "task_agent_pause_scopes_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_agent_pause_scopes" ADD CONSTRAINT "task_agent_pause_scopes_pause_event_id_events_id_fkey" FOREIGN KEY ("pause_event_id") REFERENCES "events"("id");--> statement-breakpoint
ALTER TABLE "task_agent_pause_scopes" ADD CONSTRAINT "task_agent_pause_scopes_EbNDTmBslIpV_fkey" FOREIGN KEY ("resume_owner_id") REFERENCES "task_agent_resume_owners"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_agent_resume_owners" ADD CONSTRAINT "task_agent_resume_owners_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_agent_resume_owners" ADD CONSTRAINT "task_agent_resume_owners_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_agent_resume_owners" ADD CONSTRAINT "task_agent_resume_owners_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_pause_fork_cancellations" ADD CONSTRAINT "task_pause_fork_cancellations_pause_event_id_events_id_fkey" FOREIGN KEY ("pause_event_id") REFERENCES "events"("id");--> statement-breakpoint
ALTER TABLE "task_pause_fork_cancellations" ADD CONSTRAINT "task_pause_fork_cancellations_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_pause_fork_cancellations" ADD CONSTRAINT "task_pause_fork_cancellations_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_pause_pair_check" CHECK (("paused_at" IS NULL) = ("paused_by" IS NULL));--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_closed_unpaused_check" CHECK ("phase" <> 'closed' OR "paused_at" IS NULL);