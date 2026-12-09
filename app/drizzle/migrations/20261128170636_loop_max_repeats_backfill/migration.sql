-- Loops with no explicit Repeats maximum get the default of 3; explicit values (including null = unlimited) stay.
UPDATE "project_loop_revisions"
SET "config" = jsonb_set("config", '{followups,repeats,max}', '3'::jsonb)
WHERE "action" = 'create'
  AND "config"->'followups'->'repeats' IS NOT NULL
  AND NOT ("config"->'followups'->'repeats' ? 'max');
