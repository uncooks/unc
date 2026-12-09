ALTER TYPE "template_action" RENAME TO "loop_action";--> statement-breakpoint
ALTER TABLE "integration_template_seed_demands" RENAME TO "integration_loop_seed_demands";--> statement-breakpoint
ALTER TABLE "integration_template_seed_states" RENAME TO "integration_loop_seed_states";--> statement-breakpoint
ALTER TABLE "project_template_revisions" RENAME TO "project_loop_revisions";--> statement-breakpoint
ALTER TABLE "project_templates" RENAME TO "project_loops";