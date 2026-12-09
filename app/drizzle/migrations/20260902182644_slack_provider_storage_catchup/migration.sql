LOCK TABLE account_integrations, project_integrations,
  slack_installation_secrets, slack_project_binding_settings
  IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint

INSERT INTO slack_installation_secrets (
  account_integration_id, account_id, provider, external_workspace_id,
  external_workspace_name, bot_token, signing_secret, bot_user_id, app_id,
  self_serve_claim_enabled, default_project_id, rate_limited_at, rate_limited_minute,
  last_inbound_event_at, last_inbound_event_type, last_inbound_event_channel_id,
  health_checked_at, health_error, created_at, updated_at
)
SELECT id, account_id, provider, external_workspace_id,
       external_workspace_name, bot_token, signing_secret, bot_user_id, app_id,
       self_serve_claim_enabled, default_project_id, rate_limited_at, rate_limited_minute,
       last_inbound_event_at, last_inbound_event_type, last_inbound_event_channel_id,
       health_checked_at, health_error, created_at, updated_at
FROM account_integrations
WHERE provider = 'slack'
  AND external_workspace_id IS NOT NULL
  AND bot_token IS NOT NULL
  AND signing_secret IS NOT NULL
  AND bot_user_id IS NOT NULL
  AND self_serve_claim_enabled IS NOT NULL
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
  health_checked_at = EXCLUDED.health_checked_at,
  health_error = EXCLUDED.health_error,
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
  AND pi.task_notifications_enabled IS NOT NULL
  AND pi.dm_personal_runtime IS NOT NULL
  AND pi.roster_scan_state IS NOT NULL
  AND pi.roster_scan_truncated IS NOT NULL
  AND pi.roster_warnings_overflow IS NOT NULL
  AND pi.roster_warnings IS NOT NULL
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

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM account_integrations ai
    LEFT JOIN slack_installation_secrets sis
      ON sis.account_integration_id = ai.id
     AND sis.account_id = ai.account_id
     AND sis.provider = ai.provider
    WHERE ai.provider = 'slack' AND sis.account_integration_id IS NULL
  ) THEN
    RAISE EXCEPTION 'slack provider storage catch-up: installation parent mismatch';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM project_integrations pi
    JOIN account_integrations ai ON ai.id = pi.account_integration_id
    LEFT JOIN slack_project_binding_settings spbs
      ON spbs.project_integration_id = pi.id
     AND spbs.project_id = pi.project_id
    WHERE ai.provider = 'slack' AND spbs.project_integration_id IS NULL
  ) THEN
    RAISE EXCEPTION 'slack provider storage catch-up: binding parent mismatch';
  END IF;

  IF (SELECT count(*) FROM account_integrations WHERE provider = 'slack')
     <> (SELECT count(*) FROM slack_installation_secrets) THEN
    RAISE EXCEPTION 'slack provider storage catch-up: installation row count mismatch';
  END IF;

  IF (SELECT count(*)
      FROM project_integrations pi
      JOIN account_integrations ai ON ai.id = pi.account_integration_id
      WHERE ai.provider = 'slack')
     <> (SELECT count(*) FROM slack_project_binding_settings) THEN
    RAISE EXCEPTION 'slack provider storage catch-up: binding row count mismatch';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM account_integrations ai
    JOIN slack_installation_secrets sis ON sis.account_integration_id = ai.id
    WHERE ai.provider = 'slack'
      AND NOT (
        sis.account_id IS NOT DISTINCT FROM ai.account_id
        AND sis.provider IS NOT DISTINCT FROM ai.provider
        AND sis.external_workspace_id IS NOT DISTINCT FROM ai.external_workspace_id
        AND sis.external_workspace_name IS NOT DISTINCT FROM ai.external_workspace_name
        AND sis.bot_token IS NOT DISTINCT FROM ai.bot_token
        AND sis.signing_secret IS NOT DISTINCT FROM ai.signing_secret
        AND sis.bot_user_id IS NOT DISTINCT FROM ai.bot_user_id
        AND sis.app_id IS NOT DISTINCT FROM ai.app_id
        AND sis.self_serve_claim_enabled IS NOT DISTINCT FROM ai.self_serve_claim_enabled
        AND sis.default_project_id IS NOT DISTINCT FROM ai.default_project_id
        AND sis.rate_limited_at IS NOT DISTINCT FROM ai.rate_limited_at
        AND sis.rate_limited_minute IS NOT DISTINCT FROM ai.rate_limited_minute
        AND sis.last_inbound_event_at IS NOT DISTINCT FROM ai.last_inbound_event_at
        AND sis.last_inbound_event_type IS NOT DISTINCT FROM ai.last_inbound_event_type
        AND sis.last_inbound_event_channel_id IS NOT DISTINCT FROM ai.last_inbound_event_channel_id
        AND sis.health_checked_at IS NOT DISTINCT FROM ai.health_checked_at
        AND sis.health_error IS NOT DISTINCT FROM ai.health_error
        AND sis.created_at IS NOT DISTINCT FROM ai.created_at
        AND sis.updated_at IS NOT DISTINCT FROM ai.updated_at
      )
  ) THEN
    RAISE EXCEPTION 'slack provider storage catch-up: installation field mismatch';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM project_integrations pi
    JOIN account_integrations ai ON ai.id = pi.account_integration_id
    JOIN slack_project_binding_settings spbs ON spbs.project_integration_id = pi.id
    WHERE ai.provider = 'slack'
      AND NOT (
        spbs.project_id IS NOT DISTINCT FROM pi.project_id
        AND spbs.task_notifications_enabled IS NOT DISTINCT FROM pi.task_notifications_enabled
        AND spbs.dm_personal_runtime IS NOT DISTINCT FROM pi.dm_personal_runtime
        AND spbs.roster_scan_state IS NOT DISTINCT FROM pi.roster_scan_state
        AND spbs.roster_scan_started_at IS NOT DISTINCT FROM pi.roster_scan_started_at
        AND spbs.roster_scan_completed_at IS NOT DISTINCT FROM pi.roster_scan_completed_at
        AND spbs.roster_scan_error IS NOT DISTINCT FROM pi.roster_scan_error
        AND spbs.roster_scan_truncated IS NOT DISTINCT FROM pi.roster_scan_truncated
        AND spbs.roster_warnings_overflow IS NOT DISTINCT FROM pi.roster_warnings_overflow
        AND spbs.roster_warnings IS NOT DISTINCT FROM pi.roster_warnings
        AND spbs.created_at IS NOT DISTINCT FROM pi.created_at
        AND spbs.updated_at IS NOT DISTINCT FROM pi.updated_at
      )
  ) THEN
    RAISE EXCEPTION 'slack provider storage catch-up: binding field mismatch';
  END IF;
END $$;
--> statement-breakpoint

UPDATE account_integrations
SET external_workspace_id = NULL,
    external_workspace_name = NULL,
    bot_token = NULL,
    signing_secret = NULL,
    bot_user_id = NULL,
    app_id = NULL,
    self_serve_claim_enabled = NULL,
    default_project_id = NULL,
    rate_limited_at = NULL,
    rate_limited_minute = NULL,
    last_inbound_event_at = NULL,
    last_inbound_event_type = NULL,
    last_inbound_event_channel_id = NULL,
    health_checked_at = NULL,
    health_error = NULL
WHERE provider = 'slack';
--> statement-breakpoint

UPDATE project_integrations pi
SET task_notifications_enabled = NULL,
    dm_personal_runtime = NULL,
    roster_scan_state = NULL,
    roster_scan_started_at = NULL,
    roster_scan_completed_at = NULL,
    roster_scan_error = NULL,
    roster_scan_truncated = NULL,
    roster_warnings_overflow = NULL,
    roster_warnings = NULL
FROM account_integrations ai
WHERE ai.id = pi.account_integration_id
  AND ai.provider = 'slack';
