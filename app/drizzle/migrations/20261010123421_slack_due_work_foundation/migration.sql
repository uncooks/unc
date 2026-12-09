CREATE TABLE "document_sync_drains" (
	"document_id" text PRIMARY KEY,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	CONSTRAINT "document_sync_drains_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "roster_scan_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "roster_claim_token" text;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "roster_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "teardown_claim_token" text;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "teardown_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "slack_claim_token" text;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "slack_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_claim_token" text;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "queue_feedback_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "ack_claim_token" text;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "ack_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "ack_desired_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "obligation_repair_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "obligation_claim_token" text;--> statement-breakpoint
ALTER TABLE "inbound_provider_messages" ADD COLUMN "obligation_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "reconcile_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "reconcile_claim_token" text;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "reconcile_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "teardown_claim_token" text;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "teardown_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "activation_claim_token" text;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "activation_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "picker_claim_token" text;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "picker_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "status_refresh_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "status_claim_token" text;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "status_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "status_desired_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "account_integrations_roster_scan_due_at_idx" ON "account_integrations" ("roster_scan_due_at","id") WHERE "roster_scan_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "account_integrations_roster_claim_until_idx" ON "account_integrations" ("roster_claim_until","id") WHERE "roster_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "account_integrations_teardown_claim_until_idx" ON "account_integrations" ("teardown_claim_until","id") WHERE "teardown_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "account_integrations_teardown_due_idx" ON "account_integrations" ("teardown_next_attempt_at","id") WHERE "teardown_next_attempt_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "dev_task_terminal_notifications_slack_claim_until_idx" ON "dev_task_terminal_notifications" ("slack_claim_until","id") WHERE "slack_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "dev_task_terminal_notifications_slack_due_idx" ON "dev_task_terminal_notifications" ("slack_next_attempt_at","id") WHERE "slack_next_attempt_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "document_sync_drains_due_idx" ON "document_sync_drains" ("due_at","document_id") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "document_sync_drains_claim_until_idx" ON "document_sync_drains" ("claim_until","document_id") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "external_identity_claims_retention_idx" ON "external_identity_claims" (coalesce("consumed_at", "expires_at"));--> statement-breakpoint
CREATE INDEX "inbound_provider_messages_queue_feedback_due_at_idx" ON "inbound_provider_messages" ("queue_feedback_due_at","id") WHERE "queue_feedback_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "inbound_provider_messages_queue_feedback_claim_until_idx" ON "inbound_provider_messages" ("queue_feedback_claim_until","id") WHERE "queue_feedback_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "inbound_provider_messages_ack_claim_until_idx" ON "inbound_provider_messages" ("ack_claim_until","id") WHERE "ack_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "inbound_provider_messages_obligation_repair_at_idx" ON "inbound_provider_messages" ("obligation_repair_at","id") WHERE "obligation_repair_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "inbound_provider_messages_obligation_claim_until_idx" ON "inbound_provider_messages" ("obligation_claim_until","id") WHERE "obligation_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbound_external_messages_reconcile_due_at_idx" ON "outbound_external_messages" ("reconcile_due_at","id") WHERE "reconcile_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbound_external_messages_reconcile_claim_until_idx" ON "outbound_external_messages" ("reconcile_claim_until","id") WHERE "reconcile_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_integrations_teardown_claim_until_idx" ON "project_integrations" ("teardown_claim_until","id") WHERE "teardown_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_integrations_teardown_due_idx" ON "project_integrations" ("teardown_next_attempt_at","id") WHERE "teardown_next_attempt_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "slack_pending_dm_decisions_activation_claim_until_idx" ON "slack_pending_dm_decisions" ("activation_claim_until","id") WHERE "activation_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "slack_pending_dm_decisions_picker_claim_until_idx" ON "slack_pending_dm_decisions" ("picker_claim_until","id") WHERE "picker_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_external_refs_status_refresh_at_idx" ON "task_external_refs" ("status_refresh_at","id") WHERE "status_refresh_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_external_refs_status_claim_until_idx" ON "task_external_refs" ("status_claim_until","id") WHERE "status_claim_until" IS NOT NULL;