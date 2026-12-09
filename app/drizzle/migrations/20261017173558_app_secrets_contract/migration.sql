ALTER TABLE "credential_accounts" DROP CONSTRAINT "credential_accounts_access_token_encrypted";--> statement-breakpoint
ALTER TABLE "credential_accounts" DROP CONSTRAINT "credential_accounts_refresh_token_encrypted";--> statement-breakpoint
ALTER TABLE "credential_accounts" DROP CONSTRAINT "credential_accounts_id_token_encrypted";--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" DROP CONSTRAINT "mcp_oauth_pending_code_verifier_encrypted";--> statement-breakpoint
ALTER TABLE "project_api_keys" DROP CONSTRAINT "project_api_keys_webhook_auth_value_encrypted";--> statement-breakpoint
ALTER TABLE "projects" DROP CONSTRAINT "projects_webhook_secret_encrypted";--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" DROP CONSTRAINT "slack_installation_secrets_bot_token_encrypted";--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" DROP CONSTRAINT "slack_installation_secrets_signing_secret_encrypted";--> statement-breakpoint
ALTER TABLE "task_effects" DROP CONSTRAINT "task_effects_callback_auth_encrypted";--> statement-breakpoint
ALTER TABLE "user_push_subscriptions" DROP CONSTRAINT "user_push_subscriptions_auth_encrypted";--> statement-breakpoint
ALTER TABLE "credential_accounts" DROP COLUMN "access_token";--> statement-breakpoint
ALTER TABLE "credential_accounts" DROP COLUMN "refresh_token";--> statement-breakpoint
ALTER TABLE "credential_accounts" DROP COLUMN "id_token";--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" DROP COLUMN "code_verifier";--> statement-breakpoint
ALTER TABLE "project_api_keys" DROP COLUMN "webhook_auth_value";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "webhook_secret";--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" DROP COLUMN "bot_token";--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" DROP COLUMN "signing_secret";--> statement-breakpoint
ALTER TABLE "user_push_subscriptions" DROP COLUMN "auth";--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ALTER COLUMN "code_verifier_ciphertext" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ALTER COLUMN "bot_token_ciphertext" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ALTER COLUMN "bot_token_fingerprint" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ALTER COLUMN "signing_secret_ciphertext" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "user_push_subscriptions" ALTER COLUMN "auth_ciphertext" SET NOT NULL;