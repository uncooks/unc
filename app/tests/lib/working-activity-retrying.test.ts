import { describe, expect, it } from "vitest";
import { type UiEventWire } from "@/lib/ui-event-wire";
import {
  formatWorkingActivityLabel,
  latestWorkingActivityFromUiEvents,
  latestAgentStateFromUiEvents,
  latestWorktreeChangedFromUiEvents,
  pendingFeedbackRequests,
  latestErrorDetailFromUiEvents,
  latestSpawnRetryFromUiEvents,
} from "@/lib/working-activity-from-ui-events";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";

describe("working-activity-retrying", () => {
  describe("retrying working activity", () => {
    it("decodes a persisted retrying activity (with max) from UI events", () => {
      const events = [
        makeRetrying(
          "s1",
          { reason: "API error", attempt: 7, max: 10 },
          "2026-05-04T10:00:00.000Z",
        ),
      ];
      const snapshot = latestWorkingActivityFromUiEvents(events);
      expect(snapshot).toEqual({
        activity: { type: "retrying", detail: { reason: "API error", attempt: 7, max: 10 } },
        since: "2026-05-04T10:00:00.000Z",
      });
    });

    it("decodes a retrying activity without a max (opencode)", () => {
      const events = [
        makeRetrying("s1", { reason: "rate_limit", attempt: 2 }, "2026-05-04T10:00:00.000Z"),
      ];
      const snapshot = latestWorkingActivityFromUiEvents(events);
      expect(snapshot?.activity).toEqual({
        type: "retrying",
        detail: { reason: "rate_limit", attempt: 2 },
      });
    });

    it("formats the retrying label with the N/M count when max is present", () => {
      expect(
        formatWorkingActivityLabel({
          type: "retrying",
          detail: { reason: "API error", attempt: 7, max: 10 },
        }),
      ).toBe("Retrying · API error (7/10)");
    });

    it("formats the retrying label with the attempt number when max is absent", () => {
      expect(
        formatWorkingActivityLabel({
          type: "retrying",
          detail: { reason: "rate_limit", attempt: 2 },
        }),
      ).toBe("Retrying · rate_limit (attempt 2)");
    });

    it("clears the retrying activity when the agent leaves working", () => {
      const events = [
        makeRetrying(
          "s1",
          { reason: "API error", attempt: 7, max: 10 },
          "2026-05-04T10:00:00.000Z",
        ),
        makeStateChanged("s2", "idle", "2026-05-04T10:00:01.000Z"),
      ];
      expect(latestWorkingActivityFromUiEvents(events)).toBeNull();
    });
  });

  function makeRetrying(
    id: string,
    detail: { reason: string; attempt: number; max?: number },
    createdAt: string,
  ): UiEventWire {
    return {
      id,
      taskId: "t",
      agentId: 1,
      source: "runtime",
      eventType: "AgentStateChanged",
      createdAt,
      payload: {
        type: "AgentStateChanged",
        agentId: "1",
        newState: "working",
        activityType: "retrying",
        activityDetail: JSON.stringify(detail),
      },
    };
  }

  function makeStateChanged(id: string, newState: string, createdAt: string): UiEventWire {
    return {
      id,
      taskId: "t",
      agentId: 1,
      source: "runtime",
      eventType: "AgentStateChanged",
      createdAt,
      payload: {
        type: "AgentStateChanged",
        agentId: "1",
        newState,
      },
    };
  }
});

describe("working-activity-since", () => {
  describe("working activity start time", () => {
    it("reports the createdAt of the event carrying the activity", () => {
      const snapshot = latestWorkingActivityFromUiEvents([
        working("s1", "compacting", "compacting", "2026-05-04T10:00:00.000Z"),
      ]);
      expect(snapshot).toEqual({
        activity: { type: "compacting" },
        since: "2026-05-04T10:00:00.000Z",
      });
    });

    it("moves to the latest event when the activity changes", () => {
      const snapshot = latestWorkingActivityFromUiEvents([
        working("s1", "tool_call", "Reading · a", "2026-05-04T10:00:00.000Z"),
        working("s2", "compacting", "compacting", "2026-05-04T10:00:30.000Z"),
      ]);
      expect(snapshot).toEqual({
        activity: { type: "compacting" },
        since: "2026-05-04T10:00:30.000Z",
      });
    });

    // No carry-forward. The journal retains both facts and presentation selects
    // the newest one during live folding and replay.
    it("moves to the latest event when an identical activity is re-emitted", () => {
      const snapshot = latestWorkingActivityFromUiEvents([
        working("s1", "tool_call", "Editing · files", "2026-05-04T10:00:00.000Z"),
        working("s2", "tool_call", "Editing · files", "2026-05-04T10:00:12.000Z"),
      ]);
      expect(snapshot?.since).toBe("2026-05-04T10:00:12.000Z");
    });

    // What every adapter emits when a tool call completes with nothing left
    // running: still working, but nothing to name. The label goes — a duration on
    // a finished tool call is a lie — while `since` stays, because the agent is
    // still working and the stub row's counter measures exactly that.
    it("keeps the start time of a working state that carries no activity", () => {
      const snapshot = latestWorkingActivityFromUiEvents([
        working("s1", "tool_call", "Editing · files", "2026-05-04T10:00:00.000Z"),
        bareWorking("s2", "2026-05-04T10:00:12.000Z"),
      ]);
      // The retracted tool and its start time ride along so the status line can
      // hold the label briefly and keep the counter on the tool's start.
      expect(snapshot).toEqual({
        activity: null,
        since: "2026-05-04T10:00:12.000Z",
        held: {
          activity: { type: "tool_call", detail: "Editing · files" },
          since: "2026-05-04T10:00:00.000Z",
          key: "s2",
        },
      });
    });

    it("carries the retracted activity through further silent working events", () => {
      const snapshot = latestWorkingActivityFromUiEvents([
        working("s1", "mcp_tool_call", "read", "2026-05-04T10:00:00.000Z"),
        bareWorking("s2", "2026-05-04T10:00:02.000Z"),
        bareWorking("s3", "2026-05-04T10:00:09.000Z"),
      ]);
      expect(snapshot).toEqual({
        activity: null,
        since: "2026-05-04T10:00:09.000Z",
        held: {
          activity: { type: "mcp_tool_call", detail: "read" },
          since: "2026-05-04T10:00:00.000Z",
          key: "s2",
        },
      });
    });

    it("drops the retracted activity when a new activity arrives", () => {
      const snapshot = latestWorkingActivityFromUiEvents([
        working("s1", "tool_call", "Bash", "2026-05-04T10:00:00.000Z"),
        bareWorking("s2", "2026-05-04T10:00:01.000Z"),
        working("s3", "subagent", "explore", "2026-05-04T10:00:02.000Z"),
      ]);
      expect(snapshot).toEqual({
        activity: { type: "subagent", detail: "explore" },
        since: "2026-05-04T10:00:02.000Z",
      });
    });

    // Compacting, retrying and questions are screen states, not calls: nothing
    // to hold once they end.
    it("does not hold a retracted compaction", () => {
      const snapshot = latestWorkingActivityFromUiEvents([
        working("s1", "compacting", "compacting", "2026-05-04T10:00:00.000Z"),
        bareWorking("s2", "2026-05-04T10:00:40.000Z"),
      ]);
      expect(snapshot).toEqual({ activity: null, since: "2026-05-04T10:00:40.000Z" });
    });

    it("decodes a responding preview and does not hold it once retracted", () => {
      const preview = working(
        "s1",
        "responding",
        "Still exploring: the inbound path",
        "2026-05-04T10:00:00.000Z",
      );
      expect(latestWorkingActivityFromUiEvents([preview])).toEqual({
        activity: { type: "responding", detail: "Still exploring: the inbound path" },
        since: "2026-05-04T10:00:00.000Z",
      });
      expect(
        latestWorkingActivityFromUiEvents([preview, bareWorking("s2", "2026-05-04T10:00:40.000Z")]),
      ).toEqual({ activity: null, since: "2026-05-04T10:00:40.000Z" });
    });

    it("drops a retracted tool on streamed text and on leaving working", () => {
      const retracted = [
        working("s1", "tool_call", "Bash", "2026-05-04T10:00:00.000Z"),
        bareWorking("s2", "2026-05-04T10:00:01.000Z"),
      ];
      const delta: UiEventWire = {
        id: "s3",
        taskId: "t",
        agentId: 1,
        source: "runtime",
        eventType: "AgentResponseDelta",
        createdAt: "2026-05-04T10:00:02.000Z",
        payload: { type: "AgentResponseDelta", agentId: "1", responseId: "r", delta: "hi" },
      };
      expect(latestWorkingActivityFromUiEvents([...retracted, delta])).toBeNull();
      expect(
        latestWorkingActivityFromUiEvents([...retracted, idle("s3", "2026-05-04T10:00:02.000Z")]),
      ).toBeNull();
    });

    // A second silent frame re-anchors the counter, same as any other re-emit.
    it("moves to the latest silent working event", () => {
      const snapshot = latestWorkingActivityFromUiEvents([
        bareWorking("s1", "2026-05-04T10:00:00.000Z"),
        bareWorking("s2", "2026-05-04T10:00:12.000Z"),
      ]);
      expect(snapshot?.since).toBe("2026-05-04T10:00:12.000Z");
    });

    it("clears when the agent leaves working", () => {
      const snapshot = latestWorkingActivityFromUiEvents([
        working("s1", "compacting", "compacting", "2026-05-04T10:00:00.000Z"),
        idle("s2", "2026-05-04T10:00:05.000Z"),
      ]);
      expect(snapshot).toBeNull();
    });

    it("clears on a conversation reset", () => {
      const snapshot = latestWorkingActivityFromUiEvents([
        working("s1", "compacting", "compacting", "2026-05-04T10:00:00.000Z"),
        {
          id: "s2",
          taskId: "t",
          agentId: 1,
          source: "system",
          eventType: "ConversationReset",
          createdAt: "2026-05-04T10:00:05.000Z",
          payload: { type: "ConversationReset" },
        },
      ]);
      expect(snapshot).toBeNull();
    });
  });

  function working(
    id: string,
    activityType: string,
    activityDetail: string,
    createdAt: string,
  ): UiEventWire {
    return {
      id,
      taskId: "t",
      agentId: 1,
      source: "runtime",
      eventType: "AgentStateChanged",
      createdAt,
      payload: {
        type: "AgentStateChanged",
        agentId: "1",
        newState: "working",
        activityType,
        activityDetail,
      },
    };
  }

  function bareWorking(id: string, createdAt: string): UiEventWire {
    return {
      id,
      taskId: "t",
      agentId: 1,
      source: "runtime",
      eventType: "AgentStateChanged",
      createdAt,
      payload: { type: "AgentStateChanged", agentId: "1", newState: "working" },
    };
  }

  function idle(id: string, createdAt: string): UiEventWire {
    return {
      id,
      taskId: "t",
      agentId: 1,
      source: "runtime",
      eventType: "AgentStateChanged",
      createdAt,
      payload: { type: "AgentStateChanged", agentId: "1", newState: "idle" },
    };
  }
});

describe("working-activity-tool-label", () => {
  describe("tool working activity labels", () => {
    it("uses semantic Codex activity labels directly", () => {
      expect(
        formatWorkingActivityLabel({
          type: "tool_call",
          detail: "Searching · rg statusLine app/src",
        }),
      ).toBe("Searching · rg statusLine app/src");
    });

    it("keeps the generic tool prefix for legacy adapter details", () => {
      expect(formatWorkingActivityLabel({ type: "tool_call", detail: "Bash" })).toBe("Tool · Bash");
    });

    it("labels a responding preview with the line itself", () => {
      expect(
        formatWorkingActivityLabel({
          type: "responding",
          detail: "Still exploring: the inbound path",
        }),
      ).toBe("Still exploring: the inbound path");
    });
  });
});

describe("dreaming-fold", () => {
  function evt(overrides: Partial<UiEventWire> & { payload: UiEventWire["payload"] }): UiEventWire {
    return {
      id: overrides.id ?? "01AAAAAAAAAAAAAAAAAAAAAAAA",
      taskId: overrides.taskId ?? "task-1",
      agentId: overrides.agentId ?? 1,
      source: overrides.source ?? "runtime",
      eventType: overrides.eventType ?? overrides.payload.type,
      payload: overrides.payload,
      createdAt: overrides.createdAt ?? "2026-04-23T10:00:00.000Z",
    };
  }

  describe("spawn failure state", () => {
    const failed = () =>
      evt({ payload: { type: "SpawnFailed", agentId: "1", error: "start failed" } });

    it("shows an error without a preceding spawn or state event", () => {
      expect(latestAgentStateFromUiEvents([failed()], 1)).toBe("errored");
    });

    it("ignores other agents and non-runtime failures", () => {
      expect(latestAgentStateFromUiEvents([failed()], 2)).toBeNull();
      expect(latestAgentStateFromUiEvents([{ ...failed(), source: "system" }], 1)).toBeNull();
    });

    it("ends dreaming and accepts subsequent recovery", () => {
      const dreaming = evt({
        source: "system",
        payload: { type: "AgentDreamingStarted", agentId: "1" },
      });
      expect(latestAgentStateFromUiEvents([dreaming, failed()], 1)).toBe("errored");
      const working = evt({
        payload: { type: "AgentStateChanged", agentId: "1", newState: "working" },
      });
      expect(latestAgentStateFromUiEvents([dreaming, failed(), working], 1)).toBe("working");
    });
  });

  describe("latestAgentStateFromUiEvents — sticky dreaming", () => {
    it("AgentDreamingStarted puts agent into dreaming", () => {
      const events: UiEventWire[] = [
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAA",
          source: "system",
          eventType: "AgentDreamingStarted",
          payload: { type: "AgentDreamingStarted", agentId: "agent_1" },
        }),
      ];
      expect(latestAgentStateFromUiEvents(events, 1)).toBe("dreaming");
    });

    it("working/starting signals during dreaming are ignored (sticky)", () => {
      const events: UiEventWire[] = [
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAA",
          createdAt: "2026-04-23T10:00:00.000Z",
          source: "system",
          eventType: "AgentDreamingStarted",
          payload: { type: "AgentDreamingStarted", agentId: "agent_1" },
        }),
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAB",
          createdAt: "2026-04-23T10:00:01.000Z",
          payload: { type: "AgentStateChanged", agentId: "agent_1", newState: "working" },
        }),
      ];
      expect(latestAgentStateFromUiEvents(events, 1)).toBe("dreaming");
    });

    it("idle after dreaming ends the sticky window", () => {
      const events: UiEventWire[] = [
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAA",
          createdAt: "2026-04-23T10:00:00.000Z",
          source: "system",
          eventType: "AgentDreamingStarted",
          payload: { type: "AgentDreamingStarted", agentId: "agent_1" },
        }),
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAB",
          createdAt: "2026-04-23T10:00:01.000Z",
          payload: { type: "AgentStateChanged", agentId: "agent_1", newState: "working" },
        }),
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAC",
          createdAt: "2026-04-23T10:00:02.000Z",
          payload: { type: "AgentStateChanged", agentId: "agent_1", newState: "idle" },
        }),
      ];
      expect(latestAgentStateFromUiEvents(events, 1)).toBe("idle");
    });

    it("after dreaming ends, later working events are surfaced normally", () => {
      const events: UiEventWire[] = [
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAA",
          createdAt: "2026-04-23T10:00:00.000Z",
          source: "system",
          eventType: "AgentDreamingStarted",
          payload: { type: "AgentDreamingStarted", agentId: "agent_1" },
        }),
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAB",
          createdAt: "2026-04-23T10:00:01.000Z",
          payload: { type: "AgentStateChanged", agentId: "agent_1", newState: "idle" },
        }),
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAC",
          createdAt: "2026-04-23T10:00:02.000Z",
          payload: { type: "AgentStateChanged", agentId: "agent_1", newState: "working" },
        }),
      ];
      expect(latestAgentStateFromUiEvents(events, 1)).toBe("working");
    });

    it("events for other agents do not affect the filtered agent", () => {
      const events: UiEventWire[] = [
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAA",
          agentId: 2,
          createdAt: "2026-04-23T10:00:00.000Z",
          source: "system",
          eventType: "AgentDreamingStarted",
          payload: { type: "AgentDreamingStarted", agentId: "agent_2" },
        }),
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAB",
          agentId: 1,
          createdAt: "2026-04-23T10:00:01.000Z",
          payload: { type: "AgentStateChanged", agentId: "agent_1", newState: "working" },
        }),
      ];
      expect(latestAgentStateFromUiEvents(events, 1)).toBe("working");
    });

    it("ConversationReset clears the dreaming sticky flag", () => {
      const events: UiEventWire[] = [
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAA",
          createdAt: "2026-04-23T10:00:00.000Z",
          source: "system",
          eventType: "AgentDreamingStarted",
          payload: { type: "AgentDreamingStarted", agentId: "agent_1" },
        }),
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAB",
          createdAt: "2026-04-23T10:00:01.000Z",
          source: "system",
          eventType: "ConversationReset",
          payload: { type: "ConversationReset" },
        }),
        evt({
          id: "01AAAAAAAAAAAAAAAAAAAAAAAC",
          createdAt: "2026-04-23T10:00:02.000Z",
          payload: { type: "AgentStateChanged", agentId: "agent_1", newState: "working" },
        }),
      ];
      expect(latestAgentStateFromUiEvents(events, 1)).toBe("working");
    });
  });

  describe("mapUiEventWireToTranscriptEvent — dreaming row", () => {
    it("maps AgentDreamingStarted to a dreaming transcript row", () => {
      const ev = evt({
        id: "01AAAAAAAAAAAAAAAAAAAAAAAA",
        source: "system",
        eventType: "AgentDreamingStarted",
        payload: { type: "AgentDreamingStarted", agentId: "agent_1" },
      });
      const row = mapUiEventWireToTranscriptEvent(ev);
      expect(row).toEqual({
        id: "01AAAAAAAAAAAAAAAAAAAAAAAA",
        kind: "dreaming",
        createdAt: "2026-04-23T10:00:00.000Z",
        agentId: 1,
      });
    });
  });

  describe("latestErrorDetailFromUiEvents — agent scope", () => {
    const authFailed = (agentId: number) =>
      evt({
        agentId,
        payload: {
          type: "AgentStateChanged",
          agentId: String(agentId),
          newState: "errored",
          errorType: "auth_failure",
          errorMessage: "Not logged in · Please run /login",
        },
      });
    const working = (agentId: number) =>
      evt({
        agentId,
        payload: { type: "AgentStateChanged", agentId: String(agentId), newState: "working" },
      });
    const authSnapshot = {
      detail: "auth_failure",
      providerMessage: "Not logged in · Please run /login",
    };

    it("keeps an agent's error when a sibling changes state after it", () => {
      const events = [authFailed(2), working(1)];
      expect(latestErrorDetailFromUiEvents(events, 2)).toEqual(authSnapshot);
      expect(latestErrorDetailFromUiEvents(events, 1)).toBeNull();
    });

    it("does not attribute a sibling's error to another agent", () => {
      const events = [working(1), authFailed(2)];
      expect(latestErrorDetailFromUiEvents(events, 1)).toBeNull();
      expect(latestErrorDetailFromUiEvents(events, 2)).toEqual(authSnapshot);
    });

    it("clears the provider cause on a newer bare error rather than reusing credentials guidance", () => {
      const bare = evt({
        agentId: 2,
        payload: { type: "AgentStateChanged", agentId: "2", newState: "errored" },
      });
      expect(latestErrorDetailFromUiEvents([authFailed(2), bare], 2)).toBeNull();
    });

    it("does not retain a provider message when the next auth failure has no message", () => {
      const bare = evt({
        agentId: 2,
        payload: {
          type: "AgentStateChanged",
          agentId: "2",
          newState: "errored",
          errorType: "auth_failure",
        },
      });
      expect(latestErrorDetailFromUiEvents([authFailed(2), bare], 2)).toEqual({
        detail: "auth_failure",
        providerMessage: null,
      });
    });

    it("clears an agent's own provider cause on recovery without clearing its sibling", () => {
      expect(latestErrorDetailFromUiEvents([authFailed(2), working(2)], 2)).toBeNull();
      expect(latestErrorDetailFromUiEvents([authFailed(1), authFailed(2), working(2)], 1)).toEqual(
        authSnapshot,
      );
    });

    it("folds every agent when no agent is given", () => {
      expect(latestErrorDetailFromUiEvents([working(1), authFailed(2)])).toEqual(authSnapshot);
      expect(latestErrorDetailFromUiEvents([authFailed(2), working(1)])).toBeNull();
    });

    it("keeps the auth failure when the delivery it answered is confirmed", () => {
      const delivered = evt({
        agentId: 2,
        payload: {
          type: "InputSent",
          agentId: "2",
          text: "hello",
          timestamp: "2026-04-23T10:00:01.000Z",
        },
      });
      expect(latestErrorDetailFromUiEvents([authFailed(2), delivered], 2)).toEqual(authSnapshot);
    });

    it("clears on a conversation reset from any agent", () => {
      const reset = evt({ agentId: 1, source: "system", payload: { type: "ConversationReset" } });
      expect(latestErrorDetailFromUiEvents([authFailed(2), reset], 2)).toBeNull();
    });
  });

  describe("latestSpawnRetryFromUiEvents", () => {
    const retryAt = "2026-04-23T10:05:00.000Z";
    const failed = (agentId: number, at?: string) =>
      evt({
        agentId,
        payload: {
          type: "SpawnFailed",
          agentId: String(agentId),
          error: "git fetch returned 503",
          ...(at !== undefined ? { retryAt: at } : {}),
        },
      });

    it("returns the latest failure's retry instant for the agent", () => {
      expect(latestSpawnRetryFromUiEvents([failed(1, retryAt)], 1)).toBe(retryAt);
      expect(latestSpawnRetryFromUiEvents([failed(1, retryAt), failed(2)], 1)).toBe(retryAt);
      expect(latestSpawnRetryFromUiEvents([failed(1, retryAt)], 2)).toBeNull();
    });

    it("is null for a failure that scheduled nothing", () => {
      expect(latestSpawnRetryFromUiEvents([failed(1, retryAt), failed(1)], 1)).toBeNull();
    });

    it("clears when the agent spawns, changes state, or the conversation resets", () => {
      const spawned = evt({
        agentId: 1,
        payload: { type: "AgentSpawned", agentId: "1", pid: "1", worktreePath: null },
      });
      const working = evt({
        agentId: 1,
        payload: { type: "AgentStateChanged", agentId: "1", newState: "working" },
      });
      const siblingWorking = evt({
        agentId: 2,
        payload: { type: "AgentStateChanged", agentId: "2", newState: "working" },
      });
      const reset = evt({ agentId: 2, source: "system", payload: { type: "ConversationReset" } });
      expect(latestSpawnRetryFromUiEvents([failed(1, retryAt), spawned], 1)).toBeNull();
      expect(latestSpawnRetryFromUiEvents([failed(1, retryAt), working], 1)).toBeNull();
      expect(latestSpawnRetryFromUiEvents([failed(1, retryAt), siblingWorking], 1)).toBe(retryAt);
      expect(latestSpawnRetryFromUiEvents([failed(1, retryAt), reset], 1)).toBeNull();
    });
  });
});

describe("worktree-changes-fold", () => {
  type WorktreeChangedPayload = Extract<UiEventWire["payload"], { type: "WorktreeChanged" }>;

  function event(
    payload: WorktreeChangedPayload,
    createdAt = "2026-08-11T10:00:00.000Z",
  ): UiEventWire {
    return {
      id: createdAt,
      taskId: "task-1",
      agentId: 1,
      source: "runtime",
      eventType: "WorktreeChanged",
      payload,
      createdAt,
    };
  }

  const file = { path: "image.png", diff: "legacy-or-dirty-diff" };

  describe("latestWorktreeChangedFromUiEvents", () => {
    it("renders versioned uncommitted snapshots", () => {
      const current = event({
        type: "WorktreeChanged",
        agentId: "1",
        dirty: true,
        changedFiles: [file],
        uncommittedOnly: true,
      });

      expect(latestWorktreeChangedFromUiEvents([current], 1)?.changedFiles).toEqual([file]);
    });

    it("clears a current snapshot after a versioned clean event", () => {
      const dirty = event(
        {
          type: "WorktreeChanged",
          agentId: "1",
          dirty: true,
          changedFiles: [file],
          uncommittedOnly: true,
        },
        "2026-08-11T10:00:00.000Z",
      );
      const clean = event(
        {
          type: "WorktreeChanged",
          agentId: "1",
          dirty: false,
          changedFiles: [],
          uncommittedOnly: true,
        },
        "2026-08-11T10:00:01.000Z",
      );

      expect(latestWorktreeChangedFromUiEvents([dirty, clean], 1)).toBeNull();
    });
  });
});

describe("latest-feedback-request", () => {
  describe("pendingFeedbackRequests", () => {
    it("returns the request when only a FeedbackRequested event exists", () => {
      const events = [makeFeedback("f1", "How is Claude doing this session?")];
      const [out] = pendingFeedbackRequests(events);
      expect(out?.request.question).toBe("How is Claude doing this session?");
      expect(out?.request.options).toEqual([
        { key: "1", label: "Bad" },
        { key: "2", label: "Fine" },
      ]);
    });

    // Regression: real recording showed Working(None) → Idle (FeedbackRequested
    // fires) followed by a tiny screen redraw flapping the state to
    // Working(ToolCall("Bash")) → Idle while the feedback prompt was still on
    // screen. The follow-up AgentStateChanged rows used to dismiss the prompt
    // in the UI even though the runtime never re-emits FeedbackRequested.
    it("keeps the request visible across later AgentStateChanged flaps", () => {
      const events = [
        makeStateChanged("s0", "working", "2026-05-04T10:00:00.000Z"),
        makeStateChanged("s1", "idle", "2026-05-04T10:00:01.000Z"),
        makeFeedback("f1", "How is Claude doing this session?", "2026-05-04T10:00:02.000Z"),
        makeStateChanged("s2", "working", "2026-05-04T10:00:03.000Z"),
        makeStateChanged("s3", "idle", "2026-05-04T10:00:04.000Z"),
      ];
      const [out] = pendingFeedbackRequests(events);
      expect(out?.request.question).toBe("How is Claude doing this session?");
    });

    // Claude's survey is a two-step flow: answering "How is Claude doing this
    // session?" swaps in the transcript-sharing question, which the runtime emits
    // as a second, distinct FeedbackRequested. The newest one must win, so the
    // panel asks the question the agent is actually sitting on.
    it("returns the newest request when a second prompt follows the first", () => {
      const events = [
        makeFeedback("f1", "How is Claude doing this session?", "2026-05-04T10:00:00.000Z"),
        makeFeedback(
          "f2",
          "Can Anthropic look at your session transcript to help us improve Claude Code?",
          "2026-05-04T10:00:01.000Z",
          [
            { key: "y", label: "Yes" },
            { key: "n", label: "No" },
            { key: "d", label: "Don't ask again" },
          ],
        ),
      ];
      const [out] = pendingFeedbackRequests(events);
      expect(out?.request.question).toBe(
        "Can Anthropic look at your session transcript to help us improve Claude Code?",
      );
      expect(out?.request.options).toEqual([
        { key: "y", label: "Yes" },
        { key: "n", label: "No" },
        { key: "d", label: "Don't ask again" },
      ]);
      // The id is what the panel keys on — it must track the newest prompt, or
      // the panel keeps its latched "Feedback submitted" state over the new
      // question.
      expect(out?.id).toBe("f2");
    });

    it("survives delayed same-agent messages", () => {
      const events = [
        makeFeedback("f1", "How is Claude doing this session?", "2026-05-04T10:00:00.000Z"),
        makeAgentMessage("m1", "Done.", "2026-05-04T10:00:01.000Z"),
      ];
      expect(pendingFeedbackRequests(events).map((r) => r.id)).toEqual(["f1"]);
    });

    it("tracks worker and validator surveys independently across messages and follow-ups", () => {
      const events = [
        makeFeedback("w", "Rate"),
        makeFeedback("v", "Rate", undefined, undefined, 2),
        makeAgentMessage("m", "Done.", "now"),
        makeFeedback("w2", "Share?"),
      ];
      expect(pendingFeedbackRequests(events).map((r) => [r.agentId, r.id])).toEqual([
        ["2", "v"],
        ["1", "w2"],
      ]);
      for (const payload of [
        { type: "AgentExited", agentId: "1", exitCode: "0", signal: null },
        { type: "AgentSpawned", agentId: "1", pid: "44", worktreePath: null },
      ] as const) {
        expect(
          pendingFeedbackRequests([
            ...events,
            { ...makeFeedback("boundary", "Rate"), eventType: payload.type, payload },
          ]).map((r) => r.id),
        ).toEqual(["v"]);
      }
    });

    it.each(["{", "null", "{}", "[]", '[{"key":"1"}]'])(
      "suppresses only stale sibling options on invalid replacement %s",
      (options) => {
        const invalid = makeFeedback("bad", "Share?");
        if (invalid.payload.type !== "FeedbackRequested") throw new Error("Expected feedback");
        invalid.payload.options = options;
        expect(
          pendingFeedbackRequests([
            makeFeedback("w", "Rate"),
            makeFeedback("v", "Rate", undefined, undefined, 2),
            invalid,
          ]).map((r) => r.id),
        ).toEqual(["v"]);
      },
    );

    it("closes exactly the step a FeedbackResolved names, in either arrival order", () => {
      const rate = makeFeedback("w", "Rate");
      const share = makeFeedback("w2", "Share?");
      const other = makeFeedback("v", "Rate", undefined, undefined, 2);
      expect(pendingFeedbackRequests([rate, other, makeResolved("w")]).map((r) => r.id)).toEqual([
        "v",
      ]);
      // The follow-up step stays open whether its event lands before or after the
      // previous step's resolution.
      expect(pendingFeedbackRequests([rate, makeResolved("w"), share]).map((r) => r.id)).toEqual([
        "w2",
      ]);
      expect(pendingFeedbackRequests([rate, share, makeResolved("w")]).map((r) => r.id)).toEqual([
        "w2",
      ]);
      // Resolving the newer step closes the agent's survey; an older one cannot revive.
      expect(pendingFeedbackRequests([rate, share, makeResolved("w2")])).toEqual([]);
    });

    it("clears on ConversationReset", () => {
      const events = [
        makeFeedback("f1", "How is Claude doing this session?", "2026-05-04T10:00:00.000Z"),
        makeReset("r1", "2026-05-04T10:00:01.000Z"),
      ];
      expect(pendingFeedbackRequests(events)).toEqual([]);
    });

    it("returns an empty list when no FeedbackRequested has fired", () => {
      const events = [makeStateChanged("s0", "idle", "2026-05-04T10:00:00.000Z")];
      expect(pendingFeedbackRequests(events)).toEqual([]);
    });
  });

  function makeFeedback(
    id: string,
    question: string,
    createdAt = new Date().toISOString(),
    options: { key: string; label: string }[] = [
      { key: "1", label: "Bad" },
      { key: "2", label: "Fine" },
    ],
    agentId = 1,
  ): UiEventWire {
    return {
      id,
      taskId: "t",
      agentId,
      source: "runtime",
      eventType: "FeedbackRequested",
      createdAt,
      payload: {
        type: "FeedbackRequested",
        agentId: String(agentId),
        executionGeneration: 1,
        spawnIncarnationId: "11111111-1111-4111-8111-111111111111",
        question,
        options: JSON.stringify(options),
      },
    };
  }

  function makeResolved(requestEventId: string, agentId = 1): UiEventWire {
    return {
      id: "resolved-" + requestEventId,
      taskId: "t",
      agentId,
      source: "user",
      eventType: "FeedbackResolved",
      createdAt: new Date().toISOString(),
      payload: { type: "FeedbackResolved", agentId: String(agentId), requestEventId },
    };
  }

  function makeStateChanged(id: string, newState: string, createdAt: string): UiEventWire {
    return {
      id,
      taskId: "t",
      agentId: 1,
      source: "runtime",
      eventType: "AgentStateChanged",
      createdAt,
      payload: {
        type: "AgentStateChanged",
        agentId: "1",
        newState,
      },
    };
  }

  function makeAgentMessage(id: string, text: string, createdAt: string): UiEventWire {
    return {
      id,
      taskId: "t",
      agentId: 1,
      source: "runtime",
      eventType: "AgentMessage",
      createdAt,
      payload: {
        type: "AgentMessage",
        agentId: "1",
        text,
        responseId: "r1",
      },
    };
  }

  function makeReset(id: string, createdAt: string): UiEventWire {
    return {
      id,
      taskId: "t",
      agentId: 1,
      source: "user",
      eventType: "ConversationReset",
      createdAt,
      payload: { type: "ConversationReset" },
    };
  }
});
