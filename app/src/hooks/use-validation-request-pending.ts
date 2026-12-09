"use client";

import { hashKey, useIsMutating, type Mutation } from "@tanstack/react-query";
import { getMutationKey } from "@trpc/react-query";
import { trpc } from "@/components/providers";

/** A Plan pass is matched by its exact Plan; a Result pass by its task. */
export type PendingValidationTarget = { kind: "plan"; planId: string | null } | { kind: "result" };

interface RequestValidationVariables {
  taskId?: string;
  kind?: string;
  request?: { target?: { kind?: string; planId?: string } };
}

/**
 * Whether a manual validation request for this target is in flight anywhere on
 * the page. Mutations live in the query client, so the status line, the Plan
 * approval view and the Result drawer share one pending state: switching
 * surfaces mid-request keeps the spinner and never re-offers the action. A
 * mutation stays pending while its `onSuccess` awaits the validation slice, so
 * this lasts until the admitted pass is visible.
 */
export function useValidationRequestPending(
  taskId: string,
  target: PendingValidationTarget,
): boolean {
  // Resolved per call, not at module load: importing this file must not touch
  // the tRPC proxy.
  const requestKey = hashKey(getMutationKey(trpc.task.requestValidation));
  const retryKey = hashKey(getMutationKey(trpc.task.retryResultValidation));
  const planId = target.kind === "plan" ? target.planId : null;
  const count = useIsMutating({
    predicate: (mutation: Mutation) => {
      const key = mutation.options.mutationKey;
      if (!key) return false;
      const hashed = hashKey(key);
      const vars = mutation.state.variables as RequestValidationVariables | undefined;
      if (vars?.taskId !== taskId) return false;
      if (target.kind === "result" && hashed === retryKey) return true;
      if (hashed !== requestKey || vars.kind !== target.kind) return false;
      return target.kind === "result" || vars.request?.target?.planId === planId;
    },
  });
  return count > 0;
}

/**
 * Holds an admitted request's pending state until a `task.validationSlice`
 * read newer than the admission has landed, so the control hands over to the
 * pass's own queued/running state and never re-offers Validate from slice
 * data that predates it. Call it from `onSuccess` after the host's
 * invalidation: when that refetch landed (or realtime replaced the slice
 * since), the cached data is fresh and this returns at once; when it failed,
 * this keeps reading with TanStack's retry backoff (paused while offline)
 * until one succeeds. A definitive refusal (a 4xx: access revoked, task gone)
 * ends the wait: no read will ever show the pass.
 */
export async function confirmValidationSlice(
  utils: ReturnType<typeof trpc.useUtils>,
  input: { projectId: string; taskId: string },
  admittedAt: number,
): Promise<void> {
  try {
    await utils.task.validationSlice.fetch(input, {
      // Data that arrived after admission is fresh; anything older is refetched.
      staleTime: Math.max(0, Date.now() - admittedAt),
      retry: (_failures, error) => !isDefinitiveRefusal(error.data?.httpStatus),
    });
  } catch {
    // Only a definitive refusal reaches here; the host's error surfaces own it.
  }
}

function isDefinitiveRefusal(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500;
}
