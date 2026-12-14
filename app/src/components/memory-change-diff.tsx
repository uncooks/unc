"use client";

import { Badge } from "@/components/ui/badge";
import { PlanDiffView } from "@/components/plan-diff-view";

export interface MemoryDiffSnapshot {
  description: string | null;
  content: string | null;
  kind: string | null;
  visibility: number | null;
}

export function MemoryChangeStatus({
  status,
}: {
  status: "pending" | "conflict" | "applied" | "discarded";
}) {
  return (
    <Badge
      variant="outline"
      className={
        status === "conflict"
          ? "border-amber-500/40 text-amber-600 dark:text-amber-400"
          : status === "applied"
            ? "text-emerald-600 dark:text-emerald-400"
            : "text-t3"
      }
    >
      {status[0]?.toUpperCase()}
      {status.slice(1)}
    </Badge>
  );
}

function audience(value: number | null): string {
  if (value === null) return "—";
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

/** Field diffs share their parent's one bounded scroll viewport. */
export function MemoryChangeDiff({
  before,
  after,
  projectId,
  taskId,
}: {
  before: MemoryDiffSnapshot;
  after: MemoryDiffSnapshot;
  projectId: string;
  taskId?: string;
}) {
  const fields = ["description", "content"] as const;
  const changed = fields.filter((field) => (before[field] ?? "") !== (after[field] ?? ""));
  return (
    <div className="min-w-0 space-y-4" data-testid="memory-change-diff">
      {before.kind !== after.kind && (
        <p className="text-xs text-t3">
          Kind: {before.kind ?? "—"} → {after.kind ?? "—"}
        </p>
      )}
      {before.visibility !== after.visibility && (
        <p className="text-xs text-t3">
          Visibility: {audience(before.visibility)} → {audience(after.visibility)}
        </p>
      )}
      {changed.map((field) => (
        <section key={field} className="min-w-0 rounded border border-line">
          <h4 className="border-b border-line px-3 py-2 text-xs font-medium capitalize text-t3">
            {field}
          </h4>
          <PlanDiffView
            oldContent={before[field] ?? ""}
            newContent={after[field] ?? ""}
            projectId={projectId}
            taskId={taskId}
            scrollable={false}
          />
        </section>
      ))}
      {changed.length === 0 &&
        before.kind === after.kind &&
        before.visibility === after.visibility && (
          <p className="text-xs text-t3">No content changes.</p>
        )}
    </div>
  );
}
