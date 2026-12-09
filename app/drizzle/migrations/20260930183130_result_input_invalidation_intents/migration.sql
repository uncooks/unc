CREATE TABLE "result_input_invalidation_intents" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"document_id" text,
	"task_id" text,
	"source" text NOT NULL,
	"revision_id" text,
	"observation_id" text,
	"binding_id" text,
	"receipt_id" text,
	"excluded_attempt_id" text,
	"dedupe_key" text NOT NULL CONSTRAINT "result_input_invalidation_intents_dedupe_key_uidx" UNIQUE,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_input_invalidation_intents_source_check" CHECK (("source" = 'document_revision'
          AND "document_id" IS NOT NULL AND "revision_id" IS NOT NULL)
        OR ("source" = 'provider_observation'
          AND "document_id" IS NOT NULL AND "binding_id" IS NOT NULL)
        OR ("source" = 'action_receipt'
          AND "task_id" IS NOT NULL AND "receipt_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "result_input_invalidation_intents_pending_idx" ON "result_input_invalidation_intents" ("available_at","id") WHERE "consumed_at" IS NULL;--> statement-breakpoint
ALTER TABLE "result_input_invalidation_intents" ADD CONSTRAINT "result_input_invalidation_intents_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "result_input_invalidation_intents" ADD CONSTRAINT "result_input_invalidation_intents_document_id_documents_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE;