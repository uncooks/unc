-- Read only. Stop intake, drain with the old consumers, then stop workers and
-- rerun before checkpoint. All counts must be zero. Do not clear retry/lease
-- evidence manually. Let expiring continuations finish or expire normally.
-- Reconcile or dismiss unresolved conversation roots before checkpoint.
-- Repeat after backfill. Resolve missing bases for reachable pins from frozen
-- cutover evidence for that exact repository (PR target or goal source where
-- applicable), never from a later default. Keep unverifiable history blocked.
-- Resume only with remote-aware readiness, setup and execution consumers.
WITH
-- A scalar checkout can still be Git before pinning. Exact launch/effect/agent
-- evidence below also covers scoped or linked Git on a task with no host pin.
linked_hosts AS (
  SELECT DISTINCT l.source_project_id AS project_id
  FROM project_links l
  JOIN projects host ON (host.account_id, host.id) = (l.account_id, l.source_project_id)
  JOIN projects target ON (target.account_id, target.id) = (l.account_id, l.target_project_id)
  WHERE host.repo_url IS NULL
    AND NOT EXISTS (SELECT 1 FROM project_git_remotes r
                    WHERE r.project_id = host.id AND r.state = 'attached')
    AND (target.repo_url IS NOT NULL OR EXISTS (SELECT 1 FROM project_git_remotes r
         WHERE r.project_id = target.id AND r.state = 'attached'))
),
launch_effects AS (
  SELECT e.*, s.last_lifecycle_event_id, s.phase, s.outcome,
         (e.state IN ('pending','leased','ambiguous') OR e.lease_token IS NOT NULL
           OR e.provider_dispatch_lease_until > now()) AS unsettled
  FROM task_effects e
  LEFT JOIN task_states s ON s.task_id = e.task_id AND s.cycle = e.origin_cycle
  WHERE e.effect_kind IN ('base_branch_provision','runtime_spawn','runtime_wake')
),
effect_owners AS (
  SELECT e.id AS owner_id, e.task_id, e.agent_id, e.runtime_id, e.state AS owner_state,
         e.origin_cycle, e.origin_key, e.id AS launch_effect_id,
         e.payload AS recipe, e.result AS launch_result,
         CASE
           WHEN e.unsettled AND (e.payload->>'credentialReissueRoot' IS NOT NULL OR witness.reissued)
             THEN 'credential_reissue'
           WHEN e.unsettled THEN e.effect_kind
           WHEN e.result->'catalogRefusedBeforeSend' = 'true'::jsonb THEN 'catalog_first_start_retry'
           ELSE 'first_start_prerequisite_retry'
         END AS reason,
         witness.command_id AS witness_command_id,
         COALESCE(e.payload->>'credentialReissueRoot', CASE WHEN witness.reissued THEN witness.root_command_id END)
           AS credential_root_id
  FROM launch_effects e
  LEFT JOIN agents a ON a.id::text = e.agent_id AND a.task_id = e.task_id
  LEFT JOIN LATERAL (
    SELECT w.command_id, w.root_command_id, w.reissued
    FROM spawn_credential_witnesses w
    WHERE w.effect_id = e.id AND w.task_id = e.task_id AND w.agent_id = a.id
      AND w.runtime_id = e.runtime_id AND w.generation = e.execution_generation
      AND (w.reissued OR w.repo_expiries @? '$[0]'
           OR e.payload->>'credentialReissueRoot' IS NOT NULL)
      AND ((w.command_id = e.payload->>'requestId' AND w.incarnation = e.spawn_incarnation_id)
           OR w.command_id = e.payload->>'credentialReissueRoot')
    ORDER BY (w.command_id = e.payload->>'requestId') DESC, w.command_id
    LIMIT 1
  ) witness ON true
  WHERE e.unsettled OR (
    e.effect_kind = 'runtime_spawn' AND e.state = 'dead' AND e.phase IN ('plan','execute')
      AND e.outcome IS NULL AND e.payload->>'firstStart' = 'true'
      AND e.target = e.agent_id AND a.runtime_id = e.runtime_id
      AND a.execution_generation = e.execution_generation
      AND a.turn_incarnation_id = e.spawn_incarnation_id
      AND a.pid IS NULL AND a.process_unconfirmed_at IS NULL
      AND a.runtime_spawn_accepted_incarnation_id IS DISTINCT FROM e.spawn_incarnation_id
      AND e.dispatched_at IS NULL AND e.dispatch_connection_seq IS NULL
      AND e.dispatch_instance_id IS NULL AND e.attempt_state IS DISTINCT FROM 'dispatched'
      AND (
        (e.result->'catalogRefusedBeforeSend' = 'true'::jsonb AND (
          e.origin_key = 'lifecycle:' || e.last_lifecycle_event_id OR (
            jsonb_typeof(e.payload->'firstStartRecovery') = 'object'
            AND EXISTS (SELECT 1 FROM events o WHERE e.origin_key = 'lifecycle:' || o.id
              AND o.task_id = e.task_id AND o.agent_id = a.id
              AND o.lifecycle_subject_kind = 'agent'
              AND o.event_type = 'AgentLifecycleSpawnRequested'
              AND (o.dedupe_key LIKE 'first-start-prerequisite-retry:%'
                OR o.dedupe_key LIKE 'pause-successor:%'))
          )
        ))
        OR (a.state = 'errored' AND a.error_type = 'spawn_failed'
            AND e.result->'catalogRefusedBeforeSend' IS DISTINCT FROM 'true'::jsonb
            AND (e.result ? 'firstStartPrerequisiteRefusal'
              OR EXISTS (
                SELECT 1 FROM events o
                WHERE e.origin_key = 'lifecycle:' || o.id AND o.task_id = e.task_id
                  AND ((o.lifecycle_subject_kind = 'agent' AND o.agent_id = a.id
                    AND o.event_type = 'AgentLifecycleSpawnRequested'
                    AND o.dedupe_key LIKE 'pause-successor:%'
                    AND e.last_error = 'Resumed first start lost its original first start')
                  OR (o.lifecycle_subject_kind = 'task'
                    AND o.event_type IN ('TaskPlanningStarted','TaskExecutionStarted')
                    AND o.payload->>'cycle' = e.origin_cycle::text
                    AND EXISTS (
                      SELECT 1 FROM task_effects p
                      WHERE p.task_id = e.task_id AND p.origin_cycle = e.origin_cycle
                        AND p.effect_kind = 'base_branch_provision' AND p.origin_key = e.origin_key
                        AND p.state IN ('dead','ambiguous')
                        AND e.last_error = coalesce(p.last_error, 'Base branch provisioning failed')
                        AND (p.id = e.payload->>'firstStartProvisionEffectId'
                          OR NOT e.payload ? 'firstStartProvisionEffectId')
                    )))
              )))
      )
  )
),
resume_owners AS (
  SELECT r.id AS owner_id, r.task_id, r.agent_id::text AS agent_id, r.runtime_id,
         r.state AS owner_state, s.cycle AS origin_cycle, original.origin_key,
         r.launch_effect_id, COALESCE(r.accepted_launch, successor.payload) AS recipe,
         original.result AS launch_result, 'resume_launch' AS reason,
         NULL::text AS witness_command_id,
         r.accepted_launch->>'credentialReissueRoot' AS credential_root_id,
         original.id AS original_launch_effect_id
  FROM task_agent_resume_owners r
  JOIN task_states s ON s.task_id = r.task_id
  JOIN agents a ON a.id = r.agent_id AND a.task_id = r.task_id
  LEFT JOIN task_effects successor ON successor.id = r.launch_effect_id
    AND successor.task_id = r.task_id AND successor.agent_id = r.agent_id::text
    AND successor.runtime_id = r.runtime_id AND successor.origin_cycle = s.cycle
    AND successor.execution_generation = r.successor_execution_generation
    AND successor.spawn_incarnation_id = r.successor_spawn_incarnation_id
    AND successor.effect_kind IN ('runtime_spawn','runtime_wake')
  LEFT JOIN LATERAL (
    SELECT e.id, e.origin_key, e.result
    FROM task_effects e
    WHERE e.task_id = r.task_id AND e.origin_cycle = s.cycle
      AND e.agent_id = r.agent_id::text AND e.runtime_id = r.runtime_id
      AND e.execution_generation = r.predecessor_execution_generation
      AND e.spawn_incarnation_id IS NOT DISTINCT FROM r.predecessor_spawn_incarnation_id
      AND e.effect_kind = 'runtime_spawn'
      AND e.payload->>'requestId' = r.accepted_launch->>'requestId'
    ORDER BY e.id LIMIT 1
  ) original ON true
  WHERE r.state IN ('remembered','admitted','launching')
    AND (r.mode = 'rearm' OR r.stop_proof_id IS NULL OR r.stop_proven_at IS NULL OR NOT (
      a.last_spawn_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM events o WHERE o.lifecycle_agent_id = a.id AND o.task_id = a.task_id
          AND o.event_type = 'AgentLifecycleSpawned'
          AND o.payload->>'executionGeneration' = r.predecessor_execution_generation::text
          AND o.payload->>'spawnIncarnationId' IS NOT DISTINCT FROM r.predecessor_spawn_incarnation_id
      )
    ))
),
owners AS (
  SELECT e.*, CASE WHEN e.reason = 'base_branch_provision' THEN NULL ELSE e.launch_effect_id END
     AS original_launch_effect_id FROM effect_owners e
  UNION ALL
  SELECT * FROM resume_owners
),
git_owners AS (
  SELECT o.*, t.project_id
  FROM owners o
  JOIN tasks t ON t.id = o.task_id
  JOIN projects project ON project.id = t.project_id
  LEFT JOIN agents a ON a.id::text = o.agent_id AND a.task_id = o.task_id
  LEFT JOIN roles role ON role.id = a.role_id
  WHERE t.remote_id IS NOT NULL OR t.code_target IS NOT NULL
    OR (t.delivery_code = 'required' AND (
      project.repo_url IS NOT NULL OR EXISTS (
        SELECT 1 FROM project_git_remotes r WHERE r.project_id = t.project_id)))
    OR a.execution_repo->>'kind' = 'git' OR o.reason = 'base_branch_provision'
    OR o.credential_root_id IS NOT NULL OR o.witness_command_id IS NOT NULL
    OR jsonb_typeof(o.recipe #> '{launch,gitConfig}') = 'object'
    OR o.recipe @? '$.firstStartLinkedRepos[0]'
    OR o.recipe @? '$.launch.linkedRepos[0]'
    -- Later manager wakes can omit the frozen list from their own payload.
    OR (a.source = 'runtime' AND NOT role.is_validator AND t.kind = 'manager'
      AND t.workflow_id IS NOT NULL AND a.wire_name = 'coordinator' AND (
        (o.recipe->'firstStartLinkedRepos' IS DISTINCT FROM '[]'::jsonb
          AND o.recipe #> '{launch,linkedRepos}' IS DISTINCT FROM '[]'::jsonb
          AND EXISTS (SELECT 1 FROM linked_hosts h WHERE h.project_id = t.project_id))
        OR EXISTS (SELECT 1 FROM task_effects captured WHERE captured.task_id = t.id
          AND captured.agent_id = o.agent_id AND captured.effect_kind = 'runtime_spawn'
          AND (captured.payload @? '$.firstStartLinkedRepos[0]'
            OR captured.payload @? '$.launch.linkedRepos[0]'))
      ))
),
missing_base_rows AS (
  SELECT t.id AS task_id, t.project_id, t.remote_id
  FROM tasks t JOIN project_git_remotes r ON (r.project_id, r.id) = (t.project_id, t.remote_id)
  WHERE r.state <> 'retired' AND nullif(btrim(t.base_branch),'') IS NULL
),
blockers AS (
  SELECT o.reason, o.project_id, o.task_id, o.owner_id, o.owner_state, o.agent_id, o.runtime_id,
         o.launch_effect_id, COALESCE(canonical.id, o.original_launch_effect_id) AS original_launch_effect_id,
         COALESCE(provision.id, dependency.id) AS provision_effect_id,
         provision.state AS provision_state,
         o.credential_root_id, o.witness_command_id, assignment.id AS assignment_input_id
  FROM git_owners o
  LEFT JOIN task_effects canonical ON canonical.id = COALESCE(
      o.recipe #>> '{firstStartRecovery,canonicalSpawnEffectId}',
      o.launch_result #>> '{firstStartPrerequisiteRefusal,canonicalSpawnEffectId}')
    AND canonical.task_id = o.task_id AND canonical.origin_cycle = o.origin_cycle
    AND canonical.agent_id = o.agent_id AND canonical.runtime_id = o.runtime_id
    AND canonical.effect_kind = 'runtime_spawn' AND canonical.payload->>'firstStart' = 'true'
  LEFT JOIN events original ON COALESCE(canonical.origin_key, o.origin_key) = 'lifecycle:' || original.id
    AND original.task_id = o.task_id AND original.lifecycle_subject_kind = 'task'
    AND (o.recipe->>'firstStart' = 'true' OR canonical.id IS NOT NULL)
    AND original.event_type IN ('TaskPlanningStarted','TaskExecutionStarted')
    AND original.payload->>'cycle' = o.origin_cycle::text
    AND original.dedupe_key LIKE 'task-first-start:%'
  LEFT JOIN pending_agent_inputs assignment ON assignment.task_id = o.task_id
    AND assignment.target_agent_id::text = o.agent_id AND assignment.kind = 'task_assignment'
    AND assignment.notification_id = 'first-start-assignment:' || o.task_id || ':'
      || substr(original.dedupe_key, length('task-first-start:') + 1)
  LEFT JOIN LATERAL (
    SELECT CASE
      WHEN o.recipe ? 'firstStartRecovery' THEN o.recipe #>> '{firstStartRecovery,provisionEffectId}'
      WHEN o.recipe ? 'firstStartProvisionEffectId' THEN o.recipe->>'firstStartProvisionEffectId'
      WHEN o.reason = 'base_branch_provision' THEN o.owner_id
    END AS id
  ) dependency ON true
  LEFT JOIN LATERAL (
    SELECT p.id, p.state
    FROM task_effects p
    WHERE p.task_id = o.task_id AND p.origin_cycle = o.origin_cycle
      AND p.effect_kind = 'base_branch_provision'
      AND (p.id = dependency.id OR (
        dependency.id IS NULL AND NOT COALESCE(o.recipe ? 'firstStartProvisionEffectId', false)
        AND NOT COALESCE(o.recipe ? 'firstStartRecovery', false)
        AND original.id IS NOT NULL AND p.origin_key = COALESCE(canonical.origin_key, o.origin_key)))
    ORDER BY p.id LIMIT 1
  ) provision ON true
  UNION ALL
  SELECT 'missing_base', m.project_id, m.task_id, m.remote_id, NULL, NULL, NULL,
         NULL, NULL, NULL, NULL, NULL, NULL, NULL FROM missing_base_rows m
)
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
  (SELECT count(*)::int FROM missing_base_rows) AS missing_bases,
  (SELECT count(*)::int FROM git_owners) AS execution_continuations,
  (SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.task_id, b.reason, b.owner_id), '[]'::jsonb)
   FROM blockers b) AS execution_blockers;
