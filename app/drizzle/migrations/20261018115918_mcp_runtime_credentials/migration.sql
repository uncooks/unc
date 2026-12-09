CREATE SEQUENCE "public"."mcp_config_revision_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
ALTER TABLE "integration_oauth_tokens" ADD COLUMN "credential_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_oauth_tokens" ADD COLUMN "refresh_lease_id" text;--> statement-breakpoint
ALTER TABLE "integration_oauth_tokens" ADD COLUMN "refresh_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "integration_oauth_tokens" ADD COLUMN "refresh_runtime_id" text;--> statement-breakpoint
ALTER TABLE "integration_oauth_tokens" ADD COLUMN "needs_reauth_at" timestamp with time zone;