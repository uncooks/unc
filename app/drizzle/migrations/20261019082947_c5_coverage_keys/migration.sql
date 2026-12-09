UPDATE account_integrations
SET coverage = (
  SELECT COALESCE(jsonb_agg(entry || jsonb_build_object('key', lower(entry->>'fullName')) ORDER BY ordinal), '[]'::jsonb)
  FROM jsonb_array_elements(coverage) WITH ORDINALITY AS items(entry, ordinal)
)
WHERE provider::text = 'github_app' AND coverage IS NOT NULL;
