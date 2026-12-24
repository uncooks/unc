CREATE TABLE "agent_data_removals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"runtime_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"scope" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retry_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempted_at" timestamp with time zone,
	"last_error" text,
	"wanted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "agent_data_removals_agent_id_check" CHECK ("agent_id" > 0),
	CONSTRAINT "agent_data_removals_scope_check" CHECK ("scope" IN ('checkout', 'agent'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "agent_data_removals_runtime_agent_idx" ON "agent_data_removals" ("runtime_id","agent_id");--> statement-breakpoint
CREATE INDEX "agent_data_removals_runtime_retry_idx" ON "agent_data_removals" ("runtime_id","retry_at","id");--> statement-breakpoint
ALTER TABLE "agent_data_removals" ADD CONSTRAINT "agent_data_removals_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;