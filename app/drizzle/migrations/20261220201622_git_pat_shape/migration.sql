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