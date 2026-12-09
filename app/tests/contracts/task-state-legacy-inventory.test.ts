import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LEGACY_DECODE_ONLY_taskStatusEnum } from "@/lib/task-state/events";

const ROOT = path.resolve(__dirname, "../../");

async function source(relativePath: string): Promise<string> {
  return fs.readFile(path.join(ROOT, relativePath), "utf8");
}

async function productionSources(): Promise<{ file: string; text: string }[]> {
  const root = path.join(ROOT, "src");
  const files: string[] = [];
  async function walk(folder: string): Promise<void> {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.[cm]?[tj]sx?$/.test(entry.name)) files.push(full);
    }
  }
  await walk(root);
  return Promise.all(
    files.map(async (file) => ({
      file: path.relative(ROOT, file),
      text: await fs.readFile(file, "utf8"),
    })),
  );
}

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

describe("retired task-status contract", () => {
  it("keeps the seven-value vocabulary only for historical decode", () => {
    expect(LEGACY_DECODE_ONLY_taskStatusEnum).toEqual([
      "created",
      "planning",
      "running",
      "review",
      "completed",
      "cancelled",
      "failed",
    ]);
  });

  it("removes the legacy task columns and helpers from the live schema", async () => {
    const schema = await source("src/server/db/schema.ts");
    const taskTable = schema.slice(
      schema.indexOf("export const tasks = pgTable("),
      schema.indexOf("export const taskStates = pgTable("),
    );
    const lifecycle = await source("src/server/db/lifecycle.ts");
    expect(taskTable).not.toContain("taskStatusEnum");
    expect(taskTable).not.toMatch(/\bstatus:\s*text\("status"\).*TaskStatus/);
    expect(taskTable).not.toContain('finishedAt: timestamp("finished_at"');
    expect(lifecycle).not.toContain("TERMINAL_TASK_STATUSES");
    expect(lifecycle).not.toContain("ARCHIVED_TASK_STATUSES");
    expect(lifecycle).not.toContain("finishedAtFor");
  });

  it("has no live SQL reader or writer for the retired task columns", async () => {
    const hits = (await productionSources()).flatMap(({ file, text }) => {
      const executableText = withoutComments(text);
      const matches = [
        ...executableText.matchAll(/\btasks\.(status|finishedAt)\b/g),
        ...executableText.matchAll(/\btask\.(status|finishedAt)\b/g),
      ];
      return matches.map((match) => `${file}:${match[0]}`);
    });
    expect(hits).toEqual([]);
  });

  it("retains decode-only historical lifecycle events and transcript rendering", async () => {
    const wire = await source("src/lib/ui-event-wire.ts");
    const jsonTypes = await source("src/server/db/json-types.ts");
    const transcript = await source("src/lib/chat-transcript-events.ts");
    expect(wire).toContain('type: z.literal("UserUpdateTaskStatus")');
    expect(jsonTypes).toContain('type: "UserUpdateTaskStatus"');
    expect(transcript).toContain('ev.payload.type === "UserUpdateTaskStatus"');
  });
});
