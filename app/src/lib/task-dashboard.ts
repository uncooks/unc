import type { TaskEntity } from "@/lib/task-state/entity";
import { dashboardTaskStateBucket } from "@/lib/task-state/dashboard";
import type { SidebarTaskRow } from "@/lib/sidebar-task-view";

type DashboardTask = TaskEntity;

export interface DashboardBuckets<T> {
  attention: T[];
  review: T[];
  running: T[];
}

/** Apply the shared composite dashboard contract and sort each bucket newest first. */
export function bucketDashboardTasks<T extends DashboardTask>(tasks: T[]): DashboardBuckets<T>;
export function bucketDashboardTasks<T>(
  items: T[],
  taskOf: (item: T) => DashboardTask,
): DashboardBuckets<T>;
export function bucketDashboardTasks<T>(
  items: T[],
  taskOf: (item: T) => DashboardTask = (item) => item as DashboardTask,
): DashboardBuckets<T> {
  const attention: T[] = [];
  const review: T[] = [];
  const running: T[] = [];
  for (const item of items) {
    const bucket = dashboardTaskStateBucket(taskOf(item));
    if (bucket !== null) ({ attention, review, running })[bucket].push(item);
  }
  const byNumberDesc = (a: T, b: T) => taskOf(b).number - taskOf(a).number;
  attention.sort(byNumberDesc);
  review.sort(byNumberDesc);
  running.sort(byNumberDesc);
  return { attention, review, running };
}

export interface DashboardProject {
  id: string;
  slug: string;
  accountSlug: string;
}

/** One project's sidebar Tasks pane, as the dashboard reads it. */
export interface DashboardProjectSnapshot {
  project: DashboardProject;
  rows: readonly SidebarTaskRow[];
  /** The pane's status-dot pool, so a goal's dot folds in its children. */
  taskById: ReadonlyMap<string, DashboardTask>;
}

/** A root pane row with the rows nested under it. */
export interface DashboardEntry {
  task: DashboardTask;
  project: DashboardProject;
  pool: ReadonlyMap<string, DashboardTask>;
  children: { task: DashboardTask; depth: number; project: DashboardProject }[];
}

/**
 * Record (or with `undefined`, forget) one project's snapshot. Returns the
 * same registry when nothing changed, so a state setter bails out.
 */
export function withProjectSnapshot(
  registry: Readonly<Record<string, DashboardProjectSnapshot>>,
  projectId: string,
  snapshot: DashboardProjectSnapshot | undefined,
): Readonly<Record<string, DashboardProjectSnapshot>> {
  if (snapshot === undefined) {
    if (!(projectId in registry)) return registry;
    return Object.fromEntries(Object.entries(registry).filter(([id]) => id !== projectId));
  }
  return registry[projectId] === snapshot ? registry : { ...registry, [projectId]: snapshot };
}

/**
 * The home dashboard: every project's active sidebar Tasks-pane rows (route
 * context excluded), nested rows kept under their root, roots bucketed by
 * `dashboardTaskStateBucket` (a `null` bucket, e.g. a never-started draft,
 * drops the root and its nested rows). `undefined` until every listed project
 * has reported; a snapshot for a project no longer listed is ignored.
 */
export function dashboardFromSidebar(
  projects: readonly DashboardProject[] | undefined,
  registry: Readonly<Record<string, DashboardProjectSnapshot>>,
): DashboardBuckets<DashboardEntry> | undefined {
  if (projects === undefined) return undefined;
  const entries: DashboardEntry[] = [];
  const projectsById = new Map(projects.map((project) => [project.id, project]));
  for (const { id } of projects) {
    const snapshot = registry[id];
    if (!snapshot) return undefined;
    const owners = new Map<string, { root: DashboardEntry; depth: number }>();
    for (const row of snapshot.rows) {
      if (row.contextOnly) continue;
      if (row.parentId === null) {
        const entry: DashboardEntry = {
          task: row.task,
          project: snapshot.project,
          pool: snapshot.taskById,
          children: [],
        };
        owners.set(row.task.id, { root: entry, depth: 0 });
        entries.push(entry);
      } else {
        const parent = owners.get(row.parentId);
        const project = projectsById.get(row.task.projectId);
        if (parent && project) {
          const depth = parent.depth + 1;
          parent.root.children.push({ task: row.task, depth, project });
          owners.set(row.task.id, { root: parent.root, depth });
        }
      }
    }
  }
  return bucketDashboardTasks(entries, (entry) => entry.task);
}
