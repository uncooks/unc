import { describe, expect, it } from "vitest";
import {
  RuntimeSignalLanes,
  RuntimeSignalPrefix,
  RUNTIME_SIGNAL_BARRIER,
  type RuntimeSignalCoalescing,
} from "@/server/runtime/signal-lanes";

function latch() {
  let release: () => void = () => {
    throw new Error("Latch is not initialized");
  };
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

async function tick() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

describe("runtime task lanes", () => {
  it("runs different tasks concurrently and keeps same-task FIFO", async () => {
    const lanes = new RuntimeSignalLanes();
    const gate = latch();
    const order: string[] = [];
    const a = lanes.schedule("task:a", async () => {
      order.push("a1");
      await gate.ready;
    });
    const b = lanes.schedule("task:a", () => {
      order.push("a2");
      return Promise.resolve();
    });
    const c = lanes.schedule("task:b", () => {
      order.push("b");
      return Promise.resolve();
    });
    await c;
    expect(order).toEqual(["a1", "b"]);
    gate.release();
    await Promise.all([a, b]);
    expect(order).toEqual(["a1", "b", "a2"]);
  });

  it("waits on both sides of a barrier", async () => {
    const lanes = new RuntimeSignalLanes();
    const first = latch();
    const barrier = latch();
    const order: string[] = [];
    void lanes.schedule("task:a", async () => {
      order.push("a");
      await first.ready;
    });
    void lanes.schedule(RUNTIME_SIGNAL_BARRIER, async () => {
      order.push("barrier");
      await barrier.ready;
    });
    void lanes.schedule("task:b", () => {
      order.push("b");
      return Promise.resolve();
    });
    await tick();
    expect(order).toEqual(["a"]);
    first.release();
    await tick();
    expect(order).toEqual(["a", "barrier"]);
    barrier.release();
    await lanes.drain();
    expect(order).toEqual(["a", "barrier", "b"]);
  });

  it("enforces the concurrency cap", async () => {
    const lanes = new RuntimeSignalLanes(2);
    const gate = latch();
    let running = 0;
    let maximum = 0;
    for (let index = 0; index < 6; index += 1) {
      void lanes.schedule(`task:${String(index)}`, async () => {
        running += 1;
        maximum = Math.max(maximum, running);
        await gate.ready;
        running -= 1;
      });
    }
    await tick();
    expect(running).toBe(2);
    gate.release();
    await lanes.drain();
    expect(maximum).toBe(2);
  });

  it("preserves arrival order while resolving a cache miss", async () => {
    const lanes = new RuntimeSignalLanes();
    const lookup = latch();
    const order: string[] = [];
    void lanes.schedule(
      lookup.ready.then(() => RUNTIME_SIGNAL_BARRIER),
      () => {
        order.push("barrier");
        return Promise.resolve();
      },
    );
    void lanes.schedule("task:a", () => {
      order.push("a");
      return Promise.resolve();
    });
    await tick();
    expect(order).toEqual([]);
    lookup.release();
    await lanes.drain();
    expect(order).toEqual(["barrier", "a"]);
  });

  it("drops queued work on invalidation and drains running work", async () => {
    const lanes = new RuntimeSignalLanes();
    const gate = latch();
    const order: string[] = [];
    void lanes.schedule("task:a", async () => {
      order.push("a1");
      await gate.ready;
    });
    const dropped = lanes.schedule("task:a", () => {
      order.push("a2");
      return Promise.resolve();
    });
    await tick();
    lanes.invalidate();
    await dropped;
    let drained = false;
    const drain = lanes.drain().then(() => {
      drained = true;
    });
    await tick();
    expect(drained).toBe(false);
    gate.release();
    await drain;
    await lanes.schedule("task:b", () => {
      order.push("b");
      return Promise.resolve();
    });
    expect(order).toEqual(["a1"]);
  });
});

describe("runtime committed arrived prefix", () => {
  it("keeps a hole until the lower frame commits", () => {
    const prefix = new RuntimeSignalPrefix();
    prefix.install("epoch", 10);
    const a = prefix.register("epoch", 11);
    const b = prefix.register("epoch", 12);
    expect(prefix.settle(b)).toBeUndefined();
    expect(prefix.settle(a)).toBe(12);
  });

  it("advances before an unrelated outstanding frame, then covers later commits", () => {
    const prefix = new RuntimeSignalPrefix();
    prefix.install("epoch", 10);
    const a = prefix.register("epoch", 11);
    const b = prefix.register("epoch", 12);
    const c = prefix.register("epoch", 13);
    expect(prefix.settle(a)).toBe(11);
    expect(prefix.settle(c)).toBeUndefined();
    expect(prefix.settle(b)).toBe(13);
  });

  it("does not require unarrived sequence numbers and never regresses", () => {
    const prefix = new RuntimeSignalPrefix();
    prefix.install("epoch", 10);
    expect(prefix.settle(prefix.register("epoch", 15))).toBe(15);
    expect(prefix.settle(prefix.register("epoch", 11))).toBeUndefined();
  });

  it("retains frames queued after a snapshot and discards another epoch", () => {
    const prefix = new RuntimeSignalPrefix();
    const stale = prefix.register("old", 50);
    const replay = prefix.register("new", 10);
    const fresh = prefix.register("new", 11);
    prefix.install("new", 10);
    expect(prefix.settle(stale)).toBeUndefined();
    expect(prefix.settle(replay)).toBeUndefined();
    expect(prefix.settle(fresh)).toBe(11);
    prefix.clear();
    expect(prefix.settle(prefix.register("new", 12))).toBeUndefined();
  });

  it("waits for both copies of an arrived duplicate", () => {
    const prefix = new RuntimeSignalPrefix();
    prefix.install("epoch", 10);
    const a = prefix.register("epoch", 11);
    const duplicate = prefix.register("epoch", 11);
    expect(prefix.settle(a)).toBeUndefined();
    expect(prefix.settle(duplicate)).toBe(11);
  });
});

describe("queued telemetry coalescing", () => {
  it("settles superseded work once without replacing running work", async () => {
    const lanes = new RuntimeSignalLanes();
    const held = latch();
    const ran: number[] = [];
    let released = 0;
    const identity = { identity: "usage:agent:generation:spawn" };
    void lanes.schedule(
      "task:a",
      async () => {
        ran.push(0);
        await held.ready;
      },
      identity,
    );
    await tick();
    const old = lanes
      .schedule(
        "task:a",
        () => {
          ran.push(1);
          return Promise.resolve();
        },
        identity,
      )
      .finally(() => {
        released += 1;
      });
    void lanes.schedule(
      "task:a",
      () => {
        ran.push(2);
        return Promise.resolve();
      },
      identity,
    );
    await old;
    expect(released).toBe(1);
    expect(ran).toEqual([0]);
    held.release();
    await lanes.drain();
    expect(ran).toEqual([0, 2]);
  });

  it("keeps the latest positive window and newest count-only frame", async () => {
    const lanes = new RuntimeSignalLanes();
    const held = latch();
    const ran: number[] = [];
    void lanes.schedule("task:a", () => held.ready);
    for (const [value, positiveWindow] of [
      [1, true],
      [2, true],
      [3, false],
      [4, false],
    ] as const) {
      void lanes.schedule(
        "task:a",
        () => {
          ran.push(value);
          return Promise.resolve();
        },
        { identity: "context:1", positiveWindow },
      );
    }
    await tick();
    held.release();
    await lanes.drain();
    expect(ran).toEqual([2, 4]);
  });

  it("never replaces across a barrier, durable same-task item, or different identity", async () => {
    const lanes = new RuntimeSignalLanes();
    const held = latch();
    const ran: number[] = [];
    void lanes.schedule("task:a", () => held.ready);
    const enqueue = (value: number, identity = "context:1") =>
      lanes.schedule(
        "task:a",
        () => {
          ran.push(value);
          return Promise.resolve();
        },
        { identity },
      );
    void enqueue(1);
    void lanes.schedule("task:a", () => {
      ran.push(2);
      return Promise.resolve();
    });
    void enqueue(3);
    void enqueue(4, "context:other-generation");
    void lanes.schedule(RUNTIME_SIGNAL_BARRIER, () => {
      ran.push(5);
      return Promise.resolve();
    });
    void enqueue(6);
    await tick();
    held.release();
    await lanes.drain();
    expect(ran).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("queued durable coalescing", () => {
  function durable(identity: string, own: string) {
    const coalescing: RuntimeSignalCoalescing & { absorbed: string[] } = {
      identity,
      durable: true,
      absorbed: [own],
      absorb: (previous) => {
        const prior = (previous as typeof coalescing).absorbed;
        coalescing.absorbed = [...prior, ...coalescing.absorbed];
      },
    };
    return coalescing;
  }

  it("collapses a same-identity durable run into its latest frame across telemetry and other identities", async () => {
    const lanes = new RuntimeSignalLanes();
    const held = latch();
    const ran: string[] = [];
    void lanes.schedule("task:a", () => held.ready);
    const enqueue = (name: string, coalescing?: RuntimeSignalCoalescing) =>
      lanes.schedule(
        "task:a",
        () => {
          ran.push(name);
          return Promise.resolve();
        },
        coalescing,
      );
    const w1 = durable("working:1", "w1");
    const superseded = enqueue("w1", w1);
    void enqueue("usage", { identity: "usage:1" });
    void enqueue("tree", durable("tree:1", "tree"));
    const w2 = durable("working:1", "w2");
    void enqueue("w2", w2);
    const w3 = durable("working:1", "w3");
    void enqueue("w3", w3);
    // The superseded item settles without running, releasing its budget.
    await superseded;
    expect(ran).toEqual([]);
    held.release();
    await lanes.drain();
    expect(ran).toEqual(["usage", "tree", "w3"]);
    // The survivor carries every absorbed frame, oldest first.
    expect(w3.absorbed).toEqual(["w1", "w2", "w3"]);
  });

  it("keeps durable frames fencing telemetry and never absorbs an unfenced durable frame", async () => {
    const lanes = new RuntimeSignalLanes();
    const held = latch();
    const ran: string[] = [];
    void lanes.schedule("task:a", () => held.ready);
    const enqueue = (name: string, coalescing?: RuntimeSignalCoalescing) =>
      lanes.schedule(
        "task:a",
        () => {
          ran.push(name);
          return Promise.resolve();
        },
        coalescing,
      );
    void enqueue("usage1", { identity: "usage:1" });
    void enqueue("w1", durable("working:1", "w1"));
    // Telemetry does not cross the durable frame.
    void enqueue("usage2", { identity: "usage:1" });
    // A frame without ordered identity carries no coalescing and fences as before.
    void enqueue("unordered");
    void enqueue("w2", durable("working:1", "w2"));
    void enqueue("spawned");
    void enqueue("w3", durable("working:1", "w3"));
    void lanes.schedule(RUNTIME_SIGNAL_BARRIER, () => {
      ran.push("barrier");
      return Promise.resolve();
    });
    void enqueue("w4", durable("working:1", "w4"));
    await tick();
    held.release();
    await lanes.drain();
    expect(ran).toEqual([
      "usage1",
      "w1",
      "usage2",
      "unordered",
      "w2",
      "spawned",
      "w3",
      "barrier",
      "w4",
    ]);
  });
});
