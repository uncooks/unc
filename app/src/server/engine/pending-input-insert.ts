import { childAdmissionIdFromDedupeKey, childAdmissionMarker } from "./handoff-event";
import { readTaskInputExecutionBlocked } from "@/server/task-state/input-readiness";
import { takeOverTerminalMemoryRepairCycle } from "./memory/terminal-repair-owner";
import {
  reservePendingInputForOwner,
  type PendingInputReservation,
} from "./pending-input-drain-lanes";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import {
  assertChatRoutingActive,
  chatRoutingContext,
  holdsChatRoutingTaskLock,
} from "@/server/engine/chat-routing-context";
import { markChannelStatusDirty } from "@/server/integrations/outbound/status-snapshot";
/**
 * The one writer of `pending_agent_inputs`.
 *
 * A row in that table is a promise: whatever it holds will eventually be typed
 * into an agent's session. The transcript row for that delivery is a separate
 * write, and for a long time nothing tied the two together — several call sites
 * queued a payload and wrote no event at all, so the agent acted on text no
 * reader could see, and the paths that did write one committed the row first and
 * the event after, which a crash could split.
 *
 * So the two facts are written here, by one `Tx`, or not at all. Every caller
 * names which it is:
 *
 * - `{ emit: … }` — this delivery is its own transcript row, and the helper
 *   writes the `SystemInput` alongside the outbox row.
 * - `{ coveredByEventId: … }` — some other event already carries this prose
 *   (the person's `UserChat`, a Slack correction, a nudge's own `SystemInput`).
 *   The helper reads that event back and proves it before believing the claim.
 *   When the delivered payload adds control-plane text the covering event does
 *   not carry (provenance, a follow-up header, rejection framing), the helper
 *   also records the payload itself as a `SystemInput` linked to the row.
 *
 * `lint/unc-plugin.mjs` refuses `insert(pendingAgentInputs)` anywhere else, so a
 * new call site cannot quietly skip the decision.
 */

import { and, eq, isNotNull } from "drizzle-orm";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { cancelUnsentIdleStopForInput } from "./idle-stop-cancellation";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { EXECUTION_NUDGE_KINDS } from "@/server/engine/planning-nudges";
import type { IndexColumn } from "drizzle-orm/pg-core";
import { rewriteDocumentManifestLinks } from "@/server/engine/document-manifest-links";
import { validatedPendingAgentInput } from "@/lib/pending-agent-input";
import { tasks, events, pendingAgentInputs, taskAgentResumeOwners } from "@/server/db/schema";
import {
  closedTaskAdmitsPendingInput,
  transactionReopensTask,
  readClosedTaskInputState,
} from "@/server/engine/closed-task-input-admission";
import type { IntegrationInputPresentationJson, SystemInputKind } from "@/server/db/json-types";
import {
  insertTaskEventRowIfAbsent,
  insertTaskEventRow,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import {
  buildSystemInputPayload,
  type SystemInputSender,
} from "@/server/engine/system-input-payload";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import {
  heldOrLockAgentForInput,
  ownerEventHasText,
  ownerEventType,
  type OwnerContext,
} from "@/server/task-state/owner-context";

/**
 * Event types whose own transcript row carries the delivered prose.
 *
 * Hand-written, and deliberately NOT derived from `EVENT_VERBOSITY`: that map
 * answers "does a reader see this row", which is a weaker question.
 * `ValidationStarted` is `"always"` and shows a reader that a pass began, but it
 * carries none of the assignment text the validator was actually handed — accept
 * it as coverage and the prompt vanishes from the transcript while the lint rule
 * still reads green. Coverage means *this payload* is already on screen.
 */
const COVERING_EVENT_TYPES: ReadonlySet<string> = new Set([
  // A person speaking, through the composer or a git-action instruction.
  "UserChat",
  // Plan rejection feedback, rendered as the person's own turn.
  "UserRejectPlan",
  // Repository and document diff comments. The payload stores the comments
  // with their location, and `chat-transcript-events.ts` renders them as the
  // person's turn where the coordinator's copy arrives (rows that stored only
  // the count show the count). `WebhookComment` is out: a relayed PR comment
  // renders no row. The check is "does `chat-transcript-events.ts` map this
  // type", and neither wire presence nor EVENT_VERBOSITY answers it.
  "UserDiffComments",
  "UserDocumentDiffComments",
  // Plan and wireframe comments. Same deal as the row above: the payload
  // stores the comments, `chat-transcript-events.ts` renders them.
  "UserPlanComments",
  "UserWireframeComments",
  // An edited or deleted provider message; the revision row shows the change.
  // A caller that wrote its own `SystemInput` first — nudges, the validation
  // settlement report, browser question answers.
  "SystemInput",
]);

/**
 * A person's act that carries an input's prose. When that input is removed
 * undelivered, the suppression marker names the act so chat marks the bubble
 * the person sees. `UserChat` is out: it keeps its own delivery receipts.
 */
export const COVERING_USER_ACT_EVENT_TYPES: readonly string[] = [...COVERING_EVENT_TYPES].filter(
  (type) => type !== "SystemInput" && type !== "UserChat",
);

/**
 * Covering types proven by this transaction's insert registration alone. A
 * `SystemInput` is read back: its payload kind derives the nudge dispatch guard.
 */
const REGISTERED_COVERING_EVENT_TYPES = [...COVERING_EVENT_TYPES].filter(
  (type) => type !== "SystemInput",
);

/** The `SystemInput` this delivery writes for itself. */
export interface PendingInputEmission {
  dedupeKey?: string;
  data?: { childAdmissionId: string };
  /** Keep session-fenced publication with the owner of the pending input. */
  publication?: "caller";
  kind: SystemInputKind;
  commandId?: string;
  /** Transcript text, when it differs from the payload the agent receives. */
  text?: string;
  sender?: SystemInputSender;
  todoSeq?: number | null;
  body?: string | null;
  /** Cross-task kinds only: the linked project of the child on the other end. */
  peerProjectId?: string;
  integration?: IntegrationInputPresentationJson;
}

export type PendingInputTranscript = { emit: PendingInputEmission } | { coveredByEventId: string };

/**
 * A transferred continue: the event its `runtime_input` recorded covers it,
 * and one transferred without such an event records itself.
 */
export function continueInputTranscript(
  input: string,
  triggeringEventId: string | null | undefined,
): PendingInputTranscript {
  return triggeringEventId
    ? { coveredByEventId: triggeringEventId }
    : { emit: { kind: "resume_continue_nudge", text: input } };
}

/** A `coveredByEventId` that does not hold up. */
export class PendingInputCoverageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PendingInputCoverageError";
  }
}

type PendingAgentInputRow = typeof pendingAgentInputs.$inferSelect;
/** An inserted `events` row awaiting its post-commit publish. */
export type EventRow = typeof events.$inferSelect;

/** Explicit row values for the durable input. */
export type PendingAgentInputValues = typeof pendingAgentInputs.$inferInsert;

export interface InsertPendingAgentInputOptions {
  /** Exact durable Continue producer; grants persistence, never dispatch readiness. */
  taskResumeOwnerId?: string;
  /** Existing runtime input transferred during parking retains its rest admission. */
  idleRestRelocation?: boolean;
  memoryRepair?: boolean;
  /**
   * Swallow a unique conflict instead of throwing. `true` is a bare
   * `ON CONFLICT DO NOTHING`; an object narrows it to one constraint.
   */
  ignoreConflict?: boolean | { target: IndexColumn | IndexColumn[] };
  /**
   * The caller sends this row with its own direct pass after commit: reserve it
   * before it becomes visible, so no other pass in this process claims it first.
   */
  reserveForOwner?: boolean;
  /** Owner context of the caller's transaction: held task / agent / repair facts. */
  owners?: OwnerContext;
  /** Exact task lock for ordinary chat routing; not a source of task or agent facts. */
  routingTaskLock?: OwnerContext;
}

export interface InsertedPendingAgentInput {
  /** `undefined` when a conflict was ignored or the task refused the input: nothing was inserted. */
  row: PendingAgentInputRow | undefined;
  /**
   * The task is closed and owes no such input (`closedTaskAdmitsPendingInput`).
   * Nothing was written: no row, no transcript, no dispatch demand.
   */
  refused?: "task_closed";
  /**
   * The `SystemInput` written with the row, for the caller to publish after
   * commit. `undefined` for a covered insert whose covering event already
   * carries the payload, and for an ignored conflict — an adopted row already
   * owns its event, and emitting a second one would turn at-least-once
   * delivery into at-least-once transcript.
   */
  event: EventRow | undefined;
  /** This insert's hold on `row` when `reserveForOwner` was set; release it after the owner's pass. */
  reservation?: PendingInputReservation;
}

/**
 * Prove that `eventId` is a transcript row for a delivery on `taskId`.
 *
 * Read on the caller's `Tx`, so an event the same transaction just inserted
 * counts — which is the normal case for a nudge that writes its own row first.
 */
async function assertCoveringEvent(
  tx: Tx,
  eventId: string,
  taskId: string,
): Promise<{ payload: EventRow["payload"] | null }> {
  // An event this transaction inserted is registered with its type: no read needed.
  if (ownerEventType(tx, eventId, taskId, REGISTERED_COVERING_EVENT_TYPES) !== null)
    return { payload: null };
  const [covering] = await tx
    .select({
      id: events.id,
      taskId: events.taskId,
      eventType: events.eventType,
      payload: events.payload,
    })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!covering) {
    throw new PendingInputCoverageError(`covering event ${eventId} does not exist`);
  }
  if (covering.taskId !== taskId) {
    throw new PendingInputCoverageError(
      `covering event ${eventId} belongs to task ${covering.taskId}, not ${taskId}`,
    );
  }
  if (!COVERING_EVENT_TYPES.has(covering.eventType)) {
    throw new PendingInputCoverageError(
      `${covering.eventType} does not carry delivered prose and cannot cover a pending input`,
    );
  }
  return { payload: covering.payload };
}

/**
 * Whether the covering event's `text` is one of `texts`. Comment events carry
 * no text (they render structured comments), so they never carry the payload.
 * An event this transaction inserted is answered from its registered text.
 */
function coveringCarries(
  tx: Tx,
  eventId: string,
  payload: EventRow["payload"] | null,
  texts: readonly string[],
): boolean {
  if (payload === null) return texts.some((text) => ownerEventHasText(tx, eventId, text));
  return "text" in payload && typeof payload.text === "string" && texts.includes(payload.text);
}

/**
 * Write one outbox row and its transcript row together.
 *
 * `tx` is a transaction handle, never the root `AppDb`: on the root handle the
 * two inserts would be separately auto-committed statements, which is the
 * orphan this module exists to prevent.
 */
export async function insertPendingAgentInput(
  tx: Tx,
  values: PendingAgentInputValues,
  transcript: PendingInputTranscript,
  opts: InsertPendingAgentInputOptions = {},
): Promise<InsertedPendingAgentInput> {
  await assertChatRoutingActive(tx, values.taskId, opts.routingTaskLock);
  const context = chatRoutingContext.getStore();
  const chatOrigin =
    values.chatOrigin ?? (context?.taskId === values.taskId ? context.origin : undefined);
  const emission = "emit" in transcript ? transcript.emit : null;
  const kind = values.kind;

  let triggeringEventId = values.triggeringEventId ?? null;
  let nudgeKind = emission?.kind;
  // The transcript shows what the agent receives: send-time manifest link
  // rewriting is applied here too.
  const deliveredText = rewriteDocumentManifestLinks(values.payload, values.documentManifest);
  let wrapperEmission: PendingInputEmission | null = null;
  if (!("emit" in transcript)) {
    const covering = await assertCoveringEvent(tx, transcript.coveredByEventId, values.taskId);
    // Established here rather than trusted from the caller: the link is the
    // only durable evidence that this row has a transcript row at all.
    triggeringEventId = transcript.coveredByEventId;
    if (covering.payload?.type === "SystemInput") nudgeKind = covering.payload.kind;
    if (
      !coveringCarries(tx, transcript.coveredByEventId, covering.payload, [
        values.payload,
        deliveredText,
      ])
    )
      wrapperEmission = { kind };
  }

  const owners = opts.owners;
  // Match stop dispatch lock order before the input foreign key takes KEY SHARE.
  if (
    !holdsChatRoutingTaskLock(tx, values.taskId, opts.routingTaskLock) &&
    !owners?.held(tx, "task", values.taskId, { lock: "no_key_update", fields: ["id"] })
  )
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, values.taskId))
      .for(TASK_ROW_LOCK);
  // The closing transaction holds the task-row lock while it purges the queue,
  // so state read after that lock is either before the close or after it.
  const held = owners?.held(tx, "taskState", values.taskId, {
    lock: "none",
    fields: ["phase", "outcome"],
  });
  const state = held
    ? { ...held, reopening: undefined }
    : await readClosedTaskInputState(tx, values.taskId);
  if (
    state &&
    !closedTaskAdmitsPendingInput(state, { kind, memoryRepair: opts.memoryRepair }) &&
    !(state.reopening ?? (await transactionReopensTask(tx, values.taskId)))
  )
    return { row: undefined, event: undefined, refused: "task_closed" };
  const inputOwner = await heldOrLockAgentForInput(tx, owners, values.targetAgentId);
  if (opts.taskResumeOwnerId !== undefined) {
    const [resumeOwner] = await tx
      .select({ id: taskAgentResumeOwners.id })
      .from(taskAgentResumeOwners)
      .where(
        and(
          eq(taskAgentResumeOwners.id, opts.taskResumeOwnerId),
          eq(taskAgentResumeOwners.agentId, values.targetAgentId),
          eq(taskAgentResumeOwners.taskId, values.taskId),
          eq(taskAgentResumeOwners.state, "launching"),
          isNotNull(taskAgentResumeOwners.stopProvenAt),
          eq(taskAgentResumeOwners.continueNotificationId, values.notificationId ?? ""),
        ),
      )
      .limit(1);
    if (kind !== "resume_continue_nudge" || !resumeOwner)
      throw new Error("Task resume continuation owner changed before input persistence");
  } else if (
    kind === "resume_continue_nudge" &&
    (await readTaskInputExecutionBlocked(tx, {
      taskId: values.taskId,
      agentId: values.targetAgentId,
    }))
  )
    return { row: undefined, event: undefined };
  const insert = tx.insert(pendingAgentInputs).values(
    validatedPendingAgentInput({
      ...values,
      chatOrigin,
      kind,
      triggeringEventId,
      dispatchGuard:
        values.dispatchGuard ??
        (nudgeKind &&
        (EXECUTION_NUDGE_KINDS.has(nudgeKind) ||
          nudgeKind === "pre_plan_changes_nudge" ||
          nudgeKind === "run_dev_server_nudge")
          ? { kind: "nudge", nudgeKind }
          : null),
    }),
  );
  const inserted = await (opts.ignoreConflict === undefined || opts.ignoreConflict === false
    ? insert.returning()
    : opts.ignoreConflict === true
      ? insert.onConflictDoNothing().returning()
      : insert.onConflictDoNothing({ target: opts.ignoreConflict.target }).returning());

  const row = inserted[0];
  const reservation =
    row && opts.reserveForOwner === true
      ? reservePendingInputForOwner(row.targetAgentId, row.id)
      : undefined;
  let recorded = emission
    ? {
        ...emission,
        text: rewriteDocumentManifestLinks(
          emission.text ?? values.payload,
          values.documentManifest,
        ),
      }
    : wrapperEmission;
  const admissionId = childAdmissionIdFromDedupeKey(values.notificationId);
  if (admissionId && row) {
    recorded = {
      ...(recorded ?? { kind: "task_notice" as const }),
      ...childAdmissionMarker(admissionId, `input:${row.id}`),
    };
  }
  const event =
    row && recorded
      ? await recordPendingInputSystemInput(tx, {
          pendingInputId: row.id,
          taskId: values.taskId,
          targetAgentId: values.targetAgentId,
          payload: deliveredText,
          emission: recorded,
        })
      : undefined;
  if (row) {
    if (!opts.memoryRepair && !opts.idleRestRelocation) {
      const facts = owners?.held(tx, "taskFacts", values.taskId, {
        lock: "none",
        fields: ["repairPending"],
      });
      if (!facts || facts.repairPending) {
        await takeOverTerminalMemoryRepairCycle(tx, values.taskId);
        owners?.patch(tx, "taskFacts", values.taskId, { repairPending: false });
      }
    }
    if (inputOwner?.taskId)
      await declareTaskEntitySources(tx, inputOwner.taskId, ["pending_agent_inputs"]);
    if (
      inputOwner &&
      !opts.idleRestRelocation &&
      (await cancelUnsentIdleStopForInput(tx, inputOwner))
    )
      owners?.invalidate(tx, "agent", inputOwner.id, ["intentionalStopAt", "stopReason"]);
    await markChannelStatusDirty(tx, row.taskId);
    // The input owner row is held FOR UPDATE, so its runtime is current.
    await requestDispatch(
      tx,
      inputOwner?.id === row.targetAgentId ? inputOwner.runtimeId : undefined,
    );
  }
  return reservation ? { row, event, reservation } : { row, event };
}

/** Record the `SystemInput` transcript covered by a newly inserted pending row. */
export async function recordPendingInputSystemInput(
  tx: Tx,
  input: {
    pendingInputId?: string;
    taskId: string;
    targetAgentId: number;
    payload: string;
    emission: PendingInputEmission;
  },
): Promise<EventRow> {
  const { emission } = input;
  const eventInput = {
    taskId: input.taskId,
    agentId: input.targetAgentId,
    eventType: "SystemInput",
    source: "system" as const,
    publication: emission.publication,
    payload: buildSystemInputPayload({
      kind: emission.kind,
      ...(emission.data === undefined ? {} : { data: emission.data }),
      ...(input.pendingInputId === undefined ? {} : { pendingInputId: input.pendingInputId }),
      ...(emission.commandId === undefined ? {} : { commandId: emission.commandId }),
      text: emission.text ?? input.payload,
      ...(emission.sender ? { sender: emission.sender } : {}),
      ...(emission.todoSeq === undefined ? {} : { todoSeq: emission.todoSeq }),
      ...(emission.body === undefined ? {} : { body: emission.body }),
      ...(emission.peerProjectId === undefined ? {} : { peerProjectId: emission.peerProjectId }),
      ...(emission.integration === undefined ? {} : { integration: emission.integration }),
    }),
  };
  const event = emission.dedupeKey
    ? (await insertTaskEventRowIfAbsent(tx, { ...eventInput, dedupeKey: emission.dedupeKey })).row
    : await insertTaskEventRow(tx, eventInput);
  if (!event) throw new Error("pending input SystemInput insert returned no row");
  return event;
}

/**
 * The `SystemInput`s one transaction emitted, held until it commits.
 *
 * `insertTaskEventRow` writes the row and nothing else: the publish pushes to
 * live viewers and stamps `tasks.updatedAt`, and doing either before the commit
 * announces a row a rollback would take back. So the caller collects here and
 * drains after.
 *
 * Draining is not optional and not merely cosmetic. A live client stores what it
 * receives and reconnects with `?after=<highest stored id>`, so an event it was
 * never sent falls below that cursor and no reconnect will ever ask for it. The
 * agent acts on text the reader can never see, which is the whole failure this
 * module exists to prevent, arriving by a different door.
 */
export class EmittedSystemInputs {
  private readonly rows: EventRow[] = [];

  add(event: EventRow | undefined): void {
    if (event) this.rows.push(event);
  }

  /** Transfer only events whose owning transaction has committed. */
  addCommitted(events: EmittedSystemInputs): void {
    this.rows.push(...events.rows.splice(0));
  }

  get size(): number {
    return this.rows.length;
  }

  /**
   * Register the rows as publications of the transaction that inserted them,
   * so they publish in that commit's publication group. Keyed by event id, so
   * they keep insertion order among the commit's events.
   */
  collectIn(tx: AppDbOrTx): void {
    const pending = this.rows.splice(0, this.rows.length);
    for (const row of pending) {
      const collected = collectPostcommitPublication(
        tx,
        `task-event:${row.id}`,
        async (root, authority) => {
          await publishInsertedTaskEvent(root, row, authority);
        },
      );
      // Without a collecting transaction the caller's `publish` still owns it.
      if (!collected) this.rows.push(row);
    }
  }

  /** Publish in insertion order, which is the order a client must receive them. */
  async publish(db: AppDb, authority?: SessionAuthority): Promise<void> {
    const pending = this.rows.splice(0, this.rows.length);
    for (const row of pending) await publishInsertedTaskEvent(db, row, authority);
  }
}
