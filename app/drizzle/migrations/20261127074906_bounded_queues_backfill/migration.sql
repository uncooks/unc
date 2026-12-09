-- Routing ownership, event class, confirmations and chooser witnesses.
UPDATE integration_inbox i SET task_id = d.task_id
FROM integration_inbox_deliveries d
WHERE i.id = d.inbox_id AND d.task_id IS NOT NULL;
--> statement-breakpoint
UPDATE integration_receipts r SET owner_task_id = d.task_id
FROM integration_inbox_deliveries d
WHERE r.id = d.receipt_id AND d.task_id IS NOT NULL AND r.provider <> 'api';
--> statement-breakpoint
UPDATE integration_receipts r SET event_class = i.event_class::text
FROM integration_inbox i
WHERE r.account_id = i.account_id AND r.provider = i.provider
  AND r.connection_key = i.connection_key AND r.occurrence_id = i.occurrence_id;
--> statement-breakpoint
UPDATE integration_receipts r SET project_api_key_id = k.id
FROM project_api_keys k, projects p
WHERE k.id = substring(r.occurrence_id from '^[[]"([A-Za-z0-9_-]+)",')
  AND r.provider = 'api' AND r.connection_key = 'api_key_scope:' || k.project_id
  AND p.id = k.project_id AND p.account_id = r.account_id;
--> statement-breakpoint
UPDATE integration_subjects SET created_at = updated_at;
--> statement-breakpoint
UPDATE integration_subjects s SET task_id = NULL
WHERE task_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = s.task_id);
--> statement-breakpoint
UPDATE forge_tag_confirmations tag
SET occurrence_key = '[' || to_json(i.account_id)::text || ',' || to_json(i.provider)::text
  || ',' || to_json(i.connection_key)::text || ',' || to_json(i.occurrence_id)::text || ']'
FROM integration_inbox i WHERE i.id = tag.inbox_id;
--> statement-breakpoint
UPDATE slack_dm_chooser_projections p
SET create_marker = coalesce(o.marker, o.idempotency_key), create_ts = o.provider_message_id
FROM integration_outbox o
WHERE p.create_op_id = o.id AND o.status = 'sent' AND o.provider_message_id IS NOT NULL;
--> statement-breakpoint
UPDATE slack_dm_chooser_projections p
SET quote_create_marker = coalesce(o.marker, o.idempotency_key),
    quote_create_ts = o.provider_message_id,
    quote_channel_id = o.destination->'coordinates'->>'channel',
    quote_thread_ts = o.destination->'coordinates'->>'thread_ts'
FROM integration_outbox o
WHERE p.quote_create_op_id = o.id AND o.status = 'sent' AND o.provider_message_id IS NOT NULL;
--> statement-breakpoint
-- Expiry creation clocks and orphan cleanup.
-- Insert after generated expansion and before the generated FK contract.
UPDATE integration_status_refreshes SET created_at = updated_at;
--> statement-breakpoint
UPDATE integration_channel_rebinds SET created_at = updated_at;
--> statement-breakpoint
UPDATE integration_loop_seed_demands SET created_at = now() - interval '24 hours';
--> statement-breakpoint
UPDATE document_sync_drains
SET created_at = COALESCE(LEAST(
  retry_first_failed_at,
  due_at,
  retry_not_before,
  retry_gave_up_at,
  claim_until
),
  now() - interval '24 hours'
);
--> statement-breakpoint
UPDATE result_input_invalidation_intents i SET task_id = NULL
WHERE i.task_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = i.task_id);
--> statement-breakpoint
DELETE FROM slack_canvas_publish_requests i
WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = i.task_id);
--> statement-breakpoint
DELETE FROM canvas_import_requests i
WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = i.host_task_id);
--> statement-breakpoint
-- Current Slack Canvas access witnesses.
-- Seed straightforward current grants without marking receipt evidence as folded.
-- Mixed legacy histories and in-flight effects keep their exact witnesses until
-- the expiry transaction folds them under the physical owner and step locks.
WITH access_effects AS (
  SELECT r.*,
    CASE WHEN r.target_kind = 'binding'
      THEN coalesce(nullif(r.prepared_payload->>'canvas_id', ''), r.target)
      ELSE r.target END AS canvas_id
  FROM integration_action_receipts AS r
  WHERE r.actor_kind = 'system' AND r.access_key IS NOT NULL
), clean_grants AS (
  SELECT DISTINCT
    g.document_binding_id, g.account_id, g.account_integration_id, g.provider_scope_id,
    g.canvas_id, g.principal_kind, g.principal_id, g.access_generation
  FROM access_effects AS g
  WHERE g.state = 'confirmed' AND g.access_intent = 'grant'
    AND NOT EXISTS (
      SELECT 1 FROM access_effects AS x
      LEFT JOIN integration_action_receipt_steps AS s ON s.receipt_id = x.id AND s.sequence = 1
      WHERE x.account_id = g.account_id
        AND x.account_integration_id IS NOT DISTINCT FROM g.account_integration_id
        AND x.provider_scope_id IS NOT DISTINCT FROM g.provider_scope_id
        AND x.canvas_id = g.canvas_id
        AND x.principal_kind = g.principal_kind AND x.principal_id = g.principal_id
        AND ((x.access_intent = 'revoke' AND x.state = 'confirmed') OR s.state = 'dispatch_unknown')
    )
), by_binding AS (
  SELECT document_binding_id,
    jsonb_agg(jsonb_build_object(
      'accountId', account_id, 'accountIntegrationId', account_integration_id,
      'providerScopeId', provider_scope_id, 'target', canvas_id,
      'kind', principal_kind, 'id', principal_id, 'generation', access_generation,
      'state', 'confirmed'
    ) ORDER BY canvas_id, principal_kind, principal_id, access_generation) AS grants
  FROM clean_grants GROUP BY document_binding_id
)
UPDATE slack_canvas_binding_state AS state
SET access_grants = by_binding.grants
FROM by_binding
WHERE state.binding_id = by_binding.document_binding_id AND state.access_grants IS NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.unc_agent_execution_status(agent_id_arg integer)
RETURNS text LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $status$
  SELECT CASE WHEN NOT (
    (SELECT true FROM task_states required_state WHERE required_state.task_id=agents.task_id LIMIT 1) IS TRUE
    AND (SELECT true FROM (WITH RECURSIVE applicable(id) AS (
      SELECT agents.task_id::text AS id UNION SELECT task_id FROM validations WHERE validator_agent_id=agents.id
      AND status IN ('queued','running') UNION SELECT scope.task_id FROM (SELECT owner.id FROM task_agent_resume_owners owner
      WHERE owner.agent_id=agents.id OFFSET 0) owner
      CROSS JOIN LATERAL (SELECT scope.task_id FROM task_agent_pause_scopes scope
        WHERE scope.resume_owner_id=owner.id OFFSET 0) scope
    ),
    ancestry(id, parent_task_id, goal_task_id, related_task_id, promoted_to_backlog_at, kind, path) AS (
      SELECT t.id,t.parent_task_id,t.goal_task_id,t.related_task_id,t.promoted_to_backlog_at,t.kind,ARRAY[t.id]
      FROM applicable a CROSS JOIN LATERAL (
        SELECT t.id,t.parent_task_id,t.goal_task_id,t.related_task_id,t.promoted_to_backlog_at,t.kind
        FROM tasks t WHERE t.id=a.id LIMIT 1
      ) t
      UNION ALL
      SELECT p.id,p.parent_task_id,p.goal_task_id,p.related_task_id,p.promoted_to_backlog_at,p.kind,a.path || p.id
      FROM ancestry a JOIN LATERAL (
        SELECT DISTINCT id FROM unnest(ARRAY[a.parent_task_id,a.goal_task_id,a.related_task_id]) parent(id)
        WHERE id IS NOT NULL LIMIT 3
      ) parent ON NOT parent.id=ANY(a.path)
      CROSS JOIN LATERAL (
        SELECT p.id,p.parent_task_id,p.goal_task_id,p.related_task_id,p.promoted_to_backlog_at,p.kind
        FROM tasks p WHERE p.id=parent.id LIMIT 1
      ) p
      WHERE a.promoted_to_backlog_at IS NULL
        AND cardinality(a.path)<65
    ) SELECT DISTINCT a.id FROM ancestry a
      WHERE a.id IN (SELECT id FROM applicable) OR a.kind='goal') applicable
      CROSS JOIN LATERAL (SELECT 1 FROM task_states paused
        WHERE paused.task_id=applicable.id AND paused.paused_at IS NOT NULL LIMIT 1) paused
      LIMIT 1) IS NOT TRUE
  ) THEN 'paused'
    WHEN ("agents".pid IS NULL AND (
    EXISTS (SELECT 1 FROM task_effects slot_start
      WHERE slot_start.effect_kind IN ('runtime_spawn','runtime_wake')
    AND slot_start.state IN ('pending','leased') AND slot_start.dispatched_at IS NULL
    AND slot_start.task_id="agents".task_id AND slot_start.agent_id="agents".id::text AND slot_start.target=slot_start.agent_id
    AND slot_start.runtime_id="agents".runtime_id AND slot_start.execution_generation="agents".execution_generation
    AND slot_start.spawn_incarnation_id IS NOT DISTINCT FROM "agents".turn_incarnation_id
    AND "agents".pid IS NULL

        AND "agents".runtime_spawn_terminal_incarnation_id IS DISTINCT FROM "agents".turn_incarnation_id
        AND slot_start.capacity_waiting_since IS NOT NULL)
    OR EXISTS (SELECT 1 FROM fork_spawn_attempts slot_fork JOIN task_states slot_fork_state ON slot_fork_state.task_id=slot_fork.task_id
      WHERE slot_fork.task_id = "agents".task_id AND slot_fork.agent_id = "agents".id
        AND slot_fork.runtime_id = "agents".runtime_id
        AND slot_fork.generation = "agents".execution_generation
        AND slot_fork.incarnation = "agents".turn_incarnation_id
        AND slot_fork.state = 'waiting_slot' AND "agents".intentional_stop_at IS NULL
        AND slot_fork_state.phase<>'closed' AND NOT (slot_fork_state.phase='assess' AND slot_fork_state.assess_mode='dormant')))) THEN 'slot_waiting'
    ELSE 'active' END
  FROM agents WHERE agents.id = agent_id_arg
$status$;
