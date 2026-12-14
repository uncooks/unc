"use client";

import { trpc } from "@/components/providers";
import { toast } from "sonner";

/** A publication retry keeps its frozen owner and reports the server's current gate outcome. */
export function useResultPublicationRetry({
  projectId,
  taskId,
  resultId,
}: {
  projectId: string;
  taskId: string;
  resultId: string;
}) {
  const utils = trpc.useUtils();
  const invalidate = () => {
    void Promise.all([
      utils.task.snapshot.invalidate({ projectId, taskId }),
      utils.task.resultSlice.invalidate({ projectId, taskId }),
      utils.project.getResultView.invalidate({ projectId, resultId }),
    ]);
  };
  return trpc.task.retryResultPublication.useMutation({
    onSuccess: (response) => {
      invalidate();
      if (response.status === "blocked") toast.error(response.reason);
      else toast.success("Publication retry queued");
    },
    onError: (error) => {
      invalidate();
      toast.error(error.message);
    },
  });
}
