import { isEventVisibleForTaskKind } from "@/lib/task-agent-filter";
import { describe, expect, it } from "vitest";
import {
  mapUiEventWireToTranscriptEvent,
  mergeConsecutiveDeltas,
  type ChatTranscriptEvent,
} from "@/lib/chat-transcript-events";
import { isVisibleAtVerbosity } from "@/lib/transcript-verbosity";
import { uncoverSearchPhrase, uncoverWritePhrase } from "@/lib/uncover-copy";
import { uncoverHubLength } from "@/lib/uncover-types";
import { mapUiEventWiresToTranscriptEvents } from "@/lib/chat-transcript-projection";
import type { SystemInputKind } from "@/server/db/json-types";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { uiEventWireSchema, type UiEventWire } from "@/lib/ui-event-wire";
import { integrationAuthorLabel } from "@/lib/channel-presentation";
import { groupTranscriptDisplayItems } from "@/lib/chat-transcript-groups";

describe("integration transcript mapping", () => {
  const envelope = {
    id: "inbound",
    source: "system" as const,
    eventType: "SystemInput",
    agentId: 42,
    taskId: "task",
    createdAt: "2026-12-01T10:00:00.000Z",
  };
  const input = {
    type: "SystemInput" as const,
    kind: "integration_delivery",
    text: "Message from user_alice, in channel c1.\n\nPlease review",
  };
  const member = {
    provider: "slack",
    eventType: "slack.thread_reply",
    author: { kind: "member" as const, userId: "alice" },
    channel: { id: "c1", provider: "slack", kind: "thread" },
  };
  const machine = {
    provider: "github",
    eventType: "github.ci",
    author: { kind: "machine" as const },
  };
  const post = {
    channelId: "c1",
    provider: "slack",
    kind: "thread",
    text: "Reviewed",
    fileCount: 0,
    opIds: ["op1"],
  };
  const inbound = (integration: typeof member | typeof machine) =>
    uiEventWireSchema.parse({
      ...envelope,
      payload: { ...input, integration, body: "Please review" },
    });
  const outbound = uiEventWireSchema.parse({
    ...envelope,
    id: "outbound",
    source: "agent",
    eventType: "McpToolCall",
    payload: { type: "McpToolCall", tool: "post_to_channel", args: "{}", channelPost: post },
  });

  it("maps people, machine events, legacy delivery, and posts to separate rows", () => {
    expect(mapUiEventWireToTranscriptEvent(inbound(member))).toMatchObject({
      kind: "channel-message",
      integration: member,
      body: "Please review",
      agentId: null,
      recipientAgentId: 42,
    });
    expect(mapUiEventWireToTranscriptEvent(inbound(machine))).toMatchObject({
      kind: "channel-event",
      integration: machine,
      body: "Please review",
      agentId: null,
      recipientAgentId: 42,
    });
    expect(
      mapUiEventWireToTranscriptEvent(uiEventWireSchema.parse({ ...envelope, payload: input })),
    ).toMatchObject({
      kind: "channel-message",
      legacy: true,
      body: "Please review",
    });
    expect(mapUiEventWireToTranscriptEvent(outbound)).toMatchObject({
      kind: "channel-post",
      agentId: 42,
      channelPost: post,
    });
    expect(
      mapUiEventWireToTranscriptEvent(
        uiEventWireSchema.parse({
          ...outbound,
          payload: { type: "McpToolCall", tool: "post_to_channel", args: "{}" },
        }),
      ),
    ).toMatchObject({ kind: "tool", tool: "post_to_channel" });
  });

  it("carries a tool row's recorded target", () => {
    const rowTarget = { name: "Merged", memory: { seq: 2, stageId: "stage-2" } };
    const wire = uiEventWireSchema.parse({
      ...envelope,
      source: "agent",
      eventType: "McpToolCall",
      payload: { type: "McpToolCall", tool: "repair_memory_conflict", args: "{}", rowTarget },
    });
    expect(mapUiEventWireToTranscriptEvent(wire)).toMatchObject({ kind: "tool", rowTarget });
  });

  it("never puts channel rows in an activity cluster", () => {
    const wires = [inbound(member), { ...inbound(machine), id: "machine" }, outbound];
    const rows = mapUiEventWiresToTranscriptEvents(wires);
    expect(rows).toHaveLength(3);
    const tool = mapUiEventWireToTranscriptEvent(
      uiEventWireSchema.parse({
        ...outbound,
        id: "tool",
        payload: { type: "McpToolCall", tool: "list_channels", args: "{}" },
      }),
    );
    if (tool?.kind !== "tool") throw new Error("missing passive tool row");
    for (const row of rows) {
      const neighbours = [tool, row, { ...tool, id: "other-tool" }];
      expect(groupTranscriptDisplayItems(neighbours)).toEqual(
        neighbours.map((ev, idx) => ({ type: "event", ev, idx })),
      );
    }
  });

  it("labels member, external, bot and machine authors without inventing identities", () => {
    expect(integrationAuthorLabel(member.author, "slack", { memberName: "Alice" })).toEqual({
      name: "Alice",
    });
    const external = { kind: "external" as const, providerUserId: "U0123456789" };
    expect(integrationAuthorLabel(external, "slack")).toEqual({ name: external.providerUserId });
    expect(integrationAuthorLabel(external, "slack", { providerName: "Alice" })).toEqual({
      name: "Alice",
      id: external.providerUserId,
    });
    expect(integrationAuthorLabel({ ...external, login: "octocat" }, "github")).toEqual({
      name: "@octocat",
    });
    expect(integrationAuthorLabel({ kind: "bot" }, "slack")).toEqual({ name: "Slack bot" });
    expect(integrationAuthorLabel(machine.author, "github")).toEqual({ name: "GitHub" });
  });
});

describe("chat-transcript-events SystemInput mapping", () => {
  const createSystemInputEvent = (kind: SystemInputKind, text: string) => ({
    id: "evt-123",
    eventType: "SystemInput" as const,
    payload: { type: "SystemInput" as const, kind, text },
    source: "system" as const,
    createdAt: new Date().toISOString(),
    agentId: 42,
    taskId: "task-123",
  });

  describe("mapUiEventWireToTranscriptEvent SystemInput handling", () => {
    it("maps SystemInput event with assignment kind to system event", () => {
      const ev = createSystemInputEvent("assignment", "New assignment for you");
      const result = mapUiEventWireToTranscriptEvent(ev);

      expect(result).not.toBeNull();
      if (result?.kind !== "system") throw new Error("expected system event");
      expect(result.inputKind).toBe("assignment");
      expect(result.text).toBe("New assignment for you");
    });

    it("returns null for SystemInput event with memory_review kind", () => {
      const ev = createSystemInputEvent("memory_review", "Memory review prompt");
      const result = mapUiEventWireToTranscriptEvent(ev);

      expect(result).toBeNull();
    });

    it.each([
      "Promoted to the project backlog by the goalie.",
      "Promoted to the project backlog by the goalie: not this goal.",
    ])("hides unknown input kinds regardless of text: %s", (text) => {
      const ev = {
        ...createSystemInputEvent("review_notice", text),
        payload: { type: "SystemInput" as const, kind: "unknown_retired_kind", text },
      };
      expect(mapUiEventWireToTranscriptEvent(ev)).toBeNull();
      expect(mapUiEventWiresToTranscriptEvents([ev])).toEqual([]);
    });

    it.each([
      ["review_notice", "Another system notice"],
      ["review_notice", "Context: Promoted to the project backlog by the goalie."],
      ["assignment", "Promoted to the project backlog by the goalie."],
    ] as const)("preserves unrelated %s input: %s", (kind, text) => {
      const ev = createSystemInputEvent(kind, text);
      expect(mapUiEventWireToTranscriptEvent(ev)).toMatchObject({
        kind: "system",
        inputKind: kind,
        text,
      });
    });

    it("includes createdAt and agentId in mapped system event", () => {
      const createdAt = new Date().toISOString();
      const ev = {
        id: "evt-456",
        eventType: "SystemInput" as const,
        payload: { type: "SystemInput" as const, kind: "assignment", text: "Assignment" },
        source: "system" as const,
        createdAt,
        agentId: 99,
        taskId: "task-456",
      } satisfies UiEventWire;

      const result = mapUiEventWireToTranscriptEvent(ev);

      expect(result).not.toBeNull();
      if (result?.kind !== "system") throw new Error("expected system event");
      expect(result.createdAt).toBe(createdAt);
      expect(result.agentId).toBe(99);
      expect(result.id).toBe("evt-456");
    });
  });
});

describe("directed SystemInput body", () => {
  const directed = (payload: { body?: string; text: string }) =>
    mapUiEventWireToTranscriptEvent(
      uiEventWireSchema.parse({
        id: "evt-dir",
        eventType: "SystemInput",
        payload: {
          type: "SystemInput",
          kind: "assignment",
          senderWire: "coordinator",
          senderAgentId: 3,
          ...payload,
        },
        source: "system",
        createdAt: "2026-11-16T00:00:00.000Z",
        agentId: 7,
        taskId: "task-1",
      }),
    );

  it("carries the sender's words, never the framed payload", () => {
    const row = directed({
      body: "Review [spec](file://docs/spec.md).",
      text: "Assignment from coordinator:\n\nReview read unc://p/document/4 for the attached document.",
    });
    expect(row).toMatchObject({ kind: "directed", body: "Review [spec](file://docs/spec.md)." });
    expect(row).not.toHaveProperty("deliveredText");
  });

  it("falls back to the payload when the row has no body", () => {
    expect(directed({ text: "Legacy" })).toMatchObject({ kind: "directed", body: "Legacy" });
  });
});

describe("cross-task directed rows", () => {
  const map = (row: {
    eventType: string;
    source: string;
    agentId: number | null;
    payload: object;
  }) =>
    mapUiEventWireToTranscriptEvent(
      uiEventWireSchema.parse({
        id: "evt-cross",
        createdAt: "2026-12-21T00:00:00.000Z",
        taskId: "task-1",
        ...row,
      }),
    );

  it("maps an inbound cross-task row to the external sender", () => {
    expect(
      map({
        eventType: "SystemInput",
        source: "system",
        agentId: 3,
        payload: {
          type: "SystemInput",
          kind: "cross_task_answer",
          text: "[question #4 answered] by child task coordinator: Yes.",
          senderWire: "child #2",
          todoSeq: 4,
          body: "Yes.",
          peerProjectId: "p2",
        },
      }),
    ).toEqual({
      id: "evt-cross",
      kind: "directed",
      inputKind: "cross_task_answer",
      senderWire: "child #2",
      recipientAgentId: 3,
      agentId: null,
      peerProjectId: "p2",
      todoSeq: 4,
      body: "Yes.",
      createdAt: "2026-12-21T00:00:00.000Z",
    });
  });

  it("maps an outbound record under its author with the remote recipient", () => {
    expect(
      map({
        eventType: "SystemInput",
        source: "system",
        agentId: null,
        payload: {
          type: "SystemInput",
          kind: "cross_task_question",
          text: "Which API?",
          senderAgentId: 5,
          senderWire: "coordinator",
          todoSeq: 2,
          body: "Which API?",
          recipientWire: "parent",
        },
      }),
    ).toMatchObject({
      kind: "directed",
      inputKind: "cross_task_question",
      agentId: 5,
      recipientAgentId: null,
      recipientLabel: "parent",
      body: "Which API?",
    });
  });

  const askChild = (args: object, extra: object = {}) =>
    map({
      eventType: "McpToolCall",
      source: "agent",
      agentId: 3,
      payload: {
        type: "McpToolCall",
        tool: "ask_child",
        args: JSON.stringify(args),
        entityRef: { kind: "todo", todoSeq: 9 },
        ...extra,
      },
    });

  it("maps an ask_child call to the question its author asked the child", () => {
    expect(
      askChild({ ref: "unc://linked/task/4", content: "Is it stable?" }, { targetProjectId: "p2" }),
    ).toEqual({
      id: "evt-cross",
      kind: "directed",
      inputKind: "question",
      senderWire: "",
      recipientAgentId: null,
      recipientLabel: "child #4",
      peerProjectId: "p2",
      todoSeq: 9,
      body: "Is it stable?",
      createdAt: "2026-12-21T00:00:00.000Z",
      agentId: 3,
    });
    expect(askChild({ ref: "unc://old-host/task/4", content: "Is it stable?" })).not.toHaveProperty(
      "peerProjectId",
    );
  });

  it.each([
    ["an unparseable ref", { ref: "task 4", content: "Is it stable?" }],
    ["a non-task ref", { ref: "unc://linked/todo/4", content: "Is it stable?" }],
    ["no content", { ref: "unc://linked/task/4" }],
  ])("keeps an ask_child call with %s a tool row", (_case, args) => {
    expect(askChild(args)).toMatchObject({ kind: "tool", tool: "ask_child" });
  });
});

describe("chat-transcript-events DocumentUpdated mapping", () => {
  it("maps DocumentUpdated to a document row carrying the version it produced", () => {
    const result = mapUiEventWireToTranscriptEvent({
      id: "evt-doc",
      eventType: "DocumentUpdated" as const,
      payload: {
        type: "DocumentUpdated" as const,
        documentId: "01J-doc",
        documentProjectId: "project-owner",
        documentSeq: 3,
        title: "Product spec",
        kind: "product-spec",
        version: 4,
        action: "patched" as const,
        text: "Product spec",
      },
      source: "agent" as const,
      createdAt: "2026-08-07T10:00:00.000Z",
      agentId: 7,
      taskId: "task-1",
    });
    expect(result).toMatchObject({
      kind: "document",
      documentId: "01J-doc",
      documentProjectId: "project-owner",
      documentSeq: 3,
      title: "Product spec",
      documentKind: "product-spec",
      version: 4,
      action: "patched",
      agentId: 7,
    });
    expect(result).not.toHaveProperty("sectionHeading");
  });

  it("keeps legacy same-project rows compatible when owning project identity is absent", () => {
    const result = mapUiEventWireToTranscriptEvent(
      uiEventWireSchema.parse({
        id: "evt-doc-legacy",
        eventType: "DocumentUpdated",
        payload: {
          type: "DocumentUpdated",
          documentId: "01J-legacy-doc",
          documentSeq: 1,
          title: "Legacy spec",
          kind: "product-spec",
          version: 1,
          action: "created",
          text: "Legacy spec",
        },
        source: "agent",
        createdAt: "2026-08-07T10:00:00.000Z",
        agentId: 7,
        taskId: "task-1",
      }),
    );

    expect(result).toMatchObject({
      kind: "document",
      documentId: "01J-legacy-doc",
      documentSeq: 1,
    });
    expect(result).not.toHaveProperty("documentProjectId");
  });

  it("keeps both ends of a document move self-describing", () => {
    const result = mapUiEventWireToTranscriptEvent(
      uiEventWireSchema.parse({
        id: "evt-doc-move",
        eventType: "DocumentUpdated",
        payload: {
          type: "DocumentUpdated",
          documentId: "01J-doc",
          documentSeq: 3,
          title: "Feature draft",
          kind: "feature",
          version: 5,
          action: "moved",
          moveDirection: "in",
          moveTaskDbId: "source-task-db-id",
          moveTaskNumber: 7,
          text: "Feature draft",
        },
        source: "system",
        createdAt: "2026-08-07T10:00:00.000Z",
        agentId: null,
        taskId: "destination-task-db-id",
      }),
    );
    expect(result).toMatchObject({
      kind: "document",
      action: "moved",
      moveDirection: "in",
      moveTaskDbId: "source-task-db-id",
      moveTaskNumber: 7,
      agentId: null,
    });
  });
});

describe("chat-transcript-events SystemPushFailed mapping", () => {
  it("maps SystemPushFailed to an error row with reason in message", () => {
    const ev: UiEventWire = {
      id: "evt-push-1",
      eventType: "SystemPushFailed",
      payload: {
        type: "SystemPushFailed",
        reason: "git push origin work failed: exit status: 128: gnutls_handshake() failed",
      },
      source: "system",
      createdAt: new Date().toISOString(),
      agentId: 7,
      taskId: "task-1",
    };

    const result = mapUiEventWireToTranscriptEvent(ev);
    expect(result).not.toBeNull();
    if (result?.kind !== "error") throw new Error("expected error event");
    expect(result.message).toMatch(/^Push failed: /);
    expect(result.message).toContain("gnutls_handshake");
    expect(result.agentId).toBe(7);
    expect(result.id).toBe("evt-push-1");
  });

  it("returns null when source is not 'system'", () => {
    const ev: UiEventWire = {
      id: "evt-push-2",
      eventType: "SystemPushFailed",
      payload: { type: "SystemPushFailed", reason: "spoof" },
      source: "runtime",
      createdAt: new Date().toISOString(),
      agentId: 1,
      taskId: "task-1",
    };
    expect(mapUiEventWireToTranscriptEvent(ev)).toBeNull();
  });

  it("maps SystemPublicationFailed to a pull-request error row", () => {
    const result = mapUiEventWireToTranscriptEvent({
      id: "evt-publication-1",
      eventType: "SystemPublicationFailed",
      payload: {
        type: "SystemPublicationFailed",
        reason: "The repository credential cannot update .github/workflows",
      },
      source: "system",
      createdAt: new Date().toISOString(),
      agentId: 7,
      taskId: "task-1",
    });
    expect(result).toMatchObject({
      kind: "error",
      id: "evt-publication-1",
      agentId: 7,
      message: "Pull request failed: The repository credential cannot update .github/workflows",
    });
  });

  it("validates and renders the operation of a system external failure", () => {
    const event = {
      id: "evt-external-1",
      eventType: "SystemExternalFailed",
      payload: {
        type: "SystemExternalFailed",
        operation: "fetch",
        reason: "The runtime is offline or unreachable. Start or reconnect the runtime, then retry",
      },
      source: "system",
      createdAt: new Date().toISOString(),
      agentId: 7,
      taskId: "task-1",
    };
    expect(mapUiEventWireToTranscriptEvent(uiEventWireSchema.parse(event))).toMatchObject({
      kind: "error",
      agentId: 7,
      message:
        "Fetch failed: The runtime is offline or unreachable. Start or reconnect the runtime, then retry",
    });
    expect(
      uiEventWireSchema.safeParse({ ...event, payload: { ...event.payload, operation: "invalid" } })
        .success,
    ).toBe(false);
    expect(isVisibleAtVerbosity(event, "concise")).toBe(true);
  });

  it.each([
    [
      "github",
      "github.ci",
      "dead_letter",
      "CI outcome notice could not be delivered to the coordinator. Retries were exhausted.",
    ],
    [
      "slack",
      "slack.message",
      "deferred_exhausted",
      "An integration event (slack) could not be delivered to this task. It waited too long to become deliverable.",
    ],
  ])("renders %s delivery failure at concise verbosity", (provider, eventType, reason, message) => {
    const event = uiEventWireSchema.parse({
      id: "evt-integration-delivery-failed",
      taskId: "task-1",
      agentId: null,
      source: "system",
      createdAt: "2026-11-20T12:00:00.000Z",
      eventType: "IntegrationDeliveryFailed",
      payload: {
        type: "IntegrationDeliveryFailed",
        deliveryId: "a0000000-0000-4000-8000-000000000001",
        provider,
        eventType,
        reason,
      },
    });
    expect(isVisibleAtVerbosity(event, "concise")).toBe(true);
    expect(mapUiEventWireToTranscriptEvent(event)).toMatchObject({ kind: "error", message });
    expect(
      uiEventWireSchema.safeParse({
        ...event,
        payload: { ...event.payload, reason: "raw_provider_error" },
      }).success,
    ).toBe(false);
  });

  it("renders runtime API key recovery guidance as a snapshot error", () => {
    const reason = publicFailureReason("runtime_auth_rejected");
    const event = uiEventWireSchema.parse({
      id: "evt-snapshot-1",
      eventType: "SystemExternalFailed",
      payload: { type: "SystemExternalFailed", operation: "snapshot", reason },
      source: "system",
      createdAt: new Date().toISOString(),
      agentId: 7,
      taskId: "task-1",
    });
    expect(mapUiEventWireToTranscriptEvent(event)).toMatchObject({
      kind: "error",
      message: `Snapshot failed: ${reason}`,
    });
  });

  it.each([
    [
      "boot",
      "The dev server did not start. Check its command and logs on the runtime, then restart it",
    ],
    [
      "post_ready",
      "The dev server exited unexpectedly after it was ready. Check its logs on the runtime, then restart it",
    ],
    [
      undefined,
      "The dev server did not start. Check its command and logs on the runtime, then restart it",
    ],
  ])("renders fixed DevServerFailed copy for %s", (phase, reason) => {
    const event = uiEventWireSchema.parse({
      id: "evt-dev-1",
      eventType: "DevServerFailed",
      payload: {
        type: "DevServerFailed",
        agentId: "7",
        devServerId: "dev-1",
        error: "private diagnostic",
        ...(phase === undefined ? {} : { phase }),
      },
      source: "runtime",
      createdAt: new Date().toISOString(),
      agentId: 7,
      taskId: "task-1",
    });
    expect(mapUiEventWireToTranscriptEvent(event)).toMatchObject({
      kind: "error",
      message: `Dev server failed: ${reason}`,
    });
    expect(isVisibleAtVerbosity(event, "concise")).toBe(true);
  });

  it("maps PrePushHookStarted to a notice with the timeout in minutes", () => {
    const result = mapUiEventWireToTranscriptEvent({
      id: "evt-hook-1",
      eventType: "PrePushHookStarted",
      payload: { type: "PrePushHookStarted", branch: "unc/t-1/coordinator", timeoutSeconds: 600 },
      source: "system",
      createdAt: new Date().toISOString(),
      agentId: 7,
      taskId: "task-1",
    });
    expect(result).toMatchObject({
      kind: "notice",
      message: "Running pre-push hook on unc/t-1/coordinator (timeout 10 min)",
      agentId: 7,
    });
  });
});

describe("chat-transcript-events failure/status observability", () => {
  it.each([
    [
      { attempts: 3, windowMs: 600_000 },
      "Auto-restart refused after 3 attempts in 10 min — start the agent manually to retry",
    ],
    [
      { attempts: 30, limit: "auto_start_cap" },
      "Automatic restarts stopped after 30 starts without user input",
    ],
    [{ attempts: 5, limit: "provider_retries" }, "Automatic provider retries exhausted"],
  ])("decodes and renders the recorded refusal %j", (refusal, message) => {
    const event = uiEventWireSchema.parse({
      id: "evt-restart-refusal",
      eventType: "AutoRespawnRefused",
      payload: { type: "AutoRespawnRefused", agentId: "worker", ...refusal },
      source: "system",
      createdAt: "2026-08-07T10:00:00.000Z",
      agentId: 42,
      taskId: "task-1",
    });
    expect(mapUiEventWireToTranscriptEvent(event)).toMatchObject({
      kind: "error",
      agentId: 42,
      message,
    });
  });

  it.each([
    [
      "a runtime auth_failure state",
      "AgentStateChanged",
      "runtime",
      { agentId: "42", newState: "errored", errorType: "auth_failure" },
    ],
    [
      "a system auth_failure state",
      "AgentStateChanged",
      "system",
      { agentId: "42", newState: "errored", errorType: "auth_failure" },
    ],
    [
      "a codex AuthFailed",
      "AuthFailed",
      "runtime",
      { adapterType: "codex", error: "token expired" },
    ],
  ] as const)(
    "renders no row for %s: the sign-in panel is its surface",
    (_label, type, source, fields) => {
      const event = uiEventWireSchema.parse({
        id: "evt-auth",
        eventType: type,
        payload: { type, ...fields },
        source,
        createdAt: "2026-08-07T10:00:00.000Z",
        agentId: 42,
        taskId: "task-1",
      });
      expect(mapUiEventWireToTranscriptEvent(event)).toBeNull();
    },
  );

  it("renders the nudge-loop breaker's system-sourced errored state", () => {
    const result = mapUiEventWireToTranscriptEvent({
      id: "evt-nudge-loop",
      eventType: "AgentStateChanged",
      payload: {
        type: "AgentStateChanged",
        agentId: "42",
        newState: "errored",
        errorType: "nudge_loop",
      },
      source: "system",
      createdAt: "2026-08-07T10:00:00.000Z",
      agentId: 42,
      taskId: "task-1",
    });

    // The transcript used to print the raw enum token here. It now runs the
    // detail through the one shared copy map (`lib/agent-error-copy`), the same
    // one the status line uses, so the two surfaces cannot describe the same
    // error differently.
    expect(result).toMatchObject({
      kind: "error",
      message: "Agent error: Stuck in a loop — send a message to recover",
      agentId: 42,
    });
  });

  it("renders the execution-repository fence with its cause and remedy, not the raw token", () => {
    const result = mapUiEventWireToTranscriptEvent({
      id: "evt-repo-invalidated",
      eventType: "AgentStateChanged",
      payload: {
        type: "AgentStateChanged",
        agentId: "42",
        newState: "errored",
        errorType: "execution_repo_invalidated",
      },
      source: "system",
      createdAt: "2026-08-07T10:00:00.000Z",
      agentId: 42,
      taskId: "task-1",
    });

    expect(result).toMatchObject({
      kind: "error",
      message:
        "Agent error: Execution repository changed — this session can't be resumed. Start begins a fresh session against the current repository.",
      agentId: 42,
    });
  });

  it("keeps the formatted quota suffix behind the mapped copy", () => {
    const result = mapUiEventWireToTranscriptEvent({
      id: "evt-quota",
      eventType: "AgentStateChanged",
      payload: {
        type: "AgentStateChanged",
        agentId: "42",
        newState: "errored",
        errorType: "quota_exceeded",
        quotaResetTime: "2026-08-07T15:00:00.000Z",
      },
      source: "system",
      createdAt: "2026-08-07T10:00:00.000Z",
      agentId: 42,
      taskId: "task-1",
    });

    expect(result).toMatchObject({ kind: "error" });
    const message = (result as { message: string }).message;
    expect(message).toContain("Agent error: Provider usage quota is exhausted");
    expect(message).toContain("resets at");
    expect(message).not.toContain("quota_exceeded");
  });

  it("replaces an unmapped errorType with the unknown copy, suffix and all", () => {
    // A runtime older than the classification change sends free-form provider
    // prose here, and `events.payload` rows are immutable, so this token shape
    // keeps arriving. Splitting it at its first space and keeping the remainder
    // is what puts a provider sentence in the transcript.
    const result = mapUiEventWireToTranscriptEvent({
      id: "evt-legacy",
      eventType: "AgentStateChanged",
      payload: {
        type: "AgentStateChanged",
        agentId: "42",
        newState: "errored",
        errorType: "Overloaded: the upstream model is refusing new requests",
      },
      source: "runtime",
      createdAt: "2026-08-07T10:00:00.000Z",
      agentId: 42,
      taskId: "task-1",
    });

    expect(result).toMatchObject({ kind: "error" });
    const message = (result as { message: string }).message;
    expect(message).toBe(
      "Agent error: The agent stopped on an error we can't classify. Check the transcript, then press Start",
    );
    expect(message).not.toContain("upstream model");
  });

  it("does not render a system-sourced non-error state transition", () => {
    expect(
      mapUiEventWireToTranscriptEvent({
        id: "evt-recovered",
        eventType: "AgentStateChanged",
        payload: { type: "AgentStateChanged", agentId: "42", newState: "unknown" },
        source: "system",
        createdAt: "2026-08-07T10:00:01.000Z",
        agentId: 42,
        taskId: "task-1",
      }),
    ).toBeNull();
  });

  it("maps historical and causally enriched task status events", () => {
    const base = {
      eventType: "UserUpdateTaskStatus" as const,
      source: "system" as const,
      createdAt: "2026-08-07T10:00:02.000Z",
      agentId: null,
      taskId: "task-1",
    };
    const historical = mapUiEventWireToTranscriptEvent({
      ...base,
      id: "evt-status-old",
      payload: {
        type: "UserUpdateTaskStatus",
        userId: "",
        from: "running",
        to: "failed",
      },
    });
    const enriched = mapUiEventWireToTranscriptEvent({
      ...base,
      id: "evt-status-causal",
      payload: {
        type: "UserUpdateTaskStatus",
        userId: "",
        from: "running",
        to: "failed",
        reason: "goal_child_failed",
        originTaskId: "child-task-225",
      },
    });

    expect(historical).toEqual({
      id: "evt-status-old",
      kind: "task-status",
      from: "running",
      to: "failed",
      createdAt: base.createdAt,
      agentId: null,
    });
    expect(enriched).toMatchObject({
      kind: "task-status",
      reason: "goal_child_failed",
      originTaskId: "child-task-225",
    });
  });
});

describe("chat-transcript-events pending field and InputSent", () => {
  it("marks user event as pending when no InputSent matches its id", () => {
    const events = [
      {
        id: "evt_user_1",
        eventType: "UserChat" as const,
        payload: { type: "UserChat" as const, userId: "user-1", text: "Hello" },
        source: "user" as const,
        createdAt: new Date().toISOString(),
        agentId: 42,
        taskId: "task-1",
      } satisfies UiEventWire,
    ];

    const result = mapUiEventWiresToTranscriptEvents(events);
    expect(result).toHaveLength(1);
    if (result[0]?.kind !== "user") throw new Error("expected user event");
    expect(result[0].pending).toBe(true);
    expect(result[0].id).toBe("evt_user_1");
  });

  it("marks user event as not pending when InputSent carries its id in triggeringEventId", () => {
    const userEventId = "evt_user_delivered";
    const events = [
      {
        id: userEventId,
        eventType: "UserChat" as const,
        payload: { type: "UserChat" as const, userId: "user-1", text: "Send this" },
        source: "user" as const,
        createdAt: new Date().toISOString(),
        agentId: 42,
        taskId: "task-1",
      } satisfies UiEventWire,
      {
        id: "evt_input_sent_1",
        eventType: "RuntimeSignal" as const,
        payload: {
          type: "InputSent" as const,
          agentId: "42",
          text: "Send this",
          timestamp: new Date().toISOString(),
          triggeringEventId: userEventId,
        },
        source: "runtime" as const,
        createdAt: new Date().toISOString(),
        agentId: 42,
        taskId: "task-1",
      } satisfies UiEventWire,
    ];

    const result = mapUiEventWiresToTranscriptEvents(events);
    // Only the user event should appear (InputSent is filtered out)
    expect(result).toHaveLength(1);
    if (result[0]?.kind !== "user") throw new Error("expected user event");
    expect(result[0].pending).toBe(false);
    expect(result[0].id).toBe(userEventId);
  });

  it("keeps user event pending when InputSent has no triggeringEventId", () => {
    const userEventId = "evt_user_still_pending";
    const events = [
      {
        id: userEventId,
        eventType: "UserChat" as const,
        payload: { type: "UserChat" as const, userId: "user-1", text: "Waiting" },
        source: "user" as const,
        createdAt: new Date().toISOString(),
        agentId: 42,
        taskId: "task-1",
      } satisfies UiEventWire,
      {
        id: "evt_input_sent_2",
        eventType: "RuntimeSignal" as const,
        payload: {
          type: "InputSent" as const,
          agentId: "42",
          text: "System input",
          timestamp: new Date().toISOString(),
          // No triggeringEventId — this is a system input, not from the user
        },
        source: "runtime" as const,
        createdAt: new Date().toISOString(),
        agentId: 42,
        taskId: "task-1",
      } satisfies UiEventWire,
    ];

    const result = mapUiEventWiresToTranscriptEvents(events);
    expect(result).toHaveLength(1);
    if (result[0]?.kind !== "user") throw new Error("expected user event");
    expect(result[0].pending).toBe(true);
  });

  it("matches user events only with their corresponding InputSent", () => {
    const events = [
      {
        id: "evt_user_1",
        eventType: "UserChat" as const,
        payload: { type: "UserChat" as const, userId: "user-1", text: "First" },
        source: "user" as const,
        createdAt: new Date().toISOString(),
        agentId: 42,
        taskId: "task-1",
      } satisfies UiEventWire,
      {
        id: "evt_user_2",
        eventType: "UserChat" as const,
        payload: { type: "UserChat" as const, userId: "user-1", text: "Second" },
        source: "user" as const,
        createdAt: new Date().toISOString(),
        agentId: 42,
        taskId: "task-1",
      } satisfies UiEventWire,
      {
        id: "evt_input_sent_1",
        eventType: "RuntimeSignal" as const,
        payload: {
          type: "InputSent" as const,
          agentId: "42",
          text: "First",
          timestamp: new Date().toISOString(),
          triggeringEventId: "evt_user_1", // Only matches first user event
        },
        source: "runtime" as const,
        createdAt: new Date().toISOString(),
        agentId: 42,
        taskId: "task-1",
      } satisfies UiEventWire,
    ];

    const result = mapUiEventWiresToTranscriptEvents(events);
    expect(result).toHaveLength(2);

    const user1 = result[0];
    if (user1?.kind !== "user") throw new Error("expected first user event");
    expect(user1.id).toBe("evt_user_1");
    expect(user1.pending).toBe(false); // Delivered

    const user2 = result[1];
    if (user2?.kind !== "user") throw new Error("expected second user event");
    expect(user2.id).toBe("evt_user_2");
    expect(user2.pending).toBe(true); // Still pending
  });

  it("single-event mapUiEventWireToTranscriptEvent always returns pending=false for user events", () => {
    const ev = {
      id: "evt_single",
      eventType: "UserChat" as const,
      payload: { type: "UserChat" as const, userId: "user-1", text: "Single event" },
      source: "user" as const,
      createdAt: new Date().toISOString(),
      agentId: 42,
      taskId: "task-1",
    } satisfies UiEventWire;

    const result = mapUiEventWireToTranscriptEvent(ev);
    expect(result).not.toBeNull();
    if (result?.kind !== "user") throw new Error("expected user event");
    expect(result.pending).toBe(false); // Single-event variant doesn't know about deliveries
  });
});

describe("chat-transcript-events pending bubble ordering", () => {
  // Sort transcript rows the same way the ChatTranscript component does
  // (`createdAt.localeCompare`), so we can verify the position of the user
  // bubble relative to other rows.
  const sortByCreatedAt = (rows: ChatTranscriptEvent[]) =>
    [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  it("pending user bubble sorts after every later non-user event", () => {
    const userEventId = "evt_user_pending";
    const submittedAt = "2026-05-08T10:00:00.000Z";
    const laterAt = "2026-05-08T10:00:05.000Z";
    const events: UiEventWire[] = [
      {
        id: userEventId,
        eventType: "UserChat" as const,
        payload: { type: "UserChat" as const, userId: "user-1", text: "queued msg" },
        source: "user" as const,
        createdAt: submittedAt,
        agentId: 42,
        taskId: "task-1",
      },
      {
        id: "evt_agent_message",
        eventType: "AgentMessage" as const,
        payload: {
          type: "AgentMessage" as const,
          agentId: "42",
          text: "agent activity",
          responseId: "r1",
        },
        source: "runtime" as const,
        createdAt: laterAt,
        agentId: 42,
        taskId: "task-1",
      },
    ];

    const result = mapUiEventWiresToTranscriptEvents(events);
    expect(result).toHaveLength(2);

    const sorted = sortByCreatedAt(result);
    const last = sorted[sorted.length - 1];
    if (last?.kind !== "user") throw new Error("expected pending user bubble at the bottom");
    expect(last.id).toBe(userEventId);
    expect(last.pending).toBe(true);
  });

  it("delivered user bubble takes the InputSent createdAt as its sort position", () => {
    const userEventId = "evt_user_delivered";
    const submittedAt = "2026-05-08T10:00:00.000Z";
    const intermediateAt = "2026-05-08T10:00:05.000Z";
    const inputSentAt = "2026-05-08T10:00:10.000Z";
    const postAt = "2026-05-08T10:00:15.000Z";

    const events: UiEventWire[] = [
      {
        id: userEventId,
        eventType: "UserChat" as const,
        payload: { type: "UserChat" as const, userId: "user-1", text: "queued, then delivered" },
        source: "user" as const,
        createdAt: submittedAt,
        agentId: 42,
        taskId: "task-1",
      },
      {
        id: "evt_intermediate",
        eventType: "AgentMessage" as const,
        payload: {
          type: "AgentMessage" as const,
          agentId: "42",
          text: "agent was busy",
          responseId: "r1",
        },
        source: "runtime" as const,
        createdAt: intermediateAt,
        agentId: 42,
        taskId: "task-1",
      },
      {
        id: "evt_input_sent",
        eventType: "RuntimeSignal" as const,
        payload: {
          type: "InputSent" as const,
          agentId: "42",
          text: "queued, then delivered",
          timestamp: inputSentAt,
          triggeringEventId: userEventId,
        },
        source: "runtime" as const,
        createdAt: inputSentAt,
        agentId: 42,
        taskId: "task-1",
      },
      {
        id: "evt_post",
        eventType: "AgentMessage" as const,
        payload: {
          type: "AgentMessage" as const,
          agentId: "42",
          text: "response after delivery",
          responseId: "r2",
        },
        source: "runtime" as const,
        createdAt: postAt,
        agentId: 42,
        taskId: "task-1",
      },
    ];

    const result = mapUiEventWiresToTranscriptEvents(events);

    const userRow = result.find((r) => r.kind === "user");
    if (userRow?.kind !== "user") throw new Error("expected user row");
    expect(userRow.pending).toBe(false);
    expect(userRow.createdAt).toBe(inputSentAt);

    const sorted = sortByCreatedAt(result);
    const order = sorted.map((r) => r.id);
    expect(order).toEqual(["evt_intermediate", userEventId, "evt_post"]);
  });

  it("preserves submission order between multiple pending user bubbles", () => {
    const earlier = "2026-05-08T10:00:00.000Z";
    const later = "2026-05-08T10:00:05.000Z";
    const events: UiEventWire[] = [
      {
        id: "evt_user_first",
        eventType: "UserChat" as const,
        payload: { type: "UserChat" as const, userId: "user-1", text: "first" },
        source: "user" as const,
        createdAt: earlier,
        agentId: 42,
        taskId: "task-1",
      },
      {
        id: "evt_user_second",
        eventType: "UserChat" as const,
        payload: { type: "UserChat" as const, userId: "user-1", text: "second" },
        source: "user" as const,
        createdAt: later,
        agentId: 42,
        taskId: "task-1",
      },
      {
        id: "evt_intermediate",
        eventType: "AgentMessage" as const,
        payload: { type: "AgentMessage" as const, agentId: "42", text: "busy", responseId: "r1" },
        source: "runtime" as const,
        createdAt: "2026-05-08T10:00:02.000Z",
        agentId: 42,
        taskId: "task-1",
      },
    ];

    const result = mapUiEventWiresToTranscriptEvents(events);
    expect(result).toHaveLength(3);

    const sorted = sortByCreatedAt(result);
    const order = sorted.map((r) => r.id);
    // Both pending bubbles trail every non-user row, and the older pending
    // bubble still comes before the newer one.
    expect(order).toEqual(["evt_intermediate", "evt_user_first", "evt_user_second"]);

    const firstUser = result.find((r) => r.id === "evt_user_first");
    const secondUser = result.find((r) => r.id === "evt_user_second");
    if (firstUser?.kind !== "user" || secondUser?.kind !== "user") {
      throw new Error("expected user rows");
    }
    expect(firstUser.pending).toBe(true);
    expect(secondUser.pending).toBe(true);
  });
});

describe("mergeConsecutiveDeltas", () => {
  const delta = (
    id: string,
    delta: string,
    responseId: string | undefined,
    agentId: number | null,
    createdAt = "2026-05-19T11:40:14.000Z",
  ): ChatTranscriptEvent => ({ id, kind: "delta", delta, createdAt, responseId, agentId });

  it("merges consecutive same-(agentId, responseId) deltas into one bubble with concatenated text", () => {
    const out = mergeConsecutiveDeltas([
      delta("e1", "Hi", "r1", 42),
      delta("e2", "! How", "r1", 42),
      delta("e3", " can I help?", "r1", 42),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.kind).toBe("delta");
    if (out[0]?.kind !== "delta") throw new Error("kind");
    // Keeps the FIRST event's id as the stable React key.
    expect(out[0].id).toBe("e1");
    expect(out[0].delta).toBe("Hi! How can I help?");
    expect(out[0].responseId).toBe("r1");
    expect(out[0].agentId).toBe(42);
  });

  it("does NOT merge deltas across a non-delta event", () => {
    const out = mergeConsecutiveDeltas([
      delta("d1", "Hello", "r1", 42),
      delta("d2", " world", "r1", 42),
      // A tool call interrupting the streaming text breaks the run.
      {
        id: "t1",
        kind: "tool" as const,
        tool: "save_memory",
        args: "",
        createdAt: "2026-05-19T11:40:14.500Z",
        agentId: 42,
      },
      delta("d3", "After", "r1", 42),
    ]);
    expect(out).toHaveLength(3);
    expect(out[0]?.kind).toBe("delta");
    if (out[0]?.kind !== "delta") throw new Error("kind");
    expect(out[0].delta).toBe("Hello world");
    expect(out[1]?.kind).toBe("tool");
    expect(out[2]?.kind).toBe("delta");
    if (out[2]?.kind !== "delta") throw new Error("kind");
    expect(out[2].delta).toBe("After");
  });

  it("starts a new merged group when responseId changes", () => {
    const out = mergeConsecutiveDeltas([
      delta("a1", "first", "r1", 42),
      delta("a2", " response", "r1", 42),
      delta("b1", "second", "r2", 42),
      delta("b2", " response", "r2", 42),
    ]);
    expect(out).toHaveLength(2);
    if (out[0]?.kind !== "delta" || out[1]?.kind !== "delta") throw new Error("kind");
    expect(out[0].id).toBe("a1");
    expect(out[0].delta).toBe("first response");
    expect(out[0].responseId).toBe("r1");
    expect(out[1].id).toBe("b1");
    expect(out[1].delta).toBe("second response");
    expect(out[1].responseId).toBe("r2");
  });

  it("does NOT merge same responseId across different agents", () => {
    // responseId is per-agent, but defensive: merging across agentIds would
    // attribute streaming text to the wrong sender.
    const out = mergeConsecutiveDeltas([
      delta("x1", "from-a", "r1", 1),
      delta("x2", "from-b", "r1", 2),
    ]);
    expect(out).toHaveLength(2);
  });

  it("is a no-op on lists with no consecutive same-key deltas", () => {
    const input: ChatTranscriptEvent[] = [
      {
        id: "u1",
        kind: "user" as const,
        text: "hi",
        createdAt: "2026-05-19T11:40:14.000Z",
        agentId: 42,
        pending: false,
        userId: "user_1",
      },
      delta("d1", "one", "r1", 42),
      {
        id: "m1",
        kind: "agent" as const,
        text: "final",
        createdAt: "2026-05-19T11:40:15.000Z",
        agentId: 42,
        responseId: "r1",
      },
    ];
    const out = mergeConsecutiveDeltas(input);
    expect(out).toEqual(input);
  });

  it("returns an empty array for empty input", () => {
    expect(mergeConsecutiveDeltas([])).toEqual([]);
  });

  it("refuses to merge deltas with undefined responseId on either side", () => {
    // Defensive: the wire schema requires responseId today, but the TS type
    // marks it optional. Two undefined-id deltas must NOT be folded into one
    // (would mis-attribute streaming text across unrelated responses).
    const out = mergeConsecutiveDeltas([
      delta("u1", "a", undefined, 42),
      delta("u2", "b", undefined, 42),
      delta("u3", "c", "r1", 42),
      delta("u4", "d", undefined, 42),
    ]);
    expect(out).toHaveLength(4);
  });
});

describe("chat-transcript-events ArtifactCreated mapping", () => {
  const artifactEvent = (payload: {
    artifactType: string;
    title: string;
    url?: string;
    artifactId?: string;
    taskDbId?: string;
    memorySeq?: number;
    targetProjectId?: string;
  }): UiEventWire => ({
    id: "art-1",
    eventType: "ArtifactCreated",
    payload: { type: "ArtifactCreated", ...payload },
    source: "system",
    createdAt: new Date().toISOString(),
    agentId: 7,
    taskId: "task-1",
  });

  it("filters memory-updated artifacts out of the chat transcript", () => {
    const result = mapUiEventWireToTranscriptEvent(
      artifactEvent({ artifactType: "memory-updated", title: "Some memory" }),
    );
    expect(result).toBeNull();
  });

  it("maps memory-created artifacts and carries the memorySeq", () => {
    const result = mapUiEventWireToTranscriptEvent(
      artifactEvent({ artifactType: "memory-created", title: "New memory", memorySeq: 42 }),
    );
    expect(result).not.toBeNull();
    if (result?.kind !== "artifact") throw new Error("expected artifact event");
    expect(result.artifactType).toBe("memory-created");
    expect(result.memorySeq).toBe(42);
  });

  it("maps non-memory artifacts normally", () => {
    const result = mapUiEventWireToTranscriptEvent(
      artifactEvent({ artifactType: "commit", title: "abc123", artifactId: "01J" }),
    );
    expect(result).not.toBeNull();
    if (result?.kind !== "artifact") throw new Error("expected artifact event");
    expect(result.artifactType).toBe("commit");
    expect(result.memorySeq).toBeUndefined();
  });

  it("drops a stored URL from a pushed branch only, keeping its identity", () => {
    const stale = "https://github.com/acme/api/tree/fix/retry%2Bmetrics";
    const branch = mapUiEventWireToTranscriptEvent(
      artifactEvent({
        artifactType: "branch-pushed",
        title: "fix/retry+metrics",
        url: stale,
        artifactId: "b",
      }),
    );
    if (branch?.kind !== "artifact") throw new Error("expected artifact event");
    expect(branch).not.toHaveProperty("url");
    expect(branch).toMatchObject({ id: "art-1", artifactId: "b", title: "fix/retry+metrics" });
    expect(JSON.stringify(branch)).not.toContain(stale);

    const pr = mapUiEventWireToTranscriptEvent(
      artifactEvent({
        artifactType: "pr",
        title: "Fix",
        url: "https://github.com/acme/api/pull/7",
      }),
    );
    expect(pr).toMatchObject({ kind: "artifact", url: "https://github.com/acme/api/pull/7" });
  });

  it("carries task identity for openable task outcome rows", () => {
    const result = mapUiEventWireToTranscriptEvent(
      artifactEvent({
        artifactType: "task",
        title: "Task #97: Speed up tests",
        artifactId: "artifact-97",
        taskDbId: "task-db-97",
      }),
    );
    expect(result).not.toBeNull();
    if (result?.kind !== "artifact") throw new Error("expected artifact event");
    expect(result.taskDbId).toBe("task-db-97");
  });

  it("round-trips optional cross-project task identities without breaking legacy payloads", () => {
    const modern = uiEventWireSchema.parse(
      artifactEvent({
        artifactType: "task",
        title: "hand-off",
        artifactId: "a",
        taskDbId: "t",
        targetProjectId: "p-target",
      }),
    );
    const mapped = mapUiEventWireToTranscriptEvent(modern);
    expect(mapped).toMatchObject({ kind: "artifact", taskDbId: "t", taskProjectId: "p-target" });

    expect(
      uiEventWireSchema.parse(
        artifactEvent({
          artifactType: "task",
          title: "legacy",
          taskDbId: "old-task",
        }),
      ).payload,
    ).not.toHaveProperty("targetProjectId");

    const tool = uiEventWireSchema.parse({
      id: "tool-1",
      eventType: "McpToolCall",
      source: "agent",
      createdAt: new Date().toISOString(),
      agentId: 1,
      taskId: "source",
      payload: {
        type: "McpToolCall",
        tool: "get_task",
        args: "{}",
        entityRef: { kind: "task", taskDbId: "target", projectId: "p-target" },
      },
    });
    expect(tool.payload).toMatchObject({ entityRef: { projectId: "p-target" } });
  });

  it("validates canonical document sources and recovers exact legacy update args", () => {
    const legacy = uiEventWireSchema.parse({
      id: "tool-document-legacy",
      eventType: "McpToolCall",
      source: "agent",
      createdAt: new Date().toISOString(),
      agentId: 1,
      taskId: "source",
      payload: {
        type: "McpToolCall",
        tool: "update_document",
        args: JSON.stringify({ ref: "unc://owner/document/1-2" }),
        entityRef: { kind: "document", documentSeq: 1 },
      },
    });
    expect(mapUiEventWireToTranscriptEvent(legacy)).toMatchObject({
      kind: "tool",
      entityRef: {
        kind: "document",
        documentSeq: 1,
        sourceRef: "unc://owner/document/1-2",
      },
    });

    expect(() =>
      uiEventWireSchema.parse({
        ...legacy,
        payload: {
          ...legacy.payload,
          entityRef: { kind: "document", documentSeq: 1, sourceRef: "doc_1" },
        },
      }),
    ).toThrow();
  });
});

describe("chat-transcript-events ExternalMcpCall mapping", () => {
  const mcpCallEvent = (
    payload: {
      server: string;
      method: string;
      tool?: string;
      status: "ok" | "error";
      httpStatus?: number;
      latencyMs: number;
      error?: string;
    },
    source: UiEventWire["source"] = "agent",
  ): UiEventWire => ({
    id: "mcp-1",
    eventType: "ExternalMcpCall",
    payload: { type: "ExternalMcpCall", ...payload },
    source,
    createdAt: "2026-07-14T10:00:00.000Z",
    agentId: 7,
    taskId: "task-1",
  });

  it.each(["agent", "runtime"] as const)(
    "maps a %s tools/call invocation to the external-mcp-call transcript kind",
    (source) => {
      const result = mapUiEventWireToTranscriptEvent(
        mcpCallEvent(
          {
            server: "metabase",
            method: "tools/call",
            tool: "run_query",
            status: "ok",
            httpStatus: 200,
            latencyMs: 123,
          },
          source,
        ),
      );

      expect(result).not.toBeNull();
      if (result?.kind !== "external-mcp-call") throw new Error("expected external-mcp-call event");
      expect(result.id).toBe("mcp-1");
      expect(result.server).toBe("metabase");
      expect(result.method).toBe("tools/call");
      expect(result.tool).toBe("run_query");
      expect(result.status).toBe("ok");
      expect(result.latencyMs).toBe(123);
      expect(result.createdAt).toBe("2026-07-14T10:00:00.000Z");
      expect(result.agentId).toBe(7);
    },
  );

  it("omits `tool` when the invocation carries none (e.g. tools/list is never tracked, but defensively no tool field)", () => {
    const result = mapUiEventWireToTranscriptEvent(
      mcpCallEvent({ server: "metabase", method: "tools/call", status: "ok", latencyMs: 10 }),
    );
    expect(result).not.toBeNull();
    if (result?.kind !== "external-mcp-call") throw new Error("expected external-mcp-call event");
    expect(result.tool).toBeUndefined();
    expect("tool" in result).toBe(false);
  });

  it("maps an error status invocation", () => {
    const result = mapUiEventWireToTranscriptEvent(
      mcpCallEvent({
        server: "metabase",
        method: "resources/read",
        tool: "file:///a.txt",
        status: "error",
        httpStatus: 500,
        latencyMs: 42,
        error: "HTTP 500",
      }),
    );
    expect(result).not.toBeNull();
    if (result?.kind !== "external-mcp-call") throw new Error("expected external-mcp-call event");
    expect(result.status).toBe("error");
    expect(result.tool).toBe("file:///a.txt");
    expect(result.httpStatus).toBe(500);
    expect(result.error).toBe("HTTP 500");
  });

  it("maps a tool failure over a successful transport with its error text", () => {
    const result = mapUiEventWireToTranscriptEvent(
      mcpCallEvent(
        {
          server: "cloudwatch",
          method: "tools/call",
          tool: "describe_log_groups",
          status: "error",
          httpStatus: 200,
          latencyMs: 42,
          error:
            "Error executing tool describe_log_groups\nMCP server error log:\n[error] AccessDeniedException",
        },
        "runtime",
      ),
    );
    if (result?.kind !== "external-mcp-call") throw new Error("expected external-mcp-call event");
    expect(result.status).toBe("error");
    expect(result.httpStatus).toBe(200);
    expect(result.error).toContain("AccessDeniedException");
  });

  it("omits httpStatus and error on legacy rows without them", () => {
    const result = mapUiEventWireToTranscriptEvent(
      mcpCallEvent({ server: "metabase", method: "tools/call", status: "error", latencyMs: 5 }),
    );
    if (result?.kind !== "external-mcp-call") throw new Error("expected external-mcp-call event");
    expect("httpStatus" in result).toBe(false);
    expect("error" in result).toBe(false);
  });

  it("returns null for system source", () => {
    const result = mapUiEventWireToTranscriptEvent(
      mcpCallEvent(
        { server: "metabase", method: "tools/call", status: "ok", latencyMs: 5 },
        "system",
      ),
    );
    expect(result).toBeNull();
  });
});

describe("chat-transcript-events validation lifecycle", () => {
  function validationEvent(
    id: string,
    payload:
      | Extract<UiEventWire["payload"], { type: "ValidationStarted" }>
      | Extract<UiEventWire["payload"], { type: "ValidationCompleted" }>
      | Extract<UiEventWire["payload"], { type: "ValidationErrored" }>
      | Extract<UiEventWire["payload"], { type: "ValidationCancelled" }>,
  ): UiEventWire {
    return {
      id,
      eventType: payload.type,
      payload,
      source: "system",
      createdAt: `2026-08-11T10:00:0${id}.000Z`,
      agentId: 7,
      taskId: "task-1",
    };
  }

  it("shows Started only while running and supersedes it with the terminal event", () => {
    const started = validationEvent("1", {
      type: "ValidationStarted",
      validationId: "v1",
      kind: "plan",
      validatorWire: "validator",
      attempt: 1,
    });
    expect(mapUiEventWiresToTranscriptEvents([started])).toMatchObject([
      { kind: "validation", status: "started", validationId: "v1" },
    ]);

    const completed = validationEvent("2", {
      type: "ValidationCompleted",
      validationId: "v1",
      kind: "plan",
      validatorWire: "validator",
      attempt: 1,
    });
    // Backlog/live sources are not required to supply the array in lifecycle
    // order; timestamps (plus terminal precedence on ties) select the winner.
    expect(mapUiEventWiresToTranscriptEvents([completed, started])).toMatchObject([
      { kind: "validation", status: "completed", validationId: "v1" },
    ]);
  });

  it("maps validator loss to an errored terminal validation row", () => {
    const events = [
      validationEvent("1", {
        type: "ValidationStarted",
        validationId: "v2",
        kind: "result",
        validatorWire: "validator",
        attempt: 3,
      }),
      validationEvent("2", {
        type: "ValidationErrored",
        validationId: "v2",
        kind: "result",
        validatorWire: "validator",
        attempt: 3,
      }),
    ];
    expect(mapUiEventWiresToTranscriptEvents(events)).toMatchObject([
      { kind: "validation", status: "errored", validationId: "v2", attempt: 3 },
    ]);
  });

  it("carries the completed pass's report, and defaults it for a historical row", () => {
    const finding = {
      ref: "unc://proj/validation/4/1",
      severity: "MAJOR" as const,
      title: "No test for the retry path",
      detail: null,
      path: "src/retry.ts",
    };
    const reported = mapUiEventWiresToTranscriptEvents([
      validationEvent("1", {
        type: "ValidationCompleted",
        validationId: "v3",
        kind: "result",
        validatorWire: "validator",
        attempt: 1,
        summary: "One gap.",
        findings: [finding],
      }),
    ]);
    expect(reported).toMatchObject([
      { kind: "validation", status: "completed", summary: "One gap.", findings: [finding] },
    ]);

    const historical = mapUiEventWiresToTranscriptEvents([
      validationEvent("2", {
        type: "ValidationCompleted",
        validationId: "v4",
        kind: "plan",
        validatorWire: "validator",
        attempt: 1,
      }),
    ]);
    expect(historical).toMatchObject([
      { kind: "validation", status: "completed", summary: null, findings: [] },
    ]);
  });
});

describe("user comment acts carry their comments to the row", () => {
  function act(payload: UiEventWire["payload"]): UiEventWire {
    return uiEventWireSchema.parse({
      id: "act-1",
      eventType: payload.type,
      payload,
      source: "user",
      createdAt: "2026-10-05T10:00:00.000Z",
      agentId: null,
      taskId: "task-1",
    });
  }

  it.each([
    ["accepted", "result-accepted"],
    ["merge_requested", "result-merging"],
    ["merged", "result-merged"],
    ["merge_failed", "result-merge-failed"],
  ] as const)("maps Result decision %s", (decision, variant) => {
    expect(
      mapUiEventWireToTranscriptEvent(
        act({
          type: "UserResultDecision",
          userId: "u1",
          commandId: "c1",
          resultId: "r1",
          attemptId: "a1",
          decision,
        }),
      ),
    ).toMatchObject({
      kind: "user-act",
      variant,
      commandId: "c1",
      resultId: "r1",
      attemptId: "a1",
    });
  });

  it("keeps the reason when a deferred member acceptance is returned", () => {
    const event = act({
      type: "UserResultDecision",
      userId: "u1",
      commandId: "accept-with-conflict",
      resultId: "r1",
      attemptId: "a1",
      decision: "acceptance_returned",
      reason: "Memory 906 changed while this Result was under review.",
    });
    expect(mapUiEventWireToTranscriptEvent(event)).toMatchObject({
      kind: "user-act",
      variant: "result-accept-returned",
      userId: "u1",
      commandId: "accept-with-conflict",
      resultId: "r1",
      attemptId: "a1",
      feedback: "Memory 906 changed while this Result was under review.",
    });
    expect(
      uiEventWireSchema.safeParse({
        ...event,
        payload: { ...event.payload, reason: { privateMemory: "not a string" } },
      }).success,
    ).toBe(false);
  });

  it("maps Result feedback onto a directed user act", () => {
    expect(
      mapUiEventWireToTranscriptEvent(
        act({
          type: "UserDiffComments",
          userId: "u1",
          commandId: "c1",
          resultId: "r1",
          attemptId: "a1",
          scope: "task",
          commentCount: 0,
          feedback: "Fix this",
        }),
      ),
    ).toMatchObject({
      kind: "user-act",
      variant: "result-changes-requested",
      feedback: "Fix this",
    });
  });

  it("maps stored plan comments onto plan-commented and plan-rejected", () => {
    const comments = [{ quote: "Step 1", body: "Why?" }];
    expect(
      mapUiEventWireToTranscriptEvent(
        act({
          type: "UserPlanComments",
          userId: "u1",
          planId: "plan-1",
          commandId: "c1",
          requestHash: "h",
          commentCount: 1,
          comments,
        }),
      ),
    ).toMatchObject({ kind: "user-act", variant: "plan-commented", planComments: comments });
    expect(
      mapUiEventWireToTranscriptEvent(
        act({
          type: "UserRejectPlan",
          userId: "u1",
          planId: "plan-1",
          feedbackPreview: "[1] Why?",
          commentCount: 1,
          comments,
        }),
      ),
    ).toMatchObject({ kind: "user-act", variant: "plan-rejected", planComments: comments });
  });

  it("maps a system plan rejection to a rail row without the feedback preview", () => {
    const mapped = mapUiEventWireToTranscriptEvent(
      act({ type: "UserRejectPlan", userId: "", planId: "plan-1", feedbackPreview: "Too broad" }),
    );
    expect(mapped).toMatchObject({ kind: "rail", variant: "plan-rejected", bySystem: true });
    expect(mapped).not.toHaveProperty("detail");
  });

  it("maps diff and wireframe comments", () => {
    const diff = [{ file: "a.ts", line: 3, side: "new" as const, body: "Hm." }];
    expect(
      mapUiEventWireToTranscriptEvent(
        act({
          type: "UserDiffComments",
          userId: "u1",
          scope: "task",
          commentCount: 1,
          comments: diff,
        }),
      ),
    ).toMatchObject({ variant: "diff-commented", diffComments: diff });
    const wireframe = [{ elementId: "e1", elementName: "Nav", body: "Lower." }];
    expect(
      mapUiEventWireToTranscriptEvent(
        act({
          type: "UserWireframeComments",
          userId: "u1",
          commandId: "c1",
          requestHash: "h",
          wireframeRef: "unc://p/wireframe/1-1",
          commentCount: 1,
          comments: wireframe,
        }),
      ),
    ).toMatchObject({ variant: "wireframe-commented", wireframeComments: wireframe });
  });

  it("maps a wireframe general comment without an anchor to feedback", () => {
    expect(
      mapUiEventWireToTranscriptEvent(
        act({
          type: "UserWireframeComments",
          userId: "u1",
          commandId: "c1",
          requestHash: "h",
          wireframeRef: "unc://p/wireframe/1-1",
          commentCount: 0,
          comments: [],
          feedback: "Make the whole form shorter.",
        }),
      ),
    ).toMatchObject({
      variant: "wireframe-commented",
      commentCount: 0,
      feedback: "Make the whole form shorter.",
    });
  });

  it("leaves a legacy count-only row without comments", () => {
    const mapped = mapUiEventWireToTranscriptEvent(
      act({
        type: "UserPlanComments",
        userId: "u1",
        planId: "plan-1",
        commandId: "c1",
        requestHash: "h",
        commentCount: 2,
      }),
    );
    expect(mapped).toMatchObject({ variant: "plan-commented", commentCount: 2 });
    expect(mapped).not.toHaveProperty("planComments");
  });
});

describe("AgentExited transcript mapping", () => {
  function exited(
    exitCode: number | null,
    signal: string | null,
    exitReason?: "error" | "clean" | "stopped",
  ) {
    return uiEventWireSchema.parse({
      id: "exit-1",
      taskId: "task-1",
      agentId: 7,
      eventType: "AgentExited",
      source: "runtime",
      createdAt: "2026-08-09T10:00:00.000Z",
      payload: {
        type: "AgentExited",
        agentId: "7",
        exitCode: exitCode === null ? null : String(exitCode),
        signal,
        ...(exitReason ? { exitReason } : {}),
      },
    });
  }
  it.each([
    [23, null, "Agent exited (exit code 23)"],
    [null, "SIGKILL", "Agent exited (signal SIGKILL)"],
    [null, null, "Agent exited (unknown reason)"],
  ] as const)("renders unexpected exit evidence: code=%s signal=%s", (code, signal, message) => {
    expect(mapUiEventWireToTranscriptEvent(exited(code, signal, "error"))).toEqual({
      id: "exit-1",
      kind: "error",
      agentId: 7,
      message,
      createdAt: "2026-08-09T10:00:00.000Z",
    });
  });
  it("renders legacy unexpected exits without an explicit reason", () => {
    expect(mapUiEventWireToTranscriptEvent(exited(23, null))).toMatchObject({
      kind: "error",
      message: "Agent exited (exit code 23)",
    });
  });
  it.each(["clean", "stopped"] as const)("omits the error rail for a %s exit", (reason) => {
    expect(mapUiEventWireToTranscriptEvent(exited(0, null, reason))).toBeNull();
  });
});

describe("dm-origin automatic delivery notices", () => {
  it("renders the no-PR-loop publication notice at every verbosity", () => {
    const wire = uiEventWireSchema.parse({
      id: "pr-not-attached",
      taskId: "task-1",
      agentId: null,
      source: "system",
      eventType: "TaskPullRequestNotAttached",
      createdAt: "2026-08-09T10:00:00.000Z",
      payload: {
        type: "TaskPullRequestNotAttached",
        prNumber: 99,
        reason: "no_pr_follow_up_loop",
      },
    });
    for (const verbosity of ["concise", "verbose"] as const)
      expect(isVisibleAtVerbosity(wire, verbosity)).toBe(true);
    expect(mapUiEventWireToTranscriptEvent(wire)).toMatchObject({
      kind: "notice",
      message: "PR not attached: no PR follow-up loop",
    });
  });
  it("renders a visible non-failure skip reason without Result content", () => {
    const wire = uiEventWireSchema.parse({
      id: "dm-origin-skip",
      taskId: "task-1",
      agentId: null,
      eventType: "TaskAutomaticDeliverySkipped",
      source: "system",
      createdAt: "2026-08-09T10:00:00.000Z",
      payload: {
        type: "TaskAutomaticDeliverySkipped",
        channelId: "reports-channel",
        channelDisplayName: "#general",
        reason: "origin_channel_only",
      },
    });
    expect(isVisibleAtVerbosity(wire, "concise")).toBe(true);
    expect(mapUiEventWireToTranscriptEvent(wire)).toMatchObject({
      kind: "notice",
      message: "Not posted to #general because automatic delivery is routed to the origin channel.",
    });
  });
});

it("shows an access-revoked task channel closure at every transcript verbosity", () => {
  const closure = uiEventWireSchema.parse({
    id: "channel-closed",
    source: "system",
    agentId: null,
    taskId: "task-1",
    createdAt: "2026-08-09T10:00:00.000Z",
    eventType: "TaskChannelClosed",
    payload: {
      type: "TaskChannelClosed",
      channelId: "channel-id",
      reason: "destination_access_revoked",
    },
  });
  expect(mapUiEventWireToTranscriptEvent(closure)).toMatchObject({
    kind: "notice",
    message: "Task channel channel-id closed (destination_access_revoked).",
  });
  expect(isVisibleAtVerbosity(closure, "concise")).toBe(true);
});

describe("core channel send transcript", () => {
  it("renders a real agent post_to_channel audit with attribution", () => {
    const wire = uiEventWireSchema.parse({
      id: "core-send-1",
      eventType: "McpToolCall",
      source: "agent",
      agentId: 7,
      taskId: "task-1",
      createdAt: "2026-08-09T10:00:00.000Z",
      payload: {
        type: "McpToolCall",
        tool: "post_to_channel",
        args: JSON.stringify({ channel: "channel-1", fileCount: 0 }),
      },
    });
    expect(mapUiEventWiresToTranscriptEvents([wire])).toEqual([
      {
        id: wire.id,
        kind: "tool",
        tool: "post_to_channel",
        args: wire.payload.type === "McpToolCall" ? wire.payload.args : "",
        agentId: 7,
        createdAt: wire.createdAt,
      },
    ]);
    for (const verbosity of ["concise", "verbose"] as const)
      expect(
        isVisibleAtVerbosity({ eventType: "McpToolCall", tool: "post_to_channel" }, verbosity),
      ).toBe(true);
  });
});

it("goal presentation hides commits but preserves other events and regular-task commits", () => {
  const commit = {
    id: "commit",
    taskId: "task-1",
    agentId: null,
    source: "system" as const,
    eventType: "ArtifactCreated" as const,
    createdAt: "2026-08-09T10:00:00.000Z",
    payload: {
      type: "ArtifactCreated" as const,
      artifactType: "commit",
      artifactId: "commit",
      title: "Commit",
    },
  };
  expect(isEventVisibleForTaskKind(commit, "goal")).toBe(false);
  expect(isEventVisibleForTaskKind(commit, "regular")).toBe(true);
  expect(
    isEventVisibleForTaskKind(
      {
        ...commit,
        eventType: "UserChat",
        payload: { type: "UserChat", text: "Hello", userId: "user" },
      },
      "goal",
    ),
  ).toBe(true);
});

describe("provider delivery failure transcript", () => {
  it.each([
    "provider_rejected",
    "retry_exhausted",
    "destination_access_revoked",
    "unknown_private-destination-token",
  ])("renders %s as safe visible error copy", (errorCode) => {
    const wire: UiEventWire = {
      id: "delivery-failure-event",
      taskId: "task",
      agentId: null,
      source: "system",
      eventType: "TaskChannelDeliveryFailed",
      createdAt: "2026-11-03T00:00:00.000Z",
      payload: {
        type: "TaskChannelDeliveryFailed",
        outboxId: "outbox-op",
        channelId: "PRIVATE-DM-SECRET",
        operation: "post",
        errorCode,
      },
    };
    expect(uiEventWireSchema.safeParse(wire).success).toBe(true);
    const result = mapUiEventWireToTranscriptEvent(wire);
    expect(result).toMatchObject({ kind: "error", agentId: null });
    if (result?.kind !== "error") throw new Error("missing delivery error");
    expect(result.message).toContain("Channel delivery failed.");
    expect(result.message).not.toContain("PRIVATE-DM-SECRET");
    expect(result.message).not.toContain("unknown_private-destination-token");
    expect(isVisibleAtVerbosity(wire, "concise")).toBe(true);
  });
});

describe("McpStdioExited warning mapping", () => {
  const payload = {
    type: "McpStdioExited" as const,
    agentId: "7",
    executionGeneration: 2,
    spawnIncarnationId: "incarnation",
    alias: "fetch",
    integrationId: "integration",
    launchId: "00000000-0000-4000-8000-000000000007",
    command: "uvx" as const,
    package: "mcp-server-fetch==1.2.0",
    exitCode: null,
    signal: null,
    error: null,
    stderrTail: "redacted diagnostic\nline 2",
  };
  const event: UiEventWire = {
    id: "exit-1",
    taskId: "task-1",
    agentId: 7,
    eventType: "McpStdioExited",
    source: "runtime",
    createdAt: "2026-11-13T10:00:00.000Z",
    payload,
  };
  it.each([
    {
      exitCode: 0,
      signal: null,
      error: null,
      message: "MCP server fetch (uvx mcp-server-fetch==1.2.0) exited with code 0",
    },
    {
      exitCode: 1,
      signal: null,
      error: null,
      message: "MCP server fetch (uvx mcp-server-fetch==1.2.0) exited with code 1",
    },
    {
      exitCode: null,
      signal: 15,
      error: null,
      message: "MCP server fetch (uvx mcp-server-fetch==1.2.0) was killed by signal 15",
    },
    {
      exitCode: null,
      signal: null,
      error: "spawn failed" as const,
      message: "MCP server fetch failed: spawn failed",
    },
    {
      exitCode: null,
      signal: null,
      error: null,
      message: "MCP server fetch (uvx mcp-server-fetch==1.2.0) exited",
    },
  ])("maps diagnostics to warning: $message", ({ message, ...diagnostics }) => {
    expect(
      mapUiEventWireToTranscriptEvent({ ...event, payload: { ...payload, ...diagnostics } }),
    ).toEqual({
      id: event.id,
      kind: "warning",
      message,
      detail: payload.stderrTail,
      createdAt: event.createdAt,
      agentId: 7,
    });
  });
  it("omits empty detail and refuses non-runtime sources", () => {
    const mapped = mapUiEventWireToTranscriptEvent({
      ...event,
      payload: { ...payload, stderrTail: "" },
    });
    expect(mapped?.kind).toBe("warning");
    expect(mapped).not.toHaveProperty("detail");
    for (const source of ["agent", "system"] as const)
      expect(mapUiEventWireToTranscriptEvent({ ...event, source })).toBeNull();
  });
});

it.each(["child", null])("maps child milestones as unauthored rows: %s", (childTaskId) => {
  const event = uiEventWireSchema.parse({
    id: "child-transition",
    eventType: "ChildTaskTransition",
    payload: { type: "ChildTaskTransition", childTaskId, transition: "validation_stopped" },
    createdAt: new Date().toISOString(),
    source: "system",
    taskId: "parent",
    agentId: null,
  });
  expect(mapUiEventWireToTranscriptEvent(event)).toMatchObject({
    kind: "child-transition",
    childTaskId,
    transition: "validation_stopped",
    agentId: null,
  });
  expect(isVisibleAtVerbosity(event, "concise")).toBe(true);
});

describe("uncover transcript copy", () => {
  it("names the hub and board for board-scoped searches", () => {
    expect(uncoverSearchPhrase("https://unc.sh/over/unc/issues", "runtime")).toBe(
      "Searched unc issues for “runtime”",
    );
    expect(uncoverSearchPhrase("/npm/@scope/pkg/features")).toBe("Searched pkg feature requests");
    expect(uncoverSearchPhrase("/github/uncooks/unc/issues")).toBe("Searched unc issues");
    expect(uncoverSearchPhrase("/maven/org.x/core/issues")).toBe("Searched core issues");
  });

  it("knows each hub type's ref length, including scoped npm packages and ecosystem roots", () => {
    expect(uncoverHubLength(["unc"])).toBe(1);
    expect(uncoverHubLength(["cargo", "serde"])).toBe(2);
    expect(uncoverHubLength(["npm", "react"])).toBe(2);
    expect(uncoverHubLength(["npm", "@scope", "pkg"])).toBe(3);
    expect(uncoverHubLength(["npm", "~"])).toBe(2);
    expect(uncoverHubLength(["github", "uncooks", "unc"])).toBe(3);
    expect(uncoverHubLength(["github", "~"])).toBe(2);
    expect(uncoverHubLength(["maven", "org.x", "core"])).toBe(3);
    expect(uncoverHubLength(["uncover"])).toBeNull();
    expect(uncoverHubLength(["home", "user"])).toBeNull();
    expect(uncoverHubLength(["constructor"])).toBeNull();
    expect(uncoverHubLength([])).toBeNull();
  });

  it("uses title records or quiet fallback on topic and item searches instead of refs", () => {
    const titles = new Map([["/npm/@scope/pkg/12", "Runtime stalls after reconnect"]]);
    expect(uncoverSearchPhrase("/npm/@scope/pkg/12/p1", "runtime", titles)).toBe(
      "Searched “Runtime stalls after reconnect” for “runtime”",
    );
    expect(uncoverSearchPhrase("/unc/12/3")).toBe("Searched an uncover topic");
  });

  it("describes a titleless proposal by its own excerpt", () => {
    expect(uncoverWritePhrase("proposal", undefined, undefined, "Skip the queue after wake.")).toBe(
      "Proposed “Skip the queue after wake.”",
    );
  });
});
