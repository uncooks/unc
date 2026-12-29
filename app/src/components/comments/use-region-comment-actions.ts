"use client";

import { useCallback, useMemo, type Dispatch, type SetStateAction } from "react";
import type { PlanComment } from "@/components/plan-review";

/**
 * Add / edit / remove over a region-comment draft held by the caller. The
 * setters may be lifted state (the chat's plan panel), so they are deps rather
 * than assumed stable.
 */
export function useRegionCommentActions(
  setComments: Dispatch<SetStateAction<PlanComment[]>>,
  setEditingId: Dispatch<SetStateAction<string | null>>,
) {
  const add = useCallback(
    (comment: PlanComment) => {
      setComments((prev) => [...prev, comment]);
    },
    [setComments],
  );
  const remove = useCallback(
    (id: string) => {
      setComments((prev) => prev.filter((c) => c.id !== id));
      setEditingId((cur) => (cur === id ? null : cur));
    },
    [setComments, setEditingId],
  );
  const edit = useCallback(
    (id: string, body: string) => {
      setComments((prev) => prev.map((c) => (c.id === id ? { ...c, body } : c)));
    },
    [setComments],
  );
  return useMemo(() => ({ add, remove, edit }), [add, remove, edit]);
}
