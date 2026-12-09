-- The Manager role's prompt holds only the project's additions to the built-in
-- Manager instructions, which every Manager launch reads from manager.md.
-- Stored copies of those instructions would render twice, so clear them.
UPDATE roles r
SET system_prompt = ''
FROM projects p
WHERE p.manager_role_id = r.id;
