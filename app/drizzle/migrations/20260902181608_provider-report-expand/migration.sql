ALTER TABLE "integration_result_reports" ADD COLUMN "lifecycle_revision" integer;--> statement-breakpoint
ALTER TABLE "integration_result_reports" ADD COLUMN "provider_receipt" jsonb;--> statement-breakpoint
CREATE INDEX "integration_result_reports_pending_claim_idx" ON "integration_result_reports" ("next_attempt_at","created_at","id") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "integration_result_reports_expired_lease_idx" ON "integration_result_reports" ("lease_expires_at","id") WHERE "state" = 'leased' AND "provider_receipt" IS NULL;