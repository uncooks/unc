import { stageDisclosureVisibility } from "./conflict-access";
import { sql, WithSubquery, type SQL } from "drizzle-orm";
import { getColumns } from "drizzle-orm";
import { memories } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { hasVisibleMemoryStages } from "./stage-context";

/** A CTE shadows only the read statement. Conflict deletes are opt-in for get/resolution, never ranking. */
export function effectiveMemoryReadDb(
  db: AppDb,
  projectId: string,
  ownerTaskIds: readonly string[],
  options: { includeConflictedDeletes?: boolean } = {},
) {
  const owners = sql`ARRAY[${sql.join(
    ownerTaskIds.map((id) => sql`${id}::text`),
    sql`, `,
  )}]::text[]`;
  // A shadow referenced more than once would otherwise be materialized: its CTE Scan
  // has no statistics, so the planner loops chunk scans per memory. Inline shadows.
  const cte = (name: string, query: SQL, materialized?: boolean) => {
    const shadow = new WithSubquery(query, {}, name, true);
    shadow._.materialized = materialized;
    return shadow;
  };
  const heads = cte(
    "visible_memory_heads",
    sql`
    SELECT DISTINCT ON (seq) * FROM public.memory_stages
    WHERE project_id = ${projectId} AND owner_task_id = ANY(${owners})
      AND status IN ('pending', 'conflict')
    ORDER BY seq, array_position(${owners}, owner_task_id)
  `,
  );
  const columns = Object.values(getColumns(memories));
  const sharedColumns = sql.join(
    columns.map((column) => sql.raw(`m."${column.name}"`)),
    sql`, `,
  );
  const overrides: Record<string, SQL> = {
    id: sql`coalesce(s.memory_id, s.id)`,
    project_id: sql`s.project_id`,
    seq: sql`s.seq`,
    description: sql`s.description`,
    kind_id: sql`s.kind_id`,
    content: sql`CASE WHEN s.status = 'conflict' THEN s.conflict->>'markerContent' ELSE s.content END`,
    version: sql`s.revision`,
    read_only: sql`false`,
    visibility: stageDisclosureVisibility("s"),
    created_by_agent_id: sql`NULL::integer`,
    created_at: sql`s.created_at`,
    updated_at: sql`s.updated_at`,
    migrated_to_rule_at: sql`NULL::timestamptz`,
    description_vec: sql`s.description_vec`,
    description_embedding: sql`s.description_embedding`,
  };
  const stagedColumns = sql.join(
    columns.map((column) => {
      const value = overrides[column.name];
      if (value === undefined) throw new Error(`Missing staged memory column ${column.name}`);
      return sql`${value} AS ${sql.identifier(column.name)}`;
    }),
    sql`, `,
  );
  const effective = cte(
    "memories",
    sql`
    SELECT ${sharedColumns} FROM public.memories m WHERE m.project_id = ${projectId}
      AND NOT EXISTS (SELECT 1 FROM visible_memory_heads s WHERE s.seq = m.seq)
    UNION ALL SELECT ${stagedColumns} FROM visible_memory_heads s WHERE s.op <> 'delete'
      OR (${options.includeConflictedDeletes ?? false} AND s.status = 'conflict')
  `,
    false,
  );
  const chunks = cte(
    "memory_chunks",
    sql`
    SELECT mc.id, mc.memory_id, mc.chunk_index, mc.kind, mc.text, mc.char_start, mc.char_end,
      mc.vector, mc.text_vec, mc.created_at FROM public.memory_chunks mc
    JOIN public.memories m ON m.id = mc.memory_id
    WHERE m.project_id = ${projectId} AND NOT EXISTS (SELECT 1 FROM visible_memory_heads s WHERE s.seq = m.seq)
    UNION ALL SELECT c.id, coalesce(s.memory_id, s.id), c.chunk_index, c.kind, c.text,
      c.char_start, c.char_end, c.vector, c.text_vec, c.created_at
    FROM public.memory_stage_chunks c JOIN visible_memory_heads s ON s.id = c.stage_id
    WHERE s.op <> 'delete'
  `,
    false,
  );
  const connections = cte(
    "memory_connections",
    sql`
    SELECT c.id, c.from_memory, c.to_memory, c.label, c.position, c.created_at
    FROM public.memory_connections c
    JOIN memories source ON source.id = c.from_memory JOIN memories target ON target.id = c.to_memory
    WHERE NOT EXISTS (SELECT 1 FROM visible_memory_heads h WHERE h.seq = source.seq)
    UNION ALL SELECT h.id || ':' || (r->>'position'), coalesce(h.memory_id, h.id), target.id,
      r->>'label', (r->>'position')::int, h.updated_at
    FROM visible_memory_heads h CROSS JOIN LATERAL jsonb_array_elements(h.references) r
    JOIN memories target ON target.seq = (r->>'seq')::int AND target.project_id = h.project_id
    WHERE h.op <> 'delete'
  `,
    false,
  );
  return db.with(heads, effective, chunks, connections);
}

/** Probe visibility once; build every CTE against its executing transaction handle. */
export async function prepareMemoryRead(
  db: AppDb,
  projectId: string,
  ownerTaskIds: readonly string[] = [],
) {
  const staged = await hasVisibleMemoryStages(db, ownerTaskIds);
  const read = (tx: AppDb) => (staged ? effectiveMemoryReadDb(tx, projectId, ownerTaskIds) : tx);
  return Object.assign(read, {
    /** Selects the id of the caller's staged head the row is, judged by the same statement that read it; null for a shared row. */
    stageHeadId: staged
      ? sql<string | null>`(SELECT h.id FROM visible_memory_heads h WHERE h.seq = memories.seq)`
      : sql<string | null>`NULL::text`,
  });
}

/** Non-staging callers do not probe stages. Empty staging views cost one indexed EXISTS. */
export async function memoryReadDb(
  db: AppDb,
  projectId: string,
  ownerTaskIds: readonly string[] = [],
) {
  return (await prepareMemoryRead(db, projectId, ownerTaskIds))(db);
}
