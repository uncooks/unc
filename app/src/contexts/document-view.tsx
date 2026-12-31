"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";

type DocumentGetOutput = inferRouterOutputs<AppRouter>["document"]["get"];

/**
 * What a mounted document editor publishes for its metadata panel.
 *
 * The panel renders in the RIGHT SIDEBAR, which `(app)/layout.tsx` mounts as a
 * SIBLING of `AppMainInset{children}` — outside the page tree, so it cannot be
 * handed the editor's query result by props. It cannot re-fetch either: every
 * `document.get` forces `pullEditableSlackCanvas`, and the sidebar only knows
 * the wire id from the route, so its `{projectId, seq}` input would be a
 * different react-query key from the editor's `{projectId, documentId}` — two
 * forced provider pulls per view, contending on one binding's pull lease.
 *
 * So the editor publishes and the panel subscribes. Half of what the panel
 * shows is editor-local state that `document.get` cannot supply anyway:
 * `providerStopped` is what turns a live binding's availability into
 * "unavailable" after the poll gives up, `activeEditableCanvas` decides whether
 * the document reads as editable or read-only.
 */
export interface DocumentViewState {
  document: DocumentGetOutput;
  accountSlug: string;
  projectSlug: string;
  actingTaskId?: string;
  /** The poll has given up; the provider binding is no longer live. */
  providerStopped: boolean;
  /** A live, editable provider Canvas is backing this document right now. */
  activeEditableCanvas: boolean;
  /** No provider binding — native update and delete are permitted. */
  nativeEditable: boolean;
  /** Version the open draft was loaded at — what a delete must CAS against. */
  baseVersion: number;
  /**
   * Delete, reload and canvas-rebuild stay OWNED by the editor and are exposed
   * as callbacks, because they reach into state the header menu and the panel
   * have no business holding: delete CASes on the draft's `baseVersion` and
   * resolves `onDeleted` differently for the page and the drawer, and reload
   * moves that draft to the latest version.
   * Promote/attach/detach touch none of that, so the actions menu and the panel
   * own those mutations outright.
   */
  /**
   * Resolves to null once the document is deleted, or to the refusal its dialog
   * shows. `stale` means `reloadLatest` has to run before another attempt.
   */
  deleteDocument: (rationale: string) => Promise<{ message: string; stale: boolean } | null>;
  deletePending: boolean;
  /**
   * Replaces the open draft with the latest saved version. Resolves to null, or
   * to the reason it could not be read.
   */
  reloadLatest: () => Promise<string | null>;
  reloadPending: boolean;
  /** The terminal mirror status, when one is offerable for a rebuild. */
  mirrorDegraded: { status: string; reason: string | null } | null;
  rebuildCanvas: () => void;
  rebuildPending: boolean;
}

interface DocumentViewContextValue {
  /** Keyed by `viewId`, so a stack of drawers does not collide with the page. */
  views: Record<string, DocumentViewState>;
  publishView: (viewId: string, state: DocumentViewState) => void;
  retractView: (viewId: string) => void;
  /**
   * Which past revision the reader is holding open, per view.
   *
   * The same shape as the task sidebar's selected agent: the sidebar row is a
   * filter over what the main column shows and selecting swaps the column.
   * Nothing held means the current revision. Selection, not navigation — reading
   * an old version of the document you have open should not cost you the page
   * you were on, or a trip back through history to resume editing.
   */
  selectedRevisions: Record<string, string>;
  selectRevision: (viewId: string, revisionId: string | null) => void;
  /**
   * Views whose editor is open. A view that is not editing reads a revision:
   * the held one, or the current one when nothing is held.
   */
  editingViews: Record<string, true>;
  setEditing: (viewId: string, editing: boolean) => void;
}

/** The route page's view id. Drawers key on their own stack entry instead. */
export const DOCUMENT_PAGE_VIEW_ID = "page";

const DocumentViewContext = createContext<DocumentViewContextValue | null>(null);

export function useDocumentViewContext(): DocumentViewContextValue | null {
  return useContext(DocumentViewContext);
}

/**
 * Whether `DocumentMetaActions` has anything to show: attaching is relative to
 * the acting task, and only a Library document can be attached. Hosts skip the
 * footer (page) or the actions block (drawer) when it has nothing.
 */
export function documentHasPanelActions(view: DocumentViewState | null): boolean {
  return view?.document.placement === "library" && view.actingTaskId !== undefined;
}

/** One published view, or null while its editor is still loading. */
export function useDocumentView(viewId: string): DocumentViewState | null {
  const context = useContext(DocumentViewContext);
  return context?.views[viewId] ?? null;
}

/**
 * The revision this view is holding open, whether its editor is open, and the
 * setters for both. Selecting a revision closes the editor; opening the editor
 * releases the held revision.
 */
export function useSelectedRevision(viewId: string): {
  selectedRevisionId: string | null;
  selectRevision: (revisionId: string | null) => void;
  editing: boolean;
  setEditing: (editing: boolean) => void;
} {
  const context = useContext(DocumentViewContext);
  const selectRevision = context?.selectRevision;
  const setEditing = context?.setEditing;
  return {
    selectedRevisionId: context?.selectedRevisions[viewId] ?? null,
    selectRevision: useCallback(
      (revisionId: string | null) => {
        selectRevision?.(viewId, revisionId);
      },
      [selectRevision, viewId],
    ),
    editing: context?.editingViews[viewId] === true,
    setEditing: useCallback(
      (editing: boolean) => {
        setEditing?.(viewId, editing);
      },
      [setEditing, viewId],
    ),
  };
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  return Object.fromEntries(Object.entries(record).filter(([entry]) => entry !== key));
}

export function DocumentViewProvider({ children }: { children: ReactNode }) {
  const [views, setViews] = useState<Record<string, DocumentViewState>>({});
  const [selectedRevisions, setSelectedRevisions] = useState<Record<string, string>>({});
  const [editingViews, setEditingViews] = useState<Record<string, true>>({});

  const selectRevision = useCallback((viewId: string, revisionId: string | null) => {
    setSelectedRevisions((current) => {
      if (revisionId === null) return withoutKey(current, viewId);
      return current[viewId] === revisionId ? current : { ...current, [viewId]: revisionId };
    });
    if (revisionId !== null) setEditingViews((current) => withoutKey(current, viewId));
  }, []);

  const setEditing = useCallback((viewId: string, editing: boolean) => {
    setEditingViews((current) => {
      if (!editing) return withoutKey(current, viewId);
      return current[viewId] ? current : { ...current, [viewId]: true };
    });
    if (editing) setSelectedRevisions((current) => withoutKey(current, viewId));
  }, []);

  const publishView = useCallback((viewId: string, state: DocumentViewState) => {
    setViews((current) => (current[viewId] === state ? current : { ...current, [viewId]: state }));
  }, []);

  const retractView = useCallback((viewId: string) => {
    setViews((current) => {
      if (!(viewId in current)) return current;
      return Object.fromEntries(Object.entries(current).filter(([key]) => key !== viewId));
    });
  }, []);

  const value = useMemo(
    () => ({
      views,
      publishView,
      retractView,
      selectedRevisions,
      selectRevision,
      editingViews,
      setEditing,
    }),
    [views, publishView, retractView, selectedRevisions, selectRevision, editingViews, setEditing],
  );

  return <DocumentViewContext.Provider value={value}>{children}</DocumentViewContext.Provider>;
}
