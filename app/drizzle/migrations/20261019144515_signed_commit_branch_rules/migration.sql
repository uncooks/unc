CREATE TABLE "project_branch_rules" (
	"project_id" text,
	"repo_url" text NOT NULL,
	"git_provider" text NOT NULL,
	"branch" text,
	"requires_signed_commits" boolean,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "project_branch_rules_pkey" PRIMARY KEY("project_id","branch")
);
--> statement-breakpoint
ALTER TABLE "project_branch_rules" ADD CONSTRAINT "project_branch_rules_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;