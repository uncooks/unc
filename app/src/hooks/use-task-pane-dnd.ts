"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  usePointerDrag,
  type PointerDragSourceProps,
  type PointerDragZoneProps,
} from "@/hooks/use-pointer-drag";
import {
  IDLE_TASK_PANE_DRAG,
  taskPaneDragReduce,
  taskPaneHitTarget,
  taskPaneZone,
  type TaskPaneDragEvent,
  type TaskPaneDragSource,
  type TaskPaneDragState,
  type TaskPaneDrop,
  type TaskPaneTarget,
  type TaskPaneZone,
} from "@/lib/task-pane-dnd";

/** One scope for every project block, so a row can land in another project. */
const TASK_PANE_SCOPE = "taskpane";

// The project block a row from another project is over. Only the dragging
// block knows it; the hovered block reads it to draw its outline.
let moveTarget: string | null = null;
const moveTargetListeners = new Set<() => void>();
function setMoveTarget(projectId: string | null) {
  if (moveTarget === projectId) return;
  moveTarget = projectId;
  for (const listener of moveTargetListeners) listener();
}
function subscribeMoveTarget(listener: () => void) {
  moveTargetListeners.add(listener);
  return () => {
    moveTargetListeners.delete(listener);
  };
}

/** Whether a row from another project is being carried over `projectId`'s block. */
export function useTaskPaneMoveTarget(projectId: string): boolean {
  return useSyncExternalStore(
    subscribeMoveTarget,
    () => moveTarget === projectId,
    () => false,
  );
}

export interface UseTaskPaneDndResult {
  draggingId: string | null;
  /** The group under the carried row, for its drop outline. */
  target: TaskPaneTarget | null;
  /** Source props for row `id`; a hit on it counts as its group `group`. */
  rowProps: (id: string, group: TaskPaneZone) => PointerDragSourceProps;
  zoneProps: (zone: TaskPaneZone) => PointerDragZoneProps;
}

/**
 * The Tasks pane drag: a pointer gesture (`usePointerDrag`) feeding the pure
 * reducer in `@/lib/task-pane-dnd`. Each release turns into at most one
 * `onDrop` call; the caller owns the mutation.
 */
export function useTaskPaneDnd({
  projectId,
  enabled = true,
  sourceOf,
  onDrop,
}: {
  /** Prefixes this block's zones; a hit under another prefix is a move there. */
  projectId: string;
  enabled?: boolean;
  /** Where row `id` sits when a press on it activates. */
  sourceOf: (id: string) => TaskPaneDragSource | undefined;
  onDrop: (drop: TaskPaneDrop) => void;
}): UseTaskPaneDndResult {
  const [state, setState] = useState<TaskPaneDragState>(IDLE_TASK_PANE_DRAG);
  // Read synchronously in gesture handlers: a release can land in the same
  // frame as the last move and must see that move's target.
  const latest = useRef(state);
  const callbacks = useRef({ sourceOf, onDrop });
  useEffect(() => {
    callbacks.current = { sourceOf, onDrop };
  });

  const dispatch = useCallback((event: TaskPaneDragEvent) => {
    const reduction = taskPaneDragReduce(latest.current, event);
    latest.current = reduction.state;
    setState(reduction.state);
    setMoveTarget(
      reduction.state.target?.kind === "project" ? reduction.state.target.projectId : null,
    );
    if (reduction.drop !== null) callbacks.current.onDrop(reduction.drop);
  }, []);

  const drag = usePointerDrag({
    scope: TASK_PANE_SCOPE,
    enabled,
    onStart: (id) => {
      const source = callbacks.current.sourceOf(id);
      if (source) dispatch({ type: "start", source });
    },
    onOver: (hit) => {
      dispatch({ type: "over", target: hit ? taskPaneHitTarget(hit.zone, projectId) : null });
    },
    onRelease: (hit) => {
      dispatch(hit ? { type: "drop" } : { type: "end" });
    },
    onCancel: () => {
      dispatch({ type: "end" });
    },
  });

  const rowProps = useCallback(
    (id: string, group: TaskPaneZone) => drag.sourceProps(id, taskPaneZone(projectId, group)),
    [drag, projectId],
  );

  const zoneProps = useCallback(
    (zone: TaskPaneZone) => drag.zoneProps(taskPaneZone(projectId, zone)),
    [drag, projectId],
  );

  return { draggingId: drag.draggingId, target: state.target, rowProps, zoneProps };
}
