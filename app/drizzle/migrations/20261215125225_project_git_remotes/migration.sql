ALTER TYPE "integration_provider" ADD VALUE 'git_pat';--> statement-breakpoint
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
	"forge_automation" jsonb,
	"forge_automation_epoch" text DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_git_remotes_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "project_git_remotes_state_check" CHECK ("state" IN ('attached','retiring','retired','quarantined')
      AND (NOT "is_default" OR "state" = 'attached')
      AND ("state" = 'quarantined' OR "forge_repo_id" IS NOT NULL)),
	CONSTRAINT "project_git_remotes_identity_check" CHECK ("git_provider" IN ('github','gitlab')
      AND "name" ~ '^[a-z0-9][a-z0-9._-]*$'
      AND "forge_repo_id" ~ '^[1-9][0-9]{0,19}$' IS NOT FALSE
      AND length(trim("default_branch")) > 0 AND length("repo_url_key") > 0
      AND length("origin") > 0 AND length("repo_url") > 0)
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "remote_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "project_git_remotes_name_uidx" ON "project_git_remotes" ("project_id","name") WHERE "state" <> 'retired';--> statement-breakpoint
CREATE UNIQUE INDEX "project_git_remotes_url_uidx" ON "project_git_remotes" ("project_id","repo_url_key") WHERE "state" <> 'retired';--> statement-breakpoint
CREATE UNIQUE INDEX "project_git_remotes_identity_uidx" ON "project_git_remotes" ("project_id","git_provider","origin","forge_repo_id") WHERE "state" <> 'retired';--> statement-breakpoint
CREATE UNIQUE INDEX "project_git_remotes_default_uidx" ON "project_git_remotes" ("project_id") WHERE "is_default";--> statement-breakpoint
CREATE INDEX "project_git_remotes_identity_idx" ON "project_git_remotes" ("account_id","git_provider","origin","forge_repo_id");--> statement-breakpoint
CREATE INDEX "tasks_remote_idx" ON "tasks" ("remote_id");--> statement-breakpoint
ALTER TABLE "project_git_remotes" ADD CONSTRAINT "project_git_remotes_oLV9tlJ5VUM9_fkey" FOREIGN KEY ("account_id","project_id") REFERENCES "projects"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_0ZiH71uq8p1Y_fkey" FOREIGN KEY ("project_id","remote_id") REFERENCES "project_git_remotes"("project_id","id");--> statement-breakpoint
ALTER TABLE "account_integrations" DROP CONSTRAINT "account_integrations_provider_shape_v2_check", ADD CONSTRAINT "account_integrations_provider_shape_v2_check" CHECK (("provider" = 'slack'
          AND "mcp_transport" IS NULL AND "mcp_stdio_command" IS NULL
          AND "mcp_stdio_package" IS NULL AND "mcp_stdio_args" IS NULL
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
          AND "mcp_transport" IS NOT NULL AND "mcp_transport" IN ('http', 'stdio')
          AND "auth_type" IS NOT NULL
          AND (("mcp_transport" = 'http'
            AND "url" IS NOT NULL AND "auth_type" IN ('none', 'bearer', 'oauth')
            AND "mcp_stdio_command" IS NULL AND "mcp_stdio_package" IS NULL
            AND "mcp_stdio_args" IS NULL)
          OR ("mcp_transport" = 'stdio'
            AND "url" IS NULL AND "auth_type" = 'none'
            AND "oauth_client_id" IS NULL AND "oauth_scopes" IS NULL
            AND "oauth_client_source" IS NULL AND "oauth_client_redirect_uri" IS NULL
            AND "oauth_client_scope" IS NULL
            AND "mcp_stdio_command" IS NOT NULL AND "mcp_stdio_command" IN ('npx', 'uvx')
            AND "mcp_stdio_package" IS NOT NULL
            AND "mcp_stdio_args" IS NOT NULL AND jsonb_typeof("mcp_stdio_args") = 'array')))
        OR ("provider"::text = 'gitlab_instance'
          AND "mcp_transport" IS NULL AND "mcp_stdio_command" IS NULL
          AND "mcp_stdio_package" IS NULL AND "mcp_stdio_args" IS NULL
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
          AND "mcp_transport" IS NULL AND "mcp_stdio_command" IS NULL
          AND "mcp_stdio_package" IS NULL AND "mcp_stdio_args" IS NULL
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
        OR ("provider"::text = 'git_pat'
          AND "external_id" IS NULL
          AND "config" IS NOT NULL AND jsonb_typeof("config") = 'object'
          AND "config" ?& ARRAY['provider','origin','owner','expiresAt','refreshSeq','verifiedSecret']
          AND coalesce("config"->>'provider','') IN ('github','gitlab')
          AND jsonb_typeof("config"->'origin') = 'string'
          AND jsonb_typeof("config"->'owner') = 'object'
          AND jsonb_typeof("config"->'refreshSeq') = 'number'
          AND "coverage" IS NOT NULL AND jsonb_typeof("coverage") = 'array'
          AND (("config"->'verifiedSecret' = 'null'::jsonb AND "coverage" = '[]'::jsonb)
            OR (jsonb_typeof("config"->'verifiedSecret') = 'object'
              AND ("config"->'verifiedSecret') ?& ARRAY['id','updatedAt']))
          AND "mcp_transport" IS NULL AND "mcp_stdio_command" IS NULL
          AND "mcp_stdio_package" IS NULL AND "mcp_stdio_args" IS NULL
          AND "alias" IS NULL AND "url" IS NULL AND "auth_type" IS NULL
          AND "oauth_client_id" IS NULL AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL)
        OR ("provider"::text = 'gitlab_bot'
          AND "mcp_transport" IS NULL AND "mcp_stdio_command" IS NULL
          AND "mcp_stdio_package" IS NULL AND "mcp_stdio_args" IS NULL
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