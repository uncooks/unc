LOCK TABLE "integration_action_receipts" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "integration_action_receipt_steps" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "integration_action_receipt_steps" AS "step"
    LEFT JOIN "integration_action_receipts" AS "receipt"
      ON "receipt"."id" = "step"."receipt_id"
    WHERE "receipt"."id" IS NULL
       OR "step"."sequence" <= 0
       OR "step"."logical_region_kind" IS NULL
       OR "step"."logical_region_kind" = ''
       OR "step"."logical_region_id" IS NULL
       OR "step"."logical_region_id" = ''
       OR "step"."logical_intent_hash" IS NULL
       OR btrim("step"."logical_intent_hash") !~ '^[a-f0-9]{64}$'
       OR (
         (
           "step"."logical_intent" IS NULL
           OR jsonb_typeof("step"."logical_intent") <> 'object'
           OR jsonb_typeof("step"."logical_intent" -> 'action') <> 'string'
         )
         AND (
           "step"."provider_payload_hash" IS NULL
           OR btrim("step"."provider_payload_hash") !~ '^[a-f0-9]{64}$'
         )
       )
       OR (
         "step"."logical_intent" IS NOT NULL
         AND jsonb_typeof("step"."logical_intent") = 'object'
         AND jsonb_typeof("step"."logical_intent" -> 'action') = 'string'
         AND NOT (
           (
             "step"."logical_region_kind" = 'title'
             AND "step"."logical_intent" ->> 'action' = 'rename'
           )
           OR (
             "step"."logical_region_kind" = 'section'
             AND "step"."logical_intent" ->> 'action' IN (
               'rebuild',
               'insert_section',
               'move_section_delete',
               'move_section_insert',
               'replace_section',
               'delete_replaced_tail',
               'delete_section_block'
             )
           )
         )
       )
  ) THEN
    RAISE EXCEPTION 'invalid provider action step evidence for logical key backfill';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (
      SELECT
        "step"."id",
        encode(
          sha256(
            convert_to(
              '['
              || to_jsonb("step"."receipt_id")::text
              || ','
              || "step"."sequence"::text
              || ','
              || to_jsonb("step"."logical_region_kind")::text
              || ','
              || to_jsonb("step"."logical_region_id")::text
              || ','
              || to_jsonb(btrim("step"."logical_intent_hash"))::text
              || ']',
              'UTF8'
            )
          ),
          'hex'
        ) AS "expected_key"
      FROM "integration_action_receipt_steps" AS "step"
    ) AS "reconstructed"
    JOIN "integration_action_receipt_steps" AS "step"
      ON "step"."id" = "reconstructed"."id"
    WHERE "step"."logical_step_key" IS NOT NULL
      AND btrim("step"."logical_step_key") <> "reconstructed"."expected_key"
  ) THEN
    RAISE EXCEPTION 'invalid partial provider action step logical key backfill';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (
      SELECT
        "step"."receipt_id",
        encode(
          sha256(
            convert_to(
              '['
              || to_jsonb("step"."receipt_id")::text
              || ','
              || "step"."sequence"::text
              || ','
              || to_jsonb("step"."logical_region_kind")::text
              || ','
              || to_jsonb("step"."logical_region_id")::text
              || ','
              || to_jsonb(btrim("step"."logical_intent_hash"))::text
              || ']',
              'UTF8'
            )
          ),
          'hex'
        ) AS "expected_key"
      FROM "integration_action_receipt_steps" AS "step"
    ) AS "reconstructed"
    GROUP BY "receipt_id", "expected_key"
    HAVING count(*) <> 1
  ) THEN
    RAISE EXCEPTION 'duplicate provider action step logical key backfill';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "integration_action_receipt_steps"
    GROUP BY "receipt_id", "sequence"
    HAVING count(*) <> 1
  ) THEN
    RAISE EXCEPTION 'invalid provider action step sequence evidence for logical key backfill';
  END IF;
END
$$;--> statement-breakpoint
WITH "reconstructed" AS (
  SELECT
    "step"."id",
    encode(
      sha256(
        convert_to(
          '['
          || to_jsonb("step"."receipt_id")::text
          || ','
          || "step"."sequence"::text
          || ','
          || to_jsonb("step"."logical_region_kind")::text
          || ','
          || to_jsonb("step"."logical_region_id")::text
          || ','
          || to_jsonb(btrim("step"."logical_intent_hash"))::text
          || ']',
          'UTF8'
        )
      ),
      'hex'
    ) AS "expected_key"
  FROM "integration_action_receipt_steps" AS "step"
)
UPDATE "integration_action_receipt_steps" AS "step"
SET "logical_step_key" = "reconstructed"."expected_key"
FROM "reconstructed"
WHERE "step"."id" = "reconstructed"."id"
  AND "step"."logical_step_key" IS NULL;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "integration_action_receipt_steps"
    WHERE "logical_step_key" IS NULL
  ) THEN
    RAISE EXCEPTION 'incomplete provider action step logical key backfill';
  END IF;
END
$$;
