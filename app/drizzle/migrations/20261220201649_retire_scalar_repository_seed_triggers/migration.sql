-- Slack bindings do not depend on repository attachment or Git credentials.
CREATE OR REPLACE FUNCTION unc_dirty_slack_loop_seeds(scope jsonb) RETURNS void LANGUAGE sql AS $$
  INSERT INTO integration_loop_seed_demands (project_id, provider, connection_key)
  SELECT DISTINCT b.project_id, 'slack', a.id
  FROM project_integrations b JOIN account_integrations a ON a.id = b.account_integration_id
  WHERE a.provider = 'slack'
    AND (NOT scope ? 'projectId' OR b.project_id = scope->>'projectId')
    AND (NOT scope ? 'accountId' OR a.account_id = scope->>'accountId')
    AND (NOT scope ? 'provider' OR scope->>'provider' = 'slack')
    AND (NOT scope ? 'connectionKey' OR a.id = scope->>'connectionKey')
    AND (NOT scope ? 'installationId' OR a.id = scope->>'installationId')
    AND (NOT scope ? 'workflowId' OR b.workflow_id = scope->>'workflowId')
    AND (NOT scope ? 'runtimeId' OR b.runtime_id = scope->>'runtimeId')
    AND (NOT scope ? 'userId' OR b.created_by = scope->>'userId')
    AND jsonb_build_array(b.project_id, 'slack'::text, a.id)::text
      <> coalesce(current_setting('unc.loop_seed_target', true), '')
  ON CONFLICT (project_id, provider, connection_key, transaction_id) DO NOTHING;
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_loop_seed_input_changed() RETURNS trigger AS $$
DECLARE
  before_row jsonb;
  after_row jsonb;
  input_row jsonb;
  watched text;
  changed boolean := TG_OP <> 'UPDATE';
  scope jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN before_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN after_row := to_jsonb(NEW); END IF;
  IF NOT changed THEN
    FOREACH watched IN ARRAY string_to_array(TG_ARGV[0], ',') LOOP
      IF (CASE WHEN watched = 'disabled_at'
        THEN (before_row->>watched IS NULL) IS DISTINCT FROM (after_row->>watched IS NULL)
        ELSE before_row->watched IS DISTINCT FROM after_row->watched END) THEN changed := true; EXIT; END IF;
    END LOOP;
  END IF;
  IF NOT changed THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'account_integrations' THEN
    IF TG_WHEN = 'BEFORE' THEN
      -- Read the project allowlist before DELETE cascades it away.
      PERFORM unc_dirty_remote_loop_seed_installation(before_row, NULL);
      RETURN OLD;
    END IF;
    IF after_row IS NOT NULL THEN
      PERFORM unc_dirty_remote_loop_seed_installation(before_row, after_row);
      IF unc_loop_seed_installation_semantics('slack', before_row, NULL, NULL)
        IS DISTINCT FROM unc_loop_seed_installation_semantics('slack', after_row, NULL, NULL) THEN
        PERFORM unc_dirty_slack_loop_seeds(jsonb_build_object('installationId', after_row->>'id'));
        IF before_row IS NOT NULL AND before_row->>'id' IS DISTINCT FROM after_row->>'id' THEN
          PERFORM unc_dirty_slack_loop_seeds(jsonb_build_object('installationId', before_row->>'id'));
        END IF;
      END IF;
    END IF;
    RETURN NULL;
  END IF;
  -- Both identities matter when a binding, workflow reference or connection moves.
  FOR input_row IN SELECT DISTINCT r FROM unnest(ARRAY[before_row, after_row]) r WHERE r IS NOT NULL LOOP
    CASE TG_TABLE_NAME
      WHEN 'project_git_remotes' THEN
        PERFORM unc_dirty_remote_loop_seeds(jsonb_build_object('remoteId', input_row->>'id'));
        CONTINUE;
      WHEN 'project_integrations', 'account_integration_projects' THEN
        scope := jsonb_build_object('projectId', input_row->>'project_id',
          'installationId', input_row->>'account_integration_id');
        IF TG_TABLE_NAME = 'account_integration_projects' THEN
          PERFORM unc_dirty_remote_loop_seeds(scope || jsonb_build_object(
            'accountId', input_row->>'account_id', 'grantChanged', true));
        END IF;
        PERFORM unc_dirty_slack_loop_seeds(scope);
        CONTINUE;
      WHEN 'slack_installation_secrets' THEN
        PERFORM unc_dirty_slack_loop_seeds(jsonb_build_object('installationId', input_row->>'account_integration_id'));
        CONTINUE;
      WHEN 'integration_connection_defaults' THEN
        scope := jsonb_build_object('accountId', input_row->>'account_id', 'provider', input_row->>'provider');
        PERFORM unc_dirty_remote_loop_seeds(scope || jsonb_build_object('defaultKey', input_row->>'connection_key'));
        PERFORM unc_dirty_slack_loop_seeds(scope || jsonb_build_object('connectionKey', input_row->>'connection_key'));
        CONTINUE;
      WHEN 'workflows' THEN scope := jsonb_build_object('workflowId', input_row->>'id');
      WHEN 'runtimes' THEN scope := jsonb_build_object('runtimeId', input_row->>'id');
      WHEN 'members' THEN scope := jsonb_build_object('accountId', input_row->>'organization_id', 'userId', input_row->>'user_id');
      WHEN 'secrets' THEN
        IF input_row->>'scope' = 'account' THEN
          scope := jsonb_build_object('installationId', input_row->>'scope_id');
          IF input_row->>'bind_purpose' = 'git-token' AND input_row->>'bind_label' = ''
            AND input_row->>'name' IN ('git_pat_token', 'gitlab_bot_token') THEN
            PERFORM unc_dirty_remote_loop_seeds(scope || jsonb_build_object(
              'accountId', input_row->>'account_id', 'installationProvider',
              CASE input_row->>'name' WHEN 'git_pat_token' THEN 'git_pat' ELSE 'gitlab_bot' END));
          END IF;
          PERFORM unc_dirty_slack_loop_seeds(scope);
        END IF;
        CONTINUE;
      WHEN 'project_subscriptions' THEN
        scope := jsonb_build_object('projectId', input_row->>'project_id', 'provider', input_row->>'provider',
          'connectionKey', input_row->>'connection_key', 'repositoryId', input_row#>>'{authority_config,repository,id}',
          'repositoryHost', input_row#>>'{authority_config,repository,host}');
      WHEN 'project_loops', 'project_loop_revisions' THEN
        FOR scope IN SELECT jsonb_build_object('projectId', s.project_id, 'provider', s.provider,
          'connectionKey', s.connection_key, 'repositoryId', s.authority_config#>>'{repository,id}',
          'repositoryHost', s.authority_config#>>'{repository,host}')
          FROM project_subscriptions s WHERE s.loop_id =
            CASE WHEN TG_TABLE_NAME = 'project_loops' THEN (input_row->>'id')::uuid ELSE (input_row->>'loop_id')::uuid END
        LOOP
          PERFORM unc_dirty_remote_loop_seeds(scope);
          PERFORM unc_dirty_slack_loop_seeds(scope);
        END LOOP;
        CONTINUE;
      ELSE RAISE EXCEPTION 'unsupported seed input table %', TG_TABLE_NAME;
    END CASE;
    PERFORM unc_dirty_remote_loop_seeds(scope);
    PERFORM unc_dirty_slack_loop_seeds(scope);
  END LOOP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON projects;--> statement-breakpoint
DROP FUNCTION IF EXISTS unc_dirty_loop_seed_installation(jsonb, jsonb);--> statement-breakpoint
DROP FUNCTION IF EXISTS unc_dirty_loop_seeds(jsonb);
--> statement-breakpoint
DROP TRIGGER task_retention_project_policy ON projects;
--> statement-breakpoint
CREATE TRIGGER task_retention_project_policy BEFORE UPDATE ON projects FOR EACH ROW
WHEN ((OLD.id, OLD.account_id, OLD.task_data_retention_days, OLD.canvas_deletion_started_at)
   IS DISTINCT FROM
      (NEW.id, NEW.account_id, NEW.task_data_retention_days, NEW.canvas_deletion_started_at))
EXECUTE FUNCTION task_retention_track_project();
