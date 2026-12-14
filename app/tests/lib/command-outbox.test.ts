import { pendingPlanDecision, PlanDecisionStatusStore } from "@/lib/plan-decision-status";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientCommandOutcome, CommandRow } from "@/lib/command-contract";
import { CommandOverlayStore } from "@/lib/command-overlay";
import {
  CommandOutbox,
  commandFailure,
  commandRetryDelay,
  withCommandSenderLock,
  type CommandLock,
  type CommandTransport,
  type NewClientCommand,
} from "@/lib/command-outbox";
import { resetClientCacheGeneration } from "@/lib/client-cache/generation";
import { command, commandStorage, deferred, entry, outcome } from "../helpers/client-commands";

const boxes: CommandOutbox[] = [];
const releases: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
});
afterEach(async () => {
  for (const box of boxes.splice(0)) box.stop();
  for (const release of releases.splice(0)) release();
  await vi.advanceTimersByTimeAsync(0);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(initial: CommandRow[] = []) {
  const { storage, rows } = commandStorage(initial);
  const overlay = new CommandOverlayStore();
  const notifyError = vi.fn();
  const notifyWarning = vi.fn();
  const notifyAccepted = vi.fn<(row: CommandRow, outcome: ClientCommandOutcome) => void>();
  const send = vi.fn<CommandTransport["send"]>((row) =>
    Promise.resolve(outcome({ commandId: row.commandId, kind: row.kind })),
  );
  const lookup = vi.fn<CommandTransport["lookup"]>(() => Promise.resolve(null));
  const lock = vi.fn<CommandLock>(async (_name, work) => work());
  const box = new CommandOutbox({
    userId: "user-1",
    transport: { send, lookup, failure: commandFailure },
    storage,
    overlay,
    lock,
    notifyError,
    notifyWarning,
    notifyAccepted,
  });
  boxes.push(box);
  return {
    box,
    storage,
    rows,
    overlay,
    send,
    lookup,
    lock,
    notifyError,
    notifyWarning,
    notifyAccepted,
  };
}
/** Web Locks stand-in shared by outbox instances: one FIFO holder per name. */
function keyedLocks() {
  const tails = new Map<string, Promise<void>>();
  return vi.fn<CommandLock>((name, work, signal) => {
    const previous = tails.get(name) ?? Promise.resolve();
    const granted = new Promise<void>((resolve, reject) => {
      void previous.then(resolve);
      signal?.addEventListener("abort", () => {
        reject(new Error("Lock request aborted"));
      });
    });
    const next = granted.then(work);
    tails.set(
      name,
      previous.then(() =>
        next.catch(() => {
          /* The next holder runs after a failed one. */
        }),
      ),
    );
    return next;
  });
}
async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}
function refuse(message = "Stale owner") {
  return Object.assign(new Error(message), { data: { commandOutcome: "refused" } });
}

describe("retired manager command persistence", () => {
  it.each(["sendManagerInput", "getOrCreateManager", "manager-queue"])(
    "discards %s without lookup or delivery and reports the unsent message",
    async (kind) => {
      const retired = entry({
        commandId: "retired",
        ...(kind === "manager-queue"
          ? { queueKey: "manager:project-1" }
          : { kind: kind as CommandRow["kind"] }),
      });
      const { box, rows, overlay, send, lookup, notifyError } = setup([retired]);
      box.start();
      await flush();
      expect(rows.has("retired")).toBe(false);
      expect(overlay.get("retired")).toBeUndefined();
      expect(send).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      expect(notifyError).toHaveBeenCalledWith("Message not sent");
      await flush();
      expect(notifyError).toHaveBeenCalledTimes(1);
    },
  );
});

describe("command outbox", () => {
  it("drops a recovering document refusal without a conflict toast or acceptance notification", async () => {
    const { box, send, overlay, notifyError, notifyAccepted } = setup();
    send.mockRejectedValue(
      Object.assign(new Error("Application is recovering"), {
        data: {
          commandOutcome: "refused",
          commandRefusalCode: "document_application_recovering",
          commandRetryable: true,
        },
      }),
    );
    box.start();
    await box.enqueue(command({ kind: "reviewResult" }));
    await flush();
    expect(overlay.getSnapshot()).toEqual([]);
    expect(notifyError).not.toHaveBeenCalled();
    expect(notifyAccepted).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  it("reserves before hashing, publishes after persistence, and clones payload", async () => {
    const { box, overlay, storage, send } = setup();
    const hash = deferred<string>();
    const persisted = deferred<boolean>();
    releases.push(
      () => {
        hash.resolve("hash-1");
      },
      () => {
        persisted.resolve(true);
      },
    );
    const originalPut = storage.put.getMockImplementation();
    storage.put.mockImplementation(async (row) => {
      await persisted.promise;
      if (!originalPut) throw new Error("put missing");
      return originalPut(row);
    });
    const input = command({ requestHash: hash.promise });
    const snapshots: string[][] = [];
    overlay.subscribe(() => snapshots.push(overlay.getSnapshot().map((row) => row.commandId)));
    const saved = box.enqueue(input);
    expect(snapshots).toEqual([]);
    expect(overlay.get("command-1")).toBeUndefined();
    expect(storage.put).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    input.payload.feedback = "changed editor";
    hash.resolve("hash-1");
    await flush();
    expect(storage.put).toHaveBeenCalledWith(
      expect.objectContaining({
        requestHash: "hash-1",
        payload: { planId: "plan-1", feedback: "hello" },
      }),
    );
    expect(send).not.toHaveBeenCalled();
    persisted.resolve(true);
    expect(await saved).toEqual({ ok: true, id: "command-1" });
    await flush();
    expect(send).toHaveBeenCalledOnce();
    expect(overlay.get("command-1")?.state).toBe("accepted");
  });

  it("persists a new chat send while a restored command lookup is unsettled", async () => {
    const restored = entry({
      kind: "sendCoordinatorInput",
      ownerRef: "task-1",
      surface: "chat",
      payload: { text: "Before reload" },
      state: "unknown",
      attempts: 1,
    });
    const { box, storage, rows, overlay, lookup, send } = setup([restored]);
    const heldLookup = deferred<ClientCommandOutcome | null>();
    releases.push(() => {
      heldLookup.resolve(null);
    });
    lookup.mockReturnValue(heldLookup.promise);
    box.start();
    await flush();
    expect(lookup).toHaveBeenCalledOnce();

    const persisted = deferred<boolean>();
    releases.push(() => {
      persisted.resolve(true);
    });
    const put = storage.put.getMockImplementation();
    storage.put.mockImplementation(async (row) => {
      await persisted.promise;
      if (!put) throw new Error("put missing");
      return put(row);
    });
    const next = command({
      commandId: "command-after-reload",
      kind: "sendCoordinatorInput",
      ownerRef: "task-1",
      surface: "chat",
      payload: { text: "After reload" },
    });
    const saved = vi.fn();
    const pending = box.enqueue(next).then(saved);
    await flush();
    expect(saved).not.toHaveBeenCalled();
    expect(overlay.get(next.commandId)).toBeUndefined();

    persisted.resolve(true);
    await pending;
    expect(saved).toHaveBeenCalledWith({ ok: true, id: next.commandId });
    expect(rows.get(next.commandId)?.payload.text).toBe("After reload");
    expect(overlay.get(next.commandId)?.state).toBe("queued");
    expect(overlay.get(restored.commandId)).toBeDefined();
    expect(send).not.toHaveBeenCalled();
  });

  it("persists the client-only draft in the request write before exposing it", async () => {
    const { box, rows, overlay, send } = setup();
    const snapshot = {
      ownerRef: "question:task-1:1",
      values: { freeTexts: [[0, "live prose"]], activeTab: 0 },
    };
    expect(await box.enqueue(command({ draft: snapshot }))).toEqual({ ok: true, id: "command-1" });
    snapshot.values.freeTexts[0] = [0, "changed"];
    expect(rows.get("command-1")?.draft).toEqual({
      ownerRef: "question:task-1:1",
      values: { freeTexts: [[0, "live prose"]], activeTab: 0 },
    });
    expect(overlay.get("command-1")?.payload).not.toHaveProperty("draft");
    await flush();
    expect(send).toHaveBeenCalledOnce();
  });

  it("persists accepted outcome until evidence settles it, then removes storage", async () => {
    const { box, overlay, rows, storage, notifyError } = setup();
    box.start();
    void box.enqueue(command());
    await flush();
    expect(rows.get("command-1")).toMatchObject({
      state: "accepted",
      attempts: 1,
      outcome: outcome(),
    });
    overlay.observeSlice({ taskId: "task-1", surface: "plan", viewVersion: 4 });
    expect(rows.has("command-1")).toBe(true);
    overlay.observeSlice({ taskId: "task-1", surface: "plan", viewVersion: 5 });
    await flush();
    expect(rows.has("command-1")).toBe(false);
    expect(storage.remove).toHaveBeenCalledOnce();
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("settles a durable refused lookup without accepting or resending its old id", async () => {
    const { box, send, lookup, overlay, rows, notifyError, notifyAccepted } = setup([
      entry({ state: "unknown", attempts: 1 }),
    ]);
    lookup.mockResolvedValue(
      outcome({ state: "refused", refusal: "Document application did not start" }),
    );
    box.start();
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(overlay.getSnapshot()).toEqual([]);
    expect(rows.size).toBe(0);
    expect(notifyError).toHaveBeenCalledWith("Document application did not start");
    expect(notifyAccepted).not.toHaveBeenCalled();
  });

  it("discards an explicit refusal and reports its message", async () => {
    const { box, send, overlay, rows, notifyError } = setup();
    send.mockRejectedValue(refuse());
    void box.enqueue(command());
    await flush();
    expect(overlay.getSnapshot()).toEqual([]);
    expect(rows.size).toBe(0);
    expect(notifyError).toHaveBeenCalledWith("Stale owner");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(send).toHaveBeenCalledOnce();
  });

  it("reports a refusal the server marked as a warning through the warning notifier", async () => {
    const { box, send, overlay, rows, notifyError, notifyWarning } = setup();
    send.mockRejectedValue(
      Object.assign(new Error("Not accepted yet: retry once the coordinator acts."), {
        data: { commandOutcome: "refused", commandRefusalSeverity: "warning" },
      }),
    );
    void box.enqueue(command());
    await flush();
    expect(overlay.getSnapshot()).toEqual([]);
    expect(rows.size).toBe(0);
    expect(notifyWarning).toHaveBeenCalledWith(
      "Not accepted yet: retry once the coordinator acts.",
    );
    expect(notifyError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(send).toHaveBeenCalledOnce();
  });

  function chatCommand(overrides: Partial<NewClientCommand> = {}): NewClientCommand {
    return command({
      commandId: "chat-1",
      kind: "sendCoordinatorInput",
      ownerRef: "project-1",
      projectId: "project-1",
      taskId: undefined,
      surface: "chat",
      label: "hello manager",
      payload: { projectId: "project-1", text: "hello manager", commandId: "chat-1" },
      preparation: { projectId: "project-1", slug: "manager", commandId: "prep-1" },
      ...overrides,
    });
  }

  it("keeps a refused chat message as a failed row that is never resent", async () => {
    const { box, send, overlay, rows, notifyError } = setup();
    const refusals = vi.fn();
    box.onRefused(refusals);
    send.mockRejectedValueOnce(refuse("Runtime is not connected"));
    void box.enqueue(chatCommand());
    void box.enqueue(
      chatCommand({ commandId: "chat-2", payload: { text: "next", commandId: "chat-2" } }),
    );
    await flush();
    expect(overlay.get("chat-1")).toMatchObject({
      state: "refused",
      error: "Runtime is not connected",
    });
    expect(rows.get("chat-1")).toMatchObject({
      state: "refused",
      error: "Runtime is not connected",
    });
    // The queue moves past the refused row.
    expect(overlay.get("chat-2")?.state).toBe("accepted");
    expect(refusals).not.toHaveBeenCalled();
    expect(notifyError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(send.mock.calls.filter(([row]) => row.commandId === "chat-1")).toHaveLength(1);
  });

  it("restores a refused chat row after reload without sending it", async () => {
    const refused = entry({
      commandId: "chat-1",
      kind: "sendCoordinatorInput",
      ownerRef: "project-1",
      projectId: "project-1",
      surface: "chat",
      payload: { text: "hello", commandId: "chat-1" },
      state: "refused",
      attempts: 1,
      error: "Runtime is not connected",
    });
    const { box, overlay, send, lookup } = setup([refused]);
    box.start();
    await flush();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(overlay.get("chat-1")).toMatchObject({
      state: "refused",
      error: "Runtime is not connected",
    });
    expect(send).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("retries a refused chat row as a new command and drops the refused one", async () => {
    const { box, send, overlay, rows } = setup();
    send.mockRejectedValueOnce(refuse("Runtime is not connected"));
    box.start();
    void box.enqueue(chatCommand());
    await flush();
    expect(overlay.get("chat-1")?.state).toBe("refused");

    const result = await box.retry("chat-1");
    if (!result.ok) throw new Error(result.error);
    expect(result.id).not.toBe("chat-1");
    await flush();
    expect(overlay.get("chat-1")).toBeUndefined();
    expect(rows.has("chat-1")).toBe(false);
    const resent = send.mock.calls.at(-1)?.[0];
    expect(resent).toMatchObject({
      commandId: result.id,
      kind: "sendCoordinatorInput",
      label: "hello manager",
      payload: { projectId: "project-1", text: "hello manager", commandId: result.id },
      preparation: { projectId: "project-1", slug: "manager" },
    });
    expect(resent?.preparation?.commandId).not.toBe("prep-1");
    expect(resent?.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(overlay.get(result.id)?.state).toBe("accepted");
  });

  it("retries with the start the caller resolves now instead of the refused one", async () => {
    const { box, send } = setup();
    send.mockRejectedValueOnce(refuse("Runtime A is not placeable"));
    box.start();
    void box.enqueue(
      chatCommand({
        preparation: { projectId: "project-1", slug: "manager", runtimeId: "A", commandId: "p" },
      }),
    );
    await flush();
    const result = await box.retry("chat-1", {
      preparation: { projectId: "project-1", slug: "manager", runtimeId: "B", commandId: "q" },
    });
    if (!result.ok) throw new Error(result.error);
    await flush();
    const resent = send.mock.calls.at(-1)?.[0];
    expect(resent?.preparation).toMatchObject({ runtimeId: "B" });
    expect(resent?.preparation?.commandId).not.toBe("q");

    // A manager that no longer needs a start gets the message without one.
    send.mockRejectedValueOnce(refuse("No validation target"));
    void box.enqueue(
      chatCommand({ commandId: "chat-3", payload: { text: "x", commandId: "chat-3" } }),
    );
    await flush();
    const plain = await box.retry("chat-3", { preparation: undefined });
    if (!plain.ok) throw new Error(plain.error);
    await flush();
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ commandId: plain.id });
    expect(send.mock.calls.at(-1)?.[0].preparation).toBeUndefined();
  });

  it("coalesces concurrent retries of one refused message in a tab", async () => {
    const { box, send, rows, storage } = setup();
    send.mockRejectedValueOnce(refuse("Runtime is not connected"));
    box.start();
    void box.enqueue(chatCommand());
    await flush();
    const persisted = deferred<boolean>();
    const put = storage.put.getMockImplementation();
    storage.put.mockImplementationOnce(async (row) => {
      await persisted.promise;
      if (!put) throw new Error("put missing");
      return put(row);
    });
    const first = box.retry("chat-1");
    const second = box.retry("chat-1");
    expect(second).toBe(first);
    persisted.resolve(true);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    await flush();
    expect([...rows.keys()]).toEqual([a.ok ? a.id : ""]);
    expect(send.mock.calls.filter(([row]) => row.label === "hello manager")).toHaveLength(2);
  });

  it("lets only one tab retry a refused message", async () => {
    const shared = commandStorage([
      entry({
        commandId: "chat-1",
        kind: "sendCoordinatorInput",
        ownerRef: "project-1",
        projectId: "project-1",
        surface: "chat",
        label: "hello manager",
        payload: { text: "hello manager", commandId: "chat-1" },
        state: "refused",
        attempts: 1,
        error: "Runtime is not connected",
      }),
    ]);
    const lock = keyedLocks();
    const send = vi.fn<CommandTransport["send"]>((row) =>
      Promise.resolve(outcome({ commandId: row.commandId, kind: row.kind })),
    );
    const tab = () => {
      const box = new CommandOutbox({
        userId: "user-1",
        transport: { send, lookup: () => Promise.resolve(null), failure: commandFailure },
        storage: shared.storage,
        overlay: new CommandOverlayStore(),
        lock,
      });
      boxes.push(box);
      box.start();
      return box;
    };
    const [one, two] = [tab(), tab()];
    await flush();
    const results = await Promise.all([one.retry("chat-1"), two.retry("chat-1")]);
    await flush();
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      { ok: false, error: "This message was already retried" },
    ]);
    expect(shared.rows.has("chat-1")).toBe(false);
    expect(send.mock.calls.filter(([row]) => row.label === "hello manager")).toHaveLength(1);
  });

  it("does not retry a command that is not refused", async () => {
    const { box } = setup();
    void box.enqueue(chatCommand());
    await flush();
    expect(await box.retry("chat-1")).toEqual({
      ok: false,
      error: "Only a refused command can be retried",
    });
  });

  it("retries unknown failures with the same identity through 60s backoff without an attempt limit", async () => {
    const { box, send, overlay, notifyError } = setup();
    send.mockRejectedValue(new Error("connection lost"));
    void box.enqueue(command());
    await flush();
    for (let attempt = 1; attempt <= 12; attempt++) {
      expect(send).toHaveBeenCalledTimes(attempt);
      expect(overlay.get("command-1")).toMatchObject({
        state: "unknown",
        attempts: attempt,
        hadUnknownAttempt: true,
      });
      const delay = commandRetryDelay(attempt);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(send).toHaveBeenCalledTimes(attempt);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(send).toHaveBeenCalledTimes(13);
    for (const [row] of send.mock.calls) {
      expect(row).toMatchObject({
        commandId: "command-1",
        requestHash: "hash-1",
        payload: { planId: "plan-1", feedback: "hello" },
      });
    }
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("wakes an unknown command on online before its backoff expires", async () => {
    const browser = new EventTarget();
    vi.stubGlobal("window", browser);
    vi.stubGlobal("BroadcastChannel", undefined);
    const { box, send, overlay } = setup();
    send.mockRejectedValueOnce(new Error("offline"));
    box.start();
    void box.enqueue(command());
    await flush();
    expect(send).toHaveBeenCalledOnce();
    browser.dispatchEvent(new Event("online"));
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(overlay.get("command-1")?.state).toBe("accepted");
  });

  it("shows another tab's warning refusal as a warning", async () => {
    vi.stubGlobal("window", new EventTarget());
    const channels: { onmessage: ((event: MessageEvent) => void) | null }[] = [];
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        onmessage: ((event: MessageEvent) => void) | null = null;
        constructor() {
          channels.push(this);
        }
        postMessage = vi.fn();
        close = vi.fn();
      },
    );
    const { box, send, overlay, notifyError, notifyWarning } = setup();
    const pending = deferred<ClientCommandOutcome>();
    releases.push(() => {
      pending.resolve(outcome());
    });
    send.mockReturnValue(pending.promise);
    box.start();
    void box.enqueue(command());
    await flush();
    const live = overlay.get("command-1");
    if (!live) throw new Error("command not live");
    channels[0]?.onmessage?.({
      data: {
        type: "refused",
        commandId: "command-1",
        requestHash: live.requestHash,
        message: "Not accepted yet: retry in a moment.",
        warning: true,
      },
    } as MessageEvent);
    await flush();
    expect(notifyWarning).toHaveBeenCalledWith("Not accepted yet: retry in a moment.");
    expect(notifyError).not.toHaveBeenCalled();
    expect(overlay.get("command-1")).toBeUndefined();
  });

  it("can dismiss after an unknown attempt, including while its retry is sending", async () => {
    const { box, send, overlay, rows } = setup();
    const retry = deferred<ClientCommandOutcome>();
    releases.push(() => {
      retry.resolve(outcome());
    });
    send.mockRejectedValueOnce(new Error("unknown")).mockReturnValueOnce(retry.promise);
    void box.enqueue(command());
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(overlay.get("command-1")).toMatchObject({
      state: "sending",
      hadUnknownAttempt: true,
      attempts: 2,
    });
    box.discard("command-1");
    await flush();
    retry.resolve(outcome());
    await flush();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(overlay.getSnapshot()).toEqual([]);
    expect(rows.size).toBe(0);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each(["false", "throw"])(
    "keeps storage failure %s invisible and sends nothing",
    async (failure) => {
      const { box, storage, send, overlay, notifyError } = setup();
      if (failure === "false") storage.put.mockResolvedValue(false);
      else storage.put.mockRejectedValue(new Error("quota"));
      expect(await box.enqueue(command())).toEqual({
        ok: false,
        error:
          failure === "false"
            ? "Could not save command on this device: browser storage (IndexedDB) is unavailable or the signed-in session changed"
            : "quota",
      });
      expect(overlay.getSnapshot()).toEqual([]);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(send).not.toHaveBeenCalled();
      expect(notifyError).toHaveBeenCalledOnce();
    },
  );

  it("reload resolves committed outcomes before resend and does not duplicate accepted commands", async () => {
    const { box, lookup, send, overlay } = setup([entry({ state: "unknown", attempts: 2 })]);
    const held = deferred<ClientCommandOutcome | null>();
    releases.push(() => {
      held.resolve(outcome({ replayed: true, committedVersion: null }));
    });
    lookup.mockReturnValue(held.promise);
    box.start();
    await flush();
    expect(lookup).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    held.resolve(outcome({ replayed: true, committedVersion: null }));
    await flush();
    expect(overlay.get("command-1")?.state).toBe("accepted");
    expect(send).not.toHaveBeenCalled();
  });

  it("retains a busy lifecycle command through restart and replays its exact identity after lookup", async () => {
    const original = setup();
    original.send.mockRejectedValue(new Error("busy, try again"));
    void original.box.enqueue(command());
    await flush();
    const pending = original.rows.get("command-1");
    expect(pending).toMatchObject({ state: "unknown", attempts: 1, error: "busy, try again" });
    if (!pending) throw new Error("Missing durable command");
    original.box.stop();
    const replacement = setup([pending]);
    replacement.box.start();
    await flush();
    expect(replacement.lookup).toHaveBeenCalledOnce();
    expect(replacement.send).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: pending.commandId,
        requestHash: pending.requestHash,
        kind: pending.kind,
        ownerRef: pending.ownerRef,
        payload: pending.payload,
      }),
      expect.any(AbortSignal),
    );
    expect(replacement.overlay.get("command-1")?.state).toBe("accepted");
    expect(replacement.notifyError).not.toHaveBeenCalled();
  });

  it("reload resends an absent outcome only after lookup", async () => {
    const { box, lookup, send } = setup([entry({ state: "sending", attempts: 1 })]);
    box.start();
    await flush();
    expect(lookup).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ commandId: "command-1", attempts: 2 }),
      expect.any(AbortSignal),
    );
    expect(lookup.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0] ?? 0);
  });

  it("lookup transport loss never sends a possibly committed command before a lookup succeeds", async () => {
    const { box, lookup, send, overlay } = setup([entry({ state: "unknown", attempts: 2 })]);
    lookup.mockRejectedValue(new Error("lookup unavailable"));
    box.start();
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(overlay.get("command-1")).toMatchObject({ state: "unknown", hadUnknownAttempt: true });
    await vi.advanceTimersByTimeAsync(1999);
    expect(lookup).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    lookup.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(2000);
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["hash", "persist"])(
    "keeps later same-task commands behind an earlier pending %s",
    async (pending) => {
      const { box, send, storage, rows } = setup();
      const hash = deferred<string>();
      const persist = deferred<boolean>();
      releases.push(
        () => {
          hash.resolve("hash-1");
        },
        () => {
          persist.resolve(true);
        },
      );
      const originalPut = storage.put.getMockImplementation();
      storage.put.mockImplementation(async (row) => {
        if (row.commandId === "command-1" && pending === "persist") await persist.promise;
        if (!originalPut) throw new Error("put missing");
        return originalPut(row);
      });
      void box.enqueue(command({ requestHash: pending === "hash" ? hash.promise : "hash-1" }));
      void box.enqueue(command({ commandId: "command-2", payload: { planId: "plan-2" } }));
      void box.enqueue(command({ commandId: "other-task", taskId: "task-2" }));
      await flush();
      expect(send.mock.calls.map(([row]) => row.commandId)).toEqual(["other-task"]);
      expect(rows.has("command-2")).toBe(true);
      hash.resolve("hash-1");
      persist.resolve(true);
      await flush();
      expect(send.mock.calls.map(([row]) => row.commandId)).toEqual([
        "other-task",
        "command-1",
        "command-2",
      ]);
    },
  );

  it("blocks later same-task commands during unknown retry backoff", async () => {
    const { box, send } = setup();
    send.mockRejectedValueOnce(new Error("unknown"));
    void box.enqueue(command());
    void box.enqueue(command({ commandId: "command-2", payload: { planId: "plan-2" } }));
    await flush();
    expect(send.mock.calls.map(([row]) => row.commandId)).toEqual(["command-1"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(send.mock.calls.map(([row]) => row.commandId)).toEqual([
      "command-1",
      "command-1",
      "command-2",
    ]);
  });

  it("sends a newly queued task while another task's send holds its queue lock", async () => {
    const { box, send, lock } = setup();
    const held = deferred<ClientCommandOutcome>();
    releases.push(() => {
      held.resolve(outcome());
    });
    send.mockImplementation((row) =>
      row.commandId === "command-1"
        ? held.promise
        : Promise.resolve(outcome({ commandId: row.commandId })),
    );
    void box.enqueue(command());
    await flush();
    expect(send.mock.calls.map(([row]) => row.commandId)).toEqual(["command-1"]);
    expect(lock.mock.calls.map(([name]) => name)).toEqual(["unc-command-outbox:task:task-1"]);
    void box.enqueue(command({ commandId: "command-2", payload: { planId: "plan-2" } }));
    void box.enqueue(command({ commandId: "other-task", taskId: "task-2" }));
    await flush();
    expect(send.mock.calls.map(([row]) => row.commandId)).toEqual(["command-1", "other-task"]);
    expect(lock.mock.calls.map(([name]) => name)).toEqual([
      "unc-command-outbox:task:task-1",
      "unc-command-outbox:task:task-2",
    ]);
    held.resolve(outcome());
    await flush();
    expect(send.mock.calls.map(([row]) => row.commandId)).toEqual([
      "command-1",
      "other-task",
      "command-2",
    ]);
  });

  it("retries an independent task while another task's send is held", async () => {
    const { box, send, overlay } = setup();
    const held = deferred<ClientCommandOutcome>();
    releases.push(() => {
      held.resolve(outcome());
    });
    let failed = false;
    send.mockImplementation((row) => {
      if (row.commandId === "command-1") return held.promise;
      if (!failed) {
        failed = true;
        return Promise.reject(new Error("response lost"));
      }
      return Promise.resolve(outcome({ commandId: row.commandId }));
    });
    void box.enqueue(command());
    void box.enqueue(command({ commandId: "other-task", taskId: "task-2" }));
    await flush();
    expect(overlay.get("other-task")?.state).toBe("unknown");
    await vi.advanceTimersByTimeAsync(1000);
    expect(send.mock.calls.map(([row]) => row.commandId)).toEqual([
      "command-1",
      "other-task",
      "other-task",
    ]);
    expect(overlay.get("other-task")?.state).toBe("accepted");
    expect(overlay.get("command-1")?.state).toBe("sending");
  });

  it.each(["hash", "persist", "send"])(
    "keeps same-task chat ordered during pending %s",
    async (pending) => {
      const { box, send, storage, rows } = setup();
      const hash = deferred<string>();
      const persist = deferred<boolean>();
      const admission = deferred<ClientCommandOutcome>();
      const admitted = outcome({ commandId: "manager-chat", kind: "sendCoordinatorInput" });
      releases.push(
        () => {
          hash.resolve("hash-1");
        },
        () => {
          persist.resolve(true);
        },
        () => {
          admission.resolve(admitted);
        },
      );
      const originalPut = storage.put.getMockImplementation();
      storage.put.mockImplementation(async (row) => {
        if (row.commandId === "manager-chat" && pending === "persist") await persist.promise;
        if (!originalPut) throw new Error("put missing");
        return originalPut(row);
      });
      send.mockImplementation((row) =>
        row.commandId === "manager-chat" && pending === "send"
          ? admission.promise
          : Promise.resolve(outcome({ commandId: row.commandId, kind: row.kind })),
      );
      const manager = command({
        commandId: "manager-chat",
        kind: "sendCoordinatorInput",
        surface: "chat",
        taskId: "manager-task",
        ownerRef: "project-1",
        payload: { projectId: "project-1", text: "chat", commandId: "manager-chat" },
        requestHash: pending === "hash" ? hash.promise : "hash-1",
      });
      void box.enqueue(manager);
      await flush();
      void box.enqueue({
        ...manager,
        commandId: "gardening",
        taskId: "manager-task",
        payload: { projectId: "project-1", text: "gardening", commandId: "gardening" },
        requestHash: "hash-gardening",
      });
      void box.enqueue({
        ...manager,
        commandId: "other-project",
        taskId: "other-task",
        projectId: "project-2",
        ownerRef: "project-2",
        payload: { projectId: "project-2", text: "chat", commandId: "other-project" },
        requestHash: "hash-other-project",
      });
      await flush();
      expect(rows.has("gardening")).toBe(true);
      expect(send.mock.calls.map(([row]) => row.commandId)).toEqual(
        pending === "send" ? ["manager-chat", "other-project"] : ["other-project"],
      );
      hash.resolve("hash-1");
      persist.resolve(true);
      admission.resolve(admitted);
      await flush();
      expect(send.mock.calls.map(([row]) => row.commandId)).toEqual(
        pending === "send"
          ? ["manager-chat", "other-project", "gardening"]
          : ["other-project", "manager-chat", "gardening"],
      );
    },
  );

  it("runs retained-outcome lookups concurrently across tasks and keeps each task's order", async () => {
    const { box, lookup, send } = setup([
      entry({ commandId: "task-a-first", taskId: "task-a", createdAt: 1 }),
      entry({ commandId: "task-a-second", taskId: "task-a", createdAt: 2 }),
      entry({ commandId: "task-b", taskId: "task-b", createdAt: 3 }),
    ]);
    const held = deferred<ClientCommandOutcome | null>();
    releases.push(() => {
      held.resolve(null);
    });
    lookup.mockImplementation((row) =>
      row.commandId === "task-a-first" ? held.promise : Promise.resolve(null),
    );
    box.start();
    await flush();
    expect(lookup.mock.calls.map(([row]) => row.commandId)).toEqual(["task-a-first", "task-b"]);
    expect(send.mock.calls.map(([row]) => row.commandId)).toEqual(["task-b"]);
    held.resolve(null);
    await flush();
    expect(send.mock.calls.map(([row]) => row.commandId)).toEqual([
      "task-b",
      "task-a-first",
      "task-a-second",
    ]);
  });

  it("uses a shared lock to keep two tabs from sending the same stored command", async () => {
    const { storage, rows } = commandStorage([entry()]);
    const held = deferred<ClientCommandOutcome>();
    releases.push(() => {
      held.resolve(outcome());
    });
    const send = vi.fn<CommandTransport["send"]>(() => held.promise);
    const lookup = vi.fn<CommandTransport["lookup"]>(() => Promise.resolve(null));
    const lock = keyedLocks();
    for (let tab = 0; tab < 2; tab++) {
      const box = new CommandOutbox({
        userId: "user-1",
        storage,
        overlay: new CommandOverlayStore(),
        transport: { send, lookup, failure: commandFailure },
        lock,
      });
      boxes.push(box);
      box.start();
    }
    await flush();
    expect(lock).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledOnce();
    held.resolve(outcome());
    await flush();
    expect(rows.get("command-1")?.state).toBe("accepted");
    expect(send).toHaveBeenCalledOnce();
  });

  it("does not resurrect a row discarded by another tab during its send", async () => {
    const { box, send, rows, overlay, storage } = setup([entry()]);
    const held = deferred<ClientCommandOutcome>();
    releases.push(() => {
      held.resolve(outcome());
    });
    send.mockReturnValue(held.promise);
    box.start();
    await flush();
    expect(send).toHaveBeenCalledOnce();
    rows.delete("command-1");
    held.resolve(outcome());
    await flush();
    expect(storage.update).toHaveBeenLastCalledWith(expect.objectContaining({ state: "accepted" }));
    expect(rows.size).toBe(0);
    expect(overlay.getSnapshot()).toEqual([]);
  });

  it("refuses to dispatch a row removed before its conditional sending update", async () => {
    const { box, rows, storage, send, overlay } = setup([entry()]);
    const update = storage.update.getMockImplementation();
    storage.update.mockImplementation(async (row) => {
      rows.delete(row.commandId);
      if (!update) throw new Error("update missing");
      return update(row);
    });
    box.start();
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(overlay.getSnapshot()).toEqual([]);
    expect(rows.size).toBe(0);
  });

  it("auth reset stops sender and ignores a late outcome while clearing overlays", async () => {
    const { box, send, overlay } = setup();
    const held = deferred<ClientCommandOutcome>();
    releases.push(() => {
      held.resolve(outcome());
    });
    send.mockReturnValue(held.promise);
    box.start();
    void box.enqueue(command());
    await flush();
    resetClientCacheGeneration();
    expect(overlay.getSnapshot()).toEqual([]);
    held.resolve(outcome());
    await vi.advanceTimersByTimeAsync(120_000);
    expect(overlay.getSnapshot()).toEqual([]);
    expect(send).toHaveBeenCalledOnce();
    expect(await box.enqueue(command({ commandId: "new" }))).toEqual({
      ok: false,
      error: "Command session ended",
    });
  });

  it.each([
    { payload: { feedback: "different" } },
    { ownerRef: "different-owner" },
    { kind: "rejectPlan" },
  ] satisfies Partial<NewClientCommand>[])(
    "rejects changed identity %j and treats exact duplicate enqueue as one command",
    async (change) => {
      const { box, overlay } = setup();
      const hash = deferred<string>();
      releases.push(() => {
        hash.resolve("hash-1");
      });
      const first = box.enqueue(command({ requestHash: hash.promise }));
      expect(box.enqueue(command())).toBe(first);
      expect(await box.enqueue(command(change))).toEqual({
        ok: false,
        error: "Command payload cannot change",
      });
      expect(overlay.getSnapshot()).toHaveLength(0);
    },
  );

  it("ignores a late hash failure after auth reset without notifying the next session", async () => {
    const { box, storage, send, notifyError, overlay } = setup();
    const hash = deferred<string>();
    box.start();
    void box.enqueue(command({ requestHash: hash.promise }));
    resetClientCacheGeneration();
    hash.reject(new Error("late hash failure"));
    await flush();
    expect(overlay.getSnapshot()).toEqual([]);
    expect(storage.put).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("removes commands whose hash preparation fails before persistence or send", async () => {
    const { box, storage, send, notifyError, overlay } = setup();
    const hash = deferred<string>();
    void box.enqueue(command({ requestHash: hash.promise }));
    hash.reject(new Error("hash failure"));
    await flush();
    expect(storage.put).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(overlay.getSnapshot()).toEqual([]);
    expect(notifyError).toHaveBeenCalledWith("hash failure");
  });

  it("reports a same-attempt failure through the error callback and removes storage", async () => {
    const { box, send, overlay, rows, notifyError } = setup();
    send.mockResolvedValue(outcome({ kind: "respawnAgent", attemptId: "attempt-1" }));
    box.start();
    void box.enqueue(command({ kind: "respawnAgent", surface: "agent" }));
    await flush();
    overlay.observeAttempt({
      attemptId: "attempt-1",
      state: "failed",
      incarnationId: "incarnation",
      currentIncarnationId: "incarnation",
      agentLive: false,
      reason: "spawn refused",
    });
    await flush();
    expect(rows.size).toBe(0);
    expect(notifyError).toHaveBeenCalledWith("spawn refused");
  });
});

describe("admission notification", () => {
  const accept = () =>
    command({
      kind: "reviewResult",
      surface: "result",
      ownerRef: "result:result-1:attempt-1",
      label: "Accepted",
      payload: { resultId: "result-1", attemptId: "attempt-1", decision: "accept" },
    });
  const pending = outcome({
    kind: "reviewResult",
    state: "accepted_pending",
    settleBy: "event",
    eventId: "event-1",
  });
  const transporting = (box: CommandOutbox) =>
    (box as never as { transporting: Map<string, { settled: boolean }> }).transporting;
  const decisionEvent = (overlay: CommandOverlayStore) => {
    overlay.observeChat({ taskId: "task-1", eventIds: ["event-1"], commandIds: ["command-1"] });
  };
  // A Result decision settles once the Result slice has caught up with its outcome.
  const resultSlice = (overlay: CommandOverlayStore) => {
    overlay.observeSlice({ taskId: "task-1", surface: "result", viewVersion: 5 });
  };

  it("announces an accepted_pending outcome once when its event settles the row first", async () => {
    const { box, overlay, send, notifyAccepted } = setup();
    const response = deferred<ClientCommandOutcome>();
    releases.push(() => {
      response.resolve(pending);
    });
    send.mockImplementationOnce(() => response.promise);
    box.start();
    void box.enqueue(accept());
    await flush();
    expect(send).toHaveBeenCalledOnce();
    // The command-tagged UserResultDecision reaches the browser before the RPC
    // returns; the decision stays in flight until its outcome and the slice.
    decisionEvent(overlay);
    expect(overlay.get("command-1")).toBeDefined();
    response.resolve(pending);
    await flush();
    resultSlice(overlay);
    await flush();
    expect(overlay.get("command-1")).toBeUndefined();
    expect(notifyAccepted).toHaveBeenCalledOnce();
    expect(notifyAccepted).toHaveBeenCalledWith(
      expect.objectContaining({ commandId: "command-1", kind: "reviewResult" }),
      pending,
    );
    expect(transporting(box).size).toBe(0);
  });

  it("announces once when the response arrives before the event", async () => {
    const { box, overlay, send, notifyAccepted } = setup();
    send.mockResolvedValueOnce(pending);
    box.start();
    void box.enqueue(accept());
    await flush();
    expect(overlay.get("command-1")?.state).toBe("accepted");
    decisionEvent(overlay);
    await flush();
    expect(overlay.get("command-1")).toBeDefined();
    resultSlice(overlay);
    await flush();
    expect(overlay.get("command-1")).toBeUndefined();
    expect(notifyAccepted).toHaveBeenCalledOnce();
    expect(transporting(box).size).toBe(0);
  });

  it("announces nothing for a command discarded before its response", async () => {
    const { box, send, notifyAccepted } = setup();
    const response = deferred<ClientCommandOutcome>();
    releases.push(() => {
      response.resolve(pending);
    });
    send.mockImplementationOnce(() => response.promise);
    box.start();
    void box.enqueue(accept());
    await flush();
    box.discard("command-1");
    response.resolve(pending);
    await flush();
    expect(notifyAccepted).not.toHaveBeenCalled();
    expect(transporting(box).size).toBe(0);
  });

  it("announces nothing for a command another tab discarded during its send", async () => {
    const { box, send, rows, notifyAccepted } = setup([
      entry({
        kind: "reviewResult",
        surface: "result",
        ownerRef: "result:result-1:attempt-1",
        payload: { resultId: "result-1", attemptId: "attempt-1", decision: "accept" },
      }),
    ]);
    const response = deferred<ClientCommandOutcome>();
    releases.push(() => {
      response.resolve(pending);
    });
    send.mockReturnValue(response.promise);
    box.start();
    await flush();
    expect(send).toHaveBeenCalledOnce();
    // Stop retrying in the other tab removes the shared stored row.
    rows.delete("command-1");
    response.resolve(pending);
    await flush();
    expect(rows.size).toBe(0);
    expect(notifyAccepted).not.toHaveBeenCalled();
    expect(transporting(box).size).toBe(0);
  });

  it("announces once when the event settles the row while its outcome is being stored", async () => {
    const { box, overlay, send, storage, notifyAccepted } = setup();
    send.mockResolvedValueOnce(pending);
    const update = storage.update.getMockImplementation();
    storage.update.mockImplementation(async (row) => {
      if (row.state === "accepted") decisionEvent(overlay);
      if (!update) throw new Error("update missing");
      return update(row);
    });
    box.start();
    void box.enqueue(accept());
    await flush();
    resultSlice(overlay);
    await flush();
    expect(overlay.get("command-1")).toBeUndefined();
    expect(notifyAccepted).toHaveBeenCalledOnce();
    expect(transporting(box).size).toBe(0);
  });

  it("keeps no tracking after a send times out behind event-settled evidence", async () => {
    const { box, overlay, send, notifyAccepted } = setup();
    send.mockImplementationOnce(() => new Promise<never>(() => undefined));
    box.start();
    void box.enqueue(accept());
    await flush();
    decisionEvent(overlay);
    expect(transporting(box).size).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(notifyAccepted).not.toHaveBeenCalled();
    expect(transporting(box).size).toBe(0);
  });
});

describe("hung transport and per-queue locks", () => {
  /** One outbox per simulated tab, sharing storage and locks. */
  function tabs(count: number, initial: CommandRow[] = []) {
    const { storage, rows } = commandStorage(initial);
    const lock = keyedLocks();
    const tab = Array.from({ length: count }, () => {
      const overlay = new CommandOverlayStore();
      const send = vi.fn<CommandTransport["send"]>((row) =>
        Promise.resolve(outcome({ commandId: row.commandId, kind: row.kind })),
      );
      const lookup = vi.fn<CommandTransport["lookup"]>(() => Promise.resolve(null));
      const notifyError = vi.fn();
      const box = new CommandOutbox({
        userId: "user-1",
        storage,
        overlay,
        lock,
        transport: { send, lookup, failure: commandFailure },
        notifyError,
      });
      boxes.push(box);
      return { box, overlay, send, lookup, notifyError };
    });
    return { tab, rows, lock };
  }
  const never = () => new Promise<never>(() => undefined);

  it("tab B drops a restored plan decision silently when tab A settles and B's transcript is held", async () => {
    const { tab, rows } = tabs(2);
    const [a, b] = tab;
    if (!a || !b) throw new Error("tabs missing");
    const statusA = new PlanDecisionStatusStore();
    const statusB = new PlanDecisionStatusStore();
    const fallbackError = vi.fn();
    const stopA = statusA.observe(
      a.overlay,
      (listener) => a.box.onRefused(listener),
      fallbackError,
    );
    const stopB = statusB.observe(
      b.overlay,
      (listener) => b.box.onRefused(listener),
      fallbackError,
    );
    const transport = deferred<ClientCommandOutcome>();
    a.send.mockReturnValueOnce(transport.promise);
    try {
      a.box.start();
      await a.box.enqueue(command({ draft: { values: { planRevision: 3 } } }));
      await flush();
      expect(a.send).toHaveBeenCalledOnce();
      b.box.start();
      await flush();

      const plan = { id: "plan-1", revision: 3 };
      expect(pendingPlanDecision(b.overlay.getSnapshot(), "task-1", plan)?.commandId).toBe(
        "command-1",
      );
      expect(
        pendingPlanDecision(b.overlay.getSnapshot(), "task-1", { ...plan, revision: 4 }),
      ).toBeUndefined();
      expect(pendingPlanDecision(b.overlay.getSnapshot(), "task-2", plan)).toBeUndefined();
      expect(b.send).not.toHaveBeenCalled();
      expect(statusB.getSnapshot().size).toBe(0);

      a.overlay.observeChat({
        taskId: "task-1",
        eventIds: ["decision-event"],
        commandIds: ["command-1"],
      });
      transport.resolve(outcome({ settleBy: "event" }));
      await flush();
      expect(rows.has("command-1")).toBe(false);
      expect(statusA.getSnapshot().get("command-1")?.outcome).toBe("accepted");
      // B has no transcript evidence. Its own restore observes only that
      // the shared durable row disappeared; that is neither a refusal nor an ack.
      expect(pendingPlanDecision(b.overlay.getSnapshot(), "task-1", plan)).toBeUndefined();
      expect(statusB.getSnapshot().size).toBe(0);
      expect(b.send).not.toHaveBeenCalled();
      expect(a.notifyError).not.toHaveBeenCalled();
      expect(b.notifyError).not.toHaveBeenCalled();
      expect(fallbackError).not.toHaveBeenCalled();
    } finally {
      stopA();
      stopB();
    }
  });

  it("times out a send that never settles and keeps every other queue and tab sending", async () => {
    const { tab, rows } = tabs(2);
    const [a, b] = tab;
    if (!a || !b) throw new Error("tabs missing");
    const calls = () =>
      [
        ...tab.flatMap(({ send, lookup }, index) => [
          ...send.mock.calls.map(([row], call) => ({
            at: send.mock.invocationCallOrder[call] ?? 0,
            call: `${String(index)}:send:${row.commandId}`,
          })),
          ...lookup.mock.calls.map(([row], call) => ({
            at: lookup.mock.invocationCallOrder[call] ?? 0,
            call: `${String(index)}:lookup:${row.commandId}`,
          })),
        ]),
      ]
        .sort((left, right) => left.at - right.at)
        .map(({ call }) => call);
    let signal: AbortSignal | undefined;
    a.send.mockImplementationOnce((_row, sent) => {
      signal = sent;
      return never();
    });
    a.box.start();
    b.box.start();
    void a.box.enqueue(command());
    await flush();
    void a.box.enqueue(command({ commandId: "command-2", payload: { planId: "plan-2" } }));
    void b.box.enqueue(command({ commandId: "other-task", taskId: "task-2", ownerRef: "plan-9" }));
    await flush();
    expect(calls()).toEqual(["0:send:command-1", "1:send:other-task"]);
    expect(rows.get("command-1")?.state).toBe("sending");

    await vi.advanceTimersByTimeAsync(30_000);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    // Tab b waited on task-1's lock and takes over once a's timed-out worker releases it.
    // Rows b restored from storage are looked up before it sends them.
    expect(calls()).toEqual([
      "0:send:command-1",
      "1:send:other-task",
      "1:lookup:command-1",
      "1:send:command-1",
      "1:lookup:command-2",
      "1:send:command-2",
    ]);
    expect(rows.get("command-1")).toMatchObject({
      state: "accepted",
      attempts: 2,
      hadUnknownAttempt: true,
    });
    expect(rows.get("command-2")?.state).toBe("accepted");
  });

  it("times out a lookup that never settles and retries it after backoff", async () => {
    const { tab } = tabs(1, [entry({ state: "sending", attempts: 1 })]);
    const [a] = tab;
    if (!a) throw new Error("tab missing");
    a.lookup.mockImplementationOnce(never);
    a.box.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(a.overlay.get("command-1")).toMatchObject({
      state: "unknown",
      hadUnknownAttempt: true,
      error: "Request timed out",
    });
    expect(a.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.lookup).toHaveBeenCalledTimes(2);
    expect(a.send).toHaveBeenCalledOnce();
  });

  it("accepts a timed-out send that lookup finds on the server without sending it again", async () => {
    const { tab, rows } = tabs(1);
    const [a] = tab;
    if (!a) throw new Error("tab missing");
    a.send.mockImplementationOnce(never);
    const retained = outcome({ replayed: true, committedVersion: null });
    a.lookup.mockResolvedValue(retained);
    a.box.start();
    void a.box.enqueue(command());
    await vi.advanceTimersByTimeAsync(31_000);
    expect(a.lookup).toHaveBeenCalledOnce();
    expect(a.send).toHaveBeenCalledOnce();
    expect(a.overlay.get("command-1")).toMatchObject({ state: "accepted", outcome: retained });
    expect(rows.get("command-1")?.state).toBe("accepted");
  });

  it("reports a wait on a queue lock another holder never releases, and clears it on stop", async () => {
    const { tab, lock } = tabs(1);
    const [a] = tab;
    if (!a) throw new Error("tab missing");
    void lock("unc-command-outbox:task:task-1", never);
    const changes = vi.fn();
    a.box.subscribeLockWait(changes);
    a.box.start();
    void a.box.enqueue(command());
    void a.box.enqueue(command({ commandId: "other-task", taskId: "task-2", ownerRef: "plan-9" }));
    await flush();
    expect(a.box.lockWaitSince()).toBe(10_000);
    expect(a.send.mock.calls.map(([row]) => row.commandId)).toEqual(["other-task"]);
    expect(changes).toHaveBeenCalled();
    a.box.stop();
    await flush();
    expect(a.box.lockWaitSince()).toBeNull();
    expect(a.send).toHaveBeenCalledOnce();
  });

  it("clears the lock wait once the other tab releases and its accepted row is not resent", async () => {
    const { tab, rows } = tabs(2);
    const [a, b] = tab;
    if (!a || !b) throw new Error("tabs missing");
    const held = deferred<ClientCommandOutcome>();
    releases.push(() => {
      held.resolve(outcome());
    });
    a.send.mockReturnValueOnce(held.promise);
    a.box.start();
    void a.box.enqueue(command());
    await flush();
    b.box.start();
    await flush();
    expect(b.box.lockWaitSince()).not.toBeNull();
    expect(b.overlay.get("command-1")?.state).toBe("sending");
    held.resolve(outcome());
    await flush();
    expect(b.box.lockWaitSince()).toBeNull();
    expect(rows.get("command-1")?.state).toBe("accepted");
    expect(b.send).not.toHaveBeenCalled();
    expect(b.lookup).not.toHaveBeenCalled();
  });

  it("looks up its own command that another tab sent and left sending before resending it", async () => {
    const { tab, rows, lock } = tabs(1);
    const [a] = tab;
    if (!a) throw new Error("tab missing");
    const otherTab = deferred<undefined>();
    releases.push(() => {
      otherTab.resolve(undefined);
    });
    void lock("unc-command-outbox:task:task-1", () => otherTab.promise);
    const retained = outcome({ replayed: true, committedVersion: null });
    a.lookup.mockResolvedValue(retained);
    a.box.start();
    void a.box.enqueue(command());
    await flush();
    expect(a.box.lockWaitSince()).not.toBeNull();
    // The other tab sends the persisted row, the server admits it, and the tab closes.
    const stored = rows.get("command-1");
    if (!stored) throw new Error("row missing");
    rows.set("command-1", { ...stored, state: "sending", attempts: 1 });
    otherTab.resolve(undefined);
    await flush();
    expect(a.lookup).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ commandId: "command-1", state: "sending", attempts: 1 }),
      expect.any(AbortSignal),
    );
    expect(a.send).not.toHaveBeenCalled();
    expect(rows.get("command-1")).toMatchObject({ state: "accepted", outcome: retained });
  });

  it("folds a repeated identical action into the live command, except chat sends", async () => {
    const { box, rows, send } = setup();
    const hash = deferred<string>();
    releases.push(() => {
      hash.resolve("hash-1");
    });
    const first = box.enqueue(command({ requestHash: hash.promise }));
    const folded = box.enqueue(command({ commandId: "command-2" }));
    hash.resolve("hash-1");
    await expect(first).resolves.toEqual({ ok: true, id: "command-1" });
    await expect(folded).resolves.toEqual({ ok: true, id: "command-1" });
    await expect(box.enqueue(command({ commandId: "command-3" }))).resolves.toEqual({
      ok: true,
      id: "command-1",
    });
    await expect(
      box.enqueue(command({ commandId: "command-4", payload: { planId: "plan-2" } })),
    ).resolves.toEqual({ ok: true, id: "command-4" });
    const chat = { kind: "sendCoordinatorInput", surface: "chat", ownerRef: "chat-1" } as const;
    await box.enqueue(command({ ...chat, commandId: "chat-1", payload: { text: "ok" } }));
    await box.enqueue(command({ ...chat, commandId: "chat-2", payload: { text: "ok" } }));
    await flush();
    expect([...rows.keys()].sort()).toEqual(["chat-1", "chat-2", "command-1", "command-4"]);
    expect(send.mock.calls.map(([row]) => row.commandId)).not.toContain("command-2");
  });
});

describe("command error and sender lock helpers", () => {
  it.each([
    undefined,
    null,
    { code: "CONFLICT" },
    { commandOutcome: "unknown" },
    { commandOutcome: "refused" },
  ])("classifies only explicit refusal data %j", (data) => {
    expect(commandFailure(Object.assign(new Error("failed"), { data }))).toEqual({
      message: "failed",
      refused: data?.commandOutcome === "refused",
    });
  });

  it("uses the named navigator lock and awaits its protected work", async () => {
    const work = vi.fn(() => Promise.resolve());
    const request = vi.fn(
      async (_name: string, _options: LockOptions, callback: () => Promise<void>) => callback(),
    );
    vi.stubGlobal("navigator", { locks: { request } });
    const signal = new AbortController().signal;
    await withCommandSenderLock("unc-command-outbox:task:task-1", work, signal);
    expect(request).toHaveBeenCalledWith("unc-command-outbox:task:task-1", { signal }, work);
    expect(work).toHaveBeenCalledOnce();
  });

  it("executes work when navigator locks are unavailable", async () => {
    vi.stubGlobal("navigator", undefined);
    const work = vi.fn(() => Promise.resolve());
    await withCommandSenderLock("unc-command-outbox:task:task-1", work);
    expect(work).toHaveBeenCalledOnce();
  });
});
