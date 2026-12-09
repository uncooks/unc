ALTER TABLE "credential_accounts" ADD COLUMN "cloud_org_id" text;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "cloud_org_slug" text;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "cloud_scopes" text[];--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "cloud_client_id" text;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "cloud_sub" text;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "cloud_grant_id" text;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "cloud_grant_gen" bigint;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "cloud_grant_acked" boolean;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "cloud_reauth_required_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "type" text DEFAULT 'self' NOT NULL;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD CONSTRAINT "credential_accounts_unc_cloud_org" CHECK (("provider_id" = 'unc_cloud') = ("cloud_org_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "instance_settings" ADD CONSTRAINT "instance_settings_unc_cloud_encrypted" CHECK ("key" <> 'unc_cloud' OR (
        jsonb_typeof("value") = 'object'
        AND ("value"->>'client_secret_enc' IS NULL OR "value"->>'client_secret_enc' LIKE 'as1.%')
        AND ("value"->>'registration_access_token_enc' IS NULL OR "value"->>'registration_access_token_enc' LIKE 'as1.%')
        AND ("value" - ARRAY['registration_state', 'client_id', 'client_secret_enc', 'registration_access_token_enc', 'registration_client_uri', 'registered_url', 'pending_url', 'registered_at', 'capabilities', 'capabilities_fetched_at']) = '{}'::jsonb
      ));--> statement-breakpoint
ALTER TABLE "runtimes" ADD CONSTRAINT "runtimes_type_check" CHECK ("type" IN ('self', 'unc_cloud'));--> statement-breakpoint
ALTER TABLE "instance_settings" DROP CONSTRAINT "instance_settings_key_check", ADD CONSTRAINT "instance_settings_key_check" CHECK ("key" IN ('github_app', 'auth_config', 'telemetry', 'unc_cloud'));