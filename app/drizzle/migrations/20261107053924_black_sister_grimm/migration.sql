CREATE TABLE "external_failure_blocked_work" (
	"cause_id" text,
	"work_kind" text,
	"work_id" text,
	"task_id" text,
	"project_id" text,
	"blocked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "external_failure_blocked_work_pkey" PRIMARY KEY("cause_id","work_kind","work_id")
);
--> statement-breakpoint
CREATE TABLE "external_failure_causes" (
	"id" text PRIMARY KEY,
	"account_id" text,
	"system" text NOT NULL,
	"scope_key" text NOT NULL,
	"work_kind" text NOT NULL,
	"credential_key" text NOT NULL,
	"project_id" text,
	"integration_id" text,
	"disposition" text,
	"error_class" text,
	"http_status" integer,
	"message" text,
	"hint" text,
	"first_failed_at" timestamp with time zone,
	"last_failed_at" timestamp with time zone,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"failure_revision" bigint DEFAULT 0 NOT NULL,
	"blocked_at" timestamp with time zone,
	"reset_at" timestamp with time zone,
	"episode" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_failure_causes_account_check" CHECK (("system" = 'storage' AND "account_id" IS NULL) OR ("system" <> 'storage' AND "account_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "external_failure_credential_epochs" (
	"account_id" text,
	"credential_key" text,
	"epoch" bigint DEFAULT 0 NOT NULL,
	"rotated_at" timestamp with time zone,
	CONSTRAINT "external_failure_credential_epochs_pkey" PRIMARY KEY("account_id","credential_key")
);
--> statement-breakpoint
ALTER TABLE "document_binding_work" ADD COLUMN "first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "file_blobs" ADD COLUMN "delete_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD COLUMN "retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD COLUMN "reconcile_first_failed_at" timestamp with time zone;--> statement-breakpoint
DROP INDEX "file_blobs_dedupe_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "file_blobs_dedupe_uidx" ON "file_blobs" ("dedupe_key") WHERE "dedupe_key" IS NOT NULL AND "state" NOT IN ('deleting', 'delete_failed');--> statement-breakpoint
CREATE INDEX "external_failure_blocked_work_owner_idx" ON "external_failure_blocked_work" ("work_kind","work_id");--> statement-breakpoint
CREATE INDEX "external_failure_blocked_work_task_idx" ON "external_failure_blocked_work" ("task_id");--> statement-breakpoint
CREATE INDEX "external_failure_blocked_work_project_idx" ON "external_failure_blocked_work" ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "external_failure_causes_key_uidx" ON "external_failure_causes" (coalesce("account_id"::text, ''),"system","scope_key","work_kind","credential_key");--> statement-breakpoint
CREATE INDEX "external_failure_causes_blocked_idx" ON "external_failure_causes" ("account_id","blocked_at") WHERE "blocked_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "external_failure_causes_project_idx" ON "external_failure_causes" ("project_id") WHERE "project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "external_failure_causes_integration_idx" ON "external_failure_causes" ("integration_id") WHERE "integration_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "external_failure_causes_credential_idx" ON "external_failure_causes" ("credential_key");--> statement-breakpoint
ALTER TABLE "external_failure_blocked_work" ADD CONSTRAINT "external_failure_blocked_work_fuQFQ7ANNxFz_fkey" FOREIGN KEY ("cause_id") REFERENCES "external_failure_causes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_failure_blocked_work" ADD CONSTRAINT "external_failure_blocked_work_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_failure_blocked_work" ADD CONSTRAINT "external_failure_blocked_work_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_failure_causes" ADD CONSTRAINT "external_failure_causes_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_failure_causes" ADD CONSTRAINT "external_failure_causes_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "external_failure_causes" ADD CONSTRAINT "external_failure_causes_dMyYZ3OdKuKs_fkey" FOREIGN KEY ("integration_id") REFERENCES "account_integrations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "external_failure_credential_epochs" ADD CONSTRAINT "external_failure_credential_epochs_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "file_blobs" DROP CONSTRAINT "file_blobs_state_check", ADD CONSTRAINT "file_blobs_state_check" CHECK ("state" IN ('pending','live','deleting','delete_failed'));