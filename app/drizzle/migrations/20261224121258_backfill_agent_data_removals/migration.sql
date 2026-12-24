-- The release stops application writers before applying this migration. Stage
-- just the relevant effect kinds so the joins do not repeatedly scan the outbox.
CREATE TEMP TABLE legacy_agent_cleanup ON COMMIT DROP AS
WITH relevant AS MATERIALIZED (
  SELECT id, task_id, target, effect_kind, state, origin_key, origin_cycle,
         created_at, payload, result, runtime_id, agent_id,
         execution_generation, spawn_incarnation_id
  FROM task_effects
  WHERE effect_kind IN ('worktree_cleanup', 'agent_session_purge', 'task_data_purge')
     OR (effect_kind = 'runtime_stop' AND (
          payload ? 'executionInvalidationCleanup' OR payload ? 'workspaceRetention'
          OR payload->>'reason' IN (
            'execution scope invalidated', 'execution scope invalidation reconciliation',
            'successful Other scratch retention'
          )
     ))
), owners AS (
  SELECT r.*, r.target AS owner, r.payload AS address,
         r.payload->>'runtimeId' AS owner_runtime, 'worktree' AS kind
  FROM relevant r WHERE effect_kind = 'worktree_cleanup'
  UNION ALL
  SELECT r.*, j.address->>'agentId', j.address,
         CASE WHEN effect_kind = 'task_data_purge' THEN j.address->>'runtimeId'
              ELSE payload->>'runtimeId' END, 'session'
  FROM relevant r
  CROSS JOIN LATERAL (
    SELECT CASE WHEN effect_kind = 'task_data_purge' THEN payload->'sessionOwners'
                ELSE payload->'sessions' END AS entries
  ) arr
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(arr.entries) = 'array' THEN arr.entries ELSE '[null]'::jsonb END
  ) AS j(address)
  WHERE effect_kind IN ('task_data_purge', 'agent_session_purge')
  UNION ALL
  SELECT r.*, r.target, r.payload, r.runtime_id,
         CASE WHEN payload ? 'executionInvalidationCleanup'
                OR payload->>'reason' IN ('execution scope invalidated', 'execution scope invalidation reconciliation')
              THEN 'invalidation' ELSE 'kept' END
  FROM relevant r WHERE effect_kind = 'runtime_stop'
), parsed AS (
  SELECT id, task_id, target, effect_kind, kind, state, origin_key, origin_cycle, created_at,
         owner_runtime AS runtime_id,
         CASE WHEN owner ~ '^[1-9][0-9]{0,9}$' THEN
           CASE WHEN owner::bigint <= 2147483647 THEN owner::integer END
         END AS agent_id,
         CASE WHEN kind IN ('invalidation', 'kept') THEN execution_generation
              WHEN jsonb_typeof(address->'executionGeneration') = 'number'
                AND address->>'executionGeneration' ~ '^(0|[1-9][0-9]{0,9})$' THEN
                CASE WHEN (address->>'executionGeneration')::bigint <= 2147483647
                     THEN (address->>'executionGeneration')::integer END
         END AS generation,
         CASE WHEN kind IN ('invalidation', 'kept') THEN spawn_incarnation_id
              ELSE address->>'spawnIncarnationId' END AS incarnation,
         kind IN ('invalidation', 'kept') OR address ? 'spawnIncarnationId' AS known_incarnation,
         CASE WHEN kind = 'worktree' AND address->'purgeSessions' = 'true'::jsonb
                OR kind IN ('session', 'invalidation') THEN 'agent' ELSE 'checkout' END AS scope,
         address->'keepWorktree' = 'true'::jsonb AS keep_worktree,
         CASE WHEN kind = 'session' AND effect_kind = 'agent_session_purge'
              THEN payload->>'parentEffectId' END AS parent_id,
         CASE WHEN kind = 'session' AND jsonb_typeof(address) = 'object' THEN address - 'runtimeId' END AS session_address,
         result #> '{invalidation,stopAccepted}' = 'true'::jsonb
           AND payload #> '{executionInvalidationCleanup,purgeSession}' = 'true'::jsonb AS invalidation_receipt,
         CASE kind
           WHEN 'worktree' THEN jsonb_typeof(address->'worktreePath') = 'string'
             AND jsonb_typeof(address->'runtimeId') = 'string'
             AND jsonb_typeof(address->'spawnIncarnationId') IN ('string', 'null')
             AND coalesce(jsonb_typeof(address->'purgeSessions') = 'boolean', true)
             AND coalesce(jsonb_typeof(address->'keepWorktree') = 'boolean', true)
           WHEN 'session' THEN jsonb_typeof(address->'agentId') = 'number'
             AND coalesce(jsonb_typeof(address->'spawnIncarnationId') IN ('string', 'null'), true)
             AND CASE WHEN effect_kind = 'task_data_purge' THEN target = task_id
                    AND jsonb_typeof(address->'runtimeId') = 'string'
                  ELSE jsonb_typeof(payload->'runtimeId') = 'string' END
           WHEN 'kept' THEN agent_id = target
           ELSE agent_id = target AND spawn_incarnation_id <> ''
             AND jsonb_typeof(payload #> '{executionInvalidationCleanup,worktreePath}') = 'string'
             AND jsonb_typeof(payload #> '{executionInvalidationCleanup,purgeSession}') = 'boolean'
             AND jsonb_typeof(payload #> '{executionInvalidationCleanup,supersedingExecutionGeneration}') = 'number'
         END AS valid_address,
         address ? 'executionGeneration' AS payload_has_generation
  FROM owners
)
SELECT *,
       (agent_id IS NOT NULL AND runtime_id <> '' AND valid_address
        AND incarnation IS DISTINCT FROM ''
        AND (generation >= 0 OR (kind = 'session' AND NOT payload_has_generation))
       ) IS TRUE AS recognized
FROM parsed;
--> statement-breakpoint
CREATE INDEX ON legacy_agent_cleanup (task_id, runtime_id, agent_id);
--> statement-breakpoint
ANALYZE legacy_agent_cleanup;
--> statement-breakpoint
DO $$
DECLARE unrecognized bigint;
BEGIN
  SELECT count(*) INTO unrecognized FROM legacy_agent_cleanup WHERE NOT recognized;
  IF unrecognized > 0 THEN
    RAISE NOTICE 'Agent data removal backfill: % unrecognized legacy owner records skipped', unrecognized;
  END IF;
END $$;
--> statement-breakpoint
WITH closed AS MATERIALIZED (
  SELECT s.task_id, s.cycle, s.outcome, s.finished_at, t.error_archived_at,
         close.id AS event_id,
         coalesce(close.dedupe_key LIKE 'task-lifecycle-command:retention:%', false)
           OR EXISTS (
             SELECT 1 FROM legacy_agent_cleanup p
             WHERE p.task_id = s.task_id AND p.origin_key = 'lifecycle:' || close.id
               AND p.origin_cycle = s.cycle AND p.effect_kind = 'task_data_purge' AND p.recognized
           ) AS expired
  FROM task_states s
  JOIN tasks t ON t.id = s.task_id
  LEFT JOIN LATERAL (
    SELECT min(e.id) AS id, min(e.dedupe_key) AS dedupe_key
    FROM events e
    WHERE e.lifecycle_task_id = s.task_id AND e.lifecycle_subject_kind = 'task'
      AND e.event_type = CASE s.outcome WHEN 'success' THEN 'TaskCompleted'
                            WHEN 'abandoned' THEN 'TaskCancelled' ELSE 'TaskFailed' END
      AND e.payload->>'type' = e.event_type AND e.payload->>'cycle' = s.cycle::text
      AND e.payload->>'cause' = s.closure_cause
      AND date_trunc('milliseconds', e.created_at) = date_trunc('milliseconds', s.phase_changed_at)
    HAVING count(*) = 1
  ) close ON true
  WHERE s.phase = 'closed'
), candidates AS (
  SELECT e.task_id, e.runtime_id, e.agent_id, e.generation, e.incarnation, e.known_incarnation,
         e.created_at, e.kind, e.scope, false AS projected, e.origin_cycle, e.parent_id, e.id AS effect_id,
         e.session_address, c.outcome IS DISTINCT FROM 'abandoned' AND c.error_archived_at IS NULL AS honor_kept
  FROM legacy_agent_cleanup e
  LEFT JOIN closed c ON c.task_id = e.task_id
  WHERE e.recognized AND e.kind <> 'kept' AND e.keep_worktree IS NOT TRUE
    AND (e.state <> 'succeeded' OR e.effect_kind = 'task_data_purge')
    AND (e.kind = 'invalidation' OR c.outcome IS DISTINCT FROM 'error' OR c.error_archived_at IS NOT NULL
      OR (e.origin_cycle = c.cycle AND (
        e.origin_key = 'lifecycle:' || c.event_id
        OR (e.kind = 'session' AND EXISTS (
          SELECT 1 FROM task_effects p
          WHERE p.id = e.parent_id AND p.task_id = e.task_id AND p.effect_kind = 'task_data_purge'
            AND p.origin_cycle = c.cycle AND p.origin_key = 'lifecycle:' || c.event_id
        ))
        OR (e.kind = 'worktree'
          AND starts_with(e.origin_key, 'projection:terminal-teardown:' || c.task_id || ':' || c.cycle::text || ':')
          AND e.target = ANY(string_to_array(
            substr(e.origin_key, length('projection:terminal-teardown:' || c.task_id || ':' || c.cycle::text || ':') + 1), ','))
          AND EXISTS (
            SELECT 1 FROM task_effects d
            WHERE d.task_id = c.task_id AND d.origin_key = 'lifecycle:' || c.event_id
              AND d.origin_cycle = c.cycle AND d.effect_kind = 'db_repair' AND d.target = c.task_id
              AND d.payload->>'repairKey' = 'terminal_teardown_backfill:' || c.task_id
          ))
      )))
  UNION ALL
  SELECT a.task_id, a.runtime_id, a.id, a.execution_generation,
         coalesce(a.turn_incarnation_id, a.runtime_spawn_terminal_incarnation_id), true,
         CASE WHEN c.outcome = 'error' THEN c.error_archived_at ELSE c.finished_at END,
         'closure', CASE WHEN c.expired THEN 'agent' ELSE 'checkout' END, true, c.cycle, NULL, NULL, NULL, c.outcome = 'success'
  FROM agents a JOIN closed c ON c.task_id = a.task_id
  WHERE a.runtime_id IS NOT NULL
    AND (c.outcome IN ('success', 'abandoned') OR c.error_archived_at IS NOT NULL)
    AND (c.outcome <> 'success' OR c.expired OR a.wire_name <> 'coordinator'
      OR (a.execution_repo->>'kind' = 'git'
        AND jsonb_typeof(a.execution_repo->'repoUrl') = 'string' AND a.execution_repo->>'repoUrl' <> '')
      OR EXISTS (
        SELECT 1 FROM legacy_agent_cleanup e
        WHERE e.task_id = a.task_id AND e.runtime_id = a.runtime_id AND e.agent_id = a.id
          AND e.recognized AND e.kind = 'worktree' AND e.keep_worktree IS NOT TRUE
          AND e.origin_key = 'lifecycle:' || c.event_id AND e.origin_cycle = c.cycle
          AND e.generation = a.execution_generation AND e.incarnation IS NOT DISTINCT FROM a.turn_incarnation_id
      ))
  UNION ALL
  SELECT a.task_id, a.runtime_id, a.id, a.execution_generation,
         coalesce(a.turn_incarnation_id, a.runtime_spawn_terminal_incarnation_id), true,
         coalesce(a.intentional_stop_at, a.stopped_at, a.last_spawn_at, a.created_at),
         'marker', 'agent', true, NULL, NULL, NULL, NULL, false
  FROM agents a
  WHERE a.runtime_id IS NOT NULL
    AND (a.error_type = 'execution_repo_invalidated' OR a.stop_reason = 'fork_setup_failed')
), eligible AS (
  SELECT c.*, CASE WHEN a.runtime_id = c.runtime_id THEN a.last_spawn_at END AS last_spawn_at
  FROM candidates c
  JOIN runtimes r ON r.id = c.runtime_id
  LEFT JOIN agents a ON a.id = c.agent_id
  WHERE c.created_at IS NOT NULL
    AND (a.id IS NULL OR a.task_id = c.task_id)
    -- Same generation is not a launch fence. An ended incarnation can attest a
    -- receipt, but must never override a currently reserved incarnation.
    AND NOT (a.runtime_id IS NOT DISTINCT FROM c.runtime_id AND (
      ((c.projected OR c.incarnation IS NULL) AND a.last_spawn_at > c.created_at) IS TRUE OR
      (NOT c.projected AND c.known_incarnation AND
        (a.turn_incarnation_id IS NOT NULL OR a.runtime_spawn_terminal_incarnation_id IS NOT NULL)
        AND coalesce(a.turn_incarnation_id, a.runtime_spawn_terminal_incarnation_id) IS DISTINCT FROM c.incarnation) OR
      (NOT c.known_incarnation AND a.turn_incarnation_id IS NOT NULL
        AND (a.last_spawn_at IS NULL OR a.last_spawn_at > c.created_at))
    ))
    AND NOT EXISTS (
      SELECT 1 FROM events launch
      WHERE launch.agent_id = c.agent_id AND launch.event_type = 'AgentLifecycleSpawned'
        AND launch.payload->>'runtimeId' = c.runtime_id AND launch.created_at > c.created_at
        AND (c.projected OR NOT c.known_incarnation
          OR launch.payload->>'spawnIncarnationId' IS DISTINCT FROM c.incarnation)
    )
    AND NOT EXISTS (
      SELECT 1 FROM legacy_agent_cleanup kept
      WHERE kept.task_id = c.task_id AND kept.runtime_id = c.runtime_id AND kept.agent_id = c.agent_id
        AND c.scope = 'checkout' AND c.honor_kept AND kept.kind = 'kept'
        AND kept.origin_cycle = c.origin_cycle
        AND kept.generation = c.generation AND kept.incarnation IS NOT DISTINCT FROM c.incarnation
        AND (kept.incarnation IS NOT NULL OR kept.created_at >= c.created_at)
    )
), receipts AS NOT MATERIALIZED (
  SELECT e.* FROM legacy_agent_cleanup e
  WHERE e.recognized AND e.state = 'succeeded' AND e.keep_worktree IS NOT TRUE
    AND e.known_incarnation AND e.generation IS NOT NULL
    AND (e.kind = 'worktree' OR e.invalidation_receipt
         OR e.effect_kind = 'agent_session_purge')
), unfinished AS (
  SELECT c.* FROM eligible c
  WHERE NOT EXISTS (
    -- The exact child address is a receipt even for a parent that predates
    -- incarnation fields. A parent marked succeeded is not itself a receipt.
    SELECT 1 FROM legacy_agent_cleanup child
    WHERE c.kind = 'session' AND c.parent_id IS NULL
      AND child.task_id = c.task_id AND child.runtime_id = c.runtime_id AND child.agent_id = c.agent_id
      AND child.effect_kind = 'agent_session_purge' AND child.state = 'succeeded' AND child.recognized
      AND child.origin_cycle = c.origin_cycle
      AND child.origin_key = 'task_data_purge:' || c.effect_id || ':' || c.runtime_id
      AND child.parent_id = c.effect_id AND child.session_address = c.session_address
  )
  AND NOT EXISTS (
    SELECT 1 FROM receipts r
    WHERE r.task_id = c.task_id AND r.runtime_id = c.runtime_id AND r.agent_id = c.agent_id
      AND c.known_incarnation AND r.incarnation IS NOT DISTINCT FROM c.incarnation
      AND (r.incarnation IS NOT NULL OR (r.generation = c.generation
        AND (c.last_spawn_at IS NULL OR r.created_at >= c.last_spawn_at)))
      AND (
        (r.kind <> 'session' AND (r.scope = c.scope OR r.scope = 'agent'))
        OR (r.kind = 'session' AND c.kind = 'session'
          AND (r.parent_id = coalesce(c.parent_id, c.effect_id) OR r.created_at >= c.created_at))
        OR (r.kind = 'session' AND c.kind = 'closure' AND c.scope = 'agent'
          AND EXISTS (
            SELECT 1 FROM receipts w
            WHERE w.task_id = c.task_id AND w.runtime_id = c.runtime_id AND w.agent_id = c.agent_id
              AND w.kind = 'worktree' AND w.incarnation IS NOT DISTINCT FROM c.incarnation
              AND (w.incarnation IS NOT NULL OR (w.generation = c.generation
                AND (c.last_spawn_at IS NULL OR w.created_at >= c.last_spawn_at)))
          ))
      )
  )
)
INSERT INTO agent_data_removals (runtime_id, agent_id, scope, created_at)
SELECT runtime_id, agent_id, CASE WHEN bool_or(scope = 'agent') THEN 'agent' ELSE 'checkout' END, min(created_at)
FROM unfinished
GROUP BY runtime_id, agent_id
ON CONFLICT (runtime_id, agent_id) DO UPDATE SET
  id = CASE WHEN agent_data_removals.scope = 'checkout' AND excluded.scope = 'agent'
            THEN gen_random_uuid() ELSE agent_data_removals.id END,
  created_at = least(agent_data_removals.created_at, excluded.created_at),
  retry_at = CASE WHEN agent_data_removals.scope = 'checkout' AND excluded.scope = 'agent'
                  THEN excluded.retry_at ELSE agent_data_removals.retry_at END,
  attempted_at = CASE WHEN agent_data_removals.scope = 'checkout' AND excluded.scope = 'agent'
                      THEN NULL ELSE agent_data_removals.attempted_at END,
  last_error = CASE WHEN agent_data_removals.scope = 'checkout' AND excluded.scope = 'agent'
                    THEN NULL ELSE agent_data_removals.last_error END,
  scope = CASE WHEN agent_data_removals.scope = 'agent' THEN 'agent' ELSE excluded.scope END;
--> statement-breakpoint
DELETE FROM task_effects e
WHERE e.effect_kind IN ('worktree_cleanup', 'agent_session_purge')
   OR (e.effect_kind = 'runtime_stop' AND e.state <> 'succeeded' AND (
        e.payload ? 'executionInvalidationCleanup'
        OR e.payload->>'reason' IN ('execution scope invalidated', 'execution scope invalidation reconciliation')
   ));
