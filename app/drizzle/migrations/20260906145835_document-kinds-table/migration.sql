CREATE TABLE "document_kinds" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_kinds_project_name_uidx" UNIQUE("project_id","name")
);
--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "kind" SET DEFAULT 'general';--> statement-breakpoint
ALTER TABLE "document_kinds" ADD CONSTRAINT "document_kinds_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;