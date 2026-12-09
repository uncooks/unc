ALTER TABLE "integration_action_receipt_steps" ADD COLUMN "logical_step_key" char(64);--> statement-breakpoint
ALTER TABLE "integration_action_receipt_steps" ADD COLUMN "dispatch_token" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipt_steps" ADD COLUMN "dispatch_claim_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "integration_action_receipt_steps" ADD CONSTRAINT "integration_action_receipt_steps_logical_uidx" UNIQUE("receipt_id","logical_step_key");