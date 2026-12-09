DROP TABLE "project_api_trigger_keys";--> statement-breakpoint
ALTER TABLE "project_api_keys" ADD COLUMN "template_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "project_templates" ADD CONSTRAINT "project_templates_project_id_id_unique" UNIQUE("project_id","id");--> statement-breakpoint
CREATE INDEX "project_api_keys_template_id_idx" ON "project_api_keys" ("template_id");--> statement-breakpoint
ALTER TABLE "project_api_keys" ADD CONSTRAINT "project_api_keys_template_id_project_templates_id_fkey" FOREIGN KEY ("template_id") REFERENCES "project_templates"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_api_keys" ADD CONSTRAINT "project_api_keys_D9ZsCvWyCJ9W_fkey" FOREIGN KEY ("project_id","template_id") REFERENCES "project_templates"("project_id","id") ON DELETE CASCADE;