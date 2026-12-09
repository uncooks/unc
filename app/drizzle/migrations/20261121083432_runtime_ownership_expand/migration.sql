ALTER TABLE "runtimes" ADD COLUMN "account_id" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "assignee_user_id" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "agent_idle_timeout_seconds" integer DEFAULT 120 NOT NULL;--> statement-breakpoint
CREATE INDEX "runtimes_account_id_idx" ON "runtimes" ("account_id");--> statement-breakpoint
CREATE INDEX "runtimes_assignee_user_id_idx" ON "runtimes" ("assignee_user_id");--> statement-breakpoint
ALTER TABLE "runtimes" ADD CONSTRAINT "runtimes_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtimes" ADD CONSTRAINT "runtimes_assignee_user_id_users_id_fkey" FOREIGN KEY ("assignee_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtimes" ADD CONSTRAINT "runtimes_agent_idle_timeout_seconds_check" CHECK ("agent_idle_timeout_seconds" BETWEEN 30 AND 86400);