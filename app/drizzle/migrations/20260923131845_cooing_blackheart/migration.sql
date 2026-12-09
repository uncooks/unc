ALTER TABLE "agents" ADD COLUMN "validator_recycle_disposition" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "automatic_reverification_cutoff_validation_number" integer;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD COLUMN "cancellation_command_id" text;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD COLUMN "cancellation_request_hash" char(64);--> statement-breakpoint
CREATE UNIQUE INDEX "validation_rounds_task_cancellation_command_uidx" ON "validation_rounds" ("task_id","cancellation_command_id") WHERE "cancellation_command_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_validator_recycle_disposition_check" CHECK ("validator_recycle_disposition" IS NULL OR "validator_recycle_disposition" IN ('park', 'purge'));--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_validator_recycle_disposition_owner_check" CHECK ("validator_recycle_token" IS NOT NULL OR "validator_recycle_disposition" IS NULL);--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD CONSTRAINT "validation_rounds_cancellation_command_shape_check" CHECK (num_nonnulls("cancellation_command_id", "cancellation_request_hash") IN (0, 2));--> statement-breakpoint
ALTER TABLE "validation_findings" DROP CONSTRAINT "validation_findings_closed_reason_check", ADD CONSTRAINT "validation_findings_closed_reason_check" CHECK ("closed_reason" IS NULL OR "closed_reason" IN ('resolved', 'superseded', 'overruled', 'budget_exhausted', 'accepted', 'cancelled'));