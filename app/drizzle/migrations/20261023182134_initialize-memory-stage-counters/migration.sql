INSERT INTO memory_seq_counters (project_id, next_seq)
SELECT p.id, coalesce(max(m.seq), 0) + 1
FROM projects p LEFT JOIN memories m ON m.project_id = p.id
GROUP BY p.id
ON CONFLICT (project_id) DO UPDATE
SET next_seq = greatest(memory_seq_counters.next_seq, excluded.next_seq);
--> statement-breakpoint
UPDATE memory_changelog c SET project_id = m.project_id, seq = m.seq
FROM memories m WHERE c.memory_id = m.id;
