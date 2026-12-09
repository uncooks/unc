import { describe, expect, it } from "vitest";
import { findTaskReference } from "@/server/engine/memory/task-refs";

describe("findTaskReference", () => {
  it("matches delimited and prose task-number references", () => {
    const positives: [string, string][] = [
      ["see task #299 for context", "task #299"],
      ["fixed in task#299", "task#299"],
      ["introduced by task_200", "task_200"],
      ["branch task-300 work", "task-300"],
      ["task299 changed this", "task299"],
      ["plain prose task 261 reference", "task 261"],
      ["Task #12 (capitalized)", "Task #12"],
      ["TASK_42 upper", "TASK_42"],
    ];
    for (const [text, expected] of positives) {
      expect(findTaskReference(text)).toBe(expected);
    }
  });

  it("returns null for non-references", () => {
    const negatives = [
      "tasks 5 are done", // plural word, not "task <n>"
      "subtask 3 remains", // larger word, no boundary
      "multitask scheduling",
      "the task is done", // no digits
      "task: write the docs",
      "completed all work without ids",
    ];
    for (const text of negatives) {
      expect(findTaskReference(text)).toBeNull();
    }
  });

  it("ignores task refs quoted inside backticks or fenced code", () => {
    const excluded = [
      "the guard rejects `task #299` spellings", // inline span
      "matches `task_200`, `task-300`, and `task299`",
      "example: `Task #12`",
      "```\nfixed in task #299\n```", // fenced block
      "prefix\n```ts\nconst id = 'task_200';\n```\nsuffix",
    ];
    for (const text of excluded) {
      expect(findTaskReference(text)).toBeNull();
    }
  });

  it("still rejects a prose ref sitting next to backticked examples", () => {
    // A backticked example must not license an unquoted prose ref elsewhere.
    const text = "spellings like `task #299` are fine, but see task 261 for context";
    expect(findTaskReference(text)).toBe("task 261");
  });

  it("rejects a prose ref that follows a fenced code block", () => {
    const text = "```\nsafe task_200\n```\nprose task-300 leaks";
    expect(findTaskReference(text)).toBe("task-300");
  });

  it("keeps offsets aligned when astral chars precede a code span", () => {
    // Regression: code-point vs UTF-16 index drift once let a prose ref through
    // when an emoji sat before a backtick span. The masked slice must still
    // report the real prose ref, not blanked/adjacent text.
    expect(findTaskReference("😀😀 `x` task 5")).toBe("task 5");
    expect(findTaskReference("😀😀 ```code``` task 5")).toBe("task 5");
    expect(findTaskReference("😀 `safe task_200` still task-300")).toBe("task-300");
    // A backticked ref preceded by an emoji is still correctly exempt.
    expect(findTaskReference("😀😀 quote `task #299` only")).toBeNull();
  });
});
