ALTER TABLE "agents" ADD COLUMN "runtime_observed_state" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "runtime_observed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "runtime_observed_spawn_incarnation_id" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "runtime_observed_turn_epoch" bigint;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_state" text;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_task_cycle" integer;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_task_revision" integer;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_decided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "delivered_execution_generation" integer;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "delivered_spawn_incarnation_id" text;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "delivery_attempt_id" text;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "idle_observed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "delivery_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "content_hash" text;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "hold_reason" text;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "hold_execution_generation" integer;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "hold_spawn_incarnation_id" text;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "source_claim_token" text;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "source_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "dispatch_priority" text;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "interrupt_first";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "interrupt_dispatched";--> statement-breakpoint
CREATE INDEX "inbound_provider_messages_queue_feedback_pending_idx" ON "inbound_provider_messages" ("created_at","id") WHERE queue_feedback_state = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "pending_agent_inputs_delivery_attempt_uidx" ON "pending_agent_inputs" ("delivery_attempt_id") WHERE "delivery_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_target_delivered_idx" ON "pending_agent_inputs" ("target_agent_id") WHERE "delivered_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "pending_agent_inputs_content_hash_uidx" ON "pending_agent_inputs" ("target_agent_id","execution_generation","content_hash") WHERE "content_hash" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD CONSTRAINT "inbound_provider_messages_queue_feedback_check" CHECK ("queue_feedback_state" IS NULL OR (
        "queue_feedback_state" IN ('pending', 'queued', 'not_needed', 'cancelled')
        AND (
          "queue_feedback_state" NOT IN ('pending', 'queued')
          OR ("queue_feedback_task_cycle" IS NOT NULL AND "queue_feedback_task_revision" IS NOT NULL)
        )
      ));--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD CONSTRAINT "pending_agent_inputs_delivery_shape_check" CHECK (("delivered_at" IS NULL AND "delivered_execution_generation" IS NULL AND "delivered_spawn_incarnation_id" IS NULL AND "delivery_attempt_id" IS NULL) OR ("delivered_at" IS NOT NULL AND "delivered_execution_generation" IS NOT NULL AND "delivered_spawn_incarnation_id" IS NOT NULL AND "delivery_attempt_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD CONSTRAINT "pending_agent_inputs_idle_observation_check" CHECK ("idle_observed_at" IS NULL OR "delivered_at" IS NOT NULL);