import { armTaskDueWork } from "@/server/scheduler/due-work-producers";
import { withSchedulerAdmission } from "@/server/scheduler/admission-context";
import { WakeupLeaseLostError } from "@/server/scheduler/wakeup-lease-lost-error";
/**
 * The commit-effects collector: `runAfterCommit`, publications, armed spawns
 * and drain targets queue under an explicit scope or a root transaction and
 * flush on the root handle after commit.
 */
import type { BackgroundDrainRequest } from "@/server/engine/pending-input-drain-lanes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDb } from "@/server/db/client";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  dispatchQueuedInputAfterCommit,
  withDeferredSpawnDispatch,
} from "@/server/engine/spawn-repair";
import {
  deferArmedSpawn,
  deferPendingInputDrain,
  deferPublication,
  runAfterCommit,
  withDeferredSpawnScope,
} from "@/server/task-state/effects/deferred-dispatch";
import { eq, sql } from "drizzle-orm";
import { scaffoldTask } from "../helpers/fixtures";
import { observeTestDatabase } from "../helpers/db";
import { tasks, projectTaskCardCounters, taskCardChanges } from "@/server/db/schema";
import {
  executeFinalCardCursorStatement,
  registerTaskCardUpsert,
  registerTaskCardDelete,
  bindCardCursor,
  type CursorRef,
} from "@/server/task-state/card-cursor";
import { registerCardFloor } from "@/server/task-state/card-cursor-intents";
import { withDbRetry } from "@/server/db/retry";
import { replicaPublicationRecoveries } from "@/server/db/schema";
import { browserPublications, installBrowserPublications } from "@/server/replica/browser";
import {
  hasDispatchCollection,
  registerRootFinalCheck,
  collectPrecommitPreparation,
  collectPostcommitPublication,
  seedPublicationMemo,
} from "@/server/scheduler/dispatch-collection";
import {
  createPublicationBatch,
  finishPublicationBatch,
  memoizeInPublicationBatch,
  preparePublicationBatch,
  publishInPublicationBatch,
  runInPublicationBatch,
} from "@/server/replica/publication-batch";
import {
  runAuthorizedUiTaskFanout,
  withMembershipFanoutBatch,
} from "@/server/ui/membership-authority";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";

const postCommit = vi.hoisted(() => ({
  drained: [] as { db: AppDb; agentId: number }[],
  swept: [] as { db: AppDb; effectIds: readonly string[] }[],
}));

vi.mock("@/server/engine/delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/delivery")>()),
  requestPendingInputDrain: (db: AppDb, agentId: number) => {
    postCommit.drained.push({ db, agentId });
    return Promise.resolve("sent");
  },
}));

vi.mock("@/server/task-state/effects/routing", () => ({
  reconcileRuntimeEffectOwner: () => Promise.resolve(null),
}));

vi.mock("@/server/task-state/effects/dispatcher", () => ({
  runEffectSweep: (db: AppDb, opts: { effectIds: readonly string[] }) => {
    postCommit.swept.push({ db, effectIds: opts.effectIds });
    return Promise.resolve();
  },
}));

// Distinct stub handles: the tests compare them by identity only.
const root = {} as AppDb;
const tx = {} as AppDb;

/** Work that records the handle it ran on. */
function recordHandle(seen: AppDb[]): (db: AppDb) => Promise<void> {
  return (db) => {
    seen.push(db);
    return Promise.resolve();
  };
}

/** Work that records its own name. */
function recordName(seen: string[], name: string): () => Promise<void> {
  return () => {
    seen.push(name);
    return Promise.resolve();
  };
}

describe("runAfterCommit", () => {
  it("runs at once on the given handle outside a fence", async () => {
    const seen: AppDb[] = [];
    runAfterCommit(root, "test", recordHandle(seen));
    await flushBackgroundWork();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(root);
  });

  it("waits for the fence body and then runs on the root handle", async () => {
    const seen: AppDb[] = [];
    await withDeferredSpawnDispatch(root, async () => {
      runAfterCommit(tx, "test", recordHandle(seen));
      await flushBackgroundWork();
      expect(seen).toEqual([]);
    });
    await flushBackgroundWork();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(root);
    expect(seen[0]).not.toBe(tx);
  });

  it("drops work queued by a scope that threw", async () => {
    const seen: string[] = [];
    await withDeferredSpawnDispatch(root, async () => {
      runAfterCommit(tx, "kept", recordName(seen, "kept"));
      await expect(
        withDeferredSpawnScope(() => {
          runAfterCommit(tx, "dropped", recordName(seen, "dropped"));
          return Promise.reject(new Error("rolled back"));
        }),
      ).rejects.toThrow("rolled back");
    });
    await flushBackgroundWork();
    expect(seen).toEqual(["kept"]);
  });

  it("drops everything when the fence body throws", async () => {
    const seen: string[] = [];
    await expect(
      withDeferredSpawnDispatch(root, () => {
        runAfterCommit(tx, "dropped", recordName(seen, "dropped"));
        return Promise.reject(new Error("rolled back"));
      }),
    ).rejects.toThrow("rolled back");
    await flushBackgroundWork();
    expect(seen).toEqual([]);
  });
});

/** A publisher shaped like the production ones: queue under a scope, send otherwise. */
function publish(db: AppDb, sent: { db: AppDb; name: string }[], name: string): Promise<void> {
  if (deferPublication(name, (root) => publish(root, sent, name))) return Promise.resolve();
  sent.push({ db, name });
  return Promise.resolve();
}

describe("deferPublication", () => {
  it("does not queue outside a scope", () => {
    expect(deferPublication("test", () => Promise.resolve())).toBe(false);
  });

  it("sends after the scope body, once, in order, on the root handle", async () => {
    const sent: { db: AppDb; name: string }[] = [];
    await withDeferredSpawnDispatch(root, async () => {
      await publish(tx, sent, "first");
      await publish(tx, sent, "second");
      expect(sent).toEqual([]);
    });
    expect(sent).toEqual([
      { db: root, name: "first" },
      { db: root, name: "second" },
    ]);
  });

  it("drops publications queued by a scope that threw", async () => {
    const sent: { db: AppDb; name: string }[] = [];
    await withDeferredSpawnDispatch(root, async () => {
      await publish(tx, sent, "kept");
      await expect(
        withDeferredSpawnScope(async () => {
          await publish(tx, sent, "dropped");
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");
    });
    expect(sent.map((entry) => entry.name)).toEqual(["kept"]);
  });

  it("drops everything when the body throws", async () => {
    const sent: { db: AppDb; name: string }[] = [];
    await expect(
      withDeferredSpawnDispatch(root, async () => {
        await publish(tx, sent, "dropped");
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(sent).toEqual([]);
  });

  it("sends a late publication immediately once the scope has drained", async () => {
    const sent: { db: AppDb; name: string }[] = [];
    let late: (() => Promise<void>) | undefined;
    await withDeferredSpawnDispatch(root, () => {
      // A continuation that keeps the scope's async context past the drain.
      late = () => publish(tx, sent, "late");
      return Promise.resolve();
    });
    await late?.();
    expect(sent).toEqual([{ db: tx, name: "late" }]);
  });

  it("keeps draining after one publication fails", async () => {
    const sent: string[] = [];
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await withDeferredSpawnDispatch(root, () => {
        deferPublication("broken", () => Promise.reject(new Error("socket gone")));
        deferPublication("after", () => {
          sent.push("after");
          return Promise.resolve();
        });
        return Promise.resolve();
      });
      expect(sent).toEqual(["after"]);
      expect(errors).toHaveBeenCalledWith("[post-commit publish] broken:", expect.any(Error));
    } finally {
      errors.mockRestore();
    }
  });
});

describe("post-commit dispatch and drain", () => {
  // A root handle carries `$client`; a transaction handle does not.
  const rootDb = Object.create({ $client: {} }) as AppDb;

  function reset(): void {
    postCommit.drained.length = 0;
    postCommit.swept.length = 0;
  }

  it("dispatches deferred spawn claims and drains deferred targets after the body", async () => {
    reset();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await withDeferredSpawnDispatch(root, () => {
        deferArmedSpawn({ effectId: "spawn-7", agentId: 7, publish: null });
        deferPendingInputDrain(7);
        deferPendingInputDrain(8);
        expect(postCommit.swept).toEqual([]);
        expect(postCommit.drained).toEqual([]);
        return Promise.resolve();
      });
      expect(postCommit.swept.map((sweep) => sweep.effectIds)).toEqual([["spawn-7"]]);
      expect(postCommit.swept[0]?.db).toBe(root);
      // Agent 7's spawn consumes its row; only 8 needs a drain.
      expect(postCommit.drained).toEqual([{ db: root, agentId: 8 }]);
    } finally {
      warn.mockRestore();
    }
  });

  it("dispatches and drains nothing when the body throws", async () => {
    reset();
    await expect(
      withDeferredSpawnDispatch(root, () => {
        deferArmedSpawn({ effectId: "spawn-9", agentId: 9, publish: null });
        deferPendingInputDrain(9);
        return Promise.reject(new Error("rolled back"));
      }),
    ).rejects.toThrow("rolled back");
    expect(postCommit.swept).toEqual([]);
    expect(postCommit.drained).toEqual([]);
  });

  it("dispatchQueuedInputAfterCommit queues inside a scope and runs after it", async () => {
    reset();
    await withDeferredSpawnDispatch(root, async () => {
      await dispatchQueuedInputAfterCommit(tx, { agentId: 11, armed: null });
      expect(postCommit.drained).toEqual([]);
    });
    expect(postCommit.drained).toEqual([{ db: root, agentId: 11 }]);
  });

  it("dispatchQueuedInputAfterCommit drains now on a root handle outside a scope", async () => {
    reset();
    await dispatchQueuedInputAfterCommit(rootDb, { agentId: 12, armed: null });
    expect(postCommit.drained).toEqual([{ db: rootDb, agentId: 12 }]);
  });

  it("dispatchQueuedInputAfterCommit leaves a transaction handle outside a scope to the scheduler", async () => {
    reset();
    await dispatchQueuedInputAfterCommit(tx, { agentId: 13, armed: null });
    await dispatchQueuedInputAfterCommit(tx, {
      agentId: 13,
      armed: { effectId: "spawn-13", agentId: 13, publish: null },
    });
    expect(postCommit.drained).toEqual([]);
    expect(postCommit.swept).toEqual([]);
  });
});

describe("root transaction collector", () => {
  let pg: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeEach(async () => {
    postCommit.drained.length = 0;
    postCommit.swept.length = 0;
    pg = await createTestDatabase();
  });
  afterEach(async () => {
    await destroyTestDatabase(pg.pglite);
  });

  it("keeps the recovery marker when a deferred publication fails before its transport", async () => {
    const original = browserPublications();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    installBrowserPublications({ ...original, enabled: true });
    try {
      await pg.db.transaction(() => {
        deferPublication("fails before transport", () =>
          Promise.reject(new Error("fanout read failed")),
        );
        return Promise.resolve();
      });
      expect(await pg.db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
    } finally {
      installBrowserPublications(original);
      errors.mockRestore();
    }
  });

  it("keeps the recovery marker when the group's membership fanout fails after its publications", async () => {
    const original = browserPublications();
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    installBrowserPublications({ ...original, enabled: true });
    const order: string[] = [];
    try {
      await pg.db.transaction(() => {
        deferPublication("task frame", (root) =>
          runAuthorizedUiTaskFanout(root, "missing-task", [
            {
              identity: { membershipId: "m1", accountId: "a1", userId: "u1", projectId: "p1" },
              send: () => order.push("send"),
              reject: () => {
                order.push("fanout");
                throw new Error("membership fanout connection lost");
              },
            },
          ]),
        );
        return Promise.resolve();
      });
      await flushBackgroundWork();
      expect(order).toEqual(["fanout"]);
      expect(await pg.db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
    } finally {
      installBrowserPublications(original);
      warnings.mockRestore();
    }
  });

  it("deletes a nested group's marker only after the enclosing fanout scope flushes", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fanout = (fail: boolean) => () =>
      runAuthorizedUiTaskFanout(pg.db, "missing-task", [
        {
          identity: { membershipId: "m1", accountId: "a1", userId: "u1", projectId: "p1" },
          send: () => undefined,
          reject: () => {
            if (fail) throw new Error("membership fanout connection lost");
          },
        },
      ]);
    const markers = () => pg.db.select().from(replicaPublicationRecoveries);
    try {
      const kept = createPublicationBatch();
      await preparePublicationBatch(pg.db, kept);
      await expect(
        withMembershipFanoutBatch(pg.db, async () => {
          await fanout(true)();
          await finishPublicationBatch(pg.db, kept);
          expect(await markers()).toHaveLength(1);
        }),
      ).rejects.toThrow("membership fanout connection lost");
      expect(kept).toMatchObject({ failed: true, sealed: true });
      expect(await markers()).toHaveLength(1);

      const cleaned = createPublicationBatch();
      await preparePublicationBatch(pg.db, cleaned);
      await withMembershipFanoutBatch(pg.db, async () => {
        await fanout(false)();
        await finishPublicationBatch(pg.db, cleaned);
        expect(await markers()).toHaveLength(2);
      });
      expect(cleaned.failed).toBe(false);
      expect(await markers()).toHaveLength(1);
    } finally {
      warnings.mockRestore();
    }
  });

  it("seeds a commit's publication group with its transaction's facts; a rolled-back savepoint drops its seeds", async () => {
    const loaded: string[] = [];
    const seen: (string | object | null)[] = [];
    const lookup = (key: string) =>
      memoizeInPublicationBatch(key, () => {
        loaded.push(key);
        return Promise.resolve(`read ${key}`);
      });
    await pg.db.transaction(async (tx) => {
      expect(seedPublicationMemo(tx, "owner:kept", "seeded kept")).toBe(true);
      await tx
        .transaction((savepoint) => {
          seedPublicationMemo(savepoint, "owner:dropped", "seeded dropped");
          return Promise.reject(new Error("savepoint rolled back"));
        })
        .catch(() => undefined);
      deferPublication("memo probe", async () => {
        seen.push(await lookup("owner:kept"), await lookup("owner:dropped"));
      });
    });
    await flushBackgroundWork();
    expect(seen).toEqual(["seeded kept", "read owner:dropped"]);
    expect(loaded).toEqual(["owner:dropped"]);
    expect(seedPublicationMemo(pg.db, "owner:none", "outside a transaction")).toBe(false);
  });

  it("keeps the enclosing batch's marker when a scope publication fails", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const batch = createPublicationBatch();
    try {
      await preparePublicationBatch(pg.db, batch);
      await runInPublicationBatch(batch, () =>
        withDeferredSpawnDispatch(pg.db, () => {
          deferPublication("fails before transport", () =>
            Promise.reject(new Error("fanout read failed")),
          );
          return Promise.resolve();
        }),
      );
      await finishPublicationBatch(pg.db, batch);
      expect(await pg.db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
    } finally {
      errors.mockRestore();
    }
  });

  it("keeps the marker for a broadcast that joins the group while its finish waits, then fails", async () => {
    const batch = createPublicationBatch();
    await preparePublicationBatch(pg.db, batch);
    const first = Promise.withResolvers<null>();
    const late = Promise.withResolvers<null>();
    const firstSent = runInPublicationBatch(batch, () =>
      publishInPublicationBatch(pg.db, async () => {
        await first.promise;
      }),
    );
    const finished = finishPublicationBatch(pg.db, batch);
    // Once the finish waits on the first broadcast, a detached continuation
    // still sees the live group and broadcasts in it.
    await new Promise((resolve) => setImmediate(resolve));
    const lateSent = runInPublicationBatch(batch, () =>
      publishInPublicationBatch(pg.db, async () => {
        await late.promise;
      }),
    );
    first.resolve(null);
    await firstSent;
    late.reject(new Error("replica transport down"));
    await lateSent;
    await finished;
    expect(batch).toMatchObject({ failed: true, sealed: true });
    expect(await pg.db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
  });

  /** Queue one of each effect, recording when each runs. */
  function queueAll(handle: AppDb, seen: string[], suffix = ""): void {
    deferArmedSpawn({ effectId: `spawn${suffix}`, agentId: 1, publish: null });
    deferPendingInputDrain(2);
    runAfterCommit(handle, "work", () => {
      seen.push(`work${suffix}`);
      return Promise.resolve();
    });
    deferPublication("publication", () => {
      seen.push(`publication${suffix}`);
      return Promise.resolve();
    });
  }

  it("queues every effect until commit, then requests drains on the root handle and publishes", async () => {
    const seen: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await pg.db.transaction(() => {
        // The collector binds to the open transaction, whatever handle a helper holds.
        queueAll(pg.db, seen);
        expect(seen).toEqual([]);
        expect(postCommit.drained).toEqual([]);
        return Promise.resolve();
      });
      await flushBackgroundWork();
      expect(postCommit.swept.map((sweep) => sweep.effectIds)).toEqual([["spawn"]]);
      // The armed agent's spawn consumes its rows; only agent 2 is drained, on the root handle.
      expect(postCommit.drained).toEqual([{ db: pg.db, agentId: 2 }]);
      expect([...seen].sort()).toEqual(["publication", "work"]);
    } finally {
      warn.mockRestore();
    }
  });

  it("unwraps admission for every collected effect at the scope flush", async () => {
    const seen: AppDb[] = [];
    const admitted = withSchedulerAdmission(pg.db, {
      beforeCommit: () => Promise.reject(new WakeupLeaseLostError("test-runtime")),
    });
    await withDeferredSpawnDispatch(admitted, () => {
      deferArmedSpawn({ effectId: "spawn", agentId: 1, publish: null });
      deferPendingInputDrain(2);
      runAfterCommit(admitted, "work", recordHandle(seen));
      deferPublication("publication", recordHandle(seen));
      return Promise.resolve();
    });
    await flushBackgroundWork();
    expect(postCommit.swept[0]?.db).toBe(pg.db);
    expect(postCommit.drained[0]?.db).toBe(pg.db);
    expect(seen).toHaveLength(2);
    for (const handle of seen) expect(handle).toBe(pg.db);
  });

  it("rejects an expired originating transaction and discards its effects", async () => {
    const seen: string[] = [];
    const admitted = withSchedulerAdmission(pg.db, {
      beforeCommit: () => Promise.reject(new WakeupLeaseLostError("test-runtime")),
    });
    await expect(
      admitted.transaction(() => {
        queueAll(admitted, seen);
        return Promise.resolve();
      }),
    ).rejects.toThrow(WakeupLeaseLostError);
    await flushBackgroundWork();
    expect(seen).toEqual([]);
    expect(postCommit.swept).toEqual([]);
    expect(postCommit.drained).toEqual([]);
  });

  it("discards everything a rolled-back transaction queued", async () => {
    const seen: string[] = [];
    await expect(
      pg.db.transaction(() => {
        // The collector binds to the open transaction, whatever handle a helper holds.
        queueAll(pg.db, seen);
        return Promise.reject(new Error("rolled back"));
      }),
    ).rejects.toThrow("rolled back");
    await flushBackgroundWork();
    expect(seen).toEqual([]);
    expect(postCommit.swept).toEqual([]);
    expect(postCommit.drained).toEqual([]);
  });

  it("drops what a failed savepoint queued and keeps the rest", async () => {
    const seen: string[] = [];
    await pg.db.transaction(async (tx) => {
      deferPublication("kept", () => {
        seen.push("kept");
        return Promise.resolve();
      });
      await expect(
        tx.transaction(() => {
          deferPendingInputDrain(9);
          deferPublication("dropped", () => {
            seen.push("dropped");
            return Promise.resolve();
          });
          return Promise.reject(new Error("savepoint rolled back"));
        }),
      ).rejects.toThrow("savepoint rolled back");
    });
    await flushBackgroundWork();
    expect(seen).toEqual(["kept"]);
    expect(postCommit.drained).toEqual([]);
  });

  it("hands a committed transaction's effects to the enclosing scope, which keeps them when it throws", async () => {
    const seen: string[] = [];
    await expect(
      withDeferredSpawnDispatch(pg.db, async () => {
        await pg.db.transaction((tx) => {
          deferPendingInputDrain(5);
          deferPublication("committed", () => {
            seen.push("committed");
            return Promise.resolve();
          });
          void tx;
          return Promise.resolve();
        });
        // Handed over, not flushed: the scope still owns the order.
        expect(postCommit.drained).toEqual([]);
        expect(seen).toEqual([]);
        deferPublication("uncommitted", () => {
          seen.push("uncommitted");
          return Promise.resolve();
        });
        throw new Error("scope failed");
      }),
    ).rejects.toThrow("scope failed");
    expect(postCommit.drained).toEqual([{ db: pg.db, agentId: 5 }]);
    expect(seen).toEqual(["committed"]);
  });

  it("shares one collector and one lane registry with another copy of the modules", async () => {
    const lanes = await import("@/server/engine/pending-input-drain-lanes");
    vi.resetModules();
    const otherCollector = await import("@/server/task-state/effects/deferred-dispatch");
    const otherLanes = await import("@/server/engine/pending-input-drain-lanes");
    expect(otherCollector.deferPublication).not.toBe(deferPublication);
    expect(otherLanes.drainLaneTestHooks).toBe(lanes.drainLaneTestHooks);

    const seen: string[] = [];
    const queueThroughOtherCopy = (handle: AppDb) => {
      otherCollector.deferArmedSpawn({ effectId: "other-spawn", agentId: 3, publish: null });
      otherCollector.deferPendingInputDrain(4);
      otherCollector.runAfterCommit(handle, "other work", () => {
        seen.push("work");
        return Promise.resolve();
      });
      otherCollector.deferPublication("other publication", () => {
        seen.push("publication");
        return Promise.resolve();
      });
    };
    await expect(
      pg.db.transaction(() => {
        queueThroughOtherCopy(pg.db);
        return Promise.reject(new Error("rolled back"));
      }),
    ).rejects.toThrow("rolled back");
    await flushBackgroundWork();
    expect(seen).toEqual([]);
    expect(postCommit.drained).toEqual([]);
    expect(postCommit.swept).toEqual([]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await pg.db.transaction(() => {
        queueThroughOtherCopy(pg.db);
        expect(seen).toEqual([]);
        return Promise.resolve();
      });
      await vi.waitFor(() => {
        expect([...seen].sort()).toEqual(["publication", "work"]);
      });
      expect(postCommit.drained.map((drain) => drain.agentId)).toEqual([4]);
      // The reset registry hands the flush a fresh background-work set; wait on the effect itself.
      await vi.waitFor(() => {
        expect(postCommit.swept.map((sweep) => sweep.effectIds)).toEqual([["other-spawn"]]);
      });
    } finally {
      warn.mockRestore();
    }

    // A pass started through one copy keeps the lane busy for the other.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runs: boolean[] = [];
    const runner = async (
      _agentId: number,
      _request: BackgroundDrainRequest,
      coalesced: boolean,
    ) => {
      runs.push(coalesced);
      if (!coalesced) await held;
      return "sent";
    };
    const request = {
      db: pg.db,
      kind: "dispatch" as const,
      retainSettledConversationRevive: false,
    };
    const first = lanes.requestBackgroundDrain(77, request, runner);
    await expect(otherLanes.requestBackgroundDrain(77, request, runner)).resolves.toBe("queue");
    await expect(otherLanes.requestBackgroundDrain(77, request, runner)).resolves.toBe("queue");
    release();
    await expect(first).resolves.toBe("sent");
    await vi.waitFor(() => {
      expect(runs).toEqual([false, true]);
    });
  });

  it("unwraps a coalesced drain after its requesting scheduler pass ends", async () => {
    const lanes = await import("@/server/engine/pending-input-drain-lanes");
    const entered = Promise.withResolvers<null>();
    const release = Promise.withResolvers<null>();
    const seen: AppDb[] = [];
    let leaseHeld = true;
    const checkLease = vi.fn(() =>
      leaseHeld ? Promise.resolve() : Promise.reject(new WakeupLeaseLostError("test-runtime")),
    );
    const admitted = withSchedulerAdmission(pg.db, { beforeCommit: checkLease });
    const runner = async (
      _agentId: number,
      request: BackgroundDrainRequest,
      coalesced: boolean,
    ) => {
      seen.push(request.db);
      if (!coalesced) {
        entered.resolve(null);
        await release.promise;
      } else {
        await request.db.transaction(async (writer) => {
          await writer.execute(sql`SELECT 1`);
        });
      }
      return "sent";
    };
    const request = {
      db: pg.db,
      kind: "dispatch" as const,
      retainSettledConversationRevive: false,
    };
    const first = lanes.requestBackgroundDrain(79, request, runner);
    try {
      await entered.promise;
      await expect(
        lanes.requestBackgroundDrain(79, { ...request, db: admitted }, runner),
      ).resolves.toBe("queue");
      leaseHeld = false;
      release.resolve(null);
      await expect(first).resolves.toBe("sent");
      await flushBackgroundWork();
      expect(seen).toHaveLength(2);
      expect(seen[1] === pg.db).toBe(true);
      expect(checkLease).not.toHaveBeenCalled();
    } finally {
      release.resolve(null);
      await flushBackgroundWork();
    }
  });

  it("retains admission for an idle drain awaited by its scheduler pass", async () => {
    const lanes = await import("@/server/engine/pending-input-drain-lanes");
    const checkLease = vi.fn(() => Promise.reject(new WakeupLeaseLostError("test-runtime")));
    const admitted = withSchedulerAdmission(pg.db, { beforeCommit: checkLease });
    await expect(
      lanes.requestBackgroundDrain(
        80,
        { db: admitted, kind: "dispatch", retainSettledConversationRevive: false },
        async (_agentId, request, coalesced) => {
          expect(coalesced).toBe(false);
          expect(request.db).toBe(admitted);
          await request.db.transaction(async (writer) => {
            await writer.execute(sql`SELECT 1`);
          });
          return "sent";
        },
      ),
    ).rejects.toThrow(WakeupLeaseLostError);
    expect(checkLease).toHaveBeenCalledTimes(1);
  });

  it("parks an owner's job queued through another module copy behind an earlier reserved row", async () => {
    const lanes = await import("@/server/engine/pending-input-drain-lanes");
    vi.resetModules();
    const otherLanes = await import("@/server/engine/pending-input-drain-lanes");
    expect(otherLanes.DrainYieldToReservedRowError).not.toBe(lanes.DrainYieldToReservedRowError);
    const agentId = 78;
    const request = {
      db: pg.db,
      kind: "dispatch" as const,
      retainSettledConversationRevive: false,
    };
    const runner = () => Promise.resolve("queue");
    try {
      const reservationA = lanes.reservePendingInputForOwner(agentId, "row-a");
      const reservationB = otherLanes.reservePendingInputForOwner(agentId, "row-b");
      const sent: string[] = [];

      // A pass started through this copy is running when B's owner queues through the other copy.
      let releaseRunning!: () => void;
      const running = new Promise<void>((resolve) => {
        releaseRunning = resolve;
      });
      const backgroundPass = lanes.requestBackgroundDrain(agentId, request, async () => {
        await running;
        return "queue";
      });
      const ownerB = otherLanes
        .runDirectDrain(
          agentId,
          () => {
            if (otherLanes.isReservedForAnotherOwner(agentId, "row-a", "row-b"))
              return Promise.reject(new otherLanes.DrainYieldToReservedRowError("row-a"));
            sent.push("owned B");
            return Promise.resolve("sent B");
          },
          { ownedRowId: "row-b", background: request, runner, fallback: "queue" },
        )
        .finally(() => {
          otherLanes.releasePendingInputReservation(reservationB);
        });

      // This copy's lane pump runs B's job; B yields to row A and parks.
      releaseRunning();
      await backgroundPass;
      await vi.waitFor(() => {
        expect(lanes.parkedDrainJobsForTests(agentId)).toBe(1);
      });
      expect(lanes.isReservedForAnotherOwner(agentId, "row-b", undefined)).toBe(true);

      const ownerA = lanes
        .runDirectDrain(
          agentId,
          () => {
            sent.push("owned A");
            return Promise.resolve("sent A");
          },
          { ownedRowId: "row-a", background: request, runner, fallback: "queue" },
        )
        .finally(() => {
          lanes.releasePendingInputReservation(reservationA);
        });
      await expect(ownerA).resolves.toBe("sent A");
      await expect(ownerB).resolves.toBe("sent B");
      expect(sent).toEqual(["owned A", "owned B"]);
      expect(lanes.parkedDrainJobsForTests(agentId)).toBe(0);
      expect(lanes.isReservedForAnotherOwner(agentId, "row-b", undefined)).toBe(false);
    } finally {
      lanes.resetDrainLanesForTests();
    }
  });
});

describe("root card finalization", () => {
  let pg: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeEach(async () => {
    pg = await createTestDatabase();
  });
  afterEach(async () => {
    await destroyTestDatabase(pg.pglite);
  });

  it("shares finalization state with transparent transaction proxies", async () => {
    const fixture = await scaffoldTask(pg.db, { withWorker: false });
    const { db, queries } = observeTestDatabase(pg.pglite);
    const seen: string[] = [];
    const ref = await db.transaction(async (tx) => {
      const proxy = new Proxy(tx, {});
      expect(hasDispatchCollection(proxy)).toBe(true);
      const ref = registerTaskCardUpsert(proxy, fixture);
      collectPrecommitPreparation(proxy, "proxy-preparation", () => {
        seen.push("prepare");
        return Promise.resolve();
      });
      collectPostcommitPublication(proxy, "proxy-publication", () => {
        expect(ref.state).toBe("bound");
        seen.push("publish");
        return Promise.resolve();
      });
      await proxy.transaction(async (child) => {
        expect(hasDispatchCollection(new Proxy(child, {}))).toBe(true);
        await child.execute(sql`SELECT 1`);
      });
      return ref;
    });
    expect(ref.state).toBe("bound");
    expect(seen).toEqual(["prepare", "publish"]);
    expect(queries.filter((query) => query.sql.includes("card_input"))).toHaveLength(1);
  });

  it("binds one final statement after preparations, recovery and ordered checks", async () => {
    const fixture = await scaffoldTask(pg.db, { withWorker: false });
    const { db, queries } = observeTestDatabase(pg.pglite);
    const original = browserPublications();
    installBrowserPublications({ ...original, enabled: true });
    try {
      let bound: number | null = null;
      let lateDemand: Promise<void> = Promise.resolve();
      const ref = await db.transaction(async (tx) => {
        const ref = registerTaskCardUpsert(tx, fixture);
        expect(ref.state).toBe("pending");
        expect(() => ref.value).toThrow("not bound");
        collectPrecommitPreparation(tx, "card-order", async (tx) => {
          await tx.execute(sql`SELECT 'card-preparation'`);
        });
        collectPostcommitPublication(tx, "card-test", () => Promise.resolve());
        registerRootFinalCheck(tx, async (tx) => {
          await tx.execute(sql`SELECT 'card-check-first'`);
          expect(() => registerTaskCardUpsert(tx, fixture)).toThrow("finalization");
          expect(() => {
            registerRootFinalCheck(tx, () => Promise.resolve());
          }).toThrow("finalization");
        });
        registerRootFinalCheck(tx, async (tx) => {
          await tx.execute(sql`SELECT 'card-check-second'`);
        });
        const lateQuery = tx.select().from(tasks).prepare("card-after-final");
        bindCardCursor(tx, ref, (value) => {
          bound = value;
          lateDemand = expect(armTaskDueWork(tx, fixture.taskId)).rejects.toThrow("finalization");
          expect(() => lateQuery.execute()).toThrow("SQL after the final card statement");
          expect(() => tx.select().from(tasks).prepare("fresh-after-final").execute()).toThrow(
            "SQL after the final card statement",
          );
          expect(() => registerTaskCardUpsert(tx, fixture)).toThrow("finalization");
        });
        await tx
          .update(tasks)
          .set({ title: "final card title" })
          .where(eq(tasks.id, fixture.taskId));
        return ref;
      });
      await lateDemand;
      expect(ref.state).toBe("bound");
      expect(ref.value).toBe(bound);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
      expect(task?.cardChangeSeq).toBe(ref.value);
      const beforeCard = queries.findIndex((q) => q.sql.includes("card_input"));
      const prep = queries.findIndex((q) => q.sql.includes("card-preparation"));
      const marker = queries.findIndex((q) =>
        q.sql.startsWith('insert into "replica_publication_recoveries"'),
      );
      const first = queries.findIndex((q) => q.sql.includes("card-check-first"));
      const second = queries.findIndex((q) => q.sql.includes("card-check-second"));
      expect(prep).toBeGreaterThan(-1);
      expect(marker).toBeGreaterThan(prep);
      expect(first).toBeGreaterThan(marker);
      expect(second).toBeGreaterThan(first);
      expect(beforeCard).toBeGreaterThan(second);
      expect(queries.filter((q) => q.sql.includes("card_input"))).toHaveLength(1);
      expect(queries[beforeCard + 1]?.sql).not.toContain("card-after-final");
    } finally {
      installBrowserPublications(original);
    }
  });

  it("keeps successful savepoints pending and discards rolled-back refs, bindings and checks", async () => {
    const fixture = await scaffoldTask(pg.db, { withWorker: false });
    let dropped: CursorRef | undefined;
    const checks: string[] = [];
    const ref = await pg.db.transaction(async (tx) => {
      await expect(
        tx.transaction((child) => {
          dropped = registerTaskCardUpsert(child, fixture);
          bindCardCursor(child, dropped, () => {
            throw new Error("rolled-back binding");
          });
          registerRootFinalCheck(child, () => {
            checks.push("dropped");
            return Promise.resolve();
          });
          return Promise.reject(new Error("savepoint aborted"));
        }),
      ).rejects.toThrow("savepoint aborted");
      const kept = await tx.transaction((child) => {
        const ref = registerTaskCardUpsert(child, fixture);
        registerRootFinalCheck(child, () => {
          checks.push("kept");
          return Promise.resolve();
        });
        return Promise.resolve(ref);
      });
      expect(kept.state).toBe("pending");
      expect(dropped?.state).toBe("discarded");
      return kept;
    });
    expect(ref.state).toBe("bound");
    expect(() => dropped?.value).toThrow("rolled-back");
    expect(checks).toEqual(["kept"]);
  });

  it("rolls back a failing final check and retries a fresh root on 55P03", async () => {
    const fixture = await scaffoldTask(pg.db, { withWorker: false });
    let attempts = 0;
    const refs: CursorRef[] = [];
    await withDbRetry(
      () =>
        pg.db.transaction(async (tx) => {
          attempts++;
          refs.push(registerTaskCardUpsert(tx, fixture));
          await tx
            .update(tasks)
            .set({ title: `attempt ${attempts}` })
            .where(eq(tasks.id, fixture.taskId));
          registerRootFinalCheck(tx, async (tx) => {
            if (attempts === 1)
              await tx.execute(
                sql`DO $$ BEGIN RAISE EXCEPTION 'busy' USING ERRCODE = '55P03'; END $$`,
              );
          });
        }),
      { extraRetryableCodes: new Set(["55P03"]), sleep: () => Promise.resolve() },
    );
    expect(attempts).toBe(2);
    expect(refs.map((ref) => ref.state)).toEqual(["discarded", "bound"]);
    const [task] = await pg.db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
    expect(task?.title).toBe("attempt 2");
  });

  it("orders project counters, preserves multiple intents and merges per-task stamp options", async () => {
    const fixtures = [
      await scaffoldTask(pg.db, { withWorker: false }),
      await scaffoldTask(pg.db, { withWorker: false }),
      await scaffoldTask(pg.db, { withWorker: false }),
    ].sort((a, b) => a.projectId.localeCompare(b.projectId));
    const [a, middle, b] = fixtures;
    if (!a || !middle || !b) throw new Error("Missing project fixtures");
    const { db, queries } = observeTestDatabase(pg.pglite);
    const originalA = await db.select().from(tasks).where(eq(tasks.id, a.taskId));
    const refs = await db.transaction(async (tx) => {
      const missing = registerTaskCardUpsert(tx, { ...middle, taskId: "missing-middle" });
      const b1 = registerTaskCardUpsert(tx, b, { touchUpdatedAt: false, armDueWork: false });
      const a1 = registerTaskCardUpsert(tx, a, { touchUpdatedAt: false, armDueWork: false });
      const a2 = registerTaskCardUpsert(tx, a, { touchUpdatedAt: false, armDueWork: false });
      await tx.execute(sql`SELECT 'still no counter'`);
      return { a1, a2, b1, missing };
    });
    expect(refs.missing.state).toBe("dropped");
    expect(refs.a2.value).toBe((refs.a1.value ?? 0) + 1);
    const [taskA] = await db.select().from(tasks).where(eq(tasks.id, a.taskId));
    expect(taskA?.cardChangeSeq).toBe(refs.a2.value);
    expect(taskA?.updatedAt).toEqual(originalA[0]?.updatedAt);
    const statement = queries.find((q) => q.sql.includes("card_input"));
    expect(statement?.sql).toContain(
      'HAVING count(*) > (SELECT count(*) FROM "card_counter_0") * 0',
    );
    const parameters = statement?.params ?? [];
    const sorted = fixtures.map((fixture) => fixture.projectId);
    // The last parameters belong to the sorted counter CTEs, after the intent VALUES.
    expect(parameters.slice(-9)).toEqual([
      sorted[0],
      sorted[0],
      sorted[0],
      sorted[1],
      sorted[1],
      sorted[1],
      sorted[2],
      sorted[2],
      sorted[2],
    ]);
    expect(statement?.sql).toContain(
      'HAVING count(*) > (SELECT count(*) FROM "card_counter_1") * 0',
    );
  });

  it("drops upserts for deleted tasks, journals deletes and raises floors without a sequence", async () => {
    const fixture = await scaffoldTask(pg.db, { withWorker: false });
    const [before] = await pg.db
      .select()
      .from(projectTaskCardCounters)
      .where(eq(projectTaskCardCounters.projectId, fixture.projectId));
    const refs = await pg.db.transaction(async (tx) => {
      const upsert = registerTaskCardUpsert(tx, fixture);
      const deletion = registerTaskCardDelete(tx, fixture);
      await tx.delete(tasks).where(eq(tasks.id, fixture.taskId));
      registerCardFloor(tx, fixture.projectId, before?.seq ?? 0);
      return { upsert, deletion };
    });
    expect(refs.upsert.state).toBe("dropped");
    expect(refs.upsert.value).toBeNull();
    expect(refs.deletion.value).toBe((before?.seq ?? 0) + 1);
    const changes = await pg.db
      .select()
      .from(taskCardChanges)
      .where(eq(taskCardChanges.taskId, fixture.taskId));
    expect(changes.map((row) => row.kind)).toEqual(["delete"]);
    const [after] = await pg.db
      .select()
      .from(projectTaskCardCounters)
      .where(eq(projectTaskCardCounters.projectId, fixture.projectId));
    expect(after?.seq).toBe(refs.deletion.value);
    expect(after?.journalFloorSeq).toBe(before?.seq);
    await pg.db.transaction((tx) => {
      registerCardFloor(tx, fixture.projectId, before?.seq ?? 0);
      return Promise.resolve();
    });
    const [floorOnly] = await pg.db
      .select()
      .from(projectTaskCardCounters)
      .where(eq(projectTaskCardCounters.projectId, fixture.projectId));
    expect(floorOnly?.seq).toBe(after?.seq);
  });

  it("does not allocate a counter for a missing task and rejects uncollected handles", async () => {
    const fixture = await scaffoldTask(pg.db, { withWorker: false });
    const [before] = await pg.db
      .select()
      .from(projectTaskCardCounters)
      .where(eq(projectTaskCardCounters.projectId, fixture.projectId));
    const ref = await pg.db.transaction((tx) =>
      Promise.resolve(registerTaskCardUpsert(tx, { ...fixture, taskId: "missing" })),
    );
    expect(ref.state).toBe("dropped");
    const [after] = await pg.db
      .select()
      .from(projectTaskCardCounters)
      .where(eq(projectTaskCardCounters.projectId, fixture.projectId));
    expect(after?.seq).toBe(before?.seq);
    expect(() => registerTaskCardUpsert(pg.db, fixture)).toThrow("collecting transaction");
    await expect(
      pg.db.transaction((tx) => executeFinalCardCursorStatement(tx, [])),
    ).rejects.toThrow("root final-statement scope");
  });
});

it("invalidates bound refs and rolls back when synchronous final binding fails", async () => {
  const pg = await createTestDatabase();
  try {
    const fixture = await scaffoldTask(pg.db, { withWorker: false });
    let ref: CursorRef | undefined;
    const [before] = await pg.db
      .select()
      .from(projectTaskCardCounters)
      .where(eq(projectTaskCardCounters.projectId, fixture.projectId));
    await expect(
      pg.db.transaction((tx) => {
        ref = registerTaskCardUpsert(tx, fixture);
        bindCardCursor(tx, ref, () => {
          throw new Error("binding failed");
        });
        return Promise.resolve();
      }),
    ).rejects.toThrow("binding failed");
    expect(ref?.state).toBe("discarded");
    const [after] = await pg.db
      .select()
      .from(projectTaskCardCounters)
      .where(eq(projectTaskCardCounters.projectId, fixture.projectId));
    expect(after?.seq).toBe(before?.seq);
  } finally {
    await destroyTestDatabase(pg.pglite);
  }
});
