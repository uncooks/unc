ALTER TABLE "mcp_oauth_pending" ADD COLUMN "lifecycle_revision" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ADD COLUMN "resource" text NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ADD COLUMN "authorization_server_url" text NOT NULL;