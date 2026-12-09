-- Populate the new claim tuple for acknowledged rows before its all-or-none constraint is installed.
-- The delivery-shape constraint guarantees both source values are non-null for these rows.
UPDATE "pending_agent_inputs"
SET
  "dispatch_claimed_at" = "delivered_at",
  "sent_spawn_incarnation_id" = "delivered_spawn_incarnation_id"
WHERE "delivery_attempt_id" IS NOT NULL
  AND (
    "dispatch_claimed_at" IS NULL
    OR "sent_spawn_incarnation_id" IS NULL
  );
