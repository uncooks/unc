ALTER TYPE "integration_provider" ADD VALUE 'gitlab_bot';--> statement-breakpoint
CREATE TABLE "project_webhook_reconciles" (
	"project_id" text PRIMARY KEY,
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
	CONSTRAINT "project_webhook_reconciles_retry_check" CHECK ("retry_attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "webhook_integration_id" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "webhook_replacement_pending_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "webhook_bot_denied" jsonb;--> statement-breakpoint
CREATE INDEX "integration_change_events_pending_provider_idx" ON "integration_change_events" ("provider","id") WHERE "consumed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "project_webhook_reconciles_due_idx" ON "project_webhook_reconciles" ("due_at","project_id") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_webhook_reconciles_claim_idx" ON "project_webhook_reconciles" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "project_webhook_reconciles" ADD CONSTRAINT "project_webhook_reconciles_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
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
          AND "oauth_client_scope" IS NULL)
        OR ("provider"::text = 'gitlab_bot'
          AND "external_id" IS NOT NULL AND "external_id" ~ '^[][a-z0-9.:-]+#[1-9][0-9]{0,19}$'
          AND "config" IS NOT NULL AND jsonb_typeof("config") = 'object'
          AND "config" ?& ARRAY['host', 'botUserId', 'botLogin', 'tokenKind', 'refreshSeq', 'namespaces']
          AND "external_id" = ("config"->>'host') || '#' || ("config"->>'botUserId')
          AND "config"->>'tokenKind' IN ('project_access_token', 'group_access_token', 'service_account')
          AND jsonb_typeof("config"->'namespaces') = 'array'
          AND "coverage" IS NOT NULL AND jsonb_typeof("coverage") = 'array'
          AND "alias" IS NULL AND "url" IS NULL AND "auth_type" IS NULL
          AND "oauth_client_id" IS NULL AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL));