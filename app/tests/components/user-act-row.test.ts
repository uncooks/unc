import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { mapUiEventWiresToTranscriptEvents } from "@/lib/chat-transcript-projection";
import type { UiEventWire } from "@/lib/ui-event-wire";

// The feedback renders through `MarkdownView`, whose link interceptor needs
// providers this test has no reason to mount.
vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) =>
    createElement("div", { "data-testid": "prose" }, value),
}));

// No drawer stack under a static render; a stub is enough to show the row
// becomes a control when there is one.
const uncLink = vi.hoisted(() => ({ current: null as { openUncRef: () => void } | null }));
vi.mock("@/contexts/unc-link", () => ({ useUncLink: () => uncLink.current }));

// A commented wireframe opens through the prose link opener, which resolves
// the ref's own project.
vi.mock("@/hooks/use-custom-link-interceptor", () => ({
  useOpenCustomLink: () => ({ openCustomLink: vi.fn() }),
}));

const documentDiff = vi.hoisted(() => ({
  current: null as { openDocumentDiff: () => void } | null,
}));
vi.mock("@/contexts/document-diff-drawer", () => ({
  useDocumentDiffDrawer: () => documentDiff.current,
}));

const mergeView = vi.hoisted(() => ({
  issue: null as { commandId: string; kind: "unresolved" | "rejected"; message: string } | null,
  resultId: "result-1",
  attemptId: "attempt-1",
}));
vi.mock("@/hooks/use-task-result-view", () => ({
  useTaskResultView: () => ({
    currentResult: {
      id: mergeView.resultId,
      currentAttemptId: mergeView.attemptId,
      mergeIssue: mergeView.issue,
    },
    winningAcceptedResult: null,
  }),
}));

const { UserActRow } = await import("@/components/chat/user-act-row");
const { humanBubbleAuthorId } = await import("@/components/chat/transcript-event-types");

type UserActEvent = Extract<ChatTranscriptEvent, { kind: "user-act" }>;

const base: UserActEvent = {
  id: "ev-1",
  kind: "user-act",
  variant: "plan-rejected",
  planId: "plan-1",
  userId: "u1",
  createdAt: "2026-08-17T10:00:00.000Z",
  agentId: null,
};

function render(ev: UserActEvent): string {
  return renderToStaticMarkup(createElement(UserActRow, { ev, projectId: "p1", taskId: "task-1" }));
}

describe("UserActRow", () => {
  it("frames undelivered comments as a failed bubble with the failure line under it", () => {
    const html = render({
      ...base,
      variant: "document-commented",
      planId: undefined,
      commentCount: 1,
      documentComments: [
        { field: "body", side: "after", line: 44, quote: "howto", body: "discussion" },
      ],
      deliveryFailure: "Not delivered (dropped)",
    });
    expect(html).toContain('data-delivery-failed="true"');
    expect(html).toContain('data-testid="chat-delivery-failure-line"');
    expect(html).toContain("Not delivered (dropped)");
    expect(html).toContain("discussion");
  });

  it("gives a rejection with feedback the same shape as an answer: a sentence over the person's bubble", () => {
    // The point of the whole change. This prose used to reach the transcript
    // nowhere at all in concise mode.
    const html = render({ ...base, feedback: "The rollback story is missing." });

    expect(html).toContain("Rejected the plan");
    expect(html).toContain("The rollback story is missing.");
    // The bubble, not a metadata row.
    expect(html).not.toContain("chat-meta-row");
    // The sentence opens the plan it is about.
    expect(html).toContain("planId=plan-1");
  });

  it("keeps a legacy comment-only rejection compact, counting the comments", () => {
    // Written before the comments were stored: the count is all there is.
    const html = render({ ...base, commentCount: 3 });

    expect(html).toContain("Rejected the plan");
    expect(html).toContain("3 comments");
    expect(html).toContain("chat-meta-row");
    expect(html).toContain("planId=plan-1");
  });

  it("shows stored region comments in the bubble, quote first, then the feedback", () => {
    const html = render({
      ...base,
      commentCount: 2,
      planComments: [
        { quote: "Step 3: drop the table", body: "Back it up first." },
        { quote: "", body: "General note." },
      ],
      feedback: "Otherwise fine.",
    });

    expect(html).not.toContain("chat-meta-row");
    expect(html).toContain("Rejected the plan");
    expect(html).toContain("&gt; Step 3: drop the table");
    expect(html).toContain("Back it up first.");
    expect(html).toContain("General note.");
    expect(html.indexOf("General note.")).toBeLessThan(html.indexOf("Otherwise fine."));
    expect(html).toContain("planId=plan-1");
  });

  it("renders plan comments that rejected nothing as a bubble linked to the plan", () => {
    const html = render({
      ...base,
      variant: "plan-commented",
      commentCount: 1,
      planComments: [{ quote: "Add a cache", body: "Which eviction policy?" }],
    });

    expect(html).toContain("Commented on the plan");
    expect(html).toContain("Which eviction policy?");
    expect(html).not.toContain("chat-meta-row");
    expect(html).toContain("planId=plan-1");
  });

  it("renders general document feedback without anchors as a prose bubble", () => {
    const html = render({
      ...base,
      variant: "document-commented",
      planId: undefined,
      commentCount: 0,
      feedback: "Overall, tighten the introduction.",
    });
    expect(html).toContain("Commented on the document");
    expect(html).toContain("Overall, tighten the introduction.");
    expect(html).not.toContain("chat-meta-row");
  });

  it("renders diff comments with their file and line", () => {
    const html = render({
      ...base,
      variant: "diff-commented",
      planId: undefined,
      scope: "uncommitted",
      commentCount: 2,
      diffComments: [
        { file: "src/a.ts", line: 12, side: "new", body: "Unbounded read." },
        { file: "src/b.ts", line: 3, side: "old", body: "Why removed?" },
      ],
    });

    expect(html).toContain("Commented on uncommitted changes");
    expect(html).toContain("`src/a.ts:12`");
    expect(html).toContain("Unbounded read.");
    expect(html).toContain("`src/b.ts:3` (old)");
    expect(html).not.toContain("chat-meta-row");
  });

  it("renders general wireframe feedback without an anchor, or after its anchored notes", () => {
    const act = {
      ...base,
      variant: "wireframe-commented" as const,
      planId: undefined,
      wireframeRef: "unc://p/wireframe/4-2",
      commentCount: 0,
      feedback: "General feedback on the wireframe.",
    };
    const only = render(act);
    expect(only).toContain("Commented on the wireframe");
    expect(only).toContain(act.feedback);
    expect(only).not.toContain("chat-meta-row");
    const combined = render({
      ...act,
      commentCount: 1,
      wireframeComments: [{ elementId: "e1", elementName: "Header", body: "Too tall." }],
    });
    expect(combined.indexOf("Too tall.")).toBeLessThan(combined.indexOf(act.feedback));
  });

  it("renders wireframe comments by element and opens the wireframe", () => {
    uncLink.current = { openUncRef: vi.fn() };
    try {
      const html = render({
        ...base,
        variant: "wireframe-commented",
        planId: undefined,
        wireframeRef: "unc://p/wireframe/4-2",
        commentCount: 1,
        wireframeComments: [{ elementId: "e1", elementName: "Header", body: "Too tall." }],
      });

      expect(html).toContain("Commented on the wireframe");
      expect(html).toContain("**Header**");
      expect(html).toContain("Too tall.");
      expect(html).toContain('aria-label="Open wireframe"');
    } finally {
      uncLink.current = null;
    }
  });

  it("renders document diff comments by quote and opens the document diff", () => {
    documentDiff.current = { openDocumentDiff: vi.fn() };
    try {
      const html = render({
        ...base,
        variant: "document-commented",
        planId: undefined,
        documentTarget: { kind: "proposal_diff", proposalRef: "unc://p/document/3-1" },
        commentCount: 2,
        documentComments: [
          { field: "body", side: "after", line: 3, quote: "Ship it.", body: "Name the env." },
          { field: "title", side: "before", quote: "Guide", body: "Keep the old name." },
        ],
      });

      expect(html).toContain("Commented on the document");
      expect(html).toContain("&gt; Ship it.");
      expect(html).toContain("Name the env.");
      expect(html).toContain("`title` (before)");
      expect(html).not.toContain("chat-meta-row");
      expect(html).toContain('aria-label="Open document diff"');
    } finally {
      documentDiff.current = null;
    }
  });

  it("keeps a count-only document comment row compact", () => {
    const html = render({
      ...base,
      variant: "document-commented",
      planId: undefined,
      documentTarget: {
        kind: "revision_diff",
        documentRef: "unc://p/document/3",
        fromRef: null,
        toRef: "unc://p/document/3-1",
      },
      commentCount: 2,
    });

    expect(html).toContain("chat-meta-row");
    expect(html).toContain("Commented on the document");
    expect(html).toContain("2 comments");
  });

  it("links a legacy wireframe row to the wireframe too", () => {
    uncLink.current = { openUncRef: vi.fn() };
    try {
      const html = render({
        ...base,
        variant: "wireframe-commented",
        planId: undefined,
        wireframeRef: "unc://p/wireframe/4-2",
        commentCount: 2,
      });

      expect(html).toContain("chat-meta-row");
      expect(html).toContain('aria-label="Open wireframe"');
    } finally {
      uncLink.current = null;
    }
  });

  it("keeps a legacy diff batch with feedback as its feedback bubble", () => {
    const html = render({
      ...base,
      variant: "diff-commented",
      planId: undefined,
      scope: "task",
      commentCount: 4,
      feedback: "Two of these reads are unbounded.",
    });

    expect(html).not.toContain("chat-meta-row");
    expect(html).toContain("Two of these reads are unbounded.");
  });

  it.each([
    ["merge-1", "unresolved", true],
    ["older-merge", "unresolved", false],
  ] as const)(
    "shows unknown merge outcomes only for matching command %s with issue %s",
    (commandId, kind, unknown) => {
      mergeView.issue = {
        commandId: "merge-1",
        kind,
        message: "Provider did not confirm the merge",
      };
      try {
        const html = render({
          ...base,
          planId: undefined,
          variant: "result-merging",
          resultId: "result-1",
          attemptId: "attempt-1",
          commandId,
        });
        expect(html).toContain("Merging the Result");
        expect(html.includes("outcome unknown")).toBe(unknown);
        expect(html).toContain('role="status"');
      } finally {
        mergeView.issue = null;
      }
    },
  );

  it("renders a returned acceptance as a member turn with the reason, not a successful accept", () => {
    const html = render({
      id: "accept-returned",
      kind: "user-act",
      variant: "result-accept-returned",
      resultId: "result-1",
      attemptId: "attempt-1",
      commandId: "deferred-accept",
      userId: "u1",
      createdAt: "2026-08-17T10:00:00.000Z",
      agentId: null,
      feedback: "Memory 906 has conflicting changes.",
    });
    expect(html).toContain("Accepted the Result, but it needs changes first");
    expect(html).toContain("lucide-x");
    expect(html).toContain('data-testid="prose"');
    expect(html).toContain("Memory 906 has conflicting changes.");
    expect(html).not.toContain('role="status"');
  });

  it("replaces a rejected merge's spinner with its terminal failure decision", () => {
    const decision = (value: "merge_requested" | "merge_failed"): UiEventWire => ({
      id: value,
      eventType: "UserResultDecision",
      payload: {
        type: "UserResultDecision",
        userId: "u1",
        commandId: "merge-1",
        resultId: "result-1",
        attemptId: "attempt-1",
        decision: value,
      },
      source: "user",
      createdAt: "2026-08-17T10:00:00.000Z",
      agentId: null,
      taskId: "task-1",
    });
    mergeView.issue = {
      commandId: "merge-1",
      kind: "rejected",
      message: "Provider refused the merge",
    };
    try {
      const rows = mapUiEventWiresToTranscriptEvents([
        decision("merge_requested"),
        decision("merge_failed"),
      ]);
      expect(rows).toHaveLength(1);
      const row = rows[0];
      if (row?.kind !== "user-act") throw new Error("Result decision row missing");
      expect(row.variant).toBe("result-merge-failed");
      const html = render(row);
      expect(html).toContain("Merge failed");
      expect(html).toContain("lucide-x");
      expect(html).not.toContain("Merging the Result");
      expect(html).not.toContain('role="status"');
      expect(html).not.toContain("outcome unknown");
    } finally {
      mergeView.issue = null;
    }
  });

  it("projects and renders a merge failure reason as plain error text", async () => {
    const { ChatTranscriptEventRow } = await import("@/components/chat/transcript-event-row");
    const reason = "Merge not attempted: **3 staged memory changes** need repair";
    const [row] = mapUiEventWiresToTranscriptEvents([
      {
        id: "merge-note",
        eventType: "UserResultDecision",
        payload: {
          type: "UserResultDecision",
          decision: "merge_failed",
          reason,
          userId: "u1",
          commandId: "merge",
          resultId: "result-1",
          attemptId: "attempt-1",
        },
        source: "user",
        createdAt: base.createdAt,
        agentId: null,
        taskId: "task-1",
      },
    ]);
    expect(row).toMatchObject({ variant: "result-merge-failed", reason });
    if (!row) throw new Error("Missing merge row");
    const html = renderToStaticMarkup(
      createElement(ChatTranscriptEventRow, { ev: row, projectId: "p1", taskId: "task-1" }),
    );
    expect(html).toContain("✕");
    expect(html).toContain("Merge failed");
    expect(html).toContain("is-error");
    expect(html).toContain(reason);
    expect(html).toContain('data-command-id="merge"');
    expect(html).toContain('data-result-id="result-1"');
    expect(html).toContain('data-attempt-id="attempt-1"');
    expect(html).not.toContain('data-testid="prose"');
  });

  it("singularises one comment", () => {
    expect(render({ ...base, commentCount: 1 })).toContain("1 comment<");
  });

  it("keeps an approval compact — nobody wrote anything", () => {
    const html = render({ ...base, variant: "plan-approved" });

    expect(html).toContain("Approved the plan");
    expect(html).toContain("chat-meta-row");
    // A verb, not the old noun label, so one act has one vocabulary.
    expect(html).not.toContain("Plan approved");
  });

  it.each(["plan-approved", "result-accepted", "result-merged"] as const)(
    "marks a %s row with the capitalized act and the passed check's tone",
    (variant) => {
      const html = render({ ...base, variant });
      expect(html).toMatch(/lucide-check[^"]*text-\[var\(--tone-active\)\]/);
      expect(html).toMatch(/>(Approved the plan|Accepted the Result|Merged the Result)</);
    },
  );

  it("leaves a legacy rejection on the compact row with its truncated preview", () => {
    // Rows written before the payload carried `feedback` have only the 200-char
    // preview. A bubble is the wrong place for a summary ending in an ellipsis.
    const html = render({ ...base, feedbackPreview: "[1] tighten the rollback…" });

    expect(html).toContain("chat-meta-row");
    expect(html).toContain("[1] tighten the rollback…");
  });
});

describe("humanBubbleAuthorId on a user-act row", () => {
  // The avatar column is driven from this one predicate: the author set that
  // decides whether the column renders, `timeBelowAvatar`, and the avatar cell
  // all read it. A bubble it returns null for gets a reserved 1.75rem track
  // with nothing in it.
  it("gives a rejection with feedback its author, so the bubble wears a face", () => {
    expect(humanBubbleAuthorId({ ...base, feedback: "The rollback story is missing." })).toBe("u1");
  });

  it("gives a diff-comment batch with feedback its author too", () => {
    expect(
      humanBubbleAuthorId({
        ...base,
        variant: "diff-commented",
        planId: undefined,
        scope: "task",
        feedback: "Two of these reads are unbounded.",
      }),
    ).toBe("u1");
  });

  it("withholds a face from an approval — nobody wrote anything to attribute", () => {
    expect(humanBubbleAuthorId({ ...base, variant: "plan-approved" })).toBeNull();
  });

  it("gives stored plan comments their author", () => {
    expect(
      humanBubbleAuthorId({
        ...base,
        variant: "plan-commented",
        commentCount: 1,
        planComments: [{ quote: "", body: "Looks thin." }],
      }),
    ).toBe("u1");
  });

  it("withholds a face from a legacy count-only rejection", () => {
    // The row stored no comment text, so it renders a metadata line.
    expect(humanBubbleAuthorId({ ...base, commentCount: 3 })).toBeNull();
  });

  it("withholds a face from a legacy preview-only rejection", () => {
    expect(
      humanBubbleAuthorId({ ...base, feedbackPreview: "[1] tighten the rollback…" }),
    ).toBeNull();
  });
});
