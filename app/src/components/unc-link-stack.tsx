"use client";

import { useCallback, useEffect, useRef } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { trpc } from "@/components/providers";
import { lazyComponent } from "@/components/lazy-component";
import { useRouteEntities } from "@/contexts/route-entities";
import { useUncLink, type UncLinkEntry, type WireframeEditRequest } from "@/contexts/unc-link";
import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";
import { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";

const RESULT_LINK_SLICES = ["results"] as const;

// The URL-sync effects below run on every page, so this module stays in the
// layout. The drawers and the wireframe editor render only once something is
// opened, and load then.
const UncRefDrawer = lazyComponent(() =>
  import("@/components/unc-ref-drawer").then((m) => m.UncRefDrawer),
);
const WireframeDialog = lazyComponent(() =>
  import("@/components/wireframe/wireframe-dialog").then((m) => m.WireframeDialog),
);

/** The editor a wireframe drawer's Edit opened after closing itself. */
function WireframeEditHost({
  request,
  onClose,
}: {
  request: WireframeEditRequest;
  onClose: () => void;
}) {
  const utils = trpc.useUtils();
  const { projectId, ref, wire } = request;
  return (
    <WireframeDialog
      open
      projectId={projectId}
      sourceTaskId={request.sourceTaskId}
      initialRef={ref}
      sessionId={ref}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      onSaved={(saved) => {
        void Promise.all([
          utils.wireframe.get.invalidate({ projectId, ref }),
          utils.wireframe.get.invalidate({ projectId, ref: saved }),
          utils.wireframe.listRevisions.invalidate({ projectId, ref: wire }),
          utils.project.resolveUncRef.invalidate({ projectId, ref: wire }),
        ]);
      }}
    />
  );
}

/** The value a URL-backed entry was pushed for: what its query key names. */
export function linkedEntryValue(entry: UncLinkEntry): string | null {
  if (entry.urlKey === "ref") return entry.href ?? null;
  if (entry.target?.kind === "plan") return entry.target.planId;
  if (entry.target?.kind === "result") return entry.target.resultId;
  return null;
}

/**
 * Whether the URL's `urlKey=value` still needs its entry pushed: not while one
 * for the key is open, and not for the value the reader just dismissed.
 */
export function linkedEntryDue(
  urlKey: string,
  value: string,
  stack: readonly UncLinkEntry[],
  dismissed: ReadonlyMap<string, string>,
): boolean {
  return dismissed.get(urlKey) !== value && !stack.some((entry) => entry.urlKey === urlKey);
}

/**
 * Every open ref surface, in stack order.
 *
 * Stacking needs no z-index. `DrawerOverlay`, `DrawerContent` and
 * `DialogContent` are all `z-50`, so among siblings the later portal wins, and
 * portal order IS stack order because every entry renders from this one array.
 * A computed `50 + depth` would have been the tempting fix and the wrong one:
 * `alert-dialog.tsx` is pinned at `z-[60]`, so a deep enough stack would climb
 * over the confirm dialogs.
 */
export function UncLinkStack() {
  const ctx = useUncLink();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { projectId: routeProjectId, taskId: routeTaskId } = useRouteEntities();

  const linkedPlanId = searchParams.get("planId");
  // One exact canonical entity address, such as a Result item ref from the Slack
  // details panel. The drawer resolves it as a whole: a stale or mismatched
  // ref is a not-found body, never a fallback to another attempt.
  const linkedRef = searchParams.get("ref");
  const linkedResultOpen = searchParams.get("result") === "1";

  // `?result=1` names no Result id, so the entry resolves the same way the
  // sidebar row does: the winner if the task has one, else the current Result.
  const snapshotQuery = useNormalizedTaskSnapshot(
    { projectId: routeProjectId ?? "", taskId: routeTaskId ?? "" },
    { enabled: linkedResultOpen && Boolean(routeProjectId && routeTaskId) },
  );
  const resultSlices = useTaskHeavySlices({
    projectId: routeProjectId ?? "",
    taskId: routeTaskId ?? "",
    snapshot: snapshotQuery.data,
    slices: RESULT_LINK_SLICES,
  });
  const linkedResult = linkedResultOpen
    ? (resultSlices.data?.winningAcceptedResult ?? resultSlices.data?.currentResult ?? null)
    : null;

  const stack = ctx?.stack;
  const open = ctx?.open;
  const openUncRef = ctx?.openUncRef;

  /**
   * What the reader has already dismissed, by query key and the value it named.
   *
   * Closing pops the entry and clears the key, but those land on different
   * renders: `router.replace` is asynchronous, so between the pop and the new
   * `searchParams` there is at least one render where the URL still names a
   * surface that is no longer on the stack — and the effect below would push it
   * straight back, making Escape look broken. The record is dropped the moment
   * the key is actually gone, so following the same link again reopens it.
   */
  const dismissed = useRef(new Map<string, string>());

  // Push once per appearance. Without the dedup the effect re-pushes on every
  // render; the key it dedups on is the query key, and closing removes both
  // the entry and the key together (below).
  useEffect(() => {
    if (!linkedPlanId) {
      dismissed.current.delete("planId");
      return;
    }
    if (!open || !stack || !routeProjectId || !routeTaskId) return;
    if (!linkedEntryDue("planId", linkedPlanId, stack, dismissed.current)) return;
    open(
      { kind: "plan", taskId: routeTaskId, planId: linkedPlanId },
      { projectId: routeProjectId, urlKey: "planId" },
    );
  }, [open, stack, linkedPlanId, routeProjectId, routeTaskId]);

  useEffect(() => {
    if (!linkedRef) {
      dismissed.current.delete("ref");
      return;
    }
    if (!openUncRef || !stack || !routeProjectId) return;
    if (!linkedEntryDue("ref", linkedRef, stack, dismissed.current)) return;
    openUncRef(linkedRef, { projectId: routeProjectId, urlKey: "ref" });
  }, [openUncRef, stack, linkedRef, routeProjectId]);

  useEffect(() => {
    if (!linkedResultOpen) {
      dismissed.current.delete("result");
      return;
    }
    if (!open || !stack || !linkedResult || !routeProjectId || !routeTaskId) return;
    if (!linkedEntryDue("result", linkedResult.id, stack, dismissed.current)) return;
    open(
      {
        kind: "result",
        taskId: routeTaskId,
        resultId: linkedResult.id,
        attemptId: null,
        itemRef: null,
      },
      { projectId: routeProjectId, urlKey: "result" },
    );
  }, [open, stack, linkedResult, linkedResultOpen, routeProjectId, routeTaskId]);

  const closeEntry = ctx?.closeEntry;
  const handleClose = useCallback(
    (entry: UncLinkEntry) => {
      // The entry that asked, not whatever is on top. A body can resolve while
      // the reader has opened something above it.
      closeEntry?.(entry.id);
      if (!entry.urlKey) return;
      const named = linkedEntryValue(entry);
      if (named !== null) dismissed.current.set(entry.urlKey, named);
      // Pop AND clear, in one handler. Popping alone reopens the surface on the
      // next render; clearing alone leaves the URL naming a surface that is
      // shut, after which the same link is dead until the reader edits it.
      const taskDrawer =
        entry.urlKey === "result"
          ? document.querySelector<HTMLElement>('[data-slot="mobile-drawer-content"]')
          : null;
      const next = new URLSearchParams(searchParams.toString());
      next.delete(entry.urlKey);
      const query = next.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
      if (taskDrawer) {
        window.setTimeout(() => {
          if (taskDrawer.isConnected) taskDrawer.focus();
        }, 150);
      }
    },
    [closeEntry, pathname, router, searchParams],
  );

  if (!ctx) return null;

  return (
    <>
      {ctx.stack.map((entry, index) => (
        <UncRefDrawer
          key={entry.id}
          entry={entry}
          isTop={index === ctx.stack.length - 1}
          onClose={() => {
            handleClose(entry);
          }}
        />
      ))}
      {ctx.wireframeEdit ? (
        <WireframeEditHost request={ctx.wireframeEdit} onClose={ctx.closeWireframeEdit} />
      ) : null}
    </>
  );
}
