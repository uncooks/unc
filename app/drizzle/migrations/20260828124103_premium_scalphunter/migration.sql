ALTER TABLE "external_identity_claims" DROP CONSTRAINT "external_identity_claims_integration_fkey";--> statement-breakpoint
ALTER TABLE "external_identity_claims" RENAME COLUMN "project_id" TO "origin_project_id";--> statement-breakpoint
ALTER TABLE "external_identity_claims" RENAME COLUMN "integration_id" TO "origin_integration_id";--> statement-breakpoint
ALTER TABLE "external_identity_claims" ADD COLUMN "account_integration_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "external_identity_claims" ALTER COLUMN "origin_project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "external_identity_claims" ALTER COLUMN "origin_integration_id" DROP NOT NULL;--> statement-breakpoint
DROP INDEX "external_identity_claims_open_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "external_identity_claims_open_uidx" ON "external_identity_claims" ("account_integration_id","external_user_id") WHERE consumed_at IS NULL;--> statement-breakpoint
ALTER TABLE "external_identity_claims" ADD CONSTRAINT "external_identity_claims_account_integration_fkey" FOREIGN KEY ("account_id","account_integration_id") REFERENCES "account_integrations"("account_id","id") ON DELETE CASCADE;