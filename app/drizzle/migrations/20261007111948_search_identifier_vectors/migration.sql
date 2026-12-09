ALTER TABLE "documents" DROP COLUMN "search_vec";--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "search_vec" tsvector GENERATED ALWAYS AS (unc_tsvector_join(setweight(unc_search_vec(coalesce(title, '')), 'A'), setweight(unc_search_vec(coalesce(body, '')), 'B'))) STORED;--> statement-breakpoint
ALTER TABLE "memories" DROP COLUMN "description_vec";--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "description_vec" tsvector GENERATED ALWAYS AS (unc_tsvector_join(setweight(unc_search_vec(coalesce(description, '')), 'A'), setweight(unc_search_vec(coalesce(unc_join_text(terms), '')), 'B'))) STORED;--> statement-breakpoint
ALTER TABLE "plans" DROP COLUMN "content_vec";--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "content_vec" tsvector GENERATED ALWAYS AS (setweight(unc_search_vec(coalesce(content, '')), 'D')) STORED;--> statement-breakpoint
ALTER TABLE "roles" DROP COLUMN "search_vec";--> statement-breakpoint
ALTER TABLE "roles" ADD COLUMN "search_vec" tsvector GENERATED ALWAYS AS (unc_tsvector_join(unc_tsvector_join(setweight(unc_search_vec(coalesce(name, '')), 'A'), setweight(unc_search_vec(coalesce(description, '')), 'B')), setweight(unc_search_vec(coalesce(system_prompt, '')), 'C'))) STORED;--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "search_vec";--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "search_vec" tsvector GENERATED ALWAYS AS (unc_tsvector_join(unc_tsvector_join(setweight(unc_search_vec(coalesce(title, '')), 'A'), setweight(unc_search_vec(coalesce(brief, '')), 'B')), setweight(unc_search_vec(coalesce(content, '')), 'C'))) STORED;--> statement-breakpoint
ALTER TABLE "workflows" DROP COLUMN "search_vec";--> statement-breakpoint
ALTER TABLE "workflows" ADD COLUMN "search_vec" tsvector GENERATED ALWAYS AS (unc_tsvector_join(setweight(unc_search_vec(coalesce(name, '')), 'A'), setweight(unc_search_vec(coalesce(description, '')), 'B'))) STORED;--> statement-breakpoint
DROP INDEX "events_chat_text_vec_idx";--> statement-breakpoint
CREATE INDEX "events_chat_text_vec_idx" ON "events" USING gin (unc_search_vec(coalesce("payload"->>'text', ''))) WHERE "event_type" in ('UserChat', 'AgentMessage');--> statement-breakpoint
CREATE INDEX "documents_search_vec_idx" ON "documents" USING gin ("search_vec");--> statement-breakpoint
CREATE INDEX "memories_description_vec_idx" ON "memories" USING gin ("description_vec");--> statement-breakpoint
CREATE INDEX "plans_content_vec_idx" ON "plans" USING gin ("content_vec");--> statement-breakpoint
CREATE INDEX "roles_search_vec_idx" ON "roles" USING gin ("search_vec");--> statement-breakpoint
CREATE INDEX "tasks_search_vec_idx" ON "tasks" USING gin ("search_vec");--> statement-breakpoint
CREATE INDEX "workflows_search_vec_idx" ON "workflows" USING gin ("search_vec");