import { markRank, type StatusMark } from "@/lib/status-tone";
import { goalStateDot, taskStateDot } from "@/lib/task-state/presentation";
import type { TaskSource } from "@/lib/task-source";
import { isArchivedSidebarTask, type TaskItem } from "@/lib/task-status";

/**
 * The left sidebar's Tasks pane as data: which tasks it lists, how they group
 * and nest, and in what order. The pane (`ProjectNavBlock`) and the mobile home
 * dashboard both read it through `useSidebarTaskView`, so they cannot disagree
 * about which tasks are on the user's plate.
 */

/** Filter tasks to the sidebar's current person scope: `scopeUserId` is the one
 *  member whose tasks are shown, or `null` for "everyone" (no filtering).
 *  Applied over the full `task.list` load so the scope composes with grouping. */
export function filterTasksByParticipant(
  tasks: TaskItem[],
  scopeUserId: string | null,
): TaskItem[] {
  if (scopeUserId === null) return tasks;
  return tasks.filter((t) => t.participantUserIds.includes(scopeUserId));
}

// ---------------------------------------------------------------------------
// Up next
// ---------------------------------------------------------------------------

/**
 * Is this task up next whether the user asked for it or not?
 *
 * "Anything that has begun and has not finished." `setup` is the one phase
 * meaning never started — nothing re-enters it (`transitions.ts`) — so every
 * later phase is work in flight, including a failure that is closed but not yet
 * archived: an error you have not dealt with is the most up-next thing there
 * is. A setup task stays in the backlog until somebody starts it.
 *
 * Derived from the card the pane already holds, so it needs no round trip and
 * moves the moment a `taskCardChanged` frame lands.
 */
export function isAutoUpNext(task: TaskItem): boolean {
  return !isArchivedSidebarTask(task) && task.phase !== "setup";
}

export interface TaskPaneGroups {
  /** Auto and manual Up next rows together, by task number descending. */
  upNext: { task: TaskItem; manual: boolean }[];
  /** Backlog drafts with no label, or with a label the list does not hold. */
  unlabeled: TaskItem[];
  /** Backlog drafts per label id. A label with no rows has no entry. */
  byLabel: Map<string, TaskItem[]>;
  /** Never-started follow-ups per running parent id, rendered right under the
   *  parent's Up next row (`followUpParentId`). They are in no other group. */
  followUps: Map<string, TaskItem[]>;
}

const byNumberDesc = (a: TaskItem, b: TaskItem) => b.number - a.number;

/** A parent that keeps its follow-ups under it: a regular task at work. */
function holdsFollowUps(task: TaskItem): boolean {
  return (
    task.kind === "regular" &&
    (task.phase === "plan" || task.phase === "execute" || task.phase === "assess")
  );
}

/**
 * The running task `task` is listed under, or `null`. A follow-up an agent
 * created (`relatedTaskId`) sits under its parent while the follow-up has
 * never started and the parent is running. Once the user starts it, it is a
 * unit of work of its own and leaves the parent.
 */
export function followUpParentId(
  task: TaskItem,
  byId: ReadonlyMap<string, TaskItem>,
): string | null {
  // A promoted task is the user's backlog work, no longer its creator's.
  if (task.phase !== "setup" || task.relatedTaskId == null || task.promotedToBacklogAt != null)
    return null;
  const parent = byId.get(task.relatedTaskId);
  return parent && holdsFollowUps(parent) ? parent.id : null;
}

/** Up next in render order: each row followed by its follow-ups. */
export function upNextRenderOrder(groups: TaskPaneGroups): TaskItem[] {
  return groups.upNext.flatMap(({ task }) => [task, ...(groups.followUps.get(task.id) ?? [])]);
}

/**
 * Split the Tasks pane's rows into its groups.
 *
 * Up next is every auto row (`isAutoUpNext`) plus every task in `manualIds`,
 * with no stored order: all groups sort by task number, newest first. An id
 * in `manualIds` with no row is skipped; it is scoped out or done, and its
 * stored row stays for when it comes back. A started task that is also in
 * `manualIds` is listed once. A follow-up of a running task in `tasks` goes to
 * `followUps` before any of that, manual Up next included (`followUpParentId`).
 * The rest is backlog, split by `labelId`; a label id missing from `labelIds`
 * reads as unlabeled.
 */
export function splitTaskPane(
  tasks: readonly TaskItem[],
  manualIds: readonly string[],
  labelIds: readonly string[],
): TaskPaneGroups {
  const manualSet = new Set(manualIds);
  const knownLabels = new Set(labelIds);
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const upNext: TaskPaneGroups["upNext"] = [];
  const unlabeled: TaskItem[] = [];
  const byLabel = new Map<string, TaskItem[]>();
  const followUps = new Map<string, TaskItem[]>();
  for (const task of [...tasks].sort(byNumberDesc)) {
    const parentId = followUpParentId(task, byId);
    if (parentId !== null) {
      const rows = followUps.get(parentId) ?? [];
      rows.push(task);
      followUps.set(parentId, rows);
    } else if (isAutoUpNext(task)) upNext.push({ task, manual: false });
    else if (manualSet.has(task.id)) upNext.push({ task, manual: true });
    else if (task.labelId != null && knownLabels.has(task.labelId)) {
      const rows = byLabel.get(task.labelId) ?? [];
      rows.push(task);
      byLabel.set(task.labelId, rows);
    } else unlabeled.push(task);
  }
  return { upNext, unlabeled, byLabel, followUps };
}
/** Pane roots: unarchived user-source rows that are neither an untriaged goal
 *  backlog draft nor nested under a parent row (`SidebarTaskTree.nested`). */
export function tasksPaneMembers(
  allTasks: readonly TaskItem[],
  backlogIds: ReadonlySet<string>,
  nested?: ReadonlySet<string>,
): TaskItem[] {
  return allTasks.filter(
    (t) =>
      !isArchivedSidebarTask(t) &&
      t.source === "user" &&
      !backlogIds.has(t.id) &&
      !nested?.has(t.id),
  );
}

/**
 * Parent/child nesting across every sidebar project, from `parentTaskId` alone:
 * goal children and collab children (same-project or linked) alike.
 */
export interface SidebarTaskTree {
  /** Active children per active parent id, newest first; the pin is appended. */
  children: ReadonlyMap<string, TaskItem[]>;
  /** Ids that never render as a root: drawn under a parent row, or whose
   *  parent is not resolved while a sidebar list is still loading. */
  nested: ReadonlySet<string>;
  /** The closed routed task drawn under its parent as route context. */
  pinned: { parentTaskId: string; childTaskId: string } | null;
  /** The row whose tree draws `pinned`: the topmost active ancestor of its
   *  parent, or the closed parent itself. */
  pinOwnerId: string | null;
  /** Every task a tree row can resolve, any project. */
  byId: ReadonlyMap<string, TaskItem>;
  /** The parent row each nested id is drawn under (the inverse of `children`). */
  parentOf: ReadonlyMap<string, string>;
}

/** One `task.goalBacklog` item: an untriaged draft and one goal/collab owning it. */
export interface SidebarBacklogItem {
  taskId: string;
  /** The draft's creator (`relatedTaskId`). */
  parentTaskId: string | null;
  ownerTaskId: string;
  /** The draft's walk depth from `ownerTaskId`; smaller is nearer. */
  ownerDepth: number;
}

export interface SidebarTaskTreeInput {
  /** Rows of every sidebar project's `task.list`. */
  tasks: readonly TaskItem[];
  /** Every sidebar project's untriaged goal/collab drafts. A draft nests
   *  under its creator, else under its nearest active owner. */
  backlog?: readonly SidebarBacklogItem[];
  /** The open task route's task, any project. */
  routedTask?: TaskItem;
  /** The routed task's parent when it is a same-project entity read. */
  routedParent?: TaskItem;
  /** Every sidebar list has answered, so a parent missing from them is not active. */
  settled: boolean;
}

export const EMPTY_SIDEBAR_TASK_TREE: SidebarTaskTree = {
  children: new Map(),
  nested: new Set(),
  pinned: null,
  pinOwnerId: null,
  byId: new Map(),
  parentOf: new Map(),
};

export function buildSidebarTaskTree(input: SidebarTaskTreeInput): SidebarTaskTree {
  const active = new Map<string, TaskItem>();
  const listed = new Set<string>();
  for (const task of input.tasks) {
    listed.add(task.id);
    if (!isArchivedSidebarTask(task)) active.set(task.id, task);
  }
  const children = new Map<string, TaskItem[]>();
  const nested = new Set<string>();
  for (const task of active.values()) {
    const parentId = task.parentTaskId;
    if (parentId === null) continue;
    if (active.has(parentId)) {
      nested.add(task.id);
      const rows = children.get(parentId) ?? [];
      rows.push(task);
      children.set(parentId, rows);
    } else if (!input.settled && !listed.has(parentId)) {
      // Only a parent no list has named yet may still arrive active; a listed
      // archived parent leaves its child a root at once.
      nested.add(task.id);
    }
  }
  for (const [taskId, owners] of backlogOwners(input.backlog ?? [])) {
    const task = active.get(taskId);
    if (task?.parentTaskId !== null) continue;
    const creatorId = owners[0]?.parentTaskId ?? null;
    const holderId =
      creatorId !== null && active.has(creatorId)
        ? creatorId
        : owners.find((owner) => active.has(owner.ownerTaskId))?.ownerTaskId;
    if (holderId === undefined || holderId === task.id) continue;
    nested.add(task.id);
    const rows = children.get(holderId) ?? [];
    rows.push(task);
    children.set(holderId, rows);
  }
  for (const rows of children.values()) rows.sort(byNumberDesc);

  const byId = new Map(active);
  let pinned: SidebarTaskTree["pinned"] = null;
  let pinOwnerId: string | null = null;
  const routed = input.routedTask;
  const parentId = routed?.phase === "closed" ? routed.parentTaskId : null;
  if (routed && parentId) {
    const activeParent = active.get(parentId);
    const routedParent = input.routedParent;
    const closedParent =
      !activeParent &&
      routedParent?.id === parentId &&
      isArchivedSidebarTask(routedParent) &&
      routedParent.projectId === routed.projectId
        ? routedParent
        : undefined;
    if (activeParent || closedParent) {
      const rows = children.get(parentId) ?? [];
      if (!rows.some((row) => row.id === routed.id)) rows.push(routed);
      children.set(parentId, rows);
      nested.add(routed.id);
      byId.set(routed.id, routed);
      if (closedParent) byId.set(closedParent.id, closedParent);
      pinned = { parentTaskId: parentId, childTaskId: routed.id };
      pinOwnerId = activeParent ? topActiveAncestor(active, parentId) : parentId;
    }
  }
  const parentOf = new Map<string, string>();
  for (const [holderId, rows] of children) {
    for (const row of rows) parentOf.set(row.id, holderId);
  }
  return { children, nested, pinned, pinOwnerId, byId, parentOf };
}

/** Backlog items per draft id, nearest owner first (ties by owner id). */
function backlogOwners(items: readonly SidebarBacklogItem[]): Map<string, SidebarBacklogItem[]> {
  const byTask = new Map<string, SidebarBacklogItem[]>();
  for (const item of items) {
    const rows = byTask.get(item.taskId) ?? [];
    if (!rows.some((row) => row.ownerTaskId === item.ownerTaskId)) rows.push(item);
    byTask.set(item.taskId, rows);
  }
  for (const rows of byTask.values())
    rows.sort(
      (left, right) =>
        left.ownerDepth - right.ownerDepth || left.ownerTaskId.localeCompare(right.ownerTaskId),
    );
  return byTask;
}

function topActiveAncestor(active: ReadonlyMap<string, TaskItem>, id: string): string {
  const seen = new Set<string>();
  let current = id;
  for (;;) {
    seen.add(current);
    const parentId = active.get(current)?.parentTaskId;
    if (!parentId || !active.has(parentId) || seen.has(parentId)) return current;
    current = parentId;
  }
}

/** `pool` plus every tree descendant of its tasks; `pool` entries win. */
export function withTreeDescendants(
  pool: ReadonlyMap<string, TaskItem>,
  tree: SidebarTaskTree,
): ReadonlyMap<string, TaskItem> {
  const map = new Map(pool);
  const stack = [...map.keys()];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    for (const child of tree.children.get(id) ?? []) {
      if (map.has(child.id)) continue;
      map.set(child.id, child);
      stack.push(child.id);
    }
  }
  return map;
}

/** The root row a nested task route sits under, or `null` for a root route. */
export function sidebarTreeRootId(
  tree: Pick<SidebarTaskTree, "nested" | "parentOf">,
  taskId: string | null,
): string | null {
  if (taskId === null || !tree.nested.has(taskId)) return null;
  const seen = new Set<string>();
  let id = taskId;
  for (;;) {
    if (seen.has(id)) return null;
    seen.add(id);
    const parentId = tree.parentOf.get(id);
    if (!parentId) return id === taskId ? null : id;
    id = parentId;
  }
}

/** Where one pane's archive toggle should stand for one project's routed task,
 *  or `null` when that pane does not draw the routed row. In order:
 *
 *  1. A nested route is decided by its root alone: drawn live here → off,
 *     otherwise nothing. The routed child is never the fallback — a closed
 *     linked child is left out of its own project's archive while a root in
 *     another project holds it, so its own archive would open onto nothing
 *     while hiding that project's live rows.
 *  2. A routed row drawn live here, as a pane member or as route context,
 *     → off, even when it is itself archived: the context row exists to be
 *     seen with its pinned child.
 *  3. An archived routed task this pane's archive lists (`inArchive`) → on.
 *
 *  `routed` must be this project's own routed entity. How a decision moves the
 *  toggle is `decideArchive`'s. */
export function archiveRouteDecision(input: {
  routed: TaskItem | undefined;
  nestedRootId: string | null;
  liveRowIds: ReadonlySet<string>;
  inArchive: (task: TaskItem) => boolean;
}): { rowId: string; archived: boolean } | null {
  const { routed, nestedRootId, liveRowIds, inArchive } = input;
  if (nestedRootId !== null) {
    return liveRowIds.has(nestedRootId) ? { rowId: nestedRootId, archived: false } : null;
  }
  if (!routed) return null;
  if (liveRowIds.has(routed.id)) return { rowId: routed.id, archived: false };
  if (isArchivedSidebarTask(routed) && inArchive(routed)) {
    return { rowId: routed.id, archived: true };
  }
  return null;
}

/** One block's route decision as `decideArchive` compares it: the owning row
 *  and direction, or `none` when the block does not draw the routed row. */
export function archiveDecisionValue(
  decision: { rowId: string; archived: boolean } | null,
): string {
  return decision ? `${decision.rowId}:${decision.archived ? "on" : "off"}` : "none";
}

/** Marks a block whose archive was toggled by hand before its first route
 *  decision of the session. */
const MANUAL_ARCHIVE = "manual";

/**
 * Which archive views are open: one session per pathname and sidebar pane.
 * Any navigation or pane change starts a new session with every archive
 * closed, so an archive never outlives the place it was opened in. `id`
 * names the session and survives every write within it; writes from effects
 * scheduled under an older session compare it and drop out.
 *
 * Keys are a block's archive key (`done:tasks:<projectId>`,
 * `done:source:<source>:<projectId>`), one per pane and project.
 */
export interface ArchiveSession {
  id: number;
  visit: string;
  mode: string;
  open: ReadonlySet<string>;
  /** Each block's last route decision of this session (`archiveDecisionValue`). */
  decisions: ReadonlyMap<string, string>;
  /** Archives a row click inside them carries into the clicked row's visit. */
  carry: { visit: string; keys: readonly string[] } | null;
}

export function initialArchiveSession(visit: string, mode: string): ArchiveSession {
  return { id: 0, visit, mode, open: new Set(), decisions: new Map(), carry: null };
}

/** The session for `visit` in `mode`: `prev` while both hold, else a fresh one
 *  with every archive closed except those carried into exactly this visit in
 *  an unchanged pane. */
export function archiveSessionFor(
  prev: ArchiveSession,
  visit: string,
  mode: string,
): ArchiveSession {
  if (prev.visit === visit && prev.mode === mode) return prev;
  const carried = prev.carry?.visit === visit && prev.mode === mode ? prev.carry.keys : [];
  return {
    id: prev.id + 1,
    visit,
    mode,
    open: new Set(carried),
    decisions: new Map(),
    carry: null,
  };
}

function withOpen(session: ArchiveSession, key: string, open: boolean): ArchiveSession {
  if (session.open.has(key) === open) return session;
  const next = new Set(session.open);
  if (open) next.add(key);
  else next.delete(key);
  return { ...session, open: next };
}

/**
 * Applies one block's route decision. Only a change moves the toggle, so a
 * manual flip holds while the decision stays the same; the block keeps its
 * LAST decision alone, so a routed row that changes owner and comes back
 * flips each time. The first decision of a session opens for `on`, closes for
 * an `off` (a carried archive whose row turns out drawn live), and leaves
 * `none` alone; a later change opens for `on` and closes for `off` or `none`.
 * A block toggled by hand before its first decision records that decision
 * without moving: the click came after arrival and stands.
 */
export function decideArchive(session: ArchiveSession, key: string, value: string): ArchiveSession {
  const prev = session.decisions.get(key);
  if (prev === value) return session;
  const decisions = new Map(session.decisions);
  decisions.set(key, value);
  const next = { ...session, decisions };
  if (prev === MANUAL_ARCHIVE) return next;
  if (value.endsWith(":on")) return withOpen(next, key, true);
  if (prev === undefined && value === "none") return next;
  return withOpen(next, key, false);
}

/** A click on the archive toggle. */
export function toggleArchiveView(session: ArchiveSession, key: string): ArchiveSession {
  const toggled = withOpen(session, key, !session.open.has(key));
  if (session.decisions.has(key)) return toggled;
  const decisions = new Map(session.decisions);
  decisions.set(key, MANUAL_ARCHIVE);
  return { ...toggled, decisions };
}

/** A click on a row inside an open archive, about to navigate to `visit`:
 *  the archive stays open there instead of closing and reopening. */
export function carryArchiveView(
  session: ArchiveSession,
  key: string,
  visit: string,
): ArchiveSession {
  if (!session.open.has(key)) return session;
  const pending = session.carry?.visit === visit ? session.carry.keys : [];
  if (pending.includes(key)) return session;
  const keys = [...pending, key];
  return { ...session, carry: { visit, keys } };
}

/** The pane that draws a tree rooted at `root`: its source, except that an
 *  archived root is only ever route context, which the Tasks pane draws. */
export function sidebarRootPane(root: TaskItem): TaskSource {
  return isArchivedSidebarTask(root) ? "user" : root.source;
}

export interface SidebarDescendantInput {
  scopeUserId: string | null;
  tree: SidebarTaskTree;
}

/** A row's nested descendants in render order. Person scope filters every
 *  level except the pin, which is route context. */
export function selectSidebarDescendants(
  root: TaskItem,
  input: SidebarDescendantInput,
  contextOnly = false,
): (SidebarTaskRow & { depth: number })[] {
  const rows: (SidebarTaskRow & { depth: number })[] = [];
  const seen = new Set([root.id]);
  const pinId = input.tree.pinned?.childTaskId;
  const walk = (parent: TaskItem, depth: number, contextual: boolean) => {
    const children = (input.tree.children.get(parent.id) ?? []).filter(
      (child) =>
        input.scopeUserId === null ||
        child.id === pinId ||
        child.participantUserIds.includes(input.scopeUserId),
    );
    for (const child of children) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      const pinned = child.id === pinId;
      rows.push({ task: child, parentId: parent.id, contextOnly: contextual || pinned, depth });
      if (!isArchivedSidebarTask(child)) walk(child, depth + 1, contextual || pinned);
    }
  };
  walk(root, 1, contextOnly);
  return rows;
}

/** Every task a pane row can resolve, keyed by id. Later sources win: the
 *  routed task and its route-context parent are the freshest entity reads. */
export function sidebarTaskPool(
  allTasks: readonly TaskItem[],
  doneTasks: readonly TaskItem[],
  routedTask: TaskItem | undefined,
  contextParent: TaskItem | undefined,
): ReadonlyMap<string, TaskItem> {
  const map = new Map<string, TaskItem>();
  for (const t of allTasks) map.set(t.id, t);
  for (const t of doneTasks) map.set(t.id, t);
  if (routedTask) map.set(routedTask.id, routedTask);
  if (contextParent) map.set(contextParent.id, contextParent);
  return map;
}

/** One rendered Tasks-pane row outside the Done fold. */
export interface SidebarTaskRow {
  task: TaskItem;
  /** The root row this row is nested under (a goal for its open children, a
   *  running parent for its follow-ups), or `null` for a root row. */
  parentId: string | null;
  /** Route context only: a closed goal child or its parent goal shown because
   *  it is open in the page. Never a pane member. */
  contextOnly: boolean;
}

export interface SidebarTaskRowsInput extends SidebarDescendantInput {
  groups: TaskPaneGroups;
  labelIds: readonly string[];
  /** Follow-ups whose fold-in the outbox still holds; their rows are hidden. */
  pendingFoldIns: ReadonlySet<string>;
  contextParent: TaskItem | null;
}

/**
 * The pane's rows in render order: Up next (each row, then its goal children,
 * then its follow-ups), unlabeled drafts, every label in `labelIds` order
 * (collapsed ones included), then the route-context parent. Done rows are not
 * here.
 */
export function selectSidebarTaskRows(input: SidebarTaskRowsInput): SidebarTaskRow[] {
  const rows: SidebarTaskRow[] = [];
  const push = (task: TaskItem, contextOnly: boolean) => {
    rows.push({ task, parentId: null, contextOnly });
    rows.push(...selectSidebarDescendants(task, input, contextOnly));
  };
  for (const { task } of input.groups.upNext) {
    push(task, false);
    for (const followUp of input.groups.followUps.get(task.id) ?? []) {
      if (input.pendingFoldIns.has(followUp.id)) continue;
      rows.push({ task: followUp, parentId: task.id, contextOnly: false });
    }
  }
  for (const task of input.groups.unlabeled) push(task, false);
  for (const labelId of input.labelIds) {
    for (const task of input.groups.byLabel.get(labelId) ?? []) push(task, false);
  }
  if (input.contextParent) push(input.contextParent, true);
  return rows;
}

// ---------------------------------------------------------------------------
// Source rail marks
// ---------------------------------------------------------------------------

/** The row marks a source tab repeats: live work and anything waiting on the
 *  viewer. Settled marks (pale green, gray) would light a tab permanently. */
export const TAB_MARKS: ReadonlySet<StatusMark> = new Set<StatusMark>([
  "red",
  "amber-ping",
  "amber-pulse",
  "amber",
  "green-pulse",
  "green",
  "gray-pulse",
]);

/**
 * The dot each source tab carries: the most urgent mark among the rows the
 * viewer's own scope draws in that pane. A row counts when the viewer owns or
 * participates in it and it is not archived; its mark is exactly what its
 * `StatusDot` draws (a goal folds its in-scope children), and it lands on the
 * pane that renders it (`sidebarRootPane` of its rendered root).
 */
export function sourceTabMarks(
  tasks: readonly TaskItem[],
  tree: Pick<SidebarTaskTree, "nested" | "parentOf" | "byId">,
  viewerId: string,
): Partial<Record<TaskSource, StatusMark>> {
  const inScope = (task: TaskItem) =>
    !isArchivedSidebarTask(task) && task.participantUserIds.includes(viewerId);
  const paneSource = (task: TaskItem): TaskSource => {
    const rootId = sidebarTreeRootId(tree, task.id);
    const root = rootId === null ? undefined : tree.byId.get(rootId);
    return root ? sidebarRootPane(root) : task.source;
  };
  // `StatusDot` folds a goal's `goalTaskId` children; here only in-scope ones.
  const goalChildren = new Map<string, TaskItem[]>();
  for (const task of tree.byId.values()) {
    if (task.goalTaskId === null || !inScope(task)) continue;
    goalChildren.set(task.goalTaskId, [...(goalChildren.get(task.goalTaskId) ?? []), task]);
  }
  const marks: Partial<Record<TaskSource, StatusMark>> = {};
  for (const task of tasks) {
    if (!inScope(task)) continue;
    const mark =
      task.kind === "goal"
        ? goalStateDot(task, goalChildren.get(task.id) ?? []).mark
        : taskStateDot(task, task).mark;
    if (!TAB_MARKS.has(mark)) continue;
    const source = paneSource(task);
    const current = marks[source];
    if (current === undefined || markRank(mark) > markRank(current)) marks[source] = mark;
  }
  return marks;
}
