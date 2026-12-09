DROP INDEX "integration_receipts_taskless_expiry_idx";--> statement-breakpoint
CREATE INDEX "integration_receipts_taskless_expiry_idx" ON "integration_receipts" ("created_at","id") WHERE "owner_task_id" IS NULL;--> statement-breakpoint
ALTER TABLE "integration_receipts" DROP CONSTRAINT "integration_receipts_tSd6kWTWiuFn_fkey";--> statement-breakpoint
DROP TABLE "project_api_keys";--> statement-breakpoint
DROP INDEX "integration_receipts_project_api_key_idx";--> statement-breakpoint
ALTER TABLE "analytics_archived_tasks" ALTER COLUMN "source" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "source" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "source" DROP DEFAULT;--> statement-breakpoint
DROP TYPE "task_source";--> statement-breakpoint
CREATE TYPE "task_source" AS ENUM('user', 'slack', 'github', 'gitlab', 'webhook', 'schedule');--> statement-breakpoint
ALTER TABLE "analytics_archived_tasks" ALTER COLUMN "source" SET DATA TYPE "task_source" USING "source"::"task_source";--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "source" SET DATA TYPE "task_source" USING "source"::"task_source";--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "source" SET DEFAULT 'user'::"task_source";--> statement-breakpoint
ALTER TABLE "integration_receipts" DROP COLUMN "project_api_key_id";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "external_id";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "inputs";
