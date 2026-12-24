/**
 * Pinned SQL round-trip budgets (statements / BEGIN-transactions / rollbacks)
 * per flow, run and checkpoint. Specs assert `measured <= budget`; lower a value
 * when a change makes the flow cheaper. `null` reports a checkpoint without
 * gating it.
 *
 * Checkpoint semantics: `tests/helpers/sql-budget.ts`. Measured table:
 * `SQL_BUDGETS.md` (regenerate with `UNC_SQL_BUDGET_BASELINE`). Checkpoints
 * with a fixed count pin it exactly. Product post-commit work can land on
 * either side of the first frame, so product `frame` and `settled` can be
 * report-only. Chat/product pins are measured maxima (two final chat invocations,
 * three product invocations), with retained observed chat phase spreads; no
 * percentage padding. Authority-gate caps remain separately charged. Memory
 * subtotals use a cycle-safe call-through spy and assert exact counts. Mention
 * frame/delivery overlap; input and combined/total buckets remain gated.
 * Goalie cold/warm share identical auth/post-auth work and the larger observed
 * side of their five-statement boundary race. Other cold/warm pins are separate.
 * Rollback counts are exact. Idle due-job polls are excluded from
 * every bucket; `idleSweep` pins one empty poll of every registered job
 * (`idleSweepBackgroundRefresh` with the background-refresh jobs registered).
 *
 * Every chat transaction allocates exactly one project card cursor. The
 * exception is a chat that revives a retryable error close: two cursors, since
 * the revival writer allocates its own cursor inline.
 */
import type { SqlBudget } from "../helpers/sql-budget";

export type SqlCheckpoint =
  | "frame"
  | "frameNoPublish"
  | "delivery"
  | "inputPath"
  | "response"
  | "settled"
  | "toSettled"
  | "due"
  | "idle"
  | "teardown"
  | "total";
export type ChatFlow = "plain" | "doc" | "assess" | "mention";
/** `http`: the plain warm run through the Next.js tRPC route (pins `auth` over HTTP). */
export type ChatRun = "cold" | "warm" | "replay" | "http";
export type ConcurrentCheckpoint =
  | "frame1"
  | "frame2"
  | "settled"
  | "toSettled"
  | "due"
  | "idle"
  | "teardown"
  | "total";

/**
 * C1b flows: Result acceptance, product mutations, MCP.
 * `accept-merge`: Accept & merge of a repository Result with a running round,
 * a pending finding, staged memory and a document proposal. `accept`: plain
 * accept with a running round. `accept-no-round`: plain accept, no validation
 * (the clean teardown baseline). `goalie-accept`: the goal coordinator's MCP
 * `accept` of a child Result. `accept-merge-memories` (report-only):
 * `accept-merge` staging 10 memories that each link to 3 shared memories.
 * `accept-merge-memories-200`: `accept-merge` staging 200 memories, memory k
 * linking shared memories k, k+3 and k+7 of 10; only `memoryApply` is pinned.
 * Every accepting close retires the task's ambiguous runtime inputs in its
 * closing transaction: +1 statement wherever that transaction is counted.
 */
export type AcceptanceFlow =
  | "accept-merge"
  | "accept-merge-memories"
  | "accept-merge-memories-200"
  | "accept-merge-updates-16"
  | "accept-merge-updates-200"
  | "accept"
  | "accept-sets-1"
  | "accept-sets-3"
  | "accept-no-round"
  | "goalie-accept";
export type MutationFlow = "approve-plan" | "answer-question" | "start-task";
export type McpFlow = "ask-agent" | "assign";
export type ProductFlow = AcceptanceFlow | MutationFlow | McpFlow | "cancel-task";
/**
 * `replay`: the warm run's command identity re-sent after settlement.
 * `retry`: the same authenticated MCP invocation is re-sent after settlement;
 * ask_agent/assign return its indexed durable response without new domain/audit writes.
 */
export type ProductRun = "cold" | "warm" | "replay" | "retry";
/**
 * - `admission`: the request's own async path, auth through the procedure/tool
 *   response (may be `accepted_pending`), by attribution: post-commit and
 *   background work it started is charged to `accepted` and later buckets;
 * - `accepted`: request start → the commit that accepts the Result, teardown excluded;
 * - `frame`: request start → the run's own runtime command (SendInput, or SpawnAgent for start-task);
 * - `response`: request start → the procedure/tool returns (mutations, MCP, replays);
 * - `teardown`: task-closure stop/cleanup/retention/notice work, by phase label;
 * - `memoryApply`: the Result memory application inside `result_document_apply`
 *   (analysis, publication units, links, index), part of `accepted`.
 */
export type ProductCheckpoint =
  | "admission"
  | "accepted"
  | "memoryApply"
  | "removalService"
  | "frame"
  | "response"
  | "settled"
  | "toSettled"
  | "due"
  | "idle"
  | "teardown"
  | "total";

/**
 * `auth`: `createTRPCContext` from a session cookie; included in frame/response/total.
 * `idle` is never gated per run (see `idleSweep`); chat `frameNoPublish` is
 * report-only. Chat `delivery`: the `delivery:*` statements within `frame`.
 */
type Budgets<K extends string> = Partial<
  Record<Exclude<K, "idle" | "frameNoPublish"> | "auth", SqlBudget | null>
>;

const b = (statements: number, transactions: number, rollbacks = 0): SqlBudget => ({
  statements,
  transactions,
  rollbacks,
});

/** Session lookup with an empty auth cache. */
const COLD_AUTH = b(11, 1);
/** Session lookup served by the auth cache. */
const WARM_AUTH = b(4, 0);
const NONE = b(0, 0);
/** Statements / transactions with pool checkouts pinned too. */
const bc = (statements: number, transactions: number, checkouts: number): SqlBudget => ({
  ...b(statements, transactions),
  checkouts,
});
/** A replayed `commandId`: auth plus the receipt lookup; no frame, no follow-up work. */
// Generic creator-private task ingress adds one read to browser cumulative checkpoints;
// reviewResult folds visibility into its replay-owner/access statement.
// session authentication, delivery-only, memory-only and background budgets are independent.
const REPLAY: Budgets<SqlCheckpoint> = {
  auth: WARM_AUTH,
  response: b(8, 0),
  settled: NONE,
  toSettled: b(8, 0),
  due: NONE,
  teardown: NONE,
  total: b(8, 0),
};

/**
 * Browser publication groups of one run (`PublicationCounts`): one marker
 * INSERT/DELETE pair per commit's group, `lazy` markers prepared outside every
 * transaction, the most marker INSERTs in one transaction and publication-gate
 * liveness timeouts. Exact.
 */
export interface PublicationBudget {
  markerInserts: number;
  markerDeletes: number;
  lazyInserts: number;
  maxInsertsPerTx: number;
  gateTimeouts: number;
}

/**
 * A flow whose group count varies between runs: its marker INSERTs and
 * DELETEs are report-only (they still pair up), the rest is exact.
 */
export type PublicationFloor = Pick<
  PublicationBudget,
  "lazyInserts" | "maxInsertsPerTx" | "gateTimeouts"
>;

const pub = (groups: number, lazy = 0): PublicationBudget => ({
  markerInserts: groups,
  markerDeletes: groups,
  lazyInserts: lazy,
  maxInsertsPerTx: groups - lazy > 0 ? 1 : 0,
  gateTimeouts: 0,
});

/**
 * Every lazy publication group (marker INSERT outside every transaction) the
 * chat and product specs measure, by source: groups per cold/warm run and the
 * commit owner for the source. Located with a
 * stack capture on each lazy marker INSERT; rendered into `SQL_BUDGETS.md`.
 * One call publishing a list and a card signal, or a transcript event and its
 * card, opens one group per signal.
 */
export const LAZY_PUBLICATION_SOURCES: {
  flows: string;
  groups: number;
  source: string;
  owner: string;
}[] = [];

export const SQL_BUDGETS: {
  chat: Record<ChatFlow, Partial<Record<ChatRun, Budgets<SqlCheckpoint>>>>;
  chatConcurrent: Budgets<ConcurrentCheckpoint>;
  /**
   * Per chat flow, every non-replay run (a replay publishes nothing). A
   * `PublicationFloor` leaves the group count report-only (`mention` spawns
   * the joined agent in one or two commits).
   */
  publication: Record<ChatFlow | "concurrent", PublicationBudget | PublicationFloor>;
  product: Record<ProductFlow, Partial<Record<ProductRun, Budgets<ProductCheckpoint>>>>;
  /** One poll of every registered due job on an empty database. */
  idleSweep: SqlBudget;
  backedOffSweep: SqlBudget;
  backedOffSweepBackgroundRefresh: SqlBudget;
  /** `idleSweep` with the background-refresh jobs registered (the product spec's configuration). */
  idleSweepBackgroundRefresh: SqlBudget;
  /**
   * The MINOR Result settlement transaction (BEGIN..COMMIT, exclusive) when its
   * notice goes to a resting coordinator: the round settlement plus the
   * in-transaction review wake arm (`idle-agent-dream-wake.postgres.test.ts`).
   */
  restedReviewSettlement: SqlBudget;
} = {
  chat: {
    // N=0 registered external operations in these chat fixtures: ledger delta+0.
    /**
     * The commit's publications wait for its row's frame (publication gate), so
     * the frame goes out before any of them and nothing settles after it.
     */
    plain: {
      cold: {
        auth: COLD_AUTH,
        frame: b(56, 4),
        delivery: b(23, 2),
        settled: NONE,
        toSettled: b(69, 6),
        due: b(25, 5),
        teardown: NONE,
        total: b(94, 11),
      },
      warm: {
        auth: WARM_AUTH,
        frame: b(46, 3),
        delivery: b(23, 2),
        settled: NONE,
        toSettled: b(58, 5),
        due: b(25, 5),
        teardown: NONE,
        total: b(83, 10),
      },
      replay: REPLAY,
      http: {
        auth: WARM_AUTH,
        frame: b(46, 3),
        delivery: b(23, 2),
        settled: NONE,
        toSettled: b(58, 5),
        due: b(25, 5),
        teardown: NONE,
        total: b(83, 10),
      },
    },
    /**
     * Notice preparation, claim and final fences can cross the response boundary.
     * Phase gates track observed maxima; frame, delivery and cumulative gates stay exact.
     */
    doc: {
      cold: {
        auth: COLD_AUTH,
        frame: b(86, 4),
        delivery: b(23, 2),
        // Phase boundary: doc notice fence may land either side of settle.
        settled: b(0, 0),
        toSettled: b(141, 9),
        due: b(25, 5),
        teardown: NONE,
        total: b(166, 14),
      },
      warm: {
        auth: WARM_AUTH,
        frame: b(76, 3),
        delivery: b(23, 2),
        // Phase boundary: doc notice fence may land either side of settle.
        settled: b(9, 1),
        toSettled: b(130, 8),
        due: b(25, 5),
        teardown: NONE,
        total: b(155, 13),
      },
      replay: REPLAY,
    },
    /**
     * A chat during Result review keeps the review: plain delivery plus the
     * review-owner read for the coordinator note and the assess gate's read at
     * claim admission. Nothing settles after the frame.
     */
    assess: {
      cold: {
        auth: COLD_AUTH,
        frame: b(58, 4),
        delivery: b(24, 2),
        settled: NONE,
        toSettled: b(70, 6),
        due: b(25, 5),
        teardown: NONE,
        total: b(95, 11),
      },
      warm: {
        auth: WARM_AUTH,
        frame: b(48, 3),
        delivery: b(24, 2),
        settled: NONE,
        toSettled: b(60, 5),
        due: b(25, 5),
        teardown: NONE,
        total: b(85, 10),
      },
      replay: REPLAY,
    },
    /**
     * The routed frame overlaps recovery settlement and subsequent routing.
     * Frame and delivery report concurrent maxima without hard limits.
     * The exact input path, combined and total work remain binding.
     */
    mention: {
      cold: {
        auth: COLD_AUTH,
        frame: null,
        delivery: null,
        inputPath: b(20, 2),
        // The first MCP config delivery (5 statements, 1 transaction) lands on
        // either side of the routed frame; after it, settled carries it.
        settled: b(58, 5),
        toSettled: b(543, 41),
        // MCP delivery's reachability fence adds one transaction (+7 statements).
        due: b(81, 12),
        teardown: NONE,
        // The spawned agent's two default-ceiling admission occupancy counts (+2).
        total: b(622, 53),
      },
      warm: {
        auth: WARM_AUTH,
        frame: null,
        delivery: null,
        inputPath: b(20, 2),
        settled: b(55, 4),
        // Includes the spawned agent's two default-ceiling admission occupancy counts.
        toSettled: b(533, 40),
        due: b(81, 12),
        teardown: NONE,
        // The spawned agent's two default-ceiling admission occupancy counts (+2).
        total: b(614, 52),
      },
      replay: REPLAY,
    },
  },
  /** Two warm requests; `frame2` and `total` cover both. */
  chatConcurrent: {
    auth: b(8, 0),
    frame1: b(49, 3),
    frame2: b(108, 8),
    settled: NONE,
    toSettled: b(120, 10),
    due: b(25, 5),
    teardown: NONE,
    total: b(145, 15),
  },
  /**
   * Each chat commit is one group. Neither flow has a lazy group.
   */
  publication: {
    plain: pub(1),
    doc: pub(1),
    assess: pub(1),
    mention: { lazyInserts: 0, maxInsertsPerTx: 1, gateTimeouts: 0 },
    concurrent: pub(2),
  },
  // The product spec charges independently pinned gate and memory-read
  // guardrails on top of these domain-query ceilings, preserving raw journals.
  product: {
    /**
     * Acceptance cancels the running round; its settlement notice to the closed
     * coordinator resolves without a pending input, so `due` runs
     * the coordinator's closure review dream (`signal:AgentStateChanged`) and
     * `teardown` the worktree cleanup without a hold. The closed owner's teardown
     * supersedes the validator recycle in either ACK/exit order: no confirmation
     * or entity frame runs, and the validator's exit settles at its frozen
     * generation (+20 statements / +5 transactions per validator).
     * An ordinary exact coordinator exit also checks the prior exit fact,
     * retirement witness and captured validation ids under the owner lock:
     * three statements in teardown and total, with no extra checkout or transaction.
     * Due work retains its exact deadline frontier; no timing allowance is added.
     */
    // N=2 reached getPullRequest gates: member merge and receipt reconciliation.
    // Each adds one lock-free read/check-out; no healthy ledger writes, locks,
    // controls, metadata/clock reads or success clear. DB-only continuation adds 0.
    // Generation ownership and the committed execution/receipt fences add a
    // fixed cost, independent of memory count. Reusing one execution proof
    // keeps MemoryApply at exactly 43/3tx/4checkouts; 10 memories or 16 edits
    // 46/3/4; 200 creates/edits 490/27/28. No duplicate recovery scans or
    // per-executor execution transactions are charged to the hot path.
    // Folding member-merge dispatch into its existing lease transaction saves
    // one transaction and two checkouts; the document execution fence adds
    // one transaction in due work (+7 statements), leaving accepted/total
    // transaction counts unchanged. Due caps retain the exact exit-first ceiling.
    // The locked task policy read selects terminal versus conversational ingress.
    // Ordinary terminal ingress does not read a checkpoint state; repeated receipts
    // carry immutable source-event type in their existing receipt read.
    // The member merge waits for the document application that commits its
    // command in one rearm transaction (+1 statement / +1 transaction until
    // settled) and sends no failed attempt to retry (-39 statements /
    // -6 transactions / -18 checkouts of due work).
    "accept-merge": {
      cold: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        // Admission runs the member acceptance gates: frozen-input provider
        // authorities before the task row, then their recheck under it.
        auth: COLD_AUTH,
        admission: bc(45, 4, 11),
        accepted: bc(606, 40, 99),
        memoryApply: bc(43, 3, 4),
        // Two lease statements for the status send; one extension for the mutation send.
        settled: b(370, 21),
        toSettled: b(415, 25),
        due: bc(466, 47, 103),
        teardown: bc(357, 31, 126),
        total: bc(1238, 103, 299),
      },
      warm: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        auth: WARM_AUTH,
        admission: bc(38, 3, 9),
        accepted: bc(599, 39, 97),
        memoryApply: bc(43, 3, 4),
        settled: b(370, 21),
        toSettled: b(408, 24),
        due: bc(466, 47, 103),
        teardown: bc(357, 31, 126),
        total: bc(1231, 102, 297),
      },
      replay: {
        auth: WARM_AUTH,
        response: b(5, 0),
        settled: NONE,
        toSettled: b(5, 0),
        due: NONE,
        teardown: NONE,
        total: b(5, 0),
      },
    },
    /** Pins only `memoryApply`: 10 new memories in one publication unit. */
    "accept-merge-memories": {
      warm: {
        auth: null,
        admission: null,
        accepted: null,
        memoryApply: bc(46, 3, 4),
        settled: null,
        toSettled: null,
        due: null,
        teardown: null,
        total: null,
      },
    },
    /** 16 edits of existing shared memories in one publication unit. */
    "accept-merge-updates-16": {
      warm: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        auth: null,
        admission: null,
        accepted: bc(602, 39, 97),
        memoryApply: bc(46, 3, 4),
        settled: null,
        toSettled: null,
        due: null,
        teardown: null,
        total: null,
      },
    },
    /** 200 shared-memory edits in 13 bounded publication units. */
    "accept-merge-updates-200": {
      warm: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        auth: null,
        admission: null,
        accepted: bc(1046, 63, 121),
        memoryApply: bc(490, 27, 28),
        settled: null,
        toSettled: null,
        due: null,
        teardown: null,
        total: null,
      },
    },
    /**
     * Validator cancellation, findings and purge intents remain set-based.
     * Each validator owns one fresh pause admission; terminal cleanup owns two reads.
     */
    "accept-sets-1": {
      warm: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        auth: null,
        admission: bc(166, 5, 10),
        accepted: bc(148, 1, 6),
        memoryApply: null,
        settled: null,
        toSettled: null,
        due: null,
        teardown: null,
        total: null,
      },
    },
    "accept-sets-3": {
      warm: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        auth: null,
        // Cumulative admission includes the same five acceptance authority statements.
        admission: bc(168, 5, 10),
        // Three validator pause probes and two bounded terminal pause-owner reads.
        accepted: bc(150, 1, 6),
        memoryApply: null,
        settled: null,
        toSettled: null,
        due: null,
        teardown: null,
        total: null,
      },
    },
    "accept-merge-memories-200": {
      warm: {
        auth: null,
        admission: null,
        accepted: null,
        memoryApply: bc(490, 27, 28),
        settled: null,
        toSettled: null,
        due: null,
        teardown: null,
        total: null,
      },
    },
    /** As `accept-merge`. */
    accept: {
      cold: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        auth: COLD_AUTH,
        admission: bc(161, 6, 12),
        accepted: bc(143, 2, 8),
        settled: NONE,
        toSettled: b(161, 6),
        due: bc(257, 30, 74),
        teardown: bc(352, 31, 121),
        total: bc(770, 67, 207),
      },
      warm: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        auth: WARM_AUTH,
        admission: bc(154, 5, 10),
        accepted: bc(136, 1, 6),
        settled: NONE,
        toSettled: b(154, 5),
        due: bc(257, 30, 74),
        teardown: bc(352, 31, 121),
        total: bc(763, 66, 205),
      },
      replay: {
        auth: WARM_AUTH,
        response: b(5, 0),
        settled: NONE,
        toSettled: b(5, 0),
        due: NONE,
        teardown: NONE,
        total: b(5, 0),
      },
    },
    /** The worktree cleanup and AgentExited settle order varies the teardown. */
    "accept-no-round": {
      cold: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        auth: COLD_AUTH,
        admission: bc(119, 5, 12),
        accepted: bc(102, 2, 8),
        settled: NONE,
        toSettled: b(119, 5),
        due: bc(51, 9, 18),
        teardown: bc(73, 7, 22),
        total: bc(243, 21, 52),
      },
      warm: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        auth: WARM_AUTH,
        admission: bc(112, 4, 10),
        accepted: bc(95, 1, 6),
        settled: NONE,
        toSettled: b(112, 4),
        due: bc(51, 9, 18),
        teardown: bc(73, 7, 22),
        total: bc(236, 20, 50),
      },
      replay: {
        auth: WARM_AUTH,
        response: b(5, 0),
        settled: NONE,
        toSettled: b(5, 0),
        due: NONE,
        teardown: NONE,
        total: b(5, 0),
      },
    },
    /**
     * Complete pause scope authorization brackets runtime I/O; terminal cleanup
     * deletes scoped holds with RETURNING, retaining the owned-marker lookup.
     * Cold/warm share measured maxima. Gate controls and exact freeze-confirmation
     * work remain separately attributed, with every closed descendant counted.
     * The child transition arm adds one parent discovery and two durable
     * writes. The socket-free pass claims, publishes and settles that
     * transcript repair in the due bucket, not on replay.
     */
    "goalie-accept": {
      cold: {
        // Pause scope ownership, terminal hold cleanup and exact stop evidence stay in their measured phases.
        auth: b(13, 1),
        admission: bc(327, 20, 62),
        accepted: bc(297, 16, 59),
        settled: NONE,
        toSettled: b(343, 23),
        // Advisory and final quiescence pause predicates share no authority across the
        // wait; the child's closed notice admits and wakes the goal coordinator.
        due: bc(203, 20, 50),
        // The child's last runtime_stop step lands before or after its
        // AgentExited signal: a 5-statement no-op check or an 8-statement
        // write, in the same transactions. Warm shares the pin.
        teardown: bc(159, 14, 31),
        total: b(705, 57),
      },
      warm: {
        // Pause scope ownership, terminal hold cleanup and exact stop evidence stay in their measured phases.
        auth: b(13, 1),
        admission: bc(327, 20, 62),
        accepted: bc(297, 16, 59),
        settled: NONE,
        toSettled: b(343, 23),
        due: bc(203, 20, 50),
        teardown: bc(159, 14, 31),
        total: b(705, 57),
      },
      replay: {
        auth: b(13, 1),
        // Replay allows one extra transaction to commit the MCP journal event with its recovery marker.
        response: b(71, 6),
        settled: NONE,
        toSettled: b(71, 6),
        due: NONE,
        teardown: NONE,
        total: b(71, 6),
      },
    },
    "cancel-task": {
      warm: {
        auth: WARM_AUTH,
        response: bc(97, 6, 27),
        settled: NONE,
        toSettled: bc(97, 6, 27),
        due: bc(82, 11, 27),
        teardown: bc(68, 7, 17),
        total: bc(247, 24, 71),
      },
      replay: {
        auth: WARM_AUTH,
        due: NONE,
        teardown: NONE,
      },
    },
    "approve-plan": {
      cold: {
        auth: COLD_AUTH,
        frame: b(120, 6),
        settled: b(1, 0),
        toSettled: b(121, 6),
        due: b(32, 6),
        teardown: NONE,
        total: b(152, 12),
      },
      warm: {
        auth: WARM_AUTH,
        frame: b(113, 5),
        settled: b(1, 0),
        toSettled: b(114, 5),
        due: b(32, 6),
        teardown: NONE,
        total: b(145, 11),
      },
      replay: {
        auth: WARM_AUTH,
        response: b(7, 0),
        settled: NONE,
        toSettled: b(7, 0),
        due: NONE,
        teardown: NONE,
        total: b(7, 0),
      },
    },
    /** The answered input's post-commit tail lands on either side of the frame. */
    "answer-question": {
      cold: {
        auth: COLD_AUTH,
        frame: null,
        settled: null,
        toSettled: b(98, 8),
        due: b(25, 5),
        teardown: NONE,
        total: b(123, 13),
      },
      warm: {
        auth: WARM_AUTH,
        frame: null,
        settled: null,
        toSettled: b(91, 7),
        due: b(25, 5),
        teardown: NONE,
        total: b(116, 12),
      },
      replay: {
        auth: WARM_AUTH,
        response: b(7, 0),
        settled: NONE,
        toSettled: b(7, 0),
        due: NONE,
        teardown: NONE,
        total: b(7, 0),
      },
    },
    /**
     * The spawned coordinator's AgentStateChanged handler and the first-start
     * delivery settle in either order around the frame.
     */
    // Legacy spawn retirement retains its pre-claim read and fresh locked payload
    // in each prepare/send fence; lease validation shares that locked effect.
    // A completion outside the input publication group separately reads its red
    // notification cursor (+1 statement/checkout); either legal order is covered.
    // +2 statements: transaction-local JIT disable at runtime-lock admission.
    // +3 statements: default-ceiling occupancy counts (two spawn admission
    // transactions and the post-spawn slot wake) on a null-limit host.
    "start-task": {
      cold: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        auth: COLD_AUTH,
        frame: null,
        settled: null,
        // The final SpawnAgent fence extends the effect lease under its existing owner lock.
        toSettled: b(289, 22),
        due: b(85, 13),
        teardown: NONE,
        total: b(373, 35),
      },
      warm: {
        // Required durable slot-release wake/admission work, pinned to measured checkpoint costs.
        auth: WARM_AUTH,
        frame: null,
        settled: null,
        toSettled: b(282, 21),
        due: b(85, 13),
        teardown: NONE,
        total: b(366, 34),
      },
      replay: {
        auth: WARM_AUTH,
        response: b(9, 0),
        settled: NONE,
        toSettled: b(9, 0),
        due: NONE,
        teardown: NONE,
        total: b(9, 0),
      },
    },
    /**
     * `frame` (the SendInput the tool's post-commit drain sends) lands anywhere
     * inside the tool call; `response` and `total` carry the gates. `retry` returns the indexed invocation receipt without new domain or journal writes.
     */
    // Fresh MCP calls include five pause-authority and five input-readiness
    // probes. Exact retries retain only the five MCP probes; no transaction is added.
    "ask-agent": {
      cold: {
        auth: b(13, 1),
        frame: null,
        response: b(116, 8),
        settled: NONE,
        toSettled: b(116, 8),
        due: b(25, 5),
        teardown: NONE,
        total: b(141, 13),
      },
      warm: {
        auth: b(13, 1),
        frame: null,
        response: b(116, 8),
        settled: NONE,
        toSettled: b(116, 8),
        due: b(25, 5),
        teardown: NONE,
        total: b(141, 13),
      },
      retry: {
        auth: b(13, 1),
        response: b(41, 3),
        settled: NONE,
        toSettled: b(41, 3),
        due: NONE,
        teardown: NONE,
        total: b(41, 3),
      },
    },
    /** As `ask-agent`: `frame` is report-only. */
    assign: {
      cold: {
        auth: b(13, 1),
        frame: null,
        response: b(118, 8),
        settled: NONE,
        toSettled: b(118, 8),
        due: b(25, 5),
        teardown: NONE,
        total: b(143, 13),
      },
      warm: {
        auth: b(13, 1),
        frame: null,
        response: b(118, 8),
        settled: NONE,
        toSettled: b(118, 8),
        due: b(25, 5),
        teardown: NONE,
        total: b(143, 13),
      },
      retry: {
        auth: b(13, 1),
        frame: null,
        response: b(41, 3),
        settled: NONE,
        toSettled: b(41, 3),
        due: b(0, 0),
        teardown: NONE,
        total: b(41, 3),
      },
    },
  },
  // Includes always-on CI demand transfer and the aggregate bootstrap SELECT.
  // Both startup and steady-state empty shapes are independently captured by the harness.
  // Pending-unblock sweep: +2 statements (DB clock and SKIP LOCKED link SELECT).
  // Closed-task orphan sweep: +1 statement (the candidate task SELECT).
  // Includes the account-key-reseal empty claim: 4 statements / 1 transaction / 1 checkout.
  // Runtime connection lease expiry: +1 statement (the expired-connection SELECT).
  // Forge CI parked-head wake sweep (at most every 5s): one autocommit candidate read.
  // Released-Result publication repair and wedged recycle cleanup repair: +1 statement each.
  // Idle schedule tick, GitLab bot change consumer and effect lease recovery polls: 1, 1 and 2
  // autocommit reads, no explicit BEGIN/COMMIT.
  idleSweep: b(176, 39),
  backedOffSweep: bc(66, 0, 66),
  backedOffSweepBackgroundRefresh: bc(69, 0, 69),
  // Exact empty inventory includes the fork-slot admission lease and routed-task auto-start poll.
  idleSweepBackgroundRefresh: b(187, 41),
  restedReviewSettlement: b(206, 1),
};

/* ── scheduler runtime pass (`background-sql-budget.postgres.test.ts`) ── */

/**
 * `idleN1`/`idleN50`: nothing due, 1 and 50 live agents (10 tasks). `vetoedN50`:
 * the N=50 runtime plus, per task, a quota-delayed worker holding an input, an
 * idle-past-TTL worker with a live spawn request and a quiet task dormancy
 * refuses for the first time. `vetoedN1`: the same vetoes for one task
 * (coordinator plus the two vetoed workers). `vetoedWarmN1`/`vetoedWarmN50`: the
 * same seeds after one pass recorded every refusal. The goal is equal cost at
 * N=1 and N=50: probes and SQL vetoes keep a refused item off the per-item path.
 */
export type SchedulerPassFixture =
  | "idleN1"
  | "idleN50"
  | "vetoedN1"
  | "vetoedN50"
  | "vetoedWarmN1"
  | "vetoedWarmN50";
export type SchedulerPassBucket = "claim" | "pass" | "complete" | "settled" | "total";

export const SCHEDULER_PASS_BUDGETS: Record<
  SchedulerPassFixture,
  Record<SchedulerPassBucket, SqlBudget>
> = {
  idleN1: {
    claim: { statements: 5, transactions: 1 },
    pass: { statements: 25, transactions: 2 },
    complete: { statements: 5, transactions: 1 },
    settled: { statements: 0, transactions: 0 },
    total: { statements: 35, transactions: 4 },
  },
  idleN50: {
    claim: { statements: 5, transactions: 1 },
    pass: { statements: 25, transactions: 2 },
    complete: { statements: 5, transactions: 1 },
    settled: { statements: 0, transactions: 0 },
    total: { statements: 35, transactions: 4 },
  },
  vetoedN1: {
    claim: { statements: 5, transactions: 1 },
    pass: { statements: 35, transactions: 3 },
    complete: { statements: 5, transactions: 1 },
    settled: { statements: 0, transactions: 0 },
    total: { statements: 45, transactions: 5 },
  },
  vetoedN50: {
    claim: { statements: 5, transactions: 1 },
    pass: { statements: 35, transactions: 3 },
    complete: { statements: 5, transactions: 1 },
    settled: { statements: 0, transactions: 0 },
    total: { statements: 45, transactions: 5 },
  },
  vetoedWarmN1: {
    claim: { statements: 5, transactions: 1 },
    pass: { statements: 24, transactions: 2 },
    complete: { statements: 5, transactions: 1 },
    settled: { statements: 0, transactions: 0 },
    total: { statements: 34, transactions: 4 },
  },
  vetoedWarmN50: {
    claim: { statements: 5, transactions: 1 },
    pass: { statements: 24, transactions: 2 },
    complete: { statements: 5, transactions: 1 },
    settled: { statements: 0, transactions: 0 },
    total: { statements: 34, transactions: 4 },
  },
};

/**
 * The `pass` bucket split by `runRuntimePass` stage (`<index> <name>`), plus
 * `entry` (the pass fence and connected-runtime read before the first stage).
 * Rollbacks are pinned at 0. Identical across runs.
 */
export const SCHEDULER_PASS_STAGE_BUDGETS: Record<
  SchedulerPassFixture,
  Record<string, SqlBudget>
> = {
  // Every maintenance stage includes one bounded runtime-slot wake transaction,
  // which reads occupancy against the default ceiling on these null-limit hosts.
  idleN1: {
    entry: { statements: 7, transactions: 1 },
    "1 maintenance": { statements: 6, transactions: 1 },
    "2 slot-release+dormancy": { statements: 1, transactions: 0 },
    "3 retry": { statements: 1, transactions: 0 },
    "4 future-deadline": { statements: 2, transactions: 0 },
  },
  idleN50: {
    entry: { statements: 7, transactions: 1 },
    "1 maintenance": { statements: 6, transactions: 1 },
    "2 slot-release+dormancy": { statements: 1, transactions: 0 },
    "3 retry": { statements: 1, transactions: 0 },
    "4 future-deadline": { statements: 2, transactions: 0 },
  },
  vetoedN1: {
    entry: { statements: 7, transactions: 1 },
    "1 maintenance": { statements: 6, transactions: 1 },
    "2 slot-release+dormancy": { statements: 13, transactions: 1 },
    "3 retry": { statements: 1, transactions: 0 },
    "4 future-deadline": { statements: 2, transactions: 0 },
  },
  vetoedN50: {
    entry: { statements: 7, transactions: 1 },
    "1 maintenance": { statements: 6, transactions: 1 },
    "2 slot-release+dormancy": { statements: 13, transactions: 1 },
    "3 retry": { statements: 1, transactions: 0 },
    "4 future-deadline": { statements: 2, transactions: 0 },
  },
  vetoedWarmN1: {
    entry: { statements: 7, transactions: 1 },
    "1 maintenance": { statements: 6, transactions: 1 },
    "2 slot-release+dormancy": { statements: 1, transactions: 0 },
    "3 retry": { statements: 1, transactions: 0 },
    "4 future-deadline": { statements: 2, transactions: 0 },
  },
  vetoedWarmN50: {
    entry: { statements: 7, transactions: 1 },
    "1 maintenance": { statements: 6, transactions: 1 },
    "2 slot-release+dormancy": { statements: 1, transactions: 0 },
    "3 retry": { statements: 1, transactions: 0 },
    "4 future-deadline": { statements: 2, transactions: 0 },
  },
};

/* ── background due jobs to completion (`background-sql-budget.postgres.test.ts`) ── */

/**
 * `retentionGroup1`/`retentionGroup10`/`retentionGroup50`: task-data retention of
 * one archived task and of a closed goal with 9 / 49 archived children, every
 * member due. `run` is the costliest single batch, `total` the drain to completion.
 * `memoryGraphRefresh`: one dirty memory in a 64×8-chunk corpus with a built
 * graph; `run` is the claimed refresh, `total` adds recovery and claim.
 * `memoryGraphRefreshBatch32`: the prod shape. 512×8 chunks in 16 clusters, one
 * memory per cluster re-chunked for 8 clusters; the 8 re-chunked memories are
 * dirty, and the project scan and fresh-chunk reverse set add the sources that
 * lost edges to the re-chunk. Pinned at the measured 224 plus 2 for
 * time-throttled lease renewals (one per 60 s of run time).
 * `effect*`: one socket-free effect produced by its real producer; `run` is that
 * effect's batch (claim, handler, settlement, post-commit work), `total` drains
 * every DB-lane effect it arms. Runtime-lane work it arms is reported only.
 */
export type BackgroundJobFixture =
  | "retentionGroup1"
  | "retentionGroup10"
  | "retentionGroup50"
  | "memoryGraphRefresh"
  | "memoryGraphRefreshBatch32"
  | "effectRuntimeAgentExit"
  | "effectAgentSpawnRequest"
  | "effectGoalResultReview";

export const BACKGROUND_JOB_BUDGETS: Record<
  BackgroundJobFixture,
  { run: SqlBudget; total: SqlBudget }
> = {
  // Only the final deletion root runs the aggregate tail: one cap, one account
  // recheck and one 300s setting. Delete markers collapse 2N counter/marker
  // statements into one root statement. The deletion root also removes goal
  // member approvals, whose RESTRICT FKs must clear before any Result parent.
  // Settlement consumes the late handoff prefix's target sources and admissions.
  // The archive step ends with one bounded prune of expired memory calls and
  // copies none: memory_calls rows outlive their task without an archive copy.
  retentionGroup1: {
    run: { statements: 155, transactions: 4 },
    total: { statements: 159, transactions: 5 },
  },
  retentionGroup10: {
    run: { statements: 228, transactions: 4 },
    total: { statements: 232, transactions: 5 },
  },
  retentionGroup50: {
    run: { statements: 548, transactions: 4 },
    total: { statements: 552, transactions: 5 },
  },
  memoryGraphRefresh: {
    run: { statements: 27, transactions: 4 },
    total: { statements: 34, transactions: 5 },
  },
  memoryGraphRefreshBatch32: {
    run: { statements: 226, transactions: 53 },
    total: { statements: 233, transactions: 54 },
  },
  effectRuntimeAgentExit: {
    run: { statements: 18, transactions: 1 },
    total: { statements: 19, transactions: 1 },
  },
  // Repair ownership includes one advisory pause-applicability checkout before
  // the request owner transactions; the empty poll adds one statement.
  effectAgentSpawnRequest: {
    // Completion's slot wake reads occupancy against the default ceiling (+1).
    run: { statements: 42, transactions: 2 },
    total: { statements: 43, transactions: 2 },
  },
  effectGoalResultReview: {
    run: { statements: 109, transactions: 7 },
    total: { statements: 110, transactions: 7 },
  },
};

/**
 * Pinned slices of one `effect*` run. `effectGoalResultReviewNonDelivery`: the
 * `effectGoalResultReview` run minus the agent-input delivery it triggers.
 */
export const BACKGROUND_JOB_SLICE_BUDGETS = {
  effectGoalResultReviewNonDelivery: { statements: 44, transactions: 2 },
} satisfies Record<string, SqlBudget>;

/* ── N=100 runtime load (`runtime-signal-receipts.postgres.test.ts`) ── */

/**
 * 100 agents across 30 tasks on one runtime at 10ms query latency, pool 20:
 * 600 signal frames at 20/s, 30 chat sends and 15 serialized runtime passes.
 * `perOp` caps the mean statements per operation by label (`chat`, `pass`,
 * `signal:<type>`); `buckets` caps each accounting bucket of the closed window.
 * Concurrent means/p95 follow the guarded calibration in runtime-load-calibration.json.
 * Closed total/checkout/bucket ceilings remain independent of that calibration.
 * Statement ceilings charge gate SELECTs here; their verified one-to-one
 * lock-timeout cap statements are added separately by the load spec.
 * Wall-clock numbers are reported only.
 */
export const RUNTIME_LOAD_N100_BUDGETS: {
  total: { statements: number; checkouts: number };
  perOp: Record<string, number>;
  buckets: Record<string, number>;
} = {
  // Fixed owner work: seven calls per StateChanged and four per chat send.
  // Each chat send also records its delivered framing as one SystemInput insert.
  // Preserve the independent closed-window spread; no extra idle-probe allowance.
  total: { statements: 16079 + 300 * 7 + 30 * 4 + 30, checkouts: 2719 },
  perOp: {
    chat: 46.4399 + 4 + 1,
    pass: 184.3987,
    "signal:AgentStateChanged": 23.7722 + 7,
    "signal:ExternalMcpCall": 9,
    "signal:InputSent": 9.02,
    "signal:WorktreeChanged": 18.15,
  },
  buckets: {
    chat: 2727 + 30,
    pass: 8672,
    "runtime/other": 1585,
    "signal:ActiveAgents": 29,
    // Independent closed bucket; calibration does not relax this ceiling.
    "signal:AgentStateChanged": 7341.69 + 300 * 7,
    "signal:ExternalMcpCall": 945,
    "signal:Handshake": 18,
    "signal:InputSent": 948,
    // Environment/mode calibration covers conditional cursor-flush batches.
    "signal:WorktreeChanged": 1815,
    trailing: 10,
  },
};

/**
 * Exact statements of one N100 runtime-pass claim poll that skipped the wakeup
 * row a signal held: BEGIN, the SKIP LOCKED claim read, the database clock read
 * and COMMIT. Structural, not calibrated: the poll count follows signal timing.
 */
export const RUNTIME_LOAD_N100_CLAIM_POLL_STATEMENTS = 4;

/** Report-only per-owner scheduler demand reference; not regression ceilings.
 * Tuples are [statements, transactions, checkouts]. Settled work is included.
 * Stage attribution can move with asynchronous post-commit work; totals remain closed.
 */
export const SCHEDULER_DEMAND_BASELINE: Readonly<
  Record<
    string,
    {
      total: readonly [number, number, number];
      stages: Readonly<Record<string, readonly [number, number, number]>>;
      preflights: number;
      dispatchCapacityReads: number;
    }
  >
> = {
  runnableN1: {
    total: [512, 26, 182],
    stages: {
      claim: [5, 1, 1],
      pass: [6, 1, 2],
      "pass/1 maintenance": [1, 0, 1],
      "pass/2 slot-release+dormancy": [1, 0, 1],
      "pass/3 claims": [1, 0, 1],
      "pass/4 dispatch": [216, 5, 78],
      "pass/5 retry": [9, 1, 7],
      "pass/6 wake-waiting": [16, 1, 7],
      "pass/7 future-deadline": [12, 0, 12],
      complete: [5, 1, 1],
      "pass/boundary": [148, 10, 49],
      "runtime/other": [92, 6, 22],
    },
    preflights: 3,
    dispatchCapacityReads: 1,
  },
  runnableN50: {
    total: [512, 26, 182],
    stages: {
      claim: [5, 1, 1],
      pass: [6, 1, 2],
      "pass/1 maintenance": [1, 0, 1],
      "pass/2 slot-release+dormancy": [1, 0, 1],
      "pass/3 claims": [1, 0, 1],
      "pass/4 dispatch": [216, 5, 78],
      "pass/5 retry": [11, 1, 9],
      "pass/6 wake-waiting": [20, 1, 11],
      "pass/7 future-deadline": [9, 0, 9],
      complete: [5, 1, 1],
      "pass/boundary": [145, 10, 46],
      "runtime/other": [92, 6, 22],
    },
    preflights: 3,
    dispatchCapacityReads: 1,
  },
  runnableN100: {
    total: [512, 26, 182],
    stages: {
      claim: [5, 1, 1],
      pass: [6, 1, 2],
      "pass/1 maintenance": [1, 0, 1],
      "pass/2 slot-release+dormancy": [1, 0, 1],
      "pass/3 claims": [1, 0, 1],
      "pass/4 dispatch": [216, 5, 78],
      "pass/5 retry": [7, 1, 5],
      "pass/6 wake-waiting": [18, 1, 9],
      "pass/7 future-deadline": [13, 0, 13],
      complete: [5, 1, 1],
      "pass/boundary": [147, 10, 48],
      "runtime/other": [92, 6, 22],
    },
    preflights: 3,
    dispatchCapacityReads: 1,
  },
  claimedStart: {
    total: [463, 24, 168],
    stages: {
      claim: [5, 1, 1],
      pass: [6, 1, 2],
      "pass/1 maintenance": [1, 0, 1],
      "pass/2 slot-release+dormancy": [1, 0, 1],
      "pass/3 claims": [163, 3, 60],
      "pass/4 dispatch": [6, 0, 7],
      "pass/5 retry": [2, 0, 1],
      "pass/6 wake-waiting": [21, 2, 10],
      "pass/7 future-deadline": [9, 0, 9],
      complete: [5, 1, 1],
      "pass/boundary": [152, 10, 53],
      "runtime/other": [92, 6, 22],
    },
    preflights: 3,
    dispatchCapacityReads: 0,
  },
  tenTasksCapacity3: {
    total: [1580, 73, 514],
    stages: {
      claim: [5, 1, 1],
      pass: [6, 1, 2],
      "pass/1 maintenance": [1, 0, 1],
      "pass/2 slot-release+dormancy": [1, 0, 1],
      "pass/3 claims": [1, 0, 1],
      "pass/4 dispatch": [1102, 40, 368],
      "runtime/other": [274, 18, 64],
      "pass/5 retry": [9, 1, 7],
      "pass/6 wake-waiting": [21, 1, 12],
      "pass/7 future-deadline": [10, 0, 10],
      complete: [5, 1, 1],
      "pass/boundary": [145, 10, 46],
    },
    preflights: 9,
    dispatchCapacityReads: 1,
  },
  tenTasksCapacity3ToCapacity: {
    total: [1580, 73, 514],
    stages: {
      "pass1/claim": [5, 1, 1],
      "pass1/pass": [6, 1, 2],
      "pass1/pass/1 maintenance": [1, 0, 1],
      "pass1/pass/2 slot-release+dormancy": [1, 0, 1],
      "pass1/pass/3 claims": [1, 0, 1],
      "pass1/pass/4 dispatch": [1102, 40, 368],
      "pass1/runtime/other": [274, 18, 64],
      "pass1/pass/5 retry": [9, 1, 7],
      "pass1/pass/6 wake-waiting": [21, 1, 12],
      "pass1/pass/7 future-deadline": [10, 0, 10],
      "pass1/complete": [5, 1, 1],
      "pass1/pass/boundary": [145, 10, 46],
    },
    preflights: 9,
    dispatchCapacityReads: 1,
  },
  approvedRelease: {
    total: [168, 10, 42],
    stages: {
      claim: [5, 1, 1],
      pass: [6, 1, 2],
      "pass/1 maintenance": [1, 0, 1],
      "pass/2 slot-release+dormancy": [1, 0, 1],
      "pass/3 claims": [1, 0, 1],
      "pass/4 dispatch": [135, 6, 30],
      "pass/5 retry": [1, 0, 1],
      "pass/6 wake-waiting": [10, 1, 1],
      "pass/7 future-deadline": [3, 0, 3],
      complete: [5, 1, 1],
    },
    preflights: 0,
    dispatchCapacityReads: 1,
  },
  distinctRuntimeRefusals10: {
    total: [78, 5, 55],
    stages: {
      claim: [5, 1, 1],
      pass: [6, 1, 2],
      "pass/1 maintenance": [1, 0, 1],
      "pass/2 slot-release+dormancy": [1, 0, 1],
      "pass/3 claims": [1, 0, 1],
      "pass/4 dispatch": [45, 1, 43],
      "pass/5 retry": [1, 0, 1],
      "pass/6 wake-waiting": [10, 1, 1],
      "pass/7 future-deadline": [3, 0, 3],
      complete: [5, 1, 1],
    },
    preflights: 0,
    dispatchCapacityReads: 11,
  },
  claimedRowBackstop: {
    total: [38, 4, 17],
    stages: {
      claim: [5, 1, 1],
      pass: [6, 1, 2],
      "pass/1 maintenance": [4, 0, 4],
      "pass/2 slot-release+dormancy": [1, 0, 1],
      "pass/3 claims": [1, 0, 1],
      "pass/4 dispatch": [2, 0, 2],
      "pass/5 retry": [1, 0, 1],
      "pass/6 wake-waiting": [10, 1, 1],
      "pass/7 future-deadline": [3, 0, 3],
      complete: [5, 1, 1],
    },
    preflights: 1,
    dispatchCapacityReads: 0,
  },
  mixedDrain49: {
    total: [160, 6, 119],
    stages: {
      claim: [5, 1, 1],
      pass: [6, 1, 2],
      "pass/1 maintenance": [127, 2, 106],
      "pass/2 slot-release+dormancy": [1, 0, 1],
      "pass/3 claims": [1, 0, 1],
      "pass/4 dispatch": [2, 0, 2],
      "pass/5 retry": [1, 0, 1],
      "pass/6 wake-waiting": [9, 1, 1],
      "pass/7 future-deadline": [3, 0, 3],
      complete: [5, 1, 1],
    },
    preflights: 50,
    dispatchCapacityReads: 0,
  },
  mixedDrain99: {
    total: [260, 6, 219],
    stages: {
      claim: [5, 1, 1],
      pass: [6, 1, 2],
      "pass/1 maintenance": [227, 2, 206],
      "pass/2 slot-release+dormancy": [1, 0, 1],
      "pass/3 claims": [1, 0, 1],
      "pass/4 dispatch": [2, 0, 2],
      "pass/5 retry": [1, 0, 1],
      "pass/6 wake-waiting": [9, 1, 1],
      "pass/7 future-deadline": [3, 0, 3],
      complete: [5, 1, 1],
    },
    preflights: 100,
    dispatchCapacityReads: 0,
  },
  overlappingDrains: {
    total: [41, 4, 20],
    stages: {
      claim: [5, 1, 1],
      pass: [6, 1, 2],
      "pass/1 maintenance": [7, 0, 7],
      "pass/2 slot-release+dormancy": [1, 0, 1],
      "pass/3 claims": [1, 0, 1],
      "pass/4 dispatch": [2, 0, 2],
      "pass/5 retry": [1, 0, 1],
      "pass/6 wake-waiting": [10, 1, 1],
      "pass/7 future-deadline": [3, 0, 3],
      complete: [5, 1, 1],
    },
    preflights: 2,
    dispatchCapacityReads: 0,
  },
};

/** Approved demand gates; tuples are statements / BEGINs / checkouts.
 * Settled and follow-up work is included. Small headroom never exceeds the
 * approved ceilings. The owner assigns the 450/150 existing-claim target to C9b.
 */
export const SCHEDULER_DEMAND_BUDGETS: Readonly<
  Record<
    string,
    {
      total: readonly [number, number, number];
      stage?: { name: string; counts: readonly [number, number, number] };
    }
  >
> = {
  runnableN1: { total: [490, 26, 169], stage: { name: "pass/4 dispatch", counts: [196, 5, 65] } },
  runnableN50: { total: [490, 26, 169], stage: { name: "pass/4 dispatch", counts: [196, 5, 65] } },
  runnableN100: { total: [490, 26, 169], stage: { name: "pass/4 dispatch", counts: [196, 5, 65] } },
  claimedStart: { total: [450, 24, 160], stage: { name: "pass/3 claims", counts: [150, 3, 54] } },
  tenTasksCapacity3: {
    total: [1414, 70, 465],
    stage: { name: "pass/4 dispatch", counts: [964, 40, 323] },
  },
  tenTasksCapacity3ToCapacity: { total: [1414, 70, 465] },
  approvedRelease: {
    total: [155, 10, 37],
    stage: { name: "pass/4 dispatch", counts: [124, 6, 26] },
  },
  distinctRuntimeRefusals10: {
    total: [48, 5, 26],
    stage: { name: "pass/4 dispatch", counts: [17, 1, 15] },
  },
  // Mixed drains include two fenced input transactions and one bounded
  // runtime-slot wake transaction; totals retain their independent ceiling.
  mixedDrain49: { total: [63, 6, 20], stage: { name: "pass/1 maintenance", counts: [40, 3, 9] } },
  mixedDrain99: { total: [63, 6, 20], stage: { name: "pass/1 maintenance", counts: [40, 3, 9] } },
  overlappingDrains: {
    total: [38, 4, 18],
    stage: { name: "pass/1 maintenance", counts: [10, 1, 6] },
  },
  claimedRowBackstop: { total: [37, 4, 17] },
};

/** Additional closed demand ceilings; pass metrics share the reconciled N100 calibration. */
export const SCHEDULER_DEMAND_LOAD_BUDGETS = {
  statements: 18732,
  checkouts: 3200,
  // Statement mean/p95 exclude separately verified gate caps, admission JIT SETs
  // and the pass's per-recipient pending-input stages.
  pass: {
    mean: 184.3987,
    // Advisory FIFO wake plus one fresh in-root pause read per known task owner.
    // Keep the calibrated arrival spread; no additional probe or arrival variance.
    p95: 646 + 30,
    transactions: 11.7019,
    checkouts: 51.1782,
  },
  /**
   * Diagnostic references. With 15 passes a p95 is the costliest single pass,
   * and its transaction and checkout counts follow how wall-clock arrival groups
   * stage-2 long-idle candidates: runs with equal total transactions have
   * peaked at 34 and at 47. `SCHEDULER_PASS_WITNESS_BUDGETS` gates pass cost deterministically.
   */
  diagnostics: { passCheckoutP95: 105, passTransactionP95: 37 },
};

/**
 * Exact quiesced `runPass()` windows after the N100 load: requestDispatch, claim,
 * `runRuntimePass`, completeWakeup and settled background work, as
 * statements/checkouts. The wave holds three refused long-idle candidates; its
 * base is the settled pass plus the candidate scan and deadline reads.
 */
export const SCHEDULER_PASS_WITNESS_BUDGETS = {
  // The maintenance probe and advisory slot wake share one checkout.
  // +1 per physical transaction: transaction-local JIT disable at runtime-lock admission.
  // No normal deadline remains when only service inventory is due: completion
  // deletes the wakeup without the deadline-update clock read.
  settled: { statements: 57, checkouts: 41 },
  waveBase: { statements: 60, checkouts: 43 },
  candidates: {
    threeIdleWorkers: { statements: 23, checkouts: 2 },
    twoIdleWorkers: { statements: 22, checkouts: 2 },
    coordinatorNotIdle: { statements: 17, checkouts: 2 },
  },
  wave: { statements: 122, checkouts: 49 },
};

/** Measured C9 checkout maxima, including committed publication and dispatch work; no slack. */
// Includes measured required durable slot-release wake/admission checkouts.
export const PRODUCT_CHECKOUT_BUDGETS: Partial<
  Record<
    ProductFlow,
    Partial<Record<ProductRun, { toSettled: number; due: number; total: number }>>
  >
> = {
  "goalie-accept": {
    // The child transition's socket-free claim, publication and settlement own these checkouts.
    cold: { toSettled: 67, due: 50, total: 148 },
    warm: { toSettled: 67, due: 50, total: 148 },
    replay: { toSettled: 26, due: 0, total: 26 },
  },
  "ask-agent": {
    cold: { toSettled: 18, due: 8, total: 26 },
    warm: { toSettled: 18, due: 8, total: 26 },
    retry: { toSettled: 11, due: 0, total: 11 },
  },
  assign: {
    cold: { toSettled: 19, due: 8, total: 27 },
    warm: { toSettled: 19, due: 8, total: 27 },
    retry: { toSettled: 11, due: 0, total: 11 },
  },
  "approve-plan": {
    cold: { toSettled: 19, due: 10, total: 29 },
    warm: { toSettled: 17, due: 10, total: 27 },
    replay: { toSettled: 6, due: 0, total: 6 },
  },
  "answer-question": {
    cold: { toSettled: 21, due: 8, total: 29 },
    warm: { toSettled: 19, due: 8, total: 27 },
    replay: { toSettled: 6, due: 0, total: 6 },
  },
  "start-task": {
    // MCP delivery's reachability precheck and fenced send add two checkouts.
    cold: { toSettled: 66, due: 29, total: 95 },
    warm: { toSettled: 64, due: 29, total: 93 },
    replay: { toSettled: 8, due: 0, total: 8 },
  },
};
