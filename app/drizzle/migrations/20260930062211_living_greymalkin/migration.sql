ALTER TABLE "pending_agent_inputs" DROP CONSTRAINT "pending_agent_inputs_dormant_wake_event_fkey";--> statement-breakpoint
DROP INDEX "pending_agent_inputs_dormant_wake_idx";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "dormant_wake_event_id";