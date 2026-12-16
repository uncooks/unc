import {
  messageFocusStep,
  repairRowSizes,
  transcriptWindowItems,
  TranscriptRowState,
  type MessageFocusRequest,
  type MessageTargetResolution,
} from "@/lib/chat-transcript-window";
import { describe, expect, it, vi } from "vitest";
import {
  dedupeConsecutiveLabels,
  dedupeTaskOutcomeToolCalls,
  firstEventOfDisplayItem,
  groupTranscriptDisplayItems,
} from "@/lib/chat-transcript-groups";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";

let seq = 0;
const nextId = () => `ev-${String(++seq)}`;

const mcp = (
  over: Partial<Extract<ChatTranscriptEvent, { kind: "external-mcp-call" }>> = {},
): ChatTranscriptEvent => ({
  id: nextId(),
  kind: "external-mcp-call",
  server: "metabase",
  method: "tools/call",
  tool: "execute_sql",
  status: "ok",
  latencyMs: 100,
  createdAt: "2026-07-14T10:00:00.000Z",
  agentId: 7,
  ...over,
});

const tool = (
  over: Partial<Extract<ChatTranscriptEvent, { kind: "tool" }>> = {},
): ChatTranscriptEvent => ({
  id: nextId(),
  kind: "tool",
  tool: "get_task",
  args: "{}",
  createdAt: "2026-07-14T10:00:00.000Z",
  agentId: 7,
  ...over,
});

const system = (
  over: Partial<Extract<ChatTranscriptEvent, { kind: "system" }>> = {},
): ChatTranscriptEvent => ({
  id: nextId(),
  kind: "system",
  inputKind: "task_assignment",
  text: "nope",
  createdAt: "2026-07-14T10:00:00.000Z",
  agentId: 7,
  ...over,
});

const agent = (
  over: Partial<Extract<ChatTranscriptEvent, { kind: "agent" }>> = {},
): ChatTranscriptEvent => ({
  id: nextId(),
  kind: "agent",
  text: "some prose",
  createdAt: "2026-07-14T10:00:00.000Z",
  agentId: 7,
  ...over,
});

const channelInput = (text: string): ChatTranscriptEvent => ({
  id: nextId(),
  kind: "directed",
  inputKind: "assignment",
  senderWire: "user_external",
  senderUserId: "external-user",
  recipientAgentId: 7,
  body: text,
  createdAt: "2026-07-14T10:00:00.000Z",
  agentId: 7,
});

const check = (
  over: Partial<Extract<ChatTranscriptEvent, { kind: "check" }>> = {},
): ChatTranscriptEvent => ({
  id: nextId(),
  kind: "check",
  succeeded: ["test-app"],
  failed: [],
  prNumber: 14,
  createdAt: "2026-07-14T10:00:00.000Z",
  agentId: 7,
  ...over,
});

const taskArtifact = (
  over: Partial<Extract<ChatTranscriptEvent, { kind: "artifact" }>> = {},
): ChatTranscriptEvent => ({
  id: nextId(),
  kind: "artifact",
  artifactType: "task",
  title: "Task #97: Speed up tests",
  artifactId: "artifact-97",
  createdAt: "2026-07-14T10:00:00.000Z",
  agentId: 7,
  ...over,
});

describe("dedupeTaskOutcomeToolCalls", () => {
  it("uses an inbound channel message as a hard boundary between Activity groups", () => {
    const items = groupTranscriptDisplayItems([
      tool(),
      tool(),
      channelInput("from Slack"),
      tool(),
      tool(),
    ]);
    expect(items.map((item) => item.type)).toEqual(["activity-group", "event", "activity-group"]);
    const middle = items[1];
    if (!middle) throw new Error("expected core input boundary");
    expect(firstEventOfDisplayItem(middle)?.kind).toBe("directed");
  });

  // A failed plan gate writes two events for one act: the pass and the
  // `UserRejectPlan` it triggers. Both used to render.
  describe("a failed plan gate", () => {
    const validation = (
      over: Partial<Extract<ChatTranscriptEvent, { kind: "validation" }>> = {},
    ): ChatTranscriptEvent => ({
      id: nextId(),
      kind: "validation",
      status: "completed",
      validationId: "v1",
      validationKind: "plan",
      validatorWire: "validator",
      attempt: 1,
      summary: "Blocking correctness gaps in step 4.",
      findings: [
        {
          ref: "unc://proj/validation/1/1",
          severity: "BLOCKER",
          title: "Step 4 loses writes",
          detail: null,
          path: null,
        },
      ],
      createdAt: "2026-08-17T10:00:00.000Z",
      agentId: 698,
      ...over,
    });
    const rejected = (bySystem: boolean): ChatTranscriptEvent => ({
      id: nextId(),
      kind: "rail",
      variant: "plan-rejected",
      planId: "plan-1",
      createdAt: "2026-08-17T10:00:02.000Z",
      agentId: null,
      ...(bySystem ? { bySystem: true } : {}),
    });

    it("collapses to one row carrying the report and the outcome", () => {
      const deduped = dedupeTaskOutcomeToolCalls([validation(), rejected(true)]);

      expect(deduped).toHaveLength(1);
      expect(deduped[0]).toMatchObject({
        kind: "validation",
        // The report rides the event; the fold only adds the consequence.
        summary: "Blocking correctness gaps in step 4.",
        findings: [{ ref: "unc://proj/validation/1/1" }],
        rejectedPlan: true,
      });
    });

    it("does not credit the validator when a PERSON rejected the plan", () => {
      const deduped = dedupeTaskOutcomeToolCalls([validation(), rejected(false)]);

      expect(deduped.map((e) => e.kind)).toEqual(["validation", "rail"]);
      expect(deduped[0]).not.toMatchObject({ rejectedPlan: true });
    });

    // The happy path has the same shape: a passing gate on a task nobody has to
    // approve releases the plan itself, and the release used to arrive as a
    // second, unattributed `Plan approved` row.
    const approved = (bySystem: boolean): ChatTranscriptEvent => ({
      id: nextId(),
      kind: "rail",
      variant: "plan-approved",
      planId: "plan-1",
      createdAt: "2026-08-17T10:00:02.000Z",
      agentId: null,
      ...(bySystem ? { bySystem: true } : {}),
    });

    it("folds a control-plane approval into the pass that released the plan", () => {
      const deduped = dedupeTaskOutcomeToolCalls([validation({}), approved(true)]);

      expect(deduped).toHaveLength(1);
      expect(deduped[0]).toMatchObject({
        kind: "validation",
        approvedPlan: true,
      });
    });

    it("does not credit the validator when a PERSON approved the plan", () => {
      const deduped = dedupeTaskOutcomeToolCalls([validation({}), approved(false)]);

      expect(deduped.map((e) => e.kind)).toEqual(["validation", "rail"]);
      expect(deduped[0]).not.toMatchObject({ approvedPlan: true });
    });
  });

  it("keeps task artifacts and removes their adjacent create-tool rows", () => {
    const events = [
      system(),
      taskArtifact({ title: "Task #97: Speed up tests" }),
      tool({
        tool: "create_child",
        args: JSON.stringify({ title: "Speed up tests" }),
        entityRef: { kind: "task", taskDbId: "task-db-97" },
      }),
      taskArtifact({ title: "Task #98: Add coverage", artifactId: "artifact-98" }),
      tool({
        tool: "create_child",
        args: JSON.stringify({ title: "Add coverage" }),
        entityRef: { kind: "task", taskDbId: "task-db-98" },
      }),
    ];

    const deduped = dedupeTaskOutcomeToolCalls(events);
    expect(deduped.map((event) => event.kind)).toEqual(["system", "artifact", "artifact"]);
    expect(deduped[1]).toMatchObject({ kind: "artifact", taskDbId: "task-db-97" });
    expect(deduped[2]).toMatchObject({ kind: "artifact", taskDbId: "task-db-98" });

    const items = groupTranscriptDisplayItems(deduped);
    expect(items).toHaveLength(1);
    const activity = items[0];
    if (activity?.type !== "activity-group") throw new Error("expected an activity-group");
    expect(activity.items).toHaveLength(3);
  });

  it("keeps one row per document write and never folds it into an activity cluster", () => {
    const documentRow = (
      over: Partial<Extract<ChatTranscriptEvent, { kind: "document" }>> = {},
    ): ChatTranscriptEvent => ({
      id: nextId(),
      kind: "document",
      documentId: "01J-doc",
      documentSeq: 3,
      title: "Product spec",
      documentKind: "product-spec",
      version: 4,
      action: "patched",
      createdAt: "2026-07-14T10:00:00.000Z",
      agentId: 7,
      ...over,
    });

    const doc = documentRow();
    const deduped = dedupeTaskOutcomeToolCalls([
      doc,
      tool({ tool: "patch_document", args: JSON.stringify({ document_id: "doc_3" }) }),
    ]);
    expect(deduped).toEqual([doc]);

    // A document write from ANOTHER agent is not the outcome of this tool call.
    const otherAgent = documentRow({ agentId: 9 });
    const foreignTool = tool({ tool: "patch_document", args: "{}", agentId: 7 });
    expect(dedupeTaskOutcomeToolCalls([otherAgent, foreignTool])).toEqual([
      otherAgent,
      foreignTool,
    ]);

    // Milestone, not chatter: it stays a standalone row.
    const items = groupTranscriptDisplayItems([doc]);
    expect(items).toHaveLength(1);
    expect(items[0]?.type).toBe("event");
  });

  it("does not remove updates or unrelated create calls", () => {
    const artifact = taskArtifact({ taskDbId: "task-db-97" });
    const updated = tool({
      tool: "update_child",
      args: JSON.stringify({ task_id: "task_97", title: "New title" }),
      entityRef: { kind: "task", taskDbId: "task-db-97" },
    });
    const otherCreate = tool({
      tool: "create_child",
      args: JSON.stringify({ title: "Other task" }),
      entityRef: { kind: "task", taskDbId: "task-db-98" },
    });

    expect(dedupeTaskOutcomeToolCalls([artifact, updated, otherCreate])).toEqual([
      artifact,
      updated,
      otherCreate,
    ]);
  });
});

describe("groupTranscriptDisplayItems — pushed branches", () => {
  it.each([
    ["with an artifact identity", { artifactId: "branch-1" }],
    ["from a legacy event with neither identity nor link", {}],
  ])("keeps a pushed branch %s out of Activity", (_label, over) => {
    const branch = taskArtifact({
      artifactType: "branch-pushed",
      title: "fix/retry+metrics",
      artifactId: undefined,
      ...over,
    });
    const items = groupTranscriptDisplayItems([tool(), tool(), branch, tool(), tool()]);
    expect(items.map((item) => item.type)).toEqual(["activity-group", "event", "activity-group"]);
    expect(items[1] ? firstEventOfDisplayItem(items[1]) : null).toBe(branch);
  });
});

describe("groupTranscriptDisplayItems — undelivered inputs", () => {
  it("keeps a failed input as its own row, outside system runs and activity", () => {
    const failed = system({ deliveryFailure: "Not delivered (dropped)" });
    const items = groupTranscriptDisplayItems([tool(), system(), failed, system(), tool()]);
    const standalone = items.find(
      (item) => item.type === "event" && firstEventOfDisplayItem(item)?.id === failed.id,
    );
    expect(standalone).toBeDefined();
    for (const item of items) {
      if (item.type === "system-group") expect(item.events).not.toContain(failed);
    }
  });
});

describe("groupTranscriptDisplayItems — external MCP calls", () => {
  it("uses Activity as the only grouping layer for consecutive calls", () => {
    const events = [mcp({ tool: "search" }), mcp(), mcp(), mcp()];
    const items = groupTranscriptDisplayItems(events);

    expect(items).toHaveLength(1);
    const activity = items[0];
    if (activity?.type !== "activity-group") throw new Error("expected an activity-group");
    expect(activity.items).toHaveLength(4);
    expect(activity.items.every((item) => item.type === "event")).toBe(true);
    // idx must index into the ORIGINAL array — sender attribution walks back from it.
    expect(activity.idx).toBe(0);
  });

  it("keeps a lone call as a plain event so single-row rendering is unchanged", () => {
    const items = groupTranscriptDisplayItems([mcp()]);
    expect(items).toHaveLength(1);
    expect(items[0]?.type).toBe("event");
  });

  it("does not add a server-specific grouping layer", () => {
    const items = groupTranscriptDisplayItems([mcp(), mcp(), mcp({ server: "sentry" })]);

    expect(items).toHaveLength(1);
    const activity = items[0];
    if (activity?.type !== "activity-group") {
      throw new Error("expected an activity-group");
    }
    expect(activity.items.map((item) => item.type)).toEqual(["event", "event", "event"]);
  });

  it("breaks Activity groups on a different agent", () => {
    const items = groupTranscriptDisplayItems([
      mcp(),
      mcp(),
      mcp({ agentId: 9 }),
      mcp({ agentId: 9 }),
    ]);

    expect(items).toHaveLength(2);
    const [first, second] = items;
    if (first?.type !== "activity-group" || second?.type !== "activity-group") {
      throw new Error("expected two activity-groups");
    }
    expect(first.items).toHaveLength(2);
    expect(second.items).toHaveLength(2);
    expect(second.idx).toBe(2);
  });

  it("breaks the run on an interleaved non-MCP event, keeping prose in chronological place", () => {
    const items = groupTranscriptDisplayItems([mcp(), mcp(), agent(), mcp(), mcp()]);

    expect(items.map((i) => i.type)).toEqual(["activity-group", "event", "activity-group"]);
    const last = items[2];
    if (last?.type !== "activity-group") throw new Error("expected an activity-group");
    expect(last.idx).toBe(3);
  });
});

describe("groupTranscriptDisplayItems — existing tool/system behaviour", () => {
  it("uses Activity as the only grouping layer across regular and mem clients", () => {
    const items = groupTranscriptDisplayItems([
      tool(),
      tool(),
      tool({ client: "mem" }),
      tool({ client: "mem" }),
    ]);

    expect(items).toHaveLength(1);
    const activity = items[0];
    if (activity?.type !== "activity-group") throw new Error("expected an activity-group");
    expect(activity.items).toHaveLength(4);
    expect(activity.items.every((item) => item.type === "event")).toBe(true);
  });

  it("collapses consecutive system inputs and breaks on a different agent", () => {
    const items = groupTranscriptDisplayItems([system(), system(), system({ agentId: 9 })]);

    expect(items.map((i) => i.type)).toEqual(["system-group", "event"]);
  });

  it("leaves ungrouped kinds as plain events in order", () => {
    const events = [agent(), agent(), agent()];
    const items = groupTranscriptDisplayItems(events);

    expect(items.map((i) => i.type)).toEqual(["event", "event", "event"]);
    expect(items.map((i) => i.idx)).toEqual([0, 1, 2]);
  });

  it("returns an empty list for no events", () => {
    expect(groupTranscriptDisplayItems([])).toEqual([]);
  });
});

describe("groupTranscriptDisplayItems — passive activity clusters", () => {
  it("collapses consecutive passive metadata across kinds", () => {
    const items = groupTranscriptDisplayItems([tool({ tool: "get_task" }), mcp(), system()]);

    expect(items).toHaveLength(1);
    const activity = items[0];
    if (activity?.type !== "activity-group") throw new Error("expected an activity-group");
    expect(activity.items.map((item) => firstEventOfDisplayItem(item)?.kind)).toEqual([
      "tool",
      "external-mcp-call",
      "system",
    ]);
    expect(activity.idx).toBe(0);
  });

  it.each([{ failed: [] }, { failed: ["lint"] }])(
    "keeps checks standalone and splits passive runs (failed=$failed)",
    ({ failed }) => {
      const checks = check({ failed });
      const items = groupTranscriptDisplayItems([tool(), system(), checks, tool(), mcp()]);
      expect(items.map((item) => item.type)).toEqual(["activity-group", "event", "activity-group"]);
      expect(items[1]).toMatchObject({ type: "event", ev: checks, idx: 2 });
    },
  );

  it("clusters tool calls while keeping errors, running work, and other actionable metadata outside", () => {
    const events: ChatTranscriptEvent[] = [
      tool({ tool: "get_task" }),
      tool({ tool: "ask_agent" }),
      check({ failed: ["lint"] }),
      {
        id: nextId(),
        kind: "error",
        message: "Runtime disconnected",
        createdAt: "2026-07-14T10:00:00.000Z",
        agentId: 7,
      },
      {
        id: nextId(),
        kind: "validation",
        status: "started",
        validationId: "validation-1",
        validationKind: "result",
        validatorWire: "validator",
        attempt: 1,
        summary: null,
        findings: [],
        createdAt: "2026-07-14T10:00:00.000Z",
        agentId: 7,
      },
    ];

    const items = groupTranscriptDisplayItems(events);
    expect(items.map((item) => item.type)).toEqual(["activity-group", "event", "event", "event"]);
  });

  it("does not cluster passive metadata across agent boundaries or prose", () => {
    const items = groupTranscriptDisplayItems([
      tool(),
      system({ agentId: 9 }),
      agent({ agentId: 9 }),
      tool({ agentId: 9 }),
      mcp({ agentId: 9 }),
    ]);

    expect(items.map((item) => item.type)).toEqual(["event", "event", "event", "activity-group"]);
  });
});

describe("firstEventOfDisplayItem", () => {
  it("resolves the first underlying event for every run type", () => {
    const items = groupTranscriptDisplayItems([
      tool(),
      tool(),
      system({ agentId: 8 }),
      system({ agentId: 8 }),
      mcp({ agentId: 9 }),
      mcp({ agentId: 9 }),
      agent(),
    ]);

    expect(items.map((i) => firstEventOfDisplayItem(i)?.kind)).toEqual([
      "tool",
      "system",
      "external-mcp-call",
      "agent",
    ]);
  });

  it("resolves the first event inside an activity cluster", () => {
    const items = groupTranscriptDisplayItems([tool(), system()]);
    const activity = items[0];
    if (activity?.type !== "activity-group") throw new Error("expected an activity-group");
    expect(firstEventOfDisplayItem(activity)?.kind).toBe("tool");
  });
});

describe("dedupeConsecutiveLabels", () => {
  it("run-length-encodes adjacent repeats", () => {
    expect(dedupeConsecutiveLabels(["search", "execute_sql", "execute_sql", "execute_sql"])).toBe(
      "search, execute_sql ×3",
    );
  });

  it("does not merge non-adjacent repeats — the label reads as a sequence, not a multiset", () => {
    expect(dedupeConsecutiveLabels(["a", "b", "a"])).toBe("a, b, a");
  });

  it("handles a single label and an empty list", () => {
    expect(dedupeConsecutiveLabels(["only"])).toBe("only");
    expect(dedupeConsecutiveLabels([])).toBe("");
  });
});

describe("transcript window metadata and disclosure storage", () => {
  it("carries absolute sender runs and timestamps across window boundaries", () => {
    const events = [agent({ agentId: 7 }), system({ agentId: null }), agent({ agentId: 8 })];
    const items = transcriptWindowItems(
      events,
      groupTranscriptDisplayItems(events, { cluster: false }),
    );
    expect(items.map((item) => [item.effectiveAgentId, item.prevEffectiveAgentId])).toEqual([
      [7, null],
      [7, 7],
      [8, 7],
    ]);
    expect(items[1]?.previousAt).toBe(events[0]?.createdAt);
    expect(items[2]?.key).toBe(events[2]?.id);
  });

  it("persists independent controls and reference-counts active interactions", () => {
    const state = new TranscriptRowState();
    state.set("row", "checks", true);
    state.set("row", "system", false);
    expect(state.get("row", "checks")).toBe(true);
    expect(state.get("row", "system")).toBe(false);
    const releaseEditor = state.retain("row", {});
    const releaseDialog = state.retain("row", {});
    releaseEditor();
    expect([...state.retained()]).toEqual(["row"]);
    releaseDialog();
    expect([...state.retained()]).toEqual([]);
    state.prune(new Set(["other"]));
    expect(state.get("row", "checks")).toBe(false);
  });
});

describe("repairRowSizes", () => {
  it("re-caches every connected, key-matched row at its rounded layout height", () => {
    const row = (index: number, height: number, isConnected = true) => ({
      index,
      isConnected,
      getBoundingClientRect: () => ({ height }),
    });
    const keys = ["a", "b", "c", "d", "e"];
    const resizeItem = vi.fn();
    repairRowSizes({
      elementsCache: new Map([
        ["a", row(0, 80.4)],
        ["b", row(1, 300, false)],
        ["c", row(2, 0)],
        ["stale", row(3, 90)],
        ["e", row(4, 41.6)],
        ["gone", row(9, 50)],
      ]),
      indexFromElement: (node) => node.index,
      resizeItem,
      options: { count: keys.length, getItemKey: (index) => keys[index] ?? "" },
    });
    expect(resizeItem.mock.calls).toEqual([
      [0, 80],
      [4, 42],
    ]);
  });
});

describe("messageFocusStep", () => {
  const target = "01KY2X1XA07NXEKWQ6XA8J2NXZ";
  const request: MessageFocusRequest = { taskId: "t1", eventId: target, activation: 2 };
  const answer = (
    outcome: MessageTargetResolution["outcome"],
    over: Partial<MessageTargetResolution> = {},
  ): MessageTargetResolution => ({ ...request, attempt: 0, outcome, ...over });
  const step = (over: Partial<Parameters<typeof messageFocusStep>[0]> = {}) =>
    messageFocusStep({
      request,
      resolution: answer("visible"),
      floor: null,
      filterDecided: true,
      inEvents: true,
      inFiltered: true,
      ...over,
    });

  it("waits for the server answer even when the row is already loaded", () => {
    expect(step({ resolution: null })).toBe("wait");
  });

  it("is missing when the server finds nothing, with no newer events", () => {
    expect(step({ resolution: answer("absent"), inEvents: false, inFiltered: false })).toBe(
      "missing",
    );
  });

  it("waits for the default filter, reveals a row it hides, then focuses", () => {
    expect(step({ filterDecided: false })).toBe("wait");
    expect(step({ inFiltered: false })).toBe("unfilter");
    expect(step()).toBe("focus");
  });

  it("waits for replay to deliver a confirmed row, then focuses", () => {
    expect(step({ inEvents: false, inFiltered: false })).toBe("wait");
    expect(step()).toBe("focus");
  });

  it("ends the request when the reset floor reaches the target", () => {
    expect(step({ inEvents: false, inFiltered: false })).toBe("wait");
    expect(step({ floor: target, inEvents: false, inFiltered: false })).toBe("missing");
    expect(step({ resolution: null, floor: "01KY2X1XA07NXEKWQ6XA8J2NZZ" })).toBe("missing");
  });

  it("treats a failed lookup as visible only when the row is local", () => {
    expect(step({ resolution: answer("error") })).toBe("focus");
    expect(step({ resolution: answer("error"), inEvents: false, inFiltered: false })).toBe("error");
  });

  it("ignores an answer for an earlier or different request", () => {
    expect(step({ resolution: answer("absent", { activation: 1 }) })).toBe("wait");
    expect(step({ resolution: answer("absent", { eventId: "01KY2X1XA07NXEKWQ6XA8J2NXY" }) })).toBe(
      "wait",
    );
    expect(step({ resolution: answer("absent", { taskId: "t2" }) })).toBe("wait");
  });

  it("settles a malformed id as missing without an answer", () => {
    for (const eventId of ["zzzz", "", "A".repeat(65), target.toLowerCase()]) {
      expect(step({ request: { ...request, eventId }, resolution: null })).toBe("missing");
    }
  });
});
