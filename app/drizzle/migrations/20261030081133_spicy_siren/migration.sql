CREATE TABLE "images" (
	"id" uuid PRIMARY KEY,
	"blob_id" uuid NOT NULL UNIQUE,
	"user_id" text,
	"account_id" text,
	"role_id" text,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "images_one_owner_check" CHECK (num_nonnulls("user_id", "account_id", "role_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "roles" ADD COLUMN "avatar_image" text;--> statement-breakpoint
CREATE UNIQUE INDEX "images_user_uidx" ON "images" ("user_id") WHERE "user_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "images_account_uidx" ON "images" ("account_id") WHERE "account_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "images_role_uidx" ON "images" ("role_id") WHERE "role_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "images_created_by_idx" ON "images" ("created_by");--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_blob_id_file_blobs_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_role_id_roles_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "images" ADD CONSTRAINT "images_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "file_blobs" DROP CONSTRAINT "file_blobs_kind_check", ADD CONSTRAINT "file_blobs_kind_check" CHECK ("kind" IN ('upload','artifact','session-export','slack-staging','image'));