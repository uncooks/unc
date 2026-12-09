"use client";

import { useCallback, useMemo, type Dispatch, type SetStateAction } from "react";
import type { PlanComment } from "@/components/plan-review";

function newCommentId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `c_${String(Date.now())}`;
}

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
  // An excerpt-less comment (no region), opened straight in the editor.
  const addBlank = useCallback(() => {
    const id = newCommentId();
    setComments((prev) => [...prev, { id, quote: "", body: "" }]);
    setEditingId(id);
  }, [setComments, setEditingId]);
  return useMemo(() => ({ add, remove, edit, addBlank }), [add, remove, edit, addBlank]);
}
