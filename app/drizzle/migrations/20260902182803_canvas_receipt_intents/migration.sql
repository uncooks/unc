ALTER TABLE "integration_action_receipt_steps" ADD COLUMN "logical_intent" jsonb;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "merge_plan" jsonb;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "prepared_payload" jsonb;