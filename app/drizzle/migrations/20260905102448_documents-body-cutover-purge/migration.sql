-- Documents move from section rows to one `documents.body` column with no
-- backfill: every existing document, its revisions, observations, bindings
-- and the rows that pin them are deleted so the next migration can add
-- `body NOT NULL`. Orphaned Slack canvases are accepted.
--
-- `DELETE FROM documents` does not cascade through the chain below — every
-- link is `ON DELETE RESTRICT` — so the purge walks it leaf-first. Each
-- statement is scoped to rows that reference a document, a revision, an
-- observation or a receipt that itself references one; nothing else moves.
--
-- Result reviews are the deepest leaf: `result_review_command_receipts` and
-- `result_member_merge_commands` restrict on `review_id`, and their shape
-- checks forbid a committed row without one, so those rows go with the review.
DELETE FROM "result_review_command_receipts"
 WHERE "review_id" IN (
   SELECT "review"."id"
     FROM "result_reviews" AS "review"
    WHERE "review"."provider_observation_id" IS NOT NULL
       OR EXISTS (
         SELECT 1
           FROM "result_items" AS "item"
          WHERE "item"."attempt_id" = "review"."attempt_id"
            AND "item"."id" = "review"."item_id"
            AND (
              "item"."document_revision_id" IS NOT NULL
              OR "item"."provider_observation_id" IS NOT NULL
              OR EXISTS (
                SELECT 1
                  FROM "integration_action_receipts" AS "receipt"
                 WHERE "receipt"."project_id" = "item"."project_id"
                   AND "receipt"."id" = "item"."action_receipt_id"
                   AND (
                     "receipt"."document_binding_id" IS NOT NULL
                     OR "receipt"."resulting_observation_id" IS NOT NULL
                   )
              )
            )
       )
 );--> statement-breakpoint
DELETE FROM "result_member_merge_commands"
 WHERE "review_id" IN (
   SELECT "review"."id"
     FROM "result_reviews" AS "review"
    WHERE "review"."provider_observation_id" IS NOT NULL
       OR EXISTS (
         SELECT 1
           FROM "result_items" AS "item"
          WHERE "item"."attempt_id" = "review"."attempt_id"
            AND "item"."id" = "review"."item_id"
            AND (
              "item"."document_revision_id" IS NOT NULL
              OR "item"."provider_observation_id" IS NOT NULL
              OR EXISTS (
                SELECT 1
                  FROM "integration_action_receipts" AS "receipt"
                 WHERE "receipt"."project_id" = "item"."project_id"
                   AND "receipt"."id" = "item"."action_receipt_id"
                   AND (
                     "receipt"."document_binding_id" IS NOT NULL
                     OR "receipt"."resulting_observation_id" IS NOT NULL
                   )
              )
            )
       )
 );--> statement-breakpoint
DELETE FROM "result_reviews" AS "review"
 WHERE "review"."provider_observation_id" IS NOT NULL
    OR EXISTS (
      SELECT 1
        FROM "result_items" AS "item"
       WHERE "item"."attempt_id" = "review"."attempt_id"
         AND "item"."id" = "review"."item_id"
         AND (
           "item"."document_revision_id" IS NOT NULL
           OR "item"."provider_observation_id" IS NOT NULL
           OR EXISTS (
             SELECT 1
               FROM "integration_action_receipts" AS "receipt"
              WHERE "receipt"."project_id" = "item"."project_id"
                AND "receipt"."id" = "item"."action_receipt_id"
                AND (
                  "receipt"."document_binding_id" IS NOT NULL
                  OR "receipt"."resulting_observation_id" IS NOT NULL
                )
           )
         )
    );--> statement-breakpoint
-- `result_items_exactly_one_source_check` forbids nulling the source, so the
-- item row goes rather than its pointer.
DELETE FROM "result_items" AS "item"
 WHERE "item"."document_revision_id" IS NOT NULL
    OR "item"."provider_observation_id" IS NOT NULL
    OR EXISTS (
      SELECT 1
        FROM "integration_action_receipts" AS "receipt"
       WHERE "receipt"."project_id" = "item"."project_id"
         AND "receipt"."id" = "item"."action_receipt_id"
         AND (
           "receipt"."document_binding_id" IS NOT NULL
           OR "receipt"."resulting_observation_id" IS NOT NULL
         )
    );--> statement-breakpoint
DELETE FROM "integration_action_receipt_steps" AS "step"
 WHERE "step"."read_back_observation_id" IS NOT NULL
    OR EXISTS (
      SELECT 1
        FROM "integration_action_receipts" AS "receipt"
       WHERE "receipt"."project_id" = "step"."project_id"
         AND "receipt"."id" = "step"."receipt_id"
         AND (
           "receipt"."document_binding_id" IS NOT NULL
           OR "receipt"."resulting_observation_id" IS NOT NULL
         )
    );--> statement-breakpoint
DELETE FROM "integration_action_receipts"
 WHERE "document_binding_id" IS NOT NULL
    OR "resulting_observation_id" IS NOT NULL;--> statement-breakpoint
-- Observations cascade from their binding. The reverse order is not
-- available: `document_bindings.current_observation_id` restricts the delete
-- of the observation it points at.
DELETE FROM "document_bindings";--> statement-breakpoint
DELETE FROM "task_document_attachments";--> statement-breakpoint
DELETE FROM "document_changelog" WHERE "document_id" IS NOT NULL;--> statement-breakpoint
DELETE FROM "document_revisions";--> statement-breakpoint
DELETE FROM "documents";--> statement-breakpoint
-- The canvas mirror sweep reads these per-document entries from the project
-- flags; an entry for a document that no longer exists would be claimed and
-- retried forever.
UPDATE "projects"
   SET "flags" = "flags" - 'canvasMirrors' - 'canvasMirrorRefresh'
 WHERE "flags" ?| ARRAY['canvasMirrors', 'canvasMirrorRefresh'];--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "documents") THEN
    RAISE EXCEPTION 'documents remain after the body cutover purge';
  END IF;
END
$$;
