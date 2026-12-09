-- Persisted manager role prompts carry the default instruction to get task
-- approval through Claude's native AskUserQuestion, which is now denied by
-- default. Point them at unc's ask_user; custom text stays untouched.
UPDATE roles r
SET system_prompt = replace(r.system_prompt, 'user approval with AskUserQuestion', 'user approval with `ask_user`')
FROM projects p
WHERE p.manager_role_id = r.id
  AND position('user approval with AskUserQuestion' in r.system_prompt) > 0;
