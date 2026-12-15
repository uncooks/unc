import { sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import { projectAccessSql } from "./normal-work-authority";
import { activeTaskAttachmentSql } from "./task-attachment-rows";
import { taskRetentionNeighborsSql } from "./task-retention-group";

export interface RetentionEdge extends Record<string, string | null> {
  holder: string;
  source: string;
  /** Legacy hard links are bidirectional and do not have an attachment witness. */
  attachment: string | null;
}

/** Iterative Kosaraju. Callers give complete weak components, not partial frontier pages. */
export function classifyRetentionGraph(nodes: readonly string[], edges: readonly RetentionEdge[]) {
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const id of nodes) {
    forward.set(id, []);
    reverse.set(id, []);
  }
  for (const { holder, source } of edges) {
    forward.get(holder)?.push(source);
    reverse.get(source)?.push(holder);
  }

  const seen = new Set<string>();
  const finished: string[] = [];
  for (const id of nodes) {
    if (seen.has(id)) continue;
    seen.add(id);
    const stack = [{ id, next: 0 }];
    for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
      const neighbor = forward.get(frame.id)?.[frame.next++];
      if (neighbor === undefined) {
        finished.push(frame.id);
        stack.pop();
      } else if (!seen.has(neighbor)) {
        seen.add(neighbor);
        stack.push({ id: neighbor, next: 0 });
      }
    }
  }

  const component = new Map<string, string>();
  for (let i = finished.length - 1; i >= 0; i--) {
    const id = finished[i];
    if (id === undefined || component.has(id)) continue;
    component.set(id, id);
    const stack = [id];
    for (let member = stack.pop(); member !== undefined; member = stack.pop()) {
      for (const neighbor of reverse.get(member) ?? []) {
        if (component.has(neighbor)) continue;
        component.set(neighbor, id);
        stack.push(neighbor);
      }
    }
  }

  const inbound = new Map<string, string>();
  for (const { holder, source, attachment } of edges) {
    const from = component.get(holder);
    const to = component.get(source);
    if (from === undefined || to === undefined) throw new Error("Incomplete retention graph");
    if (from === to) continue;
    if (attachment === null) throw new Error("Retention hard link crossed SCCs");
    if (!inbound.has(to)) inbound.set(to, attachment);
  }
  return { component, inbound };
}

const ACTIVE_ATTACHMENT = activeTaskAttachmentSql({
  revokedAt: sql.raw("a.revoked_at"),
  originPending: sql.raw("a.origin_pending"),
});
const PROJECT = {
  holder: projectAccessSql(sql.raw("a.task_project_id")),
  source: projectAccessSql(sql.raw("a.source_project_id")),
};

/**
 * Read incident edges via the recipient and active inbound indexes. Set-based
 * batches stay inside PostgreSQL so wide frontiers and high-degree edge sets
 * never escape into the app heap or require a transaction per graph hop.
 */
export async function stageWeakRetentionGraph(
  tx: Tx,
  seed: { accountId: string; taskId: string },
  checkpoint: () => Promise<void>,
): Promise<void> {
  await tx.execute(sql`
    CREATE TEMP TABLE retention_nodes (
      id text PRIMARY KEY, queue_id bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
      visited boolean NOT NULL DEFAULT false, finish bigint,
      component text, witness text, parent text, cursor_id text
    ) ON COMMIT DROP
  `);
  await tx.execute(sql`
    CREATE TEMP TABLE retention_edges (
      holder text NOT NULL, source text NOT NULL, attachment text,
      PRIMARY KEY (holder, source)
    ) ON COMMIT DROP
  `);
  await tx.execute(sql`INSERT INTO pg_temp.retention_nodes (id) VALUES (${seed.taskId})`);

  await tx.execute(sql`
    CREATE TEMP TABLE retention_graph_config (account_id text NOT NULL, last_queue bigint NOT NULL) ON COMMIT DROP
  `);
  await tx.execute(sql`INSERT INTO pg_temp.retention_graph_config VALUES (${seed.accountId}, 0)`);

  const legacyNeighbors = taskRetentionNeighborsSql(
    sql.raw("retention_member.project_id"),
    sql.raw("retention_member.id"),
  );
  for (;;) {
    // Only static SQL fragments are interpolated inside the dollar-quoted body.
    await tx.execute(
      sql`
      DO $retention_graph$
      DECLARE
        retention_account text;
        visited_through bigint;
        next_checkpoint bigint;
      BEGIN
        SELECT account_id, last_queue INTO retention_account, visited_through
        FROM pg_temp.retention_graph_config;
        FOR batch IN 1..32 LOOP
          WITH frontier AS MATERIALIZED (
            SELECT id, queue_id FROM pg_temp.retention_nodes
            WHERE queue_id > visited_through ORDER BY queue_id LIMIT 256
          ), incident AS MATERIALIZED (
            SELECT retention_member.id AS holder, neighbor.id AS source, NULL::text AS attachment
            FROM frontier f JOIN tasks retention_member ON retention_member.id = f.id
            CROSS JOIN LATERAL (${legacyNeighbors}) neighbor
            UNION ALL
            SELECT found.task_id, found.retention_source_task_id, found.id
            FROM frontier f CROSS JOIN LATERAL (
              SELECT a.task_id, a.retention_source_task_id, a.id
              FROM task_attachments a WHERE a.task_id = f.id
                AND a.account_id = retention_account AND ${ACTIVE_ATTACHMENT}
                AND a.retention_source_task_id IS NOT NULL AND a.retention_source_task_id <> a.task_id
                AND ${PROJECT.holder} AND ${PROJECT.source}
              OFFSET 0
            ) found
            UNION ALL
            SELECT found.task_id, found.retention_source_task_id, found.id
            FROM frontier f CROSS JOIN LATERAL (
              SELECT a.task_id, a.retention_source_task_id, a.id
              FROM task_attachments a WHERE a.retention_source_task_id = f.id
                AND a.account_id = retention_account AND ${ACTIVE_ATTACHMENT}
                AND a.retention_source_task_id <> a.task_id
                AND ${PROJECT.holder} AND ${PROJECT.source}
              OFFSET 0
            ) found
          ), stored_edges AS (
            INSERT INTO pg_temp.retention_edges (holder, source, attachment)
            SELECT holder, source, min(attachment) FROM incident
            WHERE holder <> source
            GROUP BY holder, source
            ON CONFLICT (holder, source) DO NOTHING
          ), stored_nodes AS (
            INSERT INTO pg_temp.retention_nodes (id)
            SELECT holder FROM incident UNION SELECT source FROM incident
            ON CONFLICT (id) DO NOTHING
          )
          SELECT max(queue_id) INTO next_checkpoint FROM frontier;
          EXIT WHEN next_checkpoint IS NULL;
          visited_through := next_checkpoint;
        END LOOP;
        UPDATE pg_temp.retention_graph_config SET last_queue = visited_through;
      END
      $retention_graph$
    `,
    );
    await checkpoint();
    const unfinished = await tx.execute<{ pending: boolean }>(
      sql`SELECT EXISTS (
        SELECT 1 FROM pg_temp.retention_nodes
        WHERE queue_id > (SELECT last_queue FROM pg_temp.retention_graph_config)
      ) AS pending`,
    );
    if (!unfinished.rows[0]?.pending) return;
  }
}

/**
 * Store the DFS stacks, finish order and assignments in temporary relations.
 * Each pass advances one indexed adjacency cursor at a time; each oriented
 * edge is visited once per pass even if a node has many neighbors.
 */
export async function classifyOversizedRetentionGraph(
  tx: Tx,
  taskId: string,
  checkpoint: () => Promise<void>,
) {
  await tx.execute(sql`CREATE INDEX ON pg_temp.retention_nodes (id) WHERE NOT visited`);
  await tx.execute(sql`CREATE INDEX ON pg_temp.retention_edges (source, holder)`);
  await tx.execute(sql`
    CREATE TEMP TABLE retention_dfs (
      current_id text, ordinal bigint NOT NULL, phase int NOT NULL,
      forward_root text, reverse_finish bigint
    ) ON COMMIT DROP
  `);
  await tx.execute(sql`INSERT INTO pg_temp.retention_dfs VALUES (NULL, 0, 1, NULL, NULL)`);

  for (;;) {
    await tx.execute(sql`
      DO $retention_dfs_pass$
      DECLARE
        pass int;
        ordinal_count bigint;
        current_node text;
        next_node text;
        ancestor text;
        last_neighbor text;
        component_id text;
        last_forward_root text;
        last_reverse_finish bigint;
        next_finish bigint;
      BEGIN
        SELECT current_id, ordinal, phase, forward_root, reverse_finish
        INTO current_node, ordinal_count, pass, last_forward_root, last_reverse_finish
        FROM pg_temp.retention_dfs;
        FOR step IN 1..4096 LOOP
          IF current_node IS NULL THEN
            IF pass = 1 THEN
              IF last_forward_root IS NULL THEN
                SELECT id INTO current_node FROM pg_temp.retention_nodes WHERE NOT visited ORDER BY id LIMIT 1;
              ELSE
                SELECT id INTO current_node FROM pg_temp.retention_nodes
                WHERE NOT visited AND id > last_forward_root ORDER BY id LIMIT 1;
              END IF;
              IF current_node IS NULL THEN
                CREATE INDEX ON pg_temp.retention_nodes (finish DESC) WHERE component IS NULL;
                pass := 2;
                CONTINUE;
              END IF;
              last_forward_root := current_node;
              UPDATE pg_temp.retention_nodes SET visited = true, parent = NULL, cursor_id = NULL
              WHERE id = current_node;
            ELSE
              IF last_reverse_finish IS NULL THEN
                SELECT id, finish INTO current_node, next_finish FROM pg_temp.retention_nodes
                WHERE component IS NULL ORDER BY finish DESC LIMIT 1;
              ELSE
                SELECT id, finish INTO current_node, next_finish FROM pg_temp.retention_nodes
                WHERE component IS NULL AND finish < last_reverse_finish ORDER BY finish DESC LIMIT 1;
              END IF;
              IF current_node IS NULL THEN
                pass := 3;
                EXIT;
              END IF;
              last_reverse_finish := next_finish;
              UPDATE pg_temp.retention_nodes SET component = current_node, parent = NULL, cursor_id = NULL
              WHERE id = current_node;
            END IF;
            CONTINUE;
          END IF;

          SELECT n.parent, n.cursor_id, n.component INTO ancestor, last_neighbor, component_id
          FROM pg_temp.retention_nodes n WHERE n.id = current_node;
          IF pass = 1 THEN
            IF last_neighbor IS NULL THEN
              SELECT source INTO next_node FROM pg_temp.retention_edges WHERE holder = current_node
              ORDER BY source LIMIT 1;
            ELSE
              SELECT source INTO next_node FROM pg_temp.retention_edges
              WHERE holder = current_node AND source > last_neighbor ORDER BY source LIMIT 1;
            END IF;
          ELSE
            IF last_neighbor IS NULL THEN
              SELECT holder INTO next_node FROM pg_temp.retention_edges WHERE source = current_node
              ORDER BY holder LIMIT 1;
            ELSE
              SELECT holder INTO next_node FROM pg_temp.retention_edges
              WHERE source = current_node AND holder > last_neighbor ORDER BY holder LIMIT 1;
            END IF;
          END IF;

          IF next_node IS NULL THEN
            IF pass = 1 THEN
              ordinal_count := ordinal_count + 1;
              UPDATE pg_temp.retention_nodes SET finish = ordinal_count WHERE id = current_node;
            END IF;
            current_node := ancestor;
          ELSE
            UPDATE pg_temp.retention_nodes SET cursor_id = next_node WHERE id = current_node;
            IF pass = 1 THEN
              UPDATE pg_temp.retention_nodes SET visited = true, parent = current_node, cursor_id = NULL
              WHERE id = next_node AND NOT visited;
            ELSE
              UPDATE pg_temp.retention_nodes SET component = component_id, parent = current_node, cursor_id = NULL
              WHERE id = next_node AND component IS NULL;
            END IF;
            IF FOUND THEN current_node := next_node; END IF;
          END IF;
        END LOOP;
        UPDATE pg_temp.retention_dfs SET current_id = current_node, ordinal = ordinal_count, phase = pass,
          forward_root = last_forward_root, reverse_finish = last_reverse_finish;
      END
      $retention_dfs_pass$
    `);
    await checkpoint();
    const status = await tx.execute<{ phase: number }>(
      sql`SELECT phase FROM pg_temp.retention_dfs`,
    );
    if (status.rows[0]?.phase === 3) break;
  }

  const [outsideHard] = (
    await tx.execute<{ outside: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM pg_temp.retention_edges e
      JOIN pg_temp.retention_nodes h ON h.id = e.holder
      JOIN pg_temp.retention_nodes s ON s.id = e.source
      WHERE h.component <> s.component AND e.attachment IS NULL
    ) AS outside
  `)
  ).rows;
  if (outsideHard?.outside) throw new Error("Retention hard link crossed SCCs");

  await tx.execute(sql`
    WITH inbound AS (
      SELECT s.component, min(e.attachment) AS witness
      FROM pg_temp.retention_edges e
      JOIN pg_temp.retention_nodes h ON h.id = e.holder
      JOIN pg_temp.retention_nodes s ON s.id = e.source
      WHERE h.component <> s.component
      GROUP BY s.component
    )
    UPDATE pg_temp.retention_nodes n SET witness = i.witness FROM inbound i WHERE i.component = n.component
  `);
  const root = await tx.execute<{ witness: string | null }>(
    sql`SELECT witness FROM pg_temp.retention_nodes WHERE id = ${taskId}`,
  );
  if (root.rows[0]?.witness != null) return { blocked: true, taskIds: [] };
  const members = await tx.execute<{ id: string }>(sql`
    SELECT id FROM pg_temp.retention_nodes
    WHERE component = (SELECT component FROM pg_temp.retention_nodes WHERE id = ${taskId})
    ORDER BY id
  `);
  return { blocked: false, taskIds: members.rows.map(({ id }) => id).sort() };
}
