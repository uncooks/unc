CREATE TABLE "project_git_remotes" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"repo_url" text NOT NULL,
	"repo_url_key" text NOT NULL,
	"default_branch" text NOT NULL,
	"git_provider" text NOT NULL,
	"origin" text NOT NULL,
	"forge_repo_id" text,
	"repository_conflict_revision" uuid,
	"state" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"webhook_secret_ciphertext" text,
	"webhook_id" text,
	"webhook_cutover_integration_id" text,
	"webhook_events_version" integer DEFAULT 0 NOT NULL,
	"webhook_integration_id" text,
	"webhook_replacement_pending_at" timestamp with time zone,
	"webhook_bot_denied" jsonb,
	"webhook_setup_failure" jsonb,
	"webhook_callback_url" text,
	"webhook_registrar_kind" text,
	"webhook_credential_witness" jsonb,
	"webhook_installed_generation" uuid,
	"forge_automation" jsonb,
	"forge_automation_epoch" text DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_git_remotes_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "project_git_remotes_account_project_id_uidx" UNIQUE("account_id","project_id","id"),
	CONSTRAINT "project_git_remotes_state_check" CHECK ("state" IN ('attached','retiring','retired','quarantined')
      AND (NOT "is_default" OR "state" = 'attached')
      AND ("state" = 'quarantined' OR "forge_repo_id" IS NOT NULL)),
	CONSTRAINT "project_git_remotes_identity_check" CHECK ("git_provider" IN ('github','gitlab')
      AND "name" ~ '^[a-z0-9][a-z0-9._-]*$'
      AND "forge_repo_id" ~ '^[1-9][0-9]{0,19}$' IS NOT FALSE
      AND length(trim("default_branch")) > 0 AND length("repo_url_key") > 0
      AND length("origin") > 0 AND length("repo_url") > 0),
	CONSTRAINT "project_git_remotes_webhook_evidence_check" CHECK (("webhook_callback_url" IS NULL AND "webhook_registrar_kind" IS NULL
          AND "webhook_credential_witness" IS NULL AND "webhook_installed_generation" IS NULL)
        OR ("webhook_callback_url" IS NOT NULL AND "webhook_registrar_kind" IS NULL
          AND "webhook_credential_witness" IS NULL AND "webhook_installed_generation" IS NOT NULL
          AND "webhook_secret_ciphertext" IS NOT NULL AND "webhook_id" IS NOT NULL)
        OR ("webhook_callback_url" IS NOT NULL AND "webhook_registrar_kind" IS NOT NULL
          AND "webhook_registrar_kind" IN ('git_pat', 'gitlab_bot') AND "webhook_integration_id" IS NOT NULL
          AND ("webhook_registrar_kind" <> 'gitlab_bot' OR "git_provider" = 'gitlab')
          AND "webhook_installed_generation" IS NOT NULL AND "webhook_secret_ciphertext" IS NOT NULL
          AND ("webhook_credential_witness"->>'kind' = "webhook_registrar_kind"
            AND "webhook_credential_witness"->>'integrationId' = "webhook_integration_id") IS TRUE))
);
--> statement-breakpoint
DROP INDEX "project_hook_cleanups_target_uidx";--> statement-breakpoint
ALTER TABLE "project_branch_rules" DROP CONSTRAINT "project_branch_rules_pkey";--> statement-breakpoint
ALTER TABLE "project_hook_reconciles" DROP CONSTRAINT "project_hook_reconciles_pkey";--> statement-breakpoint
ALTER TABLE "project_branch_rules" ADD COLUMN "remote_id" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "remote_id" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "remote_project_id" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "forge_repo_id" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "callback_url" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "credential_witness" jsonb;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "installed_generation" uuid;--> statement-breakpoint
ALTER TABLE "project_hook_reconciles" ADD COLUMN "remote_id" text;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "remote_id" text;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "forge_repo_id" text;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "callback_url" text;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "credential_witness" jsonb;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "expected_installed_generation" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "remote_id" text;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "remote_id" text;--> statement-breakpoint
DROP INDEX "project_hook_reconciles_due_idx";--> statement-breakpoint
CREATE INDEX "project_hook_reconciles_due_idx" ON "project_hook_reconciles" (greatest("due_at", coalesce("retry_not_before", "due_at")),"remote_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
DROP INDEX "task_input_mailbox_exhausted_idx";--> statement-breakpoint
CREATE INDEX "task_input_mailbox_exhausted_idx" ON "task_input_mailbox" ("sequence","id") WHERE "drained_at" IS NULL AND "retry_gave_up_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_inbox_deliveries_hold_expiry_idx" ON "integration_inbox_deliveries" ("identity_expires_at","id") WHERE "identity_key" LIKE 'forge-hold:%' AND "status" IN ('pending','held','awaiting_identity') AND "input_rearmed_at" IS NULL AND "task_id" IS NULL AND "identity_expires_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_branch_rules_remote_uidx" ON "project_branch_rules" ("remote_id","branch");--> statement-breakpoint
CREATE UNIQUE INDEX "project_branch_rules_unbound_uidx" ON "project_branch_rules" ("project_id","branch") WHERE "remote_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_git_remotes_name_uidx" ON "project_git_remotes" ("project_id","name") WHERE "state" <> 'retired';--> statement-breakpoint
CREATE UNIQUE INDEX "project_git_remotes_url_uidx" ON "project_git_remotes" ("project_id","repo_url_key") WHERE "state" <> 'retired';--> statement-breakpoint
CREATE UNIQUE INDEX "project_git_remotes_identity_uidx" ON "project_git_remotes" ("project_id","git_provider","origin","forge_repo_id") WHERE "state" <> 'retired';--> statement-breakpoint
CREATE UNIQUE INDEX "project_git_remotes_default_uidx" ON "project_git_remotes" ("project_id") WHERE "is_default";--> statement-breakpoint
CREATE INDEX "project_git_remotes_identity_idx" ON "project_git_remotes" ("account_id","git_provider","origin","forge_repo_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_hook_cleanups_legacy_target_uidx" ON "project_hook_cleanups" ("project_id","repo_url","hook_id") WHERE "remote_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_hook_cleanups_remote_target_uidx" ON "project_hook_cleanups" ("remote_id","hook_id") WHERE "remote_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_hook_reconciles_remote_uidx" ON "project_hook_reconciles" ("remote_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_hook_reconciles_unbound_uidx" ON "project_hook_reconciles" ("project_id") WHERE "remote_id" IS NULL;--> statement-breakpoint
CREATE INDEX "project_webhook_registrations_remote_idx" ON "project_webhook_registrations" ("remote_id","created_at") WHERE "remote_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_input_mailbox_repair_idx" ON "task_input_mailbox" ("sequence","id") WHERE "presentation"->'obligation' IS NOT NULL AND "drained_at" IS NULL AND "due_at" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_remote_idx" ON "tasks" ("remote_id");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_remote_delivery_uidx" ON "webhook_deliveries" ("remote_id","delivery_id") WHERE "scope" = 'remote';--> statement-breakpoint
CREATE INDEX "webhook_deliveries_remote_pending_idx" ON "webhook_deliveries" ("remote_id","id") WHERE "scope" = 'remote' AND "status" <> 'done';--> statement-breakpoint
ALTER TABLE "project_branch_rules" ADD CONSTRAINT "project_branch_rules_remote_owner_fk" FOREIGN KEY ("project_id","remote_id") REFERENCES "project_git_remotes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_git_remotes" ADD CONSTRAINT "project_git_remotes_oLV9tlJ5VUM9_fkey" FOREIGN KEY ("account_id","project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD CONSTRAINT "project_hook_cleanups_remote_owner_fk" FOREIGN KEY ("account_id","project_id","remote_id") REFERENCES "project_git_remotes"("account_id","project_id","id");--> statement-breakpoint
ALTER TABLE "project_hook_reconciles" ADD CONSTRAINT "project_hook_reconciles_remote_owner_fk" FOREIGN KEY ("project_id","remote_id") REFERENCES "project_git_remotes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD CONSTRAINT "project_webhook_registrations_remote_owner_fk" FOREIGN KEY ("project_id","remote_id") REFERENCES "project_git_remotes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_0ZiH71uq8p1Y_fkey" FOREIGN KEY ("project_id","remote_id") REFERENCES "project_git_remotes"("project_id","id");--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_remote_owner_fk" FOREIGN KEY ("project_id","remote_id") REFERENCES "project_git_remotes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD CONSTRAINT "project_hook_cleanups_remote_shape_check" CHECK (("remote_id" IS NULL AND "remote_project_id" IS NULL AND "forge_repo_id" IS NULL
          AND "callback_url" IS NULL AND "credential_witness" IS NULL AND "installed_generation" IS NULL)
        OR ("remote_id" IS NOT NULL AND "remote_project_id" IS NOT NULL
          AND ("project_id" IS NULL OR "project_id" = "remote_project_id")
          AND "forge_repo_id" IS NOT NULL AND "forge_repo_id" ~ '^[1-9][0-9]{0,19}$'
          AND "callback_url" IS NOT NULL AND ("credential_witness" IS NOT NULL
            OR ("outcome" IS NOT DISTINCT FROM 'gave_up' AND "completed_at" IS NOT NULL))));--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD CONSTRAINT "project_webhook_registrations_remote_shape_check" CHECK (("remote_id" IS NULL AND "forge_repo_id" IS NULL AND "callback_url" IS NULL
          AND "credential_witness" IS NULL AND "expected_installed_generation" IS NULL)
        OR ("remote_id" IS NOT NULL AND "forge_repo_id" IS NOT NULL AND "forge_repo_id" ~ '^[1-9][0-9]{0,19}$'
          AND "callback_url" IS NOT NULL AND "credential_witness" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "webhook_deliveries" DROP CONSTRAINT "webhook_deliveries_scope_check", ADD CONSTRAINT "webhook_deliveries_scope_check" CHECK (("scope" = 'installation' AND "installation_id" IS NOT NULL AND "project_id" IS NULL AND "remote_id" IS NULL)
        OR ("scope" = 'project' AND "project_id" IS NOT NULL AND "installation_id" IS NULL AND "remote_id" IS NULL)
        OR ("scope" = 'app' AND "installation_id" IS NULL AND "project_id" IS NULL AND "remote_id" IS NULL)
        OR ("scope" = 'remote' AND "project_id" IS NOT NULL AND "remote_id" IS NOT NULL AND "installation_id" IS NULL));