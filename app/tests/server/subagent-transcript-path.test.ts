import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { mapUiEventWiresToTranscriptEvents } from "@/lib/chat-transcript-projection";
import { isVisibleAtVerbosity } from "@/lib/transcript-verbosity";
import type { EventPayloadJson } from "@/server/db/json-types";
import type { events } from "@/server/db/schema";
import { RUNTIME_PROTOCOL_VERSION, signalEnvelopeSchema } from "@/server/runtime/protocol";
import { uiEventWireFromRow } from "@/server/ui/event-wire";

vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) => createElement("div", null, value),
}));

const { ChatTranscriptEventRow } = await import("@/components/chat/transcript-event-row");

function persistedRuntimeRow(payload: EventPayloadJson): typeof events.$inferSelect {
  return {
    id: "evt-subagent-1",
    taskId: "task-1",
    agentId: 7,
    channelId: null,
    dedupeKey: null,
    followupInputEnqueuedAt: null,
    followupRepairAt: null,
    followupRepairClaimToken: null,
    followupRepairClaimUntil: null,
    followupRetryAttempts: 0,
    followupRetryFirstFailedAt: null,
    followupRetryNotBefore: null,
    followupRetryGaveUpAt: null,
    followupRetryLastError: null,
    lifecycleSubjectKind: null,
    lifecycleTaskId: null,
    lifecycleAgentId: null,
    previousLifecycleEventId: null,
    eventType: payload.type,
    source: "runtime",
    payload,
    createdAt: new Date("2026-08-21T18:30:00.000Z"),
  };
}

describe("protocol-v11 SubagentMessage transcript path", () => {
  it("survives concise delivery and projection as an openable detail row", () => {
    const envelope = signalEnvelopeSchema.parse({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "signal",
      signalId: "018f47b8-65fd-7aba-bc12-7b0c8e8a11f1",
      signal: {
        type: "SubagentMessage",
        agentId: "7",
        executionGeneration: 4,
        spawnIncarnationId: "018f47b8-65fd-7aba-bc12-7b0c8e8a11f2",
        turnEpoch: 9,
        subagentId: "test-subagent-001",
        agentType: "rust",
        description: "Compile and test the module",
        prompt: "Compile the module.",
        response: "All tests passed.",
        tokenUsage: {
          inputTokens: 1500,
          outputTokens: 300,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 200,
        },
      },
    });
    expect(envelope.v).toBe(RUNTIME_PROTOCOL_VERSION);

    if (envelope.signal.type !== "SubagentMessage") throw new Error("expected SubagentMessage");
    const wire = uiEventWireFromRow(persistedRuntimeRow(envelope.signal));
    expect(isVisibleAtVerbosity({ eventType: wire.eventType }, "concise")).toBe(true);

    const rows = mapUiEventWiresToTranscriptEvents([wire]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "subagent",
      subagentId: "test-subagent-001",
      prompt: "Compile the module.",
      response: "All tests passed.",
      inputTokens: "1500",
      outputTokens: "300",
      cacheCreationInputTokens: "200",
    });

    const row = rows[0];
    if (row?.kind !== "subagent") throw new Error("expected subagent transcript row");
    const html = renderToStaticMarkup(
      createElement(ChatTranscriptEventRow, {
        ev: row,
        projectId: "project-1",
        onSubagentClick: () => undefined,
      }),
    );
    expect(html).toContain('aria-label="Show subagent details"');
    expect(html).toContain("Compile and test the module");
  });
});
