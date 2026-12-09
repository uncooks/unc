ALTER TABLE "runtimes" ADD CONSTRAINT "runtimes_user_pinned" CHECK ("owner_type" = 'account' OR "scoped_account_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "account_integrations" DROP CONSTRAINT "account_integrations_provider_shape_v2_check", ADD CONSTRAINT "account_integrations_provider_shape_v2_check" CHECK (("provider" = 'slack'
          AND "alias" IS NULL
          AND "url" IS NULL
          AND "auth_type" IS NULL
          AND "oauth_client_id" IS NULL
          AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL
          AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL)
        OR ("provider" = 'mcp'
          AND "alias" IS NOT NULL
          AND "url" IS NOT NULL
          AND "auth_type" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "projects" DROP CONSTRAINT "projects_hub_check", ADD CONSTRAINT "projects_hub_check" CHECK (NOT "is_hub" OR (
        "memory_enabled" = false
        AND "repo_url" IS NULL AND "default_branch" IS NULL
        AND "git_provider" IS NULL));