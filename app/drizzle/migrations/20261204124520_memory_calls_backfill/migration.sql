-- Backfills memory_calls from live McpToolCall events and the analytics archive.
-- A row belongs to the project whose memories the call read; immutable project
-- ids (entityRef.projectId, resultHits[].projectId) win over the `project` slug
-- in the call args. Slug recovery is best effort: no slug history exists, so a
-- selector only resolves to a project created by the call that is the task's
-- project or a current project_links target of it (and, for a memory-specific
-- changelog, holds that seq). Unresolved selectors on an explicit search page
-- without hits or a memory-specific changelog write no row; a projected target
-- searched without a selector and without page hits writes no row; an older
-- linked project that took a renamed target's slug still receives that target's
-- selector-only calls. Archived payloads keep no args or resultHits, so their
-- searches and changelogs stay on the archived task's project.
CREATE TEMP TABLE memory_call_backfill_src AS
SELECT e.id, e.task_id, e.agent_id, e.created_at, e.payload,
  e.payload->>'tool' AS tool,
  t.project_id AS task_project,
  host.account_id,
  CASE WHEN pg_input_is_valid(e.payload->>'args', 'jsonb') THEN (e.payload->>'args')::jsonb END AS args,
  CASE WHEN jsonb_typeof(e.payload->'resultHits') = 'array'
    THEN jsonb_array_length(e.payload->'resultHits') > 0 ELSE false END AS has_hits
FROM events e
JOIN tasks t ON t.id = e.task_id
JOIN projects host ON host.id = t.project_id
WHERE e.event_type = 'McpToolCall'
  AND e.payload->>'tool' IS NOT NULL
  AND (e.payload->>'tool' IN ('memory_search', 'get_memory', 'save_memory', 'update_memory', 'patch_memory', 'delete_memory', 'memory_changelog')
    OR e.payload->'entityRef'->>'memoryId' IS NOT NULL);
--> statement-breakpoint
CREATE TEMP TABLE memory_call_backfill_sel AS
SELECT s.id, p.id AS project_id
FROM memory_call_backfill_src s
JOIN projects p ON p.account_id = s.account_id
  AND p.slug = s.args->>'project'
  AND p.created_at <= s.created_at
WHERE jsonb_typeof(s.args->'project') = 'string'
  AND (p.id = s.task_project OR EXISTS (
    SELECT 1 FROM project_links l
    WHERE l.source_project_id = s.task_project AND l.target_project_id = p.id
  ));
--> statement-breakpoint
-- Non-search calls: entityRef.projectId, a memory-specific changelog's
-- evidenced selector, else the task's project.
INSERT INTO memory_calls (event_id, project_id, task_id, agent_id, tool, memory_seq, result_seqs, created_at)
SELECT s.id, p.id, s.task_id, s.agent_id, s.tool,
  CASE WHEN jsonb_typeof(s.payload->'entityRef'->'memoryId') IN ('number', 'string')
      AND (s.payload->'entityRef'->'memoryId' #>> '{}') ~ '^[0-9]{1,9}$'
    THEN (s.payload->'entityRef'->'memoryId' #>> '{}')::int END,
  CASE WHEN jsonb_typeof(s.payload->'resultSeqs') = 'array' THEN ARRAY(
    SELECT (v #>> '{}')::int FROM jsonb_array_elements(s.payload->'resultSeqs') WITH ORDINALITY a(v, o)
    WHERE jsonb_typeof(v) IN ('number', 'string') AND (v #>> '{}') ~ '^[0-9]{1,9}$'
    ORDER BY o) END,
  s.created_at
FROM memory_call_backfill_src s
JOIN projects p ON p.id = CASE
  WHEN s.tool = 'memory_changelog'
      AND jsonb_typeof(s.args->'memoryId') IN ('number', 'string')
      AND (s.args->'memoryId' #>> '{}') ~ '^[0-9]{1,9}$'
      AND jsonb_typeof(s.args->'project') = 'string'
    THEN (
      SELECT sel.project_id FROM memory_call_backfill_sel sel
      WHERE sel.id = s.id AND (
        EXISTS (
          SELECT 1 FROM memories mm
          WHERE mm.project_id = sel.project_id AND mm.seq = (s.args->'memoryId' #>> '{}')::int
        )
        OR EXISTS (
          SELECT 1 FROM memory_changelog mc
          LEFT JOIN memories cm ON cm.id = mc.memory_id
          WHERE coalesce(mc.project_id, cm.project_id) = sel.project_id
            AND coalesce(mc.seq, cm.seq) = (s.args->'memoryId' #>> '{}')::int
        )
      )
    )
  WHEN s.tool = 'memory_changelog' THEN s.task_project
  ELSE coalesce(s.payload->'entityRef'->>'projectId', s.task_project)
END
WHERE s.tool <> 'memory_search'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Searches with page hits: one row per hit project, plus the task's project
-- when no selector narrowed the search.
INSERT INTO memory_calls (event_id, project_id, task_id, agent_id, tool, memory_seq, result_seqs, created_at)
SELECT s.id, p.id, s.task_id, s.agent_id, s.tool, NULL,
  ARRAY(
    SELECT (h.v->'seq' #>> '{}')::int
    FROM jsonb_array_elements(s.payload->'resultHits') WITH ORDINALITY h(v, o)
    WHERE h.v->>'projectId' = p.id
      AND jsonb_typeof(h.v->'seq') IN ('number', 'string')
      AND (h.v->'seq' #>> '{}') ~ '^[0-9]{1,9}$'
    ORDER BY h.o),
  s.created_at
FROM memory_call_backfill_src s
CROSS JOIN LATERAL (
  SELECT hit.v->>'projectId' AS project_id
  FROM jsonb_array_elements(s.payload->'resultHits') hit(v)
  WHERE jsonb_typeof(hit.v->'projectId') = 'string'
  UNION
  SELECT s.task_project
  WHERE jsonb_typeof(s.args->'project') IS DISTINCT FROM 'string'
) target
JOIN projects p ON p.id = target.project_id
WHERE s.tool = 'memory_search' AND s.has_hits
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Searches without page hits: the evidenced selector, else the task's project.
INSERT INTO memory_calls (event_id, project_id, task_id, agent_id, tool, memory_seq, result_seqs, created_at)
SELECT s.id, p.id, s.task_id, s.agent_id, s.tool, NULL,
  CASE WHEN jsonb_typeof(s.payload->'resultSeqs') = 'array' THEN ARRAY(
    SELECT (v #>> '{}')::int FROM jsonb_array_elements(s.payload->'resultSeqs') WITH ORDINALITY a(v, o)
    WHERE jsonb_typeof(v) IN ('number', 'string') AND (v #>> '{}') ~ '^[0-9]{1,9}$'
    ORDER BY o) END,
  s.created_at
FROM memory_call_backfill_src s
JOIN projects p ON p.id = CASE
  WHEN jsonb_typeof(s.args->'project') = 'string'
    THEN (SELECT sel.project_id FROM memory_call_backfill_sel sel WHERE sel.id = s.id)
  ELSE s.task_project
END
WHERE s.tool = 'memory_search' AND NOT s.has_hits
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO memory_calls (event_id, project_id, task_id, agent_id, tool, memory_seq, result_seqs, created_at)
SELECT m.event_id, p.id, m.task_id, m.agent_id, m.payload->>'tool',
  CASE WHEN jsonb_typeof(m.payload->'entityRef'->'memoryId') IN ('number', 'string')
      AND (m.payload->'entityRef'->'memoryId' #>> '{}') ~ '^[0-9]{1,9}$'
    THEN (m.payload->'entityRef'->'memoryId' #>> '{}')::int END,
  CASE WHEN jsonb_typeof(m.payload->'resultSeqs') = 'array' THEN ARRAY(
    SELECT (v #>> '{}')::int FROM jsonb_array_elements(m.payload->'resultSeqs') WITH ORDINALITY a(v, o)
    WHERE jsonb_typeof(v) IN ('number', 'string') AND (v #>> '{}') ~ '^[0-9]{1,9}$'
    ORDER BY o) END,
  m.created_at
FROM analytics_archived_memory_calls m
JOIN analytics_archived_tasks ar ON ar.task_id = m.task_id
JOIN projects p ON p.id = coalesce(m.payload->'entityRef'->>'projectId', ar.project_id)
WHERE m.payload->>'tool' IS NOT NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DROP TABLE memory_call_backfill_sel;
--> statement-breakpoint
DROP TABLE memory_call_backfill_src;
--> statement-breakpoint
ANALYZE memory_calls;
