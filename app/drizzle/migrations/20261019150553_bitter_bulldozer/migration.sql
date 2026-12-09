CREATE TABLE "onboarding_progress" (
	"id" integer PRIMARY KEY DEFAULT 1,
	"user_id" text NOT NULL,
	"account_id" text,
	"runtime_id" text,
	"step" text DEFAULT 'organization' NOT NULL,
	"sources" jsonb DEFAULT '{"github":false,"gitlab":false,"pat":false}' NOT NULL,
	"draft" jsonb DEFAULT '{"substep":"repository","source":"pat","integrationId":"","projectType":"code","slug":"","repoUrl":"","defaultBranch":"main","gitProvider":"github"}' NOT NULL,
	"last_github_outcome" jsonb,
	"revision" integer DEFAULT 0 NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "onboarding_singleton" CHECK ("id" = 1),
	CONSTRAINT "onboarding_step" CHECK ("step" in ('organization','runtime','connect','git','project'))
);
--> statement-breakpoint
ALTER TABLE "onboarding_progress" ADD CONSTRAINT "onboarding_progress_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "onboarding_progress" ADD CONSTRAINT "onboarding_progress_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "onboarding_progress" ADD CONSTRAINT "onboarding_progress_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE SET NULL;