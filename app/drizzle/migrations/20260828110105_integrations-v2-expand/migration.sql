CREATE TYPE "account_integration_disabled_reason" AS ENUM('uninstalled', 'revoked', 'disconnected');--> statement-breakpoint
CREATE TYPE "integration_access_mode" AS ENUM('all_projects', 'selected_projects');--> statement-breakpoint
CREATE TYPE "integration_provider" AS ENUM('slack', 'mcp');--> statement-breakpoint
CREATE TABLE "account_integration_projects" (
	"account_integration_id" text,
	"project_id" text,
	"account_id" text NOT NULL,
	CONSTRAINT "account_integration_projects_pkey" PRIMARY KEY("account_integration_id","project_id")
);
--> statement-breakpoint
CREATE TABLE "account_integrations" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider" "integration_provider" NOT NULL,
	"access_mode" "integration_access_mode" DEFAULT 'all_projects'::"integration_access_mode" NOT NULL,
	"display_name" text NOT NULL,
	"disabled_at" timestamp with time zone,
	"disabled_reason" "account_integration_disabled_reason",
	"lifecycle_revision" integer DEFAULT 0 NOT NULL,
	"access_revision" integer DEFAULT 0 NOT NULL,
	"teardown_pending_at" timestamp with time zone,
	"teardown_next_attempt_at" timestamp with time zone,
	"teardown_last_attempt_at" timestamp with time zone,
	"health_checked_at" timestamp with time zone,
	"health_error" text,
	"created_by" text,
	"external_workspace_id" text,
	"external_workspace_name" text,
	"bot_token" text,
	"signing_secret" text,
	"bot_user_id" text,
	"app_id" text,
	"self_serve_claim_enabled" boolean,
	"default_project_id" text,
	"rate_limited_at" timestamp with time zone,
	"rate_limited_minute" integer,
	"last_inbound_event_at" timestamp with time zone,
	"last_inbound_event_type" text,
	"last_inbound_event_channel_id" text,
	"alias" text,
	"url" text,
	"auth_type" text,
	"bearer_token" text,
	"oauth_client_id" text,
	"oauth_scopes" text,
	"oauth_client_source" text,
	"oauth_client_redirect_uri" text,
	"oauth_client_scope" text,
	"static_headers" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_integrations_account_id_uidx" UNIQUE("account_id","id"),
	CONSTRAINT "account_integrations_account_provider_id_uidx" UNIQUE("account_id","provider","id"),
	CONSTRAINT "account_integrations_provider_shape_check" CHECK (("provider" = 'slack'
          AND "external_workspace_id" IS NOT NULL
          AND "bot_token" IS NOT NULL
          AND "signing_secret" IS NOT NULL
          AND "bot_user_id" IS NOT NULL
          AND "alias" IS NULL
          AND "url" IS NULL
          AND "auth_type" IS NULL
          AND "bearer_token" IS NULL
          AND "oauth_client_id" IS NULL
          AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL
          AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL
          AND "static_headers" IS NULL)
        OR ("provider" = 'mcp'
          AND "alias" IS NOT NULL
          AND "url" IS NOT NULL
          AND "auth_type" IS NOT NULL
          AND "external_workspace_id" IS NULL
          AND "external_workspace_name" IS NULL
          AND "bot_token" IS NULL
          AND "signing_secret" IS NULL
          AND "bot_user_id" IS NULL
          AND "app_id" IS NULL
          AND "self_serve_claim_enabled" IS NULL
          AND "default_project_id" IS NULL
          AND "rate_limited_at" IS NULL
          AND "rate_limited_minute" IS NULL
          AND "last_inbound_event_at" IS NULL
          AND "last_inbound_event_type" IS NULL
          AND "last_inbound_event_channel_id" IS NULL)),
	CONSTRAINT "account_integrations_disabled_shape_check" CHECK (("disabled_at" IS NULL) = ("disabled_reason" IS NULL)),
	CONSTRAINT "account_integrations_lifecycle_revision_check" CHECK ("lifecycle_revision" >= 0),
	CONSTRAINT "account_integrations_access_revision_check" CHECK ("access_revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "integration_oauth_tokens" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider" "integration_provider" NOT NULL,
	"account_integration_id" text NOT NULL CONSTRAINT "integration_oauth_tokens_integration_uidx" UNIQUE,
	"access_token" text NOT NULL,
	"refresh_token" text,
	"expires_at" timestamp with time zone,
	"token_endpoint" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_oauth_tokens_provider_check" CHECK ("provider" = 'mcp')
);
--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "account_integration_id" text;--> statement-breakpoint
ALTER TABLE "project_integrations" ADD COLUMN "binding_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "account_integrations_account_workspace_uidx" ON "account_integrations" ("account_id","external_workspace_id") WHERE "provider" = 'slack';--> statement-breakpoint
CREATE UNIQUE INDEX "account_integrations_account_alias_uidx" ON "account_integrations" ("account_id","alias") WHERE "provider" = 'mcp';--> statement-breakpoint
ALTER TABLE "account_integration_projects" ADD CONSTRAINT "account_integration_projects_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account_integration_projects" ADD CONSTRAINT "account_integration_projects_project_fkey" FOREIGN KEY ("account_id","project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD CONSTRAINT "account_integrations_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD CONSTRAINT "account_integrations_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD CONSTRAINT "account_integrations_default_project_id_projects_id_fkey" FOREIGN KEY ("default_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_tokens" ADD CONSTRAINT "integration_oauth_tokens_integration_fkey" FOREIGN KEY ("account_id","provider","account_integration_id") REFERENCES "account_integrations"("account_id","provider","id") ON DELETE CASCADE;