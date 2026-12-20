ALTER TABLE "artifacts" ALTER COLUMN "seq" SET NOT NULL;--> statement-breakpoint
DROP INDEX "artifacts_project_seq_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_project_seq_uidx" ON "artifacts" ("project_id","seq") WHERE "project_id" IS NOT NULL;