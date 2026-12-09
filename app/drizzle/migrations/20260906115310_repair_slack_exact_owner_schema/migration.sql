CREATE TABLE "slack_inbound_delivery_repairs" (
	"task_input_receipt_id" text PRIMARY KEY,
	"accepted_event_id" text,
	"delivery_attempt_id" text,
	"execution_generation" integer,
	"spawn_incarnation_id" text,
	"working_notification_card_change_seq" bigint,
	"question_reconciled_at" timestamp with time zone,
	"notification_reconciled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_inbound_delivery_repairs_delivery_shape_check" CHECK (("delivery_attempt_id" IS NULL AND "execution_generation" IS NULL AND "spawn_incarnation_id" IS NULL) OR ("delivery_attempt_id" IS NOT NULL AND "execution_generation" IS NOT NULL AND "spawn_incarnation_id" IS NOT NULL)),
	CONSTRAINT "slack_inbound_delivery_repairs_notification_shape_check" CHECK ("working_notification_card_change_seq" IS NULL OR "working_notification_card_change_seq" > 0)
);
--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_card_change_seq" bigint;--> statement-breakpoint
ALTER TABLE "slack_task_notifications" ADD COLUMN "source_card_change_seq" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_inbound_delivery_repairs_accepted_event_uidx" ON "slack_inbound_delivery_repairs" ("accepted_event_id") WHERE "accepted_event_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_inbound_delivery_repairs_attempt_uidx" ON "slack_inbound_delivery_repairs" ("delivery_attempt_id") WHERE "delivery_attempt_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "slack_inbound_delivery_repairs_due_idx" ON "slack_inbound_delivery_repairs" ("created_at","task_input_receipt_id") WHERE "question_reconciled_at" IS NULL OR ("working_notification_card_change_seq" IS NOT NULL AND "notification_reconciled_at" IS NULL);--> statement-breakpoint
ALTER TABLE "slack_inbound_delivery_repairs" ADD CONSTRAINT "slack_inbound_delivery_repairs_C3qMmQRm5GYJ_fkey" FOREIGN KEY ("task_input_receipt_id") REFERENCES "task_input_receipts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_inbound_delivery_repairs" ADD CONSTRAINT "slack_inbound_delivery_repairs_accepted_event_id_events_id_fkey" FOREIGN KEY ("accepted_event_id") REFERENCES "events"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" DROP CONSTRAINT "inbound_provider_messages_queue_feedback_check", ADD CONSTRAINT "inbound_provider_messages_queue_feedback_check" CHECK ("queue_feedback_state" IS NULL OR (
        "queue_feedback_state" IN ('pending', 'queued', 'not_needed', 'cancelled')
        AND (
          "queue_feedback_state" NOT IN ('pending', 'queued')
          OR ("queue_feedback_card_change_seq" IS NOT NULL AND "queue_feedback_card_change_seq" > 0)
          OR ("queue_feedback_task_cycle" IS NOT NULL AND "queue_feedback_task_revision" IS NOT NULL)
        )
      ));--> statement-breakpoint
ALTER TABLE "slack_task_notifications" DROP CONSTRAINT "slack_task_notifications_source_fence_check", ADD CONSTRAINT "slack_task_notifications_source_fence_check" CHECK ((("source_task_cycle" IS NULL AND "source_task_revision" IS NULL) OR ("source_task_cycle" > 0 AND "source_task_revision" > 0)) AND ("source_card_change_seq" IS NULL OR "source_card_change_seq" > 0));--> statement-breakpoint
ALTER TABLE "task_input_receipts" DROP CONSTRAINT "task_input_receipts_refusal_reason_check", ADD CONSTRAINT "task_input_receipts_refusal_reason_check" CHECK ("refusal_reason" IS NULL OR "refusal_reason" IN ('receipt_intent_mismatch', 'unauthorized_source', 'malformed_candidate', 'cancelled', 'stale_source', 'owner_replaced'));--> statement-breakpoint
ALTER TABLE "task_input_repair_dispositions" DROP CONSTRAINT "task_input_repair_dispositions_reason_check", ADD CONSTRAINT "task_input_repair_dispositions_reason_check" CHECK ("reason" IN ('receipt_intent_mismatch', 'unauthorized_source', 'malformed_candidate', 'cancelled', 'stale_source', 'owner_replaced'));