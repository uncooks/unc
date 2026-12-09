-- Point each failed head at the delivery admitted for its current generation.
UPDATE forge_ci_head_states h
SET outcome_delivery_id = (
  SELECT d.id
  FROM integration_inbox i
  JOIN integration_inbox_deliveries d ON d.inbox_id = i.id
  WHERE i.account_id = h.account_id
    AND i.provider = h.provider
    AND i.occurrence_id = 'ci-outcome:' || h.host || ':' || h.forge_repo_id || ':' || h.head_sha || ':' || h.generation
  ORDER BY (d.status <> 'settled') DESC, d.admitted_at DESC, d.id DESC
  LIMIT 1
)
WHERE h.last_outcome = 'failed' AND h.outcome_delivery_id IS NULL;
