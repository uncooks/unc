DROP TABLE "document_sections";--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "body" text NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" DROP COLUMN "search_vec";--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "search_vec" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(body, '')), 'B')) STORED;--> statement-breakpoint
ALTER TABLE "documents" DROP COLUMN "canvas_section_map";--> statement-breakpoint
CREATE INDEX "documents_search_vec_idx" ON "documents" USING gin ("search_vec");