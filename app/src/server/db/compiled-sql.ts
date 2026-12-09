import { isDeepStrictEqual } from "node:util";
import {
  fillPlaceholders,
  is,
  Param,
  Placeholder,
  SQL,
  sql,
  StringChunk,
  type Query,
} from "drizzle-orm";
import type { PgDialect } from "drizzle-orm/pg-core";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/**
 * Render-once raw SQL.
 *
 * Drizzle renders an `SQL` tree by walking every chunk with entity checks and
 * allocating per level; a hot statement rebuilt and rendered on every poll
 * spends most of its CPU there. `compiledSql` renders a builder once per
 * dialect and variant key with its per-call values as placeholders, keeps the
 * text split at the binds, and later returns a flat `SQL` of text chunks and
 * noop-encoded params carrying the call's values.
 *
 * One builder serves two modes. Compile mode passes each arg as a placeholder
 * `SQL`; literal mode (the verification oracle) passes the values themselves.
 * So a builder:
 * - interpolates args only as raw `${arg}` binds, never through a column
 *   encoder (`eq(column, arg)`), so both modes bind the same driver value;
 * - lets its JS control flow depend only on `variant`, which the key spells.
 *
 * Under `NODE_ENV=test` (unless `UNC_COMPILED_SQL_VERIFY=0`) every call also
 * renders the literal mode and throws when text or params differ.
 */

/** A per-call bind: a scalar, bound as one param. */
export type SqlSlotValue = string | number | Date | null;
export type SqlSlotValues = Record<string, SqlSlotValue>;
/** Builder args: the value itself (literal mode) or its placeholder (compile mode). */
export type SqlArgs<P extends SqlSlotValues> = { readonly [K in keyof P]: P[K] | SQL };

type Driver = Query["params"];

interface CompiledStatement {
  segments: readonly string[];
  /** Rendered constants, and `Placeholder`s for per-call values. */
  params: Driver;
  slots: readonly string[];
}

const MARK = "\u0000unc-compiled-param\u0000";
const stats = { compiles: 0, hits: 0 };

export function compiledSqlStats(): { compiles: number; hits: number } {
  return { ...stats };
}

export function dialectOf(db: AppDbOrTx): PgDialect {
  const dialect = (db as AppDbOrTx & { dialect?: PgDialect }).dialect;
  if (!dialect) throw new Error("database handle has no dialect");
  return dialect;
}

function verifying(): boolean {
  return process.env.NODE_ENV === "test" && process.env.UNC_COMPILED_SQL_VERIFY !== "0";
}

function placeholderArgs<P extends SqlSlotValues>(): SqlArgs<P> {
  return new Proxy({} as SqlArgs<P>, {
    get: (_target, key) => {
      if (typeof key !== "string") return undefined;
      return sql`${sql.placeholder(key)}`;
    },
  });
}

function compile(dialect: PgDialect, built: SQL): CompiledStatement {
  const query = built.toQuery({
    escapeName: (name) => dialect.escapeName(name),
    escapeParam: () => MARK,
    escapeString: (value) => dialect.escapeString(value),
    codecs: dialect.codecs,
  });
  const segments = query.sql.split(MARK);
  if (segments.length !== query.params.length + 1)
    throw new Error("compiled SQL text contains the param marker");
  const slots = new Set<string>();
  for (const param of query.params) {
    if (is(param, Placeholder)) slots.add(param.name);
    else if (is(param, Param) && is(param.value, Placeholder)) slots.add(param.value.name);
  }
  return { segments, params: query.params, slots: [...slots] };
}

function isSlotValue(value: SqlSlotValue | object | undefined): value is SqlSlotValue {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    value instanceof Date
  );
}

/**
 * `build(variant, args)` renders once per (dialect, `key(variant)`); the
 * returned function fills the call's `values` into the cached text. A value
 * the variant's statement does not bind may be omitted; a bound one may not.
 */
export function compiledSql<V, P extends SqlSlotValues>(
  name: string,
  build: (variant: V, args: SqlArgs<P>) => SQL,
  key: (variant: V) => string,
): (db: AppDbOrTx, variant: V, values: Partial<P>) => SQL {
  const cache = new WeakMap<PgDialect, Map<string, CompiledStatement>>();
  return (db, variant, values) => {
    const dialect = dialectOf(db);
    let byKey = cache.get(dialect);
    if (!byKey) cache.set(dialect, (byKey = new Map<string, CompiledStatement>()));
    const variantKey = key(variant);
    let compiled = byKey.get(variantKey);
    if (compiled) stats.hits++;
    else {
      compiled = compile(dialect, build(variant, placeholderArgs<P>()));
      byKey.set(variantKey, compiled);
      stats.compiles++;
    }
    for (const slot of compiled.slots) {
      const value = (values as Partial<Record<string, SqlSlotValue | object>>)[slot];
      if (!isSlotValue(value)) throw new TypeError(`${name}: slot "${slot}" needs a scalar value`);
    }
    const filled = fillPlaceholders(compiled.params, values);
    const chunks: (StringChunk | Param)[] = [new StringChunk(compiled.segments[0] ?? "")];
    filled.forEach((value, index) => {
      chunks.push(new Param(value), new StringChunk(compiled.segments[index + 1] ?? ""));
    });
    const result = new SQL(chunks);
    if (verifying()) {
      const actual = dialect.sqlToQuery(result);
      // Every emitted slot was validated above; an unemitted one is never read.
      const expected = dialect.sqlToQuery(build(variant, values as P));
      if (actual.sql !== expected.sql || !isDeepStrictEqual(actual.params, expected.params))
        throw new Error(
          `${name}: compiled SQL for variant "${variantKey}" differs from its literal render`,
        );
    }
    return result;
  };
}
