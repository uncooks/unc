import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EffectCallback } from "react";
import type { CommandOverlayEntry } from "@/lib/command-contract";

const hooks = vi.hoisted(() => ({
  effects: [] as EffectCallback[],
  external: vi.fn<
    (
      subscribe: (listener: () => void) => () => void,
      snapshot: () => readonly CommandOverlayEntry[],
      serverSnapshot: () => readonly CommandOverlayEntry[],
    ) => readonly CommandOverlayEntry[]
  >((_subscribe, snapshot) => snapshot()),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: hooks.external,
  useMemo: <T>(read: () => T) => read(),
  useEffect: (effect: EffectCallback) => {
    hooks.effects.push(effect);
  },
}));

import {
  useCommandOverlay,
  useChatCommandOverlay,
  useQuestionCommandOverlay,
  usePlanCommandOverlay,
  useTaskCommandOverlay,
  unknownStartCommandIds,
} from "@/hooks/use-command-overlay";
import { commandOverlay } from "@/lib/command-overlay";
import { CommandOutbox, commandFailure } from "@/lib/command-outbox";
import { command, commandStorage, deferred, entry, outcome } from "../helpers/client-commands";
import { must } from "../helpers/assert";

let box: CommandOutbox;
beforeEach(() => {
  commandOverlay.reset();
  hooks.external.mockClear();
  hooks.effects.length = 0;
  box = new CommandOutbox({
    userId: "user-1",
    storage: commandStorage().storage,
    transport: {
      send: vi.fn(() => Promise.resolve(outcome())),
      lookup: vi.fn(() => Promise.resolve(null)),
      failure: commandFailure,
    },
  });
});
afterEach(() => {
  box.stop();
  commandOverlay.reset();
});

// This exercises the hook's external-store contract. Browser coverage measures React commits.
describe("command surface hook snapshots", () => {
  it.each([
    ["chat", useChatCommandOverlay],
    ["question", useQuestionCommandOverlay],
    ["plan", usePlanCommandOverlay],
    ["agent", (owner: string) => useCommandOverlay("agent", owner)],
  ] as const)(
    "exposes saved %s commands through the subscribed snapshot",
    async (surface, useOverlay) => {
      expect(useOverlay("owner")).toEqual([]);
      const [subscribe, snapshot, serverSnapshot] = must(
        hooks.external.mock.calls[0],
        "external-store hook missing",
      );
      expect(snapshot).toBe(commandOverlay.getSnapshot);
      expect(serverSnapshot()).toEqual([]);
      const observed: (readonly CommandOverlayEntry[])[] = [];
      const unsubscribe = subscribe(() => {
        observed.push(snapshot());
      });
      const hash = deferred<string>();
      const saved = box.enqueue(command({ surface, ownerRef: "owner", requestHash: hash.promise }));
      expect(observed).toHaveLength(0);
      expect(snapshot()).toEqual([]);
      hash.resolve("hash-1");
      expect(await saved).toEqual({ ok: true, id: "command-1" });
      expect(observed[0]).toEqual([
        expect.objectContaining({
          commandId: "command-1",
          surface,
          state: "queued",
          requestHash: "hash-1",
        }),
      ]);
      expect(useOverlay("owner")).toEqual(snapshot());
      expect(useOverlay("other-owner")).toEqual([]);
      expect(useCommandOverlay(surface === "chat" ? "plan" : "chat", "owner")).toEqual([]);
      unsubscribe();
      hash.resolve("hash-1");
    },
  );
});

describe("task Result overlay", () => {
  it("subscribes to task Results and reconciles unrendered owners", async () => {
    vi.useFakeTimers();
    const reconciliation = {
      refetch: vi.fn(() => Promise.resolve(undefined)),
      healEntity: vi.fn(() => Promise.resolve()),
    };
    let unsubscribe: (() => void) | undefined;
    let cleanup: (() => void) | undefined;
    try {
      expect(useTaskCommandOverlay("result", "task-1", reconciliation)).toEqual([]);
      const [subscribe, snapshot, serverSnapshot] = must(
        hooks.external.mock.calls[0],
        "external-store hook missing",
      );
      expect(snapshot).toBe(commandOverlay.getSnapshot);
      expect(serverSnapshot()).toEqual([]);
      const observed = vi.fn();
      unsubscribe = subscribe(observed);
      expect(
        await box.enqueue(
          command({
            commandId: "other-task",
            surface: "result",
            taskId: "task-2",
            ownerRef: "result-other",
          }),
        ),
      ).toEqual({ ok: true, id: "other-task" });
      expect(
        await box.enqueue(
          command({
            commandId: "command-1",
            surface: "result",
            ownerRef: "result-fallback",
          }),
        ),
      ).toEqual({ ok: true, id: "command-1" });
      expect(
        await box.enqueue(
          command({
            commandId: "rendered",
            surface: "result",
            ownerRef: "result-rendered",
          }),
        ),
      ).toEqual({ ok: true, id: "rendered" });
      expect(observed).toHaveBeenCalled();
      expect(
        useTaskCommandOverlay("result", "task-1", reconciliation, "result-rendered").map(
          (row) => row.commandId,
        ),
      ).toEqual(["command-1", "rendered"]);
      const release = hooks.effects.at(-1)?.();
      if (typeof release === "function") cleanup = release;
      for (const id of ["other-task", "command-1", "rendered"]) {
        commandOverlay.accept(id, outcome({ commandId: id }), Date.now());
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reconciliation.refetch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ commandId: "command-1" }),
        expect.any(Number),
      );
    } finally {
      cleanup?.();
      unsubscribe?.();
      vi.useRealTimers();
    }
  });
});

describe("unknownStartCommandIds", () => {
  const start = (commandId: string, overrides: Partial<CommandOverlayEntry> = {}) =>
    entry({
      commandId,
      kind: "startTask",
      surface: "agent",
      ownerRef: "start:task-1",
      state: "unknown",
      attempts: 1,
      hadUnknownAttempt: true,
      ...overrides,
    });

  it("selects the task's start whose outcome is unknown, retrying or resending", () => {
    expect(
      unknownStartCommandIds(
        [start("retrying"), start("resending", { state: "sending", attempts: 2 })],
        "task-1",
      ),
    ).toEqual(["retrying", "resending"]);
  });

  it("leaves other tasks, other owners, first attempts and accepted starts", () => {
    expect(
      unknownStartCommandIds(
        [
          start("other-task", { taskId: "task-2", ownerRef: "start:task-2" }),
          start("agent-owner", { kind: "respawnAgent", ownerRef: "agent:7" }),
          start("first-attempt", { state: "sending", hadUnknownAttempt: undefined }),
          start("queued", { state: "queued", attempts: 0, hadUnknownAttempt: undefined }),
          start("accepted", { state: "accepted" }),
        ],
        "task-1",
      ),
    ).toEqual([]);
  });
});
