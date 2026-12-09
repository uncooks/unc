-- Writers must remain stopped through the complete rename sequence.
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM task_subscriptions GROUP BY CASE WHEN starts_with(key_scope, 'dedupe:template:') THEN 'dedupe:loop:'||substr(key_scope,17) WHEN starts_with(key_scope, 'template:') THEN 'loop:'||substr(key_scope,10) ELSE key_scope END, key, purpose HAVING count(*) FILTER (WHERE (purpose='dedupe' AND status='open') OR (purpose='continuation' AND status IN ('open','reopenable','pending_root'))) > 1) THEN RAISE EXCEPTION 'loop scope cutover collision'; END IF;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON projects;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON account_integrations;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON project_integrations;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON account_integration_projects;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON slack_installation_secrets;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON integration_connection_defaults;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON workflows;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON queues;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON members;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON secrets;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON project_loops;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON project_loop_revisions;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_template_seed_input_changed ON project_subscriptions;
--> statement-breakpoint
DROP FUNCTION IF EXISTS unc_template_seed_input_changed();
--> statement-breakpoint
DROP FUNCTION IF EXISTS unc_dirty_template_seed_installation(jsonb,jsonb);
--> statement-breakpoint
DROP FUNCTION IF EXISTS unc_dirty_template_seeds(jsonb);
--> statement-breakpoint
DROP FUNCTION IF EXISTS unc_template_seed_installation_semantics(text,jsonb,text,text);
--> statement-breakpoint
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
CREATE OR REPLACE FUNCTION unc_dirty_loop_seed_installation(before_row jsonb, after_row jsonb) RETURNS void AS $$
DECLARE target record;
BEGIN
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
        'provider', target.provider, 'connectionKey', target.connection_key));
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION unc_dirty_loop_seeds(scope jsonb) RETURNS void AS $$
BEGIN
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
      p.forge_automation->>'queueId' AS queue_id, p.forge_automation->>'runAsUserId' AS user_id
    FROM projects p WHERE p.forge_automation IS NOT NULL
    UNION ALL
    SELECT b.project_id, a.account_id, 'slack', a.id, a.id,
      ARRAY[b.workflow_id], b.queue_id, b.created_by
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
    AND (NOT scope ? 'queueId' OR t.queue_id = scope->>'queueId')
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
    PERFORM unc_dirty_loop_seed_installation(before_row, after_row);
    RETURN NULL;
  END IF;
  -- Both identities matter when a binding, workflow reference or connection moves.
  FOR input_row IN SELECT DISTINCT r FROM unnest(ARRAY[before_row, after_row]) r WHERE r IS NOT NULL LOOP
    CASE TG_TABLE_NAME
      WHEN 'projects' THEN
        scope := jsonb_build_object('projectId', input_row->>'id', 'provider',
          coalesce(input_row->'forge_automation'->>'provider', input_row->>'git_provider'));
      WHEN 'project_integrations', 'account_integration_projects' THEN
        scope := jsonb_build_object('projectId', input_row->>'project_id', 'installationId', input_row->>'account_integration_id');
      WHEN 'slack_installation_secrets' THEN scope := jsonb_build_object('installationId', input_row->>'account_integration_id');
      WHEN 'integration_connection_defaults' THEN
        scope := jsonb_build_object('accountId', input_row->>'account_id', 'provider', input_row->>'provider', 'connectionKey', input_row->>'connection_key');
      WHEN 'workflows' THEN scope := jsonb_build_object('workflowId', input_row->>'id');
      WHEN 'queues' THEN scope := jsonb_build_object('queueId', input_row->>'id');
      WHEN 'members' THEN scope := jsonb_build_object('accountId', input_row->>'organization_id', 'userId', input_row->>'user_id');
      WHEN 'secrets' THEN
        IF input_row->>'scope' = 'project' AND input_row->>'name' = 'git_token' THEN
          scope := jsonb_build_object('projectId', input_row->>'scope_id', 'connectionKey', 'pat:' || (input_row->>'scope_id'));
        ELSIF input_row->>'scope' = 'account' THEN
          scope := jsonb_build_object('installationId', input_row->>'scope_id');
        ELSE CONTINUE; END IF;
      WHEN 'project_subscriptions' THEN
        scope := jsonb_build_object('projectId', input_row->>'project_id', 'provider', input_row->>'provider', 'connectionKey', input_row->>'connection_key');
      WHEN 'project_loops', 'project_loop_revisions' THEN
        FOR scope IN SELECT jsonb_build_object('projectId', s.project_id, 'provider', s.provider, 'connectionKey', s.connection_key)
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
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON projects;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON projects
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('repo_url,git_provider,forge_repo_id,forge_automation');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON account_integrations;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON account_integrations
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('account_id,provider,external_id,config,coverage,access_mode,disabled_at');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_integrations;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_integrations
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('account_integration_id,project_id,queue_id,workflow_id,created_by,disabled_at');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON account_integration_projects;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON account_integration_projects
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('account_integration_id,project_id');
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
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON queues;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON queues
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('project_id,name,kind,goal_task_id');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON members;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON members
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('organization_id,user_id,role');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON secrets;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON secrets
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('scope,scope_id,name,kid,ciphertext');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_loops;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_loops
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('name,enabled,priority,system_key,seed_version,seed_definition_hash,seed_enabled_override,deleted_at,current_revision_id');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_loop_revisions;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_loop_revisions
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('loop_id,workflow_id,queue_id,run_as_user_id,workflow_kind,config');
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON project_subscriptions;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON project_subscriptions
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('project_id,provider,connection_key,authority_config,event_types,filter,conditions,enabled,deleted_at');
--> statement-breakpoint
UPDATE task_subscriptions SET key_scope = CASE WHEN starts_with(key_scope, 'dedupe:template:') THEN 'dedupe:loop:' || substr(key_scope,17) ELSE 'loop:' || substr(key_scope,10) END WHERE starts_with(key_scope,'template:') OR starts_with(key_scope,'dedupe:template:');

--> statement-breakpoint
-- PostgreSQL 18 exposes generated NOT NULL constraints independently of Drizzle.
DO $$ DECLARE item record; BEGIN
  FOR item IN SELECT c.conrelid::regclass AS relation, c.conname
    FROM pg_constraint c JOIN pg_class r ON r.oid=c.conrelid
    WHERE c.connamespace='public'::regnamespace AND c.contype='n'
      AND c.conname LIKE '%template%'
      AND c.conrelid IN ('public.integration_loop_seed_demands'::regclass,'public.integration_loop_seed_states'::regclass,
        'public.project_loops'::regclass,'public.project_loop_revisions'::regclass,
        'public.project_api_keys'::regclass,'public.project_subscriptions'::regclass,'public.task_subscriptions'::regclass)
  LOOP
    EXECUTE format('ALTER TABLE %s RENAME CONSTRAINT %I TO %I', item.relation, item.conname, replace(item.conname,'template','loop'));
  END LOOP;
END $$;

--> statement-breakpoint
-- Preserve index identity while aligning its internal column labels.
DO $$ DECLARE item record; relation regclass; BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('integration_inbox_deliveries_loop_idx','selected_template_id','selected_loop_id'),
    ('project_api_keys_loop_id_idx','template_id','loop_id'),
    ('project_subscriptions_loop_uidx','template_id','loop_id'),
    ('project_loop_revisions_number_uidx','template_id','loop_id'),
    ('task_subscriptions_loop_idx','template_id','loop_id'),
    ('task_subscriptions_holder_revision_idx','template_revision_id','loop_revision_id')
  ) AS mapping(index_name,before_name,after_name)
  LOOP
    relation := to_regclass(format('public.%I',item.index_name));
    IF relation IS NULL OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=relation AND relkind IN ('i','I')) THEN
      RAISE EXCEPTION 'missing loop cutover index %', item.index_name;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=relation AND attname=item.before_name AND NOT attisdropped) THEN
      IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=relation AND attname=item.after_name AND NOT attisdropped) THEN
        RAISE EXCEPTION 'loop index column collision %', item.index_name;
      END IF;
      EXECUTE format('ALTER TABLE %s RENAME COLUMN %I TO %I',relation,item.before_name,item.after_name);
    ELSIF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=relation AND attname=item.after_name AND NOT attisdropped) THEN
      RAISE EXCEPTION 'unexpected loop index columns %', item.index_name;
    END IF;
  END LOOP;
END $$;
