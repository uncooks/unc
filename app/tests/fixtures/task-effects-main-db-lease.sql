update "task_effects" set "state" = $1, "lease_token" = $2, "lease_expires_at" = date_trunc('milliseconds', now() + ($3 * interval '1 second')), "attempts" = "task_effects"."attempts" + 1, "attempt_state" = $4, "dispatched_at" = $5, "updated_at" = date_trunc('milliseconds', now()) where "task_effects"."id" IN (
      SELECT id
      FROM task_effects
      WHERE state = 'pending'
        AND available_at <= now()
        AND CASE
  WHEN "task_effects"."retry_gave_up_at" IS NOT NULL THEN NULL::timestamptz
  ELSE greatest("task_effects"."available_at", "task_effects"."retry_not_before") END <= now()
        AND NOT (coalesce(CASE WHEN task_effects.effect_kind IN ('memory_repair_coordinator', 'terminal_memory_repair', 'repository_mergeability_probe') THEN NULL
    WHEN task_effects.retry_first_failed_at IS NULL THEN NULL
    WHEN (task_effects.effect_kind IN ('runtime_spawn', 'runtime_wake', 'agent_spawn_request')
    OR (task_effects.effect_kind = 'db_repair' AND split_part(task_effects.payload->>'repairKey', ':', 1)
      IN ('conversation_revive', 'conversation_wake'))) THEN (SELECT CASE WHEN max(coalesce(r.connected_at, r.connection_lease_at)) IS NULL THEN NULL
        ELSE greatest(task_effects.retry_first_failed_at, max(coalesce(r.connected_at, r.connection_lease_at))) END
    FROM (SELECT CASE WHEN task_effects.effect_kind = 'agent_spawn_request' THEN coalesce((SELECT e.id FROM task_effects e
    WHERE e.effect_kind IN ('runtime_spawn', 'runtime_wake')
      AND e.state IN ('pending', 'leased', 'ambiguous')
      AND e.agent_id = ((CASE WHEN coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)) ~ '^(0|[1-9][0-9]{0,17})$' THEN (coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)))::bigint END))::text
      AND e.execution_generation = coalesce(task_effects.execution_generation,
      CASE WHEN split_part(task_effects.target, ':', 2) ~ '^[0-9]{1,9}$'
        THEN split_part(task_effects.target, ':', 2)::integer END)
      AND e.task_id = task_effects.task_id
    LIMIT 1), (SELECT owner.id FROM (
    SELECT e.id, e.task_id, e.created_at, e.spawn_incarnation_id FROM task_effects e
    JOIN agents a ON a.id = (CASE WHEN coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)) ~ '^(0|[1-9][0-9]{0,17})$' THEN (coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)))::bigint END) AND a.task_id = e.task_id
      AND a.runtime_id = e.runtime_id AND a.execution_generation = e.execution_generation
      AND a.turn_incarnation_id = e.spawn_incarnation_id AND a.pid IS NULL
    JOIN pending_agent_inputs i ON i.target_agent_id = a.id AND i.dispatch_claimed_at IS NULL

    WHERE e.effect_kind = 'runtime_wake' AND e.state = 'succeeded'
      AND e.agent_id = ((CASE WHEN coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)) ~ '^(0|[1-9][0-9]{0,17})$' THEN (coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)))::bigint END))::text
      AND e.execution_generation = coalesce(task_effects.execution_generation,
      CASE WHEN split_part(task_effects.target, ':', 2) ~ '^[0-9]{1,9}$'
        THEN split_part(task_effects.target, ':', 2)::integer END)
      AND e.task_id = task_effects.task_id
    ORDER BY e.created_at DESC, e.id DESC LIMIT 1
  ) owner WHERE NOT EXISTS (
    SELECT 1 FROM events ev WHERE ev.task_id = owner.task_id AND ev.agent_id = (CASE WHEN coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)) ~ '^(0|[1-9][0-9]{0,17})$' THEN (coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)))::bigint END)
      AND (ev.event_type IN ('AgentLifecycleExited', 'AgentLifecycleSpawnFailed')
        OR (ev.event_type = 'AgentLifecycleReconciled' AND ev.payload->>'pid' IS NULL
          AND ev.payload->>'runtimeObservedState' = 'unknown'))
      AND ev.created_at >= owner.created_at
      AND ev.payload->>'spawnIncarnationId' = owner.spawn_incarnation_id
      AND ev.payload->>'executionGeneration' = (coalesce(task_effects.execution_generation,
      CASE WHEN split_part(task_effects.target, ':', 2) ~ '^[0-9]{1,9}$'
        THEN split_part(task_effects.target, ':', 2)::integer END))::text
      AND ev.payload->>'streamObsoleteReason' IS NULL
  ))) END AS id OFFSET 0) selected_owner
    LEFT JOIN task_effects adopted_owner ON adopted_owner.id = selected_owner.id
    JOIN runtimes r ON r.id IN (SELECT runtimes.id FROM runtimes
    JOIN (SELECT id, project_id, runtime_id, created_by FROM tasks
      WHERE id = task_effects.task_id OFFSET 0) placement_task ON true
    JOIN projects placement_project ON placement_project.id = placement_task.project_id
    WHERE runtimes.id = coalesce(CASE
      WHEN task_effects.effect_kind IN ('runtime_spawn', 'runtime_wake') THEN task_effects.runtime_id
      WHEN task_effects.effect_kind = 'agent_spawn_request' THEN
        CASE WHEN selected_owner.id IS NOT NULL THEN adopted_owner.runtime_id ELSE (SELECT v.reserved_runtime_id FROM validations v JOIN agents a
    ON a.id = v.validator_agent_id AND a.execution_generation = v.validator_execution_generation
    WHERE v.status = 'running' AND a.id = (CASE WHEN coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)) ~ '^(0|[1-9][0-9]{0,17})$' THEN (coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)))::bigint END)
      AND v.reserved_runtime_id IS NOT NULL LIMIT 1) END END,
      placement_task.runtime_id, CASE WHEN task_effects.effect_kind IN ('runtime_spawn', 'runtime_wake', 'agent_spawn_request')
      THEN (SELECT a.runtime_id FROM agents a
    WHERE a.id = (CASE WHEN coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)) ~ '^(0|[1-9][0-9]{0,17})$' THEN (coalesce(task_effects.agent_id,
    split_part(task_effects.target, ':', 1)))::bigint END) AND a.task_id = task_effects.task_id) END, runtimes.id)
      AND (task_effects.effect_kind <> 'agent_spawn_request'
      OR selected_owner.id IS NULL OR adopted_owner.runtime_id IS NOT NULL)
      AND "runtimes"."status" = 'connected'
    AND "runtimes"."active_connection_id" IS NOT NULL
    AND "runtimes"."active_connection_seq" IS NOT NULL
    AND "runtimes"."connection_lease_at" > date_trunc('milliseconds', now()) - make_interval(secs => $6)
      AND (runtimes.scoped_account_id IS NULL OR runtimes.scoped_account_id = placement_project.account_id)
      AND ((runtimes.owner_type = 'account' AND runtimes.owner_id = placement_project.account_id)
        OR (runtimes.owner_type = 'user' AND runtimes.owner_id = placement_task.created_by
          AND EXISTS (SELECT 1 FROM members m WHERE m.organization_id = placement_project.account_id
            AND m.user_id = runtimes.owner_id)))
    ))
    ELSE task_effects.retry_first_failed_at END +
    ($7 * interval '1 millisecond') <= now(), false))
        AND NOT CASE WHEN task_effects.effect_kind IN ($8, $9, $10, $11, $12, $13, $14) THEN EXISTS (SELECT 1 FROM "external_failure_blocked_work"
    WHERE "external_failure_blocked_work"."work_kind" = $15 AND "external_failure_blocked_work"."work_id" = (task_effects.id)::text) ELSE false END
        AND (NOT EXISTS (SELECT 1 FROM runtimes owned_runtime WHERE owned_runtime.id = (CASE WHEN task_effects.effect_kind IN ($16) THEN task_effects.payload->>'runtimeId' WHEN task_effects.effect_kind IN ($17) THEN (SELECT coalesce(t.runtime_id, a.runtime_id) FROM tasks t
  LEFT JOIN agents a ON a.task_id = t.id AND a.wire_name = 'coordinator'
  WHERE t.id = task_effects.task_id LIMIT 1) WHEN task_effects.effect_kind IN ($18, $19) THEN coalesce((SELECT t.runtime_id FROM tasks t WHERE t.id = task_effects.task_id),
  (SELECT a.runtime_id FROM agents a WHERE a.id =
    CASE WHEN task_effects.payload->>'agentId' ~ '^[1-9][0-9]{0,9}$' THEN (task_effects.payload->>'agentId')::bigint END)) WHEN task_effects.effect_kind IN ($20) THEN CASE WHEN split_part(task_effects.payload->>'repairKey', ':', 1) IN ($21) THEN CASE WHEN task_effects.payload->'dreamWake'->>'mode' IN ($22, $23, $24, $25) THEN (SELECT a.runtime_id FROM agents a WHERE a.id =
  CASE WHEN task_effects.payload->'dreamWake'->>'agentId' ~ '^[1-9][0-9]{0,9}$'
    THEN (task_effects.payload->'dreamWake'->>'agentId')::bigint END AND a.pid IS NOT NULL) END WHEN split_part(task_effects.payload->>'repairKey', ':', 1) IN ($26, $27) THEN coalesce((SELECT t.runtime_id FROM tasks t WHERE t.id = task_effects.task_id),
    (SELECT candidate.id FROM (SELECT runtimes.id FROM runtimes
    JOIN (SELECT id, project_id, runtime_id, created_by FROM tasks
      WHERE id = task_effects.task_id OFFSET 0) placement_task ON true
    JOIN projects placement_project ON placement_project.id = placement_task.project_id
    WHERE runtimes.id = coalesce(NULL::text,
      placement_task.runtime_id, NULL::text, runtimes.id)
      AND (true)
      AND (("runtimes"."status" = 'connected'
    AND "runtimes"."active_connection_id" IS NOT NULL
    AND "runtimes"."active_connection_seq" IS NOT NULL
    AND "runtimes"."connection_lease_at" > date_trunc('milliseconds', now()) - make_interval(secs => $28)) OR "runtimes"."status" IN ($29, $30))
      AND (runtimes.scoped_account_id IS NULL OR runtimes.scoped_account_id = placement_project.account_id)
      AND ((runtimes.owner_type = 'account' AND runtimes.owner_id = placement_project.account_id)
        OR (runtimes.owner_type = 'user' AND runtimes.owner_id = placement_task.created_by
          AND EXISTS (SELECT 1 FROM members m WHERE m.organization_id = placement_project.account_id
            AND m.user_id = runtimes.owner_id)))
    ORDER BY CASE
      WHEN split_part(task_effects.payload->>'repairKey', ':', 1) = 'conversation_revive' AND runtimes.id = (SELECT a.runtime_id FROM agents a WHERE a.id = CASE WHEN task_effects.target ~ '^[1-9][0-9]{0,9}$' THEN task_effects.target::bigint END
        AND a.task_id = placement_task.id) THEN -1
      WHEN runtimes.owner_type = 'user' AND runtimes.owner_id = placement_task.created_by THEN 0
      WHEN runtimes.owner_type = 'account' AND runtimes.owner_id = placement_project.account_id THEN 1
      WHEN runtimes.id = (SELECT a.runtime_id FROM agents a WHERE a.id = CASE WHEN task_effects.target ~ '^[1-9][0-9]{0,9}$' THEN task_effects.target::bigint END
        AND a.task_id = placement_task.id) THEN 2 ELSE 3 END, runtimes.status <> 'connected', runtimes.id) candidate LIMIT 1)) WHEN split_part(task_effects.payload->>'repairKey', ':', 1) IN ($31) THEN (SELECT e.runtime_id FROM task_effects e WHERE e.id = split_part(task_effects.payload->>'repairKey', ':', 2)) ELSE NULL::text END WHEN task_effects.effect_kind IN ($32) THEN (SELECT p.runtime_id FROM git_push_requests p WHERE p.id = (SELECT coalesce((WITH RECURSIVE push_chain AS (
    SELECT p.id, 0 AS depth FROM git_push_requests p WHERE p.id = wanted_push.id
    UNION ALL SELECT child.id, parent.depth + 1 FROM git_push_requests child
      JOIN push_chain parent ON child.credential_reissue_of = parent.id
  ) SELECT id FROM push_chain ORDER BY depth DESC LIMIT 1), wanted_push.id)
    FROM (SELECT task_effects.payload->>'pushId' AS id OFFSET 0) wanted_push)
    AND p.state = 'dispatching' AND p.origin <> 'ssh') WHEN task_effects.effect_kind IN ($33) THEN (SELECT CASE WHEN EXISTS (SELECT 1 FROM git_push_requests p WHERE p.owner_effect_id = task_effects.id
          AND p.state = 'failed' AND p.error_class IN ('redaction_capacity_exceeded', 'credential_reissue_exhausted')) THEN NULL::text
      WHEN p.id IS NULL THEN (SELECT coalesce(t.runtime_id, a.runtime_id) FROM tasks t
  LEFT JOIN agents a ON a.task_id = t.id AND a.wire_name = 'coordinator'
  WHERE t.id = task_effects.task_id LIMIT 1)
      WHEN p.state = 'dispatching' THEN p.runtime_id END
    FROM (SELECT (SELECT coalesce((WITH RECURSIVE push_chain AS (
    SELECT p.id, 0 AS depth FROM git_push_requests p WHERE p.id = wanted_push.id
    UNION ALL SELECT child.id, parent.depth + 1 FROM git_push_requests child
      JOIN push_chain parent ON child.credential_reissue_of = parent.id
  ) SELECT id FROM push_chain ORDER BY depth DESC LIMIT 1), wanted_push.id)
    FROM (SELECT (SELECT string_agg(substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ',
    1 + (((get_byte(digest, (n * 5) / 8) * 256 + get_byte(digest, (n * 5) / 8 + 1))
      >> (11 - ((n * 5) % 8))) & CASE WHEN n = 0 THEN 7 ELSE 31 END), 1), '' ORDER BY n)
    FROM (SELECT sha256(convert_to('goal-push:' || task_effects.id || ':' || ((SELECT count(*)::int FROM git_push_requests failed_push
    WHERE failed_push.owner_effect_id = task_effects.id AND failed_push.state = 'failed'
      AND NOT EXISTS (SELECT 1 FROM git_push_requests child WHERE child.credential_reissue_of = failed_push.id)))::text, 'UTF8')) AS digest OFFSET 0) command_digest,
      generate_series(0, 25) AS command_bits(n)) AS id OFFSET 0) wanted_push) AS id OFFSET 0) wanted_push
    LEFT JOIN git_push_requests p ON p.id = wanted_push.id) WHEN task_effects.effect_kind IN ($34, $35, $36, $37, $38, $39) THEN task_effects.runtime_id WHEN task_effects.effect_kind IN ($40) THEN (SELECT a.runtime_id FROM agents a WHERE a.id = (task_effects.payload->>'recipientAgentId')::integer) WHEN task_effects.effect_kind IN ($41) THEN (SELECT coalesce(t.runtime_id, a.runtime_id) FROM result_attempts ra
    JOIN tasks t ON t.id = ra.task_id
    LEFT JOIN agents a ON a.id = ra.coordinator_agent_id
    WHERE ra.id = task_effects.payload->>'attemptId' AND t.id = task_effects.task_id) WHEN task_effects.effect_kind IN ($42) THEN (SELECT CASE WHEN false THEN NULL::text
      WHEN p.id IS NULL THEN (SELECT coalesce(t.runtime_id, a.runtime_id) FROM tasks t
  LEFT JOIN agents a ON a.task_id = t.id AND a.wire_name = 'coordinator'
  WHERE t.id = task_effects.task_id LIMIT 1)
      WHEN p.state = 'dispatching' THEN p.runtime_id END
    FROM (SELECT (SELECT coalesce((WITH RECURSIVE push_chain AS (
    SELECT p.id, 0 AS depth FROM git_push_requests p WHERE p.id = wanted_push.id
    UNION ALL SELECT child.id, parent.depth + 1 FROM git_push_requests child
      JOIN push_chain parent ON child.credential_reissue_of = parent.id
  ) SELECT id FROM push_chain ORDER BY depth DESC LIMIT 1), wanted_push.id)
    FROM (SELECT CASE WHEN task_effects.result_publish_push_sequence = 0
      THEN task_effects.payload->>'runtimeCommandId'
      ELSE (SELECT string_agg(substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ',
    1 + (((get_byte(digest, (n * 5) / 8) * 256 + get_byte(digest, (n * 5) / 8 + 1))
      >> (11 - ((n * 5) % 8))) & CASE WHEN n = 0 THEN 7 ELSE 31 END), 1), '' ORDER BY n)
    FROM (SELECT sha256(convert_to('result-publish-push:' || (task_effects.payload->>'runtimeCommandId') || ':' || task_effects.result_publish_push_sequence::text, 'UTF8')) AS digest OFFSET 0) command_digest,
      generate_series(0, 25) AS command_bits(n)) END AS id OFFSET 0) wanted_push) AS id OFFSET 0) wanted_push
    LEFT JOIN git_push_requests p ON p.id = wanted_push.id) WHEN task_effects.effect_kind IN ($43) THEN task_effects.payload->>'runtimeId' ELSE NULL::text END) AND true) AND (task_effects.effect_kind NOT IN ($44, $45) OR (false OR COALESCE((SELECT bool_or((reach_rt.status = 'connected'
    AND reach_rt.active_connection_id IS NOT NULL
    AND reach_rt.active_connection_seq IS NOT NULL
    AND reach_rt.connection_lease_at > date_trunc('milliseconds', now()) - make_interval(secs => $46))) OR NOT bool_or(reach_rt.status IN ($47, $48))
    FROM (SELECT (SELECT reach_p.account_id FROM projects reach_p WHERE reach_p.id = (CASE task_effects.effect_kind
    WHEN 'result_member_merge' THEN (SELECT reach_c.project_id FROM result_member_merge_commands reach_c
      WHERE reach_c.id = task_effects.target)
    WHEN 'base_branch_provision' THEN task_effects.payload->>'projectId' END)) AS id OFFSET 0) reach_a, runtimes reach_rt
    WHERE ((reach_rt.owner_type = 'account' AND reach_rt.owner_id = reach_a.id)
    OR (reach_rt.owner_type = 'user' AND reach_rt.scoped_account_id = reach_a.id
      AND EXISTS (SELECT 1 FROM members reach_m
        WHERE reach_m.user_id = reach_rt.owner_id AND reach_m.organization_id = reach_a.id)))), true))))

        AND effect_kind IN ($49, $50, $51, $52, $53, $54, $55, $56, $57, $58, $59, $60, $61, $62, $63, $64, $65, $66, $67, $68, $69, $70, $71, $72, $73, $74, $75, $76, $77, $78, $79, $80, $81, $82, $83, $84, $85, $86, $87)




      ORDER BY available_at, id
      FOR UPDATE SKIP LOCKED
      LIMIT $88
    ) returning "id", "result_document_generation", "result_document_execution_state", "result_document_execution_started_at", "result_document_review_id", "provider_dispatch_started_at", "provider_dispatch_lease_until", "retry_attempts", "retry_first_failed_at", "retry_not_before", "retry_gave_up_at", "retry_last_error", null::timestamptz AS "restart_charged_at", null::timestamptz AS "restart_charge_window_at", "origin_key", "task_id", "effect_kind", "target", "state", "available_at", "delay_seconds", "lease_token", "lease_expires_at", "attempts", "last_error", "ambiguous_at", "ambiguity_detail", "attempt_state", "dispatched_at", "dispatch_connection_seq", "dispatch_instance_id", "process_absent_at_seq", "process_absent_instance_id", "result_publish_stage", "result_publish_call_attempts", "result_publish_push_sequence", "result_publish_call_started_at", "result_publish_call_completed_at", "result_publish_provider_pull_request_id", "result_publish_provider_pull_request_number", "result_publish_provider_pull_request_url", "runtime_id", "agent_id", "execution_generation", "spawn_incarnation_id", "turn_epoch", "origin_cycle", "payload", "conversation_wake_requires_pending_input", "created_at", "updated_at", "result"