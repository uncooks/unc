import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

describe("single-connection-query-concurrency", () => {
  /**
   * Exercises `unc/no-single-connection-query-concurrency` end to end by running
   * oxlint over fixtures, because the failure mode of a source-scanning guard is
   * to stop matching and report green on zero candidates. The
   * POSITIVE fixtures are the assertion that detection still works; the NEGATIVE
   * ones are the assertion that a Pool-backed handle stays legal.
   *
   * Fixtures live in a temp dir outside the repo so `.oxlintrc.json` ignore
   * patterns and the project's other rules cannot touch them.
   */

  const APP_ROOT = path.resolve(__dirname, "../../");
  const OXLINT = path.join(APP_ROOT, "node_modules/.bin/oxlint");

  const TX_ALIASES = `
type AppDb = { transaction: (cb: (tx: unknown) => Promise<void>) => Promise<void> };
type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
`;

  /**
   * Each fixture is `name -> source`. The line the rule must report carries the
   * `// REPORTS` marker, so the expectations move with the code instead of being
   * hand-kept line numbers someone re-baselines without reading.
   */
  const MARKER = "// REPORTS";
  const FIXTURES: Record<string, string> = {
    // The shape that fires in production: the kernel's owner reads on one tx.
    "positive-transaction-callback.ts": `${TX_ALIASES}
declare const db: AppDb;
export async function run(taskId: string) {
  return db.transaction(async (tx: Tx) => {
    const [a, b, c] = await Promise.all([ ${MARKER}
      q(tx, taskId),
      q(tx, taskId),
      q(tx, taskId),
    ]);
    return a + b + c;
  });
}
declare function q(handle: unknown, id: string): Promise<number>;
`,
    // A local union alias hides the transaction: `DispatchabilityDb`, `WorkflowKindDb`.
    "positive-union-alias-param.ts": `${TX_ALIASES}
type WorkflowKindDb = AppDb | Tx;
export async function blockers(db: WorkflowKindDb, id: string) {
  return Promise.all([count(db, id), count(db, id)]); ${MARKER}
}
declare function count(handle: unknown, id: string): Promise<number>;
`,
    // `Tx` imported rather than declared locally: nothing in the file to resolve.
    "positive-imported-tx.ts": `import type { Tx } from "@/server/task-state/tx";
type AppDb = { select: () => Promise<number> };
export async function facts(db: AppDb | Tx) {
  return Promise.all([read(db), read(db)]); ${MARKER}
}
declare function read(handle: unknown): Promise<number>;
`,
    // A raw node-postgres client is pinned for its whole life.
    "positive-raw-client.ts": `import type { Client } from "pg";
export async function counts(client: Client) {
  return Promise.all([ ${MARKER}
    client.query("SELECT 1"),
    client.query("SELECT 2"),
  ]);
}
`,
    // Drizzle builders are lazy: the queries fire when Promise.all subscribes.
    "positive-local-promise-variable.ts": `${TX_ALIASES}
export async function read(tx: Tx) {
  const first = select(tx);
  const second = select(tx);
  return Promise.all([first, second]); ${MARKER}
}
declare function select(handle: unknown): Promise<number>;
`,
    // The combinator's arguments never name the handle; the closures do.
    "positive-local-closure.ts": `${TX_ALIASES}
export async function read(tx: Tx) {
  const loadOne = async () => select(tx);
  const loadTwo = async () => select(tx);
  return Promise.all([loadOne(), loadTwo()]); ${MARKER}
}
declare function select(handle: unknown): Promise<number>;
`,
    // One element, N queries.
    "positive-map-fan-out.ts": `${TX_ALIASES}
export async function write(tx: Tx, ids: string[]) {
  return Promise.all(ids.map((id) => insert(tx, id))); ${MARKER}
}
declare function insert(handle: unknown, id: string): Promise<void>;
`,
    // A Pool hands each query its own connection, so concurrency is correct here.
    "negative-pool-handle.ts": `${TX_ALIASES}
export async function read(db: AppDb) {
  return Promise.all([select(db), select(db)]);
}
declare function select(handle: unknown): Promise<number>;
`,
    // Sequential awaits on a transaction are the fix, not a violation.
    "negative-sequential-awaits.ts": `${TX_ALIASES}
export async function read(tx: Tx) {
  const first = await select(tx);
  const second = await select(tx);
  return first + second;
}
declare function select(handle: unknown): Promise<number>;
`,
    // Concurrency that touches no connection at all.
    "negative-non-db-work.ts": `${TX_ALIASES}
export async function read(tx: Tx) {
  await select(tx);
  return Promise.all([fetch("https://a.example"), fetch("https://b.example")]);
}
declare function select(handle: unknown): Promise<number>;
`,
    // `ctx.db` is a property read, and a tx-typed param in a SIBLING function
    // must not taint the name `db` here.
    "negative-property-named-like-a-handle.ts": `${TX_ALIASES}
type DirectoryDb = AppDb | Tx;
declare function locked(db: DirectoryDb): Promise<number>;
export async function list(ctx: { db: AppDb }) {
  return Promise.all([select(ctx.db), select(ctx.db)]);
}
declare function select(handle: unknown): Promise<number>;
`,
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-lint-tx-"));
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  interface OxlintDiagnostic {
    code: string;
    filename: string;
    labels?: { span: { line: number } }[];
  }
  interface OxlintJsonReport {
    diagnostics: OxlintDiagnostic[];
    number_of_files: number;
  }

  /**
   * `--format json` on purpose: the human-readable renderer switches between a
   * one-line form and a multi-line graphical one depending on the terminal, so
   * scraping it passes locally and reports garbage in CI.
   */
  function runOxlint(): OxlintJsonReport {
    for (const [name, source] of Object.entries(FIXTURES)) {
      fs.writeFileSync(path.join(dir, name), source);
    }
    fs.writeFileSync(
      path.join(dir, ".oxlintrc.json"),
      JSON.stringify({
        plugins: [],
        categories: {},
        jsPlugins: [{ name: "unc", specifier: path.join(APP_ROOT, "lint/unc-plugin.mjs") }],
        rules: { "unc/no-single-connection-query-concurrency": "error" },
      }),
    );
    const args = ["--config", path.join(dir, ".oxlintrc.json"), "--format", "json", dir];
    let output = "";
    try {
      output = execFileSync(OXLINT, args, { cwd: dir, encoding: "utf8" });
    } catch (err) {
      // oxlint exits non-zero when it reports, which is the expected path here.
      // Only stdout carries the JSON document.
      const failure = err as { stdout?: string };
      output = failure.stdout ?? "";
    }
    try {
      return JSON.parse(output) as OxlintJsonReport;
    } catch {
      throw new Error(`oxlint did not return JSON:\n${output}`);
    }
  }

  const report = runOxlint();
  const reported = report.diagnostics
    .filter((diagnostic) => diagnostic.code.includes("no-single-connection-query-concurrency"))
    .map((diagnostic) => {
      const line = diagnostic.labels?.[0]?.span.line;
      return `${path.basename(diagnostic.filename)}:${String(line ?? "?")}`;
    })
    .sort((a, b) => a.localeCompare(b));

  describe("unc/no-single-connection-query-concurrency", () => {
    const expected = Object.entries(FIXTURES)
      .flatMap(([name, source]) =>
        source
          .split("\n")
          .flatMap((line, index) =>
            line.includes(MARKER) ? [`${name}:${String(index + 1)}`] : [],
          ),
      )
      .sort((a, b) => a.localeCompare(b));

    it("lints every fixture", () => {
      // Without this, a run that scanned nothing would satisfy the negatives and
      // only the positives below would notice.
      expect(report.number_of_files).toBe(Object.keys(FIXTURES).length);
    });

    it("reports every way a pinned handle reaches a Promise combinator", () => {
      // Equality both ways: a visitor that stops matching fails here rather than
      // passing on an empty scan, and a widened one fails on the negatives.
      expect(reported).toEqual(expected);
      expect(expected.length).toBe(7);
    });

    it("leaves Pool-backed and sequential code alone", () => {
      expect(reported.filter((hit) => hit.startsWith("negative-"))).toEqual([]);
    });
  });
});

describe("untruncated-sql-now", () => {
  /**
   * Exercises `unc/no-untruncated-sql-now` end to end by running oxlint over
   * fixtures, because the failure mode of a source-scanning guard is to stop
   * matching and report green on zero candidates.
   *
   * The POSITIVE fixtures are the assertion that every way a `now()` reaches a
   * column is still caught; the NEGATIVE ones are the assertion that reading the
   * clock without persisting it stays legal — the rule is worthless if it forces
   * `date_trunc` onto every `WHERE expires_at < now()` in the codebase.
   *
   * Fixtures live in a temp dir outside the repo so `.oxlintrc.json` ignore
   * patterns and the project's other rules cannot touch them.
   */

  const APP_ROOT = path.resolve(__dirname, "../../");
  const OXLINT = path.join(APP_ROOT, "node_modules/.bin/oxlint");

  const PREAMBLE = `
declare function sql(strings: TemplateStringsArray, ...values: unknown[]): unknown;
declare const db: {
  update: (table: unknown) => { set: (values: unknown) => { where: (cond: unknown) => Promise<void> } };
  insert: (table: unknown) => {
    values: (row: unknown) => { onConflictDoUpdate: (config: unknown) => Promise<void> };
  };
  execute: (query: unknown) => Promise<void>;
};
declare const tasks: unknown;
declare const col: unknown;
declare const id: string;
`;

  /**
   * Each fixture is `name -> source`. The line the rule must report carries the
   * `// REPORTS` marker, so the expectations move with the code instead of being
   * hand-kept line numbers someone re-baselines without reading.
   */
  const MARKER = "// REPORTS";
  const FIXTURES: Record<string, string> = {
    // The shape that poisoned agents.restart_window_started_at in production.
    "positive-set-bare.ts": `${PREAMBLE}
export const run = () => db.update(tasks).set({ updatedAt: sql\`now()\` }).where(col); ${MARKER}
`,
    // An insert persists the stamp exactly as an update does.
    "positive-values-insert.ts": `${PREAMBLE}
export const run = () =>
  db.insert(tasks).values({
    createdAt: sql\`now()\`, ${MARKER}
  }).onConflictDoUpdate({});
`,
    // An offset from the clock carries the same microseconds.
    "positive-set-offset.ts": `${PREAMBLE}
export const run = () =>
  db.update(tasks).set({
    leaseExpiresAt: sql\`now() + interval '30 seconds'\`, ${MARKER}
  }).where(col);
`,
    // Buried in a CASE, which is how the spawn restart-budget charge wrote it.
    "positive-set-case.ts": `${PREAMBLE}
export const run = () =>
  db.update(tasks).set({
    startedAt: sql\`CASE WHEN \${col} IS NULL THEN now() ELSE \${col} END\`, ${MARKER}
  }).where(col);
`,
    // Raw SQL: the SET clause is a write even though no .set() call appears.
    "positive-raw-update-set.ts": `${PREAMBLE}
export const run = () =>
  db.execute(sql\` ${MARKER}
    UPDATE tasks SET card_change_seq = 1, updated_at = now()
    WHERE id = \${id}
  \`);
`,
    // Raw SQL: so is a VALUES list.
    "positive-raw-insert-values.ts": `${PREAMBLE}
export const run = () =>
  db.execute(sql\` ${MARKER}
    INSERT INTO task_states (task_id, phase_changed_at)
    VALUES (\${id}, now())
  \`);
`,
    // The upsert branch carries its own set.
    "positive-on-conflict-set.ts": `${PREAMBLE}
export const run = () =>
  db.insert(tasks).values({ id }).onConflictDoUpdate({
    target: col,
    set: { fetchedAt: sql\`now()\` }, ${MARKER}
  });
`,
    // Wrapped in another function, the clock still lands in the column.
    "positive-set-coalesce.ts": `${PREAMBLE}
export const run = () =>
  db.update(tasks).set({
    closedAt: sql\`coalesce(\${col}, now())\`, ${MARKER}
  }).where(col);
`,
    // A comparison reads the clock and persists nothing.
    "negative-where-comparison.ts": `${PREAMBLE}
export const run = () => db.update(tasks).set({ state: "x" }).where(sql\`\${col} < now()\`);
`,
    // The same statement may write one column and compare against another; only
    // the SET clause is a write, and it does not reach the WHERE.
    "negative-raw-comparison-outside-set.ts": `${PREAMBLE}
export const run = () =>
  db.execute(sql\`
    UPDATE task_effects SET status = 'pending'
    WHERE next_attempt_at <= now()
  \`);
`,
    // The fix.
    "negative-truncated.ts": `${PREAMBLE}
export const run = () =>
  db.update(tasks).set({ updatedAt: sql\`date_trunc('milliseconds', now())\` }).where(col);
`,
    // The fix with an offset: `now()` sits inside the truncation's parens.
    "negative-truncated-offset.ts": `${PREAMBLE}
export const run = () =>
  db.update(tasks).set({
    leaseExpiresAt: sql\`date_trunc('milliseconds', now() + interval '30 seconds')\`,
  }).where(col);
`,
    // Epoch millis leave the timestamp domain, so no Date decoder ever sees them.
    "negative-epoch-millis.ts": `${PREAMBLE}
export const run = () =>
  db.update(tasks).set({
    flags: sql\`floor(extract(epoch from (now() + interval '10 minutes')) * 1000)\`,
  }).where(col);
`,
    // A bound JS Date is already millisecond precision.
    "negative-bound-date.ts": `${PREAMBLE}
export const run = () => db.update(tasks).set({ updatedAt: new Date() }).where(col);
`,
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-lint-now-"));
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  interface OxlintDiagnostic {
    code: string;
    filename: string;
    labels?: { span: { line: number } }[];
  }
  interface OxlintJsonReport {
    diagnostics: OxlintDiagnostic[];
    number_of_files: number;
  }

  /**
   * `--format json` on purpose: the human-readable renderer switches between a
   * one-line form and a multi-line graphical one depending on the terminal, so
   * scraping it passes locally and reports garbage in CI.
   */
  function runOxlint(): OxlintJsonReport {
    for (const [name, source] of Object.entries(FIXTURES)) {
      fs.writeFileSync(path.join(dir, name), source);
    }
    fs.writeFileSync(
      path.join(dir, ".oxlintrc.json"),
      JSON.stringify({
        plugins: [],
        categories: {},
        jsPlugins: [{ name: "unc", specifier: path.join(APP_ROOT, "lint/unc-plugin.mjs") }],
        rules: { "unc/no-untruncated-sql-now": "error" },
      }),
    );
    const args = ["--config", path.join(dir, ".oxlintrc.json"), "--format", "json", dir];
    let output = "";
    try {
      output = execFileSync(OXLINT, args, { cwd: dir, encoding: "utf8" });
    } catch (err) {
      // oxlint exits non-zero when it reports, which is the expected path here.
      // Only stdout carries the JSON document.
      const failure = err as { stdout?: string };
      output = failure.stdout ?? "";
    }
    try {
      return JSON.parse(output) as OxlintJsonReport;
    } catch {
      throw new Error(`oxlint did not return JSON:\n${output}`);
    }
  }

  const report = runOxlint();
  const reported = report.diagnostics
    .filter((diagnostic) => diagnostic.code.includes("no-untruncated-sql-now"))
    .map((diagnostic) => {
      const line = diagnostic.labels?.[0]?.span.line;
      return `${path.basename(diagnostic.filename)}:${String(line ?? "?")}`;
    })
    .sort((a, b) => a.localeCompare(b));

  describe("unc/no-untruncated-sql-now", () => {
    const expected = Object.entries(FIXTURES)
      .flatMap(([name, source]) =>
        source
          .split("\n")
          .flatMap((line, index) =>
            line.includes(MARKER) ? [`${name}:${String(index + 1)}`] : [],
          ),
      )
      .sort((a, b) => a.localeCompare(b));

    it("lints every fixture", () => {
      // Without this, a run that scanned nothing would satisfy the negatives and
      // only the positives below would notice.
      expect(report.number_of_files).toBe(Object.keys(FIXTURES).length);
    });

    it("reports every way an untruncated now() reaches a column", () => {
      // Equality both ways: a visitor that stops matching fails here rather than
      // passing on an empty scan, and a widened one fails on the negatives.
      expect(reported).toEqual(expected);
      expect(expected.length).toBe(8);
    });

    it("leaves comparisons and already-truncated stamps alone", () => {
      expect(reported.filter((hit) => hit.startsWith("negative-"))).toEqual([]);
    });
  });
});

describe("unc/no-swallowed-tx-catch", () => {
  const appRoot = path.resolve(__dirname, "../../");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-lint-tx-catch-"));
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const fixtures = {
    "positive-handles.ts": `
import type { Tx as WriteTx } from "@/server/task-state/tx";
import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
type AppDbOrTx = AppDb | WriteTx;
type Writer = AppDbOrTx;
export async function run(receiptTx?: WriteTx, enabled?: boolean) {
  const db = (receiptTx ?? getDb()) as AppDb;
  await deliver(db).catch(() => undefined); // REPORTS
  const writer = enabled ? db! : getDb();
  try {
    await deliver({ db: writer });
  } catch { // REPORTS
    log("skipped");
  }
  await getDb().transaction(async (handle) => {
    await handle.execute("select 1").catch(() => undefined); // REPORTS
  });
  await bestEffortInSavepoint(receiptTx!, "optional", async (sp) => {
    await deliver(sp).catch(() => undefined); // REPORTS
  }, { isExpected: () => true });
}
export async function typedAlias(db: Writer) {
  await db.query.tasks.findFirst().catch(() => undefined); // REPORTS
  await (opaque() as WriteTx).execute("select 1").catch(() => undefined); // REPORTS
  {
    type Writer = AppDb;
    const db: Writer = getDb();
    await deliver(db).catch(() => undefined);
  }
}
`,
    "destructured-handles.ts": `
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { importedCallback } from "./external";
type Writer = Tx | AppDb;
type Context = { tx?: Writer };
type Build = (ctx: Context) => Promise<void>;
export async function inline({ tx }: { tx: Tx }) {
  try {
    await tx.execute("select 1");
  } catch { // REPORTS
    log("skipped");
  }
}
export async function renamed({ tx: writer = getTx() }: Context = makeContext()) {
  await deliver(writer).catch(log); // A named handler is outside the rule's scope.
  await deliver(writer).catch(() => undefined); // REPORTS
}
export async function local() {
  const { "writer": handle = getTx() }: { writer?: AppDbOrTx } = getContext();
  await deliver({ db: handle }).catch(() => undefined); // REPORTS
}
const callback: Build = async ({ tx }) => {
  await deliver(tx).catch(() => undefined); // REPORTS
};
declare function invoke(build: Build): void;
invoke(async ({ tx: contextual }) => {
  await deliver(contextual).catch(() => undefined); // REPORTS
});
export async function root({ tx }: { tx: AppDb }) {
  await deliver(tx).catch(() => undefined);
  const { tx: writer }: { tx: AppDb } = getRootContext();
  await deliver(writer).catch(() => undefined);
}
importedCallback(async ({ tx }) => {
  await deliver(tx).catch(() => undefined);
});
`,
    "imported-tx-providers.ts": `
import {
  applyFencedAgentProjection,
  applyFencedAgentProjection as project,
  applyOtherProjection,
} from "@/server/runtime/signals/ordered-state-apply";
import { applyFencedAgentProjection as foreign } from "@/server/runtime/unlisted";
import { runEffectOwnerTransaction } from "@/server/task-state/effects/settlement";

applyFencedAgentProjection(db, auth, id, site, readAgent, async ({ tx, agent }) => {
  try {
    await persist(tx, agent);
  } catch { // REPORTS
    log("skipped");
  }
});
project(db, auth, id, site, readAgent, async ({ tx: writer = fallback() }) => {
  await persist(writer).catch(() => undefined); // REPORTS
});
const projectAlias = project;
projectAlias(db, auth, id, site, async (writer) => {
  await find(writer).catch(() => undefined); // REPORTS
}, async ({ agent: tx }) => {
  await persist(tx).catch(() => undefined);
});
runEffectOwnerTransaction(db, effect, async (writer) => {
  await persist(writer).catch(() => undefined); // REPORTS
});
foreign(db, auth, id, site, readAgent, async ({ tx }) => {
  await persist(tx).catch(() => undefined);
});
applyOtherProjection(db, auth, id, site, readAgent, async ({ tx }) => {
  await persist(tx).catch(() => undefined);
});
function shadow(project: typeof foreign) {
  project(db, auth, id, site, readAgent, async ({ tx }) => {
    await persist(tx).catch(() => undefined);
  });
}
`,
    "provider-context-members.ts": `
import { applyFencedAgentProjection as project } from "@/server/runtime/signals/ordered-state-apply";
import { runEffectOwnerTransaction } from "@/server/task-state/effects/settlement";
project(db, authority, id, site, readAgent, async (ctx = fallback()) => {
  await ctx.tx.execute("select 1").catch(() => undefined); // REPORTS
  await ctx?.tx.execute("select 1").catch(() => undefined); // REPORTS
  const writer = ctx["tx"];
  await deliver({ db: writer }).catch(() => undefined); // REPORTS
  await persist(ctx.agent).catch(() => undefined);
  {
    const ctx = getRootContext();
    await ctx.tx.execute("select 1").catch(() => undefined);
  }
  ctx = getRootContext();
  await ctx.tx.execute("select 1").catch(() => undefined);
  await writer.execute("select 1").catch(() => undefined); // REPORTS
});
project(db, authority, id, site, readAgent, async (ctx) => {
  if (useRoot) ctx = getRootContext();
  await deliver(ctx.tx).catch(() => undefined); // REPORTS
  ctx.tx = getDb();
  await deliver(ctx.tx).catch(() => undefined);
});
project(db, authority, id, site, readAgent, async (ctx) => {
  const writer = ctx.tx;
  ctx = getRootContext();
  if (useTx) ctx.tx = writer;
  await deliver(ctx.tx).catch(() => undefined); // REPORTS
});
project(db, authority, id, site, readAgent, async ({ tx: writer } = fallback()) => {
  await deliver(writer).catch(() => undefined); // REPORTS
});
runEffectOwnerTransaction(db, effect, async (writer = fallback()) => {
  await deliver(writer).catch(() => undefined); // REPORTS
});
db.transaction(async (writer = fallback()) => {
  await writer.execute("select 1").catch(() => undefined); // REPORTS
});
`,
    "positive-handlers.ts": `
import { DrizzleQueryError, DrizzleQueryError as Q } from "drizzle-orm";
import { UnlistedError, ProjectDeletionStartedError as Impostor } from "@/server/db/unlisted";
import { ProjectDeletionStartedError } from "@/server/db/normal-work-authority";
import { DrizzleQueryError as BarrelQueryError } from "@/server/task-state/owner-mutations";
export async function run(tx: Tx) {
  try {
    await deliver(tx);
  } catch (err) { // REPORTS
    if (describeDbError(err)?.code === "23505") return;
    throw err;
  }
  await deliver(tx).catch((err) => { // REPORTS
    if (err instanceof DrizzleQueryError) return;
    throw err;
  });
  await deliver(tx).catch((err) => { // REPORTS
    if (!(err instanceof Q)) throw err;
  });
  await deliver(tx).catch((err) => { // REPORTS
    if (err instanceof UnlistedError) return;
    throw err;
  });
  await deliver(tx).catch((err) => { // REPORTS
    if (err instanceof BarrelQueryError) return;
    throw err;
  });
  await deliver(tx).catch((err) => { // REPORTS
    if (!(err instanceof Impostor)) throw err;
  });
  const Alias = ProjectDeletionStartedError;
  await deliver(tx).catch((err) => { // REPORTS
    const Alias = Q;
    if (!(err instanceof Alias)) throw err;
  });
  await deliver(tx).catch((err) => { // REPORTS
    if (err instanceof Alias || err instanceof UnlistedError) return;
    throw err;
  });
  await deliver(tx).catch((err) => { // REPORTS
    if (err instanceof Alias || abrupt()) return;
    throw err;
  });
  await deliver(tx).catch((err) => { // REPORTS
    err = getError();
    if (!(err instanceof Alias)) throw err;
  });
  await deliver(tx).catch((_err) => { // REPORTS
    const Promise = { reject: () => undefined };
    return Promise.reject();
  });
}
`,
    "negative.ts": `
import { ProjectDeletionStartedError, ProjectDeletionStartedError as Gone } from "@/server/db/normal-work-authority";
import { HandoffRefusal } from "@/server/engine/handoff-authority";
import { bestEffortInSavepoint as optional } from "@/server/db/best-effort-savepoint";
import { TaskOwnerMutationConflictError as Direct } from "@/server/task-state/owner-mutation-conflict-error";
import { TaskOwnerMutationConflictError } from "@/server/task-state/owner-mutations";
import { StaleTaskStateRevisionError } from "@/server/task-state/errors";
import { ResultDocumentProposalConflictError } from "@/server/engine/results/document-application";
export async function run(tx: Tx, root: AppDb) {
  await deliver(tx).catch((err) => { throw err; });
  await deliver(tx).catch((err) => Promise.reject(err));
  await optional(tx, "optional", async (sp: Tx) => deliver(sp), { isExpected: () => true }).catch(log => console.warn(log));
  try {
    await tx.transaction(async (sp) => deliver(sp));
  } catch (err) {
    log(err);
  }
  await deliver(root).catch(() => undefined);
  await getDb().transaction(async (handle) => {
    const leaf = (handle: AppDb) => deliver(handle).catch(() => undefined);
    const block = () => {
      const handle = root;
      return deliver(handle).catch(() => undefined);
    };
  });
  try {
    await deliver(tx);
  } catch (err) {
    if (err instanceof ProjectDeletionStartedError) log(err);
    else throw err;
  }
  const Alias = Gone;
  await deliver(tx).catch((err) => {
    if (!(err instanceof Alias)) throw err;
    log(err);
  });
  await deliver(tx).catch((err) => err instanceof Gone ? undefined : Promise.reject(err));
  await deliver(tx).catch((err) => {
    if (err instanceof TaskOwnerMutationConflictError || err instanceof StaleTaskStateRevisionError)
      return null;
    throw err;
  });
  await deliver(tx).catch((err) => {
    if (!(err instanceof ResultDocumentProposalConflictError)) throw err;
    log(err);
  });
  await deliver(tx).catch((err) => {
    if (!(err instanceof Direct)) throw err;
    log(err);
  });
  try {
    await authorizeLinkedChild(tx);
  } catch (error) {
    if (!(error instanceof HandoffRefusal)) throw error;
    return false;
  }
}
`,
  };

  it("reports every swallowed tx failure except verified domain refusals and rollback boundaries", () => {
    for (const [name, source] of Object.entries(fixtures)) {
      fs.writeFileSync(path.join(dir, name), source);
    }
    const rule = "no-swallowed-tx-catch";
    const config = path.join(dir, ".oxlintrc.json");
    fs.writeFileSync(
      config,
      JSON.stringify({
        plugins: [],
        categories: {},
        jsPlugins: [{ name: "unc", specifier: path.join(appRoot, "lint/unc-plugin.mjs") }],
        rules: { [`unc/${rule}`]: "error" },
      }),
    );

    const oxlint = path.join(appRoot, "node_modules/.bin/oxlint");
    let report: {
      diagnostics: { code: string; filename: string; labels: { span: { line: number } }[] }[];
      number_of_files: number;
    };
    try {
      execFileSync(oxlint, ["--config", config, "--format", "json", dir], {
        cwd: dir,
        encoding: "utf8",
      });
      throw new Error("oxlint must exit nonzero on the positive fixtures");
    } catch (err) {
      if (!(err instanceof Error) || !("stdout" in err) || typeof err.stdout !== "string")
        throw err;
      report = JSON.parse(err.stdout) as typeof report;
    }

    const expected = Object.entries(fixtures)
      .flatMap(([name, source]) =>
        source
          .split("\n")
          .flatMap((line, index) =>
            line.includes("// REPORTS") ? [`${name}:${String(index + 1)}`] : [],
          ),
      )
      .sort();
    expect(expected.length).toBeGreaterThan(0);
    expect(report.number_of_files).toBe(Object.keys(fixtures).length);
    expect(
      report.diagnostics
        .filter((diagnostic) => diagnostic.code.includes(rule))
        .map(
          (diagnostic) =>
            `${path.basename(diagnostic.filename)}:${String(diagnostic.labels[0]?.span.line)}`,
        )
        .sort(),
    ).toEqual(expected);
  });
});

describe("unc/no-internal-refs-in-comments", () => {
  const appRoot = path.resolve(__dirname, "../..");
  const rule = "no-internal-refs-in-comments";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-lint-comment-refs-"));
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Mark the exact bytes that should be highlighted, then strip the markers
  // before passing the files to Oxlint.
  const fixtures = {
    "comment-only.ts": "// é 🙂 ⟦UNC://⟧\n",
    "comments.ts": [
      "// ⟦memory://⟧12 and ⟦agent://⟧runner",
      "const value = 1; // ⟦upload://⟧report",
      "/* See ⟦user://⟧person */",
      "/**",
      " * ⟦task://⟧build",
      " * ⟦todo://⟧review and (⟦document://⟧notes)",
      " */",
      "export { value };",
    ].join("\r\n"),
    "markup.tsx": [
      "export const page = <div>{/* ⟦artifact://⟧diagram */}</div>;",
      "// <https://[::1]/v(1)/unc://path?next=memory://query#user://fragment>⟦evidence://⟧log",
      "// <https://example.com/wiki/O'Reilly#redirect=memory://12>⟦unc://⟧standalone",
      "// <https://example.com/wiki/O'Reilly ⟦memory://⟧12> <⟦unc://⟧project/task/1>",
      "// https://example.com/wiki/O'Reilly#redirect=memory://12 ⟦unc://⟧bare-url",
      "// 'https://example.com/wiki/guide#redirect=memory://12'⟦unc://⟧quoted-url",
      "// https://example.com/search?q=example)&next=unc://project/task/1 ⟦memory://⟧12",
      "// https://example.com/search?q=literal]}&next=memory://12 ⟦unc://⟧bare-brackets",
      "// [guide](https://example.com/v(1)/details#redirect=task://build)⟦unc://⟧markdown",
      "// https://example.com/unc://path?next=memory://query ⟦unc://⟧standalone",
    ].join("\n"),
    "allowed.tsx": [
      'export const text = "// unc://project/task/1";',
      "export const template = `/* memory://12 */`;",
      String.raw`export const pattern = /unc:\/\/[a-z]+/;`,
      'export const markup = <div title="user://person">unc://example/task/1</div>;',
      "// http://example.com ref https://example.com/file?q=sample#section",
      "// file:///tmp/sample.ts and file://localhost/tmp/sample.ts",
      "// extended+unc://example and external.memory://example and preview-unc://example",
      "// 1unc://not-a-scheme and memory:/not-a-ref",
    ].join("\n"),
  };

  interface Span {
    offset: number;
    length: number;
    line: number;
    column: number;
  }

  function runOxlint(config: string, targets: string[], extraArgs: string[] = []) {
    const run = spawnSync(
      path.join(appRoot, "node_modules/.bin/oxlint"),
      ["--config", config, "--format", "json", ...extraArgs, ...targets],
      { cwd: dir, encoding: "utf8" },
    );
    expect(run.error).toBeUndefined();
    expect(run.status, run.stderr || run.stdout).toBe(1);
    return JSON.parse(run.stdout) as {
      diagnostics: {
        code: string;
        filename: string;
        severity: string;
        labels: { span: Span }[];
      }[];
      number_of_files: number;
    };
  }

  it("reports only standalone reserved prefixes in comments, with exact error spans and no fix", () => {
    const config = path.join(dir, ".oxlintrc.json");
    fs.writeFileSync(
      config,
      JSON.stringify({
        plugins: [],
        categories: {},
        jsPlugins: [{ name: "unc", specifier: path.join(appRoot, "lint/unc-plugin.mjs") }],
        rules: { [`unc/${rule}`]: "error" },
      }),
    );

    const sources = Object.entries(fixtures).map(([name, marked]) => {
      const expected: Span[] = [];
      let source = "";
      let cursor = 0;
      for (const match of marked.matchAll(/⟦[^⟧]+⟧/g)) {
        const prefix = match[0].slice(1, -1);
        source += marked.slice(cursor, match.index);
        expected.push({
          offset: Buffer.byteLength(source),
          length: Buffer.byteLength(prefix),
          line: source.split("\n").length,
          column: Buffer.byteLength(source.slice(source.lastIndexOf("\n") + 1)) + 1,
        });
        source += prefix;
        cursor = match.index + match[0].length;
      }
      source += marked.slice(cursor);
      fs.writeFileSync(path.join(dir, name), source);
      return { name, source, expected };
    });

    const report = runOxlint(
      config,
      sources.map(({ name }) => path.join(dir, name)),
      ["--fix"],
    );
    expect(report.number_of_files).toBe(sources.length);
    expect(report.diagnostics).toHaveLength(
      sources.reduce((count, { expected }) => count + expected.length, 0),
    );
    for (const { name, source, expected } of sources) {
      expect(fs.readFileSync(path.join(dir, name), "utf8")).toBe(source);
      const diagnostics = report.diagnostics
        .filter(({ filename }) => path.basename(filename) === name)
        .map(({ code, severity, labels }) => ({
          code,
          severity,
          spans: labels.map(({ span }) => span),
        }));
      expect(diagnostics).toEqual(
        expected.map((span) => ({ code: `unc(${rule})`, severity: "error", spans: [span] })),
      );
    }
  });

  it("enables the rule as an error in the actual app lint config", () => {
    const target = path.join(dir, "app-config.ts");
    fs.writeFileSync(target, "// memory://12\n");
    const report = runOxlint(path.join(appRoot, ".oxlintrc.json"), [target]);
    expect(report.number_of_files).toBe(1);
    expect(report.diagnostics).toMatchObject([{ code: `unc(${rule})`, severity: "error" }]);
  });
});
