ALTER TABLE "memories" DROP COLUMN "description_vec";--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "description_vec" tsvector GENERATED ALWAYS AS (setweight(unc_search_vec(coalesce(description, '')), 'A')) STORED;--> statement-breakpoint
ALTER TABLE "memories" DROP COLUMN "terms";--> statement-breakpoint
CREATE INDEX "memories_description_vec_idx" ON "memories" USING gin ("description_vec");