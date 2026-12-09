ALTER TYPE "integration_provider" ADD VALUE 'gitlab_instance';--> statement-breakpoint
CREATE TABLE "gitlab_instance_id_reservations" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "external_id" text;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "config" jsonb;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "forge_login" text;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "gitlab_instance_id" text GENERATED ALWAYS AS (CASE WHEN provider_id LIKE 'gitlab:%' THEN substring(provider_id from 8) ELSE NULL END) STORED;--> statement-breakpoint
CREATE UNIQUE INDEX "account_integrations_account_provider_external_uidx" ON "account_integrations" ("account_id","provider","external_id") WHERE "external_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "credential_accounts_provider_account_uidx" ON "credential_accounts" ("provider_id","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credential_accounts_user_provider_uidx" ON "credential_accounts" ("user_id","provider_id");--> statement-breakpoint
CREATE INDEX "credential_accounts_gitlab_instance_idx" ON "credential_accounts" ("gitlab_instance_id");--> statement-breakpoint
CREATE INDEX "gitlab_instance_reservations_account_idx" ON "gitlab_instance_id_reservations" ("account_id");--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD CONSTRAINT "credential_accounts_g9bryVjxpLC8_fkey" FOREIGN KEY ("gitlab_instance_id") REFERENCES "account_integrations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "gitlab_instance_id_reservations" ADD CONSTRAINT "gitlab_instance_id_reservations_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "instance_settings" ADD CONSTRAINT "instance_settings_auth_config_shape" CHECK ("key" <> 'auth_config' OR (
        "value" ? 'revision'
        AND jsonb_typeof("value"->'revision') = 'number'
        AND "value"->>'revision' ~ '^[0-9]+$'
        AND ("value"->>'revision')::numeric <= 9007199254740991
      ));--> statement-breakpoint
ALTER TABLE "account_integrations" DROP CONSTRAINT "account_integrations_provider_shape_v2_check", ADD CONSTRAINT "account_integrations_provider_shape_v2_check" CHECK (("provider" = 'slack'
          AND "config" IS NULL AND "external_id" IS NULL
          AND "alias" IS NULL
          AND "url" IS NULL
          AND "auth_type" IS NULL
          AND "oauth_client_id" IS NULL
          AND "oauth_scopes" IS NULL
          AND "oauth_client_source" IS NULL
          AND "oauth_client_redirect_uri" IS NULL
          AND "oauth_client_scope" IS NULL)
        OR ("provider" = 'mcp'
          AND "config" IS NULL AND "external_id" IS NULL
          AND "alias" IS NOT NULL
          AND "url" IS NOT NULL
          AND "auth_type" IS NOT NULL)
        OR ("provider"::text = 'gitlab_instance'
          AND "external_id" IS NOT NULL AND "config" IS NOT NULL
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
          AND "oauth_client_scope" IS NULL));--> statement-breakpoint
ALTER TABLE "instance_settings" DROP CONSTRAINT "instance_settings_key_check", ADD CONSTRAINT "instance_settings_key_check" CHECK ("key" IN ('github_app', 'auth_config'));