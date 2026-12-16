import type { MemoryChangeFields, TaskMemoryChange } from "@/lib/task-memory-changes";

/** The persisted settlement snapshots, not today's shared row, own a historical diff. */
export function memoryChangeSides(change: TaskMemoryChange): {
  before: MemoryChangeFields;
  after: MemoryChangeFields;
} {
  if (change.source === "changelog") return { before: change.before, after: change.after };
  if (change.status === "applied")
    return {
      before: {
        description: change.appliedBaseDescription,
        content: change.appliedBaseContent,
        kind: change.appliedBaseKindName,
        visibility: change.appliedBaseVisibility,
      },
      after: {
        description: change.appliedDescription,
        content: change.appliedContent,
        kind: change.appliedKindName,
        visibility: change.appliedVisibility,
      },
    };
  const current = change.status === "conflict" ? change.conflict?.current : undefined;
  return {
    before:
      current !== undefined
        ? {
            description: current?.description ?? null,
            content: current?.content ?? null,
            kind: change.conflictCurrentKindName,
            visibility: current?.visibility ?? null,
          }
        : {
            description: change.baseDescription,
            content: change.baseContent,
            kind: change.baseKindName,
            visibility: change.baseVisibility,
          },
    after: {
      description: change.op === "delete" ? null : change.description,
      content: change.op === "delete" ? null : change.content,
      kind: change.op === "delete" ? null : change.kindName,
      visibility: change.op === "delete" ? null : change.visibility,
    },
  };
}

const MEMORY_CHANGE_FIELDS = ["description", "content", "kind", "visibility"] as const;

/**
 * What a task's changes to one memory did together (given newest first). A field counts
 * only where an entry recorded both sides and they differ, so a full stage
 * snapshot never claims a field it left alone. The oldest such entry gives the
 * field's before and the newest its after.
 */
export function combinedMemoryChangeSides(changes: readonly TaskMemoryChange[]): {
  before: MemoryChangeFields;
  after: MemoryChangeFields;
} {
  const before: MemoryChangeFields = {};
  const after: MemoryChangeFields = {};
  const sides = changes.map(memoryChangeSides);
  for (const field of MEMORY_CHANGE_FIELDS) {
    const changed = sides.filter(
      (side) =>
        side.before[field] !== undefined &&
        side.after[field] !== undefined &&
        side.before[field] !== side.after[field],
    );
    const newest = changed[0];
    const oldest = changed[changed.length - 1];
    if (!newest || !oldest) continue;
    Object.assign(before, { [field]: oldest.before[field] });
    Object.assign(after, { [field]: newest.after[field] });
  }
  return { before, after };
}

export function memoryVisibilityText(value: number | null): string | null {
  if (value === null) return null;
  return [
    [1, "Worker"],
    [2, "Coordinator"],
    [4, "Manager"],
    [8, "Validator"],
  ]
    .filter(([bit]) => (value & Number(bit)) !== 0)
    .map(([, name]) => name)
    .join(", ");
}

export function memoryChangeFields(sides: {
  before: MemoryChangeFields;
  after: MemoryChangeFields;
}) {
  return MEMORY_CHANGE_FIELDS.flatMap((field) => {
    const before = sides.before[field];
    const after = sides.after[field];
    if (before === undefined || after === undefined || before === after) return [];
    return [
      {
        field,
        before:
          field === "visibility"
            ? memoryVisibilityText(sides.before.visibility ?? null)
            : String(before ?? ""),
        after:
          field === "visibility"
            ? memoryVisibilityText(sides.after.visibility ?? null)
            : String(after ?? ""),
        kind:
          before === null
            ? ("added" as const)
            : after === null
              ? ("deleted" as const)
              : ("modified" as const),
      },
    ];
  });
}

/**
 * Whether a task's newest change to a memory left it in shared memory: applied,
 * not a delete, and not settled into goal staging (an `s`-prefixed applied
 * version), whose content reaches shared memory only when the goal applies it.
 * The task's own history cannot see a later delete by anyone else, so a ref to
 * the seq also needs the shared memory to still be there.
 */
export function memoryChangeLeavesShared(newest: TaskMemoryChange): boolean {
  if (newest.status !== "applied" || newest.op === "delete") return false;
  return newest.source === "changelog" || !newest.appliedVersion?.startsWith("s");
}
