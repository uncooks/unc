import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { StatusDot } from "@/components/status-dot";
import { TASK_STATE_GALLERY_CASES } from "@/components/task-state/fixtures/gallery-cases";
import { type TaskItem } from "@/lib/task-status";
import { taskEntityPreset } from "../helpers/task-entity";
import { TaskStatusTranscriptRow } from "@/components/chat/task-status-row";
import { type ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { TaskPageSkeleton } from "@/components/task-page-skeleton";

describe("status-dot", () => {
  function taskFor(caseId: string): TaskItem {
    const galleryCase = TASK_STATE_GALLERY_CASES.find((candidate) => candidate.id === caseId);
    if (!galleryCase) throw new Error(`Missing gallery case ${caseId}`);
    const state = galleryCase.state;
    const now = new Date("2026-09-07T12:00:00Z");
    return {
      id: caseId,
      projectId: "p-1",
      number: 1,
      slug: caseId,
      kind: "regular",
      source: "user",
      loopId: null,
      title: galleryCase.title,
      briefExcerpt: null,
      deliveryCode: "required",
      errorArchived: false,
      relatedTaskId: null,
      labelId: null,
      textSeq: 0,
      goalTaskId: null,
      parentTaskId: null,
      userManaged: false,
      createdBy: "user-1",
      participantUserIds: ["user-1"],
      promotedToBacklogAt: null,
      progressPct: null,
      progressNote: null,
      cycle: state.cycle,
      phase: state.phase,
      outcome: state.outcome,
      closure: state.closure,
      planGate: state.planGate,
      assessMode: state.assessMode,
      phaseChangedAt: state.phaseChangedAt,
      finishedAt: state.finishedAt,
      pausedAt: state.pausedAt,
      pausedBy: state.pausedBy,
      agentWorking: state.activity.includes("working"),
      agentDreaming: state.activity.includes("dreaming"),
      agentSlotWaiting: false,
      degraded: state.health === "degraded",
      codeTargetPushRefused: false,
      openUserQuestion: state.attention.includes("user_question"),
      findingDecisionNeeded: state.attention.includes("finding_decision"),
      ciRunning: state.activity.includes("ci"),
      hasAmbiguousRuntimeInputEffect:
        state.attention.includes("recovery") && state.health !== "degraded",
      planValidationRunning: state.activity.includes("plan_validation"),
      codeValidationRunning: state.activity.includes("code_validation"),
      quotaPausedUntil: state.mode.includes("quota_paused")
        ? new Date("2099-01-01T00:00:00Z")
        : null,
      followup: state.mode.includes("followup"),
      reviewTargetId:
        state.deliverableReviewOwner?.kind === "result_attempt"
          ? state.deliverableReviewOwner.id
          : null,
      agentInputPending: false,
      resultValidationOwed: false,
      reviewChecksPending: false,
      ciReportDueBy: null,
      ciOutcomeHandoff: null,
      version: 1,
      updatedAt: now,
    };
  }

  describe("StatusDot", () => {
    it.each(["regular", "goal", "manager", "collab"] as const)(
      "renders a paused %s task as a static pale green dot with one exact accessible label",
      (kind) => {
        const task = taskEntityPreset("plan", {
          kind,
          pausedAt: new Date("2026-11-12T12:00:00Z"),
          pausedBy: "user-1",
          agentWorking: true,
          agentSlotWaiting: true,
          openUserQuestion: true,
        });
        const html = renderToStaticMarkup(createElement(StatusDot, { task }));
        expect(html).toMatch(/class="dot done(?: |")/);
        expect(html).toContain('aria-label="Paused"');
        expect(html).not.toMatch(/pulse|ping|hollow|Waiting for agent slot/);
      },
    );

    it("does not append failed or working child signals to a paused goal label", () => {
      const goal = taskEntityPreset("execute", {
        id: "goal",
        kind: "goal",
        pausedAt: new Date("2026-11-12T12:00:00Z"),
        pausedBy: "user-1",
      });
      const failed = taskEntityPreset("failed", { id: "child", goalTaskId: goal.id });
      const pool = new Map([
        [goal.id, goal],
        [failed.id, failed],
      ]);
      const html = renderToStaticMarkup(createElement(StatusDot, { task: goal, pool }));
      expect(html).toContain('aria-label="Paused"');
      expect(html).not.toContain("Child failed");
      expect(html).not.toMatch(/dot error|pulse|ping/);
    });

    it("pulses a quota-paused task gray while exposing the composite label", () => {
      const html = renderToStaticMarkup(
        createElement(StatusDot, { task: taskFor("quota_paused") }),
      );
      expect(html).toMatch(/class="dot inactive pulse-soft(?: |")/);
      expect(html).toContain('aria-label="execute · Idle · Quota paused"');
    });

    it("names a goal's state taken from a failed child in its label", () => {
      const goal = taskEntityPreset("execute", { id: "goal", kind: "goal" });
      const failed = taskEntityPreset("failed", { id: "child", goalTaskId: "goal" });
      const pool = new Map([
        [goal.id, goal],
        [failed.id, failed],
      ]);
      const html = renderToStaticMarkup(createElement(StatusDot, { task: goal, pool }));
      expect(html).toMatch(/class="dot error(?: |")/);
      expect(html).toContain('aria-label="execute · Idle · Child failed"');
      // Without the pool the goal's own state stands, label and all.
      const own = renderToStaticMarkup(createElement(StatusDot, { task: goal }));
      expect(own).toContain('aria-label="execute · Idle"');
    });

    it("draws no dot for an unqueued setup task — it merely exists", () => {
      const task = {
        ...taskFor("quota_paused"),
        phase: "setup" as const,
        quotaPausedUntil: null,
      };
      const html = renderToStaticMarkup(createElement(StatusDot, { task }));
      expect(html).not.toMatch(/\bdot\b/);
      expect(html).toContain("size-2");
    });

    it("draws no dot for a cancelled task, but holds its width", () => {
      const task = taskFor("quota_paused");
      task.phase = "closed";
      task.outcome = "abandoned";
      task.closure = { outcome: "abandoned", cause: "user" };
      task.finishedAt = new Date("2026-09-07T12:00:00Z");
      task.agentWorking = false;
      task.agentDreaming = false;
      task.ciRunning = false;
      const html = renderToStaticMarkup(createElement(StatusDot, { task }));
      expect(html).not.toMatch(/\bdot\b/);
      expect(html).toContain("size-2");
      // The status survives as screen-reader text: the absent dot is itself the
      // statement, and a sighted reader has the Done group to go on.
      expect(html).toContain("closed · abandoned · Inactive");
    });
  });
});

describe("task-status-transcript-row", () => {
  const event: Extract<ChatTranscriptEvent, { kind: "task-status" }> = {
    id: "status-1",
    kind: "task-status",
    from: "running",
    to: "failed",
    reason: "goal_child_failed",
    originTaskId: "child/task 225",
    createdAt: "2026-08-07T10:00:00.000Z",
    agentId: null,
  };

  describe("TaskStatusTranscriptRow causal task navigation", () => {
    it("uses the task drawer callback with the exact task and project scope", () => {
      const openTaskLink = vi.fn();
      const row = TaskStatusTranscriptRow({
        event,
        projectId: "project-54",
        openTaskLink,
      }) as ReactElement<{ onClick?: () => void; href?: string }>;

      expect(row.props.href).toBeUndefined();
      expect(row.props.onClick).toBeTypeOf("function");
      row.props.onClick?.();
      expect(openTaskLink).toHaveBeenCalledOnce();
      expect(openTaskLink).toHaveBeenCalledWith("child/task 225", { projectId: "project-54" });
    });

    it("renders the id-based task route when no drawer callback is available", () => {
      const html = renderToStaticMarkup(
        createElement(TaskStatusTranscriptRow, {
          event,
          projectId: "project-54",
        }),
      );

      expect(html).toContain('href="/api/go/task/child%2Ftask%20225"');
      expect(html).toContain('aria-label="Open originating task"');
      // The verb, not the transition. `running → failed` is how the event is
      // stored; the cause stays as the detail beside it.
      expect(html).toContain("failed the task");
      expect(html).toContain("· Child task failed");
      expect(html).not.toContain("→");
    });

    // `review → running` is not a first arrival, and the origin state is the only
    // thing that says so.
    it("distinguishes re-entering a stage from reaching it", () => {
      const phraseFor = (from: typeof event.from, to: typeof event.to) =>
        renderToStaticMarkup(
          createElement(TaskStatusTranscriptRow, {
            event: { ...event, from, to, reason: undefined, originTaskId: undefined },
            projectId: "project-54",
          }),
        );

      expect(phraseFor("planning", "running")).toContain("started work");
      expect(phraseFor("review", "running")).toContain("went back to work");
      expect(phraseFor("created", "planning")).toContain("started planning");
      expect(phraseFor("running", "planning")).toContain("went back to planning");
      expect(phraseFor("running", "review")).toContain("sent the task to review");
      expect(phraseFor("review", "completed")).toContain("finished the task");
    });
  });
});

describe("task-page-skeleton", () => {
  // The vitest environment is "node" with no DOM, so these assert on the
  // server-rendered markup.
  function render(props: Parameters<typeof TaskPageSkeleton>[0]): string {
    return renderToStaticMarkup(createElement(TaskPageSkeleton, props));
  }

  /** The opening tag of the root element. */
  function rootTag(html: string): string {
    const match = /^<div[^>]*>/.exec(html);
    if (!match) throw new Error(`no root div in: ${html.slice(0, 80)}`);
    return match[0];
  }

  describe("TaskPageSkeleton", () => {
    it.each(["chat", "setup"] as const)(
      "%s: a loading status on the page surface, with no editor",
      (variant) => {
        const html = render({ variant, "data-testid": "task-chat-loading" });
        const root = rootTag(html);

        expect(root).toContain('role="status"');
        expect(root).toMatch(/class="[^"]*\bsurface-page\b/);
        expect(root).toContain('data-testid="task-chat-loading"');
        expect(root).toContain(`data-variant="${variant}"`);
        expect(html).toContain("Loading…");
        expect(html).toContain('data-slot="skeleton"');
        expect(html).not.toMatch(/contenteditable|<input|<textarea/);
      },
    );

    it("draws the composer strip only on the chat variant", () => {
      expect(render({ variant: "chat" })).toMatch(/class="[^"]*\bborder-t\b/);
      expect(render({ variant: "setup" })).not.toMatch(/class="[^"]*\bborder-t\b/);
    });

    it("defaults to the chat variant", () => {
      expect(rootTag(render({}))).toContain('data-variant="chat"');
    });
  });
});
