ALTER TABLE "integration_action_receipts" ADD COLUMN "integration_entity_id" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "document_binding_id" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "lifecycle_revision" integer;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "binding_revision" integer;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_entity_fkey" FOREIGN KEY ("account_id","account_integration_id","integration_entity_id") REFERENCES "integration_entities"("account_id","account_integration_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_document_binding_fkey" FOREIGN KEY ("project_id","document_binding_id") REFERENCES "document_bindings"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_target_fence_check" CHECK (("integration_entity_id" IS NULL AND "document_binding_id" IS NULL AND "lifecycle_revision" IS NULL AND "binding_revision" IS NULL)
        OR ("integration_entity_id" IS NOT NULL AND "document_binding_id" IS NOT NULL AND "lifecycle_revision" >= 0 AND "binding_revision" >= 0));