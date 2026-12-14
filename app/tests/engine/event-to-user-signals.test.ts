import { projectTaskStateToCard } from "@/lib/task-state/dto";
import type { EntityRefJson, EventPayloadJson } from "@/server/db/json-types";
import { eventToUserSignals } from "@/server/engine/events";
import { describe, expect, it } from "vitest";
import { activeAgentsSignal, TEST_CONNECTION_ID } from "../helpers/runtime-signal";
import { baseState } from "../lib/task-state/fixtures/state";

describe("eventToUserSignals", () => {
  it("does not invalidate the parent task for a transcript-only child transition", () => {
    expect(
      eventToUserSignals({
        type: "ChildTaskTransition",
        childTaskId: "child-id",
        transition: "completed",
      }),
    ).toEqual([]);
  });

  // Task list + task changed events
  describe("events that change task list and task", () => {
    it("UserCreateTask → [taskListChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "UserCreateTask",
        userId: "u-1",
        number: "1",
        status: "planning",
        requirePlanApproval: "true",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskListChanged" }, { tag: "taskChanged" }]);
    });

    it("UserUpdateTaskStatus → [taskListChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "UserUpdateTaskStatus",
        userId: "u-1",
        from: "planning",
        to: "running",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskListChanged" }, { tag: "taskChanged" }]);
    });

    it("SystemAutoReview → [taskListChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "SystemAutoReview",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskListChanged" }, { tag: "taskChanged" }]);
    });

    it("WebhookPrMerged → [taskListChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "WebhookPrMerged",
        prNumber: 123,
        prUrl: "https://github.com/o/r/pull/123",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskListChanged" }, { tag: "taskChanged" }]);
    });

    it("WebhookPrClosed → [taskListChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "WebhookPrClosed",
        prNumber: 123,
        prUrl: "https://github.com/o/r/pull/123",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskListChanged" }, { tag: "taskChanged" }]);
    });

    it("WebhookCheckCompleted → [taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "WebhookCheckCompleted",
        prNumber: 123,
        succeeded: ["test-app"],
        failed: ["test-runtime"],
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskChanged" }]);
    });

    it("WebhookMergeConflict → [taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "WebhookMergeConflict",
        prNumber: 123,
        targetBranch: "main",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskChanged" }]);
    });
  });

  // Plan approval/rejection
  describe("plan events", () => {
    it("UserApprovePlan → [planChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "UserApprovePlan",
        userId: "u-1",
        planId: "plan-1",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "planChanged" }, { tag: "taskChanged" }]);
    });

    it("UserRejectPlan → [planChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "UserRejectPlan",
        userId: "u-1",
        planId: "plan-1",
        feedbackPreview: "needs work",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "planChanged" }, { tag: "taskChanged" }]);
    });
  });

  // User chat
  it("UserChat → [taskChanged]", () => {
    const payload: EventPayloadJson = {
      type: "UserChat",
      userId: "u-1",
      text: "hello",
    };
    const signals = eventToUserSignals(payload);
    expect(signals).toEqual([{ tag: "taskChanged" }]);
  });

  // Conversation reset
  it("ConversationReset → [taskChanged]", () => {
    const payload: EventPayloadJson = {
      type: "ConversationReset",
    };
    const signals = eventToUserSignals(payload);
    expect(signals).toEqual([{ tag: "taskChanged" }]);
  });

  // Artifact created
  it("ArtifactCreated → [taskChanged]", () => {
    const payload: EventPayloadJson = {
      type: "ArtifactCreated",
      artifactType: "memory",
      title: "Memory",
      subtitle: "A memory",
      url: "https://example.com",
    };
    const signals = eventToUserSignals(payload);
    expect(signals).toEqual([{ tag: "taskChanged" }]);
  });

  it("DocumentUpdated → [taskChanged]", () => {
    const payload: EventPayloadJson = {
      type: "DocumentUpdated",
      documentId: "01J-doc",
      documentSeq: 1,
      title: "Product spec",
      kind: "product-spec",
      version: 2,
      action: "patched",
      text: "Product spec — Goals",
    };
    const signals = eventToUserSignals(payload);
    expect(signals).toEqual([{ tag: "taskChanged" }]);
  });

  // Runtime disconnect
  it("RuntimeDisconnected → [agentChanged, taskChanged]", () => {
    const payload: EventPayloadJson = {
      type: "RuntimeDisconnected",
      runtimeId: "rt-1",
      agentId: "ag-1",
    };
    const signals = eventToUserSignals(payload);
    expect(signals).toEqual([{ tag: "agentChanged" }, { tag: "taskChanged" }]);
  });

  // Agent lifecycle / dreaming
  describe("agent lifecycle events", () => {
    it("StopAllAgents → [agentChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "StopAllAgents",
        userId: "u-1",
        stoppedCount: 2,
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "agentChanged" }, { tag: "taskChanged" }]);
    });

    it("AgentDreamingStarted → [agentChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "AgentDreamingStarted",
        agentId: "ag-1",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "agentChanged" }, { tag: "taskChanged" }]);
    });

    it("AutoRespawnRefused → [agentChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "AutoRespawnRefused",
        agentId: "ag-1",
        attempts: 3,
        windowMs: 600000,
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "agentChanged" }, { tag: "taskChanged" }]);
    });

    it("UserRespawnAgent → [agentChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "UserRespawnAgent",
        userId: "u-1",
        agentId: "ag-1",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "agentChanged" }, { tag: "taskChanged" }]);
    });

    it("AgentSpawned → [agentChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "AgentSpawned",
        agentId: "ag-1",
        pid: 1234,
        worktreePath: "/path",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "agentChanged" }, { tag: "taskChanged" }]);
    });

    it("AgentStateChanged → [agentChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "AgentStateChanged",
        agentId: "ag-1",
        state: { newState: "idle" },
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "agentChanged" }, { tag: "taskChanged" }]);
    });

    it("AgentExited → [agentChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "AgentExited",
        agentId: "ag-1",
        exitCode: 0,
        signal: null,
        exitReason: "clean",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "agentChanged" }, { tag: "taskChanged" }]);
    });

    it("SpawnFailed → [agentChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "SpawnFailed",
        agentId: "ag-1",
        error: "failed to spawn",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "agentChanged" }, { tag: "taskChanged" }]);
    });

    it.each(["HeartbeatTimeout", "AgentInactivityObserved"] as const)(
      "%s → [agentChanged, taskChanged]",
      (type) => {
        const payload: EventPayloadJson = {
          type,
          agentId: "ag-1",
          lastActivity: "2024-01-01T00:00:00Z",
        };
        const signals = eventToUserSignals(payload);
        expect(signals).toEqual([{ tag: "agentChanged" }, { tag: "taskChanged" }]);
      },
    );

    it("CommitDetected → [agentChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "CommitDetected",
        agentId: "ag-1",
        sha: "abc1234",
        branch: "main",
        message: "commit message",
        changedFiles: [],
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "agentChanged" }, { tag: "taskChanged" }]);
    });
  });

  // MCP tool call with various entityRef kinds
  describe("McpToolCall with entityRef", () => {
    it("McpToolCall with no entityRef → [taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "McpToolCall",
        tool: "some-tool",
        args: "{}",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskChanged" }]);
    });

    it("McpToolCall with todo entityRef → [todoChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "McpToolCall",
        tool: "some-tool",
        args: "{}",
        entityRef: { kind: "todo", todoSeq: 1 } as EntityRefJson,
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "todoChanged" }, { tag: "taskChanged" }]);
    });

    it("McpToolCall with plan entityRef → [planChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "McpToolCall",
        tool: "some-tool",
        args: "{}",
        entityRef: { kind: "plan", planId: "p-1", taskDbId: "t-1" } as EntityRefJson,
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "planChanged" }, { tag: "taskChanged" }]);
    });

    it("McpToolCall with memory entityRef → [taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "McpToolCall",
        tool: "some-tool",
        args: "{}",
        entityRef: { kind: "memory", memoryId: 1 } as EntityRefJson,
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskChanged" }]);
    });

    it("McpToolCall with task entityRef → [taskListChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "McpToolCall",
        tool: "some-tool",
        args: "{}",
        entityRef: { kind: "task", taskDbId: "t-1" } as EntityRefJson,
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskListChanged" }, { tag: "taskChanged" }]);
    });

    it("leaves task-list publication to a tool's declared committed creation boundary", () => {
      expect(
        eventToUserSignals({
          type: "McpToolCall",
          tool: "any-declared-tool",
          args: "{}",
          entityRef: { kind: "task", taskDbId: "t-1" },
          taskListPublication: "committed_creation",
        }),
      ).toEqual([{ tag: "taskChanged" }]);
    });

    it("McpToolCall with workflow entityRef → [taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "McpToolCall",
        tool: "some-tool",
        args: "{}",
        entityRef: { kind: "workflow", workflowId: "w-1" } as EntityRefJson,
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskChanged" }]);
    });

    it("McpToolCall with role entityRef → [taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "McpToolCall",
        tool: "some-tool",
        args: "{}",
        entityRef: { kind: "role", roleId: "r-1" } as EntityRefJson,
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([{ tag: "taskChanged" }]);
    });
  });

  describe("task lifecycle publication", () => {
    it.each([
      { type: "TaskCreated", cycle: 1 },
      { type: "TaskPlanningStarted", cycle: 1 },
      { type: "PlanSubmitted", cycle: 1, planId: "plan-1" },
      { type: "TaskCancelled", cycle: 1, cause: "user" },
      { type: "TaskReopened", previousCycle: 1, cycle: 2 },
    ])("$type changes list membership", (payload) => {
      expect(eventToUserSignals(payload as EventPayloadJson)).toEqual([
        { tag: "taskStateChanged" },
        { tag: "taskListChanged" },
        { tag: "taskChanged" },
      ]);
    });

    it.each([
      { type: "TaskExecutionStarted", cycle: 1, planId: null },
      { type: "TaskBecameDormant", cycle: 1, phase: "execute" },
      { type: "TaskResumed", cycle: 1, dormantEventId: null, phase: "execute" },
      { type: "TaskAssessmentWoken", cycle: 1 },
    ])("$type leaves list membership alone", (payload) => {
      expect(eventToUserSignals(payload as EventPayloadJson)).toEqual([
        { tag: "taskStateChanged" },
        { tag: "taskChanged" },
      ]);
    });
  });

  describe("state transition publication", () => {
    it("TaskStateTransition publishes strict state/card and membership signals", () => {
      const payload: EventPayloadJson = {
        type: "TaskStateTransition",
        transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TV",
        commandId: "cmd-1",
        previousRevision: null,
        revision: 1,
        changedAxes: [],
        state: projectTaskStateToCard(baseState()),
        guardId: null,
      };
      expect(eventToUserSignals(payload)).toEqual([{ tag: "taskStateChanged" }]);
    });
  });

  // Denylist (no signals)
  describe("events that produce no signals (denylist)", () => {
    it("AgentMessage → []", () => {
      const payload: EventPayloadJson = {
        type: "AgentMessage",
        agentId: "ag-1",
        responseId: 123,
        text: "message",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("AgentResponseDelta → []", () => {
      const payload: EventPayloadJson = {
        type: "AgentResponseDelta",
        agentId: "ag-1",
        responseId: 123,
        delta: "delta",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("SubagentMessage → []", () => {
      const payload: EventPayloadJson = {
        type: "SubagentMessage",
        agentId: "ag-1",
        subagentId: "sub-1",
        agentType: "worker",
        description: "desc",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("TokenUsage → []", () => {
      const payload: EventPayloadJson = {
        type: "TokenUsage",
        agentId: "ag-1",
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("ContextLength → []", () => {
      const payload: EventPayloadJson = {
        type: "ContextLength",
        agentId: "ag-1",
        tokensUsed: 1000,
        tokensMax: 2000,
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("PtyOutput → []", () => {
      const payload: EventPayloadJson = {
        type: "PtyOutput",
        agentId: "ag-1",
        data: "output",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("Handshake → []", () => {
      const payload: EventPayloadJson = {
        connectionId: TEST_CONNECTION_ID,
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        runtimeId: "rt-1",
        admission: {
          kind: "local",
          admissionToken: "test-token",
          runtimePublicKey: "A".repeat(43),
        },

        version: "1.0",
        availableAdapters: [],
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("ActiveAgents → []", () => {
      const payload: EventPayloadJson = activeAgentsSignal([]);
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("SessionStarted → []", () => {
      const payload: EventPayloadJson = {
        type: "SessionStarted",
        agentId: "ag-1",
        sessionId: "sess-1",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("InputSent → []", () => {
      const payload: EventPayloadJson = {
        type: "InputSent",
        agentId: "ag-1",
        text: "input",
        timestamp: "2024-01-01T00:00:00Z",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("FeedbackRequested → []", () => {
      const payload: EventPayloadJson = {
        type: "FeedbackRequested",
        agentId: "ag-1",
        request: {
          question: "feedback?",
          options: [{ key: "a", label: "option a" }],
        },
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("WorktreeChanged → []", () => {
      const payload: EventPayloadJson = {
        type: "WorktreeChanged",
        uncommittedOnly: true,
        agentId: "ag-1",
        dirty: false,
        changedFiles: [],
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("AuthRequired → []", () => {
      const payload: EventPayloadJson = {
        type: "AuthRequired",
        adapterType: "claude",
        needsCode: false,
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("AuthComplete → []", () => {
      const payload: EventPayloadJson = {
        type: "AuthComplete",
        adapterType: "claude",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });

    it("AuthFailed → []", () => {
      const payload: EventPayloadJson = {
        type: "AuthFailed",
        adapterType: "claude",
        error: "auth failed",
      };
      const signals = eventToUserSignals(payload);
      expect(signals).toEqual([]);
    });
  });

  describe("validation events", () => {
    it("ValidationStarted → [validationChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "ValidationStarted",
        validationId: "v1",
        kind: "plan",
        validatorWire: "validator",
        attempt: 1,
      };
      expect(eventToUserSignals(payload)).toEqual([
        { tag: "validationChanged" },
        { tag: "taskChanged" },
      ]);
    });

    it("ValidationCompleted → [validationChanged, taskChanged]", () => {
      const payload: EventPayloadJson = {
        type: "ValidationCompleted",
        validationId: "v1",
        kind: "result",
        validatorWire: "validator",
        attempt: 1,
      };
      expect(eventToUserSignals(payload)).toEqual([
        { tag: "validationChanged" },
        { tag: "taskChanged" },
      ]);
    });
  });
});

describe("validation event wire + transcript mapping", () => {
  it("round-trips through the wire schema and renders a clickable validation row", async () => {
    const { uiEventWireSchema } = await import("@/lib/ui-event-wire");
    const { mapUiEventWireToTranscriptEvent } = await import("@/lib/chat-transcript-events");

    const wire = {
      id: "e1",
      taskId: "t1",
      agentId: 7,
      source: "system" as const,
      createdAt: "2026-06-26T00:00:00.000Z",
      payload: {
        type: "ValidationCompleted" as const,
        validationId: "val-1",
        kind: "plan" as const,
        validatorWire: "validator",
        summary: "Looks good.",
        findings: [],
        attempt: 1,
      },
      eventType: "ValidationCompleted",
    };
    const parsed = uiEventWireSchema.safeParse(wire);
    expect(parsed.success).toBe(true);

    const row = mapUiEventWireToTranscriptEvent(wire);
    expect(row?.kind).toBe("validation");
    if (row?.kind === "validation") {
      expect(row.status).toBe("completed");
      expect(row.validationId).toBe("val-1");
      expect(row.validationKind).toBe("plan");
    }
  });
});
