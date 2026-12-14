import type { TaskSyncPath } from "@/lib/task-slice-freshness";

/**
 * Decide whether the task chat has finished loading the initial `/ws/ui` event
 * backlog. While it is outstanding, the "Syncing" status line names the
 * conversation (see the [/ws/ui catch-up] memory).
 *
 * Crucially this must NEVER get stuck showing the loading placeholder forever:
 * - `snapshotPending` is the bounded initial `task.snapshot` fetch. Once it
 *   settles (success OR error) this is false, so a failed snapshot degrades to
 *   the real state rather than sticking.
 * - `latestEventId == null` means the snapshot reported no visible events (or it
 *   errored / hasn't populated) — there is nothing to wait for → caught up.
 * - If there IS a target we haven't reached, we only keep waiting while the
 *   socket is still working toward it (`open`/`reconnecting`). A dead `idle`
 *   socket (e.g. after a 1008 policy close that no longer reconnects) will never
 *   deliver the rest, so we stop waiting and show whatever we have.
 *
 * Ids are compared lexicographically — event ids are sortable ULIDs, matching
 * the server's `orderBy(asc(events.id))` / `max(events.id)`.
 */
export function isTaskChatCaughtUp(args: {
  snapshotPending: boolean;
  latestEventId: string | null | undefined;
  latestReceivedEventId: string | null;
  wsConnectionState: "idle" | "open" | "reconnecting";
}): boolean {
  const { snapshotPending, latestEventId, latestReceivedEventId, wsConnectionState } = args;
  // Bounded initial snapshot fetch still in flight → genuinely loading.
  if (snapshotPending) return false;
  // No known target (empty task, or snapshot errored / returned null) → nothing
  // to wait for.
  if (latestEventId == null) return true;
  // Received up to the target → caught up.
  if (latestReceivedEventId != null && latestReceivedEventId >= latestEventId) return true;
  // Target not reached: keep waiting only while the socket can still deliver it;
  // a dead (idle) socket won't, so degrade to the real state instead of hanging.
  return wsConnectionState === "idle";
}

/** A part of the task view the "Syncing" status line can name. */
export type TaskSyncPart =
  | "conversation"
  | "task"
  | "plan"
  | "todos"
  | "results"
  | "artifacts"
  | "agents"
  | "validation"
  | "decisions"
  | "settings"
  | "runtime"
  | "goal"
  | "documents"
  | "uncover"
  | "setup"
  | "children"
  | "roles";

/** Status-line label for each path the Syncing line waits on. */
const TASK_SYNC_PATH_PART: Record<TaskSyncPath, TaskSyncPart> = {
  "task.findingDecisionCards": "decisions",
  "task.snapshot": "task",
  "task.actions": "task",
  "task.planSlice": "plan",
  "task.todoSlice": "todos",
  "task.resultSlice": "results",
  "task.artifactSlice": "artifacts",
  "task.agentSlice": "agents",
  "task.validationSlice": "validation",
  "task.taskMetaSlice": "settings",
  "task.runtimeSlice": "runtime",
  "task.goalSlice": "goal",
  "task.documentsSlice": "documents",
  "task.uncoverSlice": "uncover",
  "task.projectSetupSlice": "setup",
  "task.childrenSlice": "children",
  "task.joinableRolesSlice": "roles",
};

/** The order parts are named in, whatever order they went pending in. */
export const TASK_SYNC_PART_ORDER: readonly TaskSyncPart[] = [
  "conversation",
  "task",
  "plan",
  "todos",
  "results",
  "artifacts",
  "agents",
  "validation",
  "decisions",
  "settings",
  "runtime",
  "goal",
  "documents",
  "uncover",
  "setup",
  "children",
  "roles",
];

/**
 * The parts of a task visit still syncing: the conversation while its replay
 * or catch-up is outstanding, then each pending detail path's label, once.
 * `pendingPaths` comes from `useTaskSyncPending`.
 */
export function taskSyncParts(args: {
  conversationPending: boolean;
  pendingPaths: readonly TaskSyncPath[];
}): TaskSyncPart[] {
  const parts = new Set<TaskSyncPart>();
  if (args.conversationPending) parts.add("conversation");
  for (const path of args.pendingPaths) {
    parts.add(TASK_SYNC_PATH_PART[path]);
  }
  return TASK_SYNC_PART_ORDER.filter((part) => parts.has(part));
}

/**
 * The parts the status line names. Once the visit has synced, a later
 * Syncing comes only from the conversation falling behind (e.g. a reconnect
 * exposing a newer target), so only the conversation is named; a frame's
 * slice refresh never brings it back.
 */
export function taskSyncShownParts(args: {
  synced: boolean;
  syncParts: readonly TaskSyncPart[];
}): TaskSyncPart[] {
  return args.synced ? ["conversation"] : [...args.syncParts];
}
