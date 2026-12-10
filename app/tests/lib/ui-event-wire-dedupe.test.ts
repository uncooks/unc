import { describe, expect, it } from "vitest";
import {
  type UiEventWire,
  parseUiProvideAnswersAck,
  serializeUiWsMessage,
  uiWsMessageSchema,
  uiEventWireSchema,
  systemInputKindEnum,
} from "@/lib/ui-event-wire";
import { stripSupersededDeltasFromWireEvents } from "@/lib/ui-event-wire-dedupe";
import { isSystemInputKind } from "@/lib/is-system-input-kind";
import { pendingAgentInputKindEnum } from "@/server/db/schema";
import { parseUserSignalFrameJson, userSignalSchema, type UserSignal } from "@/lib/user-event-wire";
import { readFileSync } from "node:fs";

describe("ui-event-wire-dedupe", () => {
  describe("stripSupersededDeltasFromWireEvents", () => {
    it("removes deltas when an AgentMessage with the same responseId exists", () => {
      const events = [makeDelta("d1", "x", "3"), makeMessage("m1", "full", "3")];
      const out = stripSupersededDeltasFromWireEvents(events);
      expect(out.map((e) => e.id)).toEqual(["m1"]);
    });

    it("keeps the full multiline prose before a question once, dropping its first-line delta", () => {
      const prose =
        "Got it. acme, example and the VPN are out.\n\n| kind | purpose |\n|---|---|\n| host | machines |\n\nApprove the taxonomy above?";
      const events = [
        makeDelta("d1", "Got it. acme, example and the VPN are out.", "8"),
        makeMessage("m1", prose, "8"),
      ];
      const out = stripSupersededDeltasFromWireEvents(events);
      expect(out.map((e) => e.eventType)).toEqual(["AgentMessage"]);
      expect(out.map((e) => (e.payload.type === "AgentMessage" ? e.payload.text : null))).toEqual([
        prose,
      ]);
    });

    it("keeps deltas when no matching AgentMessage", () => {
      const events = [makeDelta("d1", "chunk", "9")];
      const out = stripSupersededDeltasFromWireEvents(events);
      expect(out).toHaveLength(1);
    });
  });

  function makeDelta(id: string, delta: string, responseId: string) {
    const ev: UiEventWire = {
      id,
      taskId: "t",
      agentId: 1,
      source: "runtime",
      eventType: "AgentResponseDelta",
      createdAt: new Date().toISOString(),
      payload: { delta, responseId, type: "AgentResponseDelta", agentId: "1" },
    };
    return ev;
  }

  function makeMessage(id: string, text: string, responseId: string) {
    const ev: UiEventWire = {
      id,
      taskId: "t",
      agentId: 1,
      source: "runtime",
      eventType: "AgentMessage",
      createdAt: new Date().toISOString(),
      payload: { text, responseId, type: "AgentMessage", agentId: "1" },
    };
    return ev;
  }
});

describe("ui-event-wire-provide-answers", () => {
  describe("provideAnswers request correlation", () => {
    it("requires a stable request id on the browser command", () => {
      const requestId = crypto.randomUUID();
      const encoded = serializeUiWsMessage({
        type: "provideAnswers",
        requestId,
        agentId: "42",
        answers: [{ type: "freeText", text: "Use the revised layout" }],
      });

      expect(uiWsMessageSchema.parse(JSON.parse(encoded))).toMatchObject({ requestId });
      expect(
        uiWsMessageSchema.safeParse({
          type: "provideAnswers",
          agentId: "42",
          answers: [{ type: "freeText", text: "Use the revised layout" }],
        }).success,
      ).toBe(false);
    });

    it("parses correlated success and failure acknowledgements", () => {
      const requestId = crypto.randomUUID();
      expect(parseUiProvideAnswersAck({ type: "ProvideAnswersAck", requestId, ok: true })).toEqual({
        type: "ProvideAnswersAck",
        requestId,
        ok: true,
      });
      expect(
        parseUiProvideAnswersAck({
          type: "ProvideAnswersAck",
          requestId,
          ok: false,
          error: "wireframe is unavailable",
        }),
      ).toEqual({
        type: "ProvideAnswersAck",
        requestId,
        ok: false,
        error: "wireframe is unavailable",
      });
      expect(
        parseUiProvideAnswersAck({
          type: "ProvideAnswersAck",
          requestId: crypto.randomUUID(),
          ok: false,
          error: "wireframe is unavailable",
          extra: true,
        }),
      ).toBeNull();
    });
  });
});

describe("ui-event-wire-system-input", () => {
  describe("ui-event-wire SystemInput schema", () => {
    const createPayload = (kind: string, text = "Test") => ({
      id: "test-id",
      taskId: "task-123",
      agentId: 42,
      source: "system" as const,
      createdAt: new Date().toISOString(),
      eventType: "SystemInput",
      payload: { type: "SystemInput", kind, text },
    });

    describe("uiEventWireSchema parsing for SystemInput kinds", () => {
      it("parses SystemInput with a valid kind", () => {
        const result = uiEventWireSchema.safeParse(createPayload("assignment"));
        expect(result.success).toBe(true);
      });

      it("replays a stored finish_task nudge", () => {
        const result = uiEventWireSchema.safeParse(createPayload("finish_task_nudge"));
        expect(result.success).toBe(true);
        expect(result.success && result.data.payload).toMatchObject({
          type: "SystemInput",
          kind: "finish_task_nudge",
        });
      });

      it("parses SystemInput with an unknown kind outside the active registry", () => {
        const kind = "not_a_real_kind";
        const result = uiEventWireSchema.safeParse(createPayload(kind));
        expect(result.success).toBe(true);
        expect(result.success && result.data.payload).toMatchObject({ type: "SystemInput", kind });
        expect(isSystemInputKind(kind)).toBe(false);
        expect(isSystemInputKind("assignment")).toBe(true);
      });

      it("rejects SystemInput with a non-string kind", () => {
        const event = createPayload("assignment");
        const result = uiEventWireSchema.safeParse({
          ...event,
          payload: { ...event.payload, kind: 42 },
        });
        expect(result.success).toBe(false);
      });
    });

    describe("schema structure validation", () => {
      it("requires taskId in event", () => {
        const payload = {
          id: "test-id",
          agentId: 42,
          source: "system" as const,
          createdAt: new Date().toISOString(),
          eventType: "SystemInput",
          payload: { type: "SystemInput", kind: "assignment", text: "Test" },
        };
        const result = uiEventWireSchema.safeParse(payload);
        expect(result.success).toBe(false);
      });

      it("requires kind in SystemInput payload", () => {
        const payload = {
          id: "test-id",
          taskId: "task-123",
          agentId: 42,
          source: "system" as const,
          createdAt: new Date().toISOString(),
          eventType: "SystemInput",
          payload: { type: "SystemInput", text: "Test" },
        };
        const result = uiEventWireSchema.safeParse(payload);
        expect(result.success).toBe(false);
      });

      it("requires text in SystemInput payload", () => {
        const payload = {
          id: "test-id",
          taskId: "task-123",
          agentId: 42,
          source: "system" as const,
          createdAt: new Date().toISOString(),
          eventType: "SystemInput",
          payload: { type: "SystemInput", kind: "assignment" },
        };
        const result = uiEventWireSchema.safeParse(payload);
        expect(result.success).toBe(false);
      });
    });

    describe("structured comms fields", () => {
      const withFields = (extra: Record<string, string | number>) => ({
        ...createPayload("question"),
        payload: { type: "SystemInput", kind: "question", text: "Test", ...extra },
      });

      it("round-trips every structured field", () => {
        const result = uiEventWireSchema.safeParse(
          withFields({
            senderAgentId: 3,
            senderWire: "coordinator",
            senderUserId: "user-1",
            todoSeq: 12,
            body: "the question",
          }),
        );
        expect(result.success).toBe(true);
        expect(result.success && result.data.payload).toMatchObject({
          senderAgentId: 3,
          senderWire: "coordinator",
          senderUserId: "user-1",
          todoSeq: 12,
          body: "the question",
        });
      });

      it("parses a legacy payload that carries none of them", () => {
        const result = uiEventWireSchema.safeParse(createPayload("question"));
        expect(result.success).toBe(true);
        expect(result.success && "senderWire" in result.data.payload).toBe(false);
      });

      // The payload is `.strict()`, which is the only thing keeping a
      // misspelled field from being silently dropped at the boundary.
      it("still rejects an unknown field", () => {
        const result = uiEventWireSchema.safeParse(withFields({ senderWirre: "coordinator" }));
        expect(result.success).toBe(false);
      });

      it("round-trips integration presentation and rejects unknown nested keys", () => {
        const original = createPayload("integration_delivery", "Framed input");
        const integration = {
          provider: "slack",
          eventType: "slack.thread_reply",
          channel: { id: "channel-1", provider: "slack", kind: "thread", closed: true },
          author: { kind: "member", userId: "user-1", providerUserId: "U123" },
        };
        const wire = {
          ...original,
          payload: { ...original.payload, body: "A reply", integration },
        };
        expect(uiEventWireSchema.parse(wire).payload).toEqual(wire.payload);
        for (const malformed of [
          { ...integration, extra: true },
          { ...integration, channel: { ...integration.channel, coordinates: {} } },
          { ...integration, author: { ...integration.author, extra: true } },
          { ...integration, url: "https://example.com/message" },
        ]) {
          expect(
            uiEventWireSchema.safeParse({
              ...wire,
              payload: { ...wire.payload, integration: malformed },
            }).success,
          ).toBe(false);
        }
      });
    });

    describe("parity between pendingAgentInputKindEnum and systemInputKindEnum", () => {
      it("every pendingAgentInputKindEnum member is in systemInputKindEnum", () => {
        const systemInputOptions = systemInputKindEnum.options;
        for (const kind of pendingAgentInputKindEnum) {
          expect(systemInputOptions).toContain(kind);
        }
      });
    });
  });

  it("preserves browser command correlation on a directed question answer", () => {
    expect(
      uiEventWireSchema.parse({
        id: "answer",
        taskId: "task",
        agentId: 42,
        source: "system",
        eventType: "SystemInput",
        createdAt: new Date(0).toISOString(),
        payload: {
          type: "SystemInput",
          kind: "question_answered",
          text: "yes",
          commandId: "answer-command",
        },
      }).payload,
    ).toMatchObject({ commandId: "answer-command" });
  });
});

describe("user-event-wire-notices", () => {
  /**
   * The `noticesChanged` frame on `/ws/user`.
   *
   * This wire is bare signal JSON, NOT superjson — the client parses it with
   * `parseUserSignalFrameJson` — so anything non-primitive has to survive a
   * `JSON.stringify` round trip explicitly.
   */

  const frame: UserSignal = {
    type: "noticesChanged",
    accountId: "acc-1",
    issuedAt: new Date("2026-03-01T12:00:00.000Z"),
    notices: [
      {
        key: "duplicateGitEmail:acc-1:shared@example.com",
        kind: "duplicateGitEmail",
        level: "warning",
        message:
          "You share the git email shared@example.com with bob on app. GitHub and GitLab attribute those commits to a single account.",
        fingerprint: "4bd077298a33b4a52d0cd029cd2737771625b150a87a02b574824ff8527b9dc11",
        action: { type: "accountSettings", tab: "profile", label: "Change git email" },
      },
    ],
  };

  describe("noticesChanged wire frame", () => {
    it("round-trips through JSON with issuedAt still a Date", () => {
      const parsed = parseUserSignalFrameJson(JSON.stringify(frame));
      expect(parsed.kind).toBe("signal");
      if (parsed.kind !== "signal" || parsed.signal.type !== "noticesChanged") {
        throw new Error("expected a noticesChanged signal");
      }
      // `z.coerce.date()` — the ISO string the stringify produced has to come back
      // as a Date, or the store's ordering comparison silently does string maths.
      expect(parsed.signal.issuedAt).toBeInstanceOf(Date);
      expect(parsed.signal.issuedAt.toISOString()).toBe("2026-03-01T12:00:00.000Z");
      expect(parsed.signal.accountId).toBe("acc-1");
      expect(parsed.signal.notices).toEqual(frame.notices);
    });

    it("carries no mute field", () => {
      // The regression this guards: putting `mutedUntil` (or any expiry) on the
      // wire moves visibility back onto the client and creates a second authority.
      const encoded = JSON.parse(JSON.stringify(frame)) as {
        notices: Record<string, string>[];
      };
      for (const notice of encoded.notices) {
        expect(Object.keys(notice)).not.toContain("mutedUntil");
      }
    });

    it("rejects an unknown level or a malformed kind, and accepts any well-formed kind", () => {
      // The union is `.strict()` and closed: a malformed frame is dropped whole,
      // so both halves of a schema change have to ship together.
      const badLevel = { ...frame, notices: [{ ...frame.notices[0], level: "critical" }] };
      expect(userSignalSchema.safeParse(JSON.parse(JSON.stringify(badLevel))).success).toBe(false);

      const badKind = { ...frame, notices: [{ ...frame.notices[0], kind: "Not-a-kind" }] };
      expect(userSignalSchema.safeParse(JSON.parse(JSON.stringify(badKind))).success).toBe(false);

      // Kinds registered through `registerNoticeSource` live only in the
      // server's registry, so the wire admits any name of the right shape.
      const registeredKind = {
        ...frame,
        notices: [{ ...frame.notices[0], kind: "downstreamKind" }],
      };
      expect(userSignalSchema.safeParse(JSON.parse(JSON.stringify(registeredKind))).success).toBe(
        true,
      );

      const extraKey = { ...frame, unexpected: true };
      expect(userSignalSchema.safeParse(JSON.parse(JSON.stringify(extraKey))).success).toBe(false);
    });

    it("round-trips dismissible: false and rejects dismissible: true", () => {
      const pinned = {
        ...frame,
        notices: [
          {
            key: "serverRestarting:acc-1:restart",
            kind: "serverRestarting" as const,
            level: "info" as const,
            message: "The server is restarting.",
            fingerprint: "restart",
            dismissible: false as const,
          },
        ],
      };
      const parsed = parseUserSignalFrameJson(JSON.stringify(pinned));
      if (parsed.kind !== "signal" || parsed.signal.type !== "noticesChanged") {
        throw new Error("expected a noticesChanged signal");
      }
      expect(parsed.signal.notices[0]?.dismissible).toBe(false);

      // Absent already means dismissible, so `true` has no meaning on the wire.
      const explicit = { ...pinned, notices: [{ ...pinned.notices[0], dismissible: true }] };
      expect(userSignalSchema.safeParse(JSON.parse(JSON.stringify(explicit))).success).toBe(false);
    });

    it("accepts a frame with no notices — that is how the bar clears", () => {
      const empty = { ...frame, notices: [] };
      const parsed = parseUserSignalFrameJson(JSON.stringify(empty));
      expect(parsed.kind).toBe("signal");
    });
  });
});

describe("notices-freshness", () => {
  /**
   * The `noticesChanged` delivery contract, pinned against source text.
   *
   * The failure this guards is silent in every other layer: the signal union is
   * closed and `.strict()`, so a frame whose handler was deleted is dropped by
   * `safeParse` with no error anywhere — the bar just stops updating. Same shape
   * as `document-freshness.test.ts`.
   */

  const clientSource = readFileSync(
    new URL("../../src/contexts/user-ui-events.tsx", import.meta.url),
    "utf8",
  );
  const connectionSource = readFileSync(
    new URL("../../src/server/ui/user-connection.ts", import.meta.url),
    "utf8",
  );
  const publisherSource = readFileSync(
    new URL("../../src/server/engine/user-signals.ts", import.meta.url),
    "utf8",
  );

  describe("noticesChanged delivery contract", () => {
    it("the client routes the frame to the notice store", () => {
      expect(clientSource).toContain('case "noticesChanged":');
      expect(clientSource).toContain("noticesSink?.(");
    });

    it("the socket sends a frame on connect", () => {
      // Notices are pushed, not fetched, so they are not covered by the client's
      // reconnect blanket-invalidate of tRPC queries. Without this send, a
      // reconnecting tab never learns the current set.
      expect(connectionSource).toContain("collectNotices");
      expect(connectionSource).toContain('"noticesChanged"');
    });

    it("the connect path catches its own errors", () => {
      // A throw inside `wireUserSocket` closes the socket 1011 and the client
      // reconnects in 2s — so an unguarded broken source is a reconnect storm,
      // not a single error.
      const connectBlock = connectionSource.slice(connectionSource.indexOf("try {"));
      expect(connectBlock).toContain("Failed to send the connect-time notices frame");
    });

    it("the publisher iterates sequentially, never Promise.all", () => {
      // Each iteration runs collectNotices plus a publish that opens its own
      // transaction; a parallel map over a 25-member org would try to check out
      // 25 pooled connections at once (POOL_MAX is 20).
      const start = publisherSource.indexOf(
        "export async function publishNoticesToConnectedMembers",
      );
      expect(start).toBeGreaterThan(-1);
      const body = publisherSource.slice(start, start + 1200);
      expect(body).toContain("for (const userId of userIds)");
      expect(body).not.toContain("Promise.all");
    });
  });
});
