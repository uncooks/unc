CREATE TABLE "remote_branch_rules" (
	"project_id" text NOT NULL,
	"remote_id" text,
	"forge_repo_id" text NOT NULL,
	"branch" text,
	"requires_signed_commits" boolean,
	"read_error" text,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "remote_branch_rules_pkey" PRIMARY KEY("remote_id","branch"),
	CONSTRAINT "remote_branch_rules_repo_id_check" CHECK ("forge_repo_id" ~ '^[1-9][0-9]{0,19}$')
);
--> statement-breakpoint
CREATE TABLE "remote_hook_reconciles" (
	"remote_id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"demand_generation" bigint DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "remote_hook_reconciles_retry_check" CHECK ("retry_attempts" >= 0),
	CONSTRAINT "remote_hook_reconciles_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "remote_hook_reconciles_generation_check" CHECK ("demand_generation" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE "webhook_installation_targets" (
	"receipt_id" text,
	"installation_id" text NOT NULL,
	"remote_id" text,
	"account_id" text NOT NULL,
	"project_id" text,
	"target" jsonb NOT NULL,
	"source" jsonb NOT NULL,
	"source_witness" jsonb,
	"outcome" text,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_installation_targets_pkey" PRIMARY KEY("receipt_id","remote_id"),
	CONSTRAINT "webhook_installation_targets_identity_check" CHECK (("target"->>'remoteId' = "remote_id" AND "target"->>'accountId' = "account_id"
        AND ("project_id" IS NULL OR "target"->>'projectId' = "project_id")
        AND "source"->>'kind' = 'installation' AND "source"->>'installationId' = "installation_id"
        AND ("source_witness" IS NULL OR ("source_witness"->>'kind' = 'installation'
          AND "source_witness"->>'installationId' = "installation_id"
          AND "source_witness"->>'integrationId' = "source"->>'integrationId'))) IS TRUE),
	CONSTRAINT "webhook_installation_targets_progress_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)
        AND "retry_attempts" >= 0 AND ("outcome" IS NULL) = ("completed_at" IS NULL)
        AND ("project_id" IS NOT NULL OR "outcome" IS NOT NULL)
        AND ("outcome" IS NULL OR ("claim_token" IS NULL
          AND "outcome" IN ('admitted', 'duplicate', 'rejected', 'deletion_cancelled', 'exhausted'))))
);
--> statement-breakpoint
DROP INDEX "project_hook_cleanups_target_uidx";--> statement-breakpoint
ALTER TABLE "project_git_remotes" ADD COLUMN "webhook_callback_url" text;--> statement-breakpoint
ALTER TABLE "project_git_remotes" ADD COLUMN "webhook_registrar_kind" text;--> statement-breakpoint
ALTER TABLE "project_git_remotes" ADD COLUMN "webhook_credential_witness" jsonb;--> statement-breakpoint
ALTER TABLE "project_git_remotes" ADD COLUMN "webhook_installed_generation" uuid;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "remote_id" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "remote_project_id" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "forge_repo_id" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "callback_url" text;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "credential_witness" jsonb;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "installed_generation" uuid;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "manual_block" jsonb;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD COLUMN "manual_resolution" jsonb;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "remote_id" text;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "forge_repo_id" text;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "callback_url" text;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "credential_witness" jsonb;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "expected_installed_generation" uuid;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "manual_block" jsonb;--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD COLUMN "manual_resolution" jsonb;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "remote_id" text;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "remote_retry" jsonb;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "installation_fanout" jsonb;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "remote_outcome" text;--> statement-breakpoint
ALTER TABLE "project_git_remotes" ADD CONSTRAINT "project_git_remotes_account_project_id_uidx" UNIQUE("account_id","project_id","id");--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_installation_owner_uidx" UNIQUE("id","installation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_hook_cleanups_legacy_target_uidx" ON "project_hook_cleanups" ("project_id","repo_url","hook_id") WHERE "remote_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_hook_cleanups_remote_target_uidx" ON "project_hook_cleanups" ("remote_id","hook_id") WHERE "remote_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_webhook_registrations_remote_idx" ON "project_webhook_registrations" ("remote_id","created_at") WHERE "remote_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "remote_hook_reconciles_due_idx" ON "remote_hook_reconciles" (greatest("due_at", coalesce("retry_not_before", "due_at")),"remote_id") WHERE "due_at" IS NOT NULL AND "claim_token" IS NULL AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "remote_hook_reconciles_claim_idx" ON "remote_hook_reconciles" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_remote_delivery_uidx" ON "webhook_deliveries" ("remote_id","delivery_id") WHERE "scope" = 'remote';--> statement-breakpoint
CREATE INDEX "webhook_deliveries_remote_pending_idx" ON "webhook_deliveries" ("remote_id","id") WHERE "scope" = 'remote' AND "status" <> 'done';--> statement-breakpoint
CREATE INDEX "webhook_installation_targets_remote_pending_idx" ON "webhook_installation_targets" ("remote_id","receipt_id") WHERE "outcome" IS NULL;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD CONSTRAINT "project_hook_cleanups_remote_owner_fk" FOREIGN KEY ("account_id","project_id","remote_id") REFERENCES "project_git_remotes"("account_id","project_id","id");--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD CONSTRAINT "project_webhook_registrations_remote_owner_fk" FOREIGN KEY ("project_id","remote_id") REFERENCES "project_git_remotes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "remote_branch_rules" ADD CONSTRAINT "remote_branch_rules_remote_owner_fk" FOREIGN KEY ("project_id","remote_id") REFERENCES "project_git_remotes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "remote_hook_reconciles" ADD CONSTRAINT "remote_hook_reconciles_remote_owner_fk" FOREIGN KEY ("project_id","remote_id") REFERENCES "project_git_remotes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_remote_owner_fk" FOREIGN KEY ("project_id","remote_id") REFERENCES "project_git_remotes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "webhook_installation_targets" ADD CONSTRAINT "webhook_installation_targets_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "webhook_installation_targets" ADD CONSTRAINT "webhook_installation_targets_receipt_owner_fk" FOREIGN KEY ("receipt_id","installation_id") REFERENCES "webhook_deliveries"("id","installation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "webhook_installation_targets" ADD CONSTRAINT "webhook_installation_targets_remote_owner_fk" FOREIGN KEY ("account_id","project_id","remote_id") REFERENCES "project_git_remotes"("account_id","project_id","id");--> statement-breakpoint
ALTER TABLE "project_git_remotes" ADD CONSTRAINT "project_git_remotes_webhook_evidence_check" CHECK (("webhook_callback_url" IS NULL AND "webhook_registrar_kind" IS NULL
          AND "webhook_credential_witness" IS NULL AND "webhook_installed_generation" IS NULL)
        OR ("webhook_callback_url" IS NOT NULL AND "webhook_registrar_kind" IS NOT NULL
          AND "webhook_registrar_kind" IN ('git_pat', 'gitlab_bot') AND "webhook_integration_id" IS NOT NULL
          AND ("webhook_registrar_kind" <> 'gitlab_bot' OR "git_provider" = 'gitlab')
          AND "webhook_installed_generation" IS NOT NULL AND "webhook_secret_ciphertext" IS NOT NULL
          AND ("webhook_credential_witness"->>'kind' = "webhook_registrar_kind"
            AND "webhook_credential_witness"->>'integrationId' = "webhook_integration_id") IS TRUE));--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD CONSTRAINT "project_hook_cleanups_remote_shape_check" CHECK (("remote_id" IS NULL AND "remote_project_id" IS NULL AND "forge_repo_id" IS NULL
          AND "callback_url" IS NULL AND "credential_witness" IS NULL AND "installed_generation" IS NULL
          AND "manual_block" IS NULL AND "manual_resolution" IS NULL)
        OR ("remote_id" IS NOT NULL AND "remote_project_id" IS NOT NULL
          AND ("project_id" IS NULL OR "project_id" = "remote_project_id")
          AND "forge_repo_id" IS NOT NULL AND "forge_repo_id" ~ '^[1-9][0-9]{0,19}$'
          AND "callback_url" IS NOT NULL AND "credential_witness" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD CONSTRAINT "project_webhook_registrations_remote_shape_check" CHECK (("remote_id" IS NULL AND "forge_repo_id" IS NULL AND "callback_url" IS NULL
          AND "credential_witness" IS NULL AND "expected_installed_generation" IS NULL
          AND "manual_block" IS NULL AND "manual_resolution" IS NULL)
        OR ("remote_id" IS NOT NULL AND "forge_repo_id" IS NOT NULL AND "forge_repo_id" ~ '^[1-9][0-9]{0,19}$'
          AND "callback_url" IS NOT NULL AND "credential_witness" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_remote_evidence_check" CHECK (("remote_retry" IS NULL OR ("scope" = 'remote' AND "remote_retry"->>'version' = '1'))
        AND ("installation_fanout" IS NULL OR ("scope" = 'installation' AND "installation_fanout"->>'version' = '1'))
        AND ("remote_outcome" IS NULL OR ("status" = 'done' AND ("scope" = 'remote' OR "installation_fanout" IS NOT NULL)
          AND "remote_outcome" IN ('admitted', 'duplicate', 'rejected', 'deletion_cancelled', 'exhausted'))));--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" DROP CONSTRAINT "project_hook_cleanups_outcome_check", ADD CONSTRAINT "project_hook_cleanups_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('deleted', 'cancelled', 'gave_up')
        OR ("outcome" = 'manual_resolved' AND "manual_resolution" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "webhook_deliveries" DROP CONSTRAINT "webhook_deliveries_scope_check", ADD CONSTRAINT "webhook_deliveries_scope_check" CHECK (("scope" = 'installation' AND "installation_id" IS NOT NULL AND "project_id" IS NULL AND "remote_id" IS NULL)
        OR ("scope" = 'project' AND "project_id" IS NOT NULL AND "installation_id" IS NULL AND "remote_id" IS NULL)
        OR ("scope" = 'app' AND "installation_id" IS NULL AND "project_id" IS NULL AND "remote_id" IS NULL)
        OR ("scope" = 'remote' AND "project_id" IS NOT NULL AND "remote_id" IS NOT NULL AND "installation_id" IS NULL));