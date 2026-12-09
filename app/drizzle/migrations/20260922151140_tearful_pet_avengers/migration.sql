CREATE TABLE "project_models" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"model" text NOT NULL,
	"auto_compact_tokens" integer NOT NULL,
	"max_compactions" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_models_model_check" CHECK (char_length("model") BETWEEN 1 AND 256 AND "model" = btrim("model")),
	CONSTRAINT "project_models_auto_compact_tokens_check" CHECK ("auto_compact_tokens" BETWEEN 100000 AND 1000000),
	CONSTRAINT "project_models_max_compactions_check" CHECK ("max_compactions" BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "project_models_project_model_uidx" ON "project_models" ("project_id","model");--> statement-breakpoint
CREATE INDEX "project_models_project_idx" ON "project_models" ("project_id");--> statement-breakpoint
ALTER TABLE "project_models" ADD CONSTRAINT "project_models_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;