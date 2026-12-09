ALTER TABLE "document_bindings" DROP CONSTRAINT "document_bindings_integration_entity_fkey";--> statement-breakpoint
ALTER TABLE "integration_action_receipts" DROP CONSTRAINT "integration_action_receipts_entity_fkey";--> statement-breakpoint
ALTER TABLE "integration_entities" DROP CONSTRAINT "integration_entities_integration_key_uidx";