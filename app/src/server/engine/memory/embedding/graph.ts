// Materialized kNN chunk-neighbor graph for the PageRank ranker.
//
// During reindex, `buildChunkNeighborGraph` computes the top-CHUNK_NEIGHBOR_K_MAX
// cross-memory cosine neighbors for every chunk in a project and persists them as
// directed edges in `memory_chunk_neighbors` for non-write PageRank consumers.
// Write advice uses bounded ANN + cosine without loading graph rows.
//
// Directed storage (i→j for each i's stored top-K): at query time both directions
// are loaded and treated as undirected so the adjacency is symmetric.
//
// Similarities run in Postgres through `memory_chunks_vector_ann_idx` HNSW queries,
// one SELECT per source batch. Memory producers arm graph demand when chunks change.
//
// Four things about this file that are easy to undo by accident:
//
//  1. The graph is ANN output, so it is APPROXIMATE. Measured against an exact
//     ground truth on a production-shaped corpus (2593 eligible chunks across 290
//     memories, 9133 chunks in the global index): recall@30 is 100% at
//     `ef_search=100` and 99.96% at the default 40. Edges will not be bit-identical
//     to an exact top-K, so don't write a test that pins an exact edge set.
//  2. `hnsw.iterative_scan = relaxed_order` is LOAD-BEARING, not tuning. The HNSW
//     index is global across projects, so the project / `migrated_to_rule_at` /
//     same-memory predicates are all post-filters on the index scan. Without
//     iterative scan the measured output on that same corpus was 28932 of 77790
//     edges with EVERY source chunk under-filled (min fan-out 3) — no error, no
//     failing test, just a 63%-incomplete graph. The fan-out check below sends
//     every short source to exact repair, and exact repair throws when its own
//     snapshot holds more neighbors than it selected, so that silent failure
//     cannot survive a rebuild quietly.
//  3. ONE SHORT TRANSACTION PER BATCH, AND THE REBUILD NEVER WAITS FOR A ROW LOCK.
//     A single `REPEATABLE READ` transaction over the whole project held row
//     locks for a minute (prod p50 56 s, p90 162 s, p99 292 s over 385 rebuilds)
//     against an incremental reindex that deletes a memory's chunks and cascades
//     into this table. The two deadlocked 83 times in four days, 44% of all
//     deadlocks in the database, and 260 chunk deletes waited over a second.
//
//     There is no lock order to fix that with: which chunks a batch references is
//     ANN output, ordered by vector distance, not by id. So the rebuild instead
//     stops being a waiter. Each batch is four round trips: `BEGIN ISOLATION
//     LEVEL REPEATABLE READ`, one `set_config` statement, one write statement,
//     `COMMIT`. The write statement computes the ANN result first (reads take no
//     row locks), then claims the chunk and edge rows with `SKIP LOCKED`.
//     Neither write runs without a complete claim (see `batchWriteSql`):
//
//       - `FOR KEY SHARE` on every chunk row the insert will reference. That is
//         the same lock mode the FK check takes, so the insert finds it already
//         held by its own transaction and never waits for it.
//       - `FOR UPDATE` on the edge rows the delete will remove.
//
//     A deadlock needs every participant to be waiting. After the prelocks the
//     only wait left is a unique-index insertion conflict on
//     `(chunk_id, neighbor_chunk_id)`, which only another rebuild of the same
//     project can cause (a manual reindex racing the refresh job), and both emit
//     their rows in ascending key order, so those waits cannot cycle either. The
//     incremental reindex is untouched: it waits at most one batch's write half,
//     and it never aborts.
//
//     Yielding is only half of it: the batch also has to come back and win.
//     Its retry budget is its own (`LONG_CONTENTION_RETRY`: 5 s of elapsed
//     time, waits doubling from 20 ms up to 1 s), not the shared 2 s default,
//     which can expire inside a single write transaction and fail a rebuild
//     over exactly the contention this design is meant to absorb. See
//     `BATCH_RETRY`.
//
//     `REPEATABLE READ` makes the prelock stronger than a lock alone. Every id
//     handed to the prelock comes from THIS transaction's own ANN result, so a
//     chunk deleted and committed after the snapshot raises `40001` at the
//     `FOR KEY SHARE` instead of quietly dropping out of the insert. Build that
//     id list from anything read earlier and a chunk the write path replaced
//     (new ulid, same memory) fails every retry forever.
//
//     What this gives up is cross-batch atomicity. Each batch's delete and insert
//     commit together, so no reader ever sees a source chunk with no outgoing
//     edges, but a reader mid-rebuild can see new edges for the sources done so
//     far and old edges for the rest, and a rebuild that throws leaves the
//     batches that already committed. Both are fine: the graph is approximate
//     ANN output either way, and the pending graph revision brings the refresh job back.
//  4. The batching + `setImmediate` yield exists for the IN-PROCESS PGlite path
//     (dev server, Playwright), where PGlite runs Postgres in the same thread and a
//     plain `await` between batches does NOT yield the event loop — only a macrotask
//     does. Against real Postgres it buys nothing for the event loop, because every
//     statement is a socket wait. It is not dead weight; deleting it reintroduces the
//     freeze in every local environment. It now also bounds how long a memory write
//     can wait behind the rebuild, which is a second reason not to raise it.
//
//     `DEFAULT_INSERT_BATCH_SIZE = 32` is measured, not guessed. Longest single block
//     of the event loop across one rebuild, 1579 eligible chunks under PGlite:
//
//         batch size    rebuild    loop max
//              256       2569 ms     898 ms   ← a visible freeze
//               64       2574 ms     263 ms
//               32       2689 ms     127 ms   ← shipped
//               16       2743 ms     158 ms
//                8       2889 ms     115 ms
//
//     It scales cleanly down to 32 and then hits a floor that no amount of further
//     batching moves, because what remains is the UNBATCHED statements — the
//     ineligible-source prune, `findDeficientChunks` (~101 ms), the edge count
//     (~50 ms) — all of which grow with corpus size. 32 buys a 7x drop for ~5%
//     throughput.
//
//     Those statements also get a bare `yieldEventLoop()` between them, so they no
//     longer run back-to-back and their costs no longer ADD.
//
// Concurrent writes are NOT fixable inside one rebuild: a write that commits new
// chunks while it runs is invisible to the batches already past, and a write
// that deletes chunks cascades away edges of sources already written. The
// fan-out check repairs whatever is short when it runs. Anything later is left
// to the refresh lane: every writer records its own memory dirty, that row
// outlives this rebuild's exact-pair clear, and the lane's project-wide scan
// repairs every short chunk — see `graph-refresh.ts`.
import { and, asc, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { MEMORY_EMBEDDING_DIM, memories, memoryChunks } from "@/server/db/schema";
import { CHUNK_NEIGHBOR_K_MAX } from "./config";
import { withSpan } from "@/server/tracing";
import { LONG_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { withExpectedLockContention } from "@/server/tracing/expected-contention";

export interface BuildGraphResult {
  /** Eligible chunks in the project when the rebuild finished. */
  chunks: number;
  /** Number of directed neighbor edges written. */
  edges: number;
}

/**
 * Seams for the real-Postgres concurrency spec, which has to park a rebuild
 * transaction between its write statements and its COMMIT to prove what blocks
 * on what. Production passes none, so nothing runs while locks are held.
 */
export interface BuildGraphHooks {
  /** Inside the ineligible-source prune transaction, after its delete. */
  afterPrune?: () => Promise<void>;
  /** Inside a batch transaction, after its delete and insert; `tx` reads its uncommitted rows. */
  afterBatchWrite?: (sources: readonly string[], tx: Tx) => Promise<void>;
}

/**
 * Query-plan knobs. Defaults are the shipped values; tests override them to force
 * ANN starvation and exercise the exact-repair pass.
 */
export interface BuildGraphOptions {
  /** `hnsw.ef_search` for the rebuild transaction (default 100). */
  efSearch?: number;
  /** `hnsw.iterative_scan` for the rebuild transaction (default `relaxed_order`). */
  iterativeScan?: "off" | "relaxed_order";
  /** Source chunks per batch transaction (default 32). */
  insertBatchSize?: number;
  /** Test-only interleaving seams. */
  hooks?: BuildGraphHooks;
  /** Runs after committed batches and at the end, outside graph transactions. */
  onBatch?: () => Promise<void>;
}

/** Raw `db.execute` row shape — `unknown` is banned, and `Record<string, X>` narrows. */
type RawRow = Record<string, number | string | null>;

/** Any Drizzle transaction handle from the `AppDb` union. */
type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

/** One directed edge, as computed by the ANN pass and as written. */
interface NeighborEdge {
  chunkId: string;
  neighborChunkId: string;
  sim: number;
}

const DEFAULT_EF_SEARCH = 100;
const DEFAULT_ITERATIVE_SCAN = "relaxed_order";
const DEFAULT_INSERT_BATCH_SIZE = 32;

/**
 * Backstop only, and deliberately not the no-deadlock argument: the prelocks are.
 * It covers a wait path this file's reasoning missed (a table-level lock behind a
 * migration, say). Comparing it against `deadlock_timeout` would prove nothing —
 * the two timers start at different moments, so the other backend's detector can
 * fire first.
 */
const LOCK_TIMEOUT_MS = 250;
const LOCK_TIMEOUT = `${String(LOCK_TIMEOUT_MS)}ms`;

/**
 * A short claim raises typed busy without a driver error. Each retried
 * transaction also marks any 55P03 query spans from the lock_timeout backstop
 * as expected contention.
 */
const LOCK_NOT_AVAILABLE: ReadonlySet<string> = new Set(["55P03"]);

/**
 * A batch that lost its prelock has to OUTLAST the memory write that beat it,
 * not just back off politely. {@link LONG_CONTENTION_RETRY} keeps retrying for
 * up to 5 s of elapsed time. A memory write holds no model inference (embedding
 * runs before the transaction, see `incremental.ts`) so it is milliseconds of
 * row writes; five seconds is a bound, not a wait.
 */
const BATCH_RETRY = {
  ...LONG_CONTENTION_RETRY,
  extraRetryableCodes: LOCK_NOT_AVAILABLE,
};

/** Per-batch statement settings, resolved once per rebuild. */
interface BatchConfig {
  iterativeScan: string;
  efSearchLiteral: string;
  hooks: BuildGraphHooks;
  /** Repair pass: force the exact top-N sort instead of the HNSW scan. */
  exact: boolean;
}

/** Yield the event loop for one macrotask. `await` alone does not yield under PGlite. */
function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** `'a', 'b', 'c'` as bound parameters. */
function boundList(values: readonly string[]) {
  return sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );
}

/**
 * Any number of ids as ONE bound `jsonb` parameter, read back as a `text` set
 * for `IN`. Id lists the refresh lane builds from a claim or from a project scan
 * have no size bound, and PostgreSQL rejects a statement over 65,535 parameters.
 */
function idSet(values: readonly string[]): SQL {
  return sql`(SELECT jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;
}

/** `ARRAY['a','b']::text[]` as bound parameters. */
function textArray(values: readonly string[]) {
  return sql`ARRAY[${boundList(values)}]::text[]`;
}

/**
 * Top-K cross-memory neighbors for one batch of source chunk ids. Read-only: it
 * takes no row locks, so it can run before the batch has claimed anything.
 *
 * Sources come from the pre-filtered id list, so the outer `memories` join the
 * eligibility filter would otherwise need is unnecessary; the INNER one stays and
 * the planner Memoizes it to near-zero cost (measured 274002 probes / 845 misses /
 * 74 kB on a full rebuild).
 *
 * Both sides of the lateral are `memory_chunks`, so every column reference is
 * written as literal aliased SQL. Interpolating a Drizzle column (`${memoryChunks.vector}`)
 * emits an UNQUALIFIED identifier here and silently binds to the wrong side.
 *
 * `sim` is clamped to [-1, 1]: `1 - cosine_distance` can land a hair outside the
 * range at the boundary, and the stored contract is a cosine.
 */
function neighborEdgesSql(projectId: string, sources: readonly string[]): SQL {
  return sql`
    SELECT s.id AS chunk_id,
           n.id AS neighbor_chunk_id,
           GREATEST(-1, LEAST(1, 1 - (s.vector <=> n.vector)))::real AS sim
    FROM memory_chunks s
    CROSS JOIN LATERAL (
      SELECT c2.id, c2.vector
      FROM memory_chunks c2
      JOIN memories m2 ON m2.id = c2.memory_id
      WHERE m2.project_id = ${projectId}
        AND m2.migrated_to_rule_at IS NULL
        AND c2.memory_id <> s.memory_id
      ORDER BY c2.vector <=> s.vector
      LIMIT ${CHUNK_NEIGHBOR_K_MAX}
    ) n
    WHERE s.id IN (${boundList(sources)})
      AND EXISTS (SELECT 1 FROM memories source_memory
                  WHERE source_memory.id = s.memory_id
                    AND source_memory.project_id = ${projectId}
                    AND source_memory.migrated_to_rule_at IS NULL)
  `;
}

/**
 * Exact repair only: store flat, full-dimensional vectors once per statement.
 * Materializing the vector column alone retains TOAST pointers and repeats
 * detoasting for every source. subvector copies every dimension without changing
 * cosine values. Boundary-distance ties remain interchangeable, as in the
 * distance-only ANN selection; no secondary ordering is imposed.
 */
export function exactNeighborEdgesSql(projectId: string, sources: readonly string[]): SQL {
  return sql`
    WITH corpus AS MATERIALIZED (
      SELECT c.id, c.memory_id, subvector(c.vector, 1, ${MEMORY_EMBEDDING_DIM}) AS vector
      FROM memory_chunks c JOIN memories m ON m.id = c.memory_id
      WHERE m.project_id = ${projectId} AND m.migrated_to_rule_at IS NULL
    ),
    per_memory AS (
      SELECT memory_id, count(*) AS n FROM corpus GROUP BY memory_id
    )
    SELECT s.id AS chunk_id, n.id AS neighbor_chunk_id,
           GREATEST(-1, LEAST(1, 1 - (s.vector <=> n.vector)))::real AS sim,
           LEAST(${CHUNK_NEIGHBOR_K_MAX}, (SELECT count(*) FROM corpus) - pm.n)::int AS expected
    FROM corpus s
    JOIN per_memory pm ON pm.memory_id = s.memory_id
    LEFT JOIN LATERAL (
      SELECT c.id, c.vector FROM corpus c
      WHERE c.memory_id <> s.memory_id
      ORDER BY c.vector <=> s.vector
      LIMIT ${CHUNK_NEIGHBOR_K_MAX}
    ) n ON true
    WHERE s.id IN (${boundList(sources)})
      AND EXISTS (SELECT 1 FROM memories source_memory
                  WHERE source_memory.id = s.memory_id
                    AND source_memory.project_id = ${projectId}
                    AND source_memory.migrated_to_rule_at IS NULL)
  `;
}

/** Read-only ANN batch selection. */
async function selectNeighborEdges(
  tx: Tx,
  projectId: string,
  sources: readonly string[],
): Promise<NeighborEdge[]> {
  const result = await tx.execute(neighborEdgesSql(projectId, sources));
  return (result.rows as RawRow[]).map((row) => ({
    chunkId: String(row.chunk_id),
    neighborChunkId: String(row.neighbor_chunk_id),
    sim: Number(row.sim),
  }));
}

/** One exact selection row: a null neighbor stands for a source with none. */
export interface ExactSelectionRow {
  chunkId: string;
  neighborChunkId: string | null;
  /** `LEAST(K, corpus - own memory)` in the selecting snapshot. */
  expected: number;
}

/**
 * Sources whose exact selection holds fewer neighbors than the fan-out its own
 * snapshot can supply. The selection and the count read one snapshot, so a
 * concurrent write cannot cause this; a non-empty result is a selection defect.
 */
export function underfilledExactSources(rows: readonly ExactSelectionRow[]): string[] {
  const selected = new Map<string, { count: number; expected: number }>();
  for (const row of rows) {
    const entry = selected.get(row.chunkId) ?? { count: 0, expected: row.expected };
    if (row.neighborChunkId !== null) entry.count += 1;
    selected.set(row.chunkId, entry);
  }
  return [...selected]
    .filter(([, entry]) => entry.count !== entry.expected)
    .map(([id]) => id)
    .sort();
}

/** Exact repair could not fill a source from its own snapshot. */
export class ExactRepairUnderfillError extends Error {
  constructor(
    readonly projectId: string,
    readonly sources: readonly string[],
  ) {
    super(
      `exact chunk graph repair selected fewer neighbors than its snapshot holds for ` +
        `${String(sources.length)} sources in ${projectId}`,
    );
    this.name = "ExactRepairUnderfillError";
  }
}

/** Read-only exact batch selection, checked against its own snapshot's fan-out. */
async function selectExactNeighborEdges(
  tx: Tx,
  projectId: string,
  sources: readonly string[],
): Promise<NeighborEdge[]> {
  const result = await tx.execute(exactNeighborEdgesSql(projectId, sources));
  const rows = (result.rows as RawRow[]).map((row) => ({
    chunkId: String(row.chunk_id),
    neighborChunkId: row.neighbor_chunk_id === null ? null : String(row.neighbor_chunk_id),
    sim: Number(row.sim),
    expected: Number(row.expected),
  }));
  const underfilled = underfilledExactSources(rows);
  if (underfilled.length > 0) throw new ExactRepairUnderfillError(projectId, underfilled);
  return rows.flatMap((row) =>
    row.neighborChunkId === null
      ? []
      : [{ chunkId: row.chunkId, neighborChunkId: row.neighborChunkId, sim: row.sim }],
  );
}

/** A closed-union or integer setting value as a quoted SQL literal. */
function settingLiteral(value: string): SQL {
  return sql.raw(`'${value}'`);
}

/**
 * One statement that claims and replaces a batch's outgoing edges, in this order:
 *
 *  1. `edges`: the batch's top-K neighbours, MATERIALIZED, so the ANN plan
 *     inside it is the measured one and runs exactly once.
 *  2. `locked_chunks`: `FOR KEY SHARE SKIP LOCKED` on every chunk row the insert
 *     references, the FK check's own mode, so the insert never waits for them.
 *     Its id list is `edges`, i.e. this transaction's own ANN result.
 *  3. `expected_edges` witnesses both keys of every outgoing edge in this
 *     snapshot; `locked_edges` claims them with `FOR UPDATE SKIP LOCKED`.
 *  4. `deleted`, then `inserted`, in ascending `(chunk_id, neighbor_chunk_id)`
 *     order so two rebuilds of one project queue on unique-index conflicts in
 *     the same order and cannot cycle.
 *
 * The order is forced by uncorrelated scalar subqueries, which Postgres runs as
 * one-time InitPlan gates before the gated node's first row. Each gate is a
 * count or a comparison of counts, never a row-existence test, so an empty
 * `locked_edges` (a cold build) or an empty `deleted` still lets the insert
 * write every edge. The locked rows are subsets of the snapshot witnesses
 * with unique keys, so equal counts prove both claims complete. If either is
 * short, neither write runs and the caller rolls back and retries.
 */
function batchWriteSql(edges: SQL, sources: readonly string[]): SQL {
  const claimOk = sql`(SELECT complete FROM claimed)`;
  const sourceList = boundList(sources);
  return sql`
    WITH edges AS MATERIALIZED (${edges}),
    lock_ids AS MATERIALIZED (
      SELECT chunk_id AS id FROM edges UNION SELECT neighbor_chunk_id FROM edges
    ),
    locked_chunks AS MATERIALIZED (
      SELECT c.id FROM memory_chunks c
      WHERE c.id IN (SELECT id FROM lock_ids)
      ORDER BY c.id
      FOR KEY SHARE OF c SKIP LOCKED
    ),
    chunks_claimed AS MATERIALIZED (
      SELECT (SELECT count(*) FROM lock_ids) = (SELECT count(*) FROM locked_chunks) AS complete
    ),
    expected_edges AS MATERIALIZED (
      SELECT n.chunk_id, n.neighbor_chunk_id FROM memory_chunk_neighbors n
      WHERE n.chunk_id IN (${sourceList})
    ),
    locked_edges AS MATERIALIZED (
      SELECT n.chunk_id, n.neighbor_chunk_id FROM memory_chunk_neighbors n
      WHERE n.chunk_id IN (${sourceList}) AND (SELECT complete FROM chunks_claimed)
      ORDER BY n.chunk_id, n.neighbor_chunk_id
      FOR UPDATE OF n SKIP LOCKED
    ),
    claimed AS MATERIALIZED (
      SELECT (SELECT complete FROM chunks_claimed)
          AND (SELECT count(*) FROM expected_edges) = (SELECT count(*) FROM locked_edges)
             AS complete
    ),
    deleted AS (
      DELETE FROM memory_chunk_neighbors d
      USING locked_edges l
      WHERE ${claimOk}
        AND d.chunk_id IN (${sourceList})
        AND d.chunk_id = l.chunk_id AND d.neighbor_chunk_id = l.neighbor_chunk_id
      RETURNING 1
    ),
    inserted AS (
      INSERT INTO memory_chunk_neighbors (chunk_id, neighbor_chunk_id, sim)
      SELECT e.chunk_id, e.neighbor_chunk_id, e.sim FROM edges e
      WHERE ${claimOk} AND (SELECT count(*) FROM deleted) >= 0
      ORDER BY e.chunk_id, e.neighbor_chunk_id
      RETURNING 1
    )
    SELECT complete, (SELECT count(*) FROM inserted)::text AS inserted FROM claimed
  `;
}

/** Already-computed edges as the write statement's `edges` source. */
function edgeRowsSql(edges: readonly NeighborEdge[]): SQL {
  return sql`
    SELECT v.chunk_id, v.neighbor_chunk_id, v.sim
    FROM unnest(
      ${textArray(edges.map((edge) => edge.chunkId))},
      ${textArray(edges.map((edge) => edge.neighborChunkId))},
      ARRAY[${sql.join(
        edges.map((edge) => sql`${edge.sim}::real`),
        sql`, `,
      )}]::real[]
    ) AS v(chunk_id, neighbor_chunk_id, sim)
  `;
}

/**
 * Replace one batch's outgoing edges in one short REPEATABLE READ transaction:
 * the settings, then the write statement (the exact pass first runs its ANN
 * select with index scans off and turns them back on before the write, or the
 * prelocks and the delete would degrade to bitmap scans over the whole edge
 * table).
 */
async function writeNeighborBatch(
  db: AppDb,
  projectId: string,
  sources: readonly string[],
  cfg: BatchConfig,
): Promise<void> {
  if (sources.length === 0) return;
  return withDbRetry(
    () =>
      withExpectedLockContention(() =>
        db.transaction(
          async (tx) => {
            // Every session setting the batch needs, as ONE statement. HNSW is
            // only reachable via an index scan, so `enable_indexscan = off` makes
            // the exact pass's lateral seq-scan + sort (measured ~2 ms per source
            // chunk against a 9133-chunk corpus).
            await tx.execute(sql`
            SELECT set_config('hnsw.iterative_scan', ${settingLiteral(cfg.iterativeScan)}, true),
                   set_config('hnsw.ef_search', ${settingLiteral(cfg.efSearchLiteral)}, true),
                   set_config('lock_timeout', ${settingLiteral(LOCK_TIMEOUT)}, true),
                   set_config('enable_indexscan', ${settingLiteral(cfg.exact ? "off" : "on")}, true)
          `);
            let edges = neighborEdgesSql(projectId, sources);
            if (cfg.exact) {
              const exactEdges = await selectExactNeighborEdges(tx, projectId, sources);
              await tx.execute(sql`SELECT set_config('enable_indexscan', 'on', true)`);
              edges = edgeRowsSql(exactEdges);
            }
            const result = await tx.execute<{ complete: boolean }>(batchWriteSql(edges, sources));
            // A committed concurrent delete still raises 40001 under REPEATABLE
            // READ; a currently locked row instead leaves a short claim.
            if (result.rows[0]?.complete !== true) {
              throw new RowLockBusyError("memory graph batch");
            }
            await cfg.hooks.afterBatchWrite?.(sources, tx);
          },
          { isolationLevel: "repeatable read" },
        ),
      ),
    BATCH_RETRY,
  );
}

/**
 * Run `writeNeighborBatch` over `ids` in slices, yielding between transactions.
 */
async function writeNeighborsBatched(
  db: AppDb,
  projectId: string,
  ids: readonly string[],
  batchSize: number,
  cfg: BatchConfig,
  onBatch?: () => Promise<void>,
): Promise<void> {
  for (let start = 0; start < ids.length; start += batchSize) {
    // Yield before every batch except the first: under PGlite the whole rebuild
    // otherwise runs as one uninterruptible block on the main thread.
    if (start > 0) await yieldEventLoop();
    await writeNeighborBatch(db, projectId, ids.slice(start, start + batchSize), cfg);
    await onBatch?.();
  }
}

/**
 * Drop edges whose SOURCE chunk is no longer eligible (its memory was migrated to
 * a rule). Every other stale edge is removed by its source's own batch, which
 * deletes before it inserts.
 *
 * `FOR UPDATE OF n` locks the edge rows only. Without `OF n` the join would take
 * row locks on `memory_chunks` and `memories` too, which is both unnecessary and
 * a lock the memory write path would then have to queue behind.
 */
async function pruneIneligibleEdges(
  db: AppDb,
  projectId: string,
  hooks: BuildGraphHooks,
): Promise<void> {
  await withDbRetry(
    () =>
      withExpectedLockContention(() =>
        db.transaction(
          async (tx) => {
            await tx.execute(
              sql`SELECT set_config('lock_timeout', ${settingLiteral(LOCK_TIMEOUT)}, true)`,
            );
            const result = await tx.execute<{ complete: boolean }>(sql`
          WITH expected_edges AS MATERIALIZED (
            SELECT n.chunk_id, n.neighbor_chunk_id
            FROM memory_chunk_neighbors n
            JOIN memory_chunks c ON c.id = n.chunk_id
            JOIN memories m ON m.id = c.memory_id
            WHERE m.project_id = ${projectId}
              AND m.migrated_to_rule_at IS NOT NULL
          ),
          locked_edges AS MATERIALIZED (
            SELECT n.chunk_id, n.neighbor_chunk_id FROM memory_chunk_neighbors n
            JOIN expected_edges e USING (chunk_id, neighbor_chunk_id)
            ORDER BY n.chunk_id, n.neighbor_chunk_id
            FOR UPDATE OF n SKIP LOCKED
          ),
          claimed AS MATERIALIZED (
            SELECT (SELECT count(*) FROM expected_edges) = (SELECT count(*) FROM locked_edges)
                   AS complete
          ),
          deleted AS (
            DELETE FROM memory_chunk_neighbors d
            USING locked_edges l
            WHERE (SELECT complete FROM claimed)
              AND d.chunk_id = l.chunk_id AND d.neighbor_chunk_id = l.neighbor_chunk_id
            RETURNING 1
          )
          SELECT complete, (SELECT count(*) FROM deleted)::text AS deleted FROM claimed
        `);
            if (result.rows[0]?.complete !== true) {
              throw new RowLockBusyError("memory graph prune");
            }
            await hooks.afterPrune?.();
          },
          { isolationLevel: "repeatable read" },
        ),
      ),
    BATCH_RETRY,
  );
}

/**
 * Eligible chunks of a project whose stored fan-out is short of what the corpus
 * can supply, as `deficient(id, memory_id)` CTEs to append to a `WITH`.
 *
 * Expected fan-out for a chunk is `LEAST(K, eligibleTotal - chunksInItsOwnMemory)` —
 * a small project, or one dominated by a single memory, legitimately cannot reach K.
 * Driven off the eligible chunk set, so a chunk with ZERO edges is counted. Each
 * chunk's edges are counted by a correlated subquery on the `chunk_id` index: a
 * join would let the planner hash the whole edge table, which holds every
 * project's graph.
 */
function deficientChunksCte(projectId: string, sources?: readonly string[]): SQL {
  return sql`
    eligible AS MATERIALIZED (
      SELECT c.id, c.memory_id
      FROM memory_chunks c
      JOIN memories m ON m.id = c.memory_id
      WHERE m.project_id = ${projectId}
        AND m.migrated_to_rule_at IS NULL
    ),
    per_memory AS (
      SELECT memory_id, count(*) AS n FROM eligible GROUP BY memory_id
    ),
    deficient AS (
      SELECT e.id, e.memory_id
      FROM eligible e
      JOIN per_memory pm ON pm.memory_id = e.memory_id
      WHERE ${sources ? sql`e.id IN ${idSet(sources)} AND` : sql``}
        (SELECT count(*) FROM memory_chunk_neighbors nb WHERE nb.chunk_id = e.id)
          < LEAST(${CHUNK_NEIGHBOR_K_MAX}, (SELECT count(*) FROM eligible) - pm.n)
    )
  `;
}

/**
 * Source chunk ids whose stored fan-out is short, over the whole project or
 * among `sources`. Runs outside any transaction, against the live eligible set:
 * chunks a memory write committed mid-rebuild are eligible and edgeless, so the
 * repair pass gives them their outgoing edges instead of leaving them to the
 * next refresh claim.
 */
async function findDeficientChunks(
  db: AppDb,
  projectId: string,
  sources?: readonly string[],
): Promise<string[]> {
  const result = await db.execute(sql`
    WITH ${deficientChunksCte(projectId, sources)}
    SELECT id FROM deficient ORDER BY id
  `);
  return (result.rows as RawRow[]).map((row) => String(row.id));
}

/**
 * (Re)build the materialized kNN chunk-neighbor graph for a project. Runs as the
 * final pass of a manual reindex, after all chunks are embedded. The due-work
 * lane calls refreshChunkNeighborGraph for dirty neighborhoods.
 *
 * Directed edges only (i→j). The query path builds an undirected adjacency by
 * bidirecting every loaded edge, so the stored direction is immaterial.
 */
export async function buildChunkNeighborGraph(
  db: AppDb,
  projectId: string,
  opts: BuildGraphOptions = {},
): Promise<BuildGraphResult> {
  const efSearch = opts.efSearch ?? DEFAULT_EF_SEARCH;
  const iterativeScan = opts.iterativeScan ?? DEFAULT_ITERATIVE_SCAN;
  const insertBatchSize = opts.insertBatchSize ?? DEFAULT_INSERT_BATCH_SIZE;
  const hooks = opts.hooks ?? {};
  // These reach the settings statement as literals, which keeps the plan knobs
  // greppable in the statement text. `efSearch` is floored to an integer and
  // `iterativeScan` is a closed union, so neither can carry anything else.
  const efSearchLiteral = String(Math.max(1, Math.floor(efSearch)));
  const batchConfig: BatchConfig = { iterativeScan, efSearchLiteral, hooks, exact: false };

  // Emit a `memory.graph.rebuild` span (covers both the due-work refresh job and the
  // reindex paths) so graph rebuilds — and their failures — are queryable in
  // HyperDX/ClickHouse. `withSpan` records exceptions + ERROR status and re-throws,
  // so the due-work runner records the failure.
  return withSpan("memory.graph.rebuild", { "memory.project_id": projectId }, async (span) => {
    const startedAt = Date.now();
    let deficientCount = 0;

    // Before the empty-project return: a project whose memories were ALL migrated
    // to rules has no eligible sources and still owns their stale edge rows.
    await pruneIneligibleEdges(db, projectId, hooks);
    await yieldEventLoop();

    const sourceRows = await db
      .select({ id: memoryChunks.id })
      .from(memoryChunks)
      .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
      .where(and(eq(memories.projectId, projectId), isNull(memories.migratedToRuleAt)))
      .orderBy(asc(memoryChunks.id));
    const ids = sourceRows.map((row) => row.id);

    if (ids.length > 0) {
      await writeNeighborsBatched(db, projectId, ids, insertBatchSize, batchConfig, opts.onBatch);
      await yieldEventLoop();

      const deficient = await findDeficientChunks(db, projectId);
      if (deficient.length > 0) {
        deficientCount = deficient.length;
        // Exact repair checks its fill against its own snapshot and throws on a
        // shortfall there. A later write that cascades a repaired edge away has
        // recorded its own memory dirty, outside this rebuild's claim, so the
        // refresh lane repairs it.
        await writeNeighborsBatched(
          db,
          projectId,
          deficient,
          insertBatchSize,
          {
            ...batchConfig,
            exact: true,
          },
          opts.onBatch,
        );
      }
      await yieldEventLoop();
    }

    // Both counts off the LIVE corpus, in one statement. `ids` was enumerated
    // before the batches, and the deficiency check deliberately reads the live
    // eligible set, so a memory written mid-rebuild can contribute edges. A
    // `chunks` taken from the enumeration would then disagree with `edges`.
    const countResult = await db.execute(sql`
      SELECT
        (
          SELECT count(*)::bigint
          FROM memory_chunks c
          JOIN memories m ON m.id = c.memory_id
          WHERE m.project_id = ${projectId}
            AND m.migrated_to_rule_at IS NULL
        ) AS chunks,
        (
          SELECT count(*)::bigint
          FROM memory_chunk_neighbors n
          JOIN memory_chunks c ON c.id = n.chunk_id
          JOIN memories m ON m.id = c.memory_id
          WHERE m.project_id = ${projectId}
        ) AS edges
    `);
    // `::bigint` comes back as a string — JS numbers can't hold int64.
    const counted = (countResult.rows as RawRow[])[0];
    const result: BuildGraphResult = {
      chunks: Number(counted?.chunks ?? 0),
      edges: Number(counted?.edges ?? 0),
    };

    await opts.onBatch?.();

    span.setAttributes({
      "memory.chunk_count": result.chunks,
      "memory.edge_count": result.edges,
      "memory.deficient_chunks": deficientCount,
      "memory.duration_ms": Date.now() - startedAt,
    });
    return result;
  });
}

export interface RefreshGraphOptions extends BuildGraphOptions {
  /** The claimed memories: their current chunks are the dirty sources. */
  memoryIds: readonly string[];
}

/**
 * Refresh one claim of dirty memories.
 *
 *  1. Dirty sources: the claimed memories' current chunks. A dirty chunk with
 *     no outgoing edges is fresh.
 *  2. Reverse discovery: the ANN neighbors of fresh chunks, which may now
 *     belong in those neighbors' top-K.
 *  3. One candidate statement: reverse sources plus every short chunk in the
 *     project, minus chunks of claimed memories and of memories with any
 *     pending dirty row. Writers record only their own memories, so this scan
 *     is what repairs sources whose edges a chunk delete cascaded away,
 *     whenever that happened. A memory written after the claim stays untouched,
 *     so its chunks are still fresh when its own claim runs reverse discovery.
 *  4. Candidates are written and repaired before any dirty source, so a failed
 *     pass leaves fresh chunks edgeless and short chunks short, and the retry
 *     finds both again.
 *
 * Exact repair checks its fill against its own snapshot. A write that commits
 * after a source's repair and cascades one of its edges away is not re-checked
 * here: the writer recorded its own memory dirty, that row survives this
 * claim's exact-pair settlement, and the next pass's project scan repairs the
 * source.
 */
export async function refreshChunkNeighborGraph(
  db: AppDb,
  projectId: string,
  opts: RefreshGraphOptions,
): Promise<BuildGraphResult> {
  return withSpan("memory.graph.refresh", { "memory.project_id": projectId }, async (span) => {
    span.setAttributes({
      "memory.dirty_chunk_count": 0,
      "memory.fresh_dirty_chunk_count": 0,
      "memory.nonfresh_dirty_chunk_count": 0,
      "memory.expansion_source_count": 0,
      "memory.deficient_source_count": 0,
      "memory.exact_repair_count": 0,
      "memory.chunk_count": 0,
      "memory.edge_count": 0,
    });
    if (opts.memoryIds.length === 0) {
      await opts.onBatch?.();
      return { chunks: 0, edges: 0 };
    }
    const sourceRows = await db
      .select({
        id: memoryChunks.id,
        fresh: sql<boolean>`NOT EXISTS (SELECT 1 FROM memory_chunk_neighbors n WHERE n.chunk_id = ${memoryChunks.id})`,
      })
      .from(memoryChunks)
      .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
      .where(
        and(eq(memories.projectId, projectId), sql`${memories.id} IN ${idSet(opts.memoryIds)}`),
      )
      .orderBy(asc(memoryChunks.id));
    const dirtyIds = sourceRows.map((row) => row.id);
    const batchSize = Math.max(1, Math.floor(opts.insertBatchSize ?? DEFAULT_INSERT_BATCH_SIZE));
    const cfg: BatchConfig = {
      iterativeScan: opts.iterativeScan ?? DEFAULT_ITERATIVE_SCAN,
      efSearchLiteral: String(Math.max(1, Math.floor(opts.efSearch ?? DEFAULT_EF_SEARCH))),
      hooks: opts.hooks ?? {},
      exact: false,
    };
    const freshIds = sourceRows.filter((row) => row.fresh).map((row) => row.id);
    span.setAttributes({
      "memory.dirty_chunk_count": dirtyIds.length,
      "memory.fresh_dirty_chunk_count": freshIds.length,
      "memory.nonfresh_dirty_chunk_count": dirtyIds.length - freshIds.length,
    });
    const reverse = new Set<string>();
    for (let start = 0; start < freshIds.length; start += batchSize) {
      if (start > 0) await yieldEventLoop();
      const edges = await db.transaction(async (tx) => {
        await tx.execute(sql`
          SELECT set_config('hnsw.iterative_scan', ${settingLiteral(cfg.iterativeScan)}, true),
                 set_config('hnsw.ef_search', ${settingLiteral(cfg.efSearchLiteral)}, true)
        `);
        return selectNeighborEdges(tx, projectId, freshIds.slice(start, start + batchSize));
      });
      for (const edge of edges) reverse.add(edge.neighborChunkId);
      await opts.onBatch?.();
    }
    await yieldEventLoop();
    // One snapshot decides every exclusion: a memory whose dirty row is visible
    // here is left whole for its own claim.
    const candidates = (
      await db.execute<{ id: string; deficient: boolean; scan_only: boolean }>(sql`
        WITH ${deficientChunksCte(projectId)},
        candidates AS (
          SELECT id, memory_id, true AS deficient FROM deficient
          UNION ALL
          SELECT e.id, e.memory_id, false FROM eligible e WHERE e.id IN ${idSet([...reverse])}
        )
        SELECT c.id, bool_or(c.deficient) AS deficient, bool_and(c.deficient) AS scan_only
        FROM candidates c
        WHERE c.memory_id NOT IN ${idSet(opts.memoryIds)}
          AND NOT EXISTS (
            SELECT 1 FROM memory_graph_dirty d
            WHERE d.project_id = ${projectId} AND d.memory_id = c.memory_id
          )
        GROUP BY c.id
        ORDER BY c.id
      `)
    ).rows;
    const candidateIds = candidates.map((row) => row.id);
    span.setAttributes({
      "memory.expansion_source_count": candidates.filter((row) => !row.scan_only).length,
      "memory.deficient_source_count": candidates.filter((row) => row.deficient).length,
    });
    let exactRepairs = 0;
    const writeAndRepair = async (sources: string[]) => {
      if (sources.length === 0) return;
      await yieldEventLoop();
      await writeNeighborsBatched(db, projectId, sources, batchSize, cfg, opts.onBatch);
      const deficient = await findDeficientChunks(db, projectId, sources);
      if (deficient.length === 0) return;
      exactRepairs += deficient.length;
      await writeNeighborsBatched(
        db,
        projectId,
        deficient,
        batchSize,
        { ...cfg, exact: true },
        opts.onBatch,
      );
    };
    // No dirty source may acquire edges until ALL candidate work, including
    // exact repair, commits. A failed first phase therefore remains discoverable.
    await writeAndRepair(candidateIds);
    await writeAndRepair(dirtyIds);
    span.setAttributes({ "memory.exact_repair_count": exactRepairs });
    const ids = [...dirtyIds, ...candidateIds].sort();
    const [count] =
      ids.length === 0
        ? []
        : (
            await db.execute<{ edges: string }>(sql`
      SELECT count(*)::text AS edges FROM memory_chunk_neighbors
      WHERE chunk_id IN ${idSet(ids)}
    `)
          ).rows;
    await opts.onBatch?.();
    const result = { chunks: ids.length, edges: Number(count?.edges ?? 0) };
    span.setAttributes({ "memory.chunk_count": result.chunks, "memory.edge_count": result.edges });
    return result;
  });
}
