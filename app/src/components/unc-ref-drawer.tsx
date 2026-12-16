"use client";

import { useMemo, useState } from "react";
import { trpc } from "@/components/providers";
import { ArtifactDialog } from "@/components/artifact-renderer";
import { Drawer, DrawerEntryAnimation } from "@/components/ui/drawer";
import { RequestedRefContext } from "@/components/ref-header/ref-contexts";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import { RefHeader } from "@/components/ref-header/ref-header";
import { HandoffBody } from "@/components/unc-ref/handoff-body";
import { TaskBody } from "@/components/unc-ref/task-body";
import { TodoBody } from "@/components/unc-ref/todo-body";
import { DocumentBody } from "@/components/unc-ref/document-body";
import { PlanBody } from "@/components/unc-ref/plan-body";
import { ResultBody } from "@/components/unc-ref/result-body";
import { WireframeBody } from "@/components/unc-ref/wireframe-body";
import { ValidationRefBody } from "@/components/unc-ref/validation-ref-body";
import { UncoverBody } from "@/components/unc-ref/uncover-body";
import { UncoverSearchBody } from "@/components/unc-ref/uncover-search-body";
import {
  RefDrawerState,
  UNC_REF_DRAWER_CONTENT_CLASS,
  useRefQueryState,
  type RefQueryState,
} from "@/components/unc-ref-state";
import { useRouteEntities } from "@/contexts/route-entities";
import type { UncLinkEntry, UncLinkTarget } from "@/contexts/unc-link";
import { parseUncRef } from "@/lib/unc-ref";

/**
 * One drawer for every canonical entity ref kind, addressed by the ref.
 *
 * Open by ref and resolve inside the shell so the drawer represents every
 * outcome: pending shows a spinner, a miss names the ref, and a failure
 * offers Retry. This contract applies to every entity kind.
 *
 * The shell owns the surface and the stacking, and hands every body the href
 * it was opened from (`RequestedRefContext`): a header shows it as the ref
 * until the body has the canonical one. It does NOT own the chrome inside: the
 * header slots genuinely differ (task status dot, todo kind chip, plan
 * validation chips) and so do the scroll contracts, so each body renders its
 * own `RefDrawerContent` and `RefHeader` from the shared class. `PlanApprovalView` needs a
 * bounded flex parent and pins an action row under its own `ScrollArea`; one
 * outer scroller around every ready body would either nest two of them or let
 * Approve/Reject scroll off the bottom of a long plan.
 */
export function UncRefDrawer({
  entry,
  isTop,
  onClose,
}: {
  entry: UncLinkEntry;
  /**
   * Paint order is not dismissal order. Every mounted modal installs its own
   * dismissal handling, so one Escape can deliver `onOpenChange(false)` to more
   * than one open surface and pop two levels at once. A background entry stays
   * controlled-open and ignores close events entirely, which makes the
   * guarantee independent of how Vaul and the dialog primitive order layers.
   */
  isTop: boolean;
  onClose: () => void;
}) {
  const { projectId: routeProjectId, taskId: routeTaskId } = useRouteEntities();
  const projectId = entry.projectId ?? routeProjectId;
  const ref = useMemo(() => (entry.href ? parseUncRef(entry.href) : null), [entry.href]);

  // Two kinds never reach the resolver, and that is what keeps their existing
  // not-found copy: a bare task ref and a bare document ref address rows their
  // own bodies already resolve by number and seq.
  const direct: UncLinkTarget | null = useMemo(
    () =>
      entry.target ??
      (ref?.kind === "task"
        ? { kind: "taskNumber", number: ref.taskNumber }
        : ref?.kind === "document"
          ? { kind: "documentSeq", seq: ref.documentSequence }
          : null),
    [entry.target, ref],
  );

  const needsResolver = direct === null && entry.href !== undefined && projectId !== undefined;
  const resolverInput = { projectId: projectId ?? "", ref: entry.href ?? "" };
  const resolver = trpc.project.resolveUncRef.useQuery(resolverInput, { enabled: needsResolver });
  const utils = trpc.useUtils();
  const { state: resolverState, retry: retryResolver } = useRefQueryState(resolver, {
    reset: () => {
      void utils.project.resolveUncRef.reset(resolverInput);
    },
  });

  const resolved: UncLinkTarget | null = useMemo(() => {
    if (direct) return direct;
    const target = resolver.data;
    if (!target) return null;
    switch (target.kind) {
      case "task":
        return { kind: "task", taskId: target.taskId };
      case "todo":
        return { kind: "todo", taskId: target.taskId, seq: target.seq };
      case "document":
        return {
          kind: "document",
          documentId: target.documentId,
          revisionId: target.revisionId,
        };
      case "wireframe":
        return { kind: "wireframe", wire: target.wire, ref: target.ref };
      case "plan":
        return { kind: "plan", taskId: target.taskId, planId: target.planId };
      case "result":
        return {
          kind: "result",
          taskId: target.taskId,
          resultId: target.resultId,
          attemptId: target.attemptId,
          itemRef: target.itemRef,
        };
      case "validation":
        return {
          kind: "validation",
          taskId: target.taskId,
          selection: { validationId: target.validationId },
          findingRef: target.findingRef,
        };
      case "artifact":
        return { kind: "artifact", artifact: target.artifact };
    }
  }, [direct, resolver.data]);

  const guard = (open: boolean) => {
    if (!open && isTop) onClose();
  };

  // A ref with no project to read it in never opens a body. The interceptor
  // toasts before pushing, so this is the belt to that braces — and it still
  // renders something rather than nothing.
  // Uncover lives on unc.sh, not in a project: a topic opens from account settings too.
  const shellState: RefQueryState =
    direct?.kind === "uncover" || direct?.kind === "uncoverSearch"
      ? "ready"
      : projectId === undefined
        ? "missing"
        : direct !== null
          ? "ready"
          : resolverState;
  // Only the first render decides: when it painted the shell, the body's panel
  // replaces one that is already sliding in and resumes its slide.
  const [entryStartedAt] = useState(() =>
    shellState === "ready" && resolved !== null ? null : performance.now(),
  );

  // Artifact refs own a modal from the first frame, including cold resolution.
  // Keeping the same component preserves focus and dismissal across that read.
  if (ref?.kind === "artifact" || resolved?.kind === "artifact") {
    return (
      <ArtifactDialog
        artifact={resolved?.kind === "artifact" ? resolved.artifact : null}
        open
        onOpenChange={guard}
        requestedRef={entry.href}
        unresolved={
          <RefDrawerState
            state={shellState === "ready" ? "missing" : shellState}
            label={entry.href ?? "This artifact"}
            onRetry={retryResolver}
          />
        }
      />
    );
  }

  if (shellState !== "ready" || !resolved) {
    return (
      <RequestedRefContext.Provider value={entry.href ?? null}>
        <Drawer open direction="right" shouldScaleBackground={false} onOpenChange={guard}>
          <RefDrawerContent
            className={UNC_REF_DRAWER_CONTENT_CLASS}
            header={<RefHeader surface="drawer" kind="link" kindLabel="Reference" />}
          >
            <RefDrawerState
              state={shellState === "ready" ? "missing" : shellState}
              label={entry.href ?? "This reference"}
              onRetry={retryResolver}
            />
          </RefDrawerContent>
        </Drawer>
      </RequestedRefContext.Provider>
    );
  }

  return (
    <RequestedRefContext.Provider value={entry.href ?? null}>
      <Drawer open direction="right" shouldScaleBackground={false} onOpenChange={guard}>
        <DrawerEntryAnimation startedAt={entryStartedAt}>
          {resolved.kind === "handoff" ? (
            <HandoffBody
              projectId={projectId ?? ""}
              taskId={resolved.taskId}
              handoffId={resolved.handoffId}
              onClose={onClose}
            />
          ) : resolved.kind === "task" || resolved.kind === "taskNumber" ? (
            <TaskBody
              target={
                resolved.kind === "task" ? { taskId: resolved.taskId } : { number: resolved.number }
              }
              projectId={projectId ?? ""}
              onClose={onClose}
            />
          ) : resolved.kind === "todo" ? (
            <TodoBody projectId={projectId ?? ""} taskId={resolved.taskId} seq={resolved.seq} />
          ) : resolved.kind === "document" || resolved.kind === "documentSeq" ? (
            <DocumentBody
              viewId={`drawer:${projectId ?? ""}-${String(entry.id)}`}
              target={
                resolved.kind === "document"
                  ? {
                      projectId,
                      documentId: resolved.documentId,
                      revisionId: resolved.revisionId,
                      actingTaskId: entry.actingTaskId,
                    }
                  : { projectId, seq: resolved.seq, actingTaskId: entry.actingTaskId }
              }
              routeProjectId={routeProjectId}
              routeTaskId={routeTaskId}
              review={
                ref?.kind === "documentRevision" && entry.reviewTask
                  ? { task: entry.reviewTask, revision: ref }
                  : undefined
              }
              onClose={onClose}
            />
          ) : resolved.kind === "plan" ? (
            <PlanBody
              projectId={projectId ?? ""}
              taskId={resolved.taskId}
              planId={resolved.planId}
              onClose={onClose}
            />
          ) : resolved.kind === "wireframe" ? (
            <WireframeBody
              projectId={projectId ?? ""}
              initialRef={resolved.ref}
              wire={resolved.wire}
              actingTaskId={
                entry.actingTaskId ?? (routeProjectId === projectId ? routeTaskId : undefined)
              }
              onClose={onClose}
            />
          ) : resolved.kind === "result" ? (
            <ResultBody
              projectId={projectId ?? ""}
              taskId={resolved.taskId}
              resultId={resolved.resultId}
              attemptId={resolved.attemptId}
              itemRef={resolved.itemRef}
              onClose={onClose}
            />
          ) : resolved.kind === "uncover" ? (
            <UncoverBody item={resolved.item} taskScope={resolved.taskScope} onClose={onClose} />
          ) : resolved.kind === "uncoverSearch" ? (
            <UncoverSearchBody search={resolved.search} taskScope={resolved.taskScope} />
          ) : (
            <ValidationRefBody
              projectId={projectId ?? ""}
              taskId={resolved.taskId}
              selection={resolved.selection}
              focusFindingRef={resolved.findingRef}
              onClose={onClose}
            />
          )}
        </DrawerEntryAnimation>
      </Drawer>
    </RequestedRefContext.Provider>
  );
}
