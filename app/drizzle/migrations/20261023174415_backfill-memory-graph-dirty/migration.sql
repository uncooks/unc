-- Carry pending graph demand into exact per-memory work records.
INSERT INTO memory_graph_dirty (project_id, memory_id)
SELECT m.project_id, m.id
FROM memories m
JOIN memory_graph_work w ON w.project_id = m.project_id
WHERE w.dirty_since IS NOT NULL
ON CONFLICT (project_id, memory_id) DO NOTHING;
