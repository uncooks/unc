import { todoKindTone, type StatusTone } from "@/lib/status-tone";
import type { TodoKind } from "@/server/db/schema";

function fallbackBadge(kind: never, letter = "?", tone: StatusTone = "inactive") {
  return { letter, word: String(kind), tone };
}

/** Pure, DOM-free mapping from a todo's kind to its mini kind-badge letter,
 *  tooltip word, and status tone. Node-testable — no React,
 *  no `./tooltip` import chain. */
export function todoKindBadge(kind: TodoKind): { letter: string; word: string; tone: StatusTone } {
  switch (kind) {
    case "question":
      return { letter: "Q", word: "Question", tone: todoKindTone(kind) };
    case "assignment":
      return { letter: "A", word: "Assignment", tone: todoKindTone(kind) };
    case "todo":
      return { letter: "T", word: "Todo", tone: todoKindTone(kind) };
    case "blocker":
      return { letter: "B", word: "Blocker", tone: todoKindTone(kind) };
  }
  return fallbackBadge(kind);
}

/** File-change kinds shown in condensed "changed files" rows. Not a DB enum —
 *  local to the kind-badge vocabulary. */
export type FileChangeKind = "added" | "modified" | "deleted" | "renamed";

/** Pure, DOM-free mapping from a file-change kind to its mini kind-badge
 *  letter, tooltip word, and status tone. Node-testable. */
export function fileChangeBadge(kind: FileChangeKind): {
  letter: string;
  word: string;
  tone: StatusTone;
} {
  switch (kind) {
    case "added":
      return { letter: "A", word: "Added", tone: "active" };
    case "modified":
      return { letter: "M", word: "Modified", tone: "attention" };
    case "deleted":
      return { letter: "D", word: "Deleted", tone: "error" };
    case "renamed":
      return { letter: "R", word: "Renamed", tone: "inactive" };
  }
  return fallbackBadge(kind);
}

/** Memory operation badges use the same N/M vocabulary as document sidebar rows. */
export function memoryChangeBadge(op: "create" | "update" | "delete"): {
  letter: string;
  word: string;
  tone: StatusTone;
} {
  switch (op) {
    case "create":
      return { letter: "N", word: "Created", tone: "active" };
    case "update":
      return { letter: "M", word: "Updated", tone: "attention" };
    case "delete":
      return { letter: "D", word: "Deleted", tone: "error" };
  }
}
