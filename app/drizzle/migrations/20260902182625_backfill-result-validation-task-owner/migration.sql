UPDATE "result_validation_links" link
SET "validation_task_id" = validation."task_id"
FROM "validations" validation
WHERE validation."id" = link."validation_id"
  AND link."validation_task_id" IS NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "result_validation_links"
    WHERE "validation_task_id" IS NULL
  ) THEN
    RAISE EXCEPTION 'result_validation_links contains a validation without an exact task owner';
  END IF;
END
$$;
