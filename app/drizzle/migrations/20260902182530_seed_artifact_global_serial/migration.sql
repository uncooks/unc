SELECT setval(
  'public.artifact_global_serial',
  GREATEST(COALESCE(MAX(seq), 0) + 1, 1),
  false
)
FROM artifacts;
