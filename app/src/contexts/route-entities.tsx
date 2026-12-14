"use client";

import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { trpc } from "@/components/providers";
import { removePersistedQueries } from "@/lib/client-cache/writer";
import { useLatestProjectChange } from "@/contexts/user-ui-events";
import { useProjectSlugs, type ProjectSlugMap } from "@/contexts/project-slugs";
import { useTaskEntityCache } from "@/contexts/task-entity-cache";
import { usePageScope } from "@/contexts/page-scope";
import { useCanonicalPathname, useTenantHost } from "@/contexts/tenant-host";
import { hrefFor } from "@/lib/tenant-host";
import { onLivePolicyClose } from "@/lib/auth-redirect";
import { parseDocumentWireSegment } from "@/lib/entity-urls";
import { MAX_TASK_NUMBER } from "@/lib/task-schemas";

/**
 * The app routes on human-readable slugs (`/<accountSlug>/<projectSlug>/<number>`),
 * but the task page and most client chrome (sidebars, link stacks, the
 * custom-link interceptor, realtime subscriptions) need the internal ULIDs to
 * call tRPC. This provider lives in `(app)/layout.tsx`, above the slug route
 * segments, and resolves the current URL to `{ projectId, taskId }`.
 *
 * Values come from the PATHNAME. Task links switch tasks with
 * `history.pushState` (`components/task-link.tsx`), and Next's patched
 * `pushState` keeps the mounted router tree: `usePathname()` follows the new
 * URL, `useParams()` keeps the old task number. `useParams()` only says which
 * route shape is mounted.
 *
 * Resolution is cache-first: the project directory (`project.list`) answers the
 * project, the task entity cache answers the task. `project.resolveRoute` runs
 * only on a miss, which is the one cold case that shows the task skeleton.
 *
 * Off project routes (home, org page, /account) every field is undefined.
 */
export interface RouteEntities {
  accountSlug?: string;
  projectSlug?: string;
  taskNumber?: number;
  /** Resolved once the slugs are known; undefined while resolving or off-route. */
  projectId?: string;
  /** Resolved once a numeric task segment is present and matched. */
  taskId?: string;
  /**
   * On the task route only. `pending`: resolving through the server lookup
   * (cold). `missing`: no such task, or no access. `error`: the lookup failed.
   */
  taskStatus?: TaskRouteStatus;
  /** Retries a failed task lookup. */
  retryTaskRoute: () => void;
  /**
   * On any route under `documents` — a document, one of its revisions, or the
   * unsaved-document editor at `documents/new`.
   *
   * Derived from the PATH, not from a param: `new` is a static segment, so
   * `useParams()` reports nothing for it and chrome keyed on `documentSeq`
   * alone would treat the new-document page as if it were not a document page.
   */
  onDocumentRoute: boolean;
  /**
   * Project-local document seq, from a `doc_<n>` segment. Parsed only — unlike
   * `taskId` there is no id resolution here, because its consumers (both
   * sidebars) read the document the editor already published rather than
   * fetching their own. Undefined at `documents/new`, which
   * has no document yet.
   */
  documentSeq?: number;
  /**
   * Set on `/documents/doc_N/revisions/<id>`. Chrome keyed on `documentSeq`
   * must check this: that page shows an immutable historical snapshot with its
   * own provider facts, so current-revision chrome beside it would contradict
   * the page it decorates.
   */
  documentRevisionId?: string;
}

export type TaskRouteStatus = "pending" | "ready" | "missing" | "error";

const RouteEntitiesContext = createContext<RouteEntities>({
  onDocumentRoute: false,
  retryTaskRoute: () => undefined,
});

function parseNumberParam(v: string | string[] | undefined): number | undefined {
  if (typeof v !== "string" || !/^[0-9]+$/.test(v)) return undefined;
  const n = Number(v);
  // Bounded like `parseTaskNumber`: `tasks.number` is a Postgres `integer`, and
  // forwarding a larger value to `project.resolveRoute` makes the lookup raise
  // server-side instead of simply resolving no task.
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_TASK_NUMBER ? n : undefined;
}

/** Which dynamic segments the mounted router tree renders. */
export interface MountedRouteShape {
  accountSlug: boolean;
  projectSlug: boolean;
  taskNumber: boolean;
  documentWire: boolean;
  revisionId: boolean;
}

export interface RouteSegments {
  accountSlug?: string;
  projectSlug?: string;
  /** The task segment is mounted. `taskNumber` stays undefined when it does not parse. */
  onTaskRoute: boolean;
  taskNumber?: number;
  onDocumentRoute: boolean;
  documentSeq?: number;
  documentRevisionId?: string;
}

function decodeSegment(segment: string | undefined): string | undefined {
  if (!segment) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/**
 * Route values read positionally from the pathname, for the route shape the
 * router tree renders: `/<account>/<project>/<number>` and
 * `/<account>/<project>/documents/doc_<n>/revisions/<id>`.
 */
export function routeSegmentsFromPath(pathname: string, mounted: MountedRouteShape): RouteSegments {
  const segments = pathname.split("/");
  const accountSlug = mounted.accountSlug ? decodeSegment(segments[1]) : undefined;
  const projectSlug = mounted.projectSlug ? decodeSegment(segments[2]) : undefined;
  // `documents` is the one reserved word that can occupy the third segment —
  // the same fact `parseEntityPath` relies on, since no task can be numbered
  // "documents". Checked positionally so a project or account slug of the
  // same name could not masquerade as one.
  const onDocumentRoute =
    accountSlug !== undefined && projectSlug !== undefined && segments[3] === "documents";
  const onTaskRoute = mounted.taskNumber && accountSlug !== undefined && projectSlug !== undefined;
  const documentWire = mounted.documentWire && onDocumentRoute ? segments[4] : undefined;
  return {
    accountSlug,
    projectSlug,
    onTaskRoute,
    taskNumber: onTaskRoute ? parseNumberParam(segments[3]) : undefined,
    onDocumentRoute,
    // Same parser the `documents/[documentWire]` route page uses, so the
    // context and the route agree on what a document segment is.
    documentSeq: documentWire ? (parseDocumentWireSegment(documentWire) ?? undefined) : undefined,
    documentRevisionId:
      mounted.revisionId && onDocumentRoute ? decodeSegment(segments[6]) : undefined,
  };
}

function projectIdForSlugs(
  directory: ProjectSlugMap,
  accountSlug: string | undefined,
  projectSlug: string | undefined,
): string | undefined {
  if (!accountSlug || !projectSlug) return undefined;
  for (const [id, info] of directory) {
    if (info.accountSlug === accountSlug && info.projectSlug === projectSlug) return id;
  }
  return undefined;
}

export function projectSlugMigrationHref(input: {
  pathname: string;
  search: string;
  hash: string;
  currentProjectId: string | undefined;
  changedProjectId: string;
  currentSlug: string | undefined;
  changedSlug: string;
}): string | null {
  if (
    input.currentProjectId !== input.changedProjectId ||
    !input.currentSlug ||
    input.currentSlug === input.changedSlug
  ) {
    return null;
  }
  const segments = input.pathname.split("/");
  if (segments.length < 3) return null;
  segments[2] = encodeURIComponent(input.changedSlug);
  return `${segments.join("/")}${input.search ? `?${input.search}` : ""}${input.hash}`;
}

export interface RouteResolutionInput {
  accountSlug: string;
  projectSlug: string;
  number?: number;
}

export interface PendingSlugMigration {
  projectId: string;
  targetPathname: string;
  oldInput: RouteResolutionInput;
  newInput: RouteResolutionInput;
}

export interface RouteResolution {
  projectId: string;
  taskId: string | null;
}

/**
 * The task route's state from the merged cache and lookup answers. `lookup` is
 * `undefined` while unanswered, `null` for an unknown or inaccessible project.
 */
export function taskRouteStatus(input: {
  onTaskRoute: boolean;
  taskNumber: number | undefined;
  taskId: string | undefined;
  lookup: RouteResolution | null | undefined;
  lookupSettled: boolean;
  lookupFailed: boolean;
}): TaskRouteStatus | undefined {
  if (!input.onTaskRoute) return undefined;
  if (input.taskNumber === undefined) return "missing";
  if (input.taskId !== undefined) return "ready";
  if (input.lookupSettled && (input.lookup === null || input.lookup?.taskId === null))
    return "missing";
  if (input.lookupFailed) return "error";
  return "pending";
}

/**
 * The route's ids as one pair. Both come from the client cache when it holds
 * the task, else both from the lookup. A lookup naming a different project
 * than the directory (a slug reused while one of them is stale) is a
 * conflict: its task belongs to that other project, so nothing resolves until
 * a refetch makes them agree.
 */
export function mergeRouteIds(input: {
  cachedProjectId: string | undefined;
  cachedTaskId: string | undefined;
  taskNumber: number | undefined;
  lookup: RouteResolution | null | undefined;
}): { projectId: string | undefined; taskId: string | undefined; conflict: boolean } {
  const { cachedProjectId, cachedTaskId, taskNumber, lookup } = input;
  if (cachedProjectId !== undefined && (taskNumber === undefined || cachedTaskId !== undefined))
    return { projectId: cachedProjectId, taskId: cachedTaskId, conflict: false };
  if (!lookup) return { projectId: cachedProjectId, taskId: undefined, conflict: false };
  if (cachedProjectId !== undefined && lookup.projectId !== cachedProjectId)
    return { projectId: cachedProjectId, taskId: undefined, conflict: true };
  return {
    projectId: lookup.projectId,
    taskId: taskNumber === undefined ? undefined : (lookup.taskId ?? undefined),
    conflict: false,
  };
}

function sameRouteInput(left: RouteResolutionInput, right: RouteResolutionInput): boolean {
  return (
    left.accountSlug === right.accountSlug &&
    left.projectSlug === right.projectSlug &&
    left.number === right.number
  );
}

/** Reuse the old-slug result only during the exact router.replace it belongs to. */
export function slugMigrationPlaceholder(
  pending: PendingSlugMigration | null,
  current: { pathname: string; input: RouteResolutionInput },
  previous: RouteResolution | null | undefined,
): RouteResolution | undefined {
  if (
    !pending ||
    current.pathname !== pending.targetPathname ||
    !sameRouteInput(current.input, pending.newInput) ||
    previous?.projectId !== pending.projectId
  ) {
    return undefined;
  }
  return previous;
}

export function slugMigrationResolved(
  pending: PendingSlugMigration | null,
  current: { pathname: string; input: RouteResolutionInput },
  data: RouteResolution | null | undefined,
  isPlaceholderData: boolean,
): boolean {
  return Boolean(
    pending &&
    !isPlaceholderData &&
    data !== undefined &&
    data?.projectId === pending.projectId &&
    current.pathname === pending.targetPathname &&
    sameRouteInput(current.input, pending.newInput),
  );
}

export function removeSlugMigrationDestination(
  queryClient: QueryClient,
  input: RouteResolutionInput,
  removePersisted: (filters: {
    queryKey: QueryKey;
    exact: true;
  }) => Promise<void> = removePersistedQueries,
): Promise<void> {
  const queryKey = getQueryKey(trpc.project.resolveRoute, input, "query");
  queryClient.removeQueries({
    queryKey,
    exact: true,
  });
  return removePersisted({ queryKey, exact: true });
}

export function RouteEntityProvider({ children }: { children: ReactNode }) {
  const params = useParams();
  const router = useRouter();
  const { expectSlugMigration } = usePageScope();
  const searchParams = useSearchParams();
  const latestProjectChange = useLatestProjectChange();
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const pathname = useCanonicalPathname();
  const tenant = useTenantHost();
  const {
    accountSlug,
    projectSlug,
    onTaskRoute,
    taskNumber,
    onDocumentRoute,
    documentSeq,
    documentRevisionId,
  } = routeSegmentsFromPath(pathname, {
    accountSlug: typeof params.accountSlug === "string",
    projectSlug: typeof params.projectSlug === "string",
    taskNumber: typeof params.taskNumber === "string",
    documentWire: typeof params.documentWire === "string",
    revisionId: typeof params.revisionId === "string",
  });

  const routeInput: RouteResolutionInput = {
    accountSlug: accountSlug ?? "",
    projectSlug: projectSlug ?? "",
    ...(taskNumber === undefined ? {} : { number: taskNumber }),
  };

  // Cache answers. The directory is membership-filtered, and a task resolves
  // only inside a project the directory holds, so a removed member's stale
  // entities never resolve once the directory refetches.
  const directory = useProjectSlugs();
  const cachedProjectId = projectIdForSlugs(directory, accountSlug, projectSlug);
  const cache = useTaskEntityCache();
  const readCachedTaskId = () =>
    cachedProjectId !== undefined && taskNumber !== undefined
      ? cache.findTaskId(cachedProjectId, taskNumber)
      : undefined;
  const cachedTaskId = useSyncExternalStore(cache.subscribe, readCachedTaskId, readCachedTaskId);

  const pendingSlugMigration = useRef<PendingSlugMigration | null>(null);
  const needsLookup =
    Boolean(accountSlug && projectSlug) &&
    (cachedProjectId === undefined || (taskNumber !== undefined && cachedTaskId === undefined));
  const lookup = trpc.project.resolveRoute.useQuery(routeInput, {
    enabled: needsLookup,
    staleTime: 5 * 60_000,
    placeholderData: (previous) =>
      slugMigrationPlaceholder(
        pendingSlugMigration.current,
        { pathname, input: routeInput },
        previous,
      ),
  });
  const answeredLookup = needsLookup ? lookup.data : undefined;
  const { projectId, taskId, conflict } = mergeRouteIds({
    cachedProjectId,
    cachedTaskId,
    taskNumber,
    lookup: answeredLookup,
  });
  const lookupData = conflict ? undefined : answeredLookup;
  const resolution = useMemo<RouteResolution | null | undefined>(() => {
    if (projectId !== undefined) return { projectId, taskId: taskId ?? null };
    return lookupData === null ? null : undefined;
  }, [lookupData, projectId, taskId]);
  const resolutionIsPlaceholder = lookup.isPlaceholderData && cachedProjectId === undefined;
  const taskStatus = taskRouteStatus({
    onTaskRoute,
    taskNumber,
    taskId,
    lookup: lookupData,
    lookupSettled: needsLookup && !conflict && lookup.isSuccess && !lookup.isPlaceholderData,
    lookupFailed: needsLookup && lookup.isError,
  });
  const refetchLookup = lookup.refetch;
  const retryTaskRoute = useCallback(() => {
    void refetchLookup();
  }, [refetchLookup]);

  // A conflicting pair means the directory or the lookup is stale. Refetch
  // both once per conflict; the route stays pending until they agree.
  useEffect(() => {
    if (!conflict) return;
    void utils.project.list.invalidate();
    void refetchLookup();
  }, [conflict, refetchLookup, utils]);

  useEffect(() => {
    if (!latestProjectChange || !accountSlug || !projectSlug) return;
    const query = searchParams.toString();
    const hash = window.location.hash;
    const href = projectSlugMigrationHref({
      pathname,
      search: query,
      hash,
      currentProjectId: projectId,
      changedProjectId: latestProjectChange.projectId,
      currentSlug: projectSlug,
      changedSlug: latestProjectChange.slug,
    });
    if (!href || projectId === undefined) return;
    const oldInput = {
      accountSlug,
      projectSlug,
      ...(taskNumber === undefined ? {} : { number: taskNumber }),
    };
    const pending: PendingSlugMigration = {
      projectId: latestProjectChange.projectId,
      targetPathname: pathname
        .split("/")
        .toSpliced(2, 1, encodeURIComponent(latestProjectChange.slug))
        .join("/"),
      oldInput,
      newInput: {
        accountSlug,
        projectSlug: latestProjectChange.slug,
        ...(taskNumber === undefined ? {} : { number: taskNumber }),
      },
    };
    pendingSlugMigration.current = pending;
    // The directory may refetch with the new slug before `router.replace`
    // lands, and the old slug then misses the cache. Seed the lookup for the
    // URL being left with what it resolves to now, so that miss answers from
    // the query cache instead of a server `null` (not found).
    utils.project.resolveRoute.setData(oldInput, { projectId, taskId: taskId ?? null });
    const navigate = () => {
      if (pendingSlugMigration.current !== pending) return;
      // The renamed URL is the same page: overlays open on it stay.
      expectSlugMigration(pending.targetPathname);
      router.replace(hrefFor({ accountSlug, canonicalPath: href }, tenant), { scroll: false });
    };
    void removeSlugMigrationDestination(queryClient, pending.newInput).then(navigate, navigate);
  }, [
    accountSlug,
    expectSlugMigration,
    latestProjectChange,
    pathname,
    projectId,
    projectSlug,
    queryClient,
    router,
    searchParams,
    taskId,
    taskNumber,
    tenant,
    utils.project.resolveRoute,
  ]);

  useEffect(() => {
    const pending = pendingSlugMigration.current;
    const input: RouteResolutionInput = {
      accountSlug: accountSlug ?? "",
      projectSlug: projectSlug ?? "",
      ...(taskNumber === undefined ? {} : { number: taskNumber }),
    };
    if (!slugMigrationResolved(pending, { pathname, input }, resolution, resolutionIsPlaceholder))
      return;
    if (!pending) return;
    pendingSlugMigration.current = null;
    void utils.project.resolveRoute.invalidate(pending.oldInput);
  }, [
    accountSlug,
    pathname,
    projectSlug,
    resolution,
    resolutionIsPlaceholder,
    taskNumber,
    utils.project.resolveRoute,
  ]);

  // A websocket policy close with the session alive is the membership-removal
  // path. Warm caches never ask the server again on their own, so ask now: a
  // directory without the project sends the route through the lookup, which
  // answers `null` (not found). The routed snapshot refetch raises `NOT_FOUND`
  // into the task view for a task that stays on screen.
  const routed = useRef<{ projectId?: string; taskId?: string }>({});
  useEffect(() => {
    routed.current = { projectId, taskId };
  }, [projectId, taskId]);
  useEffect(
    () =>
      onLivePolicyClose(() => {
        void utils.project.list.invalidate();
        void utils.project.listForAccount.invalidate();
        void utils.account.listMine.invalidate();
        void utils.account.listDeletionOutcomes.invalidate();
        void utils.project.resolveRoute.invalidate();
        const current = routed.current;
        if (current.projectId && current.taskId) {
          void utils.task.snapshot.invalidate({
            projectId: current.projectId,
            taskId: current.taskId,
          });
        }
      }),
    [utils],
  );

  const value = useMemo<RouteEntities>(
    () => ({
      accountSlug,
      projectSlug,
      taskNumber,
      projectId,
      taskId,
      taskStatus,
      retryTaskRoute,
      onDocumentRoute,
      documentSeq,
      documentRevisionId,
    }),
    [
      accountSlug,
      projectSlug,
      taskNumber,
      projectId,
      taskId,
      taskStatus,
      retryTaskRoute,
      onDocumentRoute,
      documentSeq,
      documentRevisionId,
    ],
  );

  return <RouteEntitiesContext.Provider value={value}>{children}</RouteEntitiesContext.Provider>;
}

/** Current route's resolved entities (slugs + internal ids). */
export function useRouteEntities(): RouteEntities {
  return useContext(RouteEntitiesContext);
}
