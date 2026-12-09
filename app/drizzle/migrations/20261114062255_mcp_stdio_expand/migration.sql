ALTER TABLE "account_integrations" ADD COLUMN "mcp_transport" text;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "mcp_stdio_command" text;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "mcp_stdio_package" text;--> statement-breakpoint
ALTER TABLE "account_integrations" ADD COLUMN "mcp_stdio_args" jsonb;