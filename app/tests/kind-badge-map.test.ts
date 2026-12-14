import { describe, expect, it } from "vitest";

import {
  fileChangeBadge,
  memoryChangeBadge,
  todoKindBadge,
  type FileChangeKind,
} from "@/components/ui/kind-badge-map";
import { todoKindTone } from "@/lib/status-tone";
import { todoKindEnum, type TodoKind } from "@/server/db/schema";

describe("todoKindBadge", () => {
  it.each([
    ["question", "Q", "Question", "attention"],
    ["assignment", "A", "Assignment", "active"],
    ["todo", "T", "Todo", "inactive"],
    ["blocker", "B", "Blocker", "error"],
  ] as const)("maps %s -> %s / %s / %s", (kind, letter, word, tone) => {
    const badge = todoKindBadge(kind);
    expect(badge).toEqual({ letter, word, tone });
  });

  it("agrees with todoKindTone(kind) for every TodoKind", () => {
    for (const kind of todoKindEnum) {
      expect(todoKindBadge(kind).tone).toBe(todoKindTone(kind));
    }
  });

  it("is exhaustive over the TodoKind union — no case falls through to undefined", () => {
    for (const kind of todoKindEnum) {
      const badge = todoKindBadge(kind);
      expect(badge).toBeDefined();
      expect(badge.letter).toBeTruthy();
      expect(badge.word).toBeTruthy();
      expect(badge.tone).toBeTruthy();
    }
  });

  it("falls back to a safe badge for an out-of-union kind instead of throwing or returning undefined", () => {
    // TodoKind is a closed union only at the type level. A value that slips
    // past a runtime boundary (e.g. a stale DB row with a kind added in a
    // newer app version) is caught by the never-exhaustive fallbackBadge(),
    // which returns a safe placeholder rather than undefined.
    const [bogus] = ["bogus"];
    const badge = todoKindBadge(bogus as TodoKind);
    expect(badge).toEqual({ letter: "?", word: "bogus", tone: "inactive" });
  });
});

describe("fileChangeBadge", () => {
  it.each([
    ["added", "A", "Added", "active"],
    ["modified", "M", "Modified", "attention"],
    ["deleted", "D", "Deleted", "error"],
    ["renamed", "R", "Renamed", "inactive"],
  ] as const)("maps %s -> %s / %s / %s", (kind, letter, word, tone) => {
    const badge = fileChangeBadge(kind);
    expect(badge).toEqual({ letter, word, tone });
  });

  it("is exhaustive over the FileChangeKind union — no case falls through to undefined", () => {
    const kinds: readonly FileChangeKind[] = ["added", "modified", "deleted", "renamed"];
    for (const kind of kinds) {
      const badge = fileChangeBadge(kind);
      expect(badge).toBeDefined();
      expect(badge.letter).toBeTruthy();
      expect(badge.word).toBeTruthy();
      expect(badge.tone).toBeTruthy();
    }
  });

  it("falls back to a safe badge for an out-of-union kind instead of throwing or returning undefined", () => {
    const [bogus] = ["bogus"];
    const badge = fileChangeBadge(bogus as FileChangeKind);
    expect(badge).toEqual({ letter: "?", word: "bogus", tone: "inactive" });
  });
});

describe("memoryChangeBadge", () => {
  it.each([
    ["create", "N", "Created", "active"],
    ["update", "M", "Updated", "attention"],
    ["delete", "D", "Deleted", "error"],
  ] as const)("maps %s to document-style operation badge", (op, letter, word, tone) => {
    expect(memoryChangeBadge(op)).toEqual({ letter, word, tone });
  });
});
