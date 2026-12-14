/* oxlint-disable typescript/no-restricted-types -- Transparent pinned driver lifecycle and overload forwarding. */
/* oxlint-disable typescript/unbound-method -- Driver originals are restored by identity. */
import pg from "pg";
import type { AnyRelations } from "drizzle-orm";
import { NodePgSession, NodePgTransaction } from "drizzle-orm/node-postgres";
import { inspect } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { tupleHash } from "./core";
import { profileRuntime } from "./context";

// Pinned pg 8 query lifecycle; these runtime hooks are not declared by @types/pg.
interface DriverQuery extends pg.Query {
  text?: string;
  name?: string;
  values?: unknown[];
  callback?: (error: Error | undefined, result: unknown) => void;
  handleCommandComplete: (...args: unknown[]) => void;
  handleReadyForQuery: (...args: unknown[]) => void;
  handleError: (error: Error & { position?: string }, ...args: unknown[]) => void;
}
/** Entry metadata is captured before lazy Drizzle execution/checkout, never counted here. */
function withOrigin<T>(text: string, run: () => T, controls?: string[]): T {
  const runtime = profileRuntime(),
    parent = runtime?.als.getStore(),
    target = runtime?.route(parent);
  if (!runtime || !target || parent?.entry === text) return run();
  const shapes = controls ?? target.collector.split(text).map((s) => s.sql);
  let capture = false;
  for (const sql of new Set(shapes))
    capture = target.collector.sample(target.bucket, sql) || capture;
  const limit = Error.stackTraceLimit;
  let origin: readonly string[] = [];
  if (capture) {
    try {
      Error.stackTraceLimit = 50;
      origin =
        new Error().stack
          ?.split("\n")
          .filter((s) => /[/\\]src[/\\]/.test(s))
          .slice(0, 5) ?? [];
    } finally {
      Error.stackTraceLimit = limit;
    }
    // Transaction control after checkout has no synchronous application caller.
    if (!origin.length && parent?.entry === "transaction") origin = parent.origin ?? [];
  }
  const token = parent?.token ?? {
    collector: target.collector,
    bucket: target.bucket,
    ended: { value: false },
  };
  return runtime.als.run({ token, origin, entry: text }, run);
}
const key = Symbol.for("unc.sql-profile.pg.v1");
/** One owner per driver prototype, including shared-module files. */
export function installPostgresProfiler(): () => void {
  const prototype = pg.Client.prototype;
  if (Reflect.get(prototype, key))
    return () => {
      /* Another installer owns the hook. */
    };
  const original = prototype.query;
  const origins = new WeakMap<
    pg.Query,
    () => ReturnType<NonNullable<ReturnType<typeof profileRuntime>>["route"]>
  >();
  const emit = prototype.emit;
  const ownsEmit = Object.hasOwn(prototype, "emit");
  const patchedEmit = new Proxy(emit, {
    apply(target, receiver: pg.Client, args: unknown[]) {
      if (
        args[0] === "notice" &&
        process.env.UNC_SQL_PROFILE_EXPLAIN_READY === "1" &&
        !process.env.CI
      ) {
        const query = Reflect.get(receiver, "_activeQuery") as pg.Query | undefined;
        const origin = query ? origins.get(query)?.() : undefined;
        const notice = args[1];
        if (
          origin &&
          notice &&
          typeof notice === "object" &&
          "message" in notice &&
          typeof notice.message === "string" &&
          notice.message.includes("plan:")
        ) {
          (origin.collector.data.slowPlans ??= []).push({
            database: receiver.database ?? "(unknown)",
            plan: origin.collector
              .split(notice.message)
              .map((s) => s.sql)
              .join("; "),
          });
        }
      }
      return Reflect.apply(target, receiver, args) as boolean;
    },
  });
  prototype.emit = patchedEmit;
  const connect = pg.Pool.prototype.connect;
  const patchedConnect = new Proxy(connect, {
    apply(target, receiver: pg.Pool, args: unknown[]) {
      const callback = args[0];
      if (typeof callback === "function")
        args[0] = AsyncLocalStorage.bind(
          (...values: unknown[]) => Reflect.apply(callback, receiver, values) as unknown,
        );
      return Reflect.apply(target, receiver, args) as unknown;
    },
  });
  pg.Pool.prototype.connect = patchedConnect;
  const poolQuery = pg.Pool.prototype.query;
  const patchedPoolQuery = new Proxy(poolQuery, {
    apply(target, receiver: pg.Pool, args: unknown[]) {
      const input = args[0];
      const text =
        typeof input === "string"
          ? input
          : input && typeof input === "object" && "text" in input && typeof input.text === "string"
            ? input.text
            : "";
      return withOrigin(text, () => Reflect.apply(target, receiver, args) as unknown);
    },
  });
  pg.Pool.prototype.query = patchedPoolQuery;
  const patched = new Proxy(original, {
    // oxlint-disable-next-line typescript/no-restricted-types -- Transparent pg overload forwarding.
    apply(target, receiver: pg.Client, args: unknown[]) {
      const runtime = profileRuntime(),
        scope = runtime?.als.getStore();
      const destination = runtime?.route(scope);
      if (!destination || args[0] == null) return Reflect.apply(target, receiver, args) as unknown;
      const input = args[0];
      // Custom streaming query implementations retain their own protocol lifecycle.
      if (typeof input === "object" && "submit" in input && !(input instanceof pg.Query))
        return Reflect.apply(target, receiver, args) as unknown;
      const query = (
        input instanceof pg.Query ? input : Reflect.construct(pg.Query, args)
      ) as DriverQuery;
      if (input instanceof pg.Query && !query.callback && typeof args.at(-1) === "function")
        query.callback = args.at(-1) as DriverQuery["callback"];
      if (query.callback && typeof query.callback !== "function")
        throw new TypeError("callback is not a function");
      if (typeof input === "object" && "query_timeout" in input)
        Reflect.set(query, "query_timeout", input.query_timeout);
      const text =
        (query.text === "" ? undefined : query.text) ??
        (query.name
          ? (receiver.connection as pg.Connection & { parsedStatements: Record<string, string> })
              .parsedStatements[query.name]
          : "") ??
        "";
      return withOrigin(text, () => {
        const scope = runtime?.als.getStore();
        const { collector, bucket } = destination;
        const originScope = scope ?? { token: { collector, bucket, ended: { value: false } } };
        origins.set(query, () => (collector.closed ? runtime?.route(originScope) : destination));
        const shapes = collector.split(text);
        const entries: { sql: string; hash: string; failed: boolean }[] = [];
        const hash = query.values?.length
          ? tupleHash(
              inspect(query.values, {
                depth: null,
                sorted: true,
                customInspect: false,
                getters: false,
                maxArrayLength: null,
                maxStringLength: null,
              }),
            )
          : undefined;
        const sites = scope?.origin ?? [];
        const start = performance.now();
        let finished = false;
        const finish = (error?: Error & { position?: string }) => {
          if (finished) return;
          finished = true;
          if (error) {
            // oxlint-disable-next-line typescript/no-misused-spread -- PostgreSQL positions count Unicode code points.
            const offset = [...text].slice(0, Number(error.position) - 1).join("").length;
            const shape = error.position
              ? shapes.find((s) => s.start <= offset && offset <= s.end)
              : shapes[entries.length];
            if (shape)
              entries.push({ sql: shape.sql, hash: hash ?? tupleHash(shape.text), failed: true });
          }
          // Re-route an immutable origin if the file closed while the call was pending.
          const routed = collector.closed ? runtime?.route(originScope) : destination;
          if (routed)
            routed.collector.record(
              routed.bucket,
              entries,
              performance.now() - start,
              sites,
              shapes.length > 1 ? shapes.map((s) => s.sql) : undefined,
            );
        };
        const command = query.handleCommandComplete;
        query.handleCommandComplete = function (...params) {
          const shape = shapes[entries.length];
          if (shape)
            entries.push({ sql: shape.sql, hash: hash ?? tupleHash(shape.text), failed: false });
          command.apply(this, params);
        };
        const callback = query.callback;
        let promise: Promise<unknown> | undefined;
        if (!callback && !(input instanceof pg.Query)) {
          promise = new Promise((resolve, reject) => {
            query.callback = (error, result) => {
              finish(error ?? undefined);
              if (error) reject(error);
              else resolve(result);
            };
          });
        } else {
          const ready = query.handleReadyForQuery,
            failure = query.handleError;
          query.handleReadyForQuery = function (...params) {
            finish();
            ready.apply(this, params);
          };
          query.handleError = function (error, ...params) {
            finish(error);
            failure.call(this, error, ...params);
          };
        }
        try {
          const result: unknown = Reflect.apply(target, receiver, [query]);
          return promise ?? (input instanceof pg.Query ? result : undefined);
        } catch (error) {
          finish(new Error("Driver query rejected"));
          throw error;
        }
      });
    },
  });
  const prepare = NodePgSession.prototype.prepareQuery;
  const patchedPrepare: typeof prepare = function (
    this: NodePgSession<AnyRelations>,
    ...args: Parameters<typeof prepare>
  ) {
    return withOrigin(args[0].sql, () => {
      const runtime = profileRuntime(),
        origin = runtime?.als.getStore();
      const prepared = prepare.apply(this, args),
        execute = prepared.execute;
      if (runtime && origin)
        prepared.execute = (...values) => {
          const current = runtime.als.getStore();
          return runtime.als.run({ ...origin, token: current?.token ?? origin.token }, () =>
            execute.apply(prepared, values),
          );
        };
      return prepared;
    });
  } as typeof prepare;
  NodePgSession.prototype.prepareQuery = patchedPrepare;
  const transaction = NodePgSession.prototype.transaction;
  const nestedTransaction = NodePgTransaction.prototype.transaction;
  const transactionHook = <T extends (...args: never[]) => unknown>(method: T): T =>
    new Proxy(method, {
      apply(target, receiver, args: unknown[]) {
        return withOrigin("transaction", () => Reflect.apply(target, receiver, args) as unknown, [
          "begin",
          "commit",
          "rollback",
        ]);
      },
    });
  const patchedTransaction = transactionHook(transaction);
  const patchedNested = transactionHook(nestedTransaction);
  NodePgSession.prototype.transaction = patchedTransaction;
  NodePgTransaction.prototype.transaction = patchedNested;
  prototype.query = patched;
  Reflect.set(prototype, key, patched);
  return () => {
    if (NodePgSession.prototype.prepareQuery === patchedPrepare)
      NodePgSession.prototype.prepareQuery = prepare;
    if (NodePgSession.prototype.transaction === patchedTransaction)
      NodePgSession.prototype.transaction = transaction;
    if (NodePgTransaction.prototype.transaction === patchedNested)
      NodePgTransaction.prototype.transaction = nestedTransaction;
    if (prototype.query === patched) prototype.query = original;
    if (prototype.emit === patchedEmit) {
      if (ownsEmit) prototype.emit = emit;
      else Reflect.deleteProperty(prototype, "emit");
    }
    if (pg.Pool.prototype.connect === patchedConnect) pg.Pool.prototype.connect = connect;
    if (pg.Pool.prototype.query === patchedPoolQuery) pg.Pool.prototype.query = poolQuery;
    if (Reflect.get(prototype, key) === patched) Reflect.deleteProperty(prototype, key);
  };
}
