CREATE TABLE "unc_cloud_sync" (
	"id" text PRIMARY KEY DEFAULT 'sync',
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_expires_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"last_error" text,
	"registration_lease_token" text,
	"registration_lease_expires_at" timestamp with time zone,
	CONSTRAINT "unc_cloud_sync_singleton_check" CHECK ("id" = 'sync')
);
--> statement-breakpoint
ALTER TABLE "instance_settings" DROP CONSTRAINT "instance_settings_unc_cloud_encrypted", ADD CONSTRAINT "instance_settings_unc_cloud_encrypted" CHECK ("key" <> 'unc_cloud' OR (
        jsonb_typeof("value") = 'object'
        AND ("value"->>'client_secret_enc' IS NULL OR "value"->>'client_secret_enc' LIKE 'as1.%')
        AND ("value"->>'registration_access_token_enc' IS NULL OR "value"->>'registration_access_token_enc' LIKE 'as1.%')
        AND ("value" - ARRAY['registration_state', 'client_id', 'client_secret_enc', 'registration_access_token_enc', 'registration_client_uri', 'registered_url', 'pending_url', 'registered_at', 'registration_invalid_reason', 'registration_invalid_at', 'capabilities', 'capabilities_fetched_at', 'capabilities_client_id']) = '{}'::jsonb
      ));