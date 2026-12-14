"use client";

import { errorDetail } from "@/lib/error-text";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { useDocumentDiffDrawer } from "@/contexts/document-diff-drawer";
import { useMemoryLinkContext } from "@/contexts/memory-link";
import { memoryRowClickMode, resolveMemoryRowTarget } from "@/lib/task-memory-changes";

/**
 * Click routing for a transcript memory row: the task's combined change to the
 * memory when it has one for the seq, otherwise the shared memory. `title` is
 * the cached change title for a memory with no shared description yet (a
 * staged create).
 */
export function useMemoryRowNavigation({
  projectId,
  taskId,
  seq,
  deleted,
}: {
  projectId: string;
  taskId?: string;
  seq: number;
  deleted: boolean;
}): { onClick: (() => void) | undefined; busy: boolean; title: string | undefined } {
  const utils = trpc.useUtils();
  const drawer = useDocumentDiffDrawer();
  const memCtx = useMemoryLinkContext();
  const routed = taskId !== undefined && drawer !== null;
  const cached = trpc.memory.taskChangeSummaries.useQuery(
    { projectId, taskId: taskId ?? "" },
    { enabled: routed },
  );
  const cachedChange = cached.data?.changes.find((change) => change.seq === seq);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const run = useCallback(
    async function attempt(): Promise<void> {
      if (busyRef.current || taskId === undefined || drawer === null) return;
      busyRef.current = true;
      setBusy(true);
      try {
        const target = await resolveMemoryRowTarget({
          seq,
          deleted,
          fetchLatest: () =>
            utils.memory.taskChangeSummaries.fetch({ projectId, taskId }, { staleTime: 0 }),
        });
        if (target.kind === "change")
          drawer.openMemoryDiff({
            projectId,
            taskId,
            target: { kind: "memory_diff", seq },
          });
        else if (target.kind === "shared") memCtx?.openMemoryLink(seq, { projectId });
        else toast.info("This task recorded no change for the deleted memory");
      } catch (error) {
        toast.error(`Couldn't load memory changes: ${errorDetail(error)}`, {
          action: {
            label: "Retry",
            onClick: () => {
              void attempt();
            },
          },
        });
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [deleted, drawer, memCtx, projectId, seq, taskId, utils],
  );

  const mode = memoryRowClickMode({ routed, deleted, sharedLink: memCtx !== null });
  const onClick =
    mode === "routed"
      ? () => void run()
      : mode === "shared"
        ? () => {
            memCtx?.openMemoryLink(seq, { projectId });
          }
        : undefined;
  return { onClick, busy, title: cachedChange?.title };
}
