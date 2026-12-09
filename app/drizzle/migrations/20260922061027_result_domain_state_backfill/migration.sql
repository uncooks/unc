UPDATE "result_attempts" AS attempt
SET "validation_required" = (receipt."response_identity"::jsonb ->> 'validationRequired')::boolean
FROM "result_command_receipts" AS receipt
WHERE receipt."attempt_id" = attempt."id";
--> statement-breakpoint
-- Attempts synthesized by 20260902181602_result-document-integration-backfill
-- reconstruct history that predates "result_command_receipts", so they carry no
-- receipt to read the requirement from. They sit on closed tasks and can never
-- acquire a validation round, so the requirement is false. Every attempt from a
-- real submit command has a receipt, and the guard below still covers those.
UPDATE "result_attempts"
SET "validation_required" = false
WHERE "validation_required" IS NULL
  AND "id" LIKE 'attempt_backfill_%';
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "result_attempts" WHERE "validation_required" IS NULL) THEN
    RAISE EXCEPTION 'result attempt validation requirement backfill is incomplete';
  END IF;
END $$;
--> statement-breakpoint
UPDATE "result_reviews"
SET "action_revision" = 1;
--> statement-breakpoint
UPDATE "result_reviews" AS review
SET "action_revision" = (
  receipt."response_identity"::jsonb -> 'memberCompletionResponse' ->> 'actionRevision'
)::integer
FROM "result_command_receipts" AS receipt
WHERE review."decision" = 'member_completion'
  AND receipt."attempt_id" = review."attempt_id"
  AND receipt."command_id" = review."command_id" || ':server-result'
  AND receipt."response_identity"::jsonb ->> 'serverOwned' = 'true';
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "result_reviews" WHERE "action_revision" IS NULL OR "action_revision" < 1) THEN
    RAISE EXCEPTION 'result review action revision backfill is incomplete';
  END IF;
END $$;
