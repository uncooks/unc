/** Every listable kind. Module-level (not inline) so every caller hashes to
 *  the same react-query key. */
const ALL_TASK_KINDS: ("regular" | "goal" | "collab" | "manager")[] = [
  "regular",
  "goal",
  "collab",
  "manager",
];

/** The ONE `task.list` input every left-sidebar pane and the goal page's child
 *  list issue. All kinds are loaded even though each pane
 *  renders only its own slice: identical params mean one cache entry and one
 *  request, and pane membership is a client-side filter over this load. */
export function sidebarTaskListInput(projectId: string) {
  return { projectId, includeArchived: false, kinds: ALL_TASK_KINDS };
}
