/**
 * Pause a REAL Drizzle operation mid-flight so a test can mutate competing
 * state before it is issued, then release it.
 *
 * This is the builder-pause Proxy pattern already used by
 * `tests/engine/flush-pending-inputs.test.ts` and
 * `tests/engine/delivery-errored-live-pty.test.ts`, extracted so the
 * session-authority suites can share one implementation.
 *
 * It is the stronger form of the "CAS loser without contention" pattern: rather
 * than pre-mutating the row before the call, the competing write lands while
 * the operation is genuinely in flight, which proves the fence predicate is
 * evaluated at EFFECT time and not at read time.
 *
 * ## Keep pause points outside open transactions
 *
 * PGlite is one backend behind one connection and wraps both `query()` and
 * `transaction()` in a single exclusive mutex. Pausing INSIDE an open
 * transaction makes the competing write queue behind it and hang forever — and
 * any ordering such a test does observe is imposed by that JS mutex, not by the
 * database. Pause before a transaction opens, never within one.
 */
import type { TestDb } from "./db";

/* eslint-disable @typescript-eslint/no-restricted-types -- transparent proxies over the Drizzle builder need `object`/`unknown` plumbing */
type UnknownFunction = (...args: unknown[]) => unknown;

export interface Gate {
  /** Resolves once the paused operation has been reached. */
  reached: Promise<void>;
  /** Let the paused operation proceed. */
  release: () => void;
  /** True once the pause point was actually hit — guards a silent no-op. */
  wasReached: () => boolean;
  /** Called by the proxy on arrival at the pause point. */
  arrive: () => void;
  /** Awaited by the proxy before issuing the real operation. */
  released: Promise<void>;
}

export function makeGate(): Gate {
  let arrive!: () => void;
  let release!: () => void;
  let hit = false;
  const reached = new Promise<void>((resolve) => {
    arrive = () => {
      hit = true;
      resolve();
    };
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release, wasReached: () => hit, arrive, released };
}

/**
 * Wait until `operation` reaches `gate`, failing as soon as it settles first.
 *
 * There is no time budget. The first call in a worker transforms the modules
 * the operation imports dynamically, which can take seconds on a loaded host,
 * so a fixed budget fails a correct operation. A hang still fails at the test
 * timeout. An operation that returns or throws before the gate fails here with
 * that outcome, which `waitFor(gate.wasReached)` would report as a timeout.
 */
export async function awaitGateBeforeSettle(
  gate: Gate,
  operation: Promise<unknown>,
  boundary: string,
): Promise<void> {
  const outcome = await Promise.race([
    gate.reached.then(() => ({ reached: true as const })),
    operation.then(
      () => ({ reached: false as const, threw: false as const }),
      (error: unknown) => ({ reached: false as const, threw: true as const, error }),
    ),
  ]);
  if (outcome.reached) return;
  if (outcome.threw) {
    throw new Error(`${boundary}: operation threw before reaching the gate`, {
      cause: outcome.error,
    });
  }
  throw new Error(`${boundary}: operation returned before reaching the gate`);
}

/**
 * When the pause happens relative to the real statement.
 *
 * - `"before"` (default): the statement has NOT been issued. Use it to prove a
 *   predicate is evaluated at effect time — the competing write lands first and
 *   the gated statement must then match zero rows.
 * - `"after"`: the statement HAS committed, but its result has not yet been
 *   consumed by the caller. Use it when the caller is about to act on a value
 *   that a competing writer can invalidate — e.g. a sequence allocated by a
 *   `RETURNING` update that a newer allocation overtakes before the caller
 *   compare-and-swaps on it.
 */
export type PausePhase = "before" | "after";

/**
 * Wrap a Drizzle query builder so the first await anywhere in its chain pauses
 * at the gate, either before the statement is issued or after it commits.
 */
function gateQuery(
  query: object,
  gate: Gate,
  armed: { value: boolean },
  phase: PausePhase,
): object {
  return new Proxy(query, {
    get(target, property) {
      const member = Reflect.get(target, property) as unknown;
      if (property === "then" && typeof member === "function") {
        return (onFulfilled: UnknownFunction, onRejected: UnknownFunction) => {
          const run = async () => {
            const pause = armed.value;
            if (pause) armed.value = false;
            if (pause && phase === "before") {
              gate.arrive();
              await gate.released;
            }
            const value = await (target as PromiseLike<unknown>);
            if (pause && phase === "after") {
              gate.arrive();
              await gate.released;
            }
            return value;
          };
          return run().then(onFulfilled, onRejected);
        };
      }
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        const result = Reflect.apply(member as UnknownFunction, target, args);
        return typeof result === "object" && result !== null
          ? gateQuery(result, gate, armed, phase)
          : result;
      };
    },
  });
}

/**
 * Pause a `db.<verb>(<table>)` chain that is awaited.
 *
 * Selecting WHICH statement matters when a handler writes the same table more
 * than once. Prefer `setMatch` — it identifies the statement by the columns it
 * assigns, so it survives reordering and says at the call site which write is
 * under test. `skip` (positional) is the blunt fallback; an index that silently
 * points at the wrong statement produces a test that passes for the wrong
 * reason, which is worse than no test.
 *
 * `opts.phase` chooses whether the pause lands before the statement is issued
 * or after it commits — see `PausePhase`.
 */
export function pauseOn(
  db: TestDb,
  verb: "update" | "insert" | "delete",
  table: object,
  gate: Gate,
  opts?: {
    skip?: number;
    setMatch?: (columns: readonly string[]) => boolean;
    phase?: PausePhase;
  },
): TestDb {
  const armed = { value: true };
  let seen = 0;
  const skip = opts?.skip ?? 0;
  const setMatch = opts?.setMatch;
  const phase = opts?.phase ?? "before";
  return new Proxy(db, {
    get(target, property) {
      const member = Reflect.get(target, property) as unknown;
      if (property !== verb || typeof member !== "function") {
        return typeof member === "function" ? (member as UnknownFunction).bind(target) : member;
      }
      return (...args: unknown[]) => {
        const builder = Reflect.apply(member as UnknownFunction, target, args);
        if (args[0] !== table || typeof builder !== "object" || builder === null) return builder;
        if (setMatch) {
          // Decide at `.set(...)`, where the assigned columns are visible.
          return new Proxy(builder, {
            get(bTarget, bProperty) {
              const bMember = Reflect.get(bTarget, bProperty) as unknown;
              if (bProperty !== "set" || typeof bMember !== "function") {
                return typeof bMember === "function"
                  ? (bMember as UnknownFunction).bind(bTarget)
                  : bMember;
              }
              return (...setArgs: unknown[]) => {
                const next = Reflect.apply(bMember as UnknownFunction, bTarget, setArgs);
                const columns = Object.keys(setArgs[0] ?? {});
                if (!setMatch(columns) || typeof next !== "object" || next === null) return next;
                return gateQuery(next, gate, armed, phase);
              };
            },
          });
        }
        if (seen++ < skip) return builder;
        return gateQuery(builder, gate, armed, phase);
      };
    },
  });
}

/** Pause the first `db.update(<table>)` chain that is awaited. */
export function pauseFirstUpdate(db: TestDb, table: object, gate: Gate): TestDb {
  return pauseOn(db, "update", table, gate);
}

/**
 * Pause immediately BEFORE a `db.transaction(...)` opens — never inside it. See
 * the module comment: pausing within an open transaction deadlocks PGlite's
 * single connection.
 *
 * By default this pauses the first transaction. `opts.armWhen` defers arming
 * until an observable milestone; `opts.skip` is the positional fallback for a
 * path whose earlier fenced transactions have no externally visible seam. The
 * callback passed to `transaction()` is opaque, so there is nothing to match on
 * inside it.
 */
export function pauseBeforeFirstTransaction(
  db: TestDb,
  gate: Gate,
  opts?: { armWhen?: () => boolean; skip?: number },
): TestDb {
  let armed = true;
  let seen = 0;
  const armWhen = opts?.armWhen;
  const skip = opts?.skip ?? 0;
  return new Proxy(db, {
    get(target, property) {
      const member = Reflect.get(target, property) as unknown;
      if (property !== "transaction" || typeof member !== "function") {
        return typeof member === "function" ? (member as UnknownFunction).bind(target) : member;
      }
      return async (...args: unknown[]) => {
        if (seen++ < skip) {
          return await (Reflect.apply(member as UnknownFunction, target, args) as Promise<unknown>);
        }
        if (armed && (armWhen === undefined || armWhen())) {
          armed = false;
          gate.arrive();
          await gate.released;
        }
        return await (Reflect.apply(member as UnknownFunction, target, args) as Promise<unknown>);
      };
    },
  });
}
/* eslint-enable @typescript-eslint/no-restricted-types */
