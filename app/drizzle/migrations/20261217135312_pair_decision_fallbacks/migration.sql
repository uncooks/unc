-- Matched, stopped upgrade. Only the exact recorded successor can witness routing.
WITH RECURSIVE roots AS MATERIALIZED (
  SELECT id, account_id, decision_key, decision_generation AS generation,
         decision_state AS state,
         (decision_state->>'nextSequence')::integer AS boundary,
         greatest((decision_state->>'fallbackThrough')::integer,
                  (decision_state->>'drainedThrough')::integer) AS proven
  FROM integration_inbox_deliveries
  WHERE decision_group_id IS NULL AND decision_state IS NOT NULL
), legacy AS (
  SELECT *, (state->>'fallbackRootId')::uuid AS target
  FROM roots
  WHERE state->>'phase' = 'failed' AND state->>'fallbackRootId' IS NOT NULL
    AND NOT (state ? 'fallbackGeneration' OR state ? 'missingFallback')
), links AS (
  SELECT p.id, p.generation, p.boundary, c.id AS child, c.generation AS child_generation
  FROM legacy p JOIN roots c ON c.id = p.target
    AND c.account_id = p.account_id AND c.decision_key = p.decision_key
    AND c.generation = p.generation + 1 AND c.boundary >= p.boundary
  WHERE p.proven < p.boundary - 1 AND NOT c.state ? 'fallbackParent'
), isolated AS (
  SELECT p.id, p.target AS missing, p.proven
  FROM legacy p
  WHERE p.proven < p.boundary - 1 AND NOT EXISTS (
    SELECT FROM integration_inbox_deliveries d WHERE d.id = p.target
  )
  UNION ALL
  SELECT p.id, i.missing, greatest(p.proven, least(p.boundary - 1, i.proven))
  FROM isolated i JOIN links e ON e.child = i.id JOIN legacy p ON p.id = e.id
  WHERE i.proven < p.boundary - 1 AND NOT EXISTS (
    SELECT FROM integration_inbox_deliveries d
    WHERE coalesce(d.decision_group_id, d.id) = i.id
      -- Rearms inside the proven prefix retain their own delivery demand.
      AND d.decision_sequence > greatest(p.proven, i.proven)
      AND d.decision_sequence < p.boundary AND d.status <> 'settled'
  )
), changes AS (
  SELECT r.id,
    CASE WHEN outgoing.id IS NULL THEN '{}'::jsonb ELSE
      jsonb_build_object('fallbackGeneration', outgoing.child_generation) END ||
    CASE WHEN incoming.id IS NULL THEN '{}'::jsonb ELSE
      jsonb_build_object('fallbackParent', jsonb_build_object('id', incoming.id,
        'generation', incoming.generation, 'boundary', incoming.boundary)) END ||
    CASE WHEN i.id IS NULL THEN '{}'::jsonb ELSE
      jsonb_build_object('missingFallback', i.missing, 'fallbackThrough', i.proven) END AS patch,
    i.id IS NOT NULL OR p.proven >= p.boundary - 1 AS quiet
  FROM roots r
  LEFT JOIN links incoming ON incoming.child = r.id
  LEFT JOIN links outgoing ON outgoing.id = r.id
  LEFT JOIN isolated i ON i.id = r.id
  LEFT JOIN legacy p ON p.id = r.id
)
UPDATE integration_inbox_deliveries d
SET decision_state = d.decision_state || c.patch,
    decision_due_at = CASE WHEN c.quiet AND NOT d.decision_reserved
      AND d.decision_claim_token IS NULL AND d.decision_retry_attempts = 0
      AND d.decision_retry_not_before IS NULL AND d.decision_retry_gave_up_at IS NULL
      AND NOT EXISTS (
        SELECT FROM integration_inbox_deliveries m
        WHERE coalesce(m.decision_group_id, m.id) = d.id
          AND m.decision_sequence IS NOT NULL AND m.status <> 'settled'
      ) THEN NULL ELSE d.decision_due_at END
FROM changes c WHERE c.id = d.id AND (c.patch <> '{}'::jsonb OR c.quiet);
