/** Only these installation values participate in a target's seed outcome. */
export const LOOP_SEED_INSTALLATION_INPUTS = {
  github_app: {
    fields: ["account_id", "provider", "external_id", "access_mode", "disabled_at"],
    config: [
      "suspendedAt",
      "capabilities.permissions.actions",
      "capabilities.permissions.checks",
      "capabilities.permissions.contents",
      "capabilities.permissions.deployments",
      "capabilities.permissions.issues",
      "capabilities.permissions.pull_requests",
      "capabilities.permissions.statuses",
      "capabilities.permissions.metadata",
    ],
    events: [
      "issues",
      "issue_comment",
      "pull_request",
      "pull_request_review",
      "pull_request_review_comment",
      "push",
      "release",
      "create",
      "deployment",
      "deployment_status",
      "status",
      "check_run",
      "check_suite",
      "workflow_job",
      "workflow_run",
    ],
    coverage: ["repoId", "fullName", "key"],
  },
  gitlab_bot: {
    fields: ["account_id", "provider", "external_id", "access_mode", "disabled_at"],
    config: ["host", "botUserId", "tokenExpiresAt"],
    events: [],
    coverage: ["kind", "path", "accessLevel", "projectId"],
  },
  slack: {
    fields: ["account_id", "provider", "external_id", "access_mode", "disabled_at"],
    config: [],
    events: [],
    coverage: [],
  },
} as const;

function semanticInstallationSql(): string {
  const cases = Object.entries(LOOP_SEED_INSTALLATION_INPUTS).map(([kind, inputs]) => {
    const values: string[] = inputs.fields.map((field) =>
      field === "disabled_at"
        ? "(installation->>'disabled_at' IS NOT NULL)"
        : `installation->'${field}'`,
    );
    values.push(
      ...inputs.config.map((path) =>
        path === "suspendedAt"
          ? "(installation#>>'{config,suspendedAt}' IS NOT NULL)"
          : `installation#>'{config,${path.replaceAll(".", ",")}}'`,
      ),
    );
    if (inputs.events.length)
      values.push(`CASE WHEN jsonb_typeof(installation#>'{config,capabilities,events}') = 'array'
      THEN (SELECT coalesce(jsonb_agg(DISTINCT value ORDER BY value), '[]'::jsonb)
        FROM jsonb_array_elements_text(installation#>'{config,capabilities,events}')
        WHERE value IN (${inputs.events.map((event) => `'${event}'`).join(", ")})) ELSE NULL END`);
    if (inputs.coverage.length) {
      const fields = inputs.coverage.map((field) => `'${field}', entry->'${field}'`).join(", ");
      const matches =
        kind === "github_app"
          ? " (repository_id IS NULL OR entry->>'repoId' = repository_id)"
          : String.raw`
        repository_url IS NULL OR (entry->>'kind' = 'project' AND entry->>'path' = repository_path)
        OR (entry->>'kind' = 'group' AND starts_with(repository_path, (entry->>'path') || '/'))`;
      values.push(`(SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object(${fields}) ORDER BY jsonb_build_object(${fields})), '[]'::jsonb)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(installation->'coverage') = 'array'
          THEN installation->'coverage' ELSE '[]'::jsonb END) entry WHERE${matches})`);
    }
    return `WHEN '${kind}' THEN jsonb_build_array(${values.join(", ")})`;
  });
  return String.raw`
CREATE OR REPLACE FUNCTION unc_loop_seed_installation_semantics(
  kind text, installation jsonb, repository_id text, repository_url text
) RETURNS jsonb AS $$
  SELECT CASE WHEN installation IS NULL OR installation->>'provider' IS DISTINCT FROM kind THEN NULL ELSE
    CASE kind ${cases.join("\n")} ELSE NULL END END
  FROM (SELECT regexp_replace(regexp_replace(lower(repository_url), '^https?://[^/]+/', ''), '(\.git)?/*$', '') AS repository_path) path;
$$ LANGUAGE SQL IMMUTABLE;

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
`;
}

/** Migration-owned triggers, installed after pushSchema in schema-only test bootstraps. */
export const LOOP_SEED_INVALIDATION_SQL =
  semanticInstallationSql() +
  String.raw`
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
      WHEN 'runtimes' THEN scope := jsonb_build_object('runtimeId', input_row->>'id');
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
` +
  [
    ["projects", "repo_url,git_provider,forge_repo_id,forge_automation"],
    [
      "account_integrations",
      "account_id,provider,external_id,config,coverage,access_mode,disabled_at",
    ],
    [
      "project_integrations",
      "account_integration_id,project_id,runtime_id,workflow_id,created_by,disabled_at",
    ],
    ["account_integration_projects", "account_integration_id,project_id"],
    [
      "slack_installation_secrets",
      "bot_token_fingerprint,signing_secret_ciphertext,bot_user_id,default_project_id",
    ],
    ["integration_connection_defaults", "account_id,provider,connection_key,default_project_id"],
    [
      "workflows",
      "project_id,name,coordinator_role_id,is_goal_workflow,is_collab_workflow,description,agent_overrides,deleted_at",
    ],
    ["runtimes", "name,account_id,assignee_user_id"],
    ["members", "organization_id,user_id,role"],
    ["secrets", "scope,scope_id,name,kid,ciphertext"],
    [
      "project_loops",
      "name,enabled,priority,system_key,seed_version,seed_definition_hash,seed_enabled_override,deleted_at,current_revision_id",
    ],
    [
      "project_loop_revisions",
      "loop_id,workflow_id,runtime_id,runtime_routing,run_as_user_id,workflow_kind,config",
    ],
    [
      "project_subscriptions",
      "project_id,provider,connection_key,authority_config,event_types,filter,conditions,enabled,deleted_at",
    ],
  ]
    .map(
      ([table, columns]) => `
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON ${table};
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON ${table}
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('${columns}');
`,
    )
    .join("");
