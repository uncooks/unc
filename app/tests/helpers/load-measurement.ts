import { AsyncLocalStorage } from "node:async_hooks";
import { RuntimeSignalLanes } from "@/server/runtime/signal-lanes";
import { appendFileSync } from "node:fs";
import type { Pool } from "pg";
import type { ObservedPostgresQuery, PostgresDriverObservation } from "./postgres";

function distribution(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
  return {
    mean: values.length ? values.reduce((n, v) => n + v, 0) / values.length : 0,
    p50: at(0.5),
    p95: at(0.95),
    max: at(1),
  };
}

/** Own every load operation from launch through teardown, including its first failure. */
export class LoadOperations {
  private readonly pending = new Set<Promise<void>>();
  private readonly failureSignal = Promise.withResolvers<undefined>();
  private failure: { cause: Error } | undefined;
  readonly failed = this.failureSignal.promise;

  track(operation: Promise<void>): void {
    const observed = operation.then(
      () => undefined,
      (cause: Error) => {
        if (!this.failure) {
          this.failure = { cause };
          this.failureSignal.resolve(undefined);
        }
      },
    );
    this.pending.add(observed);
    void observed.then(() => this.pending.delete(observed));
  }

  throwIfFailed(): void {
    if (this.failure) throw this.failure.cause;
  }

  async settle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }
}

/** Continuous, measurement-only evidence. Budget trace resets do not reset this journal. */
export function createLoadMeasurement(pool: Pool, observer: Pool, path: string) {
  const lane = new AsyncLocalStorage<{ laneId: number }>();
  let laneSequence = 0;
  let window = "setup";
  let stopped = false;
  let sampling: Promise<void> | undefined;
  let attempted = 0;
  let completed = 0;
  let missed = 0;
  const intervalMs = 100;
  const checkoutMs: number[] = [];
  const handlers = new Map<string, number[]>();
  const laneTimes = new Map<string, number[]>();
  const laneTypes = new Map<number, string>();
  const opQueries = new Map<string, number>();
  const opTxMs = new Map<string, number>();
  const txStarts = new Map<number, number>();
  const lockWaits = new Map<
    string,
    { samples: number; target: string; blockers: Map<string, number> }
  >();
  const append = (map: Map<string, number[]>, key: string, value: number) => {
    const values = map.get(key) ?? [];
    values.push(value);
    map.set(key, values);
  };
  const history = new Map<number, ObservedPostgresQuery[]>();
  const spans = new Map<
    number,
    { client: number; transaction: number; op?: string; openedAt: number; closedAt?: number }[]
  >();
  const emit = (type: string, data: object) => {
    if (stopped) return;
    if (
      type === "operation-end" &&
      "op" in data &&
      typeof data.op === "string" &&
      "startedAt" in data &&
      typeof data.startedAt === "number" &&
      window !== "setup"
    ) {
      const type = data.op.split("#")[0] ?? data.op;
      append(handlers, type, performance.now() - data.startedAt);
      const currentLane = lane.getStore();
      if (currentLane) laneTypes.set(currentLane.laneId, type);
    }
    appendFileSync(
      path,
      `${JSON.stringify({ type, at: performance.now(), window, ...lane.getStore(), ...data })}\n`,
    );
  };
  const normalize = (sql: string) => sql.trim().replace(/\s+/g, " ").toLowerCase();
  // Resolve against the observation interval, not the backend's state when the observer returns.
  const identity = (pid: number, startedAt: number, endedAt: number, statement?: string) => {
    const sql = statement === undefined ? undefined : normalize(statement);
    const candidates = (history.get(pid) ?? []).filter(
      (query) =>
        query.issuedAt <= endedAt &&
        (query.completedAt === undefined || query.completedAt >= startedAt) &&
        (sql === undefined || normalize(query.sql).startsWith(sql)),
    );
    if (candidates.length === 1) {
      const query = candidates[0];
      if (!query) throw new Error("measurement candidate missing");
      return {
        client: query.client,
        transaction: query.transaction,
        op: query.label,
        queryIssuedAt: query.issuedAt,
        sql: query.sql,
      };
    }
    const owners = (spans.get(pid) ?? []).filter(
      (span) =>
        span.openedAt <= startedAt && (span.closedAt === undefined || span.closedAt >= endedAt),
    );
    if (!candidates.length && owners.length === 1)
      return { ...owners[0], transactionOwnerOnly: true, sql: statement };
    return {
      unresolved: true,
      candidateQueries: candidates.map((query) => ({
        client: query.client,
        transaction: query.transaction,
        op: query.label,
        queryIssuedAt: query.issuedAt,
      })),
    };
  };
  const sample = () => {
    attempted++;
    if (sampling) {
      missed++;
      emit("sample-skipped", { attempted, missed });
      return sampling;
    }
    const startedAt = performance.now();
    emit("pool", { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount });
    sampling = (async () => {
      try {
        const { rows } = await observer.query<{
          pid: number;
          wait_event_type: string;
          wait_event: string;
          query: string;
          blockers: number[];
          blocker_activity: { pid: number; query: string; state: string }[];
        }>(`SELECT a.pid, a.wait_event_type, a.wait_event, a.query, pg_blocking_pids(a.pid) AS blockers,
          (SELECT coalesce(json_agg(json_build_object('pid', b.pid, 'query', b.query, 'state', b.state)), '[]')
            FROM pg_stat_activity b WHERE b.pid = ANY(pg_blocking_pids(a.pid))) AS blocker_activity
          FROM pg_stat_activity a WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
            AND a.state = 'active' AND a.wait_event IS NOT NULL`);
        const endedAt = performance.now();
        for (const row of rows) {
          if (row.wait_event_type !== "Lock") continue;
          const entry = lockWaits.get(row.query) ?? {
            samples: 0,
            target: row.wait_event,
            blockers: new Map<string, number>(),
          };
          entry.samples++;
          for (const pid of row.blockers) {
            const sql =
              row.blocker_activity.find((b) => b.pid === pid)?.query ??
              `unresolved backend ${String(pid)}`;
            entry.blockers.set(sql, (entry.blockers.get(sql) ?? 0) + 1);
          }
          lockWaits.set(row.query, entry);
        }
        completed++;
        emit("lock-sample", {
          harnessOnly: true,
          startedAt,
          endedAt,
          rows: rows.map((row) => ({
            ...row,
            driver: identity(row.pid, startedAt, endedAt, row.query),
            blockerDrivers: row.blockers.map((pid) => ({
              pid,
              ...identity(
                pid,
                startedAt,
                endedAt,
                row.blocker_activity.find((b) => b.pid === pid)?.query,
              ),
            })),
          })),
        });
      } catch (error) {
        emit("sample-error", { harnessOnly: true, startedAt, error: String(error) });
      } finally {
        sampling = undefined;
      }
    })();
    return sampling;
  };
  emit("measurement-start", { intervalMs, harnessOnlyObserver: true });
  const timer = setInterval(() => {
    void sample();
  }, intervalMs);
  return {
    observe(event: PostgresDriverObservation) {
      const query = event.query;
      if (
        event.type === "checkout-end" &&
        event.checkout?.acquiredAt !== undefined &&
        window !== "setup"
      )
        checkoutMs.push(event.checkout.acquiredAt - event.checkout.issuedAt);
      if (query && window !== "setup") {
        const op = query.label ?? "unscoped";
        if (event.type === "query-start") {
          opQueries.set(op, (opQueries.get(op) ?? 0) + 1);
          if (query.kind === "begin" && query.transaction !== null)
            txStarts.set(query.transaction, query.issuedAt);
        }
        if (
          event.type === "query-end" &&
          query.transaction !== null &&
          (query.kind === "commit" ||
            (query.kind === "rollback" && !/^rollback\s+to\b/i.test(query.sql)))
        ) {
          const start = txStarts.get(query.transaction);
          if (start !== undefined)
            opTxMs.set(op, (opTxMs.get(op) ?? 0) + (query.completedAt ?? event.at) - start);
          txStarts.delete(query.transaction);
        }
      }
      if (query?.backendPid !== undefined) {
        if (event.type === "query-start") {
          const queries = history.get(query.backendPid) ?? [];
          queries.push(query);
          history.set(query.backendPid, queries);
          if (query.kind === "begin" && query.transaction !== null) {
            const owners = spans.get(query.backendPid) ?? [];
            owners.push({
              client: query.client,
              transaction: query.transaction,
              op: query.label,
              openedAt: query.issuedAt,
            });
            spans.set(query.backendPid, owners);
          }
        } else if (event.type === "query-end") {
          if (
            query.kind === "commit" ||
            (query.kind === "rollback" && !/^rollback\s+to\b/i.test(query.sql))
          ) {
            const owner = spans
              .get(query.backendPid)
              ?.findLast((span) => span.transaction === query.transaction);
            if (owner) owner.closedAt = query.completedAt ?? event.at;
          }
        }
      }
      // Origin label survives a change of window; JSON snapshots cannot be mutated later.
      emit(event.type, event);
    },
    event: emit,
    installLanes() {
      // oxlint-disable-next-line typescript/unbound-method -- invoke with receiver and restore exact method.
      const original = RuntimeSignalLanes.prototype.schedule;
      RuntimeSignalLanes.prototype.schedule = function (
        ...args: Parameters<RuntimeSignalLanes["schedule"]>
      ) {
        const queuedAt = performance.now();
        const laneId = ++laneSequence;
        const [key, run, coalescing] = args;
        emit("lane-enqueue", {
          laneId,
          queuedAt,
          key: typeof key === "string" ? key : "resolved-async",
        });
        return original.call(
          this,
          key,
          () =>
            lane.run({ laneId }, async () => {
              const startedAt = performance.now();
              emit("lane-start", { queuedAt, startedAt });
              try {
                await run();
              } finally {
                emit("lane-end", { queuedAt, startedAt });
                const type = laneTypes.get(laneId);
                if (type) append(laneTimes, type, performance.now() - startedAt);
              }
            }),
          coalescing,
        );
      };
      return () => {
        RuntimeSignalLanes.prototype.schedule = original;
      };
    },
    setWindow(next: string) {
      emit("boundary", { next });
      window = next;
    },
    async summary() {
      await sample();
      return {
        poolCheckoutMs: distribution(checkoutMs),
        types: Object.fromEntries(
          [...handlers].map(([type, values]) => [
            type.replace(/^signal:/, ""),
            {
              count: values.length,
              handlerMs: distribution(values),
              laneMs: distribution(laneTimes.get(type) ?? []),
              queryCount: distribution(
                [...opQueries].filter(([op]) => op.split("#")[0] === type).map(([, n]) => n),
              ),
              transactionMs: distribution(
                [...opTxMs].filter(([op]) => op.split("#")[0] === type).map(([, n]) => n),
              ),
            },
          ]),
        ),
        topLockWaits: [...lockWaits]
          .sort((a, b) => b[1].samples - a[1].samples)
          .slice(0, 10)
          .map(([statement, entry]) => ({
            statement,
            target: entry.target,
            samples: entry.samples,
            blockers: [...entry.blockers]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 3)
              .map(([statement, samples]) => ({ statement, samples })),
          })),
      };
    },
    async flush(outcome: string) {
      await sample();
      emit("checkpoint", { outcome, intervalMs, attempted, completed, missed });
    },
    async stop() {
      clearInterval(timer);
      if (sampling) await sampling;
      emit("measurement-stop", { intervalMs, attempted, completed, missed });
      stopped = true;
    },
  };
}
