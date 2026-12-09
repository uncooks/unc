-- Soft-delete live system-keyed forge push follow-ups and disable their subscriptions; owner-authored push templates have no system key.
UPDATE project_subscriptions SET enabled = false
WHERE template_id IN (
  SELECT id FROM project_templates
  WHERE system_key LIKE 'forge:%:follow-up:push' AND deleted_at IS NULL
);
--> statement-breakpoint
UPDATE project_templates SET deleted_at = now(), enabled = false, updated_at = now()
WHERE system_key LIKE 'forge:%:follow-up:push' AND deleted_at IS NULL;
