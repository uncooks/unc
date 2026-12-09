ALTER TYPE "project_serial_kind" ADD VALUE 'wireframe';--> statement-breakpoint
CREATE TABLE "task_wireframe_attachments" (
	"project_id" text NOT NULL,
	"task_id" text,
	"wireframe_id" text,
	"first_associated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_wireframe_attachments_pkey" PRIMARY KEY("task_id","wireframe_id")
);
--> statement-breakpoint
CREATE TABLE "wireframe_revisions" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"wireframe_id" text NOT NULL,
	"version" integer NOT NULL,
	"canonical_json" text NOT NULL,
	"content_hash" char(64) NOT NULL,
	"appearance_state" text NOT NULL,
	"actor_user_id" text,
	"actor_agent_id" integer,
	"acting_task_id" text,
	"base_revision_id" text,
	"rationale" text NOT NULL,
	"command_scope" text NOT NULL,
	"command_id" text NOT NULL,
	"command_request_hash" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wireframe_revisions_wireframe_version_uidx" UNIQUE("wireframe_id","version"),
	CONSTRAINT "wireframe_revisions_wireframe_id_uidx" UNIQUE("wireframe_id","id"),
	CONSTRAINT "wireframe_revisions_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "wireframe_revisions_command_uidx" UNIQUE("command_scope","command_id"),
	CONSTRAINT "wireframe_revisions_version_check" CHECK ("version" > 0),
	CONSTRAINT "wireframe_revisions_appearance_state_check" CHECK ("appearance_state" IN ('neutral', 'styled')),
	CONSTRAINT "wireframe_revisions_base_check" CHECK (("version" = 1 AND "base_revision_id" IS NULL) OR ("version" > 1 AND "base_revision_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "wireframes" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"seq" integer NOT NULL,
	"title" text NOT NULL,
	"current_revision_id" text NOT NULL,
	"current_version" integer NOT NULL,
	"source_task_id" text,
	"created_by_user_id" text,
	"created_by_agent_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wireframes_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "wireframes_project_seq_uidx" UNIQUE("project_id","seq"),
	CONSTRAINT "wireframes_seq_check" CHECK ("seq" > 0),
	CONSTRAINT "wireframes_current_version_check" CHECK ("current_version" > 0)
);
--> statement-breakpoint
CREATE INDEX "task_wireframe_attachments_wireframe_idx" ON "task_wireframe_attachments" ("wireframe_id","task_id");--> statement-breakpoint
CREATE INDEX "wireframe_revisions_project_wireframe_idx" ON "wireframe_revisions" ("project_id","wireframe_id","version");--> statement-breakpoint
CREATE INDEX "wireframes_source_task_id_idx" ON "wireframes" ("source_task_id");--> statement-breakpoint
CREATE INDEX "wireframes_project_updated_idx" ON "wireframes" ("project_id","updated_at","seq");--> statement-breakpoint
ALTER TABLE "task_wireframe_attachments" ADD CONSTRAINT "task_wireframe_attachments_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_wireframe_attachments" ADD CONSTRAINT "task_wireframe_attachments_project_wireframe_fkey" FOREIGN KEY ("project_id","wireframe_id") REFERENCES "wireframes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "wireframe_revisions" ADD CONSTRAINT "wireframe_revisions_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "wireframe_revisions" ADD CONSTRAINT "wireframe_revisions_actor_agent_id_agents_id_fkey" FOREIGN KEY ("actor_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "wireframe_revisions" ADD CONSTRAINT "wireframe_revisions_acting_task_id_tasks_id_fkey" FOREIGN KEY ("acting_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "wireframe_revisions" ADD CONSTRAINT "wireframe_revisions_project_wireframe_fkey" FOREIGN KEY ("project_id","wireframe_id") REFERENCES "wireframes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "wireframe_revisions" ADD CONSTRAINT "wireframe_revisions_base_revision_fkey" FOREIGN KEY ("wireframe_id","base_revision_id") REFERENCES "wireframe_revisions"("wireframe_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "wireframes" ADD CONSTRAINT "wireframes_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "wireframes" ADD CONSTRAINT "wireframes_source_task_id_tasks_id_fkey" FOREIGN KEY ("source_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "wireframes" ADD CONSTRAINT "wireframes_created_by_user_id_users_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "wireframes" ADD CONSTRAINT "wireframes_created_by_agent_id_agents_id_fkey" FOREIGN KEY ("created_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;