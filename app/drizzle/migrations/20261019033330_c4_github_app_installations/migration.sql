ALTER TYPE "integration_provider" ADD VALUE 'github_app';--> statement-breakpoint
CREATE TABLE "github_app_install_states" (
	"nonce" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"user_id" text NOT NULL,
	"session_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "github_app_installation_reconciles" (
	"installation_id" text PRIMARY KEY,
	"generation" bigint DEFAULT 0 NOT NULL,
	"reconciled_generation" bigint DEFAULT 0 NOT NULL,
	"reconcile_seq" bigint DEFAULT 0 NOT NULL,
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
	CONSTRAINT "github_app_installation_reconciles_generation_check" CHECK ("reconciled_generation" >= 0 AND "generation" >= "reconciled_generation" AND "reconcile_seq" >= 0),
	CONSTRAINT "github_app_installation_reconciles_retry_check" CHECK ("retry_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "integration_change_events" (
	"id" bigserial PRIMARY KEY,
	"account_id" text NOT NULL,
	"integration_id" text NOT NULL,
	"provider" "integration_provider" NOT NULL,
	"kind" text NOT NULL,
	"lifecycle_revision" integer NOT NULL,
	"access_revision" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"id" text PRIMARY KEY,
	"scope" text NOT NULL,
	"installation_id" text,
	"project_id" text,
	"delivery_id" text NOT NULL,
	"body_sha256" text NOT NULL,
	"event" text NOT NULL,
	"action" text,
	"status" text NOT NULL,
	"claim_token" text,
	"lease_until" timestamp with time zone,
	"last_error" text,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"redelivery_requested_at" timestamp with time zone,
	"recovery_claim_token" text,
	"recovery_claim_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "webhook_deliveries_scope_check" CHECK (("scope" = 'installation' AND "installation_id" IS NOT NULL AND "project_id" IS NULL)
        OR ("scope" = 'project' AND "project_id" IS NOT NULL AND "installation_id" IS NULL)
        OR ("scope" = 'app' AND "installation_id" IS NULL AND "project_id" IS NULL)),
	CONSTRAINT "webhook_deliveries_status_check" CHECK (("status" = 'claimed' AND "claim_token" IS NOT NULL AND "lease_until" IS NOT NULL)
        OR ("status" = 'done' AND "completed_at" IS NOT NULL)
        OR "status" = 'failed'),
	CONSTRAINT "webhook_deliveries_body_sha256_check" CHECK ("body_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "coverage" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "account_integrations_github_app_installation_uidx" ON "account_integrations" ("external_id") WHERE "external_id" ~ '^[1-9][0-9]{0,19}$';--> statement-breakpoint
CREATE INDEX "account_integrations_coverage_gin" ON "account_integrations" USING gin ("coverage" jsonb_path_ops);--> statement-breakpoint
CREATE INDEX "github_app_install_states_account_idx" ON "github_app_install_states" ("account_id","expires_at");--> statement-breakpoint
CREATE INDEX "github_app_installation_reconciles_due_idx" ON "github_app_installation_reconciles" ("due_at","installation_id") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "github_app_installation_reconciles_claim_idx" ON "github_app_installation_reconciles" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_change_events_pending_idx" ON "integration_change_events" ("id") WHERE "consumed_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_installation_delivery_uidx" ON "webhook_deliveries" ("installation_id","delivery_id") WHERE "scope" = 'installation';--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_project_delivery_uidx" ON "webhook_deliveries" ("project_id","delivery_id") WHERE "scope" = 'project';--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_app_delivery_uidx" ON "webhook_deliveries" ("delivery_id") WHERE "scope" = 'app';--> statement-breakpoint
CREATE INDEX "webhook_deliveries_failed_due_idx" ON "webhook_deliveries" ("next_attempt_at") WHERE "status" = 'failed' AND "retry_gave_up_at" IS NULL;--> statement-breakpoint
CREATE INDEX "webhook_deliveries_claimed_lease_idx" ON "webhook_deliveries" ("lease_until") WHERE "status" = 'claimed';--> statement-breakpoint
ALTER TABLE "github_app_install_states" ADD CONSTRAINT "github_app_install_states_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "github_app_install_states" ADD CONSTRAINT "github_app_install_states_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_change_events" ADD CONSTRAINT "integration_change_events_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account_integrations" DROP CONSTRAINT "account_integrations_provider_shape_v2_check", ADD CONSTRAINT "account_integrations_provider_shape_v2_check" CHECK (("provider" = 'slack'
          AND "config" IS NULL AND "external_id" IS NULL AND "coverage" IS NULL
          AND "alias" IS NULL
          AND "url" IS NULL
          AND "auth_type" IS NULL
          AND "oauth_client_id" IS NULL
          AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL
          AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL)
        OR ("provider" = 'mcp'
          AND "config" IS NULL AND "external_id" IS NULL AND "coverage" IS NULL
          AND "alias" IS NOT NULL
          AND "url" IS NOT NULL
          AND "auth_type" IS NOT NULL)
        OR ("provider"::text = 'gitlab_instance'
          AND "external_id" IS NOT NULL AND "external_id" !~ '^[0-9]+$'
          AND "coverage" IS NULL AND "config" IS NOT NULL
          AND jsonb_typeof("config") = 'object'
          AND "config" ?& ARRAY['applicationId', 'clientSecretCiphertext']
          AND jsonb_typeof("config"->'applicationId') = 'string'
          AND length("config"->>'applicationId') > 0
          AND "config"->>'clientSecretCiphertext' IS NOT NULL
          AND "config"->>'clientSecretCiphertext' LIKE 'as1.%'
          AND NOT ("config" ? 'clientSecret')
          AND "alias" IS NULL AND "url" IS NULL AND "auth_type" IS NULL
          AND "oauth_client_id" IS NULL AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL)
        OR ("provider"::text = 'github_app'
          AND "external_id" IS NOT NULL AND "external_id" ~ '^[1-9][0-9]{0,19}$'
          AND "config" IS NOT NULL AND jsonb_typeof("config") = 'object'
          AND "config" ?& ARRAY['targetLogin', 'targetType', 'repositorySelection', 'boundByUserId']
          AND jsonb_typeof("config"->'targetLogin') = 'string'
          AND "config"->>'targetType' IN ('User', 'Organization')
          AND "config"->>'repositorySelection' IN ('all', 'selected')
          AND "coverage" IS NOT NULL AND jsonb_typeof("coverage") = 'array'
          AND "alias" IS NULL AND "url" IS NULL AND "auth_type" IS NULL
          AND "oauth_client_id" IS NULL AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL));