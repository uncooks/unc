import { withSqlProfileDatabase, withSqlProfileSetup } from "./sql-profile/context";
import { splitSql } from "./sql-profile/core";
import type { SqlStatementCounter } from "./sql-budget";
import { buildResetSql, readSchemaFingerprint, readSchemaShape } from "./pglite-reset";
import { parseTemplateMetadata, templateMetadataPath } from "./pglite-template";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { localReadySessions, markRuntimeUnready } from "@/server/runtime/connection";
import fs from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import type { Logger } from "drizzle-orm/logger";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { resetAuthForTests } from "@/server/auth/instance-cache";
import { setTestDb } from "@/server/db/client";
import { createPgliteDb } from "./pglite-db";
import { appRelations } from "@/server/db/schema";
import { resetServerEnvCache } from "@/env/server";
import { flushBackgroundWork } from "@/server/engine/background";
import { resetTaskStateStoreForTests } from "@/server/process-task-entity-store";
import { resetUiHubForTests } from "@/server/ui/hub";
import { buildTemplateDump, TEST_POSTGRESQL_CONF, templateFilePath } from "./pglite-template";
import { guardTransactionConcurrency } from "./tx-concurrency-guard";
import { trackTestDatabase, untrackTestDatabase } from "./db-owner";
import {
  auditTaskEntityStoresForDatabase,
  clearTaskEntityStoreAuditsForDatabase,
} from "./task-entity-boundary";

export type TestDb = ReturnType<typeof createPgliteDb>;
export interface LoggedQuery {
  sql: string;
  params: Parameters<Logger["logQuery"]>[1];
}

let templateDump: Blob | null = null;
let templateShape: Awaited<ReturnType<typeof readSchemaShape>> | null = null;

async function getTemplateDump(): Promise<Blob> {
  if (!templateDump) {
    // The expensive part (pushSchema + pgvector bootstrap) runs exactly once
    // per run in `tests/pglite-template-setup.ts` (a vitest globalSetup
    // module), which writes the built data dir to `templateFilePath()`
    // before any worker forks. Each worker's first `createTestDatabase()`
    // call just reads that file back and memoizes it at module level here —
    // `pool:"forks"` + `isolate:true` reset this module per test file, so
    // every file still pays one `fs.readFile`, but never a schema rebuild.
    try {
      const buf = await fs.readFile(templateFilePath());
      // `type` must be set to a value PGlite's tar loader recognizes as
      // gzip (`application/x-gzip`) so it takes the deterministic decompress
      // branch. A bare `new Blob([buf])` has `type === ""` and no filename,
      // so it only works via PGlite's secondary "File is corrupted."
      // exception-string fallback — fragile against a PGlite bump that
      // changes that message. `dumpDataDir()` (the in-memory/no-disk-hop
      // path, and `buildTemplateDump()`'s fallback below) returns a `File`
      // with this same type already set; restore it here too.
      templateDump = new Blob([buf], { type: "application/x-gzip" });
      try {
        templateShape = parseTemplateMetadata(
          await fs.readFile(templateMetadataPath(), "utf8"),
          buf,
        );
      } catch {
        templateShape = null;
      }
    } catch {
      // Falls back to building it directly. This is cheap insurance for
      // ad-hoc single-file runs that bypass globalSetup somehow; in the
      // normal `pnpm test` / `pnpm test <file>` path globalSetup always
      // runs first, so this branch essentially never fires.
      const built = await buildTemplateDump();
      templateDump = built.dump;
      templateShape = built.metadata.shape;
    }
  }
  return templateDump;
}

/**
 * Building a PGlite from the template dump costs ~257 ms; emptying a live one
 * costs ~3 ms. Files run one-per-process under `pool:"forks"` with
 * `isolate:true`, so a module-level instance here is naturally per-file, and
 * the tests inside a file are sequential — they can share it safely.
 *
 * `destroyTestDatabase` returns the instance to this slot instead of closing
 * it, so the second and later `createTestDatabase()` calls in a file only pay
 * the reset.
 */
let sharedPglite: PGlite | null = null;
/**
 * Whether the shared instance is currently lent out.
 *
 * `createTestDatabase()` has always meant "an isolated database", and some
 * specs call it twice inside one test to stand up two independent scenarios
 * (`slack-dm-activation.test.ts` builds a second fixture to contrast a
 * transient failure with a permanent one). Resetting the shared instance for
 * that second call would wipe the first scenario, so it gets a dedicated
 * instance instead. A spec that never tears down simply keeps getting fresh
 * ones — slower, never wrong.
 */
let sharedCheckedOut = false;
/** Statements that return the shared instance to its just-restored state. */
let resetSql: string | null = null;
/** Schema shape at first restore; a drift from it forces a rebuild. */
let schemaFingerprint: string | null = null;

async function freshPglite(): Promise<PGlite> {
  const dump = await getTemplateDump();
  // `vector` must also be registered here: the dumped data dir contains
  // pgvector columns/indexes, and the extension module must be loaded for the
  // restored DB to operate them.
  const pglite = new PGlite({
    loadDataDir: dump,
    extensions: { vector },
    postgresqlconf: TEST_POSTGRESQL_CONF,
  });
  await pglite.waitReady;
  guardTransactionConcurrency(pglite);
  return pglite;
}

export interface CreateTestDatabaseOptions {
  /**
   * Skip the shared instance and build a dedicated one, closed on teardown.
   * For specs that mutate the schema itself.
   */
  fresh?: boolean;
}

export function createTestDatabase(
  opts?: CreateTestDatabaseOptions,
): Promise<{ db: TestDb; pglite: PGlite }> {
  return withSqlProfileDatabase(() => createTestDatabaseImpl(opts));
}

async function createTestDatabaseImpl(
  opts?: CreateTestDatabaseOptions,
): Promise<{ db: TestDb; pglite: PGlite }> {
  resetServerEnvCache();

  if (!sharedCheckedOut) {
    resetUiHubForTests();
    resetTaskStateStoreForTests();
  }

  if (opts?.fresh || sharedCheckedOut) {
    const pglite = await freshPglite();
    const db = createPgliteDb(pglite);
    setTestDb(db);
    resetAuthForTests();
    trackTestDatabase(pglite, () => destroyTestDatabase(pglite));
    return { db, pglite };
  }

  if (sharedPglite && resetSql && schemaFingerprint) {
    const fingerprint = await readSchemaFingerprint(sharedPglite);
    if (fingerprint === schemaFingerprint) {
      await sharedPglite.exec(resetSql);
    } else {
      // A spec left DDL behind. Drop the instance rather than reset it.
      await sharedPglite.close();
      sharedPglite = null;
      resetSql = null;
      schemaFingerprint = null;
    }
  }

  if (!sharedPglite) {
    sharedPglite = await freshPglite();
    const shape = templateShape ?? (await readSchemaShape(sharedPglite));
    resetSql = buildResetSql(shape.tables, shape.sequences);
    schemaFingerprint = shape.fingerprint;
  }

  sharedCheckedOut = true;
  const pglite = sharedPglite;
  const db = createPgliteDb(pglite);
  setTestDb(db);
  resetAuthForTests();
  trackTestDatabase(pglite, () => destroyTestDatabase(pglite));
  return { db, pglite };
}

/** Attach a second Drizzle handle that records the exact SQL issued by a focused boundary test. */
export function observeTestDatabase(pglite: PGlite): { db: TestDb; queries: LoggedQuery[] } {
  const queries: LoggedQuery[] = [];
  const db = withDispatchCollection(
    drizzlePglite({
      client: pglite,
      relations: appRelations,
      logger: {
        logQuery(sql, params) {
          queries.push({ sql, params });
        },
      },
    }),
  );
  setTestDb(db);
  return { db, queries };
}

const statementCounters = new WeakSet<PGlite>();

/** Wire-level tap includes PGlite's internal transaction controls, not only Drizzle's logger. */
export function instrumentPgliteStatements(
  pglite: PGlite,
  counter: SqlStatementCounter,
): () => void {
  if (statementCounters.has(pglite)) throw new Error("PGlite statement counter already installed");
  statementCounters.add(pglite);
  // oxlint-disable-next-line typescript/unbound-method -- restore the exact original method.
  const original = pglite.execProtocolRawSync;
  const prepared = new Map<string, string>();
  const portals = new Map<string, string>();
  const string = (bytes: Buffer, offset: number) => {
    const end = bytes.indexOf(0, offset);
    return { value: bytes.toString("utf8", offset, end), next: end + 1 };
  };
  pglite.execProtocolRawSync = function (bytes) {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    while (offset + 5 <= buffer.length && buffer[offset] !== 0) {
      const type = String.fromCharCode(buffer[offset] ?? 0);
      const length = buffer.readInt32BE(offset + 1);
      const body = offset + 5;
      if (length < 4 || offset + length + 1 > buffer.length) break;
      if (type === "Q") {
        for (const shape of splitSql(string(buffer, body).value)) counter.record(shape.text);
      } else if (type === "P") {
        const name = string(buffer, body);
        prepared.set(name.value, string(buffer, name.next).value);
      } else if (type === "B") {
        const portal = string(buffer, body);
        const name = string(buffer, portal.next);
        portals.set(portal.value, prepared.get(name.value) ?? "");
      } else if (type === "E") {
        const sql = portals.get(string(buffer, body).value);
        if (sql) counter.record(sql);
      }
      offset += length + 1;
    }
    return original.call(this, bytes);
  };
  return () => {
    pglite.execProtocolRawSync = original;
    statementCounters.delete(pglite);
  };
}

/**
 * Postgres arms a 10 s idle-stats alarm while statistics are pending, and
 * PGlite emulates that SIGALRM with the global `setTimeout`. If the alarm fires
 * while a test fakes `Date`, Postgres reads the frozen clock, finds its
 * deadline not yet reached and re-arms through the fake `setTimeout`, so a
 * fake-timer count includes a database timer. A forced flush leaves no stats
 * pending and Postgres disarms the alarm. Call it after the last query that
 * precedes a fake-`Date` window.
 */
export async function disarmPgliteStatsAlarm(pglite: PGlite): Promise<void> {
  await pglite.query("select pg_stat_force_next_flush()");
}

export function destroyTestDatabase(pglite: PGlite | undefined): Promise<void> {
  return withSqlProfileSetup("destroyTestDatabase", () => destroyTestDatabaseImpl(pglite));
}

async function destroyTestDatabaseImpl(pglite: PGlite | undefined): Promise<void> {
  if (pglite) untrackTestDatabase(pglite);
  // Request paths that return before their follow-up finishes (approver
  // notifications, usage probes) register that work with `runInBackground`.
  // Closing PGlite out from under an in-flight query does not reject — it traps
  // inside its Postgres WASM and spins the worker at full CPU, so the failure
  // surfaces as a LATER test hanging with no useful stack. Drain first.
  await flushBackgroundWork();
  for (const session of localReadySessions()) {
    markRuntimeUnready(session.runtimeId, session.connectionId, session.activeConnectionSeq);
  }
  // A failed setup hook can leave `pglite` unassigned; guard so teardown
  // doesn't throw "Cannot read properties of undefined (reading 'close')" and
  // turn a single hook failure into a hard worker-fork crash.
  if (!pglite) {
    setTestDb(null);
    resetAuthForTests();
    return;
  }
  try {
    await auditTaskEntityStoresForDatabase(pglite);
  } finally {
    clearTaskEntityStoreAuditsForDatabase(pglite);
    setTestDb(null);
    resetAuthForTests();
    // The shared instance outlives the test — the next `createTestDatabase()`
    // empties it instead of paying for a rebuild. Only a `fresh: true` instance
    // is actually closed here. The process exits at end of file either way.
    if (pglite === sharedPglite) {
      resetUiHubForTests();
      resetTaskStateStoreForTests();
      sharedCheckedOut = false;
    } else {
      await pglite.close();
    }
  }
}

/** Put a task in Loop Events, then inspect through its supported repair surface. */
export async function listLoopOperations(
  db: TestDb,
  api: ReturnType<
    typeof import("@/server/trpc/routers/integration-outbox").integrationOutboxRouter.createCaller
  >,
  input: { taskId: string; failuresOnly?: boolean; limit?: number },
) {
  const { eq } = await import("drizzle-orm");
  const { tasks, projects, projectLoops, projectLoopRevisions } =
    await import("@/server/db/schema");
  const { randomUUID } = await import("node:crypto");
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.taskId));
  if (!task) throw new Error("Missing task");
  let [revision] = task.loopRevisionId
    ? await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, task.loopRevisionId))
    : [];
  if (!revision) {
    const [project] = await db.select().from(projects).where(eq(projects.id, task.projectId));
    if (!project || !task.createdBy) throw new Error("Missing task owner");
    const loopId = randomUUID();
    await db.insert(projectLoops).values({
      id: loopId,
      projectId: task.projectId,
      accountId: project.accountId,
      name: "Delivery repair",
      action: "follow_up",
      createdBy: task.createdBy,
    });
    [revision] = await db
      .insert(projectLoopRevisions)
      .values({
        id: randomUUID(),
        loopId,
        projectId: task.projectId,
        revisionNumber: 1,
        action: "follow_up",
        runAsUserId: task.createdBy,
        createdBy: task.createdBy,
        config: {
          action: "follow_up",
          trigger: {
            provider: "fixture",
            eventTypes: [],
            connectionKey: "fixture",
            filter: {},
            conditions: [],
            payloadSchemas: {},
          },
          ownerResolver: "fixture",
          messages: {},
          channelReplies: "",
          attachAsChannel: false,
          afterClose: { mode: "stop", ttlDays: 0 },
        },
      })
      .returning();
    if (!revision) throw new Error("Missing revision");
    await db.update(tasks).set({ loopRevisionId: revision.id }).where(eq(tasks.id, task.id));
  }
  const rows = await api.listForLoop({ loopId: revision.loopId, limit: 100 });
  return rows
    .filter(
      (row) =>
        !input.failuresOnly ||
        (["failed", "unconfirmed"].includes(row.status) && row.resolution !== "dismissed"),
    )
    .slice(0, input.limit ?? 50);
}
