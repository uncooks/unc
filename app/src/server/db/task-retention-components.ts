import { and, eq, gt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { AppDb } from "./client";
import { projectAccessSql } from "./normal-work-authority";
import {
  appRelations,
  projects,
  taskAttachments,
  taskRetentionBlockedWitnesses,
  tasks,
} from "./schema";
import { activeTaskAttachmentSql } from "./task-attachment-rows";
import { discoverTaskRetentionGroup, taskRetentionNeighborsSql } from "./task-retention-group";
import type { Tx } from "@/server/task-state/tx";
import {
  classifyRetentionGraph,
  stageWeakRetentionGraph,
  classifyOversizedRetentionGraph,
  type RetentionEdge,
} from "./task-retention-graph";

const MEMO_MS = 15 * 60_000;
const DISCOVERY_RETRY_MS = 5_000;
const RENEW_INTERVAL_MS = 15_000;
const EXPIRED_MEMO_BATCH = 512;
const DISCOVERY_LOCK_DOMAIN = 63_519_681;

type GraphConnection = Pick<AppDb, "execute" | "transaction">;

interface DiscoveryInput {
  projectId: string;
  taskId: string;
  now?: Date;
  /** Must use a different connection from graph discovery. Throw if the lease has been lost. */
  renewLease?: () => Promise<void>;
  /** Lower memory limits let tests exercise the disk path with short histories. */
  memoryBudget?: { nodes: number; edges: number };
}

export type TaskRetentionComponentDiscovery =
  | { kind: "candidate"; accountId: string; taskIds: string[]; retainedByAttachments: boolean }
  | { kind: "blocked"; nextAt: Date }
  | { kind: "contended"; nextAt: Date }
  | { kind: "missing" };

const moment = (now?: Date) => (now ? sql`${now}::timestamptz` : sql`clock_timestamp()`);
const clock = (now?: Date) => now ?? new Date();

async function liveAccount(db: AppDb, input: DiscoveryInput) {
  const [row] = await db
    .select({ accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(tasks.id, input.taskId),
        eq(projects.id, input.projectId),
        projectAccessSql(projects.id),
      ),
    );
  return row?.accountId;
}

async function liveMemo(tx: Tx, input: DiscoveryInput, accountId: string) {
  const [row] = await tx
    .select({ expiresAt: taskRetentionBlockedWitnesses.expiresAt })
    .from(taskRetentionBlockedWitnesses)
    .innerJoin(taskAttachments, eq(taskAttachments.id, taskRetentionBlockedWitnesses.attachmentId))
    .where(
      and(
        eq(taskRetentionBlockedWitnesses.accountId, accountId),
        eq(taskRetentionBlockedWitnesses.taskId, input.taskId),
        gt(taskRetentionBlockedWitnesses.expiresAt, moment(input.now)),
        eq(taskAttachments.accountId, accountId),
        activeTaskAttachmentSql(taskAttachments),
        projectAccessSql(taskAttachments.taskProjectId),
        projectAccessSql(taskAttachments.sourceProjectId),
      ),
    );
  return row?.expiresAt;
}

async function probe(tx: Tx, input: DiscoveryInput, accountId: string) {
  const memo = await liveMemo(tx, input, accountId);
  if (memo) return { kind: "blocked", nextAt: memo } as const;

  const taskIds = await discoverTaskRetentionGroup(tx, input.projectId, input.taskId);
  const ids = sql`ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(taskIds)}::jsonb))`;
  const [external] = await tx
    .select({ id: taskAttachments.id })
    .from(taskAttachments)
    .where(
      and(
        eq(taskAttachments.accountId, accountId),
        activeTaskAttachmentSql(taskAttachments),
        sql`${taskAttachments.retentionSourceTaskId} = ANY(${ids})`,
        sql`${taskAttachments.taskId} <> ALL(${ids})`,
        projectAccessSql(taskAttachments.taskProjectId),
        projectAccessSql(taskAttachments.sourceProjectId),
      ),
    )
    .limit(1);
  return external
    ? null
    : ({ kind: "candidate", accountId, taskIds, retainedByAttachments: false } as const);
}

export function expiredBlockedTaskRetentionWitnessesSql(now?: Date) {
  return sql`
    DELETE FROM task_retention_blocked_witnesses
    WHERE ctid = ANY(ARRAY(
      SELECT ctid FROM task_retention_blocked_witnesses
      WHERE expires_at <= ${now ? sql`${now}::timestamptz` : sql`statement_timestamp()`}
      ORDER BY expires_at, account_id, task_id
      LIMIT ${EXPIRED_MEMO_BATCH}
      FOR UPDATE SKIP LOCKED
    ))
  `;
}

export async function sweepExpiredTaskRetentionWitnesses(
  db: Pick<AppDb, "execute"> | Tx,
  now?: Date,
) {
  await db.execute(expiredBlockedTaskRetentionWitnessesSql(now));
}

/**
 * Hold a session advisory lock before taking the repeatable-read snapshot. On
 * PostgreSQL use the checked-out driver for unlock: the application transaction
 * SQL seal is intentionally not an authority for post-commit statements.
 */
async function withRetentionDiscoveryLock<T>(
  db: AppDb,
  accountId: string,
  work: (connection: GraphConnection) => Promise<T>,
): Promise<T | null> {
  const key = sql`hashtextextended(${accountId}, ${DISCOVERY_LOCK_DOMAIN})`;
  if (!(db.$client instanceof Pool)) {
    const lock = await db.execute<{ acquired: boolean }>(
      sql`SELECT pg_try_advisory_lock(${key}) AS acquired`,
    );
    if (!lock.rows[0]?.acquired) return null;
    try {
      return await work(db);
    } finally {
      await db.execute(sql`SELECT pg_advisory_unlock(${key})`);
    }
  }

  const client = await db.$client.connect();
  let acquired = false;
  let discard = false;
  try {
    try {
      const result = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, $2)) AS acquired",
        [accountId, DISCOVERY_LOCK_DOMAIN],
      );
      acquired = result.rows[0]?.acquired === true;
    } catch (error) {
      // A timed-out lock command may still have reached the backend.
      discard = true;
      throw error;
    }
    if (!acquired) return null;
    return await work(drizzle({ client, relations: appRelations }));
  } finally {
    try {
      if (acquired)
        await client.query("SELECT pg_advisory_unlock(hashtextextended($1, $2))", [
          accountId,
          DISCOVERY_LOCK_DOMAIN,
        ]);
    } catch (error) {
      discard = true;
      throw error;
    } finally {
      client.release(discard);
    }
  }
}

/**
 * Advisory discovery only. A candidate is not deletion authority: the caller
 * must prove its closure, connectivity, lack of outside pins and eligibility
 * again under the canonical owner and reference locks.
 */
export async function discoverTaskRetentionComponent(
  db: AppDb,
  input: DiscoveryInput,
): Promise<TaskRetentionComponentDiscovery> {
  const accountId = await liveAccount(db, input);
  if (!accountId) return { kind: "missing" };
  const existing = await db.transaction((tx) => probe(tx, input, accountId), {
    isolationLevel: "repeatable read",
  });
  if (existing) return existing;

  const discovered = await withRetentionDiscoveryLock<TaskRetentionComponentDiscovery>(
    db,
    accountId,
    async (reader) => {
      let lastRenewal = Date.now();
      const checkpoint = async () => {
        if (!input.renewLease || Date.now() - lastRenewal < RENEW_INTERVAL_MS) return;
        await input.renewLease();
        lastRenewal = Date.now();
      };

      await sweepExpiredTaskRetentionWitnesses(reader, input.now);
      return reader.transaction(
        async (tx) => {
          const freshlyProbed = await probe(tx, input, accountId);
          if (freshlyProbed) return freshlyProbed;
          await stageWeakRetentionGraph(tx, { accountId, taskId: input.taskId }, checkpoint);
          const sizes = await tx.execute<{ oversized: boolean }>(sql`
            SELECT EXISTS (SELECT 1 FROM pg_temp.retention_nodes
                           LIMIT 1 OFFSET ${input.memoryBudget?.nodes ?? 4_096})
                OR EXISTS (SELECT 1 FROM pg_temp.retention_edges
                           LIMIT 1 OFFSET ${input.memoryBudget?.edges ?? 16_384}) AS oversized
          `);
          const size = sizes.rows[0];
          if (!size) throw new Error("Missing retention graph size");

          // Publish the full classified component's negative hints atomically.
          const candidate = size.oversized
            ? await classifyOversizedRetentionGraph(tx, input.taskId, checkpoint)
            : await classifyInMemory(tx, input.taskId);

          await tx.execute(sql`
            WITH expires AS MATERIALIZED (
              SELECT ${moment(input.now)} + ${MEMO_MS} * interval '1 millisecond' AS at
            )
            INSERT INTO task_retention_blocked_witnesses (account_id, task_id, attachment_id, expires_at)
            SELECT ${accountId}, id, witness, expires.at
            FROM pg_temp.retention_nodes CROSS JOIN expires WHERE witness IS NOT NULL
            ON CONFLICT (account_id, task_id) DO UPDATE
              SET attachment_id = excluded.attachment_id, expires_at = excluded.expires_at
          `);
          if (candidate.blocked) {
            const expiry = await liveMemo(tx, input, accountId);
            if (!expiry) throw new Error("Missing retention graph witness");
            return { kind: "blocked", nextAt: expiry };
          }
          if (candidate.taskIds.length === 0) return { kind: "missing" };
          return {
            kind: "candidate",
            accountId,
            taskIds: candidate.taskIds,
            retainedByAttachments: true,
          };
        },
        { isolationLevel: "repeatable read" },
      );
    },
  );
  return (
    discovered ?? {
      kind: "contended",
      nextAt: new Date(clock(input.now).getTime() + DISCOVERY_RETRY_MS),
    }
  );
}

async function classifyInMemory(tx: Tx, taskId: string) {
  const nodes = await tx.execute<{ id: string }>(sql`SELECT id FROM pg_temp.retention_nodes`);
  const edges = await tx.execute<RetentionEdge>(
    sql`SELECT holder, source, attachment FROM pg_temp.retention_edges`,
  );
  const graph = classifyRetentionGraph(
    nodes.rows.map(({ id }) => id),
    edges.rows,
  );
  const component = graph.component.get(taskId);
  if (component === undefined) return { blocked: false, taskIds: [] };
  const memo = nodes.rows.flatMap(({ id }) => {
    const member = graph.component.get(id);
    const witness = member === undefined ? undefined : graph.inbound.get(member);
    return witness === undefined ? [] : [{ id, witness }];
  });
  if (memo.length)
    await tx.execute(sql`
      UPDATE pg_temp.retention_nodes n SET witness = m.witness
      FROM jsonb_to_recordset(${JSON.stringify(memo)}::jsonb) AS m(id text, witness text)
      WHERE n.id = m.id
    `);
  return {
    blocked: graph.inbound.has(component),
    taskIds: nodes.rows
      .map(({ id }) => id)
      .filter((id) => graph.component.get(id) === component)
      .sort(),
  };
}

/**
 * Local SCC proof for inspection under the caller's full owner/reference fences.
 * A connected set with no incoming edge cannot belong to a larger SCC: any
 * path leaving and returning would have to cross an incoming edge.
 */
export async function proveTaskRetentionComponent(
  tx: Tx,
  input: { accountId: string; taskIds: readonly string[] },
): Promise<"complete" | "changed" | "pinned"> {
  if (input.taskIds.length === 0) return "changed";
  const memberIds = new Set(input.taskIds);
  const legacyNeighbors = taskRetentionNeighborsSql(
    sql.raw("retention_member.project_id"),
    sql.raw("retention_member.id"),
  );
  const active = activeTaskAttachmentSql({
    revokedAt: sql.raw("a.revoked_at"),
    originPending: sql.raw("a.origin_pending"),
  });
  const edges = await tx.execute<RetentionEdge>(sql`
    WITH members AS MATERIALIZED (
      SELECT t.id, t.project_id FROM tasks t
      JOIN projects p ON p.id = t.project_id
      WHERE p.account_id = ${input.accountId}
        AND t.id = ANY(ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(input.taskIds)}::jsonb)))
        AND ${projectAccessSql(sql.raw("p.id"))}
    )
    SELECT retention_member.id AS holder, neighbor.id AS source, NULL::text AS attachment
    FROM members retention_member CROSS JOIN LATERAL (${legacyNeighbors}) neighbor
    UNION ALL
    SELECT inbound.task_id, inbound.retention_source_task_id, inbound.id
    FROM members retention_member CROSS JOIN LATERAL (
      SELECT a.task_id, a.retention_source_task_id, a.id
      FROM task_attachments a
      WHERE a.retention_source_task_id = retention_member.id
        AND a.account_id = ${input.accountId} AND ${active}
        AND ${projectAccessSql(sql.raw("a.task_project_id"))}
        AND ${projectAccessSql(sql.raw("a.source_project_id"))}
      OFFSET 0
    ) inbound
    UNION ALL
    -- A self edge is also a witness that this member exists in the account.
    SELECT id, id, NULL::text FROM members
  `);
  const observed = new Set<string>();
  let pinned = false;
  const internal: RetentionEdge[] = [];
  for (const edge of edges.rows) {
    if (edge.holder === edge.source && edge.attachment === null) observed.add(edge.holder);
    if (!memberIds.has(edge.holder) || !memberIds.has(edge.source)) {
      if (edge.attachment === null) return "changed";
      pinned = true;
    } else {
      internal.push(edge);
    }
  }
  if (observed.size !== memberIds.size) return "changed";
  if (pinned) return "pinned";

  const { component } = classifyRetentionGraph(input.taskIds, internal);
  const first = input.taskIds[0];
  const root = first === undefined ? undefined : component.get(first);
  return root !== undefined && input.taskIds.every((id) => component.get(id) === root)
    ? "complete"
    : "changed";
}
