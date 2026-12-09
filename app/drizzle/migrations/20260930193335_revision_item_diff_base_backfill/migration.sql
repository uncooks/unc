-- An attachment with no first consumed revision gets its consumed revision.
UPDATE "task_document_attachments"
SET "first_consumed_revision_id" = "consumed_revision_id"
WHERE "first_consumed_revision_id" IS NULL;--> statement-breakpoint
-- A document_revision item with no base gets the preceding version of the same
-- document. The base stays null for version 1, for a changelog `create`, and
-- for an item whose revision link is null.
UPDATE "result_items"
SET "base_document_revision_id" = "base"."id"
FROM "document_revisions" AS "item_revision"
JOIN "document_revisions" AS "base"
  ON "base"."document_id" = "item_revision"."document_id"
 AND "base"."version" = "item_revision"."version" - 1
WHERE "result_items"."registered_type" = 'document_revision'
  AND "result_items"."base_document_revision_id" IS NULL
  AND "item_revision"."document_id" = "result_items"."document_id"
  AND "item_revision"."id" = "result_items"."document_revision_id"
  AND NOT EXISTS (
    SELECT 1
    FROM "document_changelog"
    WHERE "document_changelog"."document_id_snapshot" = "item_revision"."document_id"
      AND "document_changelog"."document_version" = "item_revision"."version"
      AND "document_changelog"."action" = 'create'
  );
