import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { UncLinkProvider } from "@/contexts/unc-link";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";

// The prose body renders through `MarkdownView`, whose link interceptor needs
// providers this test has no reason to mount. This test is about the directed
// header — who did what to whom — so the body is stubbed to a marker element.
vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) =>
    createElement("div", { "data-testid": "prose" }, value),
}));

const { DirectedMessageRow } = await import("@/components/chat-transcript");
const { ChatVerboseSsrProvider } = await import("@/components/chat-verbose");

const base: Extract<ChatTranscriptEvent, { kind: "directed" }> = {
  id: "ev-1",
  kind: "directed",
  inputKind: "question",
  senderWire: "coordinator",
  recipientAgentId: 7,
  todoSeq: 12,
  body: "Which migration ran first?",
  createdAt: "2026-08-17T10:00:00.000Z",
  agentId: 3,
};

const agentRoleMap = new Map([
  [7, "ts"],
  [3, "coordinator"],
]);

describe("DirectedMessageRow", () => {
  it("reads as a sentence naming the recipient", () => {
    const html = renderToStaticMarkup(
      createElement(DirectedMessageRow, { ev: base, projectId: "p1", agentRoleMap }),
    );

    expect(html).toContain("asked");
    expect(html).toContain("ts");
    expect(html).toContain("Which migration ran first?");
    // The noun label and the arrow are what the phrase replaced.
    expect(html).not.toContain("Question");
    expect(html).not.toContain("→");
  });

  it("drops the todo number — the sentence carries the link instead", () => {
    const html = renderToStaticMarkup(
      createElement(
        UncLinkProvider,
        null,
        createElement(DirectedMessageRow, {
          ev: base,
          projectId: "p1",
          taskId: "t1",
          agentRoleMap,
        }),
      ),
    );
    expect(html).toContain('aria-label="Open todo #12"');
    expect(html).not.toContain("#12<");
  });

  it("leaves the header inert when no todo drawer is mounted", () => {
    // No provider in this render, so the phrase must not become a button that
    // would do nothing on click.
    const html = renderToStaticMarkup(
      createElement(DirectedMessageRow, { ev: base, projectId: "p1", taskId: "t1", agentRoleMap }),
    );
    expect(html).not.toContain("<button");
    expect(html).toContain("asked");
  });

  it("falls back to the agent id when the role map has no entry", () => {
    const html = renderToStaticMarkup(
      createElement(DirectedMessageRow, { ev: base, projectId: "p1" }),
    );

    expect(html).toContain("#7");
  });

  // Under a filter every row involves the selected agent. Naming it on an
  // inbound row would repeat a word that never varies, so the phrase goes bare.
  it("drops the counterparty when it is the filtered agent", () => {
    const outbound = renderToStaticMarkup(
      createElement(DirectedMessageRow, {
        ev: base,
        projectId: "p1",
        agentRoleMap,
        filterAgentId: 3,
      }),
    );
    expect(outbound).toContain("asked");
    expect(outbound).toContain("ts");
    expect(outbound).not.toContain("coordinator");

    // Inbound has no run header above it — the filter suppresses it — so the
    // sender leads the sentence rather than the row losing its identity.
    const inbound = renderToStaticMarkup(
      createElement(DirectedMessageRow, {
        ev: base,
        projectId: "p1",
        agentRoleMap,
        filterAgentId: 7,
      }),
    );
    expect(inbound).toContain("asked a question");
    expect(inbound).toContain("coordinator");
    expect(inbound).not.toContain(">ts<");
  });

  it("still renders the phrase when the payload had no seq", () => {
    const noSeq = { ...base };
    delete noSeq.todoSeq;
    const html = renderToStaticMarkup(
      createElement(DirectedMessageRow, { ev: noSeq, projectId: "p1", agentRoleMap }),
    );

    expect(html).not.toContain("<button");
    expect(html).toContain("asked");
    expect(html).toContain("ts");
  });

  describe("delivered text", () => {
    // A worker assignment with an attached document: the coordinator wrote the
    // brief, the worker received it framed and with the file link swapped for
    // the read instruction.
    const assignment: Extract<ChatTranscriptEvent, { kind: "directed" }> = {
      ...base,
      inputKind: "assignment",
      body: "Review [spec](file://docs/spec.md).",
      deliveredText:
        "Assignment from coordinator:\n\nReview read unc://p/document/4 for the attached document.",
    };
    const render = (ev: typeof assignment, verbose: boolean) => {
      const props: ComponentProps<typeof ChatVerboseSsrProvider> = {
        value: verbose,
        children: createElement(DirectedMessageRow, { ev, projectId: "p1", agentRoleMap }),
      };
      return renderToStaticMarkup(createElement(ChatVerboseSsrProvider, props));
    };

    it("offers the delivered text collapsed under the sender's words in verbose", () => {
      const html = render(assignment, true);
      expect(html).toContain("Review [spec](file://docs/spec.md).");
      expect(html).toContain('data-testid="delivered-text"');
      expect(html).toContain('aria-expanded="false"');
      expect(html).toContain("Delivered text");
      expect(html).not.toContain("for the attached document");
    });

    it("hides the disclosure in concise", () => {
      const html = render(assignment, false);
      expect(html).toContain("Review [spec](file://docs/spec.md).");
      expect(html).not.toContain("delivered-text");
    });

    it("renders nothing extra when the payload is the sender's words", () => {
      const plain = { ...assignment };
      delete plain.deliveredText;
      expect(render(plain, true)).not.toContain("delivered-text");
    });

    it("offers it under a person's reply too", () => {
      const html = render(
        {
          ...assignment,
          inputKind: "question_answered",
          senderWire: "user_joe",
          senderUserId: "u1",
          body: "Yes",
          deliveredText: "Answer from user_joe:\n\nYes",
        },
        true,
      );
      expect(html).toContain('data-direction="user-reply"');
      expect(html).toContain('data-testid="delivered-text"');
    });

    it("frames an undelivered reply in red and claims no delivered text", () => {
      const html = render(
        {
          ...assignment,
          inputKind: "question_answered",
          senderWire: "user_joe",
          senderUserId: "u1",
          body: "Yes",
          deliveredText: "Answer from user_joe:\n\nYes",
          deliveryFailure: "Not delivered (dropped)",
        },
        true,
      );
      expect(html).toContain('data-delivery-failed="true"');
      expect(html).toContain('data-testid="chat-delivery-failure-line"');
      expect(html).toContain("Not delivered (dropped)");
      expect(html).not.toContain("delivered-text");
    });

    it("frames an undelivered agent brief in red and claims no delivered text", () => {
      const html = render({ ...assignment, deliveryFailure: "Not delivered (dropped)" }, true);
      expect(html).toContain('data-delivery-failed="true"');
      expect(html).toContain("Not delivered (dropped)");
      expect(html).not.toContain("delivered-text");
    });
  });
});
