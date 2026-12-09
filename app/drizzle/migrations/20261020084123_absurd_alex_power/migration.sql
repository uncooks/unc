ALTER TABLE "artifacts" ADD COLUMN "present_id" text;--> statement-breakpoint
CREATE INDEX "artifacts_present_id_idx" ON "artifacts" ("present_id") WHERE "present_id" IS NOT NULL;