import type { JsonValue } from "@/lib/json-value";
import { UNCOVER_WRITE_OPS } from "@/lib/uncover-types";
import { isAgentLifecycleEventPayload, isTaskLifecycleEventPayload } from "@/lib/lifecycle-events";
import { takeOverTerminalMemoryRepairCycle } from "./memory/terminal-repair-owner";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  enqueueTaskTelemetryPublication,
  withTaskEventPublication,
} from "./task-telemetry-publication";
import type { AppDb } from "@/server/db/client";
import { dbCauseSuffix } from "@/server/db/error";
import type { EventPayloadJson } from "@/server/db/json-types";
import { agents, events, tasks, type EventSource } from "@/server/db/schema";
import type { TaskSlice } from "@/server/engine/task-views";
import {
  entitySourcesForPublication,
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutationWithoutPreImage,
  publishTaskEntitySources,
  type UserSignalTemplate,
} from "@/server/engine/user-signals";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import {
  collectPostcommitPublication,
  collectTaskEntitySources,
  hasDispatchCollection,
} from "@/server/scheduler/dispatch-collection";
import { recordBrowserCommandAdmission } from "@/server/task-state/browser-command-context";
import {
  registerOwnerEvent,
  registerOwnerEventText,
  type OwnerContext,
} from "@/server/task-state/owner-context";
import { hasTaskCreationPublication } from "@/server/task-state/creation-publication";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import {
  deferPublication,
  hasCommitCollector,
} from "@/server/task-state/effects/deferred-dispatch";
import { browserPublications } from "@/server/replica/browser";
import { isJournalOnlyTaskEvent, isUiHiddenJournalEvent } from "@/server/ui/event-wire";
import { publishUiTaskEvent, publishUiTaskEventInTransaction } from "@/server/ui/hub";
import { and, eq } from "drizzle-orm";
import { monotonicFactory } from "ulid";
import { taskEventIdSql } from "./event-id";
import { publishTaskUsage } from "./user-signals";

/** Transaction handle — `insertTaskEventRow` is callable from inside one. */
type EventTx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

// Seed-only local ids (see `mintTaskEventId`). Live writes mint in the
// database through `taskEventIdSql`; non-ULID labels never enter this column.
const nextEventId = monotonicFactory();

// ---------------------------------------------------------------------------
// Signal mapping (exhaustive over EventPayloadJson)
// ---------------------------------------------------------------------------

/**
 * Lifecycle facts that can change a project's list envelopes (source presence,
 * done count/rows, goal backlog, search grouping). Every other lifecycle fact
 * reaches the sidebar through the task entity frame alone.
 */
const TASK_LIST_LIFECYCLE_TYPES: ReadonlySet<string> = new Set([
  "TaskCreated",
  "TaskPlanningStarted",
  "PlanSubmitted",
  "GoalChildCancellationRecorded",
  "TaskCompleted",
  "TaskCancelled",
  "TaskFailed",
  "TaskReopened",
]);

export function eventToUserSignals(payload: EventPayloadJson): UserSignalTemplate[] {
  if (isTaskLifecycleEventPayload(payload)) {
    return TASK_LIST_LIFECYCLE_TYPES.has(payload.type)
      ? [{ tag: "taskStateChanged" }, { tag: "taskListChanged" }, { tag: "taskChanged" }]
      : [{ tag: "taskStateChanged" }, { tag: "taskChanged" }];
  }
  if (isAgentLifecycleEventPayload(payload)) {
    return [{ tag: "agentChanged" }, { tag: "taskChanged" }];
  }
  switch (payload.type) {
    case "AdapterCatalogUpdated":
      return [];
    case "TaskStateTransition":
      return [{ tag: "taskStateChanged" }];

    // Control events that change task list + task
    case "UserCreateTask":
    case "UserUpdateTaskStatus":
    case "SystemAutoReview":
      return [{ tag: "taskListChanged" }, { tag: "taskChanged" }];

    // Webhook events: PR terminal events can close the task; check and
    // mergeability updates only change the task itself.
    case "WebhookPrMerged":
    case "WebhookPrClosed":
      return [{ tag: "taskListChanged" }, { tag: "taskChanged" }];
    case "WebhookCheckCompleted":
    case "WebhookMergeConflict":
    case "WebhookMergeabilityChanged":
      return [{ tag: "taskChanged" }];

    // Plan approval/rejection
    case "UserApprovePlan":
    case "UserRejectPlan":
      return [{ tag: "planChanged" }, { tag: "taskChanged" }];

    // Comments sent to the coordinator with no verdict attached. No plan moved,
    // so no `planChanged` — only the transcript gains a row.
    case "UserPlanComments":
    case "UserWireframeComments":
    case "UserDiffComments":
    case "UserDocumentDiffComments":
      return [{ tag: "taskChanged" }];

    // User chat
    case "UserChat":
      return [{ tag: "taskChanged" }];

    // User cancelled a pending UserChat — bubble disappears from transcript.
    case "UserChatCancelled":
    case "UserChatDeliveryFailed":
    case "UserChatRouted":
    case "UserChatDeliveryRetried":
    case "UserChatRouteRetried":
    case "UserChatRouteFailed":
    case "UserChatAttemptDelivered":
    case "UserResultDecision":
      return [{ tag: "taskChanged" }];

    // Conversation reset
    case "ConversationReset":
      return [{ tag: "taskChanged" }];

    // Runtime disconnect
    case "RuntimeDisconnected":
      return [{ tag: "agentChanged" }, { tag: "taskChanged" }];

    // Agent lifecycle / dreaming / respawn
    case "StopAllAgents":
    case "StopAgent":
    case "AgentDreamingStarted":
    case "AutoRespawnRefused":
    case "UserRespawnAgent":
    case "UserDormantWakeRequested":
      return [{ tag: "agentChanged" }, { tag: "taskChanged" }];

    // Artifact created
    case "ArtifactCreated":
      return [{ tag: "taskChanged" }];

    // API-task result posted — refresh the transcript + task (summary field)
    case "TaskAutomaticDeliverySkipped":
    case "TaskPullRequestNotAttached":
    case "TaskResultChannelLost":
    case "TaskChannelDeliveryFailed":
    case "IntegrationDeliveryFailed":
    case "TaskChannelClosed":
    case "TaskSummaryPosted":
      return [{ tag: "taskChanged" }];

    // Result attempt submitted — the transcript's submission card. The
    // `results` slice refresh rides the submission's own post-commit publish;
    // this signal advances the chat.
    case "ResultAttemptSubmitted":
      return [{ tag: "taskChanged" }];

    // Document created/edited by an agent — surfaces as a transcript row. No
    // extra slice: there is no `documents` snapshot slice until the UI wave.
    case "DocumentUpdated":
      return [{ tag: "taskChanged" }];

    // System input delivery record
    case "SystemInput":
    case "SystemInputSuppressed":
      return [{ tag: "taskChanged" }];

    case "UncoverRetracted":
      return [];

    // Folded by the survey panel from the event stream; no task mutation.
    case "FeedbackResolved":
      return [];

    // The parent receives the transcript event on /ws/ui; it owns no task mutation.
    case "ChildTaskTransition":
      return [];

    case "GoalFindingsDelivered":
      return [{ tag: "taskChanged" }];

    // Auto-push failure surfaced to chat as an error row
    case "SystemPushFailed":
      return [{ tag: "taskChanged" }];

    // Terminal external failures surfaced to chat as error rows
    case "SystemPublicationFailed":
    case "SystemExternalFailed":
      return [{ tag: "taskChanged" }];

    // The runtime started a repository's pre-push hook before a push
    case "PrePushHookStarted":
      return [{ tag: "taskChanged" }];

    // Custom MCP observations surface as chat transcript rows.
    case "ExternalMcpCall":
    case "McpStdioExited":
      return [{ tag: "taskChanged" }];

    // Internal outbox projection; the todo writer publishes its own signal.
    case "UserQuestionDecisionAdmitted":
    case "UserSpawnCoordinator":
    case "ResultAcceptanceRefusalRecorded":
    case "TaskExecutionCommandAccepted":
    case "GoalBaseProvisionIntent":
      return [];

    // Validation passes — refresh the validations slice (plan panel + buttons)
    case "ValidationStarted":
    case "ValidationCompleted":
    case "ValidationErrored":
    case "ValidationCancelled":
      return [{ tag: "validationChanged" }, { tag: "taskChanged" }];

    // Runtime signals — agent lifecycle
    case "AgentSpawned":
    case "AgentStateChanged":
    case "AgentExited":
    case "SpawnFailed":
    case "HeartbeatTimeout":
    case "AgentInactivityObserved":
    case "CommitDetected":
      return [{ tag: "agentChanged" }, { tag: "taskChanged" }];

    // MCP tool call — branch on entityRef
    case "McpToolCall": {
      const ref = payload.entityRef;
      if (!ref) return [{ tag: "taskChanged" }];
      switch (ref.kind) {
        case "todo":
          return [{ tag: "todoChanged" }, { tag: "taskChanged" }];
        case "plan":
          return [{ tag: "planChanged" }, { tag: "taskChanged" }];
        case "validation":
          return [{ tag: "validationChanged" }, { tag: "taskChanged" }];
        case "memory":
        case "document":
        case "wireframe":
          return [{ tag: "taskChanged" }];
        case "task":
          return payload.taskListPublication === "committed_creation"
            ? [{ tag: "taskChanged" }]
            : [{ tag: "taskListChanged" }, { tag: "taskChanged" }];
        case "workflow":
        case "role":
          return [{ tag: "taskChanged" }];
      }
      // Inner exhaustiveness guard — catches new EntityRefJson.kind variants at compile time
      const _refEx: never = ref;
      void _refEx;
      return [];
    }

    // Dev server lifecycle — refresh agent row so UI sees devServerUrl
    case "DevServerStarted":
    case "DevServerStopped":
    case "DevServerFailed":
      return [{ tag: "agentChanged" }, { tag: "taskChanged" }];

    // AgentArtifact signal itself is denylist — the handler emits a separate
    // ArtifactCreated control event which carries the UI notification.
    case "AgentArtifact":
    case "WireframePresented":
      return [];

    // No-signal denylist
    case "AgentMessage":
    case "McpCredentialsStale":
    case "AgentResponseDelta":
    case "SubagentMessage":
    case "TokenUsage":
    case "ContextLength":
    case "AgentArtifactFailed":
    case "SpawnProgress":
    case "PtyOutput":
    case "Handshake":
    case "ActiveAgents":
    case "RuntimeDraining":
    case "SessionStarted":
    case "SessionResumable":
    case "InputSent":
    case "InputDeliveryDropped":
    case "FeedbackRequested":
    case "WorktreeChanged":
    case "AuthRequired":
    case "AuthComplete":
    case "AuthFailed":
    case "ClaudeUsageReport":
    case "CodexUsageReport":
    case "PlaywrightSessionsChanged":
    case "BranchStatus":
    case "ForkContextCaptured":
    case "ForkContextFailed":
    case "GitPushFinished":
    case "GitPushCredentialRenewalRequested":
    case "GitPushSshPermissionRequested":
    case "RepoFetchDue":
    case "TaskDocumentAttachmentChanged":
    case "DocumentMutationOutcome":
    case "ResultDocumentApplicationStarted":
    case "GoalDocumentProposalStaged":
    case "GoalDocumentPublicationRepairOpened":
    case "GoalDocumentPublicationRepairSettled":
    case "ResultDocumentProposalApplied":
    case "ResultDocumentProposalConflict":
    case "ResultDocumentRepairOpened":
      return [];
  }

  // Exhaustiveness guard
  const _ex: never = payload;
  void _ex;
  return [];
}

function isUncoverWrite(payload: EventPayloadJson): boolean {
  return (
    payload.type === "McpToolCall" && UNCOVER_WRITE_OPS.some((op) => op === payload.uncover?.op)
  );
}

/**
 * Snapshot slices changed directly by an event, in addition to its coarse
 * `eventToUserSignals` tags. These slices are keyed off the specific event type.
 * `publishInsertedTaskEvent` supplies the source declaration when an event also
 * changes another query, such as validation's artifact reads.
 */
export function eventToExtraSlices(payload: EventPayloadJson): TaskSlice[] {
  if (isTaskLifecycleEventPayload(payload) || isAgentLifecycleEventPayload(payload)) return [];
  switch (payload.type) {
    case "UncoverRetracted":
      return ["uncover"];
    case "McpToolCall":
      return isUncoverWrite(payload) ? ["uncover"] : [];
    case "ArtifactCreated":
      return ["artifacts"];
      return [];
    case "WebhookCheckCompleted":
      // mutates the PR artifact's `ci_<name>` refData → refresh the CI dot
      return ["artifacts"];
    case "WebhookPrMerged":
    case "WebhookPrClosed":
      return ["prStatuses"];
    case "ContextLength":
      // The context row and the compaction count beside it are read from this
      // event by `loadLatestContextLengths`, and no client component folds the
      // raw event into its cache. Without this the sidebar refreshes only when
      // something ELSE moves an agent column — which a count-only frame, the
      // whole point of which is that no token update accompanies it, does not.
      return ["usage"];
    case "RuntimeDisconnected":
      return ["runtime"];
    case "ResultAttemptSubmitted":
      // The submission card IS the Result moving. This event publishes first,
      // and its frame is what consumes the entity's one version bump; naming
      // no slice there leaves the explicit `results` publication that follows
      // it in `commitResultSubmission` with nothing to advance, so it ships
      // nothing. The browser then keeps the previous attempt in both Result
      // reads — `task.resultSlice` and `project.getResultView` — and a reader
      // who opens the new attempt's card lands on the old one.
      return ["results"];
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Event append
// ---------------------------------------------------------------------------

// Postgres jsonb cannot store NUL (U+0000) bytes. Strip them recursively from
// any string in the payload before insert. Returns the same reference when
// nothing changed so the common case is allocation-free.
export function stripNullBytes(value: JsonValue): JsonValue {
  if (typeof value === "string") {
    return value.includes("\u0000") ? value.replace(/\u0000/g, "") : value;
  }
  if (Array.isArray(value)) {
    const out: JsonValue[] = [];
    let changed = false;
    for (const item of value) {
      const s = stripNullBytes(item);
      if (s !== item) changed = true;
      out.push(s);
    }
    return changed ? out : value;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    let changed = false;
    for (const [k, v] of Object.entries(value)) {
      const s = stripNullBytes(v);
      if (s !== v) changed = true;
      out[k] = s;
    }
    return changed ? out : value;
  }
  return value;
}

/**
 * The row write ALONE — no UI publish, no signal fan-out.
 *
 * Exists so a caller can write an event INSIDE a transaction: the publish path
 * pushes to live viewers and stamps `tasks.updatedAt`, and doing either before
 * the transaction commits announces a row that a rollback would take back. The
 * in-transaction caller publishes once, after commit.
 */
export interface InsertTaskEventRowOptions {
  taskId: string;
  agentId: number | null;
  channelId?: string | null;
  eventType: string;
  source: EventSource;
  payload: EventPayloadJson;
  /** The caller retains publication when its post-commit tail has an exact session fence. */
  publication?: "caller";
  /** Owner context of the caller's transaction (held task lock, repair facts). */
  owners?: OwnerContext;
}

/** UserChat admission holds the task row; a held lock in the caller's context needs no SQL. */
async function lockUserChatTask(db: EventTx, opts: InsertTaskEventRowOptions): Promise<void> {
  if (opts.owners?.held(db, "task", opts.taskId, { lock: "no_key_update", fields: ["id"] })) return;
  await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, opts.taskId)).for(TASK_ROW_LOCK);
}

/** Admitted user chat takes over a repair-only cycle; the post-lock facts say when there is one. */
async function takeOverRepairForUserChat(
  db: EventTx,
  opts: InsertTaskEventRowOptions,
): Promise<void> {
  const facts = opts.owners?.held(db, "taskFacts", opts.taskId, {
    lock: "none",
    fields: ["repairPending"],
  });
  if (facts && !facts.repairPending) return;
  await takeOverTerminalMemoryRepairCycle(db, opts.taskId);
  opts.owners?.patch(db, "taskFacts", opts.taskId, { repairPending: false });
}

function registerInsertedEvent(db: AppDb | EventTx, row: typeof events.$inferSelect): void {
  registerOwnerEvent(db, row.id, row.taskId, row.eventType);
  const payload = row.payload;
  if ("text" in payload && typeof payload.text === "string")
    registerOwnerEventText(db, row.id, payload.text);
}

export async function insertTaskEventRow(
  db: AppDb | EventTx,
  opts: InsertTaskEventRowOptions,
): Promise<typeof events.$inferSelect | undefined> {
  if (opts.eventType === "UserChat") {
    // Root inserts retain caller-owned publication across the internal admission transaction.
    if ("$client" in db)
      return db.transaction((tx) =>
        insertTaskEventRow(tx, { ...opts, owners: undefined, publication: "caller" }),
      );
    await lockUserChatTask(db, opts);
  }
  const safePayload = stripNullBytes(opts.payload) as EventPayloadJson;
  const rows = await db
    .insert(events)
    .values({
      id: taskEventIdSql(opts.taskId),
      taskId: opts.taskId,
      agentId: opts.agentId,
      channelId: opts.channelId ?? null,
      eventType: opts.eventType,
      source: opts.source,
      payload: safePayload,
    })
    .returning();
  const row = rows[0];
  if (row && opts.eventType === "UserChat") await takeOverRepairForUserChat(db as EventTx, opts);
  if (row) registerInsertedEvent(db, row);
  if (row && opts.publication !== "caller") registerAutomaticTaskEventPublication(db, row);
  return row;
}

export type InsertTaskEventRowIfAbsentResult =
  | { inserted: true; row: typeof events.$inferSelect }
  | { inserted: false; row: null };

/**
 * Insert an event once per task-scoped dedupe key without letting the key leak
 * into the globally ordered event id. Automatically published rows in collecting transactions
 * publish in insertion order after the outer commit. Root inserts remain unpublished.
 */
export async function insertTaskEventRowIfAbsent(
  db: AppDb | EventTx,
  opts: InsertTaskEventRowOptions & { dedupeKey: string },
): Promise<InsertTaskEventRowIfAbsentResult> {
  if (opts.eventType === "UserChat") {
    // Root inserts retain caller-owned publication across the internal admission transaction.
    if ("$client" in db)
      return db.transaction((tx) =>
        insertTaskEventRowIfAbsent(tx, { ...opts, owners: undefined, publication: "caller" }),
      );
    await lockUserChatTask(db, opts);
  }
  const safePayload = stripNullBytes(opts.payload) as EventPayloadJson;
  const rows = await db
    .insert(events)
    .values({
      id: taskEventIdSql(opts.taskId),
      taskId: opts.taskId,
      agentId: opts.agentId,
      channelId: opts.channelId ?? null,
      eventType: opts.eventType,
      source: opts.source,
      payload: safePayload,
      dedupeKey: opts.dedupeKey,
    })
    .onConflictDoNothing({ target: [events.taskId, events.dedupeKey] })
    .returning();
  const row = rows[0];
  if (row && opts.eventType === "UserChat") await takeOverRepairForUserChat(db as EventTx, opts);
  if (row) registerInsertedEvent(db, row);
  if (row && opts.publication !== "caller") registerAutomaticTaskEventPublication(db, row);
  if (row && row.payload.type !== "McpStdioExited" && "command" in row.payload)
    recordBrowserCommandAdmission(row.payload.command);
  return row ? { inserted: true, row } : { inserted: false, row: null };
}

/**
 * `insertTaskEventRowIfAbsent` for many rows in one statement. Ids of one task
 * follow input order (see `taskEventIdSql`); each inserted row is registered like a single insert. Not
 * for `UserChat`, whose admission locks the task per row.
 */
export async function insertTaskEventRowsIfAbsent(
  db: EventTx,
  rows: readonly (Omit<InsertTaskEventRowOptions, "owners" | "publication"> & {
    dedupeKey: string;
  })[],
): Promise<(typeof events.$inferSelect)[]> {
  if (rows.length === 0) return [];
  if (rows.some((row) => row.eventType === "UserChat"))
    throw new Error("UserChat events are admitted one at a time");
  const inserted = await db
    .insert(events)
    .values(
      rows.map((row) => ({
        id: taskEventIdSql(row.taskId),
        taskId: row.taskId,
        agentId: row.agentId,
        channelId: row.channelId ?? null,
        eventType: row.eventType,
        source: row.source,
        payload: stripNullBytes(row.payload) as EventPayloadJson,
        dedupeKey: row.dedupeKey,
      })),
    )
    .onConflictDoNothing({ target: [events.taskId, events.dedupeKey] })
    .returning();
  inserted.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const row of inserted) {
    registerInsertedEvent(db, row);
    registerAutomaticTaskEventPublication(db, row);
  }
  return inserted;
}

/**
 * `insertTaskEventRow` for many rows in one statement. Ids of one task follow
 * input order (see `taskEventIdSql`); each row is registered and drawn for publication like a single
 * insert. Not for `UserChat`, whose admission locks the task per row.
 */
export async function insertTaskEventRows(
  db: EventTx,
  rows: readonly Omit<InsertTaskEventRowOptions, "owners" | "publication">[],
): Promise<(typeof events.$inferSelect)[]> {
  if (rows.length === 0) return [];
  if (rows.some((row) => row.eventType === "UserChat"))
    throw new Error("UserChat events are admitted one at a time");
  const inserted = await db
    .insert(events)
    .values(
      rows.map((row) => ({
        id: taskEventIdSql(row.taskId),
        taskId: row.taskId,
        agentId: row.agentId,
        channelId: row.channelId ?? null,
        eventType: row.eventType,
        source: row.source,
        payload: stripNullBytes(row.payload) as EventPayloadJson,
      })),
    )
    .returning();
  inserted.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const row of inserted) {
    registerInsertedEvent(db, row);
    registerAutomaticTaskEventPublication(db, row);
  }
  return inserted;
}

/**
 * App-clock id for SEED paths only (dev seed, e2e fixtures), which need an
 * event's id before the row is written and write a history no client is
 * watching yet. Mint in the order the rows will be inserted. Production writes
 * use `taskEventIdSql`, whose DB-clock ids the resume horizon relies on.
 */
export function mintTaskEventId(): string {
  return nextEventId();
}

/**
 * Bulk row writes with NO publish and NO signal fan-out, for seeding a history
 * that no client is watching yet (the e2e transcript-perf fixture writes ~1000
 * rows in one request).
 *
 * `appendTaskEvent` is the wrong primitive at that size: it awaits
 * `publishInsertedTaskEvent` per row, and a `UserChat` alone signals
 * `taskChanged`, so a thousand events become a thousand single-row inserts plus
 * a thousand publishes inside one request. Ids still come from the module's
 * `monotonicFactory` (via `mintTaskEventId`), so the rows stay in insertion
 * order under the global lexicographic replay cursor.
 */
export async function insertTaskEventRowsUnpublished(
  db: AppDb,
  rows: {
    /** Must come from `mintTaskEventId()` — see its docs. */
    id: string;
    taskId: string;
    agentId: number | null;
    eventType: string;
    source: EventSource;
    payload: EventPayloadJson;
    createdAt: Date;
  }[],
  chunkSize = 200,
): Promise<number> {
  const values = rows.map((row) => ({
    id: row.id,
    taskId: row.taskId,
    agentId: row.agentId,
    eventType: row.eventType,
    source: row.source,
    payload: stripNullBytes(row.payload) as EventPayloadJson,
    createdAt: row.createdAt,
  }));
  for (let i = 0; i < values.length; i += chunkSize) {
    await db.insert(events).values(values.slice(i, i + chunkSize));
  }
  return values.length;
}

export async function appendTaskEvent(
  db: AppDb,
  opts: {
    taskId: string;
    agentId: number | null;
    channelId?: string | null;
    eventType: string;
    source: EventSource;
    payload: EventPayloadJson;
  },
): Promise<typeof events.$inferSelect | undefined> {
  // Uncover activity reads the journal itself. Allocate the slice's version
  // in the same commit as its new row, before compatibility publication runs.
  if (opts.source === "agent" && isUncoverWrite(opts.payload)) {
    const taskIds = [opts.taskId];
    const boundary = productionTaskEntityMutationBoundary("$client" in db ? db : undefined);
    const mutate = (tx: EventTx) =>
      boundary.mutateBatchInTransaction(tx, taskIds, async (tx) => {
        const row = await insertTaskEventRow(tx, opts);
        return {
          value: row,
          targets: row ? [{ taskId: row.taskId, sources: ["journal.uncover"] }] : [],
        };
      });
    if ("$client" in db) return boundary.settle(db.transaction(mutate), taskIds);
    return (await mutate(db)).value;
  }
  // Outside every collector the row and its publication share one root
  // commit, whose publication group commits its recovery marker with the row.
  if ("$client" in db && !hasCommitCollector() && browserPublications().enabled) {
    let uncollected: typeof events.$inferSelect | undefined;
    const inserted = await db.transaction(async (tx) => {
      const row = await insertTaskEventRow(tx, opts);
      if (row && hasDispatchCollection(tx)) await collectTaskEventPublication(tx, row);
      else uncollected = row;
      return row;
    });
    if (uncollected) await publishInsertedTaskEvent(db, uncollected);
    return inserted;
  }
  const row = await insertTaskEventRow(db, opts);
  if (row) await publishInsertedTaskEvent(db, row);
  return row;
}

type AgentStateChangedPayload = Extract<EventPayloadJson, { type: "AgentStateChanged" }>;

/** Persist one immutable legacy agent state boundary. */
export async function appendAgentStateEvent(
  db: AppDb,
  opts: {
    taskId: string;
    agentId: number;
    source: EventSource;
    payload: AgentStateChangedPayload;
  },
): Promise<typeof events.$inferSelect | undefined> {
  let inserted: typeof events.$inferSelect | undefined;

  await db.transaction(async (tx) => {
    const lockedAgent = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, opts.agentId), eq(agents.taskId, opts.taskId)))
      .for("update")
      .limit(1);
    if (!lockedAgent[0]) return;

    inserted = await insertTaskEventRow(tx, {
      taskId: opts.taskId,
      agentId: opts.agentId,
      eventType: "AgentStateChanged",
      source: opts.source,
      payload: opts.payload,
    });
  });

  if (inserted) await publishInsertedTaskEvent(db, inserted);
  return inserted;
}

function isAutomaticallyPublishedTaskEvent(row: typeof events.$inferSelect): boolean {
  return (
    row.source !== "runtime" &&
    // Journal-only task facts still participate in commit-owned slice publication.
    (isJournalOnlyTaskEvent(row.payload.type) || !isUiHiddenJournalEvent(row.payload)) &&
    !isAgentLifecycleEventPayload(row.payload) &&
    !isTaskLifecycleEventPayload(row.payload)
  );
}

/**
 * Exact entity sources for events whose signals over-approximate the write.
 * The dev-server handlers write only `devServerUrl`/`devServerId` on the agent
 * row, a status field the frame patches in place.
 */
function eventEntitySources(
  payload: EventPayloadJson,
): { entitySources: readonly TaskEntityDependencySource[] } | Record<string, never> {
  switch (payload.type) {
    case "McpToolCall":
      // Accept/assign/ask-agent owner commits publish their exact dependencies. The success
      // journal adds a transcript row, not another owner mutation.
      return ["accept", "assign", "ask_agent"].includes(payload.tool) ? { entitySources: [] } : {};

    case "ArtifactCreated":
      return { entitySources: ["artifacts", "artifacts.detail"] };
    case "DevServerStarted":
    case "DevServerStopped":
    case "DevServerFailed":
      return { entitySources: ["agents.status"] };
    default:
      return {};
  }
}

function registerAutomaticTaskEventPublication(
  tx: AppDbOrTx,
  row: typeof events.$inferSelect,
): boolean {
  if (!isAutomaticallyPublishedTaskEvent(row)) return false;
  const creationOwnsPublication = hasTaskCreationPublication(tx, row.taskId);
  if (creationOwnsPublication) {
    collectTaskEntitySources(
      tx,
      row.taskId,
      [
        ...entitySourcesForPublication({
          taskId: row.taskId,
          signals: eventToUserSignals(row.payload),
          slices: eventToExtraSlices(row.payload),
          ...eventEntitySources(row.payload),
        }),
      ],
      (root, sources, authority) =>
        publishTaskEntitySources(root, [{ taskId: row.taskId, sources }], authority),
    );
  }
  const collected = collectPostcommitPublication(
    tx,
    `task-event:${row.id}`,
    async (root, authority) => {
      await publishInsertedTaskEvent(root, row, authority);
    },
  );
  if (collected) {
    collectedEventRows.add(row);
    if (creationOwnsPublication) creationOwnedEventRows.add(row);
  }
  return collected;
}

/** Commit-owned publication for writers whose transaction may be a savepoint. */
export async function collectTaskEventPublication(
  tx: AppDbOrTx,
  row: typeof events.$inferSelect,
): Promise<void> {
  if (registerAutomaticTaskEventPublication(tx, row)) return;
  if (
    collectPostcommitPublication(tx, `task-event:${row.id}`, async (root, authority) => {
      await publishInsertedTaskEvent(root, row, authority);
    })
  )
    return;
  if ("$client" in tx) {
    await publishInsertedTaskEvent(tx, row);
    return;
  }
  throw new Error("Task event publication requires a collecting transaction");
}

const publicationRegistry = globalThis as typeof globalThis & {
  __unc_taskEventPublications?: WeakMap<object, Map<string, Promise<boolean>>>;
  __unc_collectedEventRows?: WeakSet<object>;
  __unc_creationOwnedEventRows?: WeakSet<object>;
};
const taskEventPublications = (publicationRegistry.__unc_taskEventPublications ??= new WeakMap());
const collectedEventRows = (publicationRegistry.__unc_collectedEventRows ??= new WeakSet());
const creationOwnedEventRows = (publicationRegistry.__unc_creationOwnedEventRows ??= new WeakSet());

/**
 * Publish an event row inserted transactionally by a caller after commit.
 * Inside a deferred-dispatch scope (an MCP mutation fence) the caller's commit
 * is a savepoint, so the publication is queued for the scope's post-commit
 * drain and this returns true. The drain publishes without `authority`: it
 * runs after the outer commit, and a takeover must not hide a committed row.
 */
export async function publishInsertedTaskEvent(
  db: AppDbOrTx,
  row: typeof events.$inferSelect,
  authority?: SessionAuthority,
): Promise<boolean> {
  if (registerAutomaticTaskEventPublication(db, row)) return true;
  if (
    deferPublication(`task event ${row.id}`, async (root) => {
      await publishInsertedTaskEvent(root, row);
    })
  ) {
    return true;
  }
  let publications = taskEventPublications.get(db);
  if (!collectedEventRows.has(row) && !publications?.has(row.id)) {
    return publishInsertedTaskEventNow(db as AppDb, row, authority);
  }
  if (!publications) {
    publications = new Map();
    taskEventPublications.set(db, publications);
  }
  const previous = publications.get(row.id);
  if (previous) return previous;
  const publication = publishInsertedTaskEventNow(db as AppDb, row, authority);
  publications.set(row.id, publication);
  try {
    const published = await publication;
    if (!published) publications.delete(row.id);
    while (publications.size > 4096) {
      const oldest = publications.keys().next().value;
      if (oldest === undefined) break;
      publications.delete(oldest);
    }
    return published;
  } catch (error) {
    publications.delete(row.id);
    throw error;
  }
}

async function publishInsertedTaskEventNow(
  db: AppDb,
  row: typeof events.$inferSelect,
  authority?: SessionAuthority,
): Promise<boolean> {
  if (row.payload.type === "ContextLength") {
    enqueueTaskTelemetryPublication(db, row, publishUiTaskEvent, publishTaskUsage);
    return true;
  }
  if (!isJournalOnlyTaskEvent(row.payload.type)) {
    // The drain needs task-owner locks: never await it from inside the fanout transaction.
    if (authority) {
      const published = await withTaskEventPublication(row.taskId, row.id, () =>
        authority.runFenced(db, async (tx) => {
          await publishUiTaskEventInTransaction(tx, row);
          return true;
        }),
      );
      if (published === undefined) return false;
    } else {
      await publishUiTaskEvent(db, row);
    }
  }
  // The shared initial snapshot includes these owner events; their transcript still publishes.
  if (creationOwnedEventRows.has(row)) return true;
  const signals = eventToUserSignals(row.payload);
  const slices = eventToExtraSlices(row.payload);
  if (signals.length === 0 && slices.length === 0) return true;
  try {
    await publishCommittedTaskMutationWithoutPreImage(
      db,
      {
        taskId: row.taskId,
        signals,
        slices,
        ...eventEntitySources(row.payload),
      },
      authority,
    );
  } catch (err) {
    console.error(`[events] user-signal publish failed${dbCauseSuffix(err)}:`, err);
  }
  return true;
}

/** Publish rows one transaction inserted, in id (insertion) order. */
export async function publishInsertedTaskEventsInOrder(
  db: AppDb,
  rows: readonly (typeof events.$inferSelect | null | undefined)[],
): Promise<void> {
  const ordered = rows
    .flatMap((row) => (row ? [row] : []))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  for (const row of ordered) await publishInsertedTaskEvent(db, row);
}

/**
 * Publish a committed row to `/ws/ui` ONLY, with no user-signal or slice tail.
 *
 * For a row whose fact has ALREADY been published by another path — the runtime
 * lifecycle append, which fans out `agentChanged` itself — or that has no fact:
 * a redundant same-turn working report moves no agent column a view reads.
 * Running the tail again would recompute the same snapshot twice for every
 * signal, and the runtime sends one `AgentStateChanged` per tool call.
 *
 * Only safe where the row genuinely adds no signal or slice of its own. Verified
 * for the two runtime presentation types: `eventToUserSignals` gives
 * `WorktreeChanged` none, `AgentStateChanged`'s pair is what the lifecycle path
 * already sends, and `eventToExtraSlices` returns `[]` for both. Do not reach
 * for this helper without re-checking that for the type at hand — a row the
 * snapshot counts but no client is told about can never be caught up.
 */
export async function publishInsertedTaskEventToUi(
  db: AppDb,
  row: typeof events.$inferSelect,
  authority?: SessionAuthority,
): Promise<boolean> {
  if (
    deferPublication(`task event ${row.id} (ui only)`, async (root) => {
      await publishInsertedTaskEventToUi(root, row);
    })
  ) {
    return true;
  }
  // The journal row is committed; current viewer authorization still runs at fanout.
  // A later runtime takeover cannot invalidate this durable fact.
  void authority;
  await publishUiTaskEvent(db, row);
  return true;
}
