ALTER TABLE "account_integrations" DROP CONSTRAINT "account_integrations_provider_shape_check", ADD CONSTRAINT "account_integrations_provider_shape_check" CHECK (("provider" = 'slack'
          AND (
            ("external_workspace_id" IS NOT NULL
              AND "bot_token" IS NOT NULL
              AND "signing_secret" IS NOT NULL
              AND "bot_user_id" IS NOT NULL
              AND "self_serve_claim_enabled" IS NOT NULL)
            OR
            ("external_workspace_id" IS NULL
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
              AND "last_inbound_event_channel_id" IS NULL
              AND "health_checked_at" IS NULL
              AND "health_error" IS NULL)
          )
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
          AND "last_inbound_event_channel_id" IS NULL));