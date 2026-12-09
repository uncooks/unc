-- Match the seed identity's JavaScript localeCompare ordering, including nested JSON keys.
CREATE COLLATION unc_seed_hash_order (provider = icu, locale = 'en-US', deterministic = false);
--> statement-breakpoint
CREATE FUNCTION unc_seed_hash_json(value jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  result text;
  number_value double precision;
BEGIN
  CASE jsonb_typeof(value)
    WHEN 'object' THEN
      SELECT '{' || coalesce(string_agg(to_jsonb(key)::text || ':' || unc_seed_hash_json(item), ','
        ORDER BY key COLLATE unc_seed_hash_order, octet_length(key), key COLLATE "C"), '') || '}'
      INTO result FROM jsonb_each(value) AS entries(key, item);
    WHEN 'array' THEN
      SELECT '[' || coalesce(string_agg(unc_seed_hash_json(item), ',' ORDER BY ordinal), '') || ']'
      INTO result FROM jsonb_array_elements(value) WITH ORDINALITY AS entries(item, ordinal);
    WHEN 'number' THEN
      -- PostgreSQL and JavaScript emit shortest round-trip floats with different fixed/exponent thresholds.
      number_value := value::text::double precision;
      IF number_value = 0 THEN result := '0';
      ELSIF abs(number_value) >= 0.000001 AND abs(number_value) < 1e21 THEN
        result := number_value::text::numeric::text;
        IF position('.' IN result) > 0 THEN result := rtrim(rtrim(result, '0'), '.'); END IF;
      ELSE
        result := regexp_replace(number_value::text, 'e([+-])0+([0-9]+)$', 'e\1\2');
      END IF;
    ELSE result := value::text;
  END CASE;
  RETURN result;
END;
$$;
--> statement-breakpoint
-- Rebuild the same parsed authored definition as seedPublicationDefinition. Only matching provenance
-- is rewritten: an edited seed must not acquire an untouched identity.
WITH definitions AS (
  SELECT h.id, h.seed_definition_hash, r.queue_id,
    jsonb_build_object(
      'projectId', h.project_id, 'name', btrim(h.name), 'action', 'create',
      'workflowId', r.workflow_id, 'runAsUserId', r.run_as_user_id,
      'runtimeId', CASE WHEN r.runtime_routing = 'initiator' THEN NULL ELSE r.runtime_id END,
      'labelId', r.label_id,
      'trigger', jsonb_build_object(
        'provider', r.config#>'{trigger,provider}', 'eventTypes', r.config#>'{trigger,eventTypes}',
        'filter', coalesce(r.config#>'{trigger,filter}', '{}'::jsonb),
        'conditions', coalesce(r.config#>'{trigger,conditions}', '[]'::jsonb),
        'authorityConfig', s.authority_config
      ) || CASE WHEN coalesce(r.config#>>'{trigger,subtype}', '') <> ''
        THEN jsonb_build_object('subtype', r.config#>'{trigger,subtype}') ELSE '{}'::jsonb END
        || CASE WHEN coalesce(r.config#>>'{trigger,routingKey}', '') <> ''
          THEN jsonb_build_object('routingKey', r.config#>'{trigger,routingKey}') ELSE '{}'::jsonb END
        || CASE WHEN s.sample_payload IS NOT NULL AND s.sample_payload <> 'null'::jsonb
          THEN jsonb_build_object('samplePayload', s.sample_payload) ELSE '{}'::jsonb END,
      'config', '{"brief":"","content":"","product":"other","requirePlanApproval":false,"validationEffort":"off","runDevServer":false,"coordinatorAgentOverride":null,"workerAgentOverrides":{},"baseBranch":null,"workOn":"new_branch","dedupeKeyTemplate":null,"followups":{"repeats":{"enabled":false,"message":""},"replies":{"enabled":false,"message":""}},"afterClose":{"mode":"stop","ttlDays":7},"channels":[],"resultSchema":null}'::jsonb
        || (r.config - 'action' - 'trigger')
    ) || CASE WHEN r.runtime_routing = 'initiator'
      THEN '{"runtimeRouting":"initiator"}'::jsonb ELSE '{}'::jsonb END AS definition
  FROM project_loops h
  JOIN project_loop_revisions r ON r.id = h.current_revision_id AND r.loop_id = h.id
  JOIN project_subscriptions s ON s.loop_id = h.id
  WHERE h.system_key IS NOT NULL AND h.seed_definition_hash IS NOT NULL
    AND r.action = 'create' AND r.queue_id IS NOT NULL
), fingerprints AS (
  SELECT id, seed_definition_hash,
    encode(sha256(convert_to(unc_seed_hash_json(definition), 'UTF8')), 'hex') AS current_hash,
    encode(sha256(convert_to(unc_seed_hash_json(definition ||
      jsonb_build_object('queueId', queue_id, 'runtimeId', NULL)), 'UTF8')), 'hex') AS legacy_hash
  FROM definitions
)
UPDATE project_loops h SET seed_definition_hash = f.current_hash
FROM fingerprints f WHERE h.id = f.id AND h.seed_definition_hash = f.legacy_hash;
--> statement-breakpoint
DROP FUNCTION unc_seed_hash_json(jsonb);
--> statement-breakpoint
DROP COLLATION unc_seed_hash_order;
