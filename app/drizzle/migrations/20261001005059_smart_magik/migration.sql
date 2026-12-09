CREATE TABLE "slack_review_capabilities" (
	"id" text PRIMARY KEY,
	"token_hash" text NOT NULL,
	"account_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"project_integration_id" text NOT NULL,
	"external_workspace_id" text NOT NULL,
	"external_user_id" text NOT NULL,
	"user_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_review_capabilities_ttl_check" CHECK ("expires_at" <= "created_at" + interval '10 minutes')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "slack_review_capabilities_token_hash_uidx" ON "slack_review_capabilities" ("token_hash");--> statement-breakpoint
CREATE INDEX "slack_review_capabilities_expires_idx" ON "slack_review_capabilities" ("expires_at");--> statement-breakpoint
CREATE INDEX "slack_review_capabilities_attempt_idx" ON "slack_review_capabilities" ("attempt_id");--> statement-breakpoint
ALTER TABLE "slack_review_capabilities" ADD CONSTRAINT "slack_review_capabilities_installation_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_review_capabilities" ADD CONSTRAINT "slack_review_capabilities_binding_fkey" FOREIGN KEY ("project_id","project_integration_id") REFERENCES "project_integrations"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_review_capabilities" ADD CONSTRAINT "slack_review_capabilities_member_fkey" FOREIGN KEY ("account_id","user_id") REFERENCES "members"("organization_id","user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_review_capabilities" ADD CONSTRAINT "slack_review_capabilities_attempt_fkey" FOREIGN KEY ("project_id","attempt_id") REFERENCES "result_attempts"("project_id","id") ON DELETE CASCADE;