-- Read only. Stop intake, drain with the old consumers, then stop workers and
-- rerun before checkpoint. All counts must be zero. Do not clear retry/lease
-- evidence manually. Let expiring continuations finish or expire normally.
-- Reconcile or dismiss unresolved conversation roots before checkpoint.
-- Repeat after backfill. Resolve missing bases for reachable pins from frozen
-- cutover evidence for that exact repository (PR target or goal source where
-- applicable), never from a later default. Keep unverifiable history blocked.
-- Resume only with remote-aware readiness, setup and execution consumers.
SELECT
  (SELECT count(*)::int FROM integration_inbox_deliveries
   WHERE status <> 'settled' OR decision_reserved OR decision_due_at IS NOT NULL
      OR decision_claim_token IS NOT NULL OR claim_token IS NOT NULL) AS routing,
  -- The root receipt can precede the claim and outlive task closure. Count
  -- their shared claim once, even when no inbound reply has arrived.
  (SELECT count(*)::int FROM (
     SELECT id FROM task_subscriptions WHERE status = 'pending_root'
     UNION
     SELECT coalesce(root_claim_id, id) FROM integration_outbox
     WHERE op = 'create_root' AND status NOT IN ('sent', 'superseded')
       AND resolution IS DISTINCT FROM 'dismissed'
   ) roots) AS pending_roots,
  (SELECT count(*)::int FROM task_subscriptions
   WHERE status IN ('open','reopenable')
     AND LEAST(expires_at, hard_expires_at) > now()) AS expiring_holders,
  (SELECT count(*)::int FROM fork_spawn_attempts
   WHERE state IN ('waiting_slot','dispatching','reissue_pending')
      OR claim_token IS NOT NULL) AS fork_attempts,
  (SELECT count(*)::int FROM task_effects
   WHERE effect_kind = 'db_repair' AND state IN ('pending','leased','ambiguous')
     AND (payload->>'repairKey' LIKE 'fork_batch:%'
          OR payload->'dreamWake'->>'mode' = 'fork_source')) AS fork_batches,
  (SELECT count(*)::int FROM tasks t JOIN project_git_remotes r
    ON (r.project_id, r.id) = (t.project_id, t.remote_id)
   WHERE r.state <> 'retired' AND nullif(btrim(t.base_branch),'') IS NULL) AS missing_bases;
