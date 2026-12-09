CREATE TABLE "project_webhook_registrations" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"repo_url" text NOT NULL,
	"provider" text NOT NULL,
	"expected_webhook_id" text,
	"webhook_id" text,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_webhook_registrations_state_check" CHECK ("state" IN ('creating', 'ready', 'failed', 'unknown')),
	CONSTRAINT "project_webhook_registrations_provider_check" CHECK ("provider" = 'gitlab')
);
--> statement-breakpoint
CREATE INDEX "project_webhook_registrations_project_idx" ON "project_webhook_registrations" ("project_id","created_at");--> statement-breakpoint
ALTER TABLE "project_webhook_registrations" ADD CONSTRAINT "project_webhook_registrations_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;