CREATE TABLE "integration_template_seed_demands" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"project_id" text NOT NULL,
	"provider" text NOT NULL,
	"connection_key" text NOT NULL,
	"transaction_id" bigint DEFAULT txid_current() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integration_template_seed_states" (
	"project_id" text,
	"provider" text,
	"connection_key" text,
	"schema_version" integer DEFAULT 0 NOT NULL,
	"catalog_version" integer DEFAULT 0 NOT NULL,
	"retry_after" timestamp with time zone,
	CONSTRAINT "integration_template_seed_states_pkey" PRIMARY KEY("project_id","provider","connection_key")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "integration_template_seed_demands_target_tx_uidx" ON "integration_template_seed_demands" ("project_id","provider","connection_key","transaction_id");--> statement-breakpoint
ALTER TABLE "integration_template_seed_demands" ADD CONSTRAINT "integration_template_seed_demands_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_template_seed_states" ADD CONSTRAINT "integration_template_seed_states_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;