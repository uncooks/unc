-- Deterministic task-policy expansion. Goal-child policy takes precedence over API/schedule.
UPDATE tasks
SET delivery_code = COALESCE(
      delivery_code,
      CASE
        WHEN goal_task_id IS NOT NULL THEN 'required'
        WHEN deliverable = 'answer' THEN 'not_required'
        ELSE 'required'
      END
    ),
    result_requirement = COALESCE(
      result_requirement,
      CASE
        WHEN goal_task_id IS NOT NULL THEN 'required'
        WHEN kind = 'api' OR origin = 'api'
          OR next_run_at IS NOT NULL OR repeat_count IS NOT NULL OR repeat_unit IS NOT NULL
          THEN 'optional'
        WHEN deliverable = 'answer' THEN 'optional'
        ELSE 'required'
      END
    );
--> statement-breakpoint

-- One exact full snapshot at the current document version. Older changelog rows stay audit-only.
WITH rendered AS (
  SELECT d.id AS document_id,
         d.project_id,
         d.version,
         d.title,
         d.updated_at,
         COALESCE(
           string_agg(
             '<!-- section: ' || s.id || ' (v' || s.version::text || ') -->'
             || CASE
                  WHEN s.level > 0 AND s.heading <> ''
                    THEN E'\n\n' || repeat('#', s.level) || ' ' || s.heading
                  ELSE ''
                END
             || CASE WHEN s.body <> '' THEN E'\n\n' || s.body ELSE '' END,
             E'\n\n' ORDER BY s.position, s.id
           ),
           ''
         ) AS markdown
  FROM documents d
  LEFT JOIN document_sections s ON s.document_id = d.id
  GROUP BY d.id, d.project_id, d.version, d.title, d.updated_at
)
INSERT INTO document_revisions (
  id, project_id, document_id, version, canonical_markdown, content_hash,
  title, rationale, source_kind, created_at
)
SELECT 'revision_backfill_' || md5(r.document_id || ':' || r.version::text),
       r.project_id,
       r.document_id,
       r.version,
       r.markdown,
       'md5:' || md5(r.markdown),
       r.title,
       'Expansion snapshot of the current section state.',
       'backfill',
       r.updated_at
FROM rendered r
ON CONFLICT (document_id, version) DO NOTHING;
--> statement-breakpoint

UPDATE documents d
SET placement = COALESCE(d.placement, 'task'),
    source_task_id = COALESCE(d.source_task_id, d.task_id),
    source_task_wire = COALESCE(d.source_task_wire, 'task_' || t.number::text),
    source_task_title = COALESCE(d.source_task_title, t.title),
    retention_state = COALESCE(d.retention_state, 'ordinary'),
    current_revision_id = COALESCE(
      d.current_revision_id,
      'revision_backfill_' || md5(d.id || ':' || d.version::text)
    )
FROM tasks t
WHERE t.id = d.task_id;
--> statement-breakpoint

-- One-to-one Slack installation parity copy. Legacy columns remain live through Wave 6.
INSERT INTO slack_installation_secrets (
  account_integration_id, account_id, provider, external_workspace_id,
  external_workspace_name, bot_token, signing_secret, bot_user_id, app_id,
  self_serve_claim_enabled, default_project_id, rate_limited_at, rate_limited_minute,
  last_inbound_event_at, last_inbound_event_type, last_inbound_event_channel_id,
  created_at, updated_at
)
SELECT id, account_id, provider, external_workspace_id,
       external_workspace_name, bot_token, signing_secret, bot_user_id, app_id,
       self_serve_claim_enabled, default_project_id, rate_limited_at, rate_limited_minute,
       last_inbound_event_at, last_inbound_event_type, last_inbound_event_channel_id,
       created_at, updated_at
FROM account_integrations
WHERE provider = 'slack'
ON CONFLICT (account_integration_id) DO UPDATE SET
  account_id = EXCLUDED.account_id,
  provider = EXCLUDED.provider,
  external_workspace_id = EXCLUDED.external_workspace_id,
  external_workspace_name = EXCLUDED.external_workspace_name,
  bot_token = EXCLUDED.bot_token,
  signing_secret = EXCLUDED.signing_secret,
  bot_user_id = EXCLUDED.bot_user_id,
  app_id = EXCLUDED.app_id,
  self_serve_claim_enabled = EXCLUDED.self_serve_claim_enabled,
  default_project_id = EXCLUDED.default_project_id,
  rate_limited_at = EXCLUDED.rate_limited_at,
  rate_limited_minute = EXCLUDED.rate_limited_minute,
  last_inbound_event_at = EXCLUDED.last_inbound_event_at,
  last_inbound_event_type = EXCLUDED.last_inbound_event_type,
  last_inbound_event_channel_id = EXCLUDED.last_inbound_event_channel_id,
  created_at = EXCLUDED.created_at,
  updated_at = EXCLUDED.updated_at;
--> statement-breakpoint

INSERT INTO slack_project_binding_settings (
  project_integration_id, project_id, task_notifications_enabled, dm_personal_runtime,
  roster_scan_state, roster_scan_started_at, roster_scan_completed_at, roster_scan_error,
  roster_scan_truncated, roster_warnings_overflow, roster_warnings, created_at, updated_at
)
SELECT pi.id, pi.project_id, pi.task_notifications_enabled, pi.dm_personal_runtime,
       pi.roster_scan_state, pi.roster_scan_started_at, pi.roster_scan_completed_at,
       pi.roster_scan_error, pi.roster_scan_truncated, pi.roster_warnings_overflow,
       pi.roster_warnings, pi.created_at, pi.updated_at
FROM project_integrations pi
JOIN account_integrations ai ON ai.id = pi.account_integration_id
WHERE ai.provider = 'slack'
ON CONFLICT (project_integration_id) DO UPDATE SET
  project_id = EXCLUDED.project_id,
  task_notifications_enabled = EXCLUDED.task_notifications_enabled,
  dm_personal_runtime = EXCLUDED.dm_personal_runtime,
  roster_scan_state = EXCLUDED.roster_scan_state,
  roster_scan_started_at = EXCLUDED.roster_scan_started_at,
  roster_scan_completed_at = EXCLUDED.roster_scan_completed_at,
  roster_scan_error = EXCLUDED.roster_scan_error,
  roster_scan_truncated = EXCLUDED.roster_scan_truncated,
  roster_warnings_overflow = EXCLUDED.roster_warnings_overflow,
  roster_warnings = EXCLUDED.roster_warnings,
  created_at = EXCLUDED.created_at,
  updated_at = EXCLUDED.updated_at;
--> statement-breakpoint

-- Itemless historical Results where current durable state proves success and a summary exists.
WITH candidates AS (
  SELECT t.id AS task_id, t.project_id, ts.cycle, t.summary, ts.finished_at,
         'result_backfill_' || md5(t.id || ':' || ts.cycle::text) AS result_id
  FROM tasks t
  JOIN task_states ts ON ts.task_id = t.id
  WHERE ts.phase = 'closed' AND ts.outcome = 'success'
    AND ts.health = 'healthy'
    AND t.goal_task_id IS NULL
    AND t.summary IS NOT NULL AND btrim(t.summary) <> ''
    AND (
      t.deliverable = 'answer' OR t.kind = 'api' OR t.origin = 'api'
      OR t.next_run_at IS NOT NULL OR t.repeat_count IS NOT NULL OR t.repeat_unit IS NOT NULL
    )
)
INSERT INTO task_results (
  id, project_id, task_id, cycle, sequence, state,
  acceptance_actor_kind, acceptance_actor_id, acceptance_cause, accepted_at,
  created_at, updated_at
)
SELECT c.result_id, c.project_id, c.task_id, c.cycle, 1, 'accepted',
       NULL, NULL, 'historical_success', c.finished_at,
       c.finished_at, c.finished_at
FROM candidates c
ON CONFLICT (task_id, sequence) DO NOTHING;
--> statement-breakpoint

WITH candidates AS (
  SELECT t.id AS task_id, t.project_id, ts.cycle, t.summary, ts.finished_at,
         'result_backfill_' || md5(t.id || ':' || ts.cycle::text) AS result_id
  FROM tasks t
  JOIN task_states ts ON ts.task_id = t.id
  WHERE ts.phase = 'closed' AND ts.outcome = 'success'
    AND ts.health = 'healthy'
    AND t.goal_task_id IS NULL
    AND t.summary IS NOT NULL AND btrim(t.summary) <> ''
    AND (
      t.deliverable = 'answer' OR t.kind = 'api' OR t.origin = 'api'
      OR t.next_run_at IS NOT NULL OR t.repeat_count IS NOT NULL OR t.repeat_unit IS NOT NULL
    )
)
INSERT INTO result_attempts (
  id, project_id, task_id, result_id, attempt_number, command_id,
  summary, request_hash, state, submitted_at, updated_at
)
SELECT 'attempt_backfill_' || md5(c.result_id || ':1'),
       c.project_id, c.task_id, c.result_id, 1,
       'historical-backfill:' || c.cycle::text,
       c.summary,
       md5(c.result_id || ':request') || md5('request:' || c.result_id),
       'accepted', c.finished_at, c.finished_at
FROM candidates c
JOIN task_results r ON r.id = c.result_id
ON CONFLICT (result_id, attempt_number) DO NOTHING;
--> statement-breakpoint

-- Exact repository history: canonical coordinator branch, exact commit SHA, designated PR,
-- and matching provider merge/close evidence. Ambiguous or incomplete rows produce no Result.
WITH code_evidence AS (
  SELECT t.id AS task_id, t.project_id, t.goal_task_id, t.summary,
         ts.cycle, ts.phase, ts.outcome, ts.assess_mode, ts.finished_at,
         p.git_provider, a.branch_name,
         commit_art.ref_data->>'sha' AS head_sha,
         pr_art.id AS pr_artifact_id, pr_art.pr_number, pr_art.pr_url,
         merged.id AS merged_event_id, merged.created_at AS merged_at,
         closed.id AS closed_event_id,
         'result_backfill_' || md5(t.id || ':' || ts.cycle::text) AS result_id
  FROM tasks t
  JOIN task_states ts ON ts.task_id = t.id
  JOIN projects p ON p.id = t.project_id
  JOIN LATERAL (
    SELECT branch_name
    FROM agents
    WHERE task_id = t.id AND wire_name = 'coordinator' AND branch_name <> ''
    ORDER BY id
    LIMIT 1
  ) a ON true
  JOIN LATERAL (
    SELECT ref_data
    FROM artifacts
    WHERE task_id = t.id AND type = 'commit'
      AND ref_data->>'branch' = a.branch_name
      AND ref_data->>'sha' ~ '^[0-9a-fA-F]{40}$'
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  ) commit_art ON true
  JOIN LATERAL (
    SELECT id, pr_number, pr_url, ref_data
    FROM artifacts
    WHERE task_id = t.id AND type = 'pr'
      AND ref_data->>'headBranch' = a.branch_name
      AND ref_data->>'headSha' ~ '^[0-9a-fA-F]{40}$'
      AND pr_number IS NOT NULL
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  ) pr_art ON true
  LEFT JOIN LATERAL (
    SELECT id, created_at
    FROM events
    WHERE task_id = t.id AND event_type = 'WebhookPrMerged'
      AND payload->>'prNumber' = pr_art.pr_number::text
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  ) merged ON true
  LEFT JOIN LATERAL (
    SELECT id
    FROM events
    WHERE task_id = t.id AND event_type = 'WebhookPrClosed'
      AND payload->>'prNumber' = pr_art.pr_number::text
    ORDER BY created_at DESC, id DESC
    LIMIT 1
  ) closed ON true
  WHERE (
      t.goal_task_id IS NOT NULL
      OR (
        t.deliverable = 'code'
        AND t.kind <> 'api' AND t.origin <> 'api'
        AND t.next_run_at IS NULL AND t.repeat_count IS NULL AND t.repeat_unit IS NULL
      )
    )
    AND t.summary IS NOT NULL AND btrim(t.summary) <> ''
    AND ts.health = 'healthy'
    AND p.git_provider IS NOT NULL
    AND lower(pr_art.ref_data->>'headSha') = lower(commit_art.ref_data->>'sha')
    AND (
      (ts.phase = 'closed' AND ts.outcome = 'success' AND merged.id IS NOT NULL)
      OR (ts.phase = 'assess' AND ts.assess_mode = 'deliverable'
          AND merged.id IS NULL AND closed.id IS NULL)
    )
)
INSERT INTO task_results (
  id, project_id, task_id, cycle, sequence, state,
  acceptance_actor_kind, acceptance_actor_id, acceptance_cause, accepted_at,
  created_at, updated_at
)
SELECT e.result_id, e.project_id, e.task_id, e.cycle, 1,
       CASE WHEN e.merged_event_id IS NOT NULL THEN 'accepted' ELSE 'open' END,
       NULL,
       NULL,
       CASE WHEN e.merged_event_id IS NOT NULL THEN 'provider_merge' ELSE NULL END,
       e.merged_at,
       COALESCE(e.merged_at, e.finished_at, now()), COALESCE(e.merged_at, e.finished_at, now())
FROM code_evidence e
ON CONFLICT (task_id, sequence) DO NOTHING;
--> statement-breakpoint

WITH code_evidence AS (
  SELECT t.id AS task_id, t.project_id, t.goal_task_id, t.summary,
         ts.cycle, ts.phase, ts.outcome, ts.assess_mode, ts.finished_at,
         p.git_provider, a.branch_name,
         commit_art.ref_data->>'sha' AS head_sha,
         pr_art.id AS pr_artifact_id, pr_art.pr_number, pr_art.pr_url,
         merged.id AS merged_event_id, merged.created_at AS merged_at,
         closed.id AS closed_event_id,
         'result_backfill_' || md5(t.id || ':' || ts.cycle::text) AS result_id
  FROM tasks t
  JOIN task_states ts ON ts.task_id = t.id
  JOIN projects p ON p.id = t.project_id
  JOIN LATERAL (SELECT branch_name FROM agents WHERE task_id = t.id AND wire_name = 'coordinator' AND branch_name <> '' ORDER BY id LIMIT 1) a ON true
  JOIN LATERAL (SELECT ref_data FROM artifacts WHERE task_id = t.id AND type = 'commit' AND ref_data->>'branch' = a.branch_name AND ref_data->>'sha' ~ '^[0-9a-fA-F]{40}$' ORDER BY created_at DESC, id DESC LIMIT 1) commit_art ON true
  JOIN LATERAL (SELECT id, pr_number, pr_url, ref_data FROM artifacts WHERE task_id = t.id AND type = 'pr' AND ref_data->>'headBranch' = a.branch_name AND ref_data->>'headSha' ~ '^[0-9a-fA-F]{40}$' AND pr_number IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1) pr_art ON true
  LEFT JOIN LATERAL (SELECT id, created_at FROM events WHERE task_id = t.id AND event_type = 'WebhookPrMerged' AND payload->>'prNumber' = pr_art.pr_number::text ORDER BY created_at DESC, id DESC LIMIT 1) merged ON true
  LEFT JOIN LATERAL (SELECT id FROM events WHERE task_id = t.id AND event_type = 'WebhookPrClosed' AND payload->>'prNumber' = pr_art.pr_number::text ORDER BY created_at DESC, id DESC LIMIT 1) closed ON true
  WHERE (
      t.goal_task_id IS NOT NULL
      OR (
        t.deliverable = 'code' AND t.kind <> 'api' AND t.origin <> 'api'
        AND t.next_run_at IS NULL AND t.repeat_count IS NULL AND t.repeat_unit IS NULL
      )
    )
    AND t.summary IS NOT NULL AND btrim(t.summary) <> '' AND ts.health = 'healthy'
    AND p.git_provider IS NOT NULL
    AND lower(pr_art.ref_data->>'headSha') = lower(commit_art.ref_data->>'sha')
    AND ((ts.phase = 'closed' AND ts.outcome = 'success' AND merged.id IS NOT NULL)
      OR (ts.phase = 'assess' AND ts.assess_mode = 'deliverable' AND merged.id IS NULL AND closed.id IS NULL))
)
INSERT INTO result_attempts (
  id, project_id, task_id, result_id, attempt_number, command_id,
  summary, request_hash, state, submitted_at, updated_at
)
SELECT 'attempt_backfill_' || md5(e.result_id || ':1'),
       e.project_id, e.task_id, e.result_id, 1,
       'historical-backfill:' || e.cycle::text,
       e.summary,
       md5(e.result_id || ':request') || md5('request:' || e.result_id),
       CASE WHEN e.merged_event_id IS NOT NULL THEN 'accepted' ELSE 'submitted' END,
       COALESCE(e.finished_at, now()), COALESCE(e.finished_at, now())
FROM code_evidence e
JOIN task_results r ON r.id = e.result_id
ON CONFLICT (result_id, attempt_number) DO NOTHING;
--> statement-breakpoint

WITH code_evidence AS (
  SELECT t.id AS task_id, t.project_id, t.goal_task_id, ts.cycle,
         p.git_provider, a.branch_name,
         commit_art.ref_data->>'sha' AS head_sha,
         pr_art.id AS pr_artifact_id, pr_art.pr_number, pr_art.pr_url,
         merged.id AS merged_event_id, merged.created_at AS merged_at,
         closed.id AS closed_event_id,
         'result_backfill_' || md5(t.id || ':' || ts.cycle::text) AS result_id
  FROM tasks t
  JOIN task_states ts ON ts.task_id = t.id
  JOIN projects p ON p.id = t.project_id
  JOIN LATERAL (SELECT branch_name FROM agents WHERE task_id = t.id AND wire_name = 'coordinator' AND branch_name <> '' ORDER BY id LIMIT 1) a ON true
  JOIN LATERAL (SELECT ref_data FROM artifacts WHERE task_id = t.id AND type = 'commit' AND ref_data->>'branch' = a.branch_name AND ref_data->>'sha' ~ '^[0-9a-fA-F]{40}$' ORDER BY created_at DESC, id DESC LIMIT 1) commit_art ON true
  JOIN LATERAL (SELECT id, pr_number, pr_url, ref_data FROM artifacts WHERE task_id = t.id AND type = 'pr' AND ref_data->>'headBranch' = a.branch_name AND ref_data->>'headSha' ~ '^[0-9a-fA-F]{40}$' AND pr_number IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1) pr_art ON true
  LEFT JOIN LATERAL (SELECT id, created_at FROM events WHERE task_id = t.id AND event_type = 'WebhookPrMerged' AND payload->>'prNumber' = pr_art.pr_number::text ORDER BY created_at DESC, id DESC LIMIT 1) merged ON true
  LEFT JOIN LATERAL (SELECT id FROM events WHERE task_id = t.id AND event_type = 'WebhookPrClosed' AND payload->>'prNumber' = pr_art.pr_number::text ORDER BY created_at DESC, id DESC LIMIT 1) closed ON true
  WHERE (
      t.goal_task_id IS NOT NULL
      OR (
        t.deliverable = 'code' AND t.kind <> 'api' AND t.origin <> 'api'
        AND t.next_run_at IS NULL AND t.repeat_count IS NULL AND t.repeat_unit IS NULL
      )
    )
    AND t.summary IS NOT NULL AND btrim(t.summary) <> '' AND ts.health = 'healthy'
    AND p.git_provider IS NOT NULL
    AND lower(pr_art.ref_data->>'headSha') = lower(commit_art.ref_data->>'sha')
    AND ((ts.phase = 'closed' AND ts.outcome = 'success' AND merged.id IS NOT NULL)
      OR (ts.phase = 'assess' AND ts.assess_mode = 'deliverable' AND merged.id IS NULL AND closed.id IS NULL))
)
INSERT INTO result_items (
  id, project_id, attempt_id, position, registered_type, role, title, display_metadata,
  snapshot_source_task_id, snapshot_branch, snapshot_head_sha, snapshot_provider,
  snapshot_pr_number, snapshot_pr_url, snapshot_merge_commit_sha, snapshot_provider_receipt
)
SELECT 'item_backfill_' || md5(e.result_id || ':repository'),
       e.project_id,
       'attempt_backfill_' || md5(e.result_id || ':1'),
       0,
       CASE WHEN e.goal_task_id IS NOT NULL THEN 'goal_child_snapshot' ELSE 'repository_snapshot' END,
       'primary',
       CASE WHEN e.goal_task_id IS NOT NULL THEN 'Goal child repository snapshot' ELSE 'Repository snapshot' END,
       '{}'::jsonb,
       e.task_id, e.branch_name, e.head_sha, e.git_provider,
       e.pr_number, e.pr_url, NULL,
       CASE WHEN e.merged_event_id IS NOT NULL
         THEN jsonb_build_object('mergeEventId', e.merged_event_id, 'pullRequestArtifactId', e.pr_artifact_id)
         ELSE jsonb_build_object('pullRequestArtifactId', e.pr_artifact_id)
       END
FROM code_evidence e
JOIN result_attempts ra ON ra.id = 'attempt_backfill_' || md5(e.result_id || ':1')
ON CONFLICT (attempt_id, position) DO NOTHING;
--> statement-breakpoint

UPDATE task_results r
SET current_attempt_id = a.id
FROM result_attempts a
WHERE a.result_id = r.id AND a.attempt_number = 1
  AND r.current_attempt_id IS DISTINCT FROM a.id;
