"use client";

import { Clock } from "lucide-react";
import { trpc } from "@/components/providers";
import { MemoryChangeDiff, MemoryChangeStatus } from "@/components/memory-change-diff";

export function MemoryChangelog({
  projectId,
  memoryId,
  seq,
}: {
  projectId: string;
  memoryId?: string;
  seq?: number;
}) {
  const history = trpc.memory.changelog.useQuery({ projectId, memoryId, seq, limit: 10 });
  if (history.isError)
    return (
      <div className="text-xs text-t3">
        Could not load memory history.{" "}
        <button
          type="button"
          className="underline"
          onClick={() => {
            void history.refetch();
          }}
        >
          Retry
        </button>
      </div>
    );
  if (!history.data?.length) return null;
  return (
    <section className="space-y-2">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-t3">
        <Clock className="size-3" />
        Recent changes
      </h3>
      {history.data.map((entry) => (
        <details key={entry.id} className="rounded border border-line/60 text-xs">
          <summary className="cursor-pointer space-y-1 px-2 py-2">
            <span className="inline-flex items-center gap-2 font-medium">
              {entry.action.replace("memory-", "")}
              <MemoryChangeStatus
                status={
                  entry.status === "pending"
                    ? "pending"
                    : entry.status === "discarded"
                      ? "discarded"
                      : "applied"
                }
              />
            </span>
            <span className="ml-2 text-t3">{new Date(entry.createdAt).toLocaleDateString()}</span>
            <p className="text-t3">{entry.rationale}</p>
          </summary>
          <div className="max-h-[55dvh] overflow-y-auto border-t border-line p-3">
            <MemoryChangeDiff
              projectId={projectId}
              taskId={entry.taskId ?? undefined}
              before={{
                description: entry.diff?.description?.old ?? null,
                content: entry.diff?.content?.old ?? null,
                kind: entry.diff?.kind?.old ?? null,
                visibility: null,
              }}
              after={{
                description: entry.diff?.description?.new ?? null,
                content: entry.diff?.content?.new ?? null,
                kind: entry.diff?.kind?.new ?? null,
                visibility: null,
              }}
            />
          </div>
        </details>
      ))}
    </section>
  );
}
