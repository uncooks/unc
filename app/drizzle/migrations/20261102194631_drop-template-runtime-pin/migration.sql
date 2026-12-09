ALTER TABLE "project_template_revisions" DROP CONSTRAINT "project_template_revisions_runtime_id_runtimes_id_fkey";--> statement-breakpoint
ALTER TABLE "project_template_revisions" DROP COLUMN "runtime_id";--> statement-breakpoint
ALTER TABLE "slack_project_binding_settings" DROP COLUMN "dm_personal_runtime";