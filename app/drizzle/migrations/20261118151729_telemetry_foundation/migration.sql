CREATE TABLE "analytics_archived_documents" (
	"document_id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"archived_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telemetry_heartbeat" (
	"id" text PRIMARY KEY DEFAULT 'heartbeat',
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	"attempt_day" text,
	CONSTRAINT "telemetry_heartbeat_singleton_check" CHECK ("id" = 'heartbeat'),
	CONSTRAINT "telemetry_heartbeat_attempt_day_check" CHECK ("attempt_day" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
);
--> statement-breakpoint
ALTER TABLE "analytics_archived_agents" ADD COLUMN "last_spawn_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "analytics_archived_agents" ADD COLUMN "adapter_type" text;--> statement-breakpoint
ALTER TABLE "analytics_archived_agents" ADD COLUMN "role_is_validator" boolean;--> statement-breakpoint
ALTER TABLE "analytics_archived_agents" ADD COLUMN "role_is_coordinator" boolean;--> statement-breakpoint
ALTER TABLE "analytics_archived_tasks" ADD COLUMN "created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "analytics_archived_tasks" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "analytics_archived_tasks" ADD COLUMN "source" "task_source";--> statement-breakpoint
ALTER TABLE "analytics_archived_tasks" ADD COLUMN "validated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_archived_agents" ALTER COLUMN "token_usage" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "analytics_archived_documents_project_created_idx" ON "analytics_archived_documents" ("project_id","created_at");--> statement-breakpoint
ALTER TABLE "analytics_archived_documents" ADD CONSTRAINT "analytics_archived_documents_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "instance_settings" ADD CONSTRAINT "instance_settings_telemetry_shape" CHECK ("key" <> 'telemetry' OR (
        jsonb_typeof("value") = 'object'
        AND "value" ?& ARRAY['instance_id', 'salt', 'enabled', 'last_sent_day', 'last_sent_at']
        AND jsonb_typeof("value"->'enabled') = 'boolean'
        AND jsonb_typeof("value"->'salt') = 'string'
      ));--> statement-breakpoint
ALTER TABLE "instance_settings" DROP CONSTRAINT "instance_settings_key_check", ADD CONSTRAINT "instance_settings_key_check" CHECK ("key" IN ('github_app', 'auth_config', 'telemetry'));