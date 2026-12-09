ALTER TABLE "project_members" ADD COLUMN "git_email" text;--> statement-breakpoint
ALTER TABLE "project_members" ADD COLUMN "in_directory" boolean DEFAULT true NOT NULL;