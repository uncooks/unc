-- Slack bindings with personal-runtime routing carry it onto their create templates' revisions.
UPDATE project_template_revisions AS r SET runtime_routing = 'initiator'
FROM project_integrations AS pi
JOIN slack_project_binding_settings AS s ON s.project_integration_id = pi.id
WHERE s.dm_personal_runtime = true
  AND r.action = 'create'
  AND r.project_id = pi.project_id
  AND r.config->'trigger'->>'provider' = 'slack'
  AND r.config->'trigger'->>'connectionKey' = pi.account_integration_id;
