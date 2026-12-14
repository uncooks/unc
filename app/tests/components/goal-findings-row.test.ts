import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";
import { groupTranscriptDisplayItems } from "@/lib/chat-transcript-groups";
import { opensWithSentence, rendersProse } from "@/components/chat/transcript-event-types";
import { isVisibleAtVerbosity } from "@/lib/transcript-verbosity";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { taskEntityFixture } from "../helpers/task-entity";

const { readTaskEntity, readChildren, readProjectSlugs, readTaskEntityCache } = vi.hoisted(() => ({
  readTaskEntity: vi.fn(),
  readChildren: vi.fn(),
  readProjectSlugs: vi.fn(),
  readTaskEntityCache: vi.fn(),
}));
vi.mock("@/components/providers", () => ({
  trpc: {
    task: {
      entity: { useQuery: readTaskEntity },
      childrenSlice: { useQuery: readChildren },
    },
  },
}));
vi.mock("@/contexts/project-slugs", () => ({
  useProjectSlugs: readProjectSlugs,
}));
vi.mock("@/contexts/task-entity-cache", () => ({
  useTaskEntityCache: readTaskEntityCache,
}));

// The findings render through `MarkdownView`, whose link interceptor needs
// providers this test has no reason to mount.
vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) =>
    createElement("div", { "data-testid": "prose" }, value),
}));

const { GoalFindingsRow } = await import("@/components/chat/goal-findings-row");
const { ChildTransitionRow } = await import("@/components/chat/child-transition-row");

let taskCache: TaskEntityCache;
beforeEach(() => {
  taskCache = new TaskEntityCache();
  readTaskEntityCache.mockReturnValue(taskCache);
  readTaskEntity.mockReset().mockReturnValue({ data: null });
  readChildren.mockReset().mockReturnValue({ data: { taskEntities: [], childProjects: [] } });
  readProjectSlugs.mockReturnValue(
    new Map([["goal-project", { accountSlug: "account", projectSlug: "goal" }]]),
  );
});

const FINDINGS = "The migration is missing a down path. Redo it and re-request review.";

type GoalFindingsEvent = Extract<ChatTranscriptEvent, { kind: "goal-findings" }>;

const findingsEvent: GoalFindingsEvent = {
  id: "ev-1",
  kind: "goal-findings",
  findings: FINDINGS,
  goalTaskDbId: "goal-1",
  goalTaskNumber: 430,
  createdAt: "2026-08-25T10:00:00.000Z",
  agentId: null,
};

describe("GoalFindingsRow", () => {
  it("shows the findings the goalie sent, and names the goal that sent them", () => {
    const html = renderToStaticMarkup(
      createElement(GoalFindingsRow, {
        findings: FINDINGS,
        goalTaskNumber: 430,
        projectId: "p1",
        taskId: "child-1",
      }),
    );

    // The whole point: on this task's page the findings reached the reader
    // nowhere before.
    expect(html).toContain(FINDINGS);
    expect(html).toContain("the goal sent this task back to work");
    expect(html).toContain("#430");
  });

  it("opens the goal from the header, not from the body", () => {
    const onOpenGoal = vi.fn();
    const row = GoalFindingsRow({
      findings: FINDINGS,
      goalTaskNumber: 430,
      onOpenGoal,
      projectId: "p1",
    }) as ReactElement<{ headerAction?: () => void; body?: string; marker?: string }>;

    expect(row.props.headerAction).toBe(onOpenGoal);
    expect(row.props.body).toBe(FINDINGS);
    // The rule and indent that say this arrived from another task.
    expect(row.props.marker).toBe("inbound");
  });
});

describe("the goalie's findings in the child's transcript", () => {
  it("maps off the event with no author — the goalie is not on this task", () => {
    const ev = mapUiEventWireToTranscriptEvent({
      id: "ev-1",
      taskId: "child-1",
      // The wire agentId is the coordinator the findings were delivered to;
      // the row must not inherit it as an author.
      agentId: 7,
      source: "system",
      createdAt: "2026-08-25T10:00:00.000Z",
      eventType: "GoalFindingsDelivered",
      payload: {
        type: "GoalFindingsDelivered",
        findings: FINDINGS,
        goalTaskId: "goal-1",
        goalTaskNumber: 430,
      },
    });

    expect(ev).toMatchObject({
      kind: "goal-findings",
      findings: FINDINGS,
      goalTaskDbId: "goal-1",
      goalTaskNumber: 430,
      agentId: null,
    });
  });

  it("is prose, and takes no sentence subject from a run frame it does not have", () => {
    expect(rendersProse(findingsEvent)).toBe(true);
    expect(opensWithSentence(findingsEvent)).toBe(false);
  });

  // Clustered, the findings would sit behind a disclosure headed `Activity` —
  // as unreadable as they were with no row at all.
  it("never folds into an activity cluster", () => {
    const neighbour: ChatTranscriptEvent = {
      id: "ev-2",
      kind: "tool",
      tool: "list_todos",
      args: "{}",
      createdAt: "2026-08-25T10:00:01.000Z",
      agentId: 7,
    };
    const items = groupTranscriptDisplayItems([
      findingsEvent,
      neighbour,
      { ...neighbour, id: "ev-3" },
    ]);

    expect(items[0]).toMatchObject({ type: "event", ev: { id: "ev-1" } });
    expect(items[1]?.type).toBe("activity-group");
  });

  it("survives concise mode — concise is the default, and this is the only record", () => {
    expect(isVisibleAtVerbosity({ eventType: "GoalFindingsDelivered" }, "concise")).toBe(true);
  });
});

describe("backlog child transition row", () => {
  const creator = taskEntityFixture("follow-up", {
    projectId: "goal-project",
    number: 7,
    title: "Follow-up",
  });
  const backlog = taskEntityFixture("backlog", {
    projectId: "goal-project",
    number: 12,
    title: "Backlog idea",
  });
  const event: Extract<ChatTranscriptEvent, { kind: "child-transition" }> = {
    id: "backlog-notice",
    kind: "child-transition",
    transition: "backlog_added",
    childTaskId: backlog.id,
    relatedTaskId: creator.id,
    createdAt: "2026-08-25T10:00:00.000Z",
    agentId: null,
  };

  it.each([
    { visible: true, attribution: "#7 Follow-up" },
    { visible: false, attribution: "a task" },
  ])("renders $attribution for a provenance-only creator", ({ visible, attribution }) => {
    // An available cached entity cannot bypass the viewer-authorized read.
    taskCache.retainEntities("other-surface", [creator]);
    readTaskEntity.mockImplementation(({ id }: { id: string }) => ({
      data: id === backlog.id ? backlog : id === creator.id && visible ? creator : null,
    }));
    const html = renderToStaticMarkup(
      createElement(ChildTransitionRow, { event, projectId: "goal-project", taskId: "parent" }),
    );

    expect(readTaskEntity).toHaveBeenCalledWith(
      { id: creator.id, projectId: "goal-project" },
      { enabled: true },
    );
    expect(html).toContain(`was added for triage by ${attribution}`);
    if (!visible) expect(html).not.toContain(creator.title);
    expect(html.match(/<a\b/g)).toHaveLength(1);
    expect(html).toContain('href="/account/goal/12"');
  });
});

describe("linked child transition row", () => {
  const child = taskEntityFixture("linked-child", {
    projectId: "linked-project",
    number: 17,
    title: "Child title",
  });
  const event: Extract<ChatTranscriptEvent, { kind: "child-transition" }> = {
    id: "child-started",
    kind: "child-transition",
    transition: "started",
    childTaskId: child.id,
    createdAt: "2026-08-25T10:00:00.000Z",
    agentId: null,
  };
  const render = () =>
    renderToStaticMarkup(
      createElement(ChildTransitionRow, { event, projectId: "goal-project", taskId: "parent" }),
    );
  function setProjectSlug(slug: string) {
    readProjectSlugs.mockReturnValue(
      new Map([
        ["goal-project", { accountSlug: "account", projectSlug: "goal" }],
        [child.projectId, { accountSlug: "account", projectSlug: slug }],
      ]),
    );
  }
  beforeEach(() => {
    setProjectSlug("old-slug");
    readChildren.mockReturnValue({
      data: {
        taskEntities: [child],
        childProjects: [{ id: child.projectId, slug: "old-slug" }],
      },
    });
  });

  it("updates the link and visible suffix when only the project directory changes", () => {
    expect(render()).toContain('href="/account/old-slug/17"');
    setProjectSlug("renamed-slug");
    const html = render();
    expect(html).toContain('href="/account/renamed-slug/17"');
    expect(html).toContain("· renamed-slug");
    expect(html).not.toContain("old-slug");
  });

  it("renders a resident title update without refreshing the authorized slice", () => {
    taskCache.retainEntities("children", [child]);
    expect(render()).toContain("#17 Child title");
    expect(taskCache.apply(child.id, { title: "Live edited title", version: 2 })).toBe("applied");
    const html = render();
    expect(html).toContain("#17 Live edited title");
    expect(html).not.toContain("Child title");
  });

  it("does not render a resident child removed from the authorized slice", () => {
    taskCache.retainEntities("other-surface", [child]);
    readChildren.mockReturnValue({ data: { taskEntities: [], childProjects: [] } });
    const html = render();
    expect(html).toContain("A linked task");
    expect(html).not.toContain(child.title);
    expect(html).not.toContain("href=");
  });
});
