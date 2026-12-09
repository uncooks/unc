ALTER TABLE "integration_entities" DROP CONSTRAINT "integration_entities_account_integration_fkey";--> statement-breakpoint
ALTER TABLE "integration_entities" DROP CONSTRAINT "integration_entities_account_integration_id_uidx";--> statement-breakpoint
ALTER TABLE "integration_action_receipts" DROP COLUMN "canvas_id";--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ALTER COLUMN "target_kind" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_entities" ALTER COLUMN "provider_scope_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_entities" ALTER COLUMN "account_integration_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_entities" ADD CONSTRAINT "integration_entities_scope_key_uidx" UNIQUE("provider_scope_id","entity_kind","external_id");--> statement-breakpoint
ALTER TABLE "integration_entities" ADD CONSTRAINT "integration_entities_scope_id_uidx" UNIQUE("provider_scope_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_bindings_owned_document_uidx" ON "document_bindings" ("document_id") WHERE "origin" = 'owned' AND "state" IN ('provisioning', 'live') AND "document_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "document_bindings_project_scope_entity_uidx" ON "document_bindings" ("project_id","provider_scope_id","integration_entity_id") WHERE "integration_entity_id" IS NOT NULL AND "state" <> 'removed';--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_scope_entity_fkey" FOREIGN KEY ("provider_scope_id","integration_entity_id") REFERENCES "integration_entities"("provider_scope_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_account_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_scope_entity_fkey" FOREIGN KEY ("provider_scope_id","integration_entity_id") REFERENCES "integration_entities"("provider_scope_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_entities" ADD CONSTRAINT "integration_entities_provenance_integration_fkey" FOREIGN KEY ("account_integration_id") REFERENCES "account_integrations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_scope_check" CHECK (("provider_scope_id" IS NOT NULL AND "account_integration_id" IS NOT NULL)
        OR ("state" = 'cleanup_unavailable' AND "provider_scope_id" IS NULL AND "account_integration_id" IS NULL AND "integration_entity_id" IS NULL AND "project_integration_id" IS NULL));--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_entity_check" CHECK ("integration_entity_id" IS NOT NULL OR "provider_scope_id" IS NULL OR "state" IN ('provisioning', 'removed'));--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_entity_scope_check" CHECK ("integration_entity_id" IS NULL OR "provider_scope_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "integration_action_receipts" DROP CONSTRAINT "integration_action_receipts_target_kind_check", ADD CONSTRAINT "integration_action_receipts_target_kind_check" CHECK ("target_kind" = 'external' OR ("target_kind" = 'binding' AND "target" = "document_binding_id"));