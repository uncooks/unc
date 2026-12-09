ALTER TABLE "outbound_external_messages" ADD COLUMN "retention_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "retention_claim_token" text;--> statement-breakpoint
ALTER TABLE "outbound_external_messages" ADD COLUMN "retention_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "privacy_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "privacy_claim_token" text;--> statement-breakpoint
ALTER TABLE "slack_pending_dm_decisions" ADD COLUMN "privacy_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_ref_audit_facts" ADD COLUMN "identity_prune_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_ref_audit_facts" ADD COLUMN "identity_prune_claim_token" text;--> statement-breakpoint
ALTER TABLE "task_external_ref_audit_facts" ADD COLUMN "identity_prune_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "retention_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "retention_claim_token" text;--> statement-breakpoint
ALTER TABLE "task_external_refs" ADD COLUMN "retention_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "task_data_retention_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "task_data_retention_claim_token" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "task_data_retention_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "conversation_retention_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "conversation_retention_claim_token" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "conversation_retention_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "unc_breakout_repair_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "unc_breakout_repair_claim_token" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "unc_breakout_repair_claim_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "integration_action_receipts_task_id_idx" ON "integration_action_receipts" ("task_id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbound_external_messages_retention_due_at_idx" ON "outbound_external_messages" ("retention_due_at","id") WHERE "retention_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbound_external_messages_retention_claim_idx" ON "outbound_external_messages" ("retention_claim_until") WHERE "retention_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_snapshot_source_task_id_idx" ON "result_items" ("snapshot_source_task_id") WHERE "snapshot_source_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_artifact_task_id_idx" ON "result_items" ("artifact_task_id") WHERE "artifact_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_items_direct_task_id_idx" ON "result_items" ("direct_task_id") WHERE "direct_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "slack_pending_dm_decisions_privacy_due_at_idx" ON "slack_pending_dm_decisions" ("privacy_due_at","id") WHERE "privacy_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "slack_pending_dm_decisions_privacy_claim_idx" ON "slack_pending_dm_decisions" ("privacy_claim_until") WHERE "privacy_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_external_ref_audit_facts_identity_prune_due_at_idx" ON "task_external_ref_audit_facts" ("identity_prune_due_at","id") WHERE "identity_prune_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_external_ref_audit_facts_identity_prune_claim_idx" ON "task_external_ref_audit_facts" ("identity_prune_claim_until") WHERE "identity_prune_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_external_refs_retention_due_at_idx" ON "task_external_refs" ("retention_due_at","id") WHERE "retention_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_external_refs_retention_claim_idx" ON "task_external_refs" ("retention_claim_until") WHERE "retention_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_task_data_retention_due_at_idx" ON "tasks" ("task_data_retention_due_at","id") WHERE "task_data_retention_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_task_data_retention_claim_idx" ON "tasks" ("task_data_retention_claim_until") WHERE "task_data_retention_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_conversation_retention_due_at_idx" ON "tasks" ("conversation_retention_due_at","id") WHERE "conversation_retention_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_conversation_retention_claim_idx" ON "tasks" ("conversation_retention_claim_until") WHERE "conversation_retention_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_unc_breakout_repair_due_at_idx" ON "tasks" ("unc_breakout_repair_due_at","id") WHERE "unc_breakout_repair_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_unc_breakout_repair_claim_idx" ON "tasks" ("unc_breakout_repair_claim_until") WHERE "unc_breakout_repair_claim_until" IS NOT NULL;