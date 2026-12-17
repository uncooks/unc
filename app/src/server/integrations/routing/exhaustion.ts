import { sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import { runInBackground } from "@/server/engine/background";
import { flushCommitEffects } from "@/server/engine/spawn-repair";
import { guardExhaustionCommit } from "@/server/scheduler/dispatch-collection";
import type { Tx } from "@/server/task-state/tx";
import {
  collectCommitEffects,
  handOffCommittedEffects,
} from "@/server/task-state/effects/deferred-dispatch";

interface Position {
  id: string;
  sortKey?: string;
}
interface Stream {
  after?: Position;
  inspected: number;
  quota: number;
}
interface Sweep {
  running: boolean;
  next: number;
  streams: Stream[];
  busy: string[];
}

const owners = new WeakMap<AppDb, Map<string, Sweep>>();
class Cutoff extends Error {}

export function exhaustionDeadline() {
  return performance.now() + 5000;
}

/**
 * Forward service is at least half the page, once per rotation per stream.
 * Doubling the restart prefix spends less than another prefix on revisits.
 * Thus sustained earlier arrivals must stay below 8 mailbox, 4 decision or
 * 50/6 delivery identities per completed poll (discount partial visits).
 * Overload can delay unseen keys; the database, not this cache, owns retries.
 */
export async function sweepExhaustion(
  db: AppDb,
  options: {
    name: string;
    size: number;
    lockMs: number;
    signal?: AbortSignal;
    deadline?: number;
    probe?: (tx: AppDb) => Promise<boolean>;
    pages: ((tx: AppDb, limit: number, after?: Position) => Promise<Position[]>)[];
    settle: (tx: Tx, id: string) => Promise<void>;
  },
) {
  const { name, size, signal, pages, deadline = exhaustionDeadline() } = options;
  signal?.throwIfAborted();
  const byName = owners.get(db) ?? new Map<string, Sweep>();
  owners.set(db, byName);
  const state: Sweep = byName.get(name) ?? {
    running: false,
    next: 0,
    busy: [],
    streams: pages.map(() => ({ inspected: 0, quota: 4 * size })),
  };
  if (state.running || performance.now() >= deadline) return;
  byName.set(name, state);
  state.running = true;
  const check = () => {
    signal?.throwIfAborted();
    if (performance.now() >= deadline) throw new Cutoff();
  };
  async function bounded<T>(fn: (tx: Tx) => Promise<T>) {
    check();
    const result = await db.transaction(async (tx) => {
      check();
      guardExhaustionCommit(tx, check);
      const ms = Math.max(1, Math.floor(deadline - performance.now()));
      await tx.execute(sql`SELECT set_config('jit','off',true),
        set_config('lock_timeout',${String(Math.min(options.lockMs, ms))},true),
        set_config('statement_timeout',${String(ms)},true)`);
      check();
      const value = await fn(tx);
      check();
      return value;
    });
    return result;
  }

  const visited = new Set<string>();
  async function inspect(id: string) {
    check();
    if (visited.has(id)) return;
    visited.add(id);
    const collected = await collectCommitEffects("scope", () =>
      bounded((tx) => options.settle(tx, id)),
    );
    if (!collected.ok) {
      try {
        collected.rethrow();
      } catch (error) {
        if (describeDbError(error)?.code !== "55P03") throw error;
        return "busy";
      }
    }
    const effects = handOffCommittedEffects(collected.effects);
    runInBackground("routing exhaustion publication", () =>
      flushCommitEffects(db, effects, {
        awaitStarted: true,
        retainSettledConversationRevive: true,
      }),
    );
    return undefined;
  }

  async function run() {
    try {
      if (
        options.probe &&
        !state.busy.length &&
        !state.streams.some((stream) => stream.after) &&
        !(await options.probe(db))
      )
        return;
      let left = size;
      const retryEnd = (performance.now() + deadline) / 2;
      const retries = Math.min(state.busy.length, Math.floor(size / 2));
      for (let i = 0; i < retries && performance.now() < retryEnd; i++) {
        const id = state.busy[0];
        if (!id) break;
        const busy = await inspect(id);
        state.busy.shift();
        if (busy) state.busy.push(id);
        left--;
      }
      const start = state.next;
      state.next = (start + 1) % pages.length;
      for (let i = 0; i < pages.length && left; i++) {
        const index = (start + i) % pages.length;
        const stream = state.streams[index];
        const page = pages[index];
        if (!stream || !page) throw new Error("Missing exhaustion stream");
        const limit = Math.min(left, stream.quota - stream.inspected);
        check();
        const rows = await page(db, limit, stream.after);
        check();
        for (const row of rows) {
          const busy = await inspect(row.id);
          if (busy && state.busy.length < size && !state.busy.includes(row.id))
            state.busy.push(row.id);
          stream.after = row;
          stream.inspected++;
          left--;
        }
        if (rows.length < limit || stream.inspected >= stream.quota) {
          stream.after = undefined;
          stream.inspected = 0;
          stream.quota = rows.length < limit ? 4 * size : stream.quota * 2;
        }
      }
    } catch (error) {
      if (error instanceof Cutoff) return;
      const cause = describeDbError(error);
      if (
        cause?.code === "57014" &&
        cause.message?.includes("statement timeout") &&
        deadline - performance.now() <= 1
      )
        return;
      throw error;
    } finally {
      state.running = false;
    }
  }

  // Pool acquisition itself can outlast the poll. Only the actual database
  // exit releases ownership. A detached checkout fails check() before any work.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detached = false;
  try {
    await Promise.race([
      run().catch((error: Error) => {
        if (!detached) throw error;
        if (!signal?.aborted)
          console.error("Detached exhaustion failed", name, describeDbError(error)?.code);
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(
          () => {
            detached = true;
            resolve();
          },
          Math.ceil(deadline - performance.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  signal?.throwIfAborted();
}
