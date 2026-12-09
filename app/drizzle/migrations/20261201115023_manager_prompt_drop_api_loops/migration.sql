-- Persisted manager role prompts still list API calls as a loop trigger and
-- API keys as a loop secret. Neither exists; rewrite those two default lines
-- and leave custom text untouched.
UPDATE roles r
SET system_prompt = replace(
  replace(
    r.system_prompt,
    '(schedules, webhooks, Slack, forge events, API calls)',
    '(schedules, incoming webhooks, Slack, forge events)'
  ),
  '- Secrets (webhook secrets, API keys) are never shown to you. The user views or rotates them in Settings → Loops.',
  '- Webhook secrets are never shown to you. The user views them by rotating them in Settings → Loops.'
)
FROM projects p
WHERE p.manager_role_id = r.id
  AND (
    position('(schedules, webhooks, Slack, forge events, API calls)' in r.system_prompt) > 0
    OR position('- Secrets (webhook secrets, API keys) are never shown to you.' in r.system_prompt) > 0
  );
