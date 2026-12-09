ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "terminal_cycle" integer;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "slack_card_attempt_id" text;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "slack_card_message_ts" text;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "slack_card_settled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_event_notices" ADD COLUMN "entity" jsonb;--> statement-breakpoint
ALTER TABLE "slack_event_notices" DROP CONSTRAINT "slack_event_notices_operation_check", ADD CONSTRAINT "slack_event_notices_operation_check" CHECK ("operation" IN ('post', 'update', 'ephemeral', 'delete')
        AND ("operation" = 'ephemeral') = ("target_external_user_id" IS NOT NULL)
        AND ("operation" <> 'ephemeral' OR ("target_external_message_id" IS NULL AND "external_message_id" IS NULL)));