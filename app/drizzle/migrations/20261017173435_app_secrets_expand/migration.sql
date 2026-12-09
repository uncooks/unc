ALTER TABLE "credential_accounts" ADD COLUMN "access_token_ciphertext" text;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "refresh_token_ciphertext" text;--> statement-breakpoint
ALTER TABLE "credential_accounts" ADD COLUMN "id_token_ciphertext" text;--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ADD COLUMN "code_verifier_ciphertext" text;--> statement-breakpoint
ALTER TABLE "project_api_keys" ADD COLUMN "webhook_auth_value_ciphertext" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "webhook_secret_ciphertext" text;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ADD COLUMN "bot_token_ciphertext" text;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ADD COLUMN "bot_token_fingerprint" text;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ADD COLUMN "signing_secret_ciphertext" text;--> statement-breakpoint
ALTER TABLE "user_push_subscriptions" ADD COLUMN "auth_ciphertext" text;--> statement-breakpoint
CREATE INDEX "slack_installation_secrets_bot_token_fingerprint_idx" ON "slack_installation_secrets" ("bot_token_fingerprint");