CREATE TABLE "fork_spawn_attempts" (
	"attempt_id" text PRIMARY KEY,
	"root_attempt_id" text NOT NULL,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"runtime_id" text NOT NULL,
	"generation" integer NOT NULL,
	"incarnation" text NOT NULL,
	"repo_expiries" jsonb NOT NULL,
	"reissued" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source_session_id" text NOT NULL,
	"source_agent_id" integer NOT NULL,
	"capture_id" text,
	"runtime_command_id" text NOT NULL,
	"state" text NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	CONSTRAINT "fork_spawn_attempts_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "spawn_credential_witnesses" (
	"command_id" text PRIMARY KEY,
	"root_command_id" text NOT NULL,
	"effect_id" text NOT NULL,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"runtime_id" text NOT NULL,
	"generation" integer NOT NULL,
	"incarnation" text NOT NULL,
	"repo_expiries" jsonb NOT NULL,
	"reissued" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "manager_first_start_attempts" ADD COLUMN "credential_reissued_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "fork_spawn_attempts_owner_uidx" ON "fork_spawn_attempts" ("agent_id","generation","incarnation");--> statement-breakpoint
CREATE INDEX "fork_spawn_attempts_due_idx" ON "fork_spawn_attempts" ("due_at") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "fork_spawn_attempts_claim_idx" ON "fork_spawn_attempts" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "spawn_credential_witnesses_owner_uidx" ON "spawn_credential_witnesses" ("agent_id","generation","incarnation");--> statement-breakpoint
ALTER TABLE "fork_spawn_attempts" ADD CONSTRAINT "fork_spawn_attempts_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "fork_spawn_attempts" ADD CONSTRAINT "fork_spawn_attempts_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "spawn_credential_witnesses" ADD CONSTRAINT "spawn_credential_witnesses_effect_id_task_effects_id_fkey" FOREIGN KEY ("effect_id") REFERENCES "task_effects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "spawn_credential_witnesses" ADD CONSTRAINT "spawn_credential_witnesses_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "spawn_credential_witnesses" ADD CONSTRAINT "spawn_credential_witnesses_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;