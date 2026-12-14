/**
 * The left sidebar Tasks pane's drag, as a pure reducer. `useTaskPaneDnd` is a
 * thin wrapper over it; the vitest environment has no DOM, so this is the part
 * that carries the tests.
 *
 * Within a project, drop targets are whole groups: Up next, the unlabeled
 * drafts, one label, or the project header's archive button. Nothing in the pane moves while a row
 * is carried; the group under the pointer only lights up. A release turns into
 * at most one drop intent, chosen from where the row came from and where it
 * landed. Another project's block is one more target, whose drop asks for a
 * move; how a move writes is the sidebar's move workflow.
 *
 * Sources are manual Up next rows and backlog drafts. Auto Up next rows
 * (started, running, errored) are never picked up, so no drop can archive work
 * in progress.
 *
 * Every project block publishes its zones in one shared scope, prefixed with
 * its project id. A hit anywhere inside another project's block is that
 * project as a whole: the release moves the row there.
 */

export type TaskPaneTarget =
  | { kind: "upnext" }
  | { kind: "unlabeled" }
  | { kind: "label"; labelId: string }
  | { kind: "archive" }
  /** Another project's block: the row moves there. */
  | { kind: "project"; projectId: string };

/** Where the carried row sits before the drag. */
export interface TaskPaneDragSource {
  id: string;
  /** In the caller's manual Up next. */
  inUpNext: boolean;
  labelId: string | null;
  /** Regular and goal drafts can move to another project; conversations stay. */
  movable: boolean;
}

export interface TaskPaneDragState {
  source: TaskPaneDragSource | null;
  /** The group under the pointer. A release fires no `over` of its own, so the
   *  last one seen is the only record of where the pointer was. */
  target: TaskPaneTarget | null;
}

export const IDLE_TASK_PANE_DRAG: TaskPaneDragState = { source: null, target: null };

export type TaskPaneDragEvent =
  | { type: "start"; source: TaskPaneDragSource }
  | { type: "over"; target: TaskPaneTarget | null }
  | { type: "drop" }
  | { type: "end" };

export type TaskPaneDrop =
  | { kind: "add_up_next"; taskId: string }
  /** `leaveUpNext` removes the caller's Up next row in the same write. */
  | { kind: "set_label"; taskId: string; labelId: string | null; leaveUpNext: boolean }
  | { kind: "archive"; taskId: string; leaveUpNext: boolean }
  /** Move the draft to project `projectId`. */
  | { kind: "move_project"; taskId: string; projectId: string; leaveUpNext: boolean };

export interface TaskPaneDragReduction {
  state: TaskPaneDragState;
  /** The intent a drop asks for, or null when nothing changes. */
  drop: TaskPaneDrop | null;
}

export function sameTaskPaneTarget(a: TaskPaneTarget | null, b: TaskPaneTarget | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === "label") return b.kind === "label" && a.labelId === b.labelId;
  if (a.kind === "project") return b.kind === "project" && a.projectId === b.projectId;
  return a.kind === b.kind;
}

/** The write for landing `source` on `target`, or null for a drop that changes nothing. */
export function taskPaneDropFor(
  source: TaskPaneDragSource,
  target: TaskPaneTarget,
): TaskPaneDrop | null {
  switch (target.kind) {
    case "upnext":
      return source.inUpNext ? null : { kind: "add_up_next", taskId: source.id };
    case "unlabeled":
    case "label": {
      const labelId = target.kind === "label" ? target.labelId : null;
      if (!source.inUpNext && source.labelId === labelId) return null;
      return { kind: "set_label", taskId: source.id, labelId, leaveUpNext: source.inUpNext };
    }
    case "archive":
      return { kind: "archive", taskId: source.id, leaveUpNext: source.inUpNext };
    case "project":
      return {
        kind: "move_project",
        taskId: source.id,
        projectId: target.projectId,
        leaveUpNext: source.inUpNext,
      };
  }
}

export function taskPaneDragReduce(
  state: TaskPaneDragState,
  event: TaskPaneDragEvent,
): TaskPaneDragReduction {
  switch (event.type) {
    case "start":
      return { state: { source: event.source, target: null }, drop: null };
    // A cancel (Escape, or a release over nothing) writes nothing.
    case "end":
      return { state: IDLE_TASK_PANE_DRAG, drop: null };
    case "over": {
      if (state.source === null) return { state, drop: null };
      const target =
        event.target?.kind === "project" && !state.source.movable ? null : event.target;
      if (sameTaskPaneTarget(state.target, target)) return { state, drop: null };
      return { state: { ...state, target }, drop: null };
    }
    case "drop": {
      if (state.source === null || state.target === null) {
        return { state: IDLE_TASK_PANE_DRAG, drop: null };
      }
      return { state: IDLE_TASK_PANE_DRAG, drop: taskPaneDropFor(state.source, state.target) };
    }
  }
}

// ---------------------------------------------------------------------------
// Zones
// ---------------------------------------------------------------------------

const LABEL_ZONE_PREFIX = "label:";
const PROJECT_ZONE_SEPARATOR = "/";
/** The zone a whole project block publishes, below its groups. */
const PROJECT_ZONE = "project";

/** A group of this project's pane, or the project block itself. */
export type TaskPaneZone = Exclude<TaskPaneTarget, { kind: "project" }> | { kind: "block" };

/** The `data-dnd-zone` string a group, every row inside it, or the whole block publishes. */
export function taskPaneZone(projectId: string, zone: TaskPaneZone): string {
  const local =
    zone.kind === "label"
      ? `${LABEL_ZONE_PREFIX}${zone.labelId}`
      : zone.kind === "block"
        ? PROJECT_ZONE
        : zone.kind;
  return `${projectId}${PROJECT_ZONE_SEPARATOR}${local}`;
}

/**
 * Parse a hit zone back into a target, as seen from `ownProjectId`'s drag.
 * Anything inside another project is that project; the own block outside its
 * groups is no target. Unknown zones are null.
 */
export function taskPaneHitTarget(zone: string, ownProjectId: string): TaskPaneTarget | null {
  const separator = zone.indexOf(PROJECT_ZONE_SEPARATOR);
  if (separator <= 0) return null;
  const projectId = zone.slice(0, separator);
  const local = zone.slice(separator + 1);
  if (projectId !== ownProjectId) {
    return local.length > 0 ? { kind: "project", projectId } : null;
  }
  switch (local) {
    case "upnext":
      return { kind: "upnext" };
    case "unlabeled":
      return { kind: "unlabeled" };
    case "archive":
      return { kind: "archive" };
  }
  if (local.startsWith(LABEL_ZONE_PREFIX) && local.length > LABEL_ZONE_PREFIX.length) {
    return { kind: "label", labelId: local.slice(LABEL_ZONE_PREFIX.length) };
  }
  return null;
}
