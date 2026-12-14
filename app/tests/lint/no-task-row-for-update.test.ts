import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Exercises `unc/no-task-row-for-update` and `unc/parent-first-task-locks` end to end by running oxlint over
 * fixtures. A `tasks` FOR UPDATE blocks the KEY SHARE a goal child's foreign-key
 * recheck takes on its goal, so parent-first lockers and child writers deadlock.
 * KEY SHARE can vanish during concurrent task updates and is not an owner lock.
 * Fixtures live in a temp dir outside the repo so `.oxlintrc.json` ignore
 * patterns and other rules cannot touch them.
 */

const APP_ROOT = path.resolve(__dirname, "../../");
const OXLINT = path.join(APP_ROOT, "node_modules/.bin/oxlint");

const PREAMBLE = `
declare const tasks: object;
declare const taskStates: object;
declare const agents: object;
declare const TASK_ROW_LOCK: "no key update";
declare function alias(table: object, name: string): object;
declare function sql(strings: TemplateStringsArray, ...values: unknown[]): object;
declare const tx: any;
declare const client: { query(text: string, params?: unknown[]): Promise<unknown> };
declare const id: string;
declare const lock: { noWait: true } | undefined;
declare const ids: string[];
declare const projectId: string;
declare const parentFirstTaskOrder: readonly [object, object];
declare function eq(column: unknown, value: unknown): object;
declare function inArray(column: unknown, values: unknown): object;
declare function and(...predicates: object[]): object;
declare function or(...predicates: object[]): object;
declare function ne(column: unknown, value: unknown): object;
declare const input: { taskId: string; agentId: number };
declare const otherId: string;
`;

/** The line the rule must report carries the marker. */
const MARKER = "// REPORTS";
const FIXTURES: Record<string, string> = {
  "positive-direct.ts": `${PREAMBLE}
export const direct = tx.select().from(tasks).where(id).limit(1)
  .for("update"); ${MARKER}
export const withOptions = tx.select().from(tasks).where(id)
  .for("update", lock); ${MARKER}
export const conditional = tx.select().from(tasks)
  .for(id ? "update" : "share"); ${MARKER}
`,
  "positive-joined.ts": `${PREAMBLE}
export const joined = tx.select().from(agents).innerJoin(tasks, id)
  .for("update"); ${MARKER}
export const ofTasks = tx.select().from(agents).innerJoin(tasks, id)
  .for("update", { of: tasks }); ${MARKER}
export const ofList = tx.select().from(agents).innerJoin(tasks, id)
  .for("update", { of: [agents, tasks] }); ${MARKER}
const goal = alias(tasks, "goal");
export const aliased = tx.select().from(goal)
  .for("update"); ${MARKER}
`,
  "positive-raw.ts": `${PREAMBLE}
export const template = sql\`SELECT id FROM tasks WHERE id = \${id} FOR UPDATE\`; ${MARKER}
export const interpolated = sql\`SELECT 1 FROM \${tasks} WHERE id = \${id} FOR UPDATE SKIP LOCKED\`; ${MARKER}
export const ofAlias = sql\`SELECT 1 FROM agents a JOIN tasks t ON t.id = a.task_id FOR UPDATE OF t\`; ${MARKER}
export const query = client.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [id]); ${MARKER}
`,
  "positive-descriptor.ts": `${PREAMBLE}
export const descriptor = {
  table: tasks,
  claimTokenColumn: id,
  rowLock: "update", ${MARKER}
};
`,
  "positive-key-share-direct.ts": `${PREAMBLE}
export const direct = tx.select().from(tasks).where(id).limit(1)
  .for("key share"); ${MARKER}
export const withOptions = tx.select().from(tasks).where(id)
  .for("key share", lock); ${MARKER}
export const conditional = tx.select().from(tasks)
  .for(id ? "key share" : "share"); ${MARKER}
`,
  "positive-key-share-joined.ts": `${PREAMBLE}
export const joined = tx.select().from(agents).innerJoin(tasks, id)
  .for("key share"); ${MARKER}
export const ofTasks = tx.select().from(agents).innerJoin(tasks, id)
  .for("key share", { of: tasks }); ${MARKER}
export const ofList = tx.select().from(agents).innerJoin(tasks, id)
  .for("key share", { of: [agents, tasks] }); ${MARKER}
const goal = alias(tasks, "goal");
export const aliased = tx.select().from(goal)
  .for("key share"); ${MARKER}
`,
  "positive-key-share-raw.ts": `${PREAMBLE}
export const template = sql\`SELECT id FROM tasks WHERE id = \${id} FOR KEY SHARE\`; ${MARKER}
export const interpolated = sql\`SELECT 1 FROM \${tasks} WHERE id = \${id} FOR KEY SHARE SKIP LOCKED\`; ${MARKER}
export const ofAlias = sql\`SELECT 1 FROM agents a JOIN tasks t ON t.id = a.task_id FOR KEY SHARE OF t\`; ${MARKER}
export const query = client.query("SELECT id FROM tasks WHERE id=$1 FOR KEY SHARE", [id]); ${MARKER}
`,
  "positive-key-share-descriptor.ts": `${PREAMBLE}
export const descriptor = {
  table: tasks,
  claimTokenColumn: id,
  rowLock: "key share", ${MARKER}
};
`,
  "positive-key-share-extra.ts": `${PREAMBLE}
const goal = alias(tasks, "goal");
export const alternate = tx.select().from(tasks)
  .for(id ? "no key update" : "key share"); ${MARKER}
export const ofAlias = tx.select().from(agents).innerJoin(goal, id)
  .for("key share", { of: goal }); ${MARKER}
export const ofAliasList = tx.select().from(agents).innerJoin(goal, id)
  .for("key share", { of: [agents, goal] }); ${MARKER}
export const conditionalOf = tx.select().from(tasks)
  .for("key share", id ? { of: agents } : { of: tasks }); ${MARKER}
export const implicitBranch = tx.select().from(tasks)
  .for("key share", id ? { of: agents } : undefined); ${MARKER}
export const conditionalTarget = tx.select().from(tasks)
  .for("key share", { of: id ? agents : tasks }); ${MARKER}
export const quoted = client.query('SELECT 1 FROM "tasks" AS "goal" FOR KEY SHARE OF "goal"'); ${MARKER}
export const targets = sql\`SELECT 1 FROM tasks t JOIN agents a ON a.task_id=t.id FOR KEY SHARE OF a, t\`; ${MARKER}
export const queryTemplate = client.query(\`SELECT id FROM tasks WHERE id=\${id} FOR KEY SHARE\`); ${MARKER}
export const spaced = client.query("SELECT 1 FROM tasks FOR KEY     SHARE"); ${MARKER}
export const aliasedDescriptor = {
  table: goal,
  claimTokenColumn: id,
  rowLock: id ? "no key update" : "key share", ${MARKER}
};
`,
  "negative-key-share-other-tables.ts": `${PREAMBLE}
export const states = tx.select().from(taskStates).where(id).for("key share");
export const ofOther = tx.select().from(agents).innerJoin(tasks, id)
  .for("key share", { of: agents });
const goal = alias(tasks, "goal");
export const ofOtherAlias = tx.select().from(agents).innerJoin(goal, id)
  .for("key share", { of: [agents] });
export const conditionalOf = tx.select().from(tasks)
  .for("key share", id ? { of: agents } : { of: taskStates });
export const conditionalTarget = tx.select().from(tasks)
  .for("key share", { of: id ? agents : taskStates });
export const raw = sql\`SELECT 1 FROM task_states WHERE task_id = \${id} FOR KEY SHARE\`;
export const rawOther = sql\`SELECT 1 FROM agents a JOIN tasks t ON t.id = a.task_id FOR KEY SHARE OF a\`;
export const rawOtherQuoted = client.query('SELECT 1 FROM "tasks" t JOIN "agents" a ON a.task_id=t.id FOR KEY SHARE OF "a"');
export const otherDescriptor = { table: agents, claimTokenColumn: id, rowLock: "key share" };
export const rawShare = sql\`SELECT 1 FROM tasks FOR SHARE\`;
export const shareDescriptor = { table: tasks, claimTokenColumn: id, rowLock: "share" };
`,
  "negative-task-row-lock.ts": `${PREAMBLE}
export const direct = tx.select().from(tasks).where(id).for(TASK_ROW_LOCK);
export const options = tx.select().from(tasks).where(id).for(TASK_ROW_LOCK, lock);
export const share = tx.select().from(tasks).where(id).for("share");
export const raw = sql\`SELECT id FROM tasks WHERE id = \${id} FOR NO KEY UPDATE\`;
export const descriptor = { table: tasks, claimTokenColumn: id, rowLock: TASK_ROW_LOCK };
`,
  "negative-other-tables.ts": `${PREAMBLE}
export const states = tx.select().from(taskStates).where(id).for("update");
export const ofOther = tx.select().from(agents).innerJoin(tasks, id)
  .for("update", { of: agents });
export const raw = sql\`SELECT 1 FROM task_states WHERE task_id = \${id} FOR UPDATE\`;
export const ofOtherAlias = sql\`SELECT 1 FROM agents a JOIN tasks t ON t.id = a.task_id FOR UPDATE OF a\`;
export const otherDescriptor = { table: agents, claimTokenColumn: id, rowLock: "update" };
`,
  "negative-disabled.ts": `${PREAMBLE}
export const deletion = tx.select().from(tasks).where(id)
  // oxlint-disable-next-line unc/no-task-row-for-update -- Deletion blocks task-referencing inserts.
  .for("update");
`,
};

/** Multi-row `tasks` locks must take orchestration parents first (`parentFirstTaskOrder`). */
const PARENT_FIRST_FIXTURES: Record<string, string> = {
  "positive-in-array.ts": `${PREAMBLE}
export const byId = tx.select().from(tasks).where(inArray(tasks.id, ids)).orderBy(tasks.id)
  .for(TASK_ROW_LOCK); ${MARKER}
export const unordered = tx.select().from(tasks).where(and(eq(tasks.projectId, projectId), inArray(tasks.id, ids)))
  .for("share"); ${MARKER}
export const project = tx.select().from(tasks).where(eq(tasks.projectId, projectId)).orderBy(tasks.id)
  .for(TASK_ROW_LOCK, lock); ${MARKER}
`,
  "positive-unproven.ts": `${PREAMBLE}
export const scan = tx.select().from(tasks).orderBy(tasks.id)
  .for(TASK_ROW_LOCK); ${MARKER}
export const notEqual = tx.select().from(tasks).where(ne(tasks.projectId, projectId))
  .for(TASK_ROW_LOCK); ${MARKER}
export const either = tx.select().from(tasks).where(or(eq(tasks.id, id), eq(tasks.id, otherId)))
  .for(TASK_ROW_LOCK); ${MARKER}
export const byRuntime = tx.select().from(tasks).innerJoin(agents, eq(agents.taskId, tasks.id))
  .where(eq(agents.runtimeId, id))
  .for(TASK_ROW_LOCK, { of: tasks }); ${MARKER}
`,
  "positive-loop.ts": `${PREAMBLE}
export async function perId() {
  for (const taskId of ids) {
    await tx.select().from(tasks).where(eq(tasks.id, taskId))
      .for(TASK_ROW_LOCK); ${MARKER}
  }
}
`,
  "positive-parent-first-raw.ts": `${PREAMBLE}
export const raw = sql\`SELECT id FROM tasks WHERE id IN (\${ids}) ORDER BY id FOR NO KEY UPDATE\`; ${MARKER}
export const any = sql\`SELECT id FROM tasks WHERE id = ANY(\${ids}) FOR SHARE\`; ${MARKER}
export const goalOnly = sql\`SELECT id FROM tasks WHERE id IN (\${ids}) ORDER BY CASE WHEN kind = 'goal' THEN 0 ELSE 1 END, id FOR NO KEY UPDATE\`; ${MARKER}
export const reversed = sql\`SELECT id FROM tasks WHERE id IN (\${ids}) ORDER BY CASE WHEN kind = 'collab' THEN 2 WHEN kind = 'goal' THEN 1 ELSE 0 END, id FOR NO KEY UPDATE\`; ${MARKER}
export const kindOnly = sql\`SELECT id FROM tasks WHERE id IN (\${ids}) ORDER BY CASE WHEN kind = 'collab' THEN 0 WHEN kind = 'goal' THEN 1 ELSE 2 END, id FOR NO KEY UPDATE\`; ${MARKER}
export const idFirst = sql\`SELECT id FROM tasks WHERE id IN (\${ids}) ORDER BY id, CASE WHEN kind = 'collab' AND parent_task_id IS NULL AND goal_task_id IS NULL THEN 0 WHEN kind = 'goal' THEN 1 ELSE 2 END FOR NO KEY UPDATE\`; ${MARKER}
export const idDesc = sql\`SELECT id FROM tasks WHERE id IN (\${ids}) ORDER BY CASE WHEN kind = 'collab' AND parent_task_id IS NULL AND goal_task_id IS NULL THEN 0 WHEN kind = 'goal' THEN 1 ELSE 2 END, id DESC FOR NO KEY UPDATE\`; ${MARKER}
export const outsideOrder = sql\`SELECT id FROM tasks WHERE id IN (\${ids}) AND kind = 'collab' ORDER BY id FOR NO KEY UPDATE\`; ${MARKER}
export const otherCte = sql\`WITH shown AS (SELECT id FROM tasks ORDER BY CASE WHEN kind = 'collab' AND parent_task_id IS NULL AND goal_task_id IS NULL THEN 0 WHEN kind = 'goal' THEN 1 ELSE 2 END, id) SELECT * FROM tasks WHERE id IN (SELECT id FROM shown) ORDER BY id FOR NO KEY UPDATE\`; ${MARKER}
export const commented = sql\`SELECT id FROM tasks WHERE id IN (\${ids}) -- Select task owners first. ${MARKER}
  ORDER BY id FOR NO KEY UPDATE\`;
export const literal = sql\`SELECT id FROM tasks WHERE id IN (\${ids}) AND title <> 'select' /* select ( */ ORDER BY id FOR NO KEY UPDATE\`; ${MARKER}
export const quotedDesc = sql\`SELECT id FROM tasks WHERE id IN (\${ids}) ORDER BY CASE WHEN kind = 'collab' AND parent_task_id IS NULL AND goal_task_id IS NULL THEN 0 WHEN kind = 'goal' THEN 1 ELSE 2 END, "id" DESC FOR NO KEY UPDATE\`; ${MARKER}
`,
  "negative-parent-first.ts": `${PREAMBLE}
export const ordered = tx.select().from(tasks).where(inArray(tasks.id, ids))
  .orderBy(...parentFirstTaskOrder).for(TASK_ROW_LOCK);
export const single = tx.select().from(tasks).where(eq(tasks.id, id)).for(TASK_ROW_LOCK);
export const limited = tx.select().from(agents).innerJoin(tasks, id)
  .where(eq(tasks.projectId, projectId)).limit(1).for("share", { of: [agents, tasks] });
export const byNumber = tx.select().from(tasks)
  .where(and(eq(tasks.projectId, projectId), eq(tasks.number, 7))).for(TASK_ROW_LOCK);
export const byAgent = tx.select().from(tasks).innerJoin(agents, eq(agents.taskId, tasks.id))
  .where(eq(agents.id, input.agentId)).for(TASK_ROW_LOCK, { of: tasks });
export const byJoinedColumn = tx.select().from(taskStates).innerJoin(tasks, eq(tasks.id, taskStates.taskId))
  .where(and(eq(taskStates.taskId, input.taskId), eq(tasks.projectId, projectId))).for(TASK_ROW_LOCK);
export const unlocked = tx.select().from(tasks).where(inArray(tasks.id, ids)).orderBy(tasks.id);
export const otherTable = tx.select().from(taskStates).where(inArray(taskStates.taskId, ids)).for("update");
export const raw = sql\`SELECT id FROM tasks WHERE id IN (\${ids})
  ORDER BY CASE WHEN kind = 'collab' AND parent_task_id IS NULL AND goal_task_id IS NULL THEN 0 WHEN kind = 'goal' THEN 1 ELSE 2 END, id FOR NO KEY UPDATE\`;
export const qualified = sql\`SELECT t.id FROM tasks t WHERE t.id IN (\${ids})
  ORDER BY CASE WHEN t.kind = 'collab' AND t.parent_task_id IS NULL AND t.goal_task_id IS NULL THEN 0 WHEN t.kind = 'goal' THEN 1 ELSE 2 END, t.id ASC FOR NO KEY UPDATE\`;
export const lockingCte = sql\`WITH locked AS MATERIALIZED (SELECT id FROM tasks WHERE id IN (SELECT id FROM picks)
  ORDER BY CASE WHEN kind = 'collab' AND parent_task_id IS NULL AND goal_task_id IS NULL THEN 0 WHEN kind = 'goal' THEN 1 ELSE 2 END, "id" LIMIT \${ids.length} FOR NO KEY UPDATE) SELECT id FROM locked ORDER BY id\`;
export async function perIdInCallback() {
  for (const taskId of ids) {
    await tx.transaction((inner: any) =>
      inner.select().from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK),
    );
  }
}
export async function disabled() {
  for (const taskId of ids) {
    await tx.select().from(tasks).where(eq(tasks.id, taskId))
      // oxlint-disable-next-line unc/parent-first-task-locks -- Members are never parents.
      .for(TASK_ROW_LOCK);
  }
}
`,
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "unc-lint-task-row-lock-"));
afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

interface OxlintDiagnostic {
  code: string;
  message: string;
  filename: string;
  labels?: { span: { line: number } }[];
}
interface OxlintJsonReport {
  diagnostics: OxlintDiagnostic[];
  number_of_files: number;
}

/** `--format json`: the human renderer changes shape with the terminal. */
function runOxlint(rule: string, fixtures: Record<string, string>): OxlintJsonReport {
  const dir = path.join(tmpRoot, rule);
  fs.mkdirSync(dir);
  for (const [name, source] of Object.entries(fixtures)) {
    fs.writeFileSync(path.join(dir, name), source);
  }
  fs.writeFileSync(
    path.join(dir, ".oxlintrc.json"),
    JSON.stringify({
      plugins: [],
      categories: {},
      jsPlugins: [{ name: "unc", specifier: path.join(APP_ROOT, "lint/unc-plugin.mjs") }],
      rules: { [`unc/${rule}`]: "error" },
    }),
  );
  const args = ["--config", path.join(dir, ".oxlintrc.json"), "--format", "json", dir];
  let output = "";
  try {
    output = execFileSync(OXLINT, args, { cwd: dir, encoding: "utf8" });
  } catch (err) {
    // oxlint exits non-zero when it reports. Only stdout carries the JSON.
    const failure = err as { stdout?: string };
    output = failure.stdout ?? "";
  }
  try {
    return JSON.parse(output) as OxlintJsonReport;
  } catch {
    throw new Error(`oxlint did not return JSON:\n${output}`);
  }
}

function reportedLines(report: OxlintJsonReport, rule: string) {
  return report.diagnostics
    .filter((diagnostic) => diagnostic.code.includes(rule))
    .map((diagnostic) => {
      const line = diagnostic.labels?.[0]?.span.line;
      return `${path.basename(diagnostic.filename)}:${String(line ?? "?")}`;
    })
    .sort((a, b) => a.localeCompare(b));
}

function markedLines(fixtures: Record<string, string>) {
  return Object.entries(fixtures)
    .flatMap(([name, source]) =>
      source
        .split("\n")
        .flatMap((line, index) => (line.includes(MARKER) ? [`${name}:${String(index + 1)}`] : [])),
    )
    .sort((a, b) => a.localeCompare(b));
}

describe("unc/no-task-row-for-update", () => {
  const report = runOxlint("no-task-row-for-update", FIXTURES);
  const reported = reportedLines(report, "no-task-row-for-update");
  const expected = markedLines(FIXTURES);

  it("lints every fixture", () => {
    expect(report.number_of_files).toBe(Object.keys(FIXTURES).length);
  });

  it("reports direct, joined, aliased, raw and descriptor task UPDATE/KEY SHARE locks", () => {
    expect(reported).toEqual(expected);
    expect(expected.length).toBe(35);
  });

  it("explains lost ownership separately from UPDATE foreign-key conflicts", () => {
    const keyShare = report.diagnostics.filter(
      (diagnostic) =>
        diagnostic.code.includes("no-task-row-for-update") &&
        path.basename(diagnostic.filename).startsWith("positive-key-share-"),
    );
    expect(keyShare).toHaveLength(23);
    for (const diagnostic of keyShare) {
      expect(diagnostic.message).toContain(
        "KEY SHARE is not a durable task owner lock; use TASK_ROW_LOCK",
      );
    }
    const update = report.diagnostics.find(
      (diagnostic) =>
        diagnostic.code.includes("no-task-row-for-update") &&
        path.basename(diagnostic.filename).startsWith("positive-direct."),
    );
    expect(update?.message).toContain("This locks a `tasks` row FOR UPDATE");
  });

  it("accepts TASK_ROW_LOCK, other tables, OF on another table and disabled sites", () => {
    expect(reported.filter((hit) => hit.startsWith("negative-"))).toEqual([]);
  });
});

describe("unc/parent-first-task-locks", () => {
  const report = runOxlint("parent-first-task-locks", PARENT_FIRST_FIXTURES);
  const reported = reportedLines(report, "parent-first-task-locks");
  const expected = markedLines(PARENT_FIRST_FIXTURES);

  it("lints every fixture", () => {
    expect(report.number_of_files).toBe(Object.keys(PARENT_FIRST_FIXTURES).length);
  });

  it("reports multi-row, unproven, per-id loop and raw task locks without parent-first order", () => {
    expect(reported).toEqual(expected);
    expect(expected.length).toBe(20);
  });

  it("accepts parentFirstTaskOrder, key-pinned (direct or through joins), unlocked, callback and disabled sites", () => {
    expect(reported.filter((hit) => hit.startsWith("negative-"))).toEqual([]);
  });
});
