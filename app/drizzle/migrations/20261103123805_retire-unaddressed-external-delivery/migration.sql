-- Preserve intentional closures: only cleanup-closed channels can be reactivated
-- by routing/channels.ts on a fresh addressed occurrence. A NULL origin is not
-- an audience for automatic delivery.
UPDATE task_channels AS channel
SET status = 'closed', closed_at = now(), closed_reason = 'legacy_retired'
FROM tasks AS task
WHERE channel.task_id = task.id
  AND channel.provider IN ('github', 'gitlab')
  AND channel.kind IN ('pr_comment', 'issue_comment')
  AND channel.logical_key IS DISTINCT FROM task.integration_origin_channel_key
  AND NOT channel.result
  AND channel.status <> 'closed';
--> statement-breakpoint
UPDATE task_subscriptions AS subscription
SET status = 'closed', closure_reason = 'legacy_retired',
    closed_at = now(), expires_at = NULL
FROM task_channels AS channel
WHERE subscription.channel_id = channel.id
  AND subscription.purpose = 'continuation'
  AND subscription.status <> 'closed'
  AND channel.closed_reason = 'legacy_retired';
--> statement-breakpoint
-- Pending automatic Result dependencies can carry their source content in a
-- generic root. Preserve that proven intent so cleanup and later repair share
-- the same consent guard. Known/uncertain sends and explicit roots are untouched.
UPDATE integration_outbox AS root
SET payload = root.payload || '{"automaticResult":true}'::jsonb
FROM tasks AS task, task_channels AS target, task_channels AS result_origin
WHERE root.status = 'pending' AND root.op = 'create_root'
  AND root.actor->>'kind' = 'system' AND root.disclosure_grant_id IS NULL
  AND root.task_id = task.id AND root.channel_id = target.id
  AND target.task_id = task.id AND target.privacy = 'public'
  AND result_origin.task_id = task.id
  AND result_origin.logical_key = task.integration_origin_channel_key
  AND result_origin.privacy = 'private'
  AND EXISTS (
    SELECT 1 FROM integration_outbox AS dependent
    WHERE dependent.depends_on_op_id = root.id
      AND dependent.task_id = root.task_id AND dependent.channel_id = root.channel_id
      AND dependent.status = 'pending'
      AND dependent.op = 'result_card' AND dependent.actor->>'kind' = 'system'
      AND dependent.disclosure_grant_id IS NULL
  );
--> statement-breakpoint
-- SQL equivalent of routing/address.ts#isAddressed. Preparation can enrich the
-- command; actor, provider, event class and event type remain the inbox values.
-- Keep this policy aligned with the forge and Slack provider address hooks.
WITH effective_sources AS (
  SELECT delivery.id, inbox.provider, inbox.actor, inbox.event_class, inbox.event_type,
    CASE WHEN delivery.prepared_occurrence IS NOT NULL
      THEN delivery.prepared_occurrence->'envelope' ELSE inbox.envelope END AS envelope
  FROM integration_inbox_deliveries AS delivery
  JOIN integration_inbox AS inbox ON inbox.id = delivery.inbox_id
), addressed_sources AS (
  SELECT id, COALESCE(
    NOT COALESCE((actor->>'isBot')::boolean, false)
    AND NOT COALESCE((actor->>'machine')::boolean, false)
    AND COALESCE(envelope->>'ignoredReason', '') = ''
    AND event_class IN ('fresh', 'state_fact')
    AND (
      (provider IN ('github', 'gitlab') AND (
        (envelope->'command' IS NOT NULL AND envelope->'command' <> 'null'::jsonb)
        OR (event_type = provider || '.issue.updated'
          AND envelope->'subject'->>'action' = 'labeled'
          AND envelope->'subject'->>'label' = 'unc')
      ))
      OR (provider = 'slack'
        AND event_type IN ('slack.mention', 'slack.thread_reply', 'slack.dm_message', 'slack.identity_link')
        AND jsonb_typeof(actor->'providerUserId') = 'string'
        AND actor->>'providerUserId' <> '')
    ), false) AS addressed
  FROM effective_sources
)
-- SQL equivalent of outbound/retired-operations.ts#isRetiredOperation and
-- channels.ts#automaticResultDestinationAllowed, including registered notice
-- disclosure categories. No receipt, sent row or ambiguous send is withdrawn.
UPDATE integration_outbox AS op
SET status = 'superseded', last_error_code = 'retired_operation',
    due_at = NULL, retry_after = NULL, claim_token = NULL, claim_expires_at = NULL,
    reconcile_due_at = NULL, reconcile_retry_after = NULL,
    reconcile_claim_token = NULL, reconcile_claim_expires_at = NULL,
    updated_at = now()
WHERE op.status = 'pending' AND (
  (op.op = 'identity_prompt' AND EXISTS (
    SELECT 1 FROM addressed_sources AS source
    WHERE source.id = COALESCE(op.identity_hold_id, op.delivery_id) AND NOT source.addressed
  ))
  OR op.idempotency_key ~ '^(question-notice:|question-answer:|slack-question-card:)'
  OR (op.op = 'status'
    AND op.destination->>'provider' NOT IN ('slack', 'outgoing_webhook')
    AND (op.destination->>'provider' IN ('github', 'gitlab')
      OR COALESCE(op.payload->>'text', '') <> ''))
  OR (op.disclosure_grant_id IS NULL AND EXISTS (
    SELECT 1 FROM tasks AS task, task_channels AS channel
    WHERE task.id = op.task_id AND channel.id = op.channel_id
      AND (
        op.lifecycle_seq IS NOT NULL OR op.op IN ('status', 'result_card')
        OR op.payload->'automaticResult' = 'true'::jsonb
        OR op.payload ? 'result' OR op.payload ? 'attemptId'
        OR op.payload->'notice'->>'kind' IN (
          'handoff_created', 'handoff_started', 'handoff_result_returned',
          'slack.canvas_link', 'slack.canvas_import'
        )
      )
      AND op.op <> 'closure_notice'
      AND NOT (channel.provider = 'slack' AND op.op = 'status')
      AND COALESCE(op.payload->'notice'->>'kind', '') NOT IN (
        'handoff_result_withheld', 'handoff_source_closed_again',
        'slack.canvas_sync', 'slack.canvas_link_delete'
      )
      AND (op.actor IS NULL OR op.actor->>'kind' = 'system')
      AND channel.logical_key IS DISTINCT FROM task.integration_origin_channel_key
      AND (NOT channel.result OR (channel.privacy = 'public' AND EXISTS (
        SELECT 1 FROM task_channels AS result_origin
        WHERE result_origin.task_id = task.id
          AND result_origin.logical_key = task.integration_origin_channel_key
          AND result_origin.privacy = 'private'
      )))
  ))
);
--> statement-breakpoint
DELETE FROM integration_status_refreshes;
--> statement-breakpoint
-- Match settleIdentityHeldDelivery: release the active hold and scheduler lease,
-- retain identity key/generation provenance, and settle its receipt atomically.
-- Slack holds are deliberately excluded from this cleanup.
WITH effective_sources AS (
  SELECT delivery.id, inbox.provider, inbox.actor, inbox.event_class, inbox.event_type,
    CASE WHEN delivery.prepared_occurrence IS NOT NULL
      THEN delivery.prepared_occurrence->'envelope' ELSE inbox.envelope END AS envelope
  FROM integration_inbox_deliveries AS delivery
  JOIN integration_inbox AS inbox ON inbox.id = delivery.inbox_id
  WHERE delivery.status = 'awaiting_identity' AND inbox.provider IN ('github', 'gitlab')
), settled AS (
  UPDATE integration_inbox_deliveries AS delivery
  SET status = 'settled', identity_hold_active = false,
      decision = 'ignored', reason = 'identity_required_unaddressed',
      settled_at = now(), due_at = NULL, claim_token = NULL, claim_until = NULL
  FROM effective_sources AS source
  WHERE delivery.id = source.id AND NOT COALESCE(
    NOT COALESCE((source.actor->>'isBot')::boolean, false)
    AND NOT COALESCE((source.actor->>'machine')::boolean, false)
    AND COALESCE(source.envelope->>'ignoredReason', '') = ''
    AND source.event_class IN ('fresh', 'state_fact')
    AND (
      (source.envelope->'command' IS NOT NULL AND source.envelope->'command' <> 'null'::jsonb)
      OR (source.event_type = source.provider || '.issue.updated'
        AND source.envelope->'subject'->>'action' = 'labeled'
        AND source.envelope->'subject'->>'label' = 'unc')
    ), false)
  RETURNING delivery.receipt_id
)
UPDATE integration_receipts AS receipt
SET decision = 'ignored', reason = 'identity_required_unaddressed', updated_at = now()
FROM settled WHERE receipt.id = settled.receipt_id;
--> statement-breakpoint
-- Match lockIdentityHoldGroup: if cleanup settled the group leader, reparent
-- its generation to the first surviving addressed hold and arm that leader.
-- Retain historical group membership for prompt/receipt provenance.
WITH orphaned AS (
  SELECT survivor.identity_key, survivor.identity_generation,
    (array_agg(survivor.id ORDER BY survivor.id))[1] AS leader_id
  FROM integration_inbox_deliveries AS survivor
  JOIN integration_inbox AS inbox ON inbox.id = survivor.inbox_id
  WHERE survivor.status = 'awaiting_identity' AND inbox.provider IN ('github', 'gitlab')
    AND EXISTS (
      SELECT 1 FROM integration_inbox_deliveries AS retired
      WHERE retired.identity_key = survivor.identity_key
        AND retired.identity_generation = survivor.identity_generation
        AND retired.reason = 'identity_required_unaddressed' AND retired.status = 'settled'
    )
  GROUP BY survivor.identity_key, survivor.identity_generation
  HAVING bool_and(survivor.identity_group_id IS NOT NULL)
)
UPDATE integration_inbox_deliveries AS member
SET identity_group_id = CASE WHEN member.id = orphaned.leader_id THEN NULL ELSE orphaned.leader_id END,
    due_at = CASE WHEN member.id = orphaned.leader_id THEN now() ELSE member.due_at END
FROM orphaned, integration_inbox AS member_inbox
WHERE member.identity_key = orphaned.identity_key
  AND member.identity_generation = orphaned.identity_generation
  AND member_inbox.id = member.inbox_id
  AND member_inbox.provider IN ('github', 'gitlab');
--> statement-breakpoint
-- System keys identify seeded heads, independently of editable display names.
UPDATE project_subscriptions SET enabled = false
WHERE template_id IN (
  SELECT id FROM project_templates
  WHERE system_key ~ '^forge:(github|gitlab):.*:follow-up:pr[.]updated$'
    AND deleted_at IS NULL
);
--> statement-breakpoint
UPDATE project_templates SET deleted_at = now(), enabled = false, updated_at = now()
WHERE system_key ~ '^forge:(github|gitlab):.*:follow-up:pr[.]updated$'
  AND deleted_at IS NULL;
