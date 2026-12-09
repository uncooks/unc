ALTER TABLE "projects" ADD COLUMN "harness_settings" jsonb;--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "include_co_authored_by";