import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "vitest";
import { isNull } from "drizzle-orm";
import { events } from "@/server/db/schema";
import { buildChunkNeighborGraph } from "@/server/engine/memory/embedding/graph";
import { claimDueRows, claimDueRowsQuery } from "@/server/scheduler/due-work";
import { followupRepairColumns } from "@/server/scheduler/due-work-columns";
import type { PostgresSession, PostgresTestEnv } from "./postgres";

/** Opt-in local measurement against the disposable PostgreSQL container. */
export function backendAnonymousKiB(session: PostgresSession): number | null {
  const container = process.env.UNC_PG_BENCH_CONTAINER;
  if (!container) return null;
  const status = execFileSync(
    "docker",
    ["exec", container, "cat", `/proc/${String(session.pid)}/status`],
    { encoding: "utf8" },
  );
  const value = /^RssAnon:\s+(\d+) kB$/m.exec(status)?.[1];
  if (!value) throw new Error("missing backend anonymous memory");
  return Number(value);
}

function timings(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? null;
  return {
    count: sorted.length,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    maxMs: sorted.at(-1) ?? null,
  };
}

/** Run identical 1 Hz polling windows on fresh backends, with an optional graph writer. */
export async function measurePolling(
  env: PostgresTestEnv,
  projectId: string,
  phase: "missing-stats-jit-on" | "missing-stats-local-off" | "analyzed-local-off",
  graph: boolean,
): Promise<void> {
  const poll = await env.session(`${phase} poll graph=${String(graph)}`);
  const graphSession = graph ? await env.session(`${phase} graph`) : null;
  const options = {
    ...followupRepairColumns,
    limit: 4,
    extraPredicate: isNull(events.followupInputEnqueuedAt),
  };
  await poll.query("SET jit = on; SET jit_above_cost = 100000");
  const beforeKiB = backendAnonymousKiB(poll);
  const graphBeforeKiB = graphSession ? backendAnonymousKiB(graphSession) : null;
  const pollTimes: number[] = [];
  const graphTimes: number[] = [];
  const graphState: { stopped: boolean; failure: Error | null } = { stopped: false, failure: null };
  const rebuild = (async () => {
    if (!graphSession) return;
    try {
      while (!graphState.stopped) {
        const start = performance.now();
        const result = await buildChunkNeighborGraph(graphSession.db, projectId);
        expect(result.chunks).toBe(2600);
        expect(result.edges).toBeGreaterThan(0);
        graphTimes.push(performance.now() - start);
      }
    } catch (error) {
      graphState.failure = error instanceof Error ? error : new Error(String(error));
    }
  })();
  let firstPollKiB: number | null = null;
  try {
    for (let n = 0; n < 12; n += 1) {
      const start = performance.now();
      if (phase === "missing-stats-jit-on") {
        // Full claim transaction with the session JIT policy. The empty claim has no row fetch.
        const result = await poll.db.transaction((tx) => tx.execute(claimDueRowsQuery(options)));
        expect(result.rows).toEqual([]);
      } else {
        expect(await claimDueRows(poll.db, options)).toEqual([]);
      }
      pollTimes.push(performance.now() - start);
      if (n === 0) firstPollKiB = backendAnonymousKiB(poll);
      if (n < 11) await delay(Math.max(0, 1000 - (performance.now() - start)));
    }
  } finally {
    graphState.stopped = true;
    await rebuild;
    console.info(
      "poll benchmark",
      JSON.stringify({
        phase,
        graph,
        poll: timings(pollTimes),
        graphRebuild: timings(graphTimes),
        pollAnonymousKiB: {
          before: beforeKiB,
          first: firstPollKiB,
          after: backendAnonymousKiB(poll),
        },
        graphAnonymousKiB: {
          before: graphBeforeKiB,
          after: graphSession ? backendAnonymousKiB(graphSession) : null,
        },
      }),
    );
    await poll.end();
    await graphSession?.end();
  }
  if (graphState.failure) throw graphState.failure;
  if (graph) expect(graphTimes.length).toBeGreaterThan(0);
}
