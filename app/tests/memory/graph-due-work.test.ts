import { attachFixtureRepository } from "../helpers/fixtures";
import {
  MemoryWorkBudget,
  resolveMemoryWorkConcurrency,
} from "@/server/scheduler/memory-work-budget";
import { applyMemoryIndex } from "@/server/engine/memory/embedding/incremental";
import {
  dueWorkOutcome,
  registerDueWorkJob,
  idleDueWorkPollForTests,
} from "@/server/scheduler/due-work";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  accounts,
  memories,
  memoryChunks,
  memoryChunkNeighbors,
  memoryGraphWork,
  memoryGraphDirty,
  memoryKinds,
  projects,
} from "@/server/db/schema";
import {
  clearChunkGraphRefresh,
  MEMORY_GRAPH_LEASE_MS,
  MEMORY_GRAPH_RENEW_INTERVAL_MS,
  MemoryGraphLeaseExpiredError,
  readChunkGraphClaim,
  runMemoryGraphRefresh,
} from "@/server/engine/memory/embedding/graph-refresh";
import {
  buildChunkNeighborGraph,
  refreshChunkNeighborGraph,
} from "@/server/engine/memory/embedding/graph";
import {
  armMemoryGraphWork,
  recordMemoryGraphChunkRemoval,
  recordMemoryGraphDirty,
} from "@/server/scheduler/due-work-producers";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

async function markGraphDirty(
  db: AppDbOrTx,
  projectId: string,
  options: Parameters<typeof armMemoryGraphWork>[2] = {},
) {
  const ids = await db
    .select({ id: memories.id })
    .from(memories)
    .where(eq(memories.projectId, projectId));
  await recordMemoryGraphDirty(db, projectId, ["test-tombstone", ...ids.map((row) => row.id)]);
  await armMemoryGraphWork(db, projectId, options);
}
import { createMemoryGraphRefreshJob } from "@/server/scheduler/due-work-jobs";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must } from "../helpers/assert";

const NOW = new Date("2030-01-01T00:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let projectId: string;

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  const accountId = ulid();
  projectId = ulid();
  await db.insert(accounts).values({ id: accountId, slug: "graph-due", createdAt: NOW });
  await db.insert(projects).values({
    id: projectId,
    accountId,
    slug: "graph-due",
  });
  await attachFixtureRepository(
    db,
    { accountId: accountId, projectId: projectId },
    { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "123" },
  );
});
afterEach(async () => destroyTestDatabase(pglite));

async function work() {
  const [row] = await db
    .select()
    .from(memoryGraphWork)
    .where(eq(memoryGraphWork.projectId, projectId));
  return must(row, "graph work");
}

const success = dueWorkOutcome(null);
const emptyGraph = () => Promise.resolve({ chunks: 0, edges: 0 });

describe("graph due-work revisions and leases", () => {
  it("rolls back initial demand and leaves an existing revision unchanged after a rollback", async () => {
    const fail = new Error("writer rolled back");
    await expect(
      db.transaction(async (tx) => {
        await markGraphDirty(tx, projectId, { now: NOW });
        throw fail;
      }),
    ).rejects.toBe(fail);
    expect(await db.select().from(memoryGraphWork)).toEqual([]);
    await markGraphDirty(db, projectId, { now: NOW });
    const original = await work();
    await expect(
      db.transaction(async (tx) => {
        await markGraphDirty(tx, projectId, { now: at(500) });
        throw fail;
      }),
    ).rejects.toBe(fail);
    expect(await work()).toEqual(original);
  });

  it("resets the two-second debounce but caps continuous writes at ten seconds", async () => {
    await markGraphDirty(db, projectId, { now: NOW });
    expect(await work()).toMatchObject({
      dirtySince: NOW,
      writtenAt: NOW,
      revision: 1,
      availableAt: at(2000),
    });
    await markGraphDirty(db, projectId, { now: at(1000) });
    expect(await work()).toMatchObject({
      dirtySince: NOW,
      writtenAt: at(1000),
      revision: 2,
      availableAt: at(3000),
    });
    await markGraphDirty(db, projectId, { now: at(8500) });
    await markGraphDirty(db, projectId, { now: at(9900) });
    expect(await work()).toMatchObject({
      dirtySince: NOW,
      writtenAt: at(9900),
      revision: 4,
      availableAt: at(10000),
    });
    const rebuild = vi.fn(emptyGraph);
    const job = createMemoryGraphRefreshJob(db, { rebuild });
    expect(await job.claim(db, { now: at(9999), limit: 1 })).toEqual([]);
    const item = must((await job.claim(db, { now: at(10000), limit: 1 }))[0], "ceiling claim");
    expect(item.row).toMatchObject({
      revision: 4,
      availableAt: null,
      claimUntil: at(10000 + MEMORY_GRAPH_LEASE_MS),
    });
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("keeps a clean row and increments revision even for writes at the same timestamp", async () => {
    await markGraphDirty(db, projectId, { now: NOW });
    const job = createMemoryGraphRefreshJob(db, { now: () => at(2000), rebuild: emptyGraph });
    const item = must((await job.claim(db, { now: at(2000), limit: 1 }))[0], "claim");
    expect(await job.run(item)).toEqual({ next: null });
    await job.complete(item, success);
    expect(await work()).toMatchObject({
      revision: 1,
      dirtySince: null,
      writtenAt: null,
      availableAt: null,
      claimToken: null,
      claimUntil: null,
    });
    expect(await readChunkGraphClaim(db, projectId)).toEqual([]);
    await markGraphDirty(db, projectId, { now: at(3000) });
    await markGraphDirty(db, projectId, { now: at(3000) });
    expect(await work()).toMatchObject({
      revision: 3,
      dirtySince: at(3000),
      writtenAt: at(3000),
      availableAt: at(5000),
    });
    await clearChunkGraphRefresh(db, projectId, {
      claim: [{ memoryId: "test-tombstone", revision: 1 }],
    });
    expect(await readChunkGraphClaim(db, projectId)).toHaveLength(1);
  });

  it("keeps a newer revision and its reset debounce through completion", async () => {
    await markGraphDirty(db, projectId, { now: NOW });
    const rebuild = vi.fn(async () => {
      await markGraphDirty(db, projectId, { now: at(2500) });
      return { chunks: 0, edges: 0 };
    });
    const job = createMemoryGraphRefreshJob(db, { now: () => at(3000), rebuild });
    const item = must((await job.claim(db, { now: at(2000), limit: 1 }))[0], "claim");
    expect(await job.run(item)).toEqual({ next: null });
    expect(await work()).toMatchObject({
      revision: 2,
      availableAt: at(4500),
      claimToken: item.row.claimToken,
    });
    await markGraphDirty(db, projectId, { now: at(3500) });
    await job.complete(item, success);
    expect(await work()).toMatchObject({
      revision: 3,
      dirtySince: NOW,
      writtenAt: at(3500),
      availableAt: at(5500),
      claimToken: null,
      claimUntil: null,
    });
  });

  it("keeps a producer's new dirty window between success settlement and generic completion", async () => {
    await markGraphDirty(db, projectId, { now: NOW });
    const job = createMemoryGraphRefreshJob(db, { now: () => at(2000), rebuild: emptyGraph });
    const item = must((await job.claim(db, { now: at(2000), limit: 1 }))[0], "claim");
    await job.run(item);
    expect(await readChunkGraphClaim(db, projectId)).toEqual([]);
    await markGraphDirty(db, projectId, { now: at(2500) });
    await job.complete(item, success);
    expect(await work()).toMatchObject({
      revision: 2,
      dirtySince: at(2500),
      availableAt: at(4500),
      claimToken: null,
    });
  });

  it("a reindex claim survives a concurrent refresh completion and a later write", async () => {
    await markGraphDirty(db, projectId, { now: NOW });
    const captured = await readChunkGraphClaim(db, projectId);
    const job = createMemoryGraphRefreshJob(db, { now: () => at(2000), rebuild: emptyGraph });
    const item = must((await job.claim(db, { now: at(2000), limit: 1 }))[0], "claim");
    await job.run(item);
    await job.complete(item, success);
    await markGraphDirty(db, projectId, { now: at(2500) });
    await clearChunkGraphRefresh(db, projectId, { claim: captured });
    await clearChunkGraphRefresh(db, projectId, { claim: [] });
    expect(await work()).toMatchObject({
      revision: 2,
      dirtySince: at(2500),
      availableAt: at(4500),
    });
    await clearChunkGraphRefresh(db, projectId, {
      claim: await readChunkGraphClaim(db, projectId),
    });
    expect(await work()).toMatchObject({
      revision: 2,
      dirtySince: null,
      writtenAt: null,
      availableAt: null,
    });
  });

  it("a stale worker cannot settle or complete the replacement's unchanged revision", async () => {
    await markGraphDirty(db, projectId, { now: NOW });
    const now = at(2001 + MEMORY_GRAPH_LEASE_MS);
    const job = createMemoryGraphRefreshJob(db, { now: () => now, rebuild: emptyGraph });
    const old = must((await job.claim(db, { now: at(2000), limit: 1 }))[0], "old claim");
    expect(await job.claim(db, { now, limit: 1 })).toEqual([]);
    const replacement = must(
      (await job.claim(db, { now: new Date(now.getTime() + 1000), limit: 1 }))[0],
      "replacement claim",
    );
    expect(replacement.row.revision).toBe(old.row.revision);
    expect(replacement.row.claimToken).not.toBe(old.row.claimToken);
    const before = await work();
    await expect(job.run(old)).rejects.toBeInstanceOf(MemoryGraphLeaseExpiredError);
    await job.complete(old, success);
    expect(await work()).toEqual(before);
    await job.run(replacement);
    await job.complete(replacement, success);
    expect(await readChunkGraphClaim(db, projectId)).toEqual([]);
  });

  it("throws on expiry immediately before settlement and generic failure completion rearms retry", async () => {
    await markGraphDirty(db, projectId, { now: NOW });
    let now = at(2000);
    const rebuild = vi.fn(() => {
      now = at(2000 + MEMORY_GRAPH_LEASE_MS);
      return Promise.resolve({ chunks: 0, edges: 0 });
    });
    const job = createMemoryGraphRefreshJob(db, { now: () => now, rebuild });
    const item = must((await job.claim(db, { now, limit: 1 }))[0], "claim");
    await expect(job.run(item)).rejects.toBeInstanceOf(MemoryGraphLeaseExpiredError);
    expect(await work()).toMatchObject({
      dirtySince: NOW,
      availableAt: null,
      claimToken: item.row.claimToken,
    });
    await job.complete(item, { retryable: "execution_failed" });
    expect(await work()).toMatchObject({
      dirtySince: NOW,
      availableAt: new Date(now.getTime() + 1000),
      claimToken: null,
      claimUntil: null,
    });
    expect(await job.claim(db, { now, limit: 1 })).toEqual([]);
    expect(await job.claim(db, { now: new Date(now.getTime() + 1000), limit: 1 })).toHaveLength(1);
  });

  it("renews a live lease on each build hook through a long rebuild", async () => {
    await markGraphDirty(db, projectId, { now: NOW });
    let now = at(2000);
    const rebuild: typeof buildChunkNeighborGraph = async (_db, _project, options) => {
      now = at(200000);
      await must(options?.onBatch, "lease hook")();
      expect((await work()).claimUntil).toEqual(at(200000 + MEMORY_GRAPH_LEASE_MS));
      now = at(400000);
      await must(options?.onBatch, "lease hook")();
      expect((await work()).claimUntil).toEqual(at(400000 + MEMORY_GRAPH_LEASE_MS));
      return { chunks: 0, edges: 0 };
    };
    const job = createMemoryGraphRefreshJob(db, { now: () => now, rebuild });
    const item = must((await job.claim(db, { now, limit: 1 }))[0], "claim");
    await job.run(item);
    await job.complete(item, success);
    expect(await readChunkGraphClaim(db, projectId)).toEqual([]);
  });

  it("renews from batch hooks only once the renewal interval has passed", async () => {
    await markGraphDirty(db, projectId, { now: NOW });
    let now = at(2000);
    const rebuild: typeof buildChunkNeighborGraph = async (_db, _project, options) => {
      const hook = must(options?.onBatch, "lease hook");
      const claimed = (await work()).claimUntil;
      expect(claimed).toEqual(at(2000 + MEMORY_GRAPH_LEASE_MS));
      now = at(2000 + MEMORY_GRAPH_RENEW_INTERVAL_MS - 1);
      await hook();
      await hook();
      expect((await work()).claimUntil).toEqual(claimed);
      now = at(2000 + MEMORY_GRAPH_RENEW_INTERVAL_MS);
      await hook();
      expect((await work()).claimUntil).toEqual(
        at(2000 + MEMORY_GRAPH_RENEW_INTERVAL_MS + MEMORY_GRAPH_LEASE_MS),
      );
      return { chunks: 0, edges: 0 };
    };
    const job = createMemoryGraphRefreshJob(db, { now: () => now, rebuild });
    const item = must((await job.claim(db, { now, limit: 1 }))[0], "claim");
    await job.run(item);
    await job.complete(item, success);
    expect(await readChunkGraphClaim(db, projectId)).toEqual([]);
  });

  it.each(["expired", "replaced"] as const)(
    "aborts build hook work after the lease is %s",
    async (loss) => {
      await markGraphDirty(db, projectId, { now: NOW });
      let now = at(2000);
      const afterHook = vi.fn();
      const rebuild: typeof buildChunkNeighborGraph = async (_db, _project, options) => {
        if (loss === "expired") now = at(2000 + MEMORY_GRAPH_LEASE_MS);
        else {
          // Live, and past the renewal interval: the next hook renews and sees it.
          now = at(2000 + MEMORY_GRAPH_RENEW_INTERVAL_MS);
          await db
            .update(memoryGraphWork)
            .set({ claimToken: "replacement" })
            .where(eq(memoryGraphWork.projectId, projectId));
        }
        await must(options?.onBatch, "lease hook")();
        afterHook();
        return { chunks: 0, edges: 0 };
      };
      const job = createMemoryGraphRefreshJob(db, { now: () => now, rebuild });
      const item = must((await job.claim(db, { now, limit: 1 }))[0], "claim");
      await expect(job.run(item)).rejects.toBeInstanceOf(MemoryGraphLeaseExpiredError);
      expect(afterHook).not.toHaveBeenCalled();
      expect((await work()).dirtySince).toEqual(NOW);
    },
  );

  it("rejects a row without a claim token before rebuilding", async () => {
    await markGraphDirty(db, projectId, { now: NOW });
    const rebuild = vi.fn(emptyGraph);
    await expect(runMemoryGraphRefresh(db, await work(), NOW, { rebuild })).rejects.toThrow(
      "claim token missing",
    );
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("calls the lease hook for an empty graph", async () => {
    const onBatch = vi.fn(() => Promise.resolve());
    expect(await buildChunkNeighborGraph(db, projectId, { onBatch })).toEqual({
      chunks: 0,
      edges: 0,
    });
    expect(onBatch).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "calls the lease hook after batches and final validation with repair %s",
    async (repair) => {
      const kindId = ulid();
      await db
        .insert(memoryKinds)
        .values({ id: kindId, projectId, name: "entity", description: "Entity" });
      const vector = Array.from({ length: 384 }, (_unused, index) => (index === 0 ? 1 : 0));
      for (let seq = 1; seq <= 2; seq += 1) {
        const memoryId = ulid();
        await db.insert(memories).values({
          id: memoryId,
          projectId,
          seq,
          kindId,
          description: `Memory ${String(seq)}`,
          content: "Graph test memory",
          createdAt: NOW,
          updatedAt: NOW,
        });
        await db.insert(memoryChunks).values({
          id: ulid(),
          memoryId,
          chunkIndex: 0,
          kind: "entity",
          text: "Graph test memory",
          charStart: 0,
          charEnd: 17,
          vector,
        });
      }
      let firstSource: string | undefined;
      let calls = 0;
      const onBatch = vi.fn(async () => {
        calls += 1;
        if (repair && calls === 1) {
          await db
            .delete(memoryChunkNeighbors)
            .where(eq(memoryChunkNeighbors.chunkId, must(firstSource, "completed source")));
        }
      });
      expect(
        await buildChunkNeighborGraph(db, projectId, {
          insertBatchSize: 1,
          onBatch,
          hooks: {
            afterBatchWrite: (sources) => {
              firstSource ??= sources[0];
              return Promise.resolve();
            },
          },
        }),
      ).toEqual({
        chunks: 2,
        edges: 2,
      });
      expect(onBatch).toHaveBeenCalledTimes(repair ? 4 : 3);
    },
  );
});

it("keeps transactional dirty records independent of work rows, and recovers a missed post-commit arm", async () => {
  await db.transaction((tx) => recordMemoryGraphDirty(tx, projectId, ["first"]));
  expect(await db.select().from(memoryGraphWork)).toEqual([]);
  const job = createMemoryGraphRefreshJob(db, { rebuild: emptyGraph });
  const stop = registerDueWorkJob(job);
  try {
    expect(await idleDueWorkPollForTests(db, job.name, NOW)).toBe(false);
    expect((await work()).availableAt).toEqual(at(2000));
  } finally {
    stop();
  }
  const item = must((await job.claim(db, { now: at(2000), limit: 1 }))[0], "recovered demand");
  await recordMemoryGraphDirty(db, projectId, ["late"]);
  await job.run(item);
  await job.complete(item, success);
  expect((await readChunkGraphClaim(db, projectId)).map((r) => r.memoryId)).toEqual(["late"]);
  const next = must((await job.claim(db, { now: at(2001), limit: 1 }))[0], "remaining demand");
  await job.run(next);
  await job.complete(next, success);
  expect(await readChunkGraphClaim(db, projectId)).toEqual([]);
});

it("records only a deleted memory and leaves its incoming sources filled", async () => {
  const kindId = ulid();
  await db
    .insert(memoryKinds)
    .values({ id: kindId, projectId, name: "entity", description: "Entity" });
  const vector = Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
  const ids = [ulid(), ulid(), ulid()];
  for (const [i, id] of ids.entries()) {
    await db
      .insert(memories)
      .values({ id, projectId, seq: i + 1, kindId, description: id, content: id });
    await db.transaction((tx) =>
      applyMemoryIndex(tx, id, {
        descriptionVector: vector,
        chunks: [
          { chunkIndex: 0, kind: "entity", text: id, charStart: 0, charEnd: id.length, vector },
        ],
      }),
    );
  }
  await buildChunkNeighborGraph(db, projectId);
  await clearChunkGraphRefresh(db, projectId, { claim: await readChunkGraphClaim(db, projectId) });
  const deleted = must(ids[0], "deleted source");
  await db.transaction(async (tx) => {
    await recordMemoryGraphChunkRemoval(tx, projectId, [deleted]);
    await tx.delete(memories).where(eq(memories.id, deleted));
  });
  const dirty = await readChunkGraphClaim(db, projectId);
  expect(dirty.map((r) => r.memoryId)).toEqual([deleted]);
  await refreshChunkNeighborGraph(db, projectId, { memoryIds: dirty.map((r) => r.memoryId) });
  // Two survivors, one edge each: the delete also lowered their expected fan-out to 1.
  expect(await db.select().from(memoryChunkNeighbors)).toHaveLength(2);
  expect(await db.select().from(memoryGraphDirty)).toHaveLength(1);
});

it("uses a CPU-scaled configurable FIFO budget and releases permits after failure", async () => {
  expect(resolveMemoryWorkConcurrency(undefined, 7)).toBe(3);
  expect(resolveMemoryWorkConcurrency("2", 20)).toBe(2);
  expect(resolveMemoryWorkConcurrency("0", 1)).toBe(1);
  expect(resolveMemoryWorkConcurrency("1.5", 4)).toBe(2);
  const budget = new MemoryWorkBudget(2);
  let active = 0;
  let max = 0;
  const entered: number[] = [];
  const releases: (() => void)[] = [];
  const runs = Array.from({ length: 6 }, (_, i) =>
    budget.run(async () => {
      entered.push(i);
      active += 1;
      max = Math.max(max, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      if (i === 1) throw new Error("retryable graph failure");
    }),
  );
  const settled = Promise.allSettled(runs);
  expect(entered).toEqual([0, 1]);
  while (entered.length < 6 || releases.length > 0) {
    releases.shift()?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await settled;
  expect(entered).toEqual([0, 1, 2, 3, 4, 5]);
  expect(max).toBe(2);
});
