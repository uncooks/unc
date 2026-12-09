UPDATE "result_attempts" AS attempt
SET "cycle" = result."cycle"
FROM "task_results" AS result
WHERE attempt."result_id" = result."id"
  AND attempt."task_id" = result."task_id"
  AND attempt."project_id" = result."project_id"
  AND attempt."cycle" IS NULL;
--> statement-breakpoint
UPDATE "result_command_receipts" AS receipt
SET "cycle" = result."cycle"
FROM "task_results" AS result
WHERE receipt."result_id" = result."id"
  AND receipt."task_id" = result."task_id"
  AND receipt."project_id" = result."project_id"
  AND receipt."cycle" IS NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "result_attempts" WHERE "cycle" IS NULL) THEN
    RAISE EXCEPTION 'result_attempts cycle backfill left unmatched rows';
  END IF;
  IF EXISTS (SELECT 1 FROM "result_command_receipts" WHERE "cycle" IS NULL) THEN
    RAISE EXCEPTION 'result_command_receipts cycle backfill left unmatched rows';
  END IF;
END
$$;
