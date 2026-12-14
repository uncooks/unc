import type { AnyRelations } from "drizzle-orm";
import { PgliteSession } from "drizzle-orm/pglite";
import { requireProfileValue } from "./context";
/* oxlint-disable typescript/unbound-method -- Exact originals are saved for restoration and invoked with their original receiver. */
import { PGlite, protocol, type Transaction } from "@electric-sql/pglite";
import { query as templateQuery } from "@electric-sql/pglite/template";
import { tupleHash, type ProfileCollector, type ProfileBucket, type SqlShape } from "./core";
import { profileRuntime } from "./context";

interface Call {
  text: string;
  shapes: SqlShape[];
  entries: { sql: string; hash: string; failed: boolean }[];
  ms: number;
  hash?: string;
  sites: readonly string[];
  collector: ProfileCollector;
  bucket: ProfileBucket;
  simple: boolean;
}
interface Instance {
  pending?: Call;
  prepared: Map<string, string>;
  portals: Map<string, { sql: string; hash?: string }>;
}
/** All counts come from the wire; entry wrappers only supply pre-mutex origin metadata. */
export function installPgliteProfiler(
  observeTiming?: (span: {
    message: string;
    rawMs: number;
    tapMs: number;
    engineMs: number;
  }) => void,
): () => void {
  const states = new WeakMap<PGlite, Instance>();
  let active: { call?: Call; tapMs: number } | undefined;
  const raw = PGlite.prototype.execProtocolRawSync;
  const parse = protocol.Parser.prototype.parse;
  const query = PGlite.prototype.query,
    exec = PGlite.prototype.exec,
    transaction = PGlite.prototype.transaction;
  const prepareQuery = PgliteSession.prototype.prepareQuery;
  const string = (b: Buffer, offset: number) => {
    const end = b.indexOf(0, offset);
    return { value: b.toString("utf8", offset, end), next: end + 1 };
  };
  const finish = (s: Instance) => {
    const call = s.pending;
    if (!call) return;
    call.collector.record(
      call.bucket,
      call.entries,
      call.ms,
      call.sites,
      call.simple && call.shapes.length > 1 ? call.shapes.map((s) => s.sql) : undefined,
    );
    s.pending = undefined;
  };
  protocol.Parser.prototype.parse = function (bytes, cb) {
    parse.call(this, bytes, (message) => {
      const span = active;
      if (span?.call && (message.name === "commandComplete" || message.name === "error")) {
        const start = performance.now();
        const call = span.call;
        let shape = call.shapes[call.simple ? call.entries.length : 0];
        if (
          call.simple &&
          message.name === "error" &&
          "position" in message &&
          typeof message.position === "string"
        ) {
          const position = Number(message.position);
          if (Number.isInteger(position) && position > 0) {
            // PostgreSQL positions count Unicode characters; splitter offsets use UTF-16 indices.
            let offset = 0,
              characters = 1;
            for (const character of call.text) {
              if (characters++ === position) break;
              offset += character.length;
            }
            if (characters >= position)
              shape = call.shapes.find((s) => s.start <= offset && offset <= s.end) ?? shape;
          }
        }
        if (shape)
          call.entries.push({
            sql: shape.sql,
            hash: call.hash ?? tupleHash(shape.text),
            failed: message.name === "error",
          });
        span.tapMs += performance.now() - start;
      }
      cb(message);
    });
  };
  PGlite.prototype.execProtocolRawSync = function (bytes) {
    const runtime = profileRuntime(),
      scope = runtime?.als.getStore(),
      target = runtime?.route(scope);
    if (!target) return raw.call(this, bytes);
    let s = states.get(this);
    if (!s) {
      s = { prepared: new Map(), portals: new Map() };
      states.set(this, s);
    }
    if (s.pending?.collector.closed) {
      s.pending.collector = target.collector;
      s.pending.bucket = target.bucket;
    }
    const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // The pinned driver sends one frontend message per call, except supported concatenated frames.
    let offset = 0;
    while (offset + 5 <= b.length && b[offset] !== 0) {
      const type = String.fromCharCode(requireProfileValue(b[offset])),
        size = b.readInt32BE(offset + 1),
        body = offset + 5;
      if (size < 4 || offset + size + 1 > b.length) break;
      if (type === "P" || type === "Q") {
        if (s.pending) finish(s);
        let sql: string;
        if (type === "P") {
          const name = string(b, body),
            text = string(b, name.next);
          sql = text.value;
          s.prepared.set(name.value, sql);
        } else sql = string(b, body).value;
        s.pending = {
          ...target,
          text: sql,
          shapes: target.collector.split(sql),
          entries: [],
          ms: 0,
          sites: scope?.origin ?? [],
          simple: type === "Q",
        };
      } else if (type === "B") {
        const portal = string(b, body),
          statement = string(b, portal.next);
        const sql = s.prepared.get(statement.value) ?? "";
        const parameterFormats = b.readUInt16BE(statement.next);
        const parameterCount = b.readUInt16BE(statement.next + 2 + parameterFormats * 2);
        const hash =
          parameterCount > 0 ? tupleHash(b.subarray(statement.next, offset + size + 1)) : undefined;
        s.portals.set(portal.value, { sql, hash });
        if (s.pending) s.pending.hash = hash;
      } else if (type === "E") {
        const portal = s.portals.get(string(b, body).value);
        if (portal && s.pending) s.pending.hash = portal.hash;
      }
      offset += size + 1;
    }
    const span = { call: s.pending, tapMs: 0 },
      previous = active;
    active = span;
    const start = performance.now();
    try {
      return raw.call(this, bytes);
    } finally {
      const rawMs = performance.now() - start;
      const ms = Math.max(0, rawMs - span.tapMs);
      observeTiming?.({
        message: String.fromCharCode(bytes[0] ?? 0),
        rawMs,
        tapMs: span.tapMs,
        engineMs: ms,
      });
      active = previous;
      if (s.pending) s.pending.ms += ms;
      else target.bucket.protocolOverheadMs += ms;
      // Q completes independently; following Sync is protocol-only cleanup.
      if (s.pending?.simple || b[0] === 83) finish(s);
    }
  };
  function entry<T>(sql: string, run: () => T, control = false): T {
    const runtime = profileRuntime(),
      parent = runtime?.als.getStore(),
      target = runtime?.route(parent);
    if (!runtime || !target) return run();
    // An entry nested by a delegating public method reuses its immutable origin.
    if (parent?.entry === sql) return run();
    const shapes = control
      ? ["BEGIN", "COMMIT", "ROLLBACK"]
      : target.collector.split(sql).map((s) => s.sql);
    let capture = false;
    for (const shape of new Set(shapes))
      capture = target.collector.sample(target.bucket, shape) || capture;
    const previousLimit = Error.stackTraceLimit;
    let origin: string[] = [];
    if (capture) {
      try {
        Error.stackTraceLimit = 50;
        const trace = new Error().stack;
        origin =
          trace
            ?.split("\n")
            .filter((f) => /[/\\]src[/\\]/.test(f))
            .slice(0, 5) ?? [];
      } finally {
        Error.stackTraceLimit = previousLimit;
      }
    }
    const token = parent?.token ?? {
      collector: target.collector,
      bucket: { id: target.bucket.id, name: target.bucket.name, kind: target.bucket.kind },
      ended: { value: false },
    };
    return runtime.als.run({ token, origin, entry: sql }, run);
  }
  PGlite.prototype.query = function (this: PGlite, ...args: Parameters<typeof query>) {
    return entry(args[0], () => query.apply(this, args));
  } as typeof query;
  PGlite.prototype.exec = function (...args) {
    return entry(args[0], () => exec.apply(this, args));
  };
  PGlite.prototype.transaction = function <T>(
    callback: (tx: Transaction) => Promise<T>,
  ): Promise<T> {
    return entry(
      "transaction",
      () =>
        transaction.call(this, (tx) => {
          const proxy = Object.create(tx) as Transaction;
          proxy.query = (...args) => entry(args[0], () => tx.query(...args));
          proxy.exec = (...args) => entry(args[0], () => tx.exec(...args));
          proxy.sql = (strings, ...params) => {
            // oxlint-disable-next-line typescript/no-unsafe-argument -- Forward the pinned driver's variadic template values without inspecting them.
            const { query: sql } = templateQuery(strings, ...params);
            // oxlint-disable-next-line typescript/no-unsafe-argument -- Forward the pinned driver's variadic template values without inspecting them.
            return entry(sql, () => tx.sql(strings, ...params));
          };
          return callback(proxy);
        }) as Promise<T>,
      true,
    );
  };
  // Drizzle raw-query preparation precedes async thenable execution.
  // Retain that pre-boundary origin without introducing an additional counting source.
  PgliteSession.prototype.prepareQuery = function (
    this: PgliteSession<AnyRelations>,
    ...args: Parameters<typeof prepareQuery>
  ) {
    return entry(args[0].sql, () => {
      const runtime = profileRuntime(),
        origin = runtime?.als.getStore();
      const prepared = prepareQuery.apply(this, args),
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
  } as typeof prepareQuery;
  return () => {
    PgliteSession.prototype.prepareQuery = prepareQuery;
    PGlite.prototype.execProtocolRawSync = raw;
    protocol.Parser.prototype.parse = parse;
    PGlite.prototype.query = query;
    PGlite.prototype.exec = exec;
    PGlite.prototype.transaction = transaction;
  };
}
