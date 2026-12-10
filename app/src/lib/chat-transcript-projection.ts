import { isSystemInputKind } from "@/lib/is-system-input-kind";
import type { ChatVerbosity } from "@/lib/transcript-verbosity";
import { projectChatAttemptState } from "@/lib/chat-attempt-state";
import type { UiEventWire } from "@/lib/ui-event-wire";
import { stripSupersededDeltasFromWireEvents } from "@/lib/ui-event-wire-dedupe";
import {
  channelDeliveryFailureReason,
  mapUiEventWireToTranscriptEvent,
  suppressionFailureCopy,
  type ChatTranscriptEvent,
} from "@/lib/chat-transcript-events";

/** Immutable event ids key cached rows. Chat-attempt state is a cache dependency. Each pass retains only emitted rows. */
export interface TranscriptProjector {
  project: (events: UiEventWire[]) => ChatTranscriptEvent[];
}

interface CacheEntry {
  deps: string;
  row: ChatTranscriptEvent;
}

export function createTranscriptProjector(verbosity: ChatVerbosity): TranscriptProjector {
  let cache = new Map<string, CacheEntry>();
  return {
    project: (events) => {
      const previous = cache;
      const next = new Map<string, CacheEntry>();
      const rows = projectWireEvents(events, verbosity, previous, next);
      cache = next;
      return rows;
    },
  };
}

/**
 * One-shot projection. Every row is freshly built; use
 * `createTranscriptProjector` wherever the same history is projected more than
 * once.
 */
export function mapUiEventWiresToTranscriptEvents(
  events: UiEventWire[],
  verbosity: ChatVerbosity = "verbose",
): ChatTranscriptEvent[] {
  return projectWireEvents(events, verbosity, undefined, undefined);
}

function projectWireEvents(
  events: UiEventWire[],
  verbosity: ChatVerbosity,
  previous: Map<string, CacheEntry> | undefined,
  next: Map<string, CacheEntry> | undefined,
): ChatTranscriptEvent[] {
  const pruned = stripSupersededDeltasFromWireEvents(events).filter(
    (event) => event.payload.type !== "SystemInput" || isSystemInputKind(event.payload.kind),
  );

  // A suppression marks exactly one row: the first event it lists that renders
  // as a message (the person's covering act comes first). Only when none does
  // is the marker shown as its own row, and only in verbose: concise never
  // receives the hidden inputs, so an unplaced marker there names a row the
  // reader cannot see.
  const suppressions = new Map<
    string,
    Extract<UiEventWire["payload"], { type: "SystemInputSuppressed" }>
  >();
  const placedMarkers = new Set<string>();
  const byId = new Map(pruned.map((event) => [event.id, event]));
  for (const event of pruned) {
    if (event.payload.type !== "SystemInputSuppressed") continue;
    const target = event.payload.systemInputEventIds.find((id) => {
      const original = byId.get(id);
      return (
        original !== undefined && isSuppressionTarget(mapUiEventWireToTranscriptEvent(original))
      );
    });
    if (target === undefined) continue;
    suppressions.set(target, event.payload);
    placedMarkers.add(event.id);
  }
  const channelPosts = projectChannelPosts(pruned);
  const chatEvidence = new Map<string, UiEventWire[]>();
  for (const ev of pruned) {
    const id =
      ev.payload.type === "UserChat"
        ? ev.id
        : "triggeringEventId" in ev.payload
          ? ev.payload.triggeringEventId
          : undefined;
    if (!id) continue;
    const bucket = chatEvidence.get(id) ?? [];
    bucket.push(ev);
    chatEvidence.set(id, bucket);
  }
  const chatStates = new Map(
    [...chatEvidence].map(([id, evidence]) => [id, projectChatAttemptState(id, evidence)]),
  );
  const cancelledChatIds = new Set(
    [...chatStates].filter(([, state]) => state.cancelled).map(([id]) => id),
  );

  // A validation is one transcript artifact with lifecycle updates, not an
  // ever-growing stack of independent rows. While running, Started is the row
  // (and animates); once a terminal event arrives, it supersedes Started by
  // validationId. Keeping only the latest lifecycle event also makes replayed
  // event streams deterministic.
  const latestResultDecision = new Map<string, { id: string; weight: number; createdAt: string }>();
  for (const ev of pruned) {
    if (ev.payload.type !== "UserResultDecision") continue;
    const weight =
      ev.payload.decision === "accepted" ? 0 : ev.payload.decision === "merge_requested" ? 1 : 2;
    const current = latestResultDecision.get(ev.payload.commandId);
    if (
      !current ||
      weight > current.weight ||
      (weight === current.weight &&
        (ev.createdAt > current.createdAt ||
          (ev.createdAt === current.createdAt && ev.id > current.id)))
    )
      latestResultDecision.set(ev.payload.commandId, {
        id: ev.id,
        weight,
        createdAt: ev.createdAt,
      });
  }

  const latestValidationLifecycle = new Map<
    string,
    { id: string; createdAt: string; terminal: boolean }
  >();
  for (const ev of pruned) {
    if (
      ev.payload.type === "ValidationStarted" ||
      ev.payload.type === "ValidationCompleted" ||
      ev.payload.type === "ValidationErrored" ||
      ev.payload.type === "ValidationCancelled"
    ) {
      const candidate = {
        id: ev.id,
        createdAt: ev.createdAt,
        terminal: ev.payload.type !== "ValidationStarted",
      };
      const current = latestValidationLifecycle.get(ev.payload.validationId);
      if (
        !current ||
        candidate.createdAt > current.createdAt ||
        (candidate.createdAt === current.createdAt && candidate.terminal && !current.terminal) ||
        (candidate.createdAt === current.createdAt &&
          candidate.terminal === current.terminal &&
          candidate.id > current.id)
      ) {
        latestValidationLifecycle.set(ev.payload.validationId, candidate);
      }
    }
  }

  const out: ChatTranscriptEvent[] = [];
  for (const ev of pruned) {
    if (ev.payload.type === "SystemInputSuppressed" && verbosity === "concise") continue;
    if (placedMarkers.has(ev.id)) continue;
    if (
      ev.payload.type === "UserResultDecision" &&
      latestResultDecision.get(ev.payload.commandId)?.id !== ev.id
    )
      continue;
    if (
      (ev.payload.type === "ValidationStarted" ||
        ev.payload.type === "ValidationCompleted" ||
        ev.payload.type === "ValidationErrored" ||
        ev.payload.type === "ValidationCancelled") &&
      latestValidationLifecycle.get(ev.payload.validationId)?.id !== ev.id
    ) {
      continue;
    }
    // Hide UserChat rows that have been cancelled — the bubble disappears
    // entirely regardless of whether it would otherwise render as pending or
    // delivered.
    if (ev.payload.type === "UserChat" && cancelledChatIds.has(ev.id)) continue;
    if (channelPosts.hidden.has(ev.id)) continue;
    // Chat-attempt, suppression and channel-delivery evidence participate in
    // the cache signature.
    const state = chatStates.get(ev.id);
    const suppression = suppressions.get(ev.id);
    const postFailure = channelPosts.failures.get(ev.id);
    const deps = JSON.stringify([state, suppression, postFailure]);
    const cached = previous?.get(ev.id);
    if (cached?.deps === deps) {
      next?.set(ev.id, cached);
      out.push(cached.row);
      continue;
    }
    const row = mapUiEventWireToTranscriptEvent(ev);
    if (!row) continue;
    let emitted = row;
    if (suppression && isSuppressionTarget(row)) {
      emitted = { ...row, deliveryFailure: suppressionFailureCopy(suppression) };
    }
    if (postFailure !== undefined && row.kind === "channel-post") {
      emitted = { ...row, deliveryFailure: postFailure };
    }
    if (row.kind === "user" && state) {
      const failed = state.deliveryFailure !== undefined || state.recipientFailures.length > 0;
      const pending = !failed && (!state.deliveredAt || state.routingPending);
      emitted = {
        ...row,
        pending,
        deliveryStatus: pending ? "pending" : "delivered",
        deliveryFailure: state.deliveryFailure,
        recipientFailures: state.recipientFailures,
        deliveryAttemptId: state.deliveryAttemptId,
        routingAttemptId: state.routingAttemptId,
        createdAt: pending
          ? `9${row.createdAt}`
          : (state.failedAt ?? state.deliveredAt ?? row.createdAt),
      };
    }
    next?.set(ev.id, { deps, row: emitted });
    out.push(emitted);
  }
  // Only show events from the last ConversationReset onwards (the reset divider itself is kept)
  const lastResetIdx = out.findLastIndex((e) => e.kind === "reset");
  return lastResetIdx >= 0 ? out.slice(lastResetIdx) : out;
}

/** Rows that can carry a delivery failure: the message a person or agent sent. */
function isSuppressionTarget(
  row: ChatTranscriptEvent | null,
): row is Extract<
  ChatTranscriptEvent,
  { kind: "system" | "directed" | "user-act" | "channel-message" | "channel-event" }
> {
  return (
    row?.kind === "system" ||
    row?.kind === "directed" ||
    row?.kind === "user-act" ||
    row?.kind === "channel-message" ||
    row?.kind === "channel-event"
  );
}

/**
 * Channel posts of the visible session, reconciled with their outbox outcome.
 *
 * Only the events after the last `ConversationReset` take part: that is all the
 * transcript shows, and a post before it must not absorb a failure after it.
 *
 * A replayed `post_to_channel` journals its audit again with the same op ids,
 * so a post whose op ids an earlier one already carried is hidden. A
 * `TaskChannelDeliveryFailed` naming one of a shown post's op ids becomes that
 * post's failure line and is hidden as a row of its own; a failure no shown
 * post claims keeps its standalone error row.
 */
function projectChannelPosts(events: readonly UiEventWire[]): {
  hidden: ReadonlySet<string>;
  failures: ReadonlyMap<string, string>;
} {
  const resetIndex = events.findLastIndex(
    (ev) => ev.payload.type === "ConversationReset" && ev.source === "system",
  );
  const segment = resetIndex >= 0 ? events.slice(resetIndex) : events;
  const hidden = new Set<string>();
  const postKeys = new Set<string>();
  const postByOpId = new Map<string, string>();
  for (const ev of segment) {
    if (ev.payload.type !== "McpToolCall" || ev.source !== "agent") continue;
    const post = ev.payload.channelPost;
    if (!post) continue;
    const key = JSON.stringify([...post.opIds].sort());
    if (postKeys.has(key)) {
      hidden.add(ev.id);
      continue;
    }
    postKeys.add(key);
    for (const opId of post.opIds) if (!postByOpId.has(opId)) postByOpId.set(opId, ev.id);
  }
  const failures = new Map<string, { copy: string; post: boolean }>();
  for (const ev of segment) {
    if (ev.payload.type !== "TaskChannelDeliveryFailed") continue;
    const postId = postByOpId.get(ev.payload.outboxId);
    if (postId === undefined) continue;
    hidden.add(ev.id);
    // The message itself failing outranks one of its files failing.
    const isPost = ev.payload.operation !== "upload";
    const current = failures.get(postId);
    if (current && (current.post || !isPost)) continue;
    const reason = channelDeliveryFailureReason(ev.payload.errorCode);
    failures.set(postId, {
      copy: isPost ? `Not delivered. ${reason}` : `A file was not delivered. ${reason}`,
      post: isPost,
    });
  }
  return {
    hidden,
    failures: new Map([...failures].map(([id, failure]) => [id, failure.copy])),
  };
}
