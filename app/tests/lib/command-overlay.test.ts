import { describe, expect, it, vi } from "vitest";
import { type AgentCommandEvidence, type CommandSurface } from "@/lib/command-contract";
import { CommandOverlayStore, chatCommandHasEvidence } from "@/lib/command-overlay";
import { entry, outcome } from "../helpers/client-commands";
import { CommandDraftStore } from "@/lib/command-drafts";
import { composerSendErrorMessage, mergeRestoredDraft } from "@/lib/composer-draft";

describe("command-overlay", () => {
  const slices = ["question", "plan", "result", "task"] as const;
  const agentEvidence: AgentCommandEvidence = {
    attemptId: "attempt-new",
    state: "live",
    incarnationId: "incarnation-new",
    currentIncarnationId: "incarnation-new",
    agentLive: true,
  };

  describe("command overlay confirmation", () => {
    it.each(slices)("retains %s evidence received before the outcome", (surface) => {
      const settled = vi.fn();
      const store = new CommandOverlayStore(settled);
      store.put(entry({ surface }));
      store.observeSlice({ taskId: "task-1", surface, viewVersion: 5 });
      expect(store.get("command-1")?.state).toBe("queued");
      store.accept("command-1", outcome(), 100);
      expect(store.getSnapshot()).toEqual([]);
      expect(settled).toHaveBeenCalledOnce();
    });

    it.each(slices)(
      "keeps %s pending after the outcome until its own slice catches up",
      (surface) => {
        const store = new CommandOverlayStore();
        store.put(entry({ surface }));
        store.accept("command-1", outcome(), 100);
        expect(store.get("command-1")?.state).toBe("accepted");
        store.observeSlice({ taskId: "task-1", surface, viewVersion: 4 });
        store.observeSlice({ taskId: "unrelated-task", surface, viewVersion: 99 });
        store.observeSlice({
          taskId: "task-1",
          surface: surface === "plan" ? "result" : "plan",
          viewVersion: 99,
        });
        expect(store.get("command-1")).toBeDefined();
        // A refreshed slice confirms the command even if its invalidation frame is lost.
        store.observeSlice({ taskId: "task-1", surface, viewVersion: 5 });
        expect(store.get("command-1")).toBeUndefined();
      },
    );

    it.each(slices)(
      "requires a post-outcome network read for replayed %s with no version",
      (surface) => {
        const store = new CommandOverlayStore();
        store.observeSlice({ taskId: "task-1", surface, viewVersion: 100, refetchStartedAt: 99 });
        store.put(entry({ surface }));
        store.accept("command-1", outcome({ replayed: true, committedVersion: null }), 100);
        store.observeSlice({ taskId: "task-1", surface, viewVersion: 100, refetchStartedAt: 100 });
        expect(store.get("command-1")).toBeDefined();
        store.observeSlice({ taskId: "task-1", surface, viewVersion: 100, refetchStartedAt: 101 });
        expect(store.get("command-1")).toBeUndefined();
      },
    );

    it("confirms execution commands from canonical task versions, not transcript correlation", () => {
      const store = new CommandOverlayStore();
      store.put(entry({ surface: "task", kind: "resumeTask", ownerRef: "execution:task-1" }));
      store.accept(
        "command-1",
        outcome({ kind: "resumeTask", eventId: "resume-event", committedVersion: 5 }),
        100,
      );
      store.observeChat({
        taskId: "task-1",
        eventIds: ["resume-event"],
        commandIds: ["command-1"],
      });
      expect(store.get("command-1")?.state).toBe("accepted");
      store.observeSlice({ taskId: "task-1", surface: "task", viewVersion: 5 });
      expect(store.get("command-1")).toBeUndefined();
    });

    it("ignores lower-version slice responses, including later read timestamps", () => {
      const store = new CommandOverlayStore();
      store.observeSlice({
        taskId: "task-1",
        surface: "plan",
        viewVersion: 8,
        refetchStartedAt: 90,
      });
      store.put(entry());
      store.accept("command-1", outcome({ committedVersion: null, replayed: true }), 100);
      store.observeSlice({
        taskId: "task-1",
        surface: "plan",
        viewVersion: 7,
        refetchStartedAt: 101,
      });
      expect(store.get("command-1")).toBeDefined();
      store.observeSlice({
        taskId: "task-1",
        surface: "plan",
        viewVersion: 8,
        refetchStartedAt: 102,
      });
      expect(store.get("command-1")).toBeUndefined();
    });

    it.each(["before", "after"])(
      "clears chat by correlated commandId %s the outcome",
      (ordering) => {
        const settled = vi.fn();
        const store = new CommandOverlayStore(settled);
        store.put(entry({ surface: "chat", kind: "sendCoordinatorInput" }));
        if (ordering === "after") store.accept("command-1", outcome(), 100);
        store.observeChat({ taskId: "task-1", eventIds: [], commandIds: ["command-1"] });
        store.accept("command-1", outcome(), 100);
        expect(store.getSnapshot()).toEqual([]);
        expect(settled).toHaveBeenCalledOnce();
      },
    );

    it.each(["before", "after"])(
      "clears chat by outcome eventId with evidence %s the outcome",
      (ordering) => {
        const store = new CommandOverlayStore();
        store.put(entry({ surface: "chat" }));
        if (ordering === "after") store.accept("command-1", outcome({ eventId: "event-2" }), 100);
        store.observeChat({ taskId: "task-1", eventIds: ["event-2"], commandIds: [] });
        if (ordering === "before") store.accept("command-1", outcome({ eventId: "event-2" }), 100);
        expect(store.getSnapshot()).toEqual([]);
      },
    );

    it.each(["event-2", "event-3"])("clears a floored chat event at or below %s", (floor) => {
      const store = new CommandOverlayStore();
      store.put(entry({ surface: "chat" }));
      store.observeChat({
        taskId: "task-1",
        eventIds: [],
        commandIds: [],
        eventsVisibleAfterId: floor,
      });
      store.accept("command-1", outcome({ eventId: "event-2" }), 100);
      expect(store.getSnapshot()).toEqual([]);
    });

    it("keeps chat for unrelated events, wrong tasks and a floor before its event", () => {
      const store = new CommandOverlayStore();
      store.put(entry({ surface: "chat" }));
      store.accept("command-1", outcome({ eventId: "event-2" }), 100);
      store.observeChat({ taskId: "other", eventIds: ["event-2"], commandIds: ["command-1"] });
      store.observeChat({
        taskId: "task-1",
        eventIds: ["event-1"],
        commandIds: ["other"],
        eventsVisibleAfterId: "event-1",
      });
      expect(store.get("command-1")).toBeDefined();
      // Catch-up pages can arrive out of order; evidence accumulates.
      store.observeChat({ taskId: "task-1", eventIds: ["event-2"], commandIds: [] });
      expect(store.getSnapshot()).toEqual([]);
    });

    it("keeps event-settled local rows visible for an event floor without command correlation", () => {
      const local = entry({
        surface: "chat",
        outcome: outcome({ settleBy: "event", eventId: "event-1" }),
      });
      expect(
        chatCommandHasEvidence(local, {
          taskId: "task-1",
          eventIds: ["event-1"],
          commandIds: [],
          eventsVisibleAfterId: "event-2",
        }),
      ).toBe(false);
      expect(
        chatCommandHasEvidence(local, {
          taskId: "task-1",
          eventIds: [],
          commandIds: ["command-1"],
        }),
      ).toBe(true);
    });

    it.each(slices)("settles drawn %s commands only by commandId", (surface) => {
      const store = new CommandOverlayStore();
      store.put(entry({ surface }));
      store.accept("command-1", outcome({ settleBy: "event", eventId: "event-1" }), 100);
      store.observeSlice({ taskId: "task-1", surface, viewVersion: 99 });
      store.observeChat({
        taskId: "task-1",
        eventIds: ["event-1"],
        commandIds: [],
        eventsVisibleAfterId: "event-2",
      });
      expect(store.get("command-1")).toBeDefined();
      store.observeChat({ taskId: "task-1", eventIds: [], commandIds: ["command-1"] });
      expect(store.getSnapshot()).toEqual([]);
    });

    it.each(slices.filter((surface) => surface !== "result"))(
      "retains drawn %s evidence before its outcome",
      (surface) => {
        const store = new CommandOverlayStore();
        store.put(entry({ surface }));
        store.observeChat({ taskId: "task-1", eventIds: [], commandIds: ["command-1"] });
        expect(store.getSnapshot()).toEqual([]);
      },
    );

    it("holds a drawn Result decision until a Result slice read after its outcome", () => {
      const store = new CommandOverlayStore();
      store.put(entry({ surface: "result" }));
      // The event outruns both the RPC and the slice that shows `mergePending`.
      store.observeChat({ taskId: "task-1", eventIds: [], commandIds: ["command-1"] });
      expect(store.get("command-1")).toBeDefined();
      store.accept(
        "command-1",
        outcome({ settleBy: "event", eventId: "event-1", committedVersion: null }),
        100,
      );
      store.observeSlice({
        taskId: "task-1",
        surface: "result",
        viewVersion: 9,
        refetchStartedAt: 99,
      });
      expect(store.get("command-1")).toBeDefined();
      store.observeSlice({
        taskId: "task-1",
        surface: "result",
        viewVersion: 9,
        refetchStartedAt: 101,
      });
      expect(store.getSnapshot()).toEqual([]);
    });

    it.each([undefined, "slice"] as const)("uses slice fallback for settleBy %s", (settleBy) => {
      const store = new CommandOverlayStore();
      store.put(entry());
      store.accept("command-1", outcome({ settleBy, eventId: "hidden-1" }), 100);
      store.observeChat({ taskId: "task-1", eventIds: ["hidden-1"], commandIds: ["command-1"] });
      expect(store.get("command-1")).toBeDefined();
      store.observeSlice({ taskId: "task-1", surface: "plan", viewVersion: 5 });
      expect(store.getSnapshot()).toEqual([]);
    });

    it.each(["pending", "converted", "live"] as const)(
      "does not confirm %s evidence without exact live incarnation",
      (state) => {
        const store = new CommandOverlayStore();
        store.put(entry({ surface: "agent", kind: "respawnAgent" }));
        store.accept("command-1", outcome({ attemptId: "attempt-new" }), 100);
        store.observeAttempt({
          ...agentEvidence,
          attemptId: "attempt-old",
          state: "failed",
          reason: "old failure",
        });
        store.observeAttempt({ ...agentEvidence, state, currentIncarnationId: "incarnation-old" });
        expect(store.get("command-1")).toBeDefined();
        store.observeAttempt(agentEvidence);
        expect(store.getSnapshot()).toEqual([]);
      },
    );

    it("requires both outcome and exact live evidence for a start", () => {
      const store = new CommandOverlayStore();
      store.put(entry({ surface: "agent", kind: "startTask" }));
      store.observeAttempt(agentEvidence);
      expect(store.get("command-1")).toBeDefined();
      store.accept("command-1", outcome({ attemptId: "attempt-new" }), 100);
      expect(store.getSnapshot()).toEqual([]);
    });

    it.each(["failed", "dead"] as const)(
      "settles the new respawn's %s attempt with an error",
      (state) => {
        const settled = vi.fn();
        const store = new CommandOverlayStore(settled);
        const pending = entry({ surface: "agent", kind: "respawnAgent" });
        store.put(pending);
        store.accept("command-1", outcome({ attemptId: "attempt-new" }), 100);
        store.observeAttempt({
          ...agentEvidence,
          state,
          agentLive: false,
          reason: "spawn refused",
        });
        expect(store.getSnapshot()).toEqual([]);
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({ commandId: "command-1" }),
          "spawn refused",
        );
      },
    );

    it.each([
      { kind: "startTask", agentLive: false, currentIncarnationId: "incarnation-new" },
      { kind: "startTask", agentLive: true, currentIncarnationId: "replacement" },
      { kind: "respawnAgent", agentLive: true, currentIncarnationId: "replacement" },
    ] as const)(
      "settles $kind without error when its started process ended (agentLive=$agentLive)",
      ({ kind, agentLive, currentIncarnationId }) => {
        const settled = vi.fn();
        const store = new CommandOverlayStore(settled);
        store.put(entry({ surface: "agent", kind }));
        store.accept("command-1", outcome({ attemptId: "attempt-new" }), 100);
        store.observeAttempt({ ...agentEvidence, state: "ended", agentLive, currentIncarnationId });
        expect(store.getSnapshot()).toEqual([]);
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({ commandId: "command-1" }),
          undefined,
        );
      },
    );

    it.each(["stopAgent"] as const)("settles %s only when its exact process is absent", (kind) => {
      const settled = vi.fn();
      const store = new CommandOverlayStore(settled);
      store.put(entry({ surface: "agent", kind }));
      store.accept("command-1", outcome({ attemptId: "attempt-new" }), 100);
      store.observeAttempt({ ...agentEvidence, state: "dead" });
      expect(store.get("command-1")).toBeDefined();
      store.observeAttempt({
        ...agentEvidence,
        state: "dead",
        currentIncarnationId: "replacement",
      });
      expect(store.getSnapshot()).toEqual([]);
      expect(settled).toHaveBeenCalledWith(expect.anything(), undefined);
    });

    it("settles a stop on dead evidence with no live process and errors on failed stop", () => {
      const settled = vi.fn();
      const store = new CommandOverlayStore(settled);
      store.put(entry({ surface: "agent", kind: "stopAgent" }));
      store.accept("command-1", outcome({ attemptId: "attempt-new" }), 100);
      store.observeAttempt({ ...agentEvidence, state: "dead", agentLive: false });
      expect(settled).toHaveBeenLastCalledWith(expect.anything(), undefined);
      store.put(entry({ commandId: "command-2", surface: "agent", kind: "stopAgent" }));
      store.accept("command-2", outcome({ commandId: "command-2", attemptId: "failed-stop" }), 100);
      store.observeAttempt({
        ...agentEvidence,
        attemptId: "failed-stop",
        state: "failed",
        reason: "cannot stop",
      });
      expect(settled).toHaveBeenLastCalledWith(expect.anything(), "cannot stop");
    });

    it("reset removes entries and evidence without reporting a server settlement", () => {
      const settled = vi.fn();
      const store = new CommandOverlayStore(settled);
      const notified = vi.fn();
      const unsubscribe = store.subscribe(notified);
      store.observeSlice({ taskId: "task-1", surface: "plan", viewVersion: 10 });
      store.put(entry({ commandId: "before-reset", surface: "chat" }));
      store.reset();
      store.put(entry());
      store.accept("command-1", outcome(), 100);
      expect(store.get("command-1")).toBeDefined();
      expect(settled).not.toHaveBeenCalled();
      unsubscribe();
      const calls = notified.mock.calls.length;
      store.remove("command-1");
      expect(notified).toHaveBeenCalledTimes(calls);
    });

    it("filters and orders the exact surface owner with stable snapshots between changes", () => {
      const store = new CommandOverlayStore();
      const empty = store.getSnapshot();
      expect(store.getSnapshot()).toBe(empty);
      for (const [surface, createdAt] of [
        ["plan", 3],
        ["chat", 1],
        ["result", 2],
      ] as [CommandSurface, number][]) {
        store.put(entry({ commandId: surface, surface, createdAt }));
      }
      expect(store.getSnapshot().map((row) => row.commandId)).toEqual(["chat", "result", "plan"]);
      expect(store.forSurface("plan", "plan-1").map((row) => row.commandId)).toEqual(["plan"]);
      expect(store.forSurface("plan", "other-owner")).toEqual([]);
    });
  });
});

describe("command-drafts", () => {
  describe("command drafts", () => {
    it("captures full source state and restores from the persisted row in a new store", () => {
      const store = new CommandDraftStore();
      const owner = "question:task-1:4";
      store.set(owner, "chosen", [[0, { number: 2, label: "Yes" }]]);
      store.set(owner, "multiChosen", [[1, [2, 3]]]);
      store.set(owner, "freeTexts", [[0, "typed now"]]);
      store.set(owner, "activeTab", 1);
      store.set(owner, "dismissMessage", "later");
      const snapshot = store.capture(owner, "command-1", { questionText: "When?" });
      const reloaded = new CommandDraftStore();
      let reopened = false;
      reloaded.mountHost(owner, () => {
        reopened = true;
      });
      reloaded.restore(snapshot);
      expect(reopened).toBe(true);
      expect(reloaded.get(owner)).toEqual({ ...store.get(owner), questionText: "When?" });
    });

    it("restores a drawer command without reopening the inline host", () => {
      const store = new CommandDraftStore();
      store.set("plan:1", "rejectFeedback", "keep this feedback");
      const captured = store.capture("plan:1", "command-1");
      const reloaded = new CommandDraftStore();
      let inlineReopens = 0;
      reloaded.mountHost("plan:1", () => {
        inlineReopens += 1;
      });
      reloaded.restore({
        ...captured,
        reopen: { kind: "plan", taskId: "task-1", planId: "1" },
      });
      expect(inlineReopens).toBe(0);
      expect(reloaded.get("plan:1").rejectFeedback).toBe("keep this feedback");
    });

    it("settles only captured fields and retains prose written for the next command", () => {
      const store = new CommandDraftStore();
      store.set("plan:1", "rejectFeedback", "first");
      store.set("plan:1", "comments", [{ quote: "one", body: "comment" }]);
      const first = store.capture("plan:1", "first");
      store.set("plan:1", "rejectFeedback", "second");
      store.set("result:1:1", "feedback", "another owner");
      store.settle("first", first);
      expect(store.get("plan:1")).toEqual({ rejectFeedback: "second" });
      expect(store.get("result:1:1")).toEqual({ feedback: "another owner" });
    });

    it("merges refused prose with fresh typing and clears all owners on auth reset", () => {
      const store = new CommandDraftStore();
      store.set("chat:task-1", "text", "failed");
      const snapshot = store.capture("chat:task-1", "command-1");
      store.set("chat:task-1", "text", "current");
      store.restore(snapshot);
      expect(store.get("chat:task-1").text).toBe("failed\n\ncurrent");
      store.reset();
      expect(store.get("chat:task-1")).toEqual({});
    });
  });
});

describe("composer-draft", () => {
  describe("mergeRestoredDraft", () => {
    it("restores the failed text verbatim into an empty composer", () => {
      expect(mergeRestoredDraft("ship it", "")).toBe("ship it");
    });

    it("treats a whitespace-only composer as empty", () => {
      expect(mergeRestoredDraft("ship it", "\n  \n")).toBe("ship it");
    });

    it("keeps text typed while the send was in flight, failed message first", () => {
      expect(mergeRestoredDraft("first", "second")).toBe("first\n\nsecond");
    });

    it("does not duplicate a message that is already in the composer", () => {
      expect(mergeRestoredDraft("first", "first\n\nsecond")).toBe("first\n\nsecond");
      expect(mergeRestoredDraft("first", "first")).toBe("first");
    });

    it("is a no-op when there is nothing to restore", () => {
      expect(mergeRestoredDraft("", "typed")).toBe("typed");
    });

    it("never inserts anything but the two drafts", () => {
      // Guards the one thing this must never do: put error copy in the composer.
      expect(mergeRestoredDraft("a", "b")).toBe("a\n\nb");
    });
  });

  describe("composerSendErrorMessage", () => {
    it("names a fetch-level failure and says where the message went", () => {
      for (const message of [
        "Failed to fetch",
        "NetworkError when attempting to fetch resource.",
        "Load failed",
        "network request failed",
      ]) {
        expect(composerSendErrorMessage(new TypeError(message))).toBe(
          "Network error — message not sent. It's back in the composer, try again.",
        );
      }
    });

    it("falls back to the network copy when the error carries no message", () => {
      expect(composerSendErrorMessage(new Error(""))).toContain("Network error");
      expect(composerSendErrorMessage(null)).toContain("Network error");
    });

    it("keeps a server error's own message and adds the reassurance", () => {
      expect(composerSendErrorMessage(new Error("Agent is not running"))).toBe(
        "Agent is not running — your message is back in the composer.",
      );
    });

    it("accepts a plain string error", () => {
      expect(composerSendErrorMessage("Task is archived")).toBe(
        "Task is archived — your message is back in the composer.",
      );
    });
  });
});
