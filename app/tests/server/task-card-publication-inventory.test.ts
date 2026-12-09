import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const productionRoot = join(process.cwd(), "src");

function productionSources(dir = productionRoot): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return productionSources(path);
    return /\.(?:ts|tsx)$/.test(path) ? [path] : [];
  });
}

describe("task-card publication inventory", () => {
  it("has no postcommit compatibility cursor writer", () => {
    const violations = productionSources().flatMap((path) => {
      const source = readFileSync(path, "utf8");
      return source.includes("allocateCardCursorCompat") ||
        source.includes("publishForTaskMutation")
        ? [relative(productionRoot, path)]
        : [];
    });
    expect(violations).toEqual([]);
  });

  it("forbids direct allocators and counter DML outside the final statement builder", () => {
    const removed =
      /\b(?:allocateCardCursor|reserveCardCursor|reserveProjectCardCursor|recordReservedCardCursor|cancelReservedCardCursor|allocateTaskCardDeleteCursor|allocateTaskEntityCursor)\b/;
    const counterDml =
      /(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["`]?project_task_card_counters\b|\.(?:insert|update|delete)\(projectTaskCardCounters\)/gi;
    const violations = productionSources().flatMap((path) => {
      let source = readFileSync(path, "utf8");
      const name = relative(productionRoot, path);
      if (removed.test(source)) return [name];
      if (name === "server/task-state/card-cursor.ts") {
        const start = source.indexOf("function buildFinalCardCursorStatement(");
        const end = source.indexOf("export async function executeFinalCardCursorStatement(", start);
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        const builder = source.slice(start, end);
        expect(builder.match(counterDml)).toHaveLength(1);
        source = source.slice(0, start) + source.slice(end);
      }
      counterDml.lastIndex = 0;
      return counterDml.test(source) ? [name] : [];
    });
    expect(violations).toEqual([]);
  });

  it("registers opaque intents without taking the project counter inline", () => {
    const publication = readFileSync(
      join(productionRoot, "server/task-state/card-publication.ts"),
      "utf8",
    );
    const cursor = readFileSync(join(productionRoot, "server/task-state/card-cursor.ts"), "utf8");
    expect(publication).toContain("cursorRef: registerUpsertIntent(tx, target");
    expect(cursor).not.toMatch(/project_task_card_counters[\s\S]{0,300}FOR UPDATE/);
  });

  it("mints the task row lock token only inside the card publication owner", () => {
    const violations = productionSources().flatMap((path) => {
      const name = relative(productionRoot, path);
      if (name === "server/task-state/card-publication.ts") return [];
      const source = readFileSync(path, "utf8");
      return source.includes("taskRowLockBrand") || /as\s+TaskRowLock\b/.test(source) ? [name] : [];
    });
    expect(violations).toEqual([]);
  });

  it("requires a held task row before the project card counter", () => {
    const publication = readFileSync(
      join(productionRoot, "server/task-state/card-publication.ts"),
      "utf8",
    );
    const reserve = publication.slice(
      publication.indexOf("export async function reserveTaskCardMutation"),
      publication.indexOf("export async function lockTaskCardRow"),
    );
    expect(reserve).toContain("held: TaskRowLock");
    expect(reserve.indexOf("lockTaskCardRow(tx")).toBeGreaterThan(-1);
    expect(reserve.indexOf("lockTaskCardRow(tx")).toBeLessThan(
      reserve.indexOf("registerUpsertIntent"),
    );
  });

  it("prunes tombstone floors through the root final statement", () => {
    const cursor = readFileSync(join(productionRoot, "server/task-state/card-cursor.ts"), "utf8");
    const prune = cursor.slice(
      cursor.indexOf("export async function pruneTaskCardDeleteMarkers"),
      cursor.indexOf("function buildFinalCardCursorStatement"),
    );
    expect(prune).toContain("registerCardFloor(tx, projectId");
    expect(prune).not.toContain("UPDATE project_task_card_counters");
  });

  it("allocates validation card sequence only after the lifecycle owner applies", () => {
    const validation = readFileSync(
      join(productionRoot, "server/engine/validation-lifecycle.ts"),
      "utf8",
    );
    expect(validation).not.toContain("lockProjectCardCursorOrder");
    expect(validation).not.toContain("reserveCardCursor(tx");
    expect(validation.indexOf("recordTaskCardUpsert(ownerTx")).toBeGreaterThan(
      validation.indexOf("input.onApplied(ownerTx"),
    );
  });
});
