import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { isGoalReturnToWorkEvent } from "@/lib/chat-transcript-events";
import { groupTranscriptDisplayItems } from "@/lib/chat-transcript-groups";
import { opensWithSentence, rendersProse } from "@/components/chat/transcript-event-types";
import { isVisibleAtVerbosity } from "@/lib/transcript-verbosity";

// The findings render through `MarkdownView`, whose link interceptor needs
// providers this test has no reason to mount.
vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) =>
    createElement("div", { "data-testid": "prose" }, value),
}));

const { GoalReturnToWorkRow } = await import("@/components/chat/goal-return-row");
const { goalReturnToWorkArgs } = await import("@/components/chat/tool-rows");

const FINDINGS = "The migration is missing a down path. Redo it and re-request review.";

type ToolEvent = Extract<ChatTranscriptEvent, { kind: "tool" }>;

const toolEvent: ToolEvent = {
  id: "ev-1",
  kind: "tool",
  tool: "return_goal_child_to_work",
  args: JSON.stringify({ task_id: "task_436", findings: FINDINGS }),
  createdAt: "2026-08-17T10:00:00.000Z",
  agentId: 3,
  entityRef: { kind: "task", taskDbId: "child-1" },
};

describe("GoalReturnToWorkRow", () => {
  it("shows the findings the goalie sent, under its own name", () => {
    const html = renderToStaticMarkup(
      createElement(GoalReturnToWorkRow, {
        ...goalReturnToWorkArgs(toolEvent.args),
        actorName: "coordinator",
        projectId: "p1",
        taskId: "goal-1",
      }),
    );

    // The whole point: this text reached the reader nowhere before.
    expect(html).toContain(FINDINGS);
    expect(html).toContain("sent a task back to work");
    // Author IN the sentence, the way an assignment reads.
    expect(html).toContain("coordinator");
    expect(html).toContain("#436");
  });

  it("opens the child task from the header, not from the body", () => {
    const onOpenTask = vi.fn();
    const row = GoalReturnToWorkRow({
      findings: FINDINGS,
      taskRef: "#436",
      onOpenTask,
      projectId: "p1",
    }) as ReactElement<{ headerAction?: () => void; body?: string }>;

    expect(row.props.headerAction).toBe(onOpenTask);
    expect(row.props.body).toBe(FINDINGS);
  });

  // Shape is decided by the tool name, so malformed args cost the body and the
  // reference — never the row, and never a disagreement with the three tables
  // that already committed to prose for it.
  it("survives unparseable args as its header alone", () => {
    expect(goalReturnToWorkArgs("not json")).toEqual({});

    const html = renderToStaticMarkup(createElement(GoalReturnToWorkRow, { projectId: "p1" }));
    expect(html).toContain("sent a task back to work");
  });
});

describe("the goalie's return-to-work row in the transcript", () => {
  it("is prose with a sentence, and both tables agree", () => {
    expect(isGoalReturnToWorkEvent(toolEvent)).toBe(true);
    expect(rendersProse(toolEvent)).toBe(true);
    expect(opensWithSentence(toolEvent)).toBe(true);
  });

  it("leaves every other tool call a metadata line", () => {
    const other: ToolEvent = { ...toolEvent, tool: "complete_goal_child" };
    expect(rendersProse(other)).toBe(false);
    expect(opensWithSentence(other)).toBe(false);
    expect(
      isVisibleAtVerbosity({ eventType: "McpToolCall", tool: "complete_goal_child" }, "concise"),
    ).toBe(true);
  });

  // Clustered, the findings would sit behind a disclosure headed `Activity` —
  // the same row the reader could not read, one level deeper.
  it("never folds into an activity cluster", () => {
    const neighbour: ToolEvent = { ...toolEvent, id: "ev-2", tool: "list_todos", args: "{}" };
    const items = groupTranscriptDisplayItems([toolEvent, neighbour, { ...neighbour, id: "ev-3" }]);

    expect(items[0]).toMatchObject({ type: "event", ev: { id: "ev-1" } });
    expect(items[1]?.type).toBe("activity-group");
  });

  it("survives concise mode — it is the reader's only record of the act", () => {
    expect(
      isVisibleAtVerbosity(
        { eventType: "McpToolCall", tool: "return_goal_child_to_work" },
        "concise",
      ),
    ).toBe(true);
  });
});
