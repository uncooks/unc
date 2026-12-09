-- Every project gets the reserved `canvas` kind. `projects` has no soft-delete
-- column and a hub is an ordinary row, so the unfiltered SELECT is the whole set.
-- The id is derived, as in the `general` backfill, so replay reaches the same
-- state. A project that already defined its own `canvas` kind keeps that row,
-- which becomes the reserved one.
INSERT INTO "document_kinds" ("id", "project_id", "name", "description")
SELECT 'dockind_' || md5("projects"."id" || ':canvas'),
       "projects"."id",
       'canvas',
       'Scratch space for reports and collaboration, synced to Slack Canvas.'
FROM "projects"
ON CONFLICT ("project_id", "name") DO NOTHING;
