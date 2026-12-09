ALTER TABLE "result_attempts" RENAME COLUMN "goal_review_notice_sent_at" TO "goal_review_notice_enqueued_at";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "error_coordinator_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "dispatch_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "sent_spawn_incarnation_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "initial_assignment_handed_off_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "unavailable_notice_enqueued_at" timestamp with time zone;