CREATE TABLE "mcp_config_deliveries" (
	"agent_id" integer PRIMARY KEY,
	"runtime_id" text NOT NULL,
	"execution_generation" integer NOT NULL,
	"spawn_incarnation_id" text NOT NULL,
	"revision" bigint NOT NULL,
	"command_id" text NOT NULL,
	"servers" jsonb NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text
);
--> statement-breakpoint
CREATE INDEX "mcp_config_deliveries_due_idx" ON "mcp_config_deliveries" ("due_at","agent_id");--> statement-breakpoint
ALTER TABLE "mcp_config_deliveries" ADD CONSTRAINT "mcp_config_deliveries_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;