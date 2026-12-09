import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationCard } from "@/lib/notifications";
import {
  isViewedTaskPresent,
  shouldAckViewedTask,
  viewedTaskCardFingerprint,
  ViewedTaskAckController,
  VIEWED_TASK_INPUT_WINDOW_MS,
} from "@/lib/viewed-task-ack";

function card(id = "x-card", taskId = "x", body = "Question"): NotificationCard {
  return {
    id,
    taskId,
    severity: "amber",
    title: "Question",
    body,
    url: `/acme/project/${taskId}`,
    accountSlug: "acme",
    taskNumber: 1,
    taskTitle: "Task",
    category: "question",
    createdAt: new Date(1),
  };
}
function deferred() {
  let resolve = () => undefined;
  let reject = (_error: Error) => undefined;
  const promise = new Promise<void>((yes, no) => {
    resolve = () => {
      yes();
      return undefined;
    };
    reject = (error) => {
      no(error);
      return undefined;
    };
  });
  return { promise, resolve, reject };
}
function fixture() {
  let cards = [card()];
  let visible = true;
  let focused = true;
  const pending: ReturnType<typeof deferred>[] = [];
  const ack = vi.fn<(taskId: string) => Promise<void>>(() => {
    const request = deferred();
    pending.push(request);
    return request.promise;
  });
  const controller = new ViewedTaskAckController({
    readCards: () => cards,
    isPresent: (lastInputAt) =>
      isViewedTaskPresent({ lastInputAt, now: Date.now(), visible, focused }),
    ack,
  });
  return {
    controller,
    ack,
    pending,
    setCards(next: NotificationCard[]) {
      cards = next;
    },
    setVisible(next: boolean) {
      visible = next;
    },
    setFocused(next: boolean) {
      focused = next;
    },
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("viewed task presence and fingerprint", () => {
  it("requires real input, visibility and focus, and includes exactly two minutes", () => {
    const input = { now: 130_000, lastInputAt: 10_000, visible: true, focused: true };
    expect(isViewedTaskPresent(input)).toBe(true);
    expect(isViewedTaskPresent({ ...input, lastInputAt: null })).toBe(false);
    expect(isViewedTaskPresent({ ...input, focused: false })).toBe(false);
    expect(isViewedTaskPresent({ ...input, visible: false })).toBe(false);
    expect(isViewedTaskPresent({ ...input, now: 130_001 })).toBe(false);
    expect(isViewedTaskPresent({ ...input, now: 9999 })).toBe(false);
  });

  it("ignores other tasks and ordering but detects same-id overwrites without delimiter collisions", () => {
    const cards = [card(), card("x-red", "x"), card("y", "y")];
    expect(viewedTaskCardFingerprint(cards, "missing")).toBe("");
    expect(viewedTaskCardFingerprint(cards, "x")).toBe(
      viewedTaskCardFingerprint([...cards].reverse(), "x"),
    );
    expect(viewedTaskCardFingerprint([card()], "x")).not.toBe(
      viewedTaskCardFingerprint([card("x-card", "x", "Changed")], "x"),
    );
    expect(viewedTaskCardFingerprint([{ ...card(), title: "a|b", body: "c" }], "x")).not.toBe(
      viewedTaskCardFingerprint([{ ...card(), title: "a", body: "b|c" }], "x"),
    );
    const ledger = { inFlight: false, ackedFingerprint: "old" };
    expect(shouldAckViewedTask(ledger, "new", true)).toBe(true);
    expect(shouldAckViewedTask(ledger, "old", true)).toBe(false);
    expect(shouldAckViewedTask(ledger, "", true)).toBe(false);
    expect(shouldAckViewedTask(ledger, "new", false)).toBe(false);
    expect(shouldAckViewedTask({ ...ledger, inFlight: true }, "new", true)).toBe(false);
  });
});

describe("provider-owned viewed task ack ledger", () => {
  it("keeps the navigation input across registration and sends only for the viewed task", () => {
    const f = fixture();
    f.controller.recordInput(Date.now());
    expect(f.ack).not.toHaveBeenCalled();
    f.controller.register("x");
    expect(f.ack).toHaveBeenCalledExactlyOnceWith("x");
    f.controller.evaluate();
    expect(f.ack).toHaveBeenCalledTimes(1);
  });

  it("starts without input and focus events never create or renew presence", () => {
    const f = fixture();
    f.controller.register("x");
    f.controller.evaluate();
    expect(f.ack).not.toHaveBeenCalled();
    f.setFocused(false);
    f.controller.recordInput(Date.now());
    vi.advanceTimersByTime(VIEWED_TASK_INPUT_WINDOW_MS + 1);
    f.setFocused(true);
    f.controller.evaluate();
    expect(f.ack).not.toHaveBeenCalled();
    f.controller.recordInput(Date.now());
    expect(f.ack).toHaveBeenCalledExactlyOnceWith("x");
  });

  it.each(["hidden", "unfocused"])(
    "waits through %s input and acks on eligible restoration",
    (state) => {
      const f = fixture();
      f.controller.register("x");
      if (state === "hidden") f.setVisible(false);
      else f.setFocused(false);
      f.controller.recordInput(Date.now());
      expect(f.ack).not.toHaveBeenCalled();
      f.setVisible(true);
      f.setFocused(true);
      f.controller.evaluate();
      expect(f.ack).toHaveBeenCalledExactlyOnceWith("x");
    },
  );

  it("preserves one request across remount and guards older registration cleanup", async () => {
    const f = fixture();
    const listener = vi.fn();
    const unsubscribe = f.controller.subscribe(listener);
    f.controller.recordInput(Date.now());
    const clearX = f.controller.register("x");
    const clearY = f.controller.register("y");
    clearX();
    expect(f.controller.getSnapshot()).toBe("y");
    const clearNewX = f.controller.register("x");
    clearY();
    expect(f.controller.getSnapshot()).toBe("x");
    expect(f.ack).toHaveBeenCalledTimes(1);
    f.pending[0]?.resolve();
    await Promise.resolve();
    expect(f.ack).toHaveBeenCalledTimes(1);
    clearNewX();
    expect(f.controller.getSnapshot()).toBeNull();
    unsubscribe();
    const count = listener.mock.calls.length;
    f.controller.register("x");
    expect(listener).toHaveBeenCalledTimes(count);
  });

  it("coalesces changed cards during a request into one follow-up", async () => {
    const f = fixture();
    f.controller.recordInput(Date.now());
    f.controller.register("x");
    f.setCards([card("new")]);
    f.controller.evaluate();
    f.setCards([card("newest")]);
    f.controller.evaluate();
    expect(f.ack).toHaveBeenCalledTimes(1);
    f.pending[0]?.resolve();
    await Promise.resolve();
    expect(f.ack).toHaveBeenCalledTimes(2);
    f.pending[1]?.resolve();
    await Promise.resolve();
    f.controller.evaluate();
    expect(f.ack).toHaveBeenCalledTimes(2);
  });

  it.each(["empty", "left", "idle", "hidden", "unfocused"])(
    "skips a follow-up after %s",
    async (state) => {
      const f = fixture();
      f.controller.recordInput(Date.now());
      const unregister = f.controller.register("x");
      f.setCards([card("new")]);
      f.controller.evaluate();
      if (state === "empty") f.setCards([]);
      if (state === "left") unregister();
      if (state === "idle") vi.advanceTimersByTime(VIEWED_TASK_INPUT_WINDOW_MS + 1);
      if (state === "hidden") f.setVisible(false);
      if (state === "unfocused") f.setFocused(false);
      f.pending[0]?.resolve();
      await Promise.resolve();
      expect(f.ack).toHaveBeenCalledTimes(1);
    },
  );

  it("ignores empty acknowledgements, unchanged seeds and other-task changes but acks new episodes and overwrites", async () => {
    const f = fixture();
    f.controller.recordInput(Date.now());
    f.controller.register("x");
    f.pending[0]?.resolve();
    await Promise.resolve();
    f.setCards([]);
    f.controller.evaluate();
    f.setCards([card(), card("y", "y")]);
    f.controller.evaluate();
    expect(f.ack).toHaveBeenCalledTimes(1);
    f.setCards([card("x-card", "x", "New text")]);
    f.controller.evaluate();
    expect(f.ack).toHaveBeenCalledTimes(2);
    f.pending[1]?.resolve();
    await Promise.resolve();
    f.setCards([card("new episode")]);
    f.controller.evaluate();
    expect(f.ack).toHaveBeenCalledTimes(3);
  });

  it("does not retry failed settlement, and retries on a later event", async () => {
    const f = fixture();
    f.controller.recordInput(Date.now());
    f.controller.register("x");
    f.setCards([card("new")]);
    f.controller.evaluate();
    f.pending[0]?.reject(new Error("offline"));
    await Promise.resolve();
    vi.advanceTimersByTime(1000);
    expect(f.ack).toHaveBeenCalledTimes(1);
    f.controller.evaluate();
    expect(f.ack).toHaveBeenCalledTimes(2);
  });
});
