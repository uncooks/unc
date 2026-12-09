ALTER TABLE "agents" ADD COLUMN "process_unconfirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "process_unconfirmed_incarnation_id" text;--> statement-breakpoint
ALTER TABLE "fork_spawn_attempts" ADD COLUMN "demand_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "fork_spawn_attempts" ADD COLUMN "demand_order_id" text;--> statement-breakpoint
ALTER TABLE "fork_spawn_attempts" ADD COLUMN "batch_id" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "max_agents" integer;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "demand_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "demand_order_id" text;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "capacity_waiting_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "capacity_waited_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "agents_process_unconfirmed_runtime_idx" ON "agents" ("runtime_id") WHERE "process_unconfirmed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "fork_spawn_attempts_waiting_runtime_idx" ON "fork_spawn_attempts" ("runtime_id","created_at","attempt_id") WHERE "state" = 'waiting_slot';--> statement-breakpoint
CREATE INDEX "task_effects_runtime_start_demand_idx" ON "task_effects" ("runtime_id","demand_at","id") WHERE "effect_kind" IN ('runtime_spawn', 'runtime_wake') AND "state" IN ('pending', 'leased', 'ambiguous');--> statement-breakpoint
ALTER TABLE "runtimes" ADD CONSTRAINT "runtimes_max_agents_check" CHECK ("max_agents" IS NULL OR "max_agents" BETWEEN 1 AND 128);