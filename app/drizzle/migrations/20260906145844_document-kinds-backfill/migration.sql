LOCK TABLE "documents" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
-- Every project gets the reserved `general` kind. `projects` has no soft-delete
-- column and a hub is an ordinary row, so the unfiltered SELECT is the whole set.
-- The id is derived rather than generated: no migration here calls
-- `gen_random_uuid()`, and a deterministic id makes this replayable to the same
-- state.
INSERT INTO "document_kinds" ("id", "project_id", "name", "description")
SELECT 'dockind_' || md5("projects"."id" || ':general'),
       "projects"."id",
       'general',
       'Documents that do not fall under a more specific kind.'
FROM "projects"
ON CONFLICT ("project_id", "name") DO NOTHING;--> statement-breakpoint
-- The six shipped labels were our guesses, not any project's vocabulary. They
-- collapse onto `general`; a project defines its own kinds from there.
UPDATE "documents" SET "kind" = 'general' WHERE "kind" <> 'general';
