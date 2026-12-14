import { parseEntityPath } from "@/lib/entity-urls";
import { getTenantHostBridge } from "@/lib/tenant-host-bridge";
import { parseAppUrl } from "@/lib/tenant-host";

/**
 * Back/forward onto a task URL without Next's stored router tree.
 *
 * In-place task switches (`components/task-link.tsx`) push history entries
 * whose Next state holds the router tree Next last rendered. That tree's task
 * can differ from the task in the entry's URL. On popstate, Next restores the
 * stored tree. When it differs from the mounted
 * tree, Next takes the segment's BFCache entry as it is and sends no request.
 * An entry whose data resolved to `null` (a `router.refresh()` made while the
 * URL and the tree named different tasks leaves one) suspends the task
 * segment forever on the project `loading.tsx`.
 *
 * The guard decides before Next reads the event:
 * - task page mounted: the stored tree is removed, so Next restores the
 *   mounted tree. That is what a forward in-place switch does; nothing is
 *   read from the BFCache and nothing is fetched.
 * - task page not mounted: Next's restore is stopped and the URL is opened
 *   with `router.replace`, a regular navigation that fetches the task segment.
 *
 * Next adds its popstate listener in an effect at hydration, so the guard is
 * installed from `instrumentation-client.ts`, which runs before hydration.
 * A listener added later runs after Next's.
 */

export type TaskTraversalAction = "keep-mounted-tree" | "navigate" | "default";

/** The part of Next's `history.state` the guard reads (`app-router.js`). */
export interface NextHistoryState {
  __NA?: boolean;
  __PRIVATE_NEXTJS_INTERNALS_TREE?: object;
}

export interface TaskTraversalRouter {
  replace(href: string, options: { scroll: boolean }): void;
}

let taskPageMounted = false;
let router: TaskTraversalRouter | null = null;
const installedOn = new WeakSet<EventTarget>();

/** Set by `TaskRoute` while it is mounted. */
export function setTaskPageMounted(mounted: boolean): void {
  taskPageMounted = mounted;
}

/** Registered by `TaskHistoryTraversalBridge` in the `(app)` layout. */
export function setTaskTraversalRouter(next: TaskTraversalRouter | null): void {
  router = next;
}

function isNextHistoryState(state: NextHistoryState | null | undefined): state is NextHistoryState {
  return state?.__NA === true;
}

export function taskTraversalAction(input: {
  pathname: string;
  state: NextHistoryState | null | undefined;
  taskPageMounted: boolean;
}): TaskTraversalAction {
  if (!isNextHistoryState(input.state)) return "default";
  if (parseEntityPath(input.pathname)?.kind !== "task") return "default";
  return input.taskPageMounted ? "keep-mounted-tree" : "navigate";
}

interface TraversalLocation {
  origin: string;
  pathname: string;
  search: string;
  hash: string;
}

function handlePopState(event: Event, location: TraversalLocation): void {
  const state = (event as PopStateEvent).state as NextHistoryState | null | undefined;
  const tenant = getTenantHostBridge();
  let pathname = location.pathname;
  if (tenant?.tenantSlug) {
    const parsed = parseAppUrl(location.origin + pathname, tenant.policy);
    if (!parsed || parsed.canonicalPath === pathname) return;
    pathname = parsed.canonicalPath;
  }
  const action = taskTraversalAction({ pathname, state, taskPageMounted });
  if (action === "keep-mounted-tree" && isNextHistoryState(state)) {
    // `event.state` is the deserialized entry Next reads next; without the
    // tree its restore falls back to the mounted one.
    delete state.__PRIVATE_NEXTJS_INTERNALS_TREE;
    return;
  }
  if (action === "navigate" && router !== null) {
    event.stopImmediatePropagation();
    router.replace(`${location.pathname}${location.search}${location.hash}`, { scroll: false });
  }
}

/** Adds the capture-phase popstate listener once per target. */
export function installTaskHistoryTraversalGuard(
  target: EventTarget = window,
  location: TraversalLocation = window.location,
): void {
  if (installedOn.has(target)) return;
  installedOn.add(target);
  target.addEventListener(
    "popstate",
    (event) => {
      handlePopState(event, location);
    },
    { capture: true },
  );
}
