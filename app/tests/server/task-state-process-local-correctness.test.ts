import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../src/server/task-state/", import.meta.url);

function typescriptFiles(path: string): string[] {
  return readdirSync(path).flatMap((name) => {
    const child = join(path, name);
    return statSync(child).isDirectory()
      ? typescriptFiles(child)
      : /\.tsx?$/.test(name)
        ? [child]
        : [];
  });
}

/**
 * Correctness in this package is durable and database-coordinated. Local hubs
 * elsewhere may optimize delivery, but no task-state module may introduce a
 * singleton, mutable collection, timer, or in-process mutex as an arbiter.
 */
describe("task-state has no process-local correctness", () => {
  it("contains no process-local coordination primitives", () => {
    for (const file of typescriptFiles(ROOT.pathname)) {
      const source = readFileSync(file, "utf8");
      const withoutBoundedDatabaseWaits = source.replace(
        /await new Promise\(\(resolve\) => setTimeout\(resolve, \d+\)\);/g,
        "",
      );
      expect(source, file).not.toMatch(/\bglobalThis\b/);
      expect(withoutBoundedDatabaseWaits, file).not.toMatch(/\bset(?:Timeout|Interval)\s*\(/);
      expect(source, file).not.toMatch(/\b(?:Mutex|Semaphore)\b/);
      expect(source, file).not.toMatch(
        /^(?:const|let|var)\s+\w+(?:\s*:[^=]+)?\s*=\s*new\s+(?:Map|Set)\b/m,
      );
    }
  });
});

describe("task-state bootstrap dependencies", () => {
  it("keeps tRPC refusal classification on the dependency-free error leaf", () => {
    const init = readFileSync(new URL("../../src/server/trpc/init.ts", import.meta.url), "utf8");
    const leaf = readFileSync(new URL("command-refused-error.ts", ROOT), "utf8");
    expect(init).not.toMatch(/from\s+["']@\/server\/task-state\/command-outcome["']/);
    expect(init).toMatch(/from\s+["']@\/server\/task-state\/command-refused-error["']/);
    expect(leaf).not.toMatch(/^\s*import\b|\brequire\s*\(/m);
  });
});
