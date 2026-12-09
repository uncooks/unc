CREATE TABLE "project_wake_bots" (
	"project_id" text,
	"entity_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_wake_bots_pkey" PRIMARY KEY("project_id","entity_id")
);
--> statement-breakpoint
CREATE TABLE "task_bot_wakes" (
	"task_id" text,
	"entity_id" text,
	"delivery_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_bot_wakes_pkey" PRIMARY KEY("task_id","entity_id")
);
--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD COLUMN "wake_bot_entity_id" text;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD COLUMN "wake_bot_sponsor_user_id" text;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ADD COLUMN "bot_id" text;--> statement-breakpoint
CREATE INDEX "project_wake_bots_entity_idx" ON "project_wake_bots" ("entity_id");--> statement-breakpoint
CREATE INDEX "task_bot_wakes_entity_idx" ON "task_bot_wakes" ("entity_id");--> statement-breakpoint
CREATE INDEX "task_bot_wakes_delivery_idx" ON "task_bot_wakes" ("delivery_id");--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_deliveries_wake_bot_entity_fkey" FOREIGN KEY ("wake_bot_entity_id") REFERENCES "account_integration_entities"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" ADD CONSTRAINT "integration_deliveries_wake_bot_sponsor_fkey" FOREIGN KEY ("wake_bot_sponsor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "project_wake_bots" ADD CONSTRAINT "project_wake_bots_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_wake_bots" ADD CONSTRAINT "project_wake_bots_entity_fkey" FOREIGN KEY ("entity_id") REFERENCES "account_integration_entities"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_bot_wakes" ADD CONSTRAINT "task_bot_wakes_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_bot_wakes" ADD CONSTRAINT "task_bot_wakes_entity_id_account_integration_entities_id_fkey" FOREIGN KEY ("entity_id") REFERENCES "account_integration_entities"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_bot_wakes" ADD CONSTRAINT "task_bot_wakes_delivery_id_integration_inbox_deliveries_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "integration_inbox_deliveries"("id") ON DELETE SET NULL;