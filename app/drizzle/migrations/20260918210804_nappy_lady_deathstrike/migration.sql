UPDATE "inbound_provider_messages" AS "message"
SET "delivered_at" = "receipt"."delivered_at"
FROM "task_input_receipts" AS "receipt"
WHERE "receipt"."source_kind" = 'provider_conversation'
  AND "receipt"."command_id" = "message"."marker_event_id"
  AND "receipt"."status" = 'delivered'
  AND "receipt"."delivered_at" IS NOT NULL
  AND "message"."delivered_at" IS NULL;--> statement-breakpoint
ALTER TABLE "slack_inbound_delivery_repairs" DROP CONSTRAINT "slack_inbound_delivery_repairs_C3qMmQRm5GYJ_fkey";--> statement-breakpoint
ALTER TABLE "task_input_repair_dispositions" DROP CONSTRAINT "task_input_repair_dispositions_96iimHUj6EOf_fkey";--> statement-breakpoint
DROP TABLE "slack_inbound_delivery_repairs";--> statement-breakpoint
DROP TABLE "task_input_receipts";--> statement-breakpoint
DROP TABLE "task_input_repair_dispositions";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "coalesced_sources";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "source_claim_token";--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" DROP COLUMN "source_claimed_at";