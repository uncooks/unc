import { requireProfileValue } from "./context";
import { createHash } from "node:crypto";
import { z } from "zod";
import { normalizeSql } from "../sql-budget";

const timing = { totalMs: z.number().nonnegative(), maxMs: z.number().nonnegative() };
const familySchema = z.object({
  sql: z.string(),
  count: z.number(),
  statements: z.number(),
  calls: z.number(),
  failures: z.number(),
  ...timing,
  distinctParams: z.number(),
  sameParamsMax: z.number(),
  callSites: z.array(z.string()),
});
const batchSchema = z.object({
  normalizedSql: z.array(z.string()),
  calls: z.number(),
  statements: z.number(),
  failures: z.number(),
  ...timing,
});
const bucketSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["test", "setup", "late", "unknown", "after-file"]),
  originFile: z.string().optional(),
  logicalCalls: z.number(),
  failures: z.number(),
  ...timing,
  protocolOverheadMs: z.number(),
  statements: z.array(familySchema),
  batches: z.array(batchSchema),
  decrypts: z.number(),
});
export const snapshotSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string(),
  workerId: z.string(),
  attemptId: z.string(),
  file: z.string(),
  lane: z.string(),
  complete: z.boolean(),
  timingContract: z.enum(["pglite-engine-protocol", "pg-driver-round-trip"]),
  serverStats: z
    .array(
      z.object({
        database: z.string(),
        statements: z.array(
          z.object({ sql: z.string(), calls: z.number(), totalMs: z.number(), rows: z.number() }),
        ),
      }),
    )
    .optional(),
  slowPlans: z.array(z.object({ database: z.string(), plan: z.string() })).optional(),
  buckets: z.array(bucketSchema),
  fixedCost: z.object({
    firstDbMs: z.number().nullable(),
    resetMs: z.object({ count: z.number(), totalMs: z.number() }),
    setupSqlMs: z.number(),
  }),
});
export type ProfileSnapshot = z.infer<typeof snapshotSchema>;
export type ProfileBucket = z.infer<typeof bucketSchema>;
export type ProfileFamily = z.infer<typeof familySchema>;
export interface SqlShape {
  start: number;
  end: number;
  text: string;
  sql: string;
}

/** Pinned-driver SQL splitter/redactor. Quoted identifiers remain structural. */
export function splitSql(text: string): SqlShape[] {
  const out: SqlShape[] = [];
  let start = 0,
    clean = "",
    i = 0;
  const emit = (end: number) => {
    if (clean.trim())
      out.push({ start, end, text: text.slice(start, end), sql: normalizeSql(clean) });
    clean = "";
    start = end + 1;
  };
  while (i < text.length) {
    const c = requireProfileValue(text[i]);
    if (text.startsWith("--", i)) {
      const end = text.indexOf("\n", i + 2);
      i = end < 0 ? text.length : end;
      clean += " ";
    } else if (text.startsWith("/*", i)) {
      let depth = 1;
      i += 2;
      while (i < text.length && depth) {
        if (text.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else if (text.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else i++;
      }
      clean += " ";
    } else if (c === "'" || c === '"') {
      const from = i++;
      const escape =
        c === "'" && /[eE]/.test(text[from - 1] ?? "") && !/[\w]/.test(text[from - 2] ?? "");
      while (i < text.length) {
        if (escape && text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i++] === c) {
          if (text[i] === c) {
            i++;
            continue;
          }
          break;
        }
      }
      clean += c === '"' ? text.slice(from, i) : "?";
    } else if (c === "$" && /^\$(?:[A-Za-z_][\w]*)?\$/.test(text.slice(i))) {
      const tag = requireProfileValue(/^\$(?:[A-Za-z_][\w]*)?\$/.exec(text.slice(i)))[0];
      const end = text.indexOf(tag, i + tag.length);
      i = end < 0 ? text.length : end + tag.length;
      clean += "?";
    } else if (c === ";") {
      emit(i);
      i++;
    } else {
      clean += c;
      i++;
    }
  }
  emit(text.length);
  return out;
}

export function tupleHash(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export class ProfileCollector {
  readonly data: ProfileSnapshot;
  closed = false;
  private shapes = new Map<string, SqlShape[]>();
  private tuples = new Map<ProfileFamily, Map<string, number>>();
  private families = new Map<ProfileBucket, Map<string, ProfileFamily>>();
  private samples = new Map<string, number>();
  constructor(meta: Pick<ProfileSnapshot, "runId" | "workerId" | "attemptId" | "file" | "lane">) {
    this.data = {
      ...meta,
      schemaVersion: 1,
      complete: false,
      timingContract: "pglite-engine-protocol",
      buckets: [],
      fixedCost: { firstDbMs: null, resetMs: { count: 0, totalMs: 0 }, setupSqlMs: 0 },
    };
  }
  split(text: string): SqlShape[] {
    let shapes = this.shapes.get(text);
    if (!shapes) {
      shapes = splitSql(text);
      this.shapes.set(text, shapes);
    }
    return shapes;
  }
  bucket(
    id: string,
    name: string,
    kind: ProfileBucket["kind"],
    originFile?: string,
  ): ProfileBucket {
    let b = this.data.buckets.find((b) => b.id === id);
    if (!b) {
      b = {
        id,
        name,
        kind,
        originFile,
        logicalCalls: 0,
        failures: 0,
        totalMs: 0,
        maxMs: 0,
        protocolOverheadMs: 0,
        statements: [],
        batches: [],
        decrypts: 0,
      };
      this.data.buckets.push(b);
    }
    return b;
  }
  sample(bucket: ProfileBucket, sql: string): boolean {
    const key = `${bucket.id}\0${sql}`,
      n = this.samples.get(key) ?? 0;
    if (n >= 3) return false;
    this.samples.set(key, n + 1);
    return true;
  }
  record(
    bucket: ProfileBucket,
    entries: readonly { sql: string; hash: string; failed: boolean }[],
    ms: number,
    sites: readonly string[],
    batchSql?: string[],
  ): void {
    if (!entries.length) {
      bucket.protocolOverheadMs += ms;
      return;
    }
    bucket.logicalCalls++;
    bucket.totalMs += ms;
    bucket.maxMs = Math.max(bucket.maxMs, ms);
    const failed = entries.some((e) => e.failed);
    bucket.failures += Number(failed);
    if (bucket.kind === "setup") this.data.fixedCost.setupSqlMs += ms;
    let families = this.families.get(bucket);
    if (!families) {
      families = new Map();
      this.families.set(bucket, families);
    }
    const seen = new Set<string>();
    for (const e of entries) {
      let f = families.get(e.sql);
      if (!f) {
        f = {
          sql: e.sql,
          count: 0,
          statements: 0,
          calls: 0,
          failures: 0,
          totalMs: 0,
          maxMs: 0,
          distinctParams: 0,
          sameParamsMax: 0,
          callSites: [],
        };
        families.set(e.sql, f);
        bucket.statements.push(f);
      }
      f.count++;
      f.statements++;
      f.failures += Number(e.failed);
      if (!seen.has(e.sql)) {
        f.calls++;
        seen.add(e.sql);
      }
      if (!batchSql) {
        f.totalMs += ms;
        f.maxMs = Math.max(f.maxMs, ms);
      }
      for (const site of sites)
        if (!f.callSites.includes(site) && f.callSites.length < 5) f.callSites.push(site);
      let tuples = this.tuples.get(f);
      if (!tuples) {
        tuples = new Map();
        this.tuples.set(f, tuples);
      }
      const n = (tuples.get(e.hash) ?? 0) + 1;
      tuples.set(e.hash, n);
      f.distinctParams = tuples.size;
      f.sameParamsMax = Math.max(f.sameParamsMax, n);
    }
    if (batchSql) {
      const key = JSON.stringify(batchSql);
      let b = bucket.batches.find((b) => JSON.stringify(b.normalizedSql) === key);
      if (!b) {
        b = { normalizedSql: batchSql, calls: 0, statements: 0, failures: 0, totalMs: 0, maxMs: 0 };
        bucket.batches.push(b);
      }
      b.calls++;
      b.statements += entries.length;
      b.failures += Number(failed);
      b.totalMs += ms;
      b.maxMs = Math.max(b.maxMs, ms);
    }
  }
  close(): void {
    this.closed = true;
    this.data.complete = true;
    this.shapes.clear();
    this.tuples.clear();
    this.families.clear();
    this.samples.clear();
  }
}
