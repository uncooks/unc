-- Step G repeats this backfill immediately before dropping the receipt table, so rows
-- delivered between the two deployments are included. Per-message null gating keeps both runs safe.
UPDATE "inbound_provider_messages" AS "message"
SET "delivered_at" = "receipt"."delivered_at"
FROM "task_input_receipts" AS "receipt"
WHERE "receipt"."source_kind" = 'provider_conversation'
  AND "receipt"."command_id" = "message"."marker_event_id"
  AND "receipt"."status" = 'delivered'
  AND "receipt"."delivered_at" IS NOT NULL
  AND "message"."delivered_at" IS NULL;
