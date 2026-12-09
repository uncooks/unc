CREATE TABLE "project_artifact_serials" (
	"project_id" text PRIMARY KEY,
	"value" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
DROP SEQUENCE "public"."artifact_global_serial";