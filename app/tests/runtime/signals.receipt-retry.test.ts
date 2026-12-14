import { withRuntimeFencedFrameRetry } from "@/server/runtime/fenced-frame-retry";
import {
  collectCommitEffects,
  deferPublication,
} from "@/server/task-state/effects/deferred-dispatch";
import { SHARED_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import {
  currentPublicationBatch,
  preparePublicationBatch,
  publishInPublicationBatch,
  type PublicationBatch,
} from "@/server/replica/publication-batch";
import { replicaPublicationRecoveries } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { describe, expect, it, vi } from "vitest";
import {
  retainPreparedArtifactAfterCommit,
  withRuntimeSignalReceiptRetry,
} from "@/server/runtime/signals";

describe("runtime signal receipt retry effects", () => {
  it("leaves committed frame effects with the surrounding commit owner", async () => {
    const publish = vi.fn(() => Promise.resolve());
    const collected = await collectCommitEffects("scope", () =>
      withRuntimeFencedFrameRetry(() => {
        deferPublication("frame", publish);
        return Promise.resolve("committed");
      }),
    );
    expect(collected.ok).toBe(true);
    expect(collected.effects.publications).toHaveLength(1);
    expect(publish).not.toHaveBeenCalled();
  });

  it("rebuilds fenced-frame collectors and publishes only the committed attempt", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const sleep = vi.fn(() => Promise.resolve());
      const published: number[] = [];
      let attempts = 0;
      await expect(
        withRuntimeFencedFrameRetry(
          () => {
            const attempt = ++attempts;
            expect(
              deferPublication("frame", () => {
                published.push(attempt);
                return Promise.resolve();
              }),
            ).toBe(true);
            if (attempt === 1)
              return Promise.reject(Object.assign(new Error("lock timeout"), { code: "55P03" }));
            return Promise.resolve("committed");
          },
          { sleep, random: () => 0 },
        ),
      ).resolves.toBe("committed");
      expect(attempts).toBe(2);
      expect(sleep).toHaveBeenCalledWith(100);
      expect(published).toEqual([2]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not replay a committed fenced frame when its publication fails", async () => {
    const { pglite } = await createTestDatabase();
    const publish = vi.fn(() =>
      Promise.reject(Object.assign(new Error("lock timeout"), { code: "55P03" })),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let attempts = 0;
    try {
      await withRuntimeFencedFrameRetry(() => {
        attempts += 1;
        deferPublication("frame", publish);
        return Promise.resolve();
      });
      expect(attempts).toBe(1);
      expect(publish).toHaveBeenCalledOnce();
    } finally {
      error.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("discards failed-attempt effects and runs the committed attempt once", async () => {
    const firstEffect = vi.fn(() => Promise.resolve());
    const committedEffect = vi.fn(() => Promise.resolve());
    let attempts = 0;

    const result = await withRuntimeSignalReceiptRetry({ $client: null }, (defer) => {
      attempts += 1;
      defer(attempts === 1 ? firstEffect : committedEffect);
      if (attempts === 1) {
        return Promise.reject(Object.assign(new Error("deadlock detected"), { code: "40P01" }));
      }
      return Promise.resolve("committed");
    });

    expect(result).toBe("committed");
    expect(attempts).toBe(2);
    expect(firstEffect).not.toHaveBeenCalled();
    expect(committedEffect).toHaveBeenCalledTimes(1);
  });

  it("retries a 55P03 lock timeout with a fresh receipt effect queue", async () => {
    const timedOut = vi.fn(() => Promise.resolve());
    const committed = vi.fn(() => Promise.resolve());
    const sleep = vi.fn(() => Promise.resolve());
    let attempts = 0;
    const result = await withRuntimeSignalReceiptRetry(
      { $client: null },
      (defer) => {
        attempts += 1;
        defer(attempts < 3 ? timedOut : committed);
        if (attempts < 3) {
          const lockTimeout = new Error("canceling statement due to lock timeout");
          return Promise.reject(Object.assign(lockTimeout, { code: "55P03" }));
        }
        return Promise.resolve("committed");
      },
      { sleep, random: () => 0 },
    );
    expect(result).toBe("committed");
    expect(attempts).toBe(3);
    expect(sleep.mock.calls).toEqual([[100], [200]]);
    expect(timedOut).not.toHaveBeenCalled();
    expect(committed).toHaveBeenCalledTimes(1);
  });

  it("propagates a persistent 55P03 after the receipt retry budget", async () => {
    const sleep = vi.fn(() => Promise.resolve());
    let attempts = 0;
    await expect(
      withRuntimeSignalReceiptRetry(
        { $client: null },
        () => {
          attempts += 1;
          return Promise.reject(Object.assign(new Error("lock timeout"), { code: "55P03" }));
        },
        { sleep, random: () => 0 },
      ),
    ).rejects.toMatchObject({
      name: "LockContentionBusyError",
      message: "busy, try again",
      cause: { code: "55P03" },
    });
    expect(attempts).toBe(9);
    expect(sleep.mock.calls).toEqual(
      [100, 200, 400, 800, 1_600, 3_200, 6_400, 12_800].map((ms) => [ms]),
    );
  });

  it("retries terminal leases with a fresh receipt effect queue", async () => {
    const rolledBack = vi.fn(() => Promise.resolve());
    const committed = vi.fn(() => Promise.resolve());
    let attempts = 0;
    await expect(
      withRuntimeSignalReceiptRetry({ $client: null }, (defer) => {
        attempts += 1;
        defer(attempts === 1 ? rolledBack : committed);
        if (attempts === 1) return Promise.reject(new TaskTerminalLeaseBusyError("replacement"));
        return Promise.resolve("committed");
      }),
    ).resolves.toBe("committed");
    expect(attempts).toBe(2);
    expect(rolledBack).not.toHaveBeenCalled();
    expect(committed).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("terminal lease exhaustion publishes nothing, root=%s", async (root) => {
    const rolledBack = vi.fn(() => Promise.resolve());
    let attempts = 0;
    const clock = useFakeContentionClock();
    try {
      await expect(
        withRuntimeSignalReceiptRetry(root ? { $client: null } : {}, (defer) => {
          attempts += 1;
          defer(rolledBack);
          return Promise.reject(new TaskTerminalLeaseBusyError("replacement"));
        }),
      ).rejects.toBeInstanceOf(TaskTerminalLeaseBusyError);
    } finally {
      clock.restore();
    }
    expect(attempts).toBe(root ? SHARED_POLICY_ATTEMPTS : 1);
    expect(rolledBack).not.toHaveBeenCalled();
  });

  it.each(["deadlock", "terminal-lease"] as const)(
    "keeps each attempt's root out of the receipt batch and shares one receipt marker after a %s retry",
    async (retry) => {
      const { db, pglite } = await createTestDatabase();
      const receiptBatches: (PublicationBatch | undefined)[] = [];
      let attempts = 0;
      const broadcast = vi.fn(() => Promise.resolve());
      try {
        await withRuntimeSignalReceiptRetry(db, (defer) =>
          db.transaction(() => {
            attempts += 1;
            // The root owns its own group; its marker commits with it.
            expect(currentPublicationBatch()).toBeUndefined();
            if (attempts === 1) {
              if (retry === "terminal-lease") throw new TaskTerminalLeaseBusyError("replacement");
              throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
            }
            for (let index = 0; index < 2; index += 1)
              defer(async () => {
                receiptBatches.push(currentPublicationBatch());
                await publishInPublicationBatch(db, broadcast);
                expect(await db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
              });
            return Promise.resolve();
          }),
        );
        expect(attempts).toBe(2);
        expect(broadcast).toHaveBeenCalledTimes(2);
        const [first, second] = receiptBatches;
        expect(first).toBeDefined();
        expect(second).toBe(first);
        expect(first).toMatchObject({ failed: false, sealed: true });
        expect(first?.markerIds).toHaveLength(1);
        expect(await db.select().from(replicaPublicationRecoveries)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("retains the committed batch marker when a deferred publication fails without retrying the receipt", async () => {
    const { db, pglite } = await createTestDatabase();
    let attempts = 0;
    try {
      await withRuntimeSignalReceiptRetry(db, async (defer) => {
        attempts += 1;
        const batch = currentPublicationBatch();
        if (!batch) throw new Error("missing receipt publication batch");
        await db.transaction((tx) => preparePublicationBatch(tx, batch));
        defer(() =>
          publishInPublicationBatch(db, () => Promise.reject(new Error("transport lost"))),
        );
        defer(() => publishInPublicationBatch(db, () => Promise.resolve()));
      });
      expect(attempts).toBe(1);
      expect(await db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("contains a failed post-commit effect and continues the effect queue", async () => {
    const error = new Error("runtime command rejected");
    const failedEffect = vi.fn(() => Promise.reject(error));
    const followingEffect = vi.fn(() => Promise.resolve());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      withRuntimeSignalReceiptRetry({ $client: null }, (defer) => {
        defer(failedEffect);
        defer(followingEffect);
        return Promise.resolve("committed");
      }),
    ).resolves.toBe("committed");

    expect(failedEffect).toHaveBeenCalledTimes(1);
    expect(followingEffect).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[signals] post-commit runtime effect failed:", error);
    warn.mockRestore();
  });

  it("does not detach post-commit effects from receipt handling", async () => {
    const started = Promise.withResolvers<undefined>();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });

    const receipt = withRuntimeSignalReceiptRetry({ $client: null }, (defer) => {
      defer(async () => {
        started.resolve(undefined);
        await blocked;
      });
      return Promise.resolve("committed");
    });

    try {
      await started.promise;
      let settled = false;
      void receipt.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      release();
      await expect(receipt).resolves.toBe("committed");
    } finally {
      release();
      await receipt;
    }
  });

  it("retains a committed artifact when verification fails", async () => {
    const error = new Error("pool unavailable");
    const removeFile = vi.fn(() => Promise.resolve());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      retainPreparedArtifactAfterCommit(() => Promise.reject(error), removeFile),
    ).resolves.toBeUndefined();

    expect(removeFile).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "[signals] committed artifact verification failed; retaining file:",
      error,
    );
    warn.mockRestore();
  });

  it("retains a committed artifact after its publication effect fails", async () => {
    const publicationError = new Error("publication failed");
    const removeFile = vi.fn(() => Promise.resolve());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await withRuntimeSignalReceiptRetry({ $client: null }, (defer) => {
      defer(() => Promise.reject(publicationError));
      return Promise.resolve();
    });
    await retainPreparedArtifactAfterCommit(() => Promise.resolve(true), removeFile);

    expect(removeFile).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "[signals] post-commit runtime effect failed:",
      publicationError,
    );
    warn.mockRestore();
  });

  it("removes an artifact file when its row did not commit", async () => {
    const removeFile = vi.fn(() => Promise.resolve());

    await retainPreparedArtifactAfterCommit(() => Promise.resolve(false), removeFile);

    expect(removeFile).toHaveBeenCalledTimes(1);
  });
});
