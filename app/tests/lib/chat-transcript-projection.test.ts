import { describe, expect, it } from "vitest";
import {
  createTranscriptProjector,
  mapUiEventWiresToTranscriptEvents,
} from "@/lib/chat-transcript-projection";
import {
  mergeConsecutiveDeltas,
  mapUiEventWireToTranscriptEvent,
  type ChatTranscriptEvent,
} from "@/lib/chat-transcript-events";
import { type UiEventWire, uiEventWireSchema } from "@/lib/ui-event-wire";
import { isVisibleAtVerbosity } from "@/lib/transcript-verbosity";
import { formatForAgent } from "@/server/integrations/routing/template-language/render";
import { withUntrustedNotice } from "@/server/engine/messages/untrusted-input";
import {
  emptySessionHistory,
  historyForScope,
  mergeSessionHistory,
  projectSessionHistory,
  withSessionExpanded,
  withSessionLoaded,
  withSessionLoadFailed,
  withSessionLoading,
  type LoadPreviousSession,
} from "@/lib/chat-transcript-history";

describe("integration transcript projection", () => {
  function wire(id: string, payload: UiEventWire["payload"], agentId: number | null = null) {
    return uiEventWireSchema.parse({
      id,
      eventType: payload.type,
      payload,
      source: payload.type === "McpToolCall" ? "agent" : "system",
      agentId,
      taskId: "task-1",
      createdAt: "2026-12-01T10:00:00.000Z",
    });
  }
  const post = (id: string, opIds = ["post-op", "upload-op"]) =>
    wire(
      id,
      {
        type: "McpToolCall",
        tool: "post_to_channel",
        args: "{}",
        channelPost: {
          channelId: "c1",
          provider: "slack",
          kind: "thread",
          text: "An update",
          fileCount: 1,
          opIds,
        },
      },
      7,
    );
  const failure = (id: string, outboxId: string, operation = "post") =>
    wire(id, {
      type: "TaskChannelDeliveryFailed",
      channelId: "c1",
      outboxId,
      operation,
      errorCode: "provider_rejected",
    });
  const inbound = wire(
    "message",
    {
      type: "SystemInput",
      kind: "integration_delivery",
      text: "Framed reply",
      body: "Reply",
      integration: {
        provider: "slack",
        eventType: "slack.thread_reply",
        author: { kind: "external", providerUserId: "U0123456789" },
      },
    },
    7,
  );

  it("keeps integration rows in concise chat and associates an input suppression", () => {
    expect(
      isVisibleAtVerbosity(
        { eventType: "SystemInput", payloadKind: "integration_delivery" },
        "concise",
      ),
    ).toBe(true);
    expect(createTranscriptProjector("concise").project([inbound])).toMatchObject([
      { kind: "channel-message", body: "Reply" },
    ]);
    const marker = wire(
      "suppressed",
      {
        type: "SystemInputSuppressed",
        pendingInputId: "pending-1",
        systemInputEventIds: [inbound.id],
        status: "not_delivered",
        reason: "dropped",
      },
      7,
    );
    expect(createTranscriptProjector("concise").project([inbound, marker])).toMatchObject([
      { kind: "channel-message", id: inbound.id, deliveryFailure: "Not delivered (dropped)" },
    ]);
  });

  it("folds failures by operation identity, preferring the post over its file", () => {
    const unrelated = failure("unrelated", "unrelated-op");
    const upload = failure("upload-failure", "upload-op", "upload");
    expect(mapUiEventWiresToTranscriptEvents([post("post"), unrelated, upload])).toMatchObject([
      {
        kind: "channel-post",
        id: "post",
        deliveryFailure: "A file was not delivered. The provider rejected the delivery.",
      },
      { kind: "error", id: "unrelated" },
    ]);
    expect(
      mapUiEventWiresToTranscriptEvents([post("post"), upload, failure("post-failure", "post-op")]),
    ).toMatchObject([
      {
        kind: "channel-post",
        id: "post",
        deliveryFailure: "Not delivered. The provider rejected the delivery.",
      },
    ]);
  });

  it("deduplicates repeated audits by their op ids independent of ordering", () => {
    expect(
      mapUiEventWiresToTranscriptEvents([
        post("first"),
        post("replay", ["upload-op", "post-op"]),
        post("other", ["other-op"]),
        failure("failure", "post-op"),
      ]),
    ).toMatchObject([
      {
        kind: "channel-post",
        id: "first",
        deliveryFailure: "Not delivered. The provider rejected the delivery.",
      },
      { kind: "channel-post", id: "other" },
    ]);
  });

  it("updates a cached post when a failure arrives while preserving unrelated row identity", () => {
    const projector = createTranscriptProjector("concise");
    const first = post("post");
    const before = projector.project([first, inbound]);
    const after = projector.project([first, inbound, failure("late", "post-op")]);
    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject({
      kind: "channel-post",
      deliveryFailure: "Not delivered. The provider rejected the delivery.",
    });
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);
  });

  it("keeps a failure standalone when its post precedes the session reset", () => {
    const rows = mapUiEventWiresToTranscriptEvents([
      post("post"),
      wire("reset", { type: "ConversationReset" }),
      failure("failure", "post-op"),
    ]);
    expect(rows).toMatchObject([{ kind: "reset" }, { kind: "error", id: "failure" }]);
  });

  it("recovers the preview line from real legacy agent framing", () => {
    const text = withUntrustedNotice(
      [
        "Event slack.thread_reply, outside this task's channels.",
        formatForAgent([{ text: "First line\nSecond line", trusted: false }]),
      ].join("\n\n"),
    );
    const legacy = wire("legacy", { type: "SystemInput", kind: "integration_delivery", text }, 7);
    expect(mapUiEventWiresToTranscriptEvents([legacy], "concise")).toMatchObject([
      {
        kind: "channel-message",
        legacy: true,
        body: "First line\nSecond line",
        deliveredText: text,
      },
    ]);
  });
});

describe("chat-transcript-projection", () => {
  /**
   * The transcript re-projects its whole history on every input — the IndexedDB
   * journal hydrate, each `/ws/ui` catch-up frame, each live event. What these
   * cases pin is that a row object SURVIVES those passes by reference unless
   * something about that row actually changed, because a new object is a new prop
   * for a `memo()`d row and that is what made one appended event re-render a
   * thousand rows.
   *
   * `Object.is` throughout, deliberately: `toEqual` would pass on a rebuild.
   */

  function userChat(id: string, text: string, extra: Partial<UiEventWire> = {}): UiEventWire {
    return {
      id,
      eventType: "UserChat",
      payload: { type: "UserChat", userId: "user-1", text },
      source: "user",
      createdAt: `2026-08-09T10:00:0${id.slice(-1)}.000Z`,
      agentId: null,
      taskId: "task-1",
      ...extra,
    };
  }

  function agentMessage(id: string, text: string, responseId = "1"): UiEventWire {
    return {
      id,
      eventType: "AgentMessage",
      payload: { type: "AgentMessage", agentId: "3", responseId, text },
      source: "runtime",
      createdAt: `2026-08-09T10:00:0${id.slice(-1)}.000Z`,
      agentId: 3,
      taskId: "task-1",
    };
  }

  function delta(id: string, text: string, responseId = "9"): UiEventWire {
    return {
      id,
      eventType: "AgentResponseDelta",
      payload: { type: "AgentResponseDelta", agentId: "3", responseId, delta: text },
      source: "runtime",
      createdAt: `2026-08-09T10:00:0${id.slice(-1)}.000Z`,
      agentId: 3,
      taskId: "task-1",
    };
  }

  function inputSent(id: string, triggeringEventId: string): UiEventWire {
    return {
      id,
      eventType: "InputSent",
      payload: {
        type: "InputSent",
        agentId: "3",
        text: "delivered",
        timestamp: "2026-08-09T10:00:05.000Z",
        triggeringEventId,
      },
      source: "runtime",
      createdAt: "2026-08-09T10:00:05.000Z",
      agentId: 3,
      taskId: "task-1",
    };
  }

  function ids(rows: { id: string }[]): string[] {
    return rows.map((r) => r.id);
  }

  describe("createTranscriptProjector", () => {
    it("projects exactly what the one-shot mapper projects", () => {
      const wires = [userChat("e1", "hi"), inputSent("e2", "e1"), agentMessage("e3", "hello")];
      const projector = createTranscriptProjector("verbose");
      expect(projector.project(wires)).toEqual(mapUiEventWiresToTranscriptEvents(wires));
    });

    it("keeps every unaffected row when one event is appended", () => {
      const wires = [userChat("e1", "one"), agentMessage("e2", "two"), agentMessage("e3", "three")];
      const projector = createTranscriptProjector("verbose");
      const first = projector.project(wires);

      const second = projector.project([...wires, agentMessage("e4", "four")]);

      expect(ids(second)).toEqual(["e1", "e2", "e3", "e4"]);
      for (let i = 0; i < first.length; i++) {
        expect(Object.is(second[i], first[i])).toBe(true);
      }
    });

    it("survives the journal → websocket handover, where the same event arrives as a NEW object", () => {
      // The IndexedDB journal is superjson-parsed into fresh objects and the live
      // socket's copy wins on overlap, so a cache keyed on the wire object would
      // miss on the single largest commit of the load.
      const journal = [userChat("e1", "one"), agentMessage("e2", "two")];
      const projector = createTranscriptProjector("verbose");
      const first = projector.project(journal);

      const fromSocket = journal.map((w) => structuredClone(w));
      const second = projector.project(fromSocket);

      expect(journal[0]).not.toBe(fromSocket[0]);
      expect(Object.is(second[0], first[0])).toBe(true);
      expect(Object.is(second[1], first[1])).toBe(true);
    });

    it("rebuilds ONLY the delivered bubble when its InputSent lands", () => {
      const chat = userChat("e1", "queued");
      const other = agentMessage("e2", "unrelated");
      const projector = createTranscriptProjector("verbose");
      const before = projector.project([chat, other]);
      expect(before[0]).toMatchObject({ kind: "user", pending: true });

      const after = projector.project([chat, other, inputSent("e3", "e1")]);

      const deliveredRow = after.find((r) => r.id === "e1");
      expect(deliveredRow).toMatchObject({ kind: "user", pending: false });
      // The bubble changed, so it is a new object…
      expect(Object.is(deliveredRow, before[0])).toBe(false);
      // …and nothing else did.
      expect(
        Object.is(
          after.find((r) => r.id === "e2"),
          before[1],
        ),
      ).toBe(true);
    });

    it("drops a cancelled chat without disturbing its neighbours", () => {
      const chat = userChat("e1", "oops");
      const kept = agentMessage("e2", "still here");
      const projector = createTranscriptProjector("verbose");
      const before = projector.project([chat, kept]);

      const cancel: UiEventWire = {
        id: "e3",
        eventType: "UserChatCancelled",
        payload: { type: "UserChatCancelled", userId: "user-1", triggeringEventId: "e1" },
        source: "user",
        createdAt: "2026-08-09T10:00:03.000Z",
        agentId: null,
        taskId: "task-1",
      };
      const after = projector.project([chat, kept, cancel]);

      expect(ids(after)).toEqual(["e2"]);
      expect(Object.is(after[0], before[1])).toBe(true);
    });

    it("keeps identity for a row whose delta is superseded by the finalizing message", () => {
      const d1 = delta("e1", "par");
      const stable = agentMessage("e2", "earlier row", "1");
      const projector = createTranscriptProjector("verbose");
      const before = projector.project([stable, d1]);
      expect(ids(before)).toEqual(["e2", "e1"]);

      // The finalizing AgentMessage supersedes the delta: the delta row leaves,
      // the untouched row stays the same object.
      const after = projector.project([stable, d1, agentMessage("e3", "partial complete", "9")]);
      expect(ids(after)).toEqual(["e2", "e3"]);
      expect(Object.is(after[0], before[0])).toBe(true);
    });

    it("streams deltas without corrupting or re-appending their text", () => {
      // `mergeConsecutiveDeltas` mutates the row it accumulates into, and the
      // projector now hands back the SAME object each pass — so the merge has to
      // copy before it appends, or a live stream doubles its own text.
      const projector = createTranscriptProjector("verbose");
      const wires = [delta("e1", "Hel"), delta("e2", "lo ")];

      const firstPass = mergeConsecutiveDeltas(projector.project(wires));
      expect(firstPass).toHaveLength(1);
      expect(firstPass[0]).toMatchObject({ kind: "delta", delta: "Hello " });

      // Same input, projected and merged again: the text must not grow.
      const secondPass = mergeConsecutiveDeltas(projector.project(wires));
      expect(secondPass[0]).toMatchObject({ kind: "delta", delta: "Hello " });

      // One more token arrives.
      const thirdPass = mergeConsecutiveDeltas(projector.project([...wires, delta("e3", "world")]));
      expect(thirdPass[0]).toMatchObject({ kind: "delta", delta: "Hello world" });
    });

    it("keeps identity for a delta that never merges", () => {
      const projector = createTranscriptProjector("verbose");
      const wires = [delta("e1", "solo", "9"), agentMessage("e2", "unrelated", "1")];
      const first = mergeConsecutiveDeltas(projector.project(wires));
      const second = mergeConsecutiveDeltas(projector.project(wires));
      expect(Object.is(second[0], first[0])).toBe(true);
      expect(Object.is(second[1], first[1])).toBe(true);
    });

    it("dedupes a journal/socket overlap without duplicating or rebuilding rows", () => {
      // The chat merges the journal and the live stream by id before projecting;
      // what this pins is that the projector is idempotent over that merged list.
      const projector = createTranscriptProjector("verbose");
      const journal = [userChat("e1", "one"), agentMessage("e2", "two")];
      const first = projector.project(journal);
      const merged = [...journal, agentMessage("e3", "three")];
      const second = projector.project(merged);

      expect(ids(second)).toEqual(["e1", "e2", "e3"]);
      expect(Object.is(second[0], first[0])).toBe(true);
      expect(Object.is(second[1], first[1])).toBe(true);
    });

    it("lets delivery failure override an earlier InputSent projection", () => {
      const chat = userChat("e1", "do not lose this");
      const sent: UiEventWire = {
        id: "e2",
        eventType: "InputSent",
        payload: {
          type: "InputSent",
          agentId: "3",
          text: "do not lose this",
          timestamp: "2026-08-09T10:00:02.000Z",
          triggeringEventId: chat.id,
        },
        source: "runtime",
        createdAt: "2026-08-09T10:00:02.000Z",
        agentId: 3,
        taskId: "task-1",
      };
      const failed: UiEventWire = {
        id: "e3",
        eventType: "UserChatDeliveryFailed",
        payload: {
          type: "UserChatDeliveryFailed",
          triggeringEventId: chat.id,
          reason: "dropped",
        },
        source: "system",
        createdAt: "2026-08-09T10:00:03.000Z",
        agentId: 3,
        taskId: "task-1",
      };

      expect(mapUiEventWiresToTranscriptEvents([chat, sent, failed])).toMatchObject([
        {
          id: chat.id,
          pending: false,
          deliveryStatus: "delivered",
          deliveryFailure: { cause: "refused", attemptId: chat.id },
          createdAt: failed.createdAt,
        },
      ]);
    });

    it("attaches routing refusals to their bubble and rebuilds only that bubble", () => {
      const routed = (id: string, triggeringEventId: string, warnings: string[]): UiEventWire => ({
        id,
        eventType: "UserChatRouted",
        payload: {
          type: "UserChatRouted",
          triggeringEventId,
          attemptId: triggeringEventId,
          recipients: [{ agentId: 4, roleId: "auditor", wire: "auditor" }],
          failures: warnings.map((message) => ({
            recipient: { agentId: 4, roleId: "auditor", wire: "auditor" },
            cause: "refused",
            message,
          })),
          pendingRecipients: [],
        },
        source: "system",
        createdAt: `2026-08-09T10:00:0${id.slice(-1)}.000Z`,
        agentId: 1,
        taskId: "task-1",
      });
      const refused = userChat("e1", "@auditor check it");
      const clean = userChat("e2", "@reviewer check it");
      const projector = createTranscriptProjector("verbose");
      const before = projector.project([refused, clean]);
      const warning = "@auditor: validator crashed; no validation was started";
      const after = projector.project([
        refused,
        clean,
        routed("e3", "e1", [warning]),
        routed("e4", "e2", []),
      ]);

      expect(after).toMatchObject([
        {
          id: "e1",
          kind: "user",
          deliveryStatus: "delivered",
          recipientFailures: [{ cause: "refused", message: warning }],
        },
        { id: "e2", kind: "user", deliveryStatus: "delivered" },
      ]);
      expect(after[1]).toHaveProperty("recipientFailures", []);
      expect(Object.is(after[0], before[0])).toBe(false);
      const again = projector.project([
        refused,
        clean,
        routed("e3", "e1", [warning]),
        routed("e4", "e2", []),
      ]);
      expect(Object.is(again[0], after[0])).toBe(true);
      expect(Object.is(again[1], after[1])).toBe(true);
    });

    it("collapses the validation lifecycle to its latest event and keeps that row stable", () => {
      const started: UiEventWire = {
        id: "v1",
        eventType: "ValidationStarted",
        payload: {
          type: "ValidationStarted",
          validationId: "val-1",
          kind: "plan",
          validatorWire: "ts",
          attempt: 1,
        },
        source: "system",
        createdAt: "2026-08-09T10:00:01.000Z",
        agentId: null,
        taskId: "task-1",
      };
      const neighbour = agentMessage("e2", "unrelated");
      const projector = createTranscriptProjector("verbose");
      const before = projector.project([started, neighbour]);
      expect(ids(before)).toEqual(["v1", "e2"]);

      const completed: UiEventWire = {
        id: "v2",
        eventType: "ValidationCompleted",
        payload: {
          type: "ValidationCompleted",
          validationId: "val-1",
          kind: "plan",
          validatorWire: "ts",
          attempt: 1,
        },
        source: "system",
        createdAt: "2026-08-09T10:00:04.000Z",
        agentId: null,
        taskId: "task-1",
      };
      const after = projector.project([started, neighbour, completed]);

      // Started is superseded, Completed takes its place, the neighbour is
      // untouched.
      expect(ids(after)).toEqual(["e2", "v2"]);
      expect(Object.is(after[0], before[1])).toBe(true);
    });

    it("slices to the last conversation reset and keeps the surviving rows' identity", () => {
      const reset: UiEventWire = {
        id: "r1",
        eventType: "ConversationReset",
        payload: { type: "ConversationReset" },
        source: "system",
        createdAt: "2026-08-09T10:00:02.000Z",
        agentId: null,
        taskId: "task-1",
      };
      const projector = createTranscriptProjector("verbose");
      const before = projector.project([
        agentMessage("e1", "old"),
        reset,
        agentMessage("e3", "new"),
      ]);
      expect(ids(before)).toEqual(["r1", "e3"]);

      const after = projector.project([
        agentMessage("e1", "old"),
        reset,
        agentMessage("e3", "new"),
        agentMessage("e4", "newer"),
      ]);
      expect(ids(after)).toEqual(["r1", "e3", "e4"]);
      expect(Object.is(after[0], before[0])).toBe(true);
      expect(Object.is(after[1], before[1])).toBe(true);
    });
  });
});

describe("chat-transcript-directed", () => {
  /** Recipient is the wire `agentId` — that is what the server writes. */
  function systemInput(
    payload: Partial<Extract<UiEventWire["payload"], { type: "SystemInput" }>> & { kind: string },
    recipientAgentId: number | null = 7,
  ): UiEventWire {
    return uiEventWireSchema.parse({
      id: "ev-1",
      taskId: "task-1",
      agentId: recipientAgentId,
      source: "system",
      createdAt: "2026-08-17T10:00:00.000Z",
      eventType: "SystemInput",
      payload: { type: "SystemInput", text: "raw pty text", ...payload },
    });
  }

  describe("SystemInput → directed transcript row", () => {
    it("attributes the row to the SENDER and carries the recipient separately", () => {
      const ev = mapUiEventWireToTranscriptEvent(
        systemInput({
          kind: "question",
          senderAgentId: 3,
          senderWire: "coordinator",
          todoSeq: 12,
          body: "Which migration ran first?",
        }),
      );

      expect(ev).toMatchObject({
        kind: "directed",
        inputKind: "question",
        // The whole point: attribution keys off `agentId`, and the message
        // belongs under its author, not its recipient.
        agentId: 3,
        recipientAgentId: 7,
        senderWire: "coordinator",
        todoSeq: 12,
        body: "Which migration ran first?",
      });
    });

    it("carries a human sender's user id", () => {
      const ev = mapUiEventWireToTranscriptEvent(
        systemInput({
          kind: "question_answered",
          senderWire: "user_joe",
          senderUserId: "user-1",
          todoSeq: 4,
          body: "yes",
        }),
      );

      expect(ev).toMatchObject({
        kind: "directed",
        agentId: null,
        senderWire: "user_joe",
        senderUserId: "user-1",
      });
    });

    it("falls back to `text` when a comms row carries no body", () => {
      const ev = mapUiEventWireToTranscriptEvent(
        systemInput({ kind: "assignment", senderAgentId: 3, senderWire: "coordinator" }),
      );

      expect(ev).toMatchObject({ kind: "directed", body: "raw pty text" });
    });

    it("leaves a legacy comms row (no sender) as a plain system bubble", () => {
      const ev = mapUiEventWireToTranscriptEvent(systemInput({ kind: "assignment" }));

      expect(ev).toMatchObject({
        kind: "system",
        inputKind: "assignment",
        text: "raw pty text",
        // Legacy rows keep the recipient as `agentId` — today's rendering, unchanged.
        agentId: 7,
      });
    });

    it("leaves a non-comms kind as a system bubble even with a sender", () => {
      const ev = mapUiEventWireToTranscriptEvent(
        systemInput({ kind: "review_notice", senderAgentId: 3, senderWire: "coordinator" }),
      );

      expect(ev).toMatchObject({ kind: "system", inputKind: "review_notice" });
    });
  });
});

describe("chat-transcript-history", () => {
  const at = (s: number) => `2026-10-15T10:00:${String(s).padStart(2, "0")}.000Z`;

  function agent(id: string, s: number): ChatTranscriptEvent {
    return { id, kind: "agent", text: id, createdAt: at(s), agentId: 3 };
  }

  function reset(id: string, s: number): ChatTranscriptEvent {
    return { id, kind: "reset", createdAt: at(s), agentId: null };
  }

  function wire(id: string, s: number, payload: UiEventWire["payload"]): UiEventWire {
    const system =
      payload.type.startsWith("Validation") ||
      payload.type.startsWith("Channel") ||
      payload.type === "ConversationReset";
    return {
      id,
      eventType: payload.type,
      payload,
      source: system ? "system" : "runtime",
      createdAt: at(s),
      agentId: system ? null : 3,
      taskId: "task-1",
    };
  }

  const loaderA: LoadPreviousSession = () => Promise.resolve([]);
  const loaderB: LoadPreviousSession = () => Promise.resolve([]);

  describe("mergeSessionHistory", () => {
    const live = [reset("r2", 20), agent("live", 21)];
    const pages = new Map([
      ["r2", [reset("r1", 10), agent("mid", 11)]],
      ["r1", [agent("old", 1)]],
    ]);

    function loadedState() {
      let state = emptySessionHistory(loaderA);
      state = withSessionLoaded(state, loaderA, "r2", []);
      state = withSessionLoaded(state, loaderA, "r1", []);
      return state;
    }

    it("merges each expanded session reachable from the live rows and marks it as history", () => {
      const state = loadedState();
      const merged = mergeSessionHistory(live, pages, state.expanded);
      expect(merged.events.map((ev) => ev.id)).toEqual(["r2", "live", "r1", "mid", "old"]);
      expect([...merged.historyIds].sort()).toEqual(["mid", "old", "r1"]);
    });

    it("hides the whole subtree when the newest session collapses and restores it on re-expand", () => {
      let state = withSessionExpanded(loadedState(), loaderA, "r2", false);
      const collapsed = mergeSessionHistory(live, pages, state.expanded);
      expect(collapsed.events.map((ev) => ev.id)).toEqual(["r2", "live"]);
      expect(collapsed.historyIds.size).toBe(0);

      state = withSessionExpanded(state, loaderA, "r2", true);
      expect(mergeSessionHistory(live, pages, state.expanded).events.map((ev) => ev.id)).toEqual([
        "r2",
        "live",
        "r1",
        "mid",
        "old",
      ]);
    });
  });

  describe("session history scope", () => {
    it("reads as empty under a new loader, so a changed filter or verbosity shows no old rows", () => {
      const state = withSessionLoaded(emptySessionHistory(loaderA), loaderA, "r2", [
        wire("a1", 1, { type: "AgentMessage", agentId: "3", responseId: "1", text: "history" }),
      ]);
      const scoped = historyForScope(state, loaderB);
      expect(scoped.entries.size).toBe(0);
      expect(scoped.expanded.size).toBe(0);
      expect(
        mergeSessionHistory(
          [reset("r2", 2)],
          projectSessionHistory(scoped.entries, "verbose"),
          scoped.expanded,
        ).events,
      ).toHaveLength(1);
    });

    it("drops a load that resolves after the scope changed", () => {
      const pending = withSessionLoading(emptySessionHistory(loaderA), loaderA, "r2");
      // The filter changes and the new scope opens nothing yet.
      const switched = withSessionLoading(pending, loaderB, "r9");
      const late = withSessionLoaded(switched, loaderA, "r2", [
        wire("a1", 1, { type: "AgentMessage", agentId: "3", responseId: "1", text: "history" }),
      ]);
      expect(late).toBe(switched);
      expect(late.entries.get("r2")).toBeUndefined();
      expect(withSessionLoadFailed(switched, loaderA, "r9")).toBe(switched);
    });
  });

  describe("previous-session page projection", () => {
    it("collapses the validation lifecycle like the live transcript", () => {
      const page = [
        wire("v1", 1, {
          type: "ValidationStarted",
          validationId: "val-1",
          kind: "plan",
          validatorWire: "ts",
          attempt: 1,
        }),
        wire("v2", 4, {
          type: "ValidationCompleted",
          validationId: "val-1",
          kind: "plan",
          validatorWire: "ts",
          attempt: 1,
        }),
      ];
      expect(mapUiEventWiresToTranscriptEvents(page).map((ev) => ev.id)).toEqual(["v2"]);
    });
  });
});

describe("question submission handoff", () => {
  it("orders mixed pending commands together and retires only confirmed question overlays", async () => {
    const { entry } = await import("../helpers/client-commands");
    const { pendingTranscriptCommands, withQuestionSubmissions } =
      await import("@/lib/question-submission");
    const chat = entry({
      commandId: "chat",
      kind: "sendCoordinatorInput",
      surface: "chat",
      createdAt: 1,
    });
    const plan = entry({ commandId: "plan", kind: "approvePlan", surface: "plan", createdAt: 2 });
    const answer = entry({
      commandId: "answer",
      kind: "answerUserQuestion",
      surface: "question",
      createdAt: 3,
    });
    const commands = [answer, chat, plan];
    expect(pendingTranscriptCommands([], commands)).toEqual([chat, plan, answer]);
    const { groupTranscriptDisplayItems, firstEventOfDisplayItem } =
      await import("@/lib/chat-transcript-groups");
    const { withPendingTranscriptCommands } = await import("@/lib/question-submission");
    const { transcriptWindowItems } = await import("@/lib/chat-transcript-window");
    const events = withQuestionSubmissions([], commands);
    const items = withPendingTranscriptCommands(groupTranscriptDisplayItems(events), commands);
    expect(items.map((item) => firstEventOfDisplayItem(item)?.id)).toEqual([
      "command:chat",
      "command:plan",
      "command:answer",
    ]);
    expect(transcriptWindowItems(events, items).map((item) => item.key)).toEqual([
      "command:chat",
      "command:plan",
      "command:answer",
    ]);
    const admitted: ChatTranscriptEvent = {
      id: "admitted-first-chat",
      kind: "user",
      userId: "user-1",
      text: "First chat admitted after later commands were queued",
      pending: true,
      agentId: null,
      createdAt: new Date(1000).toISOString(),
    };
    const partialEvents = withQuestionSubmissions([admitted], commands);
    const partialItems = withPendingTranscriptCommands(
      groupTranscriptDisplayItems(partialEvents),
      commands,
    );
    expect(partialItems.map((item) => firstEventOfDisplayItem(item)?.id)).toEqual([
      admitted.id,
      "command:chat",
      "command:plan",
      "command:answer",
    ]);
    const provisional = withQuestionSubmissions([], [answer])[0];
    if (provisional?.kind !== "directed") throw new Error("Missing provisional answer");
    const confirmed = { ...provisional, pendingCommand: undefined };
    expect(pendingTranscriptCommands([confirmed], commands)).toEqual([chat, plan]);
    expect(commands).toEqual([answer, chat, plan]);
    const tied = [
      { ...plan, createdAt: 1 },
      { ...chat, createdAt: 1 },
    ];
    expect(pendingTranscriptCommands([], tied)).toEqual(tied);
  });

  it("keeps one command-keyed answer when confirmation precedes overlay retirement", async () => {
    const { entry } = await import("../helpers/client-commands");
    const { withQuestionSubmissions, questionRowKey, questionHasAnswer } =
      await import("@/lib/question-submission");
    const pending = entry({
      kind: "answerUserQuestion",
      surface: "question",
      payload: { todoSeq: 7, answers: ["Answer"] },
      draft: { values: { recipientAgentId: 3 } },
    });
    const provisional = withQuestionSubmissions([], [pending])[0];
    if (!provisional) throw new Error("Missing provisional answer");
    const wire: UiEventWire = {
      id: "answer-event",
      taskId: "task-1",
      agentId: 3,
      source: "system",
      eventType: "SystemInput",
      createdAt: "2026-10-20T10:00:00.000Z",
      payload: {
        type: "SystemInput",
        kind: "question_answered",
        commandId: pending.commandId,
        todoSeq: 7,
        senderUserId: pending.userId,
        senderWire: "user_alice",
        body: "Answer",
        text: "Answer",
      },
    };
    const confirmed = mapUiEventWireToTranscriptEvent(wire);
    if (!confirmed) throw new Error("Missing confirmed answer");
    expect(questionRowKey(provisional)).toBe(questionRowKey(confirmed));
    expect(withQuestionSubmissions([confirmed], [pending])).toEqual([confirmed]);
    expect(withQuestionSubmissions([confirmed], [])).toEqual([confirmed]);
    expect(questionHasAnswer([wire], "task-1", 7)).toBe(true);
    expect(questionHasAnswer([wire], "task-1", 8)).toBe(false);
    expect(questionHasAnswer([wire], "task-2", 7)).toBe(false);
    expect(questionHasAnswer([], "task-1", 7)).toBe(false);
  });

  it.each([null, 3])("keeps multi-question bodies identical with parent %s", async (parentSeq) => {
    const { entry } = await import("../helpers/client-commands");
    const { withQuestionSubmissions, questionRowKey } = await import("@/lib/question-submission");
    const { buildAnswerPayload } = await import("@/server/engine/messages/delivery");
    const { matchQuestionAnswers } = await import("@/lib/question-answer");
    const questions = ["Ship this change?", "Wait for the migration? " + "x".repeat(60)];
    const answers = ["Yes\n\nAfter review.", "No"];
    const pending = entry({
      kind: "answerUserQuestion",
      surface: "question",
      payload: { todoSeq: 7, answers },
      draft: {
        values: {
          recipientAgentId: 3,
          questionContents: questions,
          questionSenderWire: "user_alice",
          questionParentSeq: parentSeq,
        },
      },
    });
    const answered = matchQuestionAnswers(questions, answers);
    if (!answered) throw new Error("Answers do not match the questions");
    const { resolution } = buildAnswerPayload(7, answered, "user_alice", parentSeq);
    const parent = parentSeq === null ? "" : " (re: blocker #3)";
    expect(resolution).toBe(
      `[question #7 answered] by user_alice${parent}:\n1. Ship this change?: Yes\n\nAfter review.\n2. ${questions[1]?.slice(0, 50)}…: No`,
    );
    const provisional = withQuestionSubmissions([], [pending])[0];
    if (provisional?.kind !== "directed") throw new Error("Missing provisional answer");
    expect(provisional.body).toBe(resolution);
    const confirmed = {
      ...provisional,
      id: "confirmed-answer",
      body: resolution,
      pendingCommand: undefined,
    };
    expect(questionRowKey(provisional)).toBe(questionRowKey(confirmed));
    expect(withQuestionSubmissions([confirmed], [pending])).toEqual([confirmed]);
    // Durable draft metadata renders the same body after a page reload.
    expect(withQuestionSubmissions([], [{ ...pending, state: "accepted" }])[0]).toMatchObject({
      body: resolution,
    });
  });

  it("retains submissions independently of todo disappearance and drops refused or slice-settled rows", async () => {
    const { entry } = await import("../helpers/client-commands");
    const { withQuestionSubmissions } = await import("@/lib/question-submission");
    const dismiss = entry({
      kind: "dismissUserQuestion",
      surface: "question",
      payload: { todoSeq: 7, message: "Later" },
    });
    expect(withQuestionSubmissions([], [dismiss])).toMatchObject([
      { body: "Later", pendingCommand: dismiss, recipientAgentId: null },
    ]);
    expect(withQuestionSubmissions([], [])).toEqual([]);
  });
});

it.each(["not_delivered", "cancellation_unconfirmed"] as const)(
  "projects %s on cached and replayed system instructions",
  (status) => {
    const original: UiEventWire = {
      id: "instruction",
      taskId: "task",
      agentId: 1,
      createdAt: "2026-10-25T00:00:00Z",
      source: "system",
      eventType: "SystemInput",
      payload: {
        type: "SystemInput",
        kind: "review_notice",
        text: "Fix old head",
        pendingInputId: "pending",
      },
    };
    const marker: UiEventWire = {
      ...original,
      id: "suppression",
      eventType: "SystemInputSuppressed",
      payload: {
        type: "SystemInputSuppressed",
        pendingInputId: "pending",
        systemInputEventIds: [original.id],
        status,
        reason: "dropped",
      },
    };
    const projector = createTranscriptProjector("verbose");
    expect(projector.project([original])[0]?.kind).toBe("system");
    const rows = projector.project([original, marker]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "system",
      text: "Fix old head",
      deliveryFailure:
        status === "not_delivered"
          ? "Not delivered (dropped)"
          : "Cancelled — delivery unconfirmed (dropped)",
    });
    expect(projector.project([original, marker])[0]).toBe(rows[0]);
    expect(mapUiEventWiresToTranscriptEvents([original, marker])).toEqual(rows);
    expect(mapUiEventWiresToTranscriptEvents([marker])[0]).toMatchObject({ kind: "error" });
  },
);

it.each(["not_delivered", "cancellation_unconfirmed"] as const)(
  "skips unknown inputs and shows only generic %s suppression in live and cached projections",
  (status) => {
    const original: UiEventWire = {
      id: "unknown-original",
      taskId: "task",
      agentId: 1,
      createdAt: "2026-10-25T00:00:00Z",
      source: "system",
      eventType: "SystemInput",
      payload: {
        type: "SystemInput",
        kind: "unknown_retired_kind",
        text: "SECRET skipped instruction",
        pendingInputId: "pending",
      },
    };
    const marker: UiEventWire = {
      ...original,
      id: "suppression",
      eventType: "SystemInputSuppressed",
      payload: {
        type: "SystemInputSuppressed",
        pendingInputId: "pending",
        systemInputEventIds: [original.id],
        status,
        reason: "dropped",
      },
    };
    const projector = createTranscriptProjector("verbose");
    expect(projector.project([original])).toEqual([]);
    expect(mapUiEventWiresToTranscriptEvents([original])).toEqual([]);
    const fallback = mapUiEventWiresToTranscriptEvents([marker]);
    expect(fallback).toMatchObject([
      {
        kind: "error",
        message: `System input ${status === "not_delivered" ? "not delivered" : "cancelled — delivery unconfirmed"} (dropped)`,
      },
    ]);
    for (const input of [
      [original, marker],
      [structuredClone(original), structuredClone(marker)],
      [marker],
    ]) {
      expect(projector.project(input)).toEqual(fallback);
      expect(mapUiEventWiresToTranscriptEvents(input)).toEqual(fallback);
      expect(JSON.stringify(projector.project(input))).not.toContain("SECRET");
    }
  },
);

it("shows a suppression only on a visible row in concise, where hidden inputs never arrive", () => {
  const original: UiEventWire = {
    id: "assignment",
    taskId: "task",
    agentId: 1,
    createdAt: "2026-10-25T00:00:00Z",
    source: "system",
    eventType: "SystemInput",
    payload: {
      type: "SystemInput",
      kind: "assignment",
      text: "Audit the schema",
      pendingInputId: "pending",
    },
  };
  const suppression = (target: string): UiEventWire => ({
    ...original,
    id: "suppression",
    eventType: "SystemInputSuppressed",
    payload: {
      type: "SystemInputSuppressed",
      pendingInputId: "pending",
      systemInputEventIds: [target],
      status: "not_delivered",
      reason: "deliberate_stop",
    },
  });
  // Concise drops a nudge server-side; its marker arrives with no target.
  const marker = suppression("hidden-nudge");
  const placed = suppression(original.id);

  expect(createTranscriptProjector("concise").project([marker])).toEqual([]);
  expect(mapUiEventWiresToTranscriptEvents([marker], "concise")).toEqual([]);
  expect(
    projectSessionHistory(new Map([["reset", { loading: false, page: [marker] }]]), "concise").get(
      "reset",
    ),
  ).toEqual([]);
  expect(createTranscriptProjector("concise").project([original, placed])).toMatchObject([
    {
      kind: "system",
      text: "Audit the schema",
      deliveryFailure: "Not delivered (deliberate_stop)",
    },
  ]);
  // Verbose keeps the standalone fallback.
  expect(createTranscriptProjector("verbose").project([marker])).toMatchObject([
    { kind: "error", message: "System input not delivered (deliberate_stop)" },
  ]);
});

describe("delivery failure placement", () => {
  const at = (n: number) => `2026-10-25T00:00:0${String(n)}Z`;
  const comments: UiEventWire = {
    id: "comments",
    taskId: "task",
    agentId: null,
    createdAt: at(0),
    source: "user",
    eventType: "UserDocumentDiffComments",
    payload: {
      type: "UserDocumentDiffComments",
      userId: "user",
      target: {
        kind: "revision_diff",
        documentRef: "unc://p/document/6",
        fromRef: "unc://p/document/6-7",
        toRef: "unc://p/document/6-8",
      },
      commentCount: 1,
      comments: [{ field: "body", side: "after", line: 44, quote: "howto", body: "discussion" }],
    },
  };
  const wrapper: UiEventWire = {
    id: "wrapper",
    taskId: "task",
    agentId: 1,
    createdAt: at(1),
    source: "system",
    eventType: "SystemInput",
    payload: {
      type: "SystemInput",
      kind: "document_comments",
      text: "The user commented on document diff",
      pendingInputId: "pending",
    },
  };
  const marker = (ids: string[]): UiEventWire => ({
    id: "marker",
    taskId: "task",
    agentId: 1,
    createdAt: at(2),
    source: "system",
    eventType: "SystemInputSuppressed",
    payload: {
      type: "SystemInputSuppressed",
      pendingInputId: "pending",
      systemInputEventIds: ids,
      status: "not_delivered",
      reason: "dropped",
    },
  });
  const failed = (rows: ChatTranscriptEvent[]) =>
    rows.filter((row) => "deliveryFailure" in row && row.deliveryFailure !== undefined);

  it("projects feedback on a document diff even without anchored comments", () => {
    if (comments.payload.type !== "UserDocumentDiffComments") throw new Error("fixture type");
    expect(
      mapUiEventWiresToTranscriptEvents([
        {
          ...comments,
          payload: { ...comments.payload, comments: [], commentCount: 0, feedback: "Overall note" },
        },
      ]),
    ).toMatchObject([
      {
        kind: "user-act",
        variant: "document-commented",
        commentCount: 0,
        feedback: "Overall note",
      },
    ]);
  });

  it("marks only the person's comment when its wrapper is shown too", () => {
    const rows = mapUiEventWiresToTranscriptEvents([
      comments,
      wrapper,
      marker([comments.id, wrapper.id]),
    ]);
    expect(failed(rows).map((row) => row.id)).toEqual([comments.id]);
    expect(rows.find((row) => row.id === wrapper.id)).toMatchObject({ kind: "system" });
    expect(rows.some((row) => row.id === "marker")).toBe(false);
  });

  it("marks the comment in concise chat, where the wrapper is filtered out", () => {
    const rows = mapUiEventWiresToTranscriptEvents([comments, marker([comments.id, wrapper.id])]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: comments.id,
      kind: "user-act",
      deliveryFailure: "Not delivered (dropped)",
    });
  });

  it("shows the red marker row when the original renders no row", () => {
    const review: UiEventWire = {
      ...wrapper,
      payload: { ...wrapper.payload, kind: "memory_review" } as UiEventWire["payload"],
    };
    const rows = mapUiEventWiresToTranscriptEvents([review, marker([review.id])]);
    expect(rows).toEqual([expect.objectContaining({ id: "marker", kind: "error" })]);
  });

  it("marks a directed reply whose delivered text differs from what was written", () => {
    const answer: UiEventWire = {
      ...wrapper,
      id: "answer",
      payload: {
        type: "SystemInput",
        kind: "question_answered",
        text: "[question #3 answered] by user_joe:\nyes",
        body: "yes",
        senderWire: "user_joe",
        senderUserId: "user",
        pendingInputId: "pending",
      },
    };
    const rows = mapUiEventWiresToTranscriptEvents([answer, marker([answer.id])]);
    expect(rows).toEqual([
      expect.objectContaining({
        kind: "directed",
        body: "yes",
        deliveredText: "[question #3 answered] by user_joe:\nyes",
        deliveryFailure: "Not delivered (dropped)",
      }),
    ]);
  });
});
