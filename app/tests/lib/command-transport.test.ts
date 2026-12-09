import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type CommandOverlayEntry } from "@/lib/command-contract";
import { CommandOutbox, type CommandTransport } from "@/lib/command-outbox";
import { CommandOverlayStore, commandOverlay } from "@/lib/command-overlay";
import { command, commandStorage, entry, outcome, deferred } from "../helpers/client-commands";
import { mountCommandReconciliation, type CommandEvidence } from "@/lib/command-reconciliation";
import { resetClientCacheGeneration } from "@/lib/client-cache/generation";

describe("command-refusal-notification", () => {
  const boxes: CommandOutbox[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    for (const box of boxes.splice(0)) box.stop();
    vi.useRealTimers();
  });

  describe("command refusal notification", () => {
    it.each(["sendCoordinatorInput"] as const)(
      "keeps a refused %s as a failed chat row without a refusal notification",
      async (kind) => {
        const { storage, rows } = commandStorage();
        const overlay = new CommandOverlayStore();
        const notifyError = vi.fn();
        const send = vi.fn<CommandTransport["send"]>(() =>
          Promise.reject(new Error("Nothing to validate")),
        );
        const box = new CommandOutbox({
          userId: "user-1",
          storage,
          overlay,
          notifyError,
          transport: {
            send,
            lookup: () => Promise.resolve(null),
            failure: (error) => ({ message: error.message, refused: true }),
          },
          lock: async (_name, work) => work(),
        });
        boxes.push(box);
        await box.enqueue(
          command({
            kind,
            surface: "chat",
            ownerRef: "task-1",
            payload: { text: "@validator review" },
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(notifyError).not.toHaveBeenCalled();
        expect(overlay.getSnapshot()).toEqual([
          expect.objectContaining({ kind, state: "refused", error: "Nothing to validate" }),
        ]);
        expect([...rows.values()]).toEqual([
          expect.objectContaining({ kind, state: "refused", error: "Nothing to validate" }),
        ]);
      },
    );

    it("reports a refused non-chat command once and discards it", async () => {
      const { storage, rows } = commandStorage();
      const overlay = new CommandOverlayStore();
      const notifyError = vi.fn();
      const box = new CommandOutbox({
        userId: "user-1",
        storage,
        overlay,
        notifyError,
        transport: {
          send: () => Promise.reject(new Error("Plan changed")),
          lookup: () => Promise.resolve(null),
          failure: (error) => ({ message: error.message, refused: true }),
        },
        lock: async (_name, work) => work(),
      });
      boxes.push(box);
      await box.enqueue(command());
      await vi.advanceTimersByTimeAsync(0);
      expect(notifyError).toHaveBeenCalledExactlyOnceWith("Plan changed");
      expect(overlay.getSnapshot()).toEqual([]);
      expect(rows.size).toBe(0);
    });
  });
});

describe("command-reconciliation", () => {
  const cleanups: (() => void)[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    commandOverlay.reset();
  });
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    commandOverlay.reset();
    vi.useRealTimers();
  });

  function mount(store = new CommandOverlayStore()) {
    const refetch = vi.fn<() => Promise<CommandEvidence | CommandEvidence[] | undefined>>(() =>
      Promise.resolve(undefined),
    );
    const healEntity = vi.fn(() => Promise.resolve());
    const unmount = mountCommandReconciliation("plan-1", { refetch, healEntity }, store);
    cleanups.push(unmount);
    return { store, refetch, healEntity, unmount };
  }
  function accept(store: CommandOverlayStore) {
    store.put(entry());
    store.accept("command-1", outcome(), Date.now());
  }

  describe("mounted command reconciliation", () => {
    it("polls at 1, 2, 4, 8, 16 seconds then every 30 and heals after the first behind read", async () => {
      const { store, refetch, healEntity } = mount();
      store.put(entry());
      await vi.advanceTimersByTimeAsync(30_000);
      expect(refetch).not.toHaveBeenCalled();
      store.accept("command-1", outcome(), Date.now());
      for (const [index, delay] of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(refetch).toHaveBeenCalledTimes(index);
        await vi.advanceTimersByTimeAsync(1);
        expect(refetch).toHaveBeenCalledTimes(index + 1);
        expect(healEntity).toHaveBeenCalledTimes(1);
      }
      expect(refetch).toHaveBeenLastCalledWith(
        expect.objectContaining({ commandId: "command-1" }),
        Date.now(),
      );
    });

    it("settles on refreshed slice evidence without healing or scheduling another read", async () => {
      const { store, refetch, healEntity } = mount();
      refetch.mockResolvedValue({ taskId: "task-1", surface: "plan", viewVersion: 5 });
      accept(store);
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.getSnapshot()).toEqual([]);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(refetch).toHaveBeenCalledOnce();
      expect(healEntity).not.toHaveBeenCalled();
    });

    it("uses the actual network-read start to settle null-version replay", async () => {
      const store = new CommandOverlayStore();
      const refetch = vi.fn((_entry: CommandOverlayEntry, startedAt: number) =>
        Promise.resolve({
          taskId: "task-1",
          surface: "plan" as const,
          viewVersion: 5,
          refetchStartedAt: startedAt,
        }),
      );
      const healEntity = vi.fn(() => Promise.resolve());
      cleanups.push(mountCommandReconciliation("plan-1", { refetch, healEntity }, store));
      store.put(entry());
      store.accept("command-1", outcome({ replayed: true, committedVersion: null }), Date.now());
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.getSnapshot()).toEqual([]);
      expect(healEntity).not.toHaveBeenCalled();
    });

    it.each(["unmount", "auth-reset", "settlement"])(
      "stops scheduled polling on %s",
      async (reason) => {
        const { store, refetch, unmount } = mount(commandOverlay);
        accept(store);
        if (reason === "unmount") unmount();
        else if (reason === "auth-reset") resetClientCacheGeneration();
        else store.observeSlice({ taskId: "task-1", surface: "plan", viewVersion: 5 });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(refetch).not.toHaveBeenCalled();
      },
    );

    it.each(["unmount", "auth-reset"])(
      "ignores an in-flight read completed after %s",
      async (reason) => {
        const { store, refetch, healEntity, unmount } = mount(commandOverlay);
        const held = deferred<CommandEvidence>();
        refetch.mockReturnValue(held.promise);
        accept(store);
        await vi.advanceTimersByTimeAsync(1000);
        if (reason === "unmount") unmount();
        else resetClientCacheGeneration();
        held.resolve({ taskId: "task-1", surface: "plan", viewVersion: 4 });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(refetch).toHaveBeenCalledOnce();
        expect(healEntity).not.toHaveBeenCalled();
      },
    );

    it("does not overlap held reads and retries rejected reads", async () => {
      const { store, refetch, healEntity } = mount();
      const held = deferred<undefined>();
      refetch.mockReturnValueOnce(held.promise).mockRejectedValueOnce(new Error("offline"));
      accept(store);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(refetch).toHaveBeenCalledOnce();
      held.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(refetch).toHaveBeenCalledTimes(2);
      expect(healEntity).toHaveBeenCalledOnce();
    });

    it("applies arrays of chat and attempt evidence and excludes unmounted owners", async () => {
      const { store, refetch, healEntity } = mount();
      store.put(entry({ surface: "chat" }));
      store.accept("command-1", outcome({ eventId: "event-1" }), Date.now());
      store.put(entry({ commandId: "command-2", surface: "agent", kind: "respawnAgent" }));
      store.accept(
        "command-2",
        outcome({ commandId: "command-2", attemptId: "attempt-1" }),
        Date.now(),
      );
      store.put(entry({ commandId: "other-owner", ownerRef: "other" }));
      store.accept("other-owner", outcome({ commandId: "other-owner" }), Date.now());
      refetch.mockResolvedValue([
        { taskId: "task-1", eventIds: ["event-1"], commandIds: [] },
        {
          attemptId: "attempt-1",
          state: "live",
          incarnationId: "incarnation",
          currentIncarnationId: "incarnation",
          agentLive: true,
        },
      ]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.getSnapshot().map((row) => row.commandId)).toEqual(["other-owner"]);
      expect(healEntity).not.toHaveBeenCalled();
    });
  });
});

describe("task command transport", () => {
  it.each([false, true])(
    "sends coordinator input with preparation=%s and forwards the deadline",
    async (prepare) => {
      const calls: { path: string; input: object | undefined; signal: AbortSignal | undefined }[] =
        [];
      const { createTRPCClient } = await import("@trpc/client");
      const { observable } = await import("@trpc/server/observable");
      const { createCommandTransport } = await import("@/lib/command-transport");
      const client = createTRPCClient<import("@/server/trpc/router").AppRouter>({
        links: [
          () =>
            ({ op }) =>
              observable((observer) => {
                calls.push({
                  path: op.path,
                  input: typeof op.input === "object" && op.input !== null ? op.input : undefined,
                  signal: op.signal ?? undefined,
                });
                observer.next({
                  result: {
                    data:
                      op.type === "query"
                        ? { outcomes: [null] }
                        : { commandOutcome: outcome({ kind: "sendCoordinatorInput" }) },
                  },
                });
                observer.complete();
              }),
        ],
      });
      const row = entry({
        kind: "sendCoordinatorInput",
        payload: { taskId: "task-1", text: "hello", commandId: "command-1" },
        preparation: prepare ? { taskId: "task-1", commandId: "start-1" } : undefined,
      });
      const signal = new AbortController().signal;
      const transport = createCommandTransport(client);
      expect(await transport.lookup(row, signal)).toBeNull();
      expect(await transport.send(row, signal)).toMatchObject({ kind: "sendCoordinatorInput" });
      expect(calls.map((call) => call.path)).toEqual([
        "task.commandOutcomes",
        ...(prepare ? ["task.spawnCoordinator"] : []),
        "task.sendCoordinatorInput",
      ]);
      expect(calls[0]?.input).toMatchObject({ projectId: "project-1", taskId: "task-1" });
      expect(calls.every((call) => call.signal === signal)).toBe(true);
      expect(calls.at(-1)?.input).toEqual(row.payload);
    },
  );
});
