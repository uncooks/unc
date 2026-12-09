UPDATE "agents" SET "running_ms" = 0 WHERE "running_ms" < 0;
--> statement-breakpoint
UPDATE "analytics_archived_agents" SET "running_ms" = 0 WHERE "running_ms" < 0;
