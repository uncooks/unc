CREATE TYPE "project_serial_kind" AS ENUM('task', 'plan', 'result', 'validation', 'observation', 'document');--> statement-breakpoint
CREATE TABLE "project_serials" (
	"project_id" text,
	"kind" "project_serial_kind",
	"value" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "project_serials_pkey" PRIMARY KEY("project_id","kind")
);
--> statement-breakpoint
ALTER TABLE "document_observations" ADD COLUMN "number" integer;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "source_task_number" integer;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "revision" integer;--> statement-breakpoint
ALTER TABLE "task_plan_cycle_claims" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "task_plan_cycle_claims" ADD COLUMN "number" integer;--> statement-breakpoint
ALTER TABLE "task_results" ADD COLUMN "number" integer;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "artifact_ids" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "number" integer;