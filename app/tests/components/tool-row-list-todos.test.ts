import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// `useEntityRowAction` reaches for the app router for URL-backed refs. A todo
// ref is drawer-backed and never touches it, but the hook still runs.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
// A todo row opens through its entity ref; the link opener's providers are not mounted.
vi.mock("@/hooks/use-custom-link-interceptor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-custom-link-interceptor")>()),
  useOpenCustomLink: () => ({ openCustomLink: vi.fn() }),
}));
import { ChatTranscriptEventRow } from "@/components/chat/transcript-event-row";
import { UncLinkProvider } from "@/contexts/unc-link";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";

function renderTodoToolRow(ev: Extract<ChatTranscriptEvent, { kind: "tool" }>): string {
  return renderToStaticMarkup(
    createElement(
      UncLinkProvider,
      null,
      createElement(ChatTranscriptEventRow, {
        ev,
        projectId: "project-db-id",
        taskId: "task-db-id",
      }),
    ),
  );
}

describe("todo tool rows", () => {
  it("renders a list_todos row inert", () => {
    const html = renderTodoToolRow({
      id: "tool-list",
      kind: "tool",
      tool: "list_todos",
      args: "{}",
      createdAt: "2026-09-17T10:00:00.000Z",
      agentId: 3,
    });

    expect(html).toContain("list_todos");
    // No click affordance at all: the row names a read of the whole list, and
    // there is no list drawer anywhere in the app for it to point at.
    expect(html).not.toContain("<button");
    expect(html).not.toContain("is-interactive");
  });

  it("keeps a create_todo row opening its todo", () => {
    const html = renderTodoToolRow({
      id: "tool-create",
      kind: "tool",
      tool: "create_todo",
      args: '{"content":"Ship it"}',
      createdAt: "2026-09-17T10:00:00.000Z",
      agentId: 3,
      entityRef: { kind: "todo", todoSeq: 4 },
    });

    expect(html).toContain("create_todo");
    expect(html).toContain("<button");
    expect(html).toContain("is-interactive");
  });
});
