CREATE TABLE "file_blobs" (
	"id" uuid PRIMARY KEY,
	"backend" text NOT NULL,
	"kind" text NOT NULL,
	"object_key" text NOT NULL,
	"dedupe_key" text,
	"size_bytes" bigint,
	"sha256" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone,
	"reference_checked_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"last_error" text,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_blobs_backend_check" CHECK ("backend" IN ('local','s3')),
	CONSTRAINT "file_blobs_kind_check" CHECK ("kind" IN ('upload','artifact','session-export','slack-staging')),
	CONSTRAINT "file_blobs_state_check" CHECK ("state" IN ('pending','live','deleting')),
	CONSTRAINT "file_blobs_size_check" CHECK ("size_bytes" IS NULL OR "size_bytes" >= 0),
	CONSTRAINT "file_blobs_pending_expiry_check" CHECK ("state" <> 'pending' OR "expires_at" IS NOT NULL),
	CONSTRAINT "file_blobs_deleting_due_check" CHECK ("state" <> 'deleting' OR "next_attempt_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "session_exports" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"filename" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"blob_id" uuid,
	"pending_expires_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_exports_state_check" CHECK ("state" IN ('pending','completed','failed','consumed','expired'))
);
--> statement-breakpoint
CREATE TABLE "storage_maintenance" (
	"id" text PRIMARY KEY,
	"legacy_upload_cursor" uuid,
	"legacy_artifact_cursor" text,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	CONSTRAINT "storage_maintenance_singleton_check" CHECK ("id" = 'files')
);
--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "blob_id" uuid;--> statement-breakpoint
ALTER TABLE "uploads" ADD COLUMN "blob_id" uuid;--> statement-breakpoint
ALTER TABLE "uploads" ALTER COLUMN "stored_path" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "artifacts_blob_idx" ON "artifacts" ("blob_id");--> statement-breakpoint
CREATE UNIQUE INDEX "file_blobs_backend_key_uidx" ON "file_blobs" ("backend","object_key");--> statement-breakpoint
CREATE UNIQUE INDEX "file_blobs_dedupe_uidx" ON "file_blobs" ("dedupe_key") WHERE "dedupe_key" IS NOT NULL AND "state" <> 'deleting';--> statement-breakpoint
CREATE INDEX "file_blobs_expiry_idx" ON "file_blobs" ("state","expires_at");--> statement-breakpoint
CREATE INDEX "file_blobs_delete_idx" ON "file_blobs" ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "file_blobs_reference_idx" ON "file_blobs" ("state","reference_checked_at","id");--> statement-breakpoint
CREATE INDEX "session_exports_pending_idx" ON "session_exports" ("state","pending_expires_at");--> statement-breakpoint
CREATE INDEX "session_exports_expiry_idx" ON "session_exports" ("state","expires_at");--> statement-breakpoint
CREATE INDEX "session_exports_blob_idx" ON "session_exports" ("blob_id");--> statement-breakpoint
CREATE INDEX "uploads_blob_idx" ON "uploads" ("blob_id");--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_blob_id_file_blobs_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "session_exports" ADD CONSTRAINT "session_exports_blob_id_file_blobs_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_blob_id_file_blobs_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_locator_check" CHECK ("blob_id" IS NOT NULL OR "stored_path" IS NOT NULL);