ALTER TABLE "pending_agent_inputs" DROP CONSTRAINT "pending_agent_inputs_worker_agent_id_agents_id_fkey";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP CONSTRAINT "pending_agent_inputs_flush_lease_pair_check";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP CONSTRAINT "pending_agent_inputs_delivery_shape_check";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP CONSTRAINT "pending_agent_inputs_prepared_command_shape_check";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP CONSTRAINT "pending_agent_inputs_idle_observation_check";--> statement-breakpoint
DROP INDEX "pending_agent_inputs_dedup_idx";--> statement-breakpoint
DROP INDEX "pending_agent_inputs_target_delivered_idx";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "worker_agent_id";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "execution_generation";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "flush_lease_token";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "flush_lease_expires_at";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "delivered_at";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "delivered_execution_generation";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "delivered_spawn_incarnation_id";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "runtime_delivery_id";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "prepared_execution_generation";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "prepared_spawn_incarnation_id";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "prepared_turn_epoch";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "prepared_command_hash";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "idle_observed_at";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "delivery_attempts";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "hold_reason";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "hold_execution_generation";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "hold_spawn_incarnation_id";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "dispatch_priority";