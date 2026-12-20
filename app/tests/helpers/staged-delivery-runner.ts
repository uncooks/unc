import { drizzle } from "drizzle-orm/node-postgres";
import { expect, vi } from "vitest";
import { appRelations } from "@/server/db/schema";
import { createStagedForgeDeliveryJob } from "@/server/integrations/routing/processor";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { registerDueWorkJob, startDueWorkRunner } from "@/server/scheduler/due-work";
import { barrier, instrumentPostgresPool, type PostgresTestEnv } from "./postgres";
import { sqlCounts, sqlMark, sqlSlice } from "./sql-budget";

interface Turn {
  source: "startup" | "scheduled" | "unscheduled";
  at: number;
  claimed: string[];
  lockedClaim: boolean;
  cost: ReturnType<typeof sqlCounts>;
}

interface StagedRunnerObservation {
  turns: Turn[];
  scheduled: number[];
  ran: string[];
  completed: string[];
  firstCompletion: Promise<void>;
  advance(ms: number): Promise<void>;
}

/** Isolate the staged job's live SQL from the producer and runtime pools. */
export async function withStagedDeliveryRunner<T>(
  env: PostgresTestEnv,
  body: (worker: StagedRunnerObservation) => Promise<T>,
): Promise<T> {
  const pool = env.pool(4);
  const trace = instrumentPostgresPool(pool);
  const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
  const job = createStagedForgeDeliveryJob(db);
  const turns: Turn[] = [];
  const scheduled: number[] = [];
  const ran: string[] = [];
  const completed: string[] = [];
  const errors: Error[] = [];
  const firstCompletion = barrier();
  const started = barrier();
  let claimCount = 0;
  let scheduledClaim = false;
  let active: Promise<void> | undefined;
  const start = Date.now();
  const elapsed = () => Date.now() - start;
  const unregister = registerDueWorkJob({
    ...job,
    onScheduledPoll: () => {
      scheduled.push(elapsed());
      scheduledClaim = true;
    },
    claim: (...args) => {
      const at = elapsed();
      const source = claimCount++ === 0 ? "startup" : scheduledClaim ? "scheduled" : "unscheduled";
      scheduledClaim = false;
      const before = sqlMark(trace);
      const result = job.claim(...args).then((claimed) => {
        const { queries, checkouts } = sqlSlice(trace, before);
        turns.push({
          source,
          at,
          claimed: claimed.map((row) => row.id),
          lockedClaim: queries.some(({ sql }) => /for update\b[\s\S]*skip locked/i.test(sql)),
          cost: sqlCounts(queries, checkouts),
        });
        return claimed;
      });
      // Await real SQL after the fake timer fires; don't advance time while it runs.
      active = result.then(
        () => undefined,
        () => undefined,
      );
      started.release();
      return result;
    },
    run: (...args) => {
      ran.push(args[0].id);
      return job.run(...args);
    },
    complete: async (...args) => {
      await job.complete(...args);
      completed.push(args[0].id);
      firstCompletion.release();
    },
  });
  vi.useFakeTimers({ now: start, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  trace.start();
  const runner = startDueWorkRunner(db, { onError: (_, error) => errors.push(error) });
  const joinClaim = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await active;
    // Allow the runner's continuations to arm the next deadline.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(errors).toEqual([]);
  };
  try {
    await started.wait;
    await joinClaim();
    return await body({
      turns,
      scheduled,
      ran,
      completed,
      firstCompletion: firstCompletion.wait,
      advance: async (ms) => {
        await vi.advanceTimersByTimeAsync(ms);
        await joinClaim();
      },
    });
  } finally {
    try {
      await runner.stop();
      expect(errors).toEqual([]);
    } finally {
      vi.useRealTimers();
      trace.stop();
      unregister();
    }
  }
}

/** At +3000ms the quiet job's next slot is +7000ms. A wake would shorten it to +4000ms. */
export async function expectIndependentStagedDelivery(
  worker: StagedRunnerObservation,
  settle: () => Promise<void>,
): Promise<void> {
  await worker.advance(1000);
  await worker.advance(2000);
  expect(worker.scheduled).toEqual([1000, 3000]);
  await settle();
  await worker.advance(1000);
  expect(worker.scheduled).toEqual([1000, 3000]);
  expect(worker.turns.map(({ source, at }) => [source, at])).toEqual([
    ["startup", 0],
    ["scheduled", 1000],
    ["scheduled", 3000],
  ]);
  await worker.advance(3000);
  expect(worker.scheduled).toEqual([1000, 3000, 7000]);
  expect(worker.turns).toHaveLength(4);
  expect(worker.turns.at(-1)).toMatchObject({ source: "scheduled", at: 7000, claimed: [] });
  expect(worker.ran).toEqual([]);
  expect(worker.completed).toEqual([]);
}
