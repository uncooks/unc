ALTER TABLE "documents" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "released_by_user_id" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "release_rationale" text;--> statement-breakpoint
CREATE INDEX "documents_released_idx" ON "documents" ("id") WHERE "retention_state" = 'released';--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_released_by_user_id_users_id_fkey" FOREIGN KEY ("released_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_release_state_check" CHECK (("retention_state" = 'released') = ("released_at" IS NOT NULL) AND ("released_at" IS NOT NULL OR ("released_by_user_id" IS NULL AND "release_rationale" IS NULL)));