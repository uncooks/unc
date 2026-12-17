import { QueryClient } from "@tanstack/react-query";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

/**
 * A stand-in for the GC: `collect` drops an owner as the engine would, so a
 * test decides when a weak reference empties and a finalizer runs.
 */
function stubCollector() {
  const collected = new Set<object>();
  const registrations: { owner: object; held: () => void; token?: object }[] = [];
  let cleanup: ((held: () => void) => void) | null = null;
  class FakeWeakRef<T extends object> {
    constructor(private readonly target: T) {}
    deref(): T | undefined {
      return collected.has(this.target) ? undefined : this.target;
    }
  }
  class FakeFinalizationRegistry {
    constructor(callback: (held: () => void) => void) {
      cleanup = callback;
    }
    register(owner: object, held: () => void, token?: object) {
      registrations.push({ owner, held, token });
    }
    unregister(token: object) {
      const at = registrations.findIndex((entry) => entry.token === token);
      if (at >= 0) registrations.splice(at, 1);
    }
  }
  vi.stubGlobal("WeakRef", FakeWeakRef);
  vi.stubGlobal("FinalizationRegistry", FakeFinalizationRegistry);
  return {
    registrations,
    collect(owner: object) {
      collected.add(owner);
      for (const entry of registrations.filter((registered) => registered.owner === owner))
        cleanup?.(entry.held);
    },
  };
}

function source() {
  const listeners = new Set<() => void>();
  return {
    listeners,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: () => {
      for (const listener of listeners) listener();
    },
  };
}

describe("subscribeWhileAlive", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("reaches a live owner and leaves the source once the owner is collected", async () => {
    const gc = stubCollector();
    const { subscribeWhileAlive } = await import("@/lib/owned-subscription");
    const events = source();
    const owner = { seen: 0 };
    subscribeWhileAlive(owner, events.subscribe, (live) => {
      live.seen += 1;
    });
    events.emit();
    expect(owner.seen).toBe(1);
    gc.collect(owner);
    expect(events.listeners.size).toBe(0);
    events.emit();
    expect(owner.seen).toBe(1);
  });

  it("disposes early and unregisters, so a later collection unsubscribes nothing twice", async () => {
    const gc = stubCollector();
    const { subscribeWhileAlive } = await import("@/lib/owned-subscription");
    const events = source();
    const owner = {};
    const seen: object[] = [];
    const dispose = subscribeWhileAlive(owner, events.subscribe, (live) => {
      seen.push(live);
    });
    dispose();
    expect(events.listeners.size).toBe(0);
    expect(gc.registrations).toHaveLength(0);
    events.emit();
    expect(seen).toHaveLength(0);
  });

  it("installs no per-request subscriptions on the server", async () => {
    vi.stubGlobal("window", undefined);
    const gc = stubCollector();
    const { repositoryReadWitness } = await import("@/lib/repository-read-witness");
    const { repositoryAccessLedger } = await import("@/lib/repository-access-ledger");
    const client = new QueryClient();
    repositoryReadWitness(client);
    repositoryAccessLedger(client);
    expect(gc.registrations).toHaveLength(0);
  });

  it("holds a browser render's repository witness and ledger by their QueryClient's lifetime", async () => {
    const gc = stubCollector();
    const { repositoryReadWitness } = await import("@/lib/repository-read-witness");
    const { repositoryAccessLedger } = await import("@/lib/repository-access-ledger");
    const client = new QueryClient();
    const witness = repositoryReadWitness(client);
    const ledger = repositoryAccessLedger(client);
    // The reset for both, and the ledger's repository signal.
    expect(gc.registrations.map(({ owner }) => owner)).toEqual([witness, ledger, ledger]);
  });
});
