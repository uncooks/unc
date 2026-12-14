"use client";

import { errorDetail } from "@/lib/error-text";
import { useState } from "react";
import { toast } from "sonner";
import type { ResultDocumentPublicationRef } from "@/server/engine/results/document-publication";
import { trpc } from "@/components/providers";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import {
  PublicationManagementControls,
  type PublicationManagementReview,
  type PublicationManagementAction,
} from "@/components/result-publication-controls";

export function ResultPublicationManagement({
  projectId,
  taskId,
  reviews,
}: {
  projectId: string;
  taskId: string;
  reviews: readonly PublicationManagementReview[];
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const utils = trpc.useUtils();
  const [pending, setPending] = useState<string | null>(null);
  const retry = trpc.task.retryResultDocumentPublication.useMutation();
  const act = async (
    action: PublicationManagementAction,
    publication: ResultDocumentPublicationRef,
  ) => {
    if (pending !== null || !readiness.canRetryResult) return;
    setPending(`${action}:${publication.provider}:${publication.requestId}`);
    try {
      const input = { projectId, taskId, documentPublication: publication };
      await retry.mutateAsync(input);
      toast.success("Retrying publication");
    } catch (error) {
      toast.error(
        `Couldn't retry the ${publication.provider} publication ${publication.requestId}: ${errorDetail(error)}`,
      );
    } finally {
      await Promise.allSettled([
        utils.task.resultSlice.invalidate({ projectId, taskId }),
        utils.task.snapshot.invalidate({ projectId, taskId }),
        utils.project.getResultView.invalidate(),
      ]);
      setPending(null);
    }
  };
  return (
    <PublicationManagementControls
      reviews={reviews}
      disabled={!readiness.canRetryResult}
      pending={pending}
      onAction={(action, publication) => {
        void act(action, publication);
      }}
    />
  );
}
