CREATE TABLE "forge_self_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider" text NOT NULL,
	"host" text NOT NULL,
	"repo_id" text NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"sha" text,
	"push_request_id" text,
	"dispatched_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE INDEX "forge_self_operations_match_idx" ON "forge_self_operations" ("account_id","provider","host","repo_id","kind","target");--> statement-breakpoint
ALTER TABLE "forge_self_operations" ADD CONSTRAINT "forge_self_operations_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_self_operations" ADD CONSTRAINT "forge_self_operations_push_request_id_git_push_requests_id_fkey" FOREIGN KEY ("push_request_id") REFERENCES "git_push_requests"("id") ON DELETE CASCADE;