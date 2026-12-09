DROP INDEX "agents_runtime_live_capacity_idx";--> statement-breakpoint
CREATE INDEX "agents_runtime_live_capacity_idx" ON "agents" ("runtime_id") WHERE "state" IN ('idle', 'working', 'dreaming');