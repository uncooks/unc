-- Source-less forge outputs and their exact Result dependencies are unsupported.
-- Delete leaves first; retain every unrelated Result item, artifact and task.
DO $$
DECLARE
  artifact_ids text[];
  item_ids text[];
  publication_ids text[];
  receipt_ids text[];
  review_ids text[];
BEGIN
  SELECT array_agg("id") INTO artifact_ids FROM "artifacts"
  WHERE "type" IN ('pr', 'branch-pushed')
  AND NOT COALESCE(
    jsonb_typeof("ref_data"->'repository') = 'object'
    AND "ref_data"->'repository'->>'provider' IN ('github', 'gitlab')
    AND jsonb_typeof("ref_data"->'repository'->'host') = 'string'
    AND length("ref_data"->'repository'->>'host') > 0
    AND jsonb_typeof("ref_data"->'repository'->'forgeRepoId') = 'string'
    AND length("ref_data"->'repository'->>'forgeRepoId') > 0,
    false
  );
  SELECT array_agg("id") INTO item_ids FROM "result_items"
    WHERE "artifact_id" = ANY(artifact_ids);
  SELECT array_agg("id") INTO publication_ids FROM "result_attempt_publications"
    WHERE "primary_item_id" = ANY(item_ids);
  SELECT array_agg("id") INTO receipt_ids FROM "provider_event_receipts"
    WHERE "result_publication_id" = ANY(publication_ids);
  SELECT array_agg("id") INTO review_ids FROM "result_reviews"
    WHERE "item_id" = ANY(item_ids)
       OR "result_publication_id" = ANY(publication_ids)
       OR "provider_event_receipt_id" = ANY(receipt_ids);

  DELETE FROM "result_member_merge_commands"
    WHERE "review_id" = ANY(review_ids)
       OR "result_publication_id" = ANY(publication_ids);
  DELETE FROM "result_reviews" WHERE "id" = ANY(review_ids);
  DELETE FROM "provider_event_receipts" WHERE "id" = ANY(receipt_ids);
  DELETE FROM "result_attempt_publications" WHERE "id" = ANY(publication_ids);
  DELETE FROM "result_items" WHERE "id" = ANY(item_ids);
  DELETE FROM "artifacts" WHERE "id" = ANY(artifact_ids);
END
$$;
--> statement-breakpoint
-- Obsolete repeat effects are terminal and cannot retain a dispatch lease.
UPDATE "task_effects"
SET "state" = 'dead',
    "lease_token" = NULL,
    "lease_expires_at" = NULL,
    "last_error" = 'periodic_clone_retired',
    "updated_at" = now()
WHERE "effect_kind" = 'periodic_clone'
  AND "state" IN ('pending', 'leased', 'ambiguous');
--> statement-breakpoint
UPDATE memory_changelog c
SET project_id = t.project_id
FROM tasks t
WHERE c.project_id IS NULL AND c.task_id = t.id;
