-- Refresh statistics that idle due-work claims and the inbox settle sweep plan against.
ANALYZE "project_hook_cleanups";
--> statement-breakpoint
ANALYZE "external_failure_causes";
--> statement-breakpoint
ANALYZE "external_failure_blocked_work";
--> statement-breakpoint
ANALYZE "integration_inbox_deliveries";
