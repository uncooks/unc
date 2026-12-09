"use client";

import { useCallback, useRef } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";

export type CancelValidationTarget =
  | { targetKind: "plan"; planId: string }
  | { targetKind: "result"; resultId: string; attemptId: string };

/**
 * A member cancel of the running validation round on one target. The command
 * id is kept per round, so a retry after a lost response replays the same
 * cancel instead of issuing a second one; a new round gets a fresh id. The
 * server refuses a stale round id.
 */
export function useCancelValidation({
  projectId,
  taskId,
  onSettled,
}: {
  projectId: string;
  taskId: string;
  /** Refetches the surfaces that show the round. */
  onSettled: () => Promise<void>;
}) {
  const attemptRef = useRef<{ roundId: string; commandId: string } | null>(null);
  const mutation = trpc.task.cancelValidation.useMutation({
    onSuccess: () => {
      attemptRef.current = null;
      void onSettled();
      toast.success("Validation cancelled");
    },
    onError: (error) => {
      void onSettled();
      toast.error(error.message);
    },
  });
  const { mutate, isPending } = mutation;
  const cancel = useCallback(
    (roundId: string, target: CancelValidationTarget) => {
      if (isPending) return;
      if (attemptRef.current?.roundId !== roundId) {
        attemptRef.current = { roundId, commandId: crypto.randomUUID() };
      }
      mutate({ projectId, taskId, roundId, target, commandId: attemptRef.current.commandId });
    },
    [isPending, mutate, projectId, taskId],
  );
  return { cancel, isPending, error: mutation.error };
}
