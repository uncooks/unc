CREATE TABLE "account_integration_entities" (
	"id" text PRIMARY KEY,
	"account_integration_id" text NOT NULL,
	"kind" text NOT NULL,
	"external_id" text NOT NULL,
	"name" text,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_integration_entities_kind_check" CHECK ("kind" IN ('channel', 'user')),
	CONSTRAINT "account_integration_entities_external_id_check" CHECK (length("external_id") > 0),
	CONSTRAINT "account_integration_entities_name_check" CHECK ("name" IS NULL OR length("name") > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "account_integration_entities_key_uidx" ON "account_integration_entities" ("account_integration_id","kind","external_id");--> statement-breakpoint
ALTER TABLE "account_integration_entities" ADD CONSTRAINT "account_integration_entities_integration_fkey" FOREIGN KEY ("account_integration_id") REFERENCES "account_integrations"("id") ON DELETE CASCADE;