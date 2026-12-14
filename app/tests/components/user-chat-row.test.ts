import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import type { ComponentProps } from "react";
import { entry } from "../helpers/client-commands";

vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) =>
    createElement("span", { "data-testid": "prose" }, value),
}));
const { UserChatRow } = await import("@/components/chat/user-chat-row");
const ev: Extract<ChatTranscriptEvent, { kind: "user" }> = {
  id: "chat-1",
  kind: "user",
  text: "Review this",
  createdAt: "2026-10-12T11:00:00.000Z",
  agentId: null,
  userId: "user-1",
  pending: false,
  deliveryFailure: { cause: "deliberate_stop", attemptId: "chat-1" },
  recipientFailures: [
    { recipient: { agentId: 4, roleId: "worker", wire: "worker" }, cause: "needs_manual_start" },
  ],
};
const actions = { onRetry: vi.fn(), onCancel: vi.fn(), onInterruptAndSend: vi.fn() };
function render(props: Partial<ComponentProps<typeof UserChatRow>> = {}) {
  return renderToStaticMarkup(
    createElement(UserChatRow, { ev, projectId: "project-1", ...actions, ...props }),
  );
}

describe("failed user chat row", () => {
  it("puts each failure below and outside the red bubble, with Retry and Discard in the left slot", () => {
    const html = render();
    expect(html).toContain('data-delivery-failed="true"');
    expect(html).toContain("border-destructive/50 bg-destructive/10");
    expect(html.match(/data-testid="chat-delivery-failure-line"/g)).toHaveLength(2);
    expect(html).toContain("Not delivered · the coordinator was stopped");
    expect(html).toContain("Not delivered to @worker · the agent was stopped");
    const bubbleEnd = html.lastIndexOf("</button></div></div></div>");
    expect(bubbleEnd).toBeGreaterThan(0);
    expect(html.indexOf("chat-delivery-failure-line")).toBeGreaterThan(bubbleEnd);
    expect(html).toContain("text-[var(--tone-error-text)]");
    expect(html).toContain("chat-bubble-retry");
    expect(html).toContain("chat-bubble-discard");
    expect(html).toContain("right-full");
    expect(html).not.toContain("chat-message-interrupt-send");
    expect(html).not.toContain("chat-message-copy");
    expect(html).not.toContain("unsent");
  });
  it("leaves teammate failures visible without offering author-only controls", () => {
    const html = render({ onRetry: undefined, onCancel: undefined, onInterruptAndSend: undefined });
    expect(html).toContain("chat-delivery-failure-line");
    expect(html).not.toContain("chat-bubble-retry");
    expect(html).not.toContain("chat-bubble-discard");
  });
  it("pulses the existing bubble while a persisted retry is queued", () => {
    const html = render({
      ev: { ...ev, recipientFailures: [] },
      retryCommand: entry({ kind: "retryChatDelivery", payload: { eventId: ev.id } }),
    });
    expect(html).toContain('data-pending="true"');
    expect(html).toContain("unsent");
    expect(html).not.toContain("chat-delivery-failure-line");
    expect(html).not.toContain("data-delivery-failed");
  });
  it("offers Stop retrying after an unknown retry without confusing it with Discard", () => {
    const html = render({
      ev: { ...ev, recipientFailures: [] },
      retryCommand: entry({
        kind: "retryChatDelivery",
        payload: { eventId: ev.id },
        hadUnknownAttempt: true,
      }),
      onDiscardCommand: vi.fn(),
    });
    expect(html).toContain("Stop retrying this message");
    expect(html).toContain("command-outbox-discard");
    expect(html).not.toContain("chat-bubble-discard");
    expect(html).not.toContain("chat-message-cancel");
  });
  it("keeps both failed actions disabled while their operation is pending", () => {
    const html = render({ retryDisabled: true, cancelDisabled: true });
    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });
});

const { LocalCommandRows } = await import("@/components/local-command-rows");

describe("local chat command rows", () => {
  const chat = (overrides: Parameters<typeof entry>[0]) =>
    entry({
      kind: "sendCoordinatorInput",
      surface: "chat",
      ownerRef: "project-1",
      payload: { text: "Start the manager", commandId: "command-1" },
      ...overrides,
    });
  function renderRows(row: ReturnType<typeof entry>) {
    return renderToStaticMarkup(
      createElement(LocalCommandRows, {
        entries: [row],
        onDiscard: vi.fn(),
        onRetry: vi.fn(),
        projectId: "project-1",
      }),
    );
  }

  it("shows a refused message as a failed bubble with its error, Retry and Discard", () => {
    const html = renderRows(
      chat({ state: "refused", attempts: 1, error: 'Runtime "B" is not connected' }),
    );
    expect(html).toContain('data-delivery-failed="true"');
    expect(html).toContain("chat-bubble-retry");
    expect(html).toContain("chat-bubble-discard");
    expect(html).toContain('data-testid="chat-delivery-failure-line"');
    expect(html).toContain("Runtime &quot;B&quot; is not connected");
    expect(html).not.toContain("unsent");
    expect(html).not.toContain("chat-command-retrying-line");
  });

  it("keeps a transiently failed message pending and shows its last error", () => {
    const html = renderRows(
      chat({ state: "unknown", attempts: 2, hadUnknownAttempt: true, error: "Request timed out" }),
    );
    expect(html).toContain('data-pending="true"');
    expect(html).toContain("command-outbox-discard");
    expect(html).toContain("Retrying · Request timed out");
    expect(html).not.toContain("data-delivery-failed");
    expect(html).not.toContain("chat-bubble-retry");
  });
});

describe("paused saved chat", () => {
  it("preserves immediate send for unpaused pending messages", () => {
    const html = render({
      ev: { ...ev, pending: true, deliveryFailure: undefined, recipientFailures: [] },
    });
    expect(html).toContain("chat-message-interrupt-send");
    expect(html).not.toContain("Waiting for Resume");
  });
  it("explains pending delivery and removes immediate send while retaining cancel", () => {
    const html = render({
      ev: { ...ev, pending: true, deliveryFailure: undefined, recipientFailures: [] },
      executionPaused: true,
    });
    expect(html).toContain("Waiting for Resume");
    expect(html).not.toContain("Interrupt and send now");
    expect(html).not.toContain("chat-message-interrupt-send");
    expect(html).toContain("chat-message-cancel");
  });
  it("does not label delivered or failed messages as waiting", () => {
    expect(render({ executionPaused: true })).not.toContain("Waiting for Resume");
    expect(
      render({
        ev: { ...ev, pending: false, deliveryFailure: undefined, recipientFailures: [] },
        executionPaused: true,
      }),
    ).not.toContain("Waiting for Resume");
  });
});
