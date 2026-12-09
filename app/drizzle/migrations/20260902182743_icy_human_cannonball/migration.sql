ALTER TABLE "inbound_provider_message_revisions" ADD COLUMN "frozen_task_cycle" integer;--> statement-breakpoint
ALTER TABLE "inbound_provider_message_revisions" ADD COLUMN "frozen_account_integration_id" text;--> statement-breakpoint
ALTER TABLE "inbound_provider_message_revisions" ADD COLUMN "frozen_integration_revision" integer;--> statement-breakpoint
ALTER TABLE "inbound_provider_message_revisions" ADD COLUMN "frozen_access_revision" integer;--> statement-breakpoint
ALTER TABLE "inbound_provider_message_revisions" ADD COLUMN "frozen_binding_revision" integer;--> statement-breakpoint
ALTER TABLE "inbound_provider_message_revisions" ADD COLUMN "frozen_source_ref_kind" text;--> statement-breakpoint
ALTER TABLE "inbound_provider_message_revisions" ADD COLUMN "frozen_source_ref_external_id" text;