import { setTenantHostBridge } from "@/lib/tenant-host-bridge";
import { describe, expect, it, afterEach, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { bucketDashboardTasks } from "@/lib/task-dashboard";
import { HomeDashboard } from "@/components/home-dashboard";
import { type TaskEntity } from "@/lib/task-state/entity";
import type { taskStateCardProjectionSchema } from "@/lib/task-state/dto";
import type { z } from "zod";
import {
  agentFilterForTask,
  agentFilterOnTaskSwitch,
  filterEventsForAgentView,
  isEventVisibleForAgentFilter,
} from "@/lib/task-agent-filter";
import { uiEventWireSchema, type UiEventWire } from "@/lib/ui-event-wire";
import {
  type NextHistoryState,
  installTaskHistoryTraversalGuard,
  setTaskPageMounted,
  setTaskTraversalRouter,
  taskTraversalAction,
} from "@/lib/task-history-traversal";

const homeDashboard = vi.hoisted(() => ({
  projects: undefined as
    | { id: string; slug: string; accountId: string; accountSlug: string }[]
    | undefined,
  paneReads: [] as string[],
}));
vi.mock("@/components/providers", () => ({
  trpc: { project: { list: { useQuery: () => ({ data: homeDashboard.projects }) } } },
}));
vi.mock("@/components/task-link", () => ({ TaskLink: () => null }));
vi.mock("@/hooks/use-sidebar-task-view", () => ({
  useSidebarTaskView: (projectId: string) => {
    homeDashboard.paneReads.push(projectId);
    return { rows: [], taskById: new Map() };
  },
}));

describe("task-dashboard", () => {
  function state(
    overrides: Partial<z.output<typeof taskStateCardProjectionSchema>> = {},
  ): z.output<typeof taskStateCardProjectionSchema> {
    return {
      revision: 1,
      cycle: 1,
      phase: "execute",
      outcome: null,
      closure: null,
      planGate: "none",
      assessMode: "none",
      attention: [],
      activity: [],
      mode: [],
      health: "healthy",
      paused: false,
      pausedBy: null,
      ...overrides,
    };
  }

  function task(
    number: number,
    overrides: Partial<z.output<typeof taskStateCardProjectionSchema>> = {},
    errorArchived = false,
  ) {
    const presentation = state(overrides);
    const now = new Date("2026-09-07T12:00:00Z");
    return {
      id: `t-${String(number)}`,
      projectId: "p-1",
      number,
      slug: `task-${String(number)}`,
      kind: "regular",
      source: "user",
      loopId: null,
      title: `Task ${String(number)}`,
      briefExcerpt: null,
      deliveryCode: "required",
      createdBy: "u-1",
      participantUserIds: ["u-1"],
      relatedTaskId: null,
      labelId: null,
      textSeq: 0,
      goalTaskId: null,
      parentTaskId: null,
      userManaged: false,
      errorArchived,
      promotedToBacklogAt: null,
      progressPct: null,
      progressNote: null,
      cycle: presentation.cycle,
      phase: presentation.phase,
      outcome: presentation.outcome,
      closure: presentation.closure,
      planGate: presentation.planGate,
      assessMode: presentation.assessMode,
      phaseChangedAt: now,
      finishedAt: presentation.phase === "closed" ? now : null,
      pausedAt: presentation.paused ? now : null,
      pausedBy: presentation.pausedBy,
      agentWorking: presentation.activity.includes("working"),
      agentDreaming: presentation.activity.includes("dreaming"),
      agentSlotWaiting: false,
      degraded: presentation.health === "degraded",
      codeTargetPushRefused: false,
      openUserQuestion: presentation.attention.includes("user_question"),
      findingDecisionNeeded: presentation.attention.includes("finding_decision"),
      ciRunning: presentation.activity.includes("ci"),
      hasAmbiguousRuntimeInputEffect:
        presentation.attention.includes("recovery") && presentation.health !== "degraded",
      planValidationRunning: presentation.activity.includes("plan_validation"),
      codeValidationRunning: presentation.activity.includes("code_validation"),
      quotaPausedUntil: presentation.mode.includes("quota_paused")
        ? new Date("2099-01-01T00:00:00Z")
        : null,
      followup: presentation.mode.includes("followup"),
      reviewTargetId: presentation.attention.includes("deliverable_review") ? "attempt-1" : null,
      agentInputPending: false,
      resultValidationOwed: false,
      reviewChecksPending: false,
      ciReportDueBy: null,
      ciOutcomeHandoff: null,
      version: 1,
      updatedAt: now,
    } satisfies TaskEntity;
  }

  describe("bucketDashboardTasks", () => {
    it("implements the exhaustive composite dashboard matrix", () => {
      const tasks = [
        task(1, { phase: "setup" }),
        task(2, { phase: "plan", planGate: "authoring" }),
        task(3),
        task(4, { phase: "assess", assessMode: "deliverable", attention: ["deliverable_review"] }),
        task(5, { phase: "assess", assessMode: "dormant", mode: [] }),
        task(6, {
          phase: "closed",
          outcome: "success",
          closure: { outcome: "success", cause: "user" },
        }),
        task(7, {
          phase: "closed",
          outcome: "abandoned",
          closure: { outcome: "abandoned", cause: "user" },
        }),
        task(8, {
          phase: "closed",
          outcome: "error",
          closure: { outcome: "error", cause: "runtime" },
        }),
        task(9, { phase: "plan", planGate: "awaiting_user", attention: [] }),
        task(10, { attention: ["user_question"] }),
        task(11, { attention: ["recovery"] }),
        task(12, { attention: ["user_question", "deliverable_review"] }),
        task(13, { mode: [], attention: ["recovery"] }),
        task(14, { mode: [] }),
        task(15, { mode: ["quota_paused"] }),
        task(16, { health: "degraded" }),
        task(
          17,
          { phase: "closed", outcome: "error", closure: { outcome: "error", cause: "runtime" } },
          true,
        ),
      ];

      const buckets = bucketDashboardTasks(tasks);
      expect(buckets.attention.map((t) => t.number)).toEqual([16, 13, 12, 11, 10, 9, 8]);
      expect(buckets.review.map((t) => t.number)).toEqual([4]);
      expect(buckets.running.map((t) => t.number)).toEqual([15, 14, 3, 2]);
    });

    it("sorts each bucket newest first", () => {
      const buckets = bucketDashboardTasks([task(2), task(9), task(4)]);
      expect(buckets.running.map((t) => t.number)).toEqual([9, 4, 2]);
    });

    it("returns empty buckets for empty input", () => {
      expect(bucketDashboardTasks([])).toEqual({ attention: [], review: [], running: [] });
    });

    it("buckets and sorts wrapped rows by their task", () => {
      const rows = [task(2), task(9, { phase: "setup" }), task(4, { health: "degraded" })].map(
        (t) => ({ task: t, children: [] }),
      );
      const buckets = bucketDashboardTasks(rows, (row) => row.task);
      expect(buckets.attention.map((row) => row.task.number)).toEqual([4]);
      expect(buckets.running.map((row) => row.task.number)).toEqual([2]);
      expect(buckets.review).toEqual([]);
    });
  });

  describe("HomeDashboard", () => {
    it("keeps the skeleton, not the empty state, until every project has reported", () => {
      homeDashboard.paneReads = [];
      homeDashboard.projects = [{ id: "p1", slug: "web", accountId: "a1", accountSlug: "acme" }];
      // The server snapshot is not narrow, so no pane is read and data is undefined.
      const html = renderToStaticMarkup(createElement(HomeDashboard));
      expect(homeDashboard.paneReads).toEqual([]);
      expect(html).not.toContain("Nothing going on");
      expect(html).toContain("Select a project from the sidebar.");
      expect(html).toMatch(/animate-pulse|data-slot="skeleton"/);
    });
  });
});

describe("task-agent-filter", () => {
  const COORDINATOR = 3;
  const WORKER = 7;

  // The coordinator's view is the task read as a whole; a worker's is its own
  // work. Every assertion below names which of the two it is filtering to.
  const NARRATIVE = { taskScope: true };
  const OWN_WORK = { taskScope: false };

  function wire(agentId: number | null, payload: Record<string, string | number>): UiEventWire {
    return uiEventWireSchema.parse({
      id: "ev-1",
      taskId: "task-1",
      agentId,
      source: "system",
      createdAt: "2026-08-17T10:00:00.000Z",
      eventType: payload.type,
      payload,
    });
  }

  describe("filterEventsForAgentView", () => {
    const at = (id: string, agentId: number | null, payload: UiEventWire["payload"]) =>
      uiEventWireSchema.parse({
        id,
        taskId: "task-1",
        agentId,
        source: "system",
        createdAt: "2026-08-17T10:00:00.000Z",
        eventType: payload.type,
        payload,
      });
    const suppressed = (id: string, ids: string[]) =>
      at(id, WORKER, {
        type: "SystemInputSuppressed",
        pendingInputId: `pending-${id}`,
        systemInputEventIds: ids,
        status: "not_delivered",
        reason: "dropped",
      });
    const assignment = at("assignment", WORKER, {
      type: "SystemInput",
      kind: "assignment",
      text: "Do the thing",
      senderWire: "coordinator",
      senderAgentId: COORDINATOR,
      pendingInputId: "pending-assignment",
    });
    const nudge = at("nudge", WORKER, {
      type: "SystemInput",
      kind: "incomplete_todos_nudge",
      text: "Finish your todos",
      pendingInputId: "pending-nudge",
    });
    const events = [
      assignment,
      suppressed("assignment-dropped", ["assignment"]),
      nudge,
      suppressed("nudge-dropped", ["nudge"]),
    ];
    const ids = (view: UiEventWire[]) => view.map((ev) => ev.id);

    it("keeps a dropped message's marker for its sender, not a worker's unrelated drop", () => {
      expect(ids(filterEventsForAgentView(events, COORDINATOR, NARRATIVE))).toEqual([
        "assignment",
        "assignment-dropped",
      ]);
    });

    it("keeps every marker for the recipient", () => {
      expect(ids(filterEventsForAgentView(events, WORKER, OWN_WORK))).toEqual(ids(events));
    });

    it("keeps a worker's channel post failure but drops unrelated task failures", () => {
      const post = {
        ...at("post", WORKER, {
          type: "McpToolCall",
          tool: "post_to_channel",
          args: "{}",
          channelPost: {
            channelId: "c1",
            provider: "slack",
            kind: "thread",
            text: "Reply",
            fileCount: 0,
            opIds: ["op1"],
          },
        }),
        source: "agent" as const,
      };
      const failure = (id: string, outboxId: string) =>
        at(id, null, {
          type: "TaskChannelDeliveryFailed",
          channelId: "c1",
          outboxId,
          operation: "post",
          errorCode: "provider_rejected",
        });
      expect(
        ids(
          filterEventsForAgentView(
            [post, failure("matched", "op1"), failure("unrelated", "op2")],
            WORKER,
            OWN_WORK,
          ),
        ),
      ).toEqual(["post", "matched"]);
    });
  });

  describe("isEventVisibleForAgentFilter", () => {
    it("keeps the filtered agent's own events and task-wide ones", () => {
      const own = wire(COORDINATOR, {
        type: "AgentMessage",
        agentId: "a",
        responseId: "r1",
        text: "hi",
      });
      const taskWide = wire(null, { type: "UserChat", text: "hi", userId: "u1" });

      expect(isEventVisibleForAgentFilter(own, COORDINATOR, NARRATIVE)).toBe(true);
      expect(isEventVisibleForAgentFilter(taskWide, COORDINATOR, NARRATIVE)).toBe(true);
    });

    it("drops another agent's events", () => {
      const other = wire(WORKER, {
        type: "AgentMessage",
        agentId: "a",
        responseId: "r1",
        text: "hi",
      });
      expect(isEventVisibleForAgentFilter(other, COORDINATOR, NARRATIVE)).toBe(false);
    });

    it("keeps chat attempt failure and delivery evidence in the coordinator narrative", () => {
      const recipient = { agentId: WORKER, roleId: "worker-role", wire: "worker" };
      const payloads: UiEventWire["payload"][] = [
        {
          type: "UserChatRouteFailed",
          triggeringEventId: "chat-1",
          attemptId: "chat-1",
          recipient,
          cause: "refused",
        },
        {
          type: "UserChatAttemptDelivered",
          triggeringEventId: "chat-1",
          attemptId: "retry-1",
          recipient,
        },
        {
          type: "UserChatRouteRetried",
          triggeringEventId: "chat-1",
          attemptId: "retry-1",
          recipients: [recipient],
          command: { actorId: "user-1", requestHash: "hash" },
        },
        {
          type: "UserChatDeliveryRetried",
          triggeringEventId: "chat-1",
          attemptId: "retry-1",
          command: { actorId: "user-1", requestHash: "hash" },
        },
      ];
      for (const payload of payloads) {
        const event = uiEventWireSchema.parse({
          id: "attempt-event",
          taskId: "task-1",
          agentId: WORKER,
          source: "system",
          createdAt: "2026-10-12T10:00:00.000Z",
          eventType: payload.type,
          payload,
        });
        expect(isEventVisibleForAgentFilter(event, COORDINATOR, NARRATIVE), payload.type).toBe(
          true,
        );
      }
    });

    it("keeps InputSent regardless of target — it resolves pending user bubbles", () => {
      const sent = wire(WORKER, {
        type: "InputSent",
        agentId: "a",
        text: "go",
        timestamp: "2026-08-17T10:00:00.000Z",
      });
      expect(isEventVisibleForAgentFilter(sent, COORDINATOR, NARRATIVE)).toBe(true);
    });

    // `ValidationCompleted` is recorded against the
    // validator, so a coordinator-filtered view dropped it and kept BOTH of its
    // echoes — the `question_answered` carrying the findings, and the
    // `UserRejectPlan` it triggered (`agentId: null`). One act, rendered twice,
    // with the row that names the actor missing from between them.
    it("keeps validation passes regardless of which agent ran them", () => {
      const completed = wire(WORKER, {
        type: "ValidationCompleted",
        validationId: "v1",
        kind: "plan",
        validatorWire: "validator",
        attempt: 1,
      });
      expect(isEventVisibleForAgentFilter(completed, COORDINATOR, NARRATIVE)).toBe(true);

      const started = wire(WORKER, {
        type: "ValidationStarted",
        validationId: "v1",
        kind: "plan",
        validatorWire: "validator",
        attempt: 1,
      });
      expect(isEventVisibleForAgentFilter(started, COORDINATOR, NARRATIVE)).toBe(true);
    });

    it("keeps a directed message in BOTH participants' views", () => {
      // Recorded against the recipient (the worker), sent by the coordinator.
      const question = wire(WORKER, {
        type: "SystemInput",
        kind: "question",
        text: "raw",
        senderAgentId: COORDINATOR,
        senderWire: "coordinator",
      });

      expect(isEventVisibleForAgentFilter(question, WORKER, OWN_WORK)).toBe(true);
      // The regression this exists for: without the sender clause, filtering to
      // the coordinator — which happens automatically on any multi-agent task —
      // hides every question the coordinator asked.
      expect(isEventVisibleForAgentFilter(question, COORDINATOR, NARRATIVE)).toBe(true);
    });

    it("still drops a directed message between two other agents", () => {
      const question = wire(WORKER, {
        type: "SystemInput",
        kind: "question",
        text: "raw",
        senderAgentId: 9,
        senderWire: "other",
      });
      expect(isEventVisibleForAgentFilter(question, COORDINATOR, NARRATIVE)).toBe(false);
    });

    it("drops a legacy SystemInput addressed to another agent", () => {
      const legacy = wire(WORKER, { type: "SystemInput", kind: "question", text: "raw" });
      expect(isEventVisibleForAgentFilter(legacy, COORDINATOR, NARRATIVE)).toBe(false);
    });
  });

  // The worker view excludes validator passes and task-level rows that
  // don't involve the worker. The coordinator view includes them.
  describe("isEventVisibleForAgentFilter — filtered to a worker", () => {
    it("keeps the worker's own events", () => {
      const own = wire(WORKER, {
        type: "AgentMessage",
        agentId: "a",
        responseId: "r1",
        text: "hi",
      });
      expect(isEventVisibleForAgentFilter(own, WORKER, OWN_WORK)).toBe(true);
    });

    it("drops validation passes — the gate is the task's, not the worker's", () => {
      const completed = wire(9, {
        type: "ValidationCompleted",
        validationId: "v1",
        kind: "result",
        validatorWire: "validator",
        attempt: 1,
      });
      expect(isEventVisibleForAgentFilter(completed, WORKER, OWN_WORK)).toBe(false);
      expect(isEventVisibleForAgentFilter(completed, COORDINATOR, NARRATIVE)).toBe(true);
    });

    it("drops task-scope rows the worker had no part in", () => {
      const status = wire(null, {
        type: "UserUpdateTaskStatus",
        userId: "",
        from: "review",
        to: "running",
      });
      const chat = wire(null, { type: "UserChat", text: "hi", userId: "u1" });

      expect(isEventVisibleForAgentFilter(status, WORKER, OWN_WORK)).toBe(false);
      expect(isEventVisibleForAgentFilter(chat, WORKER, OWN_WORK)).toBe(false);
    });

    it("keeps a validation pass the filtered agent RAN", () => {
      // The validator is selectable like any other agent, and its own passes are
      // its own events — the `agentId` match carries them, not the scope flag.
      const completed = wire(WORKER, {
        type: "ValidationCompleted",
        validationId: "v1",
        kind: "result",
        validatorWire: "validator",
        attempt: 1,
      });
      expect(isEventVisibleForAgentFilter(completed, WORKER, OWN_WORK)).toBe(true);
    });

    it("still keeps InputSent — the deliveredAt map spans agents", () => {
      const sent = wire(COORDINATOR, {
        type: "InputSent",
        agentId: "a",
        text: "go",
        timestamp: "2026-08-17T10:00:00.000Z",
      });
      expect(isEventVisibleForAgentFilter(sent, WORKER, OWN_WORK)).toBe(true);
    });

    it("keeps the assignment the coordinator sent it, and drops one sent elsewhere", () => {
      const mine = wire(WORKER, {
        type: "SystemInput",
        kind: "assignment",
        text: "raw",
        senderAgentId: COORDINATOR,
        senderWire: "coordinator",
      });
      const theirs = wire(9, {
        type: "SystemInput",
        kind: "assignment",
        text: "raw",
        senderAgentId: COORDINATOR,
        senderWire: "coordinator",
      });

      expect(isEventVisibleForAgentFilter(mine, WORKER, OWN_WORK)).toBe(true);
      expect(isEventVisibleForAgentFilter(theirs, WORKER, OWN_WORK)).toBe(false);
    });
  });

  describe("task-tagged agent filter slot", () => {
    it("reads a slot only for the task it was chosen for", () => {
      const slot = { taskId: "task-b", agentId: COORDINATOR };
      expect(agentFilterForTask(slot, "task-b")).toBe(COORDINATOR);
      expect(agentFilterForTask(slot, "task-a")).toBeNull();
      expect(agentFilterForTask(slot, undefined)).toBeNull();
    });

    it("keeps a selection made for the incoming task before the switch renders", () => {
      // Returning to cached task B: its view selects the coordinator in the
      // commit that registers B, while the provider still shows task A.
      const chosenEarly = { taskId: "task-b", agentId: COORDINATOR };
      expect(agentFilterOnTaskSwitch(chosenEarly, "task-b")).toBe(chosenEarly);
    });

    it("clears another task's selection on switch", () => {
      const fromA = { taskId: "task-a", agentId: WORKER };
      expect(agentFilterOnTaskSwitch(fromA, "task-b")).toEqual({ taskId: "task-b", agentId: null });
      expect(agentFilterOnTaskSwitch(fromA, undefined)).toEqual({
        taskId: undefined,
        agentId: null,
      });
    });
  });

  const recipient = { agentId: WORKER, roleId: "worker-role", wire: "worker" };
  const command = { actorId: "user-1", requestHash: "hash-1" };
  const evidencePayloads: UiEventWire["payload"][] = [
    { type: "UserChatCancelled", triggeringEventId: "chat-1", userId: "user-1" },
    {
      type: "UserChatDeliveryFailed",
      triggeringEventId: "chat-1",
      reason: "dropped",
      cause: "stopped",
      attemptId: "attempt-1",
    },
    {
      type: "UserChatRouted",
      triggeringEventId: "chat-1",
      attemptId: "attempt-1",
      recipients: [recipient],
      pendingRecipients: [recipient],
      failures: [],
    },
    {
      type: "UserChatDeliveryRetried",
      triggeringEventId: "chat-1",
      attemptId: "attempt-1",
      command,
    },
    {
      type: "UserChatRouteRetried",
      triggeringEventId: "chat-1",
      attemptId: "attempt-1",
      recipients: [recipient],
      command,
    },
    {
      type: "UserChatRouteFailed",
      triggeringEventId: "chat-1",
      attemptId: "attempt-1",
      recipient,
      cause: "stopped",
    },
    {
      type: "UserChatAttemptDelivered",
      triggeringEventId: "chat-1",
      attemptId: "attempt-1",
      recipient,
    },
  ];
  describe("chat attempt evidence across recipient filters", () => {
    it.each(evidencePayloads)("keeps $type regardless of target and task scope", (payload) => {
      const ev = uiEventWireSchema.parse({
        id: "evidence-1",
        taskId: "task-1",
        agentId: WORKER,
        source: "system",
        createdAt: "2026-10-12T11:00:00.000Z",
        eventType: payload.type,
        payload,
      });
      expect(isEventVisibleForAgentFilter(ev, COORDINATOR, NARRATIVE)).toBe(true);
      expect(isEventVisibleForAgentFilter(ev, WORKER + 1, OWN_WORK)).toBe(true);
    });
  });
});

describe("task-history-traversal", () => {
  const TASK = "/acme/web/12";
  function nextState(): NextHistoryState {
    return { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: ["", {}] } };
  }

  /** Node has no `PopStateEvent`; the guard only reads `state`. */
  function popstate(state: NextHistoryState): Event {
    const event = new Event("popstate");
    Object.defineProperty(event, "state", { value: state });
    return event;
  }

  function guardedTarget(pathname: string, origin = "https://unc.test") {
    const target = new EventTarget();
    installTaskHistoryTraversalGuard(target, { origin, pathname, search: "?x=1", hash: "" });
    const reachedNext = vi.fn();
    target.addEventListener("popstate", reachedNext);
    return { target, reachedNext };
  }

  afterEach(() => {
    setTaskPageMounted(false);
    setTaskTraversalRouter(null);
    setTenantHostBridge(null);
  });

  describe("taskTraversalAction", () => {
    it("keeps the mounted tree for a task URL while the task page is mounted", () => {
      expect(
        taskTraversalAction({ pathname: TASK, state: nextState(), taskPageMounted: true }),
      ).toBe("keep-mounted-tree");
    });

    it("navigates to a task URL from any other page", () => {
      expect(
        taskTraversalAction({ pathname: TASK, state: nextState(), taskPageMounted: false }),
      ).toBe("navigate");
    });

    it("leaves non-task URLs and foreign history entries to Next", () => {
      for (const pathname of ["/home", "/acme/web", "/acme/web/documents/3"]) {
        expect(taskTraversalAction({ pathname, state: nextState(), taskPageMounted: true })).toBe(
          "default",
        );
      }
      for (const state of [null, undefined, {}, { __NA: false }]) {
        expect(taskTraversalAction({ pathname: TASK, state, taskPageMounted: true })).toBe(
          "default",
        );
      }
    });
  });

  describe("installTaskHistoryTraversalGuard", () => {
    it("restores a short tenant URL and does not intercept paths for global routes", () => {
      setTenantHostBridge({
        policy: { canonicalOrigin: "https://unc.test", subdomains: true },
        tenantSlug: "acme",
      });
      const replace = vi.fn();
      setTaskTraversalRouter({ replace });
      const short = guardedTarget("/web/12", "https://acme.unc.test");
      short.target.dispatchEvent(popstate(nextState()));
      expect(replace).toHaveBeenCalledExactlyOnceWith("/web/12?x=1", { scroll: false });
      expect(short.reachedNext).not.toHaveBeenCalled();

      const global = guardedTarget("/api/web/12", "https://acme.unc.test");
      global.target.dispatchEvent(popstate(nextState()));
      expect(global.reachedNext).toHaveBeenCalledOnce();
    });
    it("drops the stored tree and lets Next handle the event while the task page is mounted", () => {
      setTaskPageMounted(true);
      const { target, reachedNext } = guardedTarget(TASK);
      const state = nextState();
      target.dispatchEvent(popstate(state));
      expect(state).toEqual({ __NA: true });
      expect(reachedNext).toHaveBeenCalledTimes(1);
    });

    it("replaces to the URL and stops Next's restore when the task page is not mounted", () => {
      const replace = vi.fn();
      setTaskTraversalRouter({ replace });
      const { target, reachedNext } = guardedTarget(TASK);
      const state = nextState();
      target.dispatchEvent(popstate(state));
      expect(replace).toHaveBeenCalledWith(`${TASK}?x=1`, { scroll: false });
      expect(reachedNext).not.toHaveBeenCalled();
      expect(state.__PRIVATE_NEXTJS_INTERNALS_TREE).toBeDefined();
    });

    it("leaves the event alone when no router is registered", () => {
      const { target, reachedNext } = guardedTarget(TASK);
      const state = nextState();
      target.dispatchEvent(popstate(state));
      expect(reachedNext).toHaveBeenCalledTimes(1);
      expect(state.__PRIVATE_NEXTJS_INTERNALS_TREE).toBeDefined();
    });

    it("installs one listener per target", () => {
      const replace = vi.fn();
      setTaskTraversalRouter({ replace });
      const target = new EventTarget();
      const location = { origin: "https://unc.test", pathname: TASK, search: "", hash: "" };
      installTaskHistoryTraversalGuard(target, location);
      installTaskHistoryTraversalGuard(target, location);
      target.dispatchEvent(popstate(nextState()));
      expect(replace).toHaveBeenCalledTimes(1);
    });
  });
});
