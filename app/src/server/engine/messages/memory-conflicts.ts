export type MemoryConflictMessageVariant =
  | "task"
  | "goal_child"
  | "goal"
  | "completion"
  | "postmerge"
  | "terminal";
export interface MemoryConflictMessageInput {
  seqs: readonly {
    seq: number;
    categories: readonly string[];
    path: string;
    currentDescription?: string | null;
    proposedDescription?: string | null;
  }[];
}

export const MEMORY_APPLICATION_IN_PROGRESS = "memory application in progress, retry";
export const MEMORY_CONFLICT_NOTIFICATION_PENDING = "conflict notification pending, retry";
export const MEMORY_CONFLICT_DESCRIPTION_REQUIRED =
  "description conflicted; pass --desc to resolve it";
export const MEMORY_CONFLICT_MARKERS = "Resolve memory conflict markers before saving the memory";
export const MEMORY_CONFLICT_IMMUTABLE =
  "the destination is immutable; resolve to its current content";

function display(value: string): string {
  return value.replace(
    /[\u0000-\u001f\u007f]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function formatResultMemoryConflictsBlocked(seqs: readonly number[]): string {
  return `Resolve staged memory conflicts before submitting or completing this task: ${seqs.map((seq) => `memory://${String(seq)}`).join(", ")}.`;
}

export function formatMemoryConflictMessage(
  variant: MemoryConflictMessageVariant,
  input: MemoryConflictMessageInput,
): string {
  const guidance: Record<string, string> = {
    content: "Resolve the conflict markers in the file.",
    description: "The description conflicted; pass --desc explicitly.",
    kind: "The current destination kind wins.",
    visibility: "The current destination visibility wins.",
    delete_changed:
      "Use mem rm to confirm deletion, or mem update --file with the current content to keep it.",
    delete_referenced:
      "Remove inbound references before confirming with mem rm; mem update --file with the current content keeps it.",
    destination_deleted:
      "Use mem update --file to recreate under the same seq, or mem rm to accept the deletion.",
    destination_immutable:
      "The file contains current content. Submit it unchanged with mem update --file; all current destination fields win and the next application settles a no-op.",
    missing_reference: "Remove references to unavailable memories.",
    size_limit: "Shorten the merged body.",
  };
  const lines = [
    variant === "terminal"
      ? "Your staged memory changes need repair before this task can finish."
      : "Your staged memory changes need repair before acceptance.",
  ];
  for (const memory of input.seqs) {
    lines.push(`memory://${String(memory.seq)} — ${display(memory.path)}`);
    lines.push(
      `  Resolve: mem update ${String(memory.seq)} --file "${display(memory.path)}"${memory.categories.includes("description") ? ' --desc "<resolved description>"' : ""} --rationale "resolve staged conflict"`,
    );
    for (const category of memory.categories)
      lines.push(
        `- ${display(category)}: ${guidance[category] ?? "Resolve this conflict before resubmitting."}`,
      );
    if (memory.categories.includes("description")) {
      lines.push(`  Current description: ${display(memory.currentDescription ?? "(deleted)")}`);
      lines.push(`  Proposed description: ${display(memory.proposedDescription ?? "(deleted)")}`);
    }
  }
  lines.push(
    "Use the per-memory Resolve command above (or mem rm <seq> for a confirmed deletion). Bare --file also selects that memory's prepared file. Do not use mem get --overwrite.",
  );
  if (variant === "goal")
    lines.push("Call set_task_progress(100) to re-enter assessment before submit_result.");
  if (variant === "postmerge")
    lines.push("The provider merge is complete; repair these memory changes on the reopened task.");
  lines.push(
    variant === "terminal"
      ? "Resolve these memories with the mem tools, then finish normally. For a memory-repair-only cycle, do not call submit_result or create another merge request. The repair obligation publishes the resolved heads and restores the original successful closure. If additional work has been admitted, complete that follow-up through its normal path."
      : "Then resubmit the Result with submit_result.",
  );
  return lines.join("\n");
}
