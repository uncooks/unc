CREATE TABLE "integration_channel_context" (
	"seq" bigserial PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"task_channel_id" uuid NOT NULL,
	"source_inbox_id" uuid,
	"occurrence_key" text NOT NULL,
	"provider" text NOT NULL,
	"connection_key" text NOT NULL,
	"subject_key" text,
	"subject_revision" text,
	"actor" jsonb NOT NULL,
	"text" text NOT NULL,
	"text_truncated" boolean DEFAULT false NOT NULL,
	"original_bytes" integer NOT NULL,
	"event_type" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "integration_channel_context_text_bytes_check" CHECK (octet_length("text") <= 4096 AND "original_bytes" >= octet_length("text"))
);
--> statement-breakpoint
ALTER TABLE "task_channels" ADD COLUMN "context_consumed_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "task_channels" ADD COLUMN "context_omitted_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_channel_context_occurrence_uidx" ON "integration_channel_context" ("task_channel_id","occurrence_key");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_channel_context_subject_uidx" ON "integration_channel_context" ("task_channel_id","provider","connection_key","subject_key") WHERE "subject_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_channel_context_channel_seq_idx" ON "integration_channel_context" ("task_channel_id","seq");--> statement-breakpoint
CREATE INDEX "integration_channel_context_task_idx" ON "integration_channel_context" ("task_id");--> statement-breakpoint
CREATE INDEX "integration_channel_context_subject_idx" ON "integration_channel_context" ("account_id","provider","connection_key","subject_key");--> statement-breakpoint
ALTER TABLE "integration_channel_context" ADD CONSTRAINT "integration_channel_context_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_channel_context" ADD CONSTRAINT "integration_channel_context_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_channel_context" ADD CONSTRAINT "integration_channel_context_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_channel_context" ADD CONSTRAINT "integration_channel_context_ex94VpYxurqV_fkey" FOREIGN KEY ("task_channel_id") REFERENCES "task_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_channel_context" ADD CONSTRAINT "integration_channel_context_H5vqJJ0xgbyn_fkey" FOREIGN KEY ("source_inbox_id") REFERENCES "integration_inbox"("id") ON DELETE SET NULL;