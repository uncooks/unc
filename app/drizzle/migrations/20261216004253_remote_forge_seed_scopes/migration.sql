CREATE OR REPLACE FUNCTION unc_loop_seed_installation_semantics(
  kind text, installation jsonb, repository_id text, repository_url text
) RETURNS jsonb AS $$
  SELECT CASE WHEN installation IS NULL OR installation->>'provider' IS DISTINCT FROM kind THEN NULL ELSE
    CASE kind WHEN 'github_app' THEN jsonb_build_array(installation->'account_id', installation->'provider', installation->'external_id', installation->'access_mode', (installation->>'disabled_at' IS NOT NULL), (installation#>>'{config,suspendedAt}' IS NOT NULL), installation#>'{config,capabilities,permissions,actions}', installation#>'{config,capabilities,permissions,checks}', installation#>'{config,capabilities,permissions,contents}', installation#>'{config,capabilities,permissions,deployments}', installation#>'{config,capabilities,permissions,issues}', installation#>'{config,capabilities,permissions,pull_requests}', installation#>'{config,capabilities,permissions,statuses}', installation#>'{config,capabilities,permissions,metadata}', CASE WHEN jsonb_typeof(installation#>'{config,capabilities,events}') = 'array'
      THEN (SELECT coalesce(jsonb_agg(DISTINCT value ORDER BY value), '[]'::jsonb)
        FROM jsonb_array_elements_text(installation#>'{config,capabilities,events}')
        WHERE value IN ('issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'push', 'release', 'create', 'deployment', 'deployment_status', 'status', 'check_run', 'check_suite', 'workflow_job', 'workflow_run')) ELSE NULL END, (SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('repoId', entry->'repoId', 'fullName', entry->'fullName', 'key', entry->'key') ORDER BY jsonb_build_object('repoId', entry->'repoId', 'fullName', entry->'fullName', 'key', entry->'key')), '[]'::jsonb)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(installation->'coverage') = 'array'
          THEN installation->'coverage' ELSE '[]'::jsonb END) entry WHERE (repository_id IS NULL OR entry->>'repoId' = repository_id)))
WHEN 'gitlab_bot' THEN jsonb_build_array(installation->'account_id', installation->'provider', installation->'external_id', installation->'access_mode', (installation->>'disabled_at' IS NOT NULL), installation#>'{config,host}', installation#>'{config,botUserId}', installation#>'{config,tokenExpiresAt}', (SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object('kind', entry->'kind', 'path', entry->'path', 'accessLevel', entry->'accessLevel', 'projectId', entry->'projectId') ORDER BY jsonb_build_object('kind', entry->'kind', 'path', entry->'path', 'accessLevel', entry->'accessLevel', 'projectId', entry->'projectId')), '[]'::jsonb)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(installation->'coverage') = 'array'
          THEN installation->'coverage' ELSE '[]'::jsonb END) entry WHERE
        repository_url IS NULL OR (entry->>'kind' = 'project' AND entry->>'path' = repository_path)
        OR (entry->>'kind' = 'group' AND starts_with(repository_path, (entry->>'path') || '/'))))
WHEN 'slack' THEN jsonb_build_array(installation->'account_id', installation->'provider', installation->'external_id', installation->'access_mode', (installation->>'disabled_at' IS NOT NULL)) ELSE NULL END END
  FROM (SELECT regexp_replace(regexp_replace(lower(repository_url), '^https?://[^/]+/', ''), '(\.git)?/*$', '') AS repository_path) path;
$$ LANGUAGE SQL IMMUTABLE;
--> statement-breakpoint
-- Byte-for-byte with the TypeScript tuple keys; the scalar keys remain untouched.
CREATE OR REPLACE FUNCTION unc_forge_seed_storage_key(logical_key text, remote_id text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT array_to_json(ARRAY['forge-remote-seed-v1', logical_key, remote_id])::text;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_forge_repository_default_key(logical_key text, origin text, repository_id text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT array_to_json(ARRAY['forge-repository-default-v1', logical_key, origin, repository_id])::text;
$$;
--> statement-breakpoint
-- Coverage is an invalidation hint, not an authority check. A competing
-- credential can change the winner even when its key isn't saved on the remote.
CREATE OR REPLACE FUNCTION unc_forge_seed_coverage(r project_git_remotes, i jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_agg(DISTINCT value - 'verifiedAt' ORDER BY value - 'verifiedAt')
  FROM (SELECT regexp_replace(regexp_replace(lower(r.repo_url), '^https?://[^/]+/', ''), '(\.git)?/*$', '')
    AS repository_path) path
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(i->'coverage') = 'array'
    THEN i->'coverage' ELSE '[]'::jsonb END)
  WHERE i->>'account_id' = r.account_id AND CASE i->>'provider'
    WHEN 'github_app' THEN r.git_provider = 'github' AND r.origin = 'https://github.com'
      AND value->>'repoId' = r.forge_repo_id AND value->>'key' = path.repository_path
      AND lower(value->>'fullName') = path.repository_path
    WHEN 'gitlab_bot' THEN r.git_provider = 'gitlab' AND i#>>'{config,host}' = split_part(r.origin, '://', 2)
      AND jsonb_typeof(value->'accessLevel') = 'number' AND value->'accessLevel' >= '30'::jsonb
      AND ((value->>'kind' = 'project' AND value->>'path' = path.repository_path
        AND value->>'projectId' = r.forge_repo_id)
        OR (value->>'kind' = 'group' AND starts_with(path.repository_path, (value->>'path') || '/')))
    WHEN 'git_pat' THEN i#>>'{config,provider}' = r.git_provider AND i#>>'{config,origin}' = r.origin
      AND value->>'forgeRepoId' = r.forge_repo_id AND value->>'repoUrlKey' = r.repo_url_key
    ELSE false END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_forge_seed_project_granted(r project_git_remotes, i jsonb)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT i->>'access_mode' = 'all_projects' OR EXISTS (
    SELECT 1 FROM account_integration_projects g
    WHERE g.account_id = r.account_id AND g.project_id = r.project_id
      AND g.account_integration_id = i->>'id'
  );
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_dirty_remote_loop_seeds(scope jsonb) RETURNS void LANGUAGE sql AS $$
  INSERT INTO integration_loop_seed_demands (project_id, provider, connection_key)
  SELECT r.project_id, r.git_provider, k.storage_key
  FROM project_git_remotes r
  CROSS JOIN LATERAL (
    SELECT r.forge_automation->>'connectionKey' AS logical_key,
      unc_forge_seed_storage_key(r.forge_automation->>'connectionKey', r.id) AS storage_key
  ) k
  WHERE current_setting('unc.git_backfill', true) IS DISTINCT FROM 'on'
    AND r.state = 'attached'
    AND r.forge_automation->>'provider' = r.git_provider
    AND r.forge_automation->>'repositoryId' = r.forge_repo_id
    AND r.forge_automation->>'host' = split_part(r.origin, '://', 2)
    AND k.storage_key IS NOT NULL
    AND (NOT scope ? 'remoteId' OR scope->>'remoteId' = r.id)
    AND (NOT scope ? 'accountId' OR scope->>'accountId' = r.account_id)
    AND (NOT scope ? 'projectId' OR scope->>'projectId' = r.project_id)
    AND (NOT scope ? 'provider' OR scope->>'provider' = r.git_provider)
    AND (NOT scope ? 'connectionKey' OR scope->>'connectionKey' = k.logical_key)
    AND (NOT scope ? 'defaultKey'
      OR scope->>'defaultKey' = unc_forge_repository_default_key(k.logical_key, r.origin, r.forge_repo_id))
    AND (NOT scope ? 'repositoryHost' OR scope->>'repositoryHost' = split_part(r.origin, '://', 2))
    AND (NOT scope ? 'repositoryId' OR scope->>'repositoryId' = r.forge_repo_id)
    AND (NOT scope ? 'workflowId' OR scope->>'workflowId' IN
      (r.forge_automation->>'implementWorkflowId', r.forge_automation->>'converseWorkflowId'))
    AND (NOT scope ? 'runtimeId' OR scope->>'runtimeId' = r.forge_automation->>'runtimeId')
    AND (NOT scope ? 'userId' OR scope->>'userId' = r.forge_automation->>'runAsUserId')
    AND (NOT scope ? 'installationId' OR EXISTS (
      SELECT 1 FROM account_integrations i
      WHERE i.account_id = r.account_id AND i.id = scope->>'installationId'
        AND unc_forge_seed_coverage(r, to_jsonb(i)) IS NOT NULL
        AND (NOT scope ? 'installationProvider' OR i.provider::text = scope->>'installationProvider')
        -- Grant removal sees the OLD grant identity, not a row still in the table.
        AND (CASE WHEN scope->>'grantChanged' = 'true' THEN i.access_mode <> 'all_projects'
          ELSE unc_forge_seed_project_granted(r, to_jsonb(i)) END)
    ))
    AND jsonb_build_array(r.project_id, r.git_provider, k.storage_key)::text
      <> coalesce(current_setting('unc.loop_seed_target', true), '')
  ON CONFLICT (project_id, provider, connection_key, transaction_id) DO NOTHING;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_forge_remote_seed_installation_semantics(r project_git_remotes, i jsonb)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN matched.coverage IS NOT NULL AND unc_forge_seed_project_granted(r, i)
    THEN jsonb_build_array(
      i->'id', i->'provider', i->'external_id', i->>'disabled_at' IS NOT NULL,
      i->>'teardown_pending_at' IS NOT NULL, i->>'health_error' IS NOT NULL,
      matched.coverage,
      CASE i->>'provider'
        WHEN 'git_pat' THEN jsonb_build_array(i#>'{config,expiresAt}', i#>'{config,verifiedSecret}')
        WHEN 'gitlab_bot' THEN jsonb_build_array(
          i#>'{config,botUserId}', i#>'{config,tokenExpiresAt}', i#>'{config,writeEvidence}')
        WHEN 'github_app' THEN jsonb_build_array(
          unc_loop_seed_installation_semantics('github_app',
            jsonb_set(i, '{coverage}', matched.coverage), r.forge_repo_id, r.repo_url),
          i#>'{config,capabilities,permissions,workflows}',
          CASE WHEN pg_input_is_valid(checked_at.value, 'timestamptz')
            THEN statement_timestamp() - checked_at.value::timestamptz BETWEEN interval '0 seconds'
              AND 86400000 * interval '1 millisecond'
            ELSE false END)
      END
    ) END
  FROM (SELECT unc_forge_seed_coverage(r, i) AS coverage) matched,
    (SELECT coalesce(i#>>'{config,capabilities,permissionsCheckedAt}',
      i#>>'{config,capabilities,checkedAt}') AS value) checked_at;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_dirty_remote_loop_seed_installation(before_row jsonb, after_row jsonb) RETURNS void AS $$
DECLARE target record;
BEGIN
  IF current_setting('unc.git_backfill', true) IS DISTINCT FROM 'on'
    AND ('github_app' IN (before_row->>'provider', after_row->>'provider')
      OR 'gitlab_bot' IN (before_row->>'provider', after_row->>'provider')
      OR 'git_pat' IN (before_row->>'provider', after_row->>'provider')) THEN
    FOR target IN
      SELECT r.id
      FROM project_git_remotes r
      WHERE r.account_id IN (before_row->>'account_id', after_row->>'account_id')
        AND r.state = 'attached' AND r.forge_automation IS NOT NULL
        AND unc_forge_remote_seed_installation_semantics(r, before_row)
          IS DISTINCT FROM unc_forge_remote_seed_installation_semantics(r, after_row)
    LOOP
      PERFORM unc_dirty_remote_loop_seeds(jsonb_build_object('remoteId', target.id));
    END LOOP;
  END IF;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_dirty_loop_seed_installation(before_row jsonb, after_row jsonb) RETURNS void AS $$
DECLARE target record;
BEGIN
  IF after_row IS NOT NULL THEN
    PERFORM unc_dirty_remote_loop_seed_installation(before_row, after_row);
  END IF;
  -- Normalize the entire installation once: unchanged refreshes never visit targets.
  IF before_row->>'provider' IS NOT DISTINCT FROM after_row->>'provider'
    AND unc_loop_seed_installation_semantics(after_row->>'provider', before_row, NULL, NULL)
      IS NOT DISTINCT FROM unc_loop_seed_installation_semantics(after_row->>'provider', after_row, NULL, NULL)
    THEN RETURN; END IF;
  FOR target IN
    SELECT p.id AS project_id, p.forge_automation->>'provider' AS provider,
      p.forge_automation->>'connectionKey' AS connection_key,
      p.forge_automation->>'repositoryId' AS repository_id, p.repo_url
    FROM projects p WHERE p.forge_automation->>'connectionKey' IN (
      'github_app:' || (before_row->>'id'), 'github_app:' || (after_row->>'id'),
      'gitlab_bot:' || (before_row->>'id'), 'gitlab_bot:' || (after_row->>'id'))
    UNION ALL
    SELECT b.project_id, 'slack', b.account_integration_id, NULL, NULL
    FROM project_integrations b
    WHERE b.account_integration_id IN (before_row->>'id', after_row->>'id')
  LOOP
    IF unc_loop_seed_installation_semantics(
      CASE target.provider WHEN 'github' THEN 'github_app' WHEN 'gitlab' THEN 'gitlab_bot' ELSE target.provider END,
      before_row, target.repository_id, target.repo_url) IS DISTINCT FROM
      unc_loop_seed_installation_semantics(
      CASE target.provider WHEN 'github' THEN 'github_app' WHEN 'gitlab' THEN 'gitlab_bot' ELSE target.provider END,
      after_row, target.repository_id, target.repo_url) THEN
      PERFORM unc_dirty_loop_seeds(jsonb_build_object('projectId', target.project_id,
        'provider', target.provider, 'connectionKey', target.connection_key, 'seedLane', 'scalar'));
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_dirty_loop_seeds(scope jsonb) RETURNS void AS $$
BEGIN
  IF scope->>'seedLane' IS DISTINCT FROM 'scalar' THEN
    PERFORM unc_dirty_remote_loop_seeds(scope);
  END IF;
  IF scope ? 'remoteId' OR scope->>'seedLane' = 'remote' THEN RETURN; END IF;
  IF scope ? 'projectId' AND scope ? 'provider' AND scope ? 'connectionKey'
    AND jsonb_build_array(scope->>'projectId', scope->>'provider', scope->>'connectionKey')::text
      = current_setting('unc.loop_seed_target', true) THEN RETURN; END IF;
  INSERT INTO integration_loop_seed_demands (project_id, provider, connection_key)
  SELECT DISTINCT t.project_id, t.provider, t.connection_key
  FROM (
    SELECT p.id AS project_id, p.account_id, p.forge_automation->>'provider' AS provider,
      p.forge_automation->>'connectionKey' AS connection_key,
      CASE WHEN p.forge_automation->>'connectionKey' LIKE 'github_app:%'
             THEN substr(p.forge_automation->>'connectionKey', 12)
           WHEN p.forge_automation->>'connectionKey' LIKE 'gitlab_bot:%'
             THEN substr(p.forge_automation->>'connectionKey', 12) END AS installation_id,
      ARRAY[p.forge_automation->>'implementWorkflowId', p.forge_automation->>'converseWorkflowId'] AS workflow_ids,
      p.forge_automation->>'runtimeId' AS runtime_id, p.forge_automation->>'runAsUserId' AS user_id
    FROM projects p WHERE p.forge_automation IS NOT NULL
    UNION ALL
    SELECT b.project_id, a.account_id, 'slack', a.id, a.id,
      ARRAY[b.workflow_id], b.runtime_id, b.created_by
    FROM project_integrations b JOIN account_integrations a ON a.id = b.account_integration_id
    WHERE a.provider = 'slack'
  ) t
  WHERE t.connection_key IS NOT NULL
    AND (NOT scope ? 'projectId' OR t.project_id = scope->>'projectId')
    AND (NOT scope ? 'accountId' OR t.account_id = scope->>'accountId')
    AND (NOT scope ? 'provider' OR t.provider = scope->>'provider')
    AND (NOT scope ? 'connectionKey' OR t.connection_key = scope->>'connectionKey')
    AND (NOT scope ? 'installationId' OR t.installation_id = scope->>'installationId')
    AND (NOT scope ? 'workflowId' OR scope->>'workflowId' = ANY(t.workflow_ids))
    AND (NOT scope ? 'runtimeId' OR t.runtime_id = scope->>'runtimeId')
    AND (NOT scope ? 'userId' OR t.user_id = scope->>'userId')
    AND jsonb_build_array(t.project_id, t.provider, t.connection_key)::text
      <> coalesce(current_setting('unc.loop_seed_target', true), '')
  ON CONFLICT (project_id, provider, connection_key, transaction_id) DO NOTHING;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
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
    PERFORM unc_dirty_loop_seed_installation(before_row, after_row);
    RETURN NULL;
  END IF;
  -- Both identities matter when a binding, workflow reference or connection moves.
  FOR input_row IN SELECT DISTINCT r FROM unnest(ARRAY[before_row, after_row]) r WHERE r IS NOT NULL LOOP
    CASE TG_TABLE_NAME
      WHEN 'project_git_remotes' THEN
        scope := jsonb_build_object('remoteId', input_row->>'id', 'seedLane', 'remote');
      WHEN 'projects' THEN
        scope := jsonb_build_object('projectId', input_row->>'id', 'provider',
          coalesce(input_row->'forge_automation'->>'provider', input_row->>'git_provider'), 'seedLane', 'scalar');
      WHEN 'project_integrations', 'account_integration_projects' THEN
        scope := jsonb_build_object('projectId', input_row->>'project_id',
          'installationId', input_row->>'account_integration_id', 'seedLane', 'scalar');
        IF TG_TABLE_NAME = 'account_integration_projects' THEN
          PERFORM unc_dirty_remote_loop_seeds(scope || jsonb_build_object(
            'accountId', input_row->>'account_id', 'grantChanged', true));
        END IF;
      WHEN 'slack_installation_secrets' THEN
        scope := jsonb_build_object('installationId', input_row->>'account_integration_id', 'seedLane', 'scalar');
      WHEN 'integration_connection_defaults' THEN
        scope := jsonb_build_object('accountId', input_row->>'account_id', 'provider', input_row->>'provider');
        PERFORM unc_dirty_remote_loop_seeds(scope || jsonb_build_object('defaultKey', input_row->>'connection_key'));
        scope := scope || jsonb_build_object('connectionKey', input_row->>'connection_key', 'seedLane', 'scalar');
      WHEN 'workflows' THEN scope := jsonb_build_object('workflowId', input_row->>'id');
      WHEN 'runtimes' THEN scope := jsonb_build_object('runtimeId', input_row->>'id');
      WHEN 'members' THEN scope := jsonb_build_object('accountId', input_row->>'organization_id', 'userId', input_row->>'user_id');
      WHEN 'secrets' THEN
        IF input_row->>'scope' = 'project' AND input_row->>'name' = 'git_token' THEN
          scope := jsonb_build_object('projectId', input_row->>'scope_id',
            'connectionKey', 'pat:' || (input_row->>'scope_id'), 'seedLane', 'scalar');
        ELSIF input_row->>'scope' = 'account' THEN
          scope := jsonb_build_object('installationId', input_row->>'scope_id', 'seedLane', 'scalar');
          IF input_row->>'bind_purpose' = 'git-token' AND input_row->>'bind_label' = ''
            AND input_row->>'name' IN ('git_pat_token', 'gitlab_bot_token') THEN
            PERFORM unc_dirty_remote_loop_seeds(scope || jsonb_build_object(
              'accountId', input_row->>'account_id', 'installationProvider',
              CASE input_row->>'name' WHEN 'git_pat_token' THEN 'git_pat' ELSE 'gitlab_bot' END));
          END IF;
        ELSE CONTINUE; END IF;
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
        LOOP PERFORM unc_dirty_loop_seeds(scope); END LOOP;
        CONTINUE;
      ELSE RAISE EXCEPTION 'unsupported seed input table %', TG_TABLE_NAME;
    END CASE;
    PERFORM unc_dirty_loop_seeds(scope);
  END LOOP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_installation_deleting ON account_integrations;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_installation_deleting BEFORE DELETE ON account_integrations
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed();
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_git_remotes;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_git_remotes
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('git_provider,origin,repo_url,forge_repo_id,state,forge_automation,forge_automation_epoch');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON projects;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON projects
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('repo_url,git_provider,forge_repo_id,forge_automation');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON account_integrations;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON account_integrations
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('id,account_id,provider,external_id,config,coverage,access_mode,disabled_at,health_error,teardown_pending_at');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_integrations;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_integrations
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('account_integration_id,project_id,runtime_id,workflow_id,created_by,disabled_at');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON account_integration_projects;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON account_integration_projects
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('account_id,account_integration_id,project_id');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON slack_installation_secrets;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON slack_installation_secrets
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('bot_token_fingerprint,signing_secret_ciphertext,bot_user_id,default_project_id');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON integration_connection_defaults;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON integration_connection_defaults
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('account_id,provider,connection_key,default_project_id');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON workflows;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON workflows
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('project_id,name,coordinator_role_id,is_goal_workflow,is_collab_workflow,description,agent_overrides,deleted_at');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON runtimes;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON runtimes
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('name,account_id,assignee_user_id');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON members;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON members
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('organization_id,user_id,role');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON secrets;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON secrets
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('id,account_id,scope,scope_id,name,kid,ciphertext,bind_purpose,bind_target,bind_label,updated_at');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_loops;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_loops
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('name,enabled,priority,system_key,seed_version,seed_definition_hash,seed_enabled_override,deleted_at,current_revision_id');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_loop_revisions;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_loop_revisions
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('loop_id,workflow_id,runtime_id,runtime_routing,run_as_user_id,workflow_kind,config');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_subscriptions;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_subscriptions
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('loop_id,project_id,provider,connection_key,authority_kind,authority_config,event_types,subtype,filter,routing_key,conditions,enabled');
