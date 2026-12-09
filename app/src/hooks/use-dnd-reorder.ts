"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { usePointerDrag, type PointerDragSourceProps } from "@/hooks/use-pointer-drag";
import { moveWithinOrder } from "@/lib/pointer-drag";

/** Props to spread on each draggable item element. */
export type DndItemProps = PointerDragSourceProps;

export interface UseDndReorderResult {
  /** Live order of ids — render items in this order for a smooth drag preview. */
  order: string[];
  /** Id of the item currently being dragged, or null. */
  draggingId: string | null;
  /** Whether a drag is in progress. */
  isDragging: boolean;
  /** Build the drag handlers/attributes for a given item id. */
  getItemProps: (id: string) => DndItemProps;
}

/**
 * Pointer-driven reordering — no external dependency, and no HTML5
 * drag-and-drop, which no touch browser fires. The whole row is the source:
 * `usePointerDrag` waits out a long press before a finger lifts anything, so a
 * row needs no grip handle to stay scrollable.
 *
 * Maintains a live `order` of ids that updates as the dragged item passes its
 * neighbours (instant visual preview) and commits via `onReorder` on release.
 * `items` is the source of truth; the hook re-syncs to it whenever it changes
 * and no drag is in flight.
 */
export function useDndReorder<T>({
  items,
  getId,
  onReorder,
}: {
  items: readonly T[];
  getId: (item: T) => string;
  onReorder: (orderedIds: string[], expectedOrderedIds: string[]) => void;
}): UseDndReorderResult {
  const ids = items.map(getId);
  const [order, setOrder] = useState<string[]>(ids);
  // Isolates this list's rows from every other list on the page: hit-testing
  // walks up from whatever is under the pointer, and the settings screen shows
  // prompt rules directly above command denials.
  const scope = useId();
  // Keep a stable ref to the latest committed ids signature so we can detect
  // external changes (add/remove/reorder) without fighting the live preview.
  const signature = ids.join(" ");
  const lastSignatureRef = useRef(signature);

  // The live order as of RIGHT NOW, not as of the last render. A pointer move
  // schedules an ordinary update, so a finger that crosses its last sibling and
  // lifts in the same frame releases before React has committed that move — and
  // a release reading rendered state would persist the order from before it, or
  // no reorder at all. Every write goes through `applyOrder`, which puts the
  // new order in the ref first and renders that same value.
  const orderRef = useRef(order);
  const applyOrder = useCallback((next: string[]) => {
    orderRef.current = next;
    setOrder(next);
  }, []);

  // `items` mirrored for the revert path. Written in an effect, never during
  // render (`react-hooks/refs`).
  const idsRef = useRef(ids);
  useEffect(() => {
    idsRef.current = ids;
  });

  const commitRef = useRef(onReorder);
  useEffect(() => {
    commitRef.current = onReorder;
  });

  // The id being carried, readable inside the gesture callbacks without
  // making them depend on the hook's own return value.
  const carrying = useRef<string | null>(null);
  const expectedOrder = useRef<string[]>(order);

  const drag = usePointerDrag({
    scope,
    onStart: (id) => {
      // The preview is already `order`; only the carried id is news.
      carrying.current = id;
      expectedOrder.current = orderRef.current;
    },
    onOver: (hit) => {
      const overId = hit?.id;
      const dragging = carrying.current;
      if (overId == null || dragging == null) return;
      applyOrder(moveWithinOrder(orderRef.current, dragging, overId));
    },
    // Unlike up next, a release anywhere commits: this list has no zones to
    // miss, the preview IS the result, and its `dragend` committed too.
    onRelease: () => {
      carrying.current = null;
      const finalOrder = orderRef.current;
      const sig = finalOrder.join(" ");
      if (sig === lastSignatureRef.current) return;
      lastSignatureRef.current = sig;
      commitRef.current(finalOrder, expectedOrder.current);
    },
    onCancel: () => {
      carrying.current = null;
      applyOrder(idsRef.current);
    },
  });

  const draggingId = drag.draggingId;

  useEffect(() => {
    if (draggingId != null) return;
    if (lastSignatureRef.current === signature) return;
    lastSignatureRef.current = signature;
    applyOrder(ids);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- driven by signature
  }, [signature, draggingId]);

  const getItemProps = useCallback(
    (id: string): DndItemProps => drag.sourceProps(id, "item"),
    [drag],
  );

  return { order, draggingId, isDragging: draggingId != null, getItemProps };
}
