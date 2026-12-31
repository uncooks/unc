"use client";

import { actionSurfaceIsVisible } from "@/lib/action-surface";
import { errorDetail, errorText } from "@/lib/error-text";
import { trpcErrorCode } from "@/lib/write-outcome";
import type { inferRouterOutputs } from "@trpc/server";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, Pencil, Plus, X } from "lucide-react";
import { PendingIcon } from "@/components/ui/pending-icon";
import { useAsyncWrite } from "@/hooks/use-async-control";
import type { AsyncWriteResult } from "@/lib/async-write-queue";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { AppLoadingMark } from "@/components/app-loading-mark";
import { DocumentSkeleton } from "@/components/document-skeleton";
import {
  RefDrawerState,
  RefRefreshNotice,
  useRefQueryState,
  type RefRefreshFailure,
} from "@/components/unc-ref-state";
import { MilkdownEditor, type MilkdownComposerHandle } from "@/components/milkdown-editor";
import { ProseInput } from "@/components/prose-input";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DocumentActionsMenu } from "@/components/document-actions-menu";
import { DocumentRevisionView } from "@/components/document-revision-view";
import { DocumentSectionStrip } from "@/components/document-section-strip";
import {
  DocumentFallbackHeader,
  documentRefOfRevision,
  useDocumentHeaderSlot,
} from "@/components/document-header-slot";
import { RefHeader, RefHeaderAction } from "@/components/ref-header/ref-header";
import {
  DOCUMENT_PAGE_VIEW_ID,
  useDocumentViewContext,
  useSelectedRevision,
  type DocumentViewState,
} from "@/contexts/document-view";
import { GENERAL_DOCUMENT_KIND_NAME, normalizeDocumentBody } from "@/lib/document-markdown";
import { mergeMarkdownThreeWay, restoreUntouchedBlocks } from "@/lib/markdown-merge";
import { useEntityUrls } from "@/contexts/tenant-host";
import type { AppRouter } from "@/server/trpc/router";

type DocumentView = inferRouterOutputs<AppRouter>["document"]["get"];
type DocumentKind = DocumentView["kind"];

interface DraftDocumentView {
  id: string;
  projectId: string;
  version: number;
  title: string;
  kind: DocumentKind;
  body: string;
}

/**
 * What the open draft was loaded against: the version a native save CASes on,
 * the revision and observation a Canvas save names as its base, and the title
 * and body every merge is a three-way merge FROM. With the kind, they are also
 * what an untouched draft equals.
 */
interface EditorBase {
  version: number;
  revisionId: string;
  observationId: string | null;
  title: string;
  kind: DocumentKind;
  body: string;
}

export interface EditorProviderContinuation {
  readonly generation: number;
  readonly controller: AbortController;
  readonly kind: "poll" | "save";
}

export class StaleEditorProviderContinuationError extends Error {
  constructor() {
    super("stale_editor_provider_continuation");
    this.name = "StaleEditorProviderContinuationError";
  }
}

class CanvasUnlinkedError extends Error {
  constructor() {
    super("This document is no longer linked to a Slack Canvas. Live editing has stopped.");
    this.name = "CanvasUnlinkedError";
  }
}

/**
 * One current browser continuation. A save aborts whatever runs before it.
 * A poll or a hidden tab gives way to a running save: the save pulls first
 * and resets the draft from Slack's read-back, and aborting it would leave
 * the editor open with no answer. Only `invalidate` (unmount, authority
 * change) aborts a save.
 */
export class EditorProviderContinuationFence {
  private generation = 0;
  private active: EditorProviderContinuation | null = null;

  beginSave(): EditorProviderContinuation {
    return this.start("save");
  }

  /** `null` while a save is running. */
  beginPoll(): EditorProviderContinuation | null {
    if (this.saveRunning()) return null;
    return this.start("poll");
  }

  /** Tab hidden: aborts a poll and returns `true`; keeps a running save and returns `false`. */
  suspend(): boolean {
    if (this.saveRunning()) return false;
    this.invalidate();
    return true;
  }

  invalidate(): void {
    this.generation += 1;
    this.active?.controller.abort();
    this.active = null;
  }

  assertCurrent(continuation: EditorProviderContinuation): void {
    if (this.active !== continuation || continuation.controller.signal.aborted) {
      throw new StaleEditorProviderContinuationError();
    }
  }

  isCurrent(continuation: EditorProviderContinuation): boolean {
    return this.active === continuation && !continuation.controller.signal.aborted;
  }

  finish(continuation: EditorProviderContinuation): boolean {
    if (!this.isCurrent(continuation)) return false;
    this.active = null;
    return true;
  }

  private saveRunning(): boolean {
    return this.active?.kind === "save" && !this.active.controller.signal.aborted;
  }

  private start(kind: EditorProviderContinuation["kind"]): EditorProviderContinuation {
    this.active?.controller.abort();
    const continuation = {
      generation: ++this.generation,
      controller: new AbortController(),
      kind,
    };
    this.active = continuation;
    return continuation;
  }
}

function isStaleEditorProviderError(error: Error): boolean {
  return (
    error instanceof StaleEditorProviderContinuationError ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function waitForProviderRetry(delayMs: number, continuation: EditorProviderContinuation) {
  return new Promise<void>((resolve, reject) => {
    const signal = continuation.controller.signal;
    if (signal.aborted) {
      reject(new StaleEditorProviderContinuationError());
      return;
    }
    const timeout = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      window.clearTimeout(timeout);
      reject(new StaleEditorProviderContinuationError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface DocumentEditorDraft {
  baseVersion: number;
  title: string;
  kind: DocumentKind;
  body: string;
  rationale: string;
}

/** What the rationale field says until the author replaces it. */
export const DOCUMENT_RATIONALE_DEFAULTS = {
  create: "Initial",
  update: "User update",
} as const;

export function documentDraftFromView(document: DraftDocumentView): DocumentEditorDraft {
  return {
    baseVersion: document.version,
    title: document.title,
    kind: document.kind,
    body: document.body,
    rationale: DOCUMENT_RATIONALE_DEFAULTS.update,
  };
}

export function documentSaveInput(
  document: Pick<DraftDocumentView, "id" | "projectId">,
  draft: DocumentEditorDraft,
) {
  return {
    projectId: document.projectId,
    documentId: document.id,
    version: draft.baseVersion,
    title: draft.title.trim(),
    kind: draft.kind,
    body: draft.body,
    rationale: draft.rationale.trim(),
  };
}

export async function reloadLatestDocumentDraft<T extends DraftDocumentView>(
  selector: { projectId: string; documentId: string },
  fetchLatest: (selector: { projectId: string; documentId: string }) => Promise<T>,
): Promise<DocumentEditorDraft> {
  return documentDraftFromView(await fetchLatest(selector));
}

/**
 * The body a save sends: what the editor holds, with every block nobody
 * touched restored to its stored spelling.
 *
 * `normalized` is `base` after a round trip through the editor's own
 * parse + serialize — the spelling the editor gives text it did not change.
 * Where the edited body still matches it block for block, the stored block is
 * substituted, so a document that was opened and saved compares byte-equal and
 * a one-line edit produces a one-line patch, not a whole-document respelling.
 * An untouched body short-circuits to `base` without any block alignment.
 */
export function composeDraftBody(base: string, normalized: string, edited: string): string {
  if (edited === normalized) return base;
  return restoreUntouchedBlocks(base, normalized, edited);
}

/**
 * Merge a Slack Canvas's latest content into the open draft.
 *
 * The title is one region: both sides changing it differently is an overlap
 * that Slack wins. The body is a line-level three-way merge from the base the
 * draft was loaded against; disjoint edits from both sides land, and where
 * they collide Slack's lines are taken and the overlap is reported.
 */
export function mergeProviderDraft(
  base: Readonly<{ title: string; body: string }>,
  latest: Readonly<{ title: string; body: string }>,
  draft: Readonly<{ title: string; body: string }>,
): { title: string; body: string; overlap: boolean } {
  let overlap = false;
  const remoteTitleChanged = latest.title !== base.title;
  const localTitleChanged = draft.title !== base.title;
  const title =
    remoteTitleChanged && localTitleChanged && latest.title !== draft.title
      ? ((overlap = true), latest.title)
      : localTitleChanged
        ? draft.title
        : latest.title;
  const merged = mergeMarkdownThreeWay(base.body, latest.body, draft.body);
  if (merged.conflicts.length > 0) overlap = true;
  return { title, body: merged.body, overlap };
}

export interface DocumentEditorProps {
  /**
   * Where this editor publishes its metadata for `DocumentMetaPanel`. The route
   * page uses `DOCUMENT_PAGE_VIEW_ID`; each drawer uses its own stack key, so a
   * stack of drawers does not overwrite one another's facts.
   */
  viewId: string;
  /**
   * Open with this revision already held, for the `/revisions/<id>` route —
   * that URL is this page with a row selected, not a page of its own. Seeded
   * once; releasing the row afterwards returns to the live document without a
   * navigation, and the URL is free to be stale about it.
   */
  initialRevisionId?: string;
  projectId: string;
  accountSlug: string;
  projectSlug: string;
  documentId?: string;
  seq?: number;
  actingTaskId?: string;
  onDeleted?: () => void;
  /** After a save lands without a newer draft to keep editing (native or Canvas). */
  onSaved?: () => void;
}

/**
 * An empty document that does not exist yet.
 *
 * Shaped like `document.get`'s result so the editor is one component rather
 * than two forms, and every field that would be a LIE about an unsaved document
 * — a revision id, a result ref, a seq — is empty rather than invented. Nothing
 * reads them: `unsaved` gates the metadata panel off, there is no provider
 * binding to poll, and Save creates rather than CASes on a version.
 */
/** A member deleted this document from the Library; something still references it. */
function DocumentReleasedNotice() {
  return (
    <Alert className="mx-5 mt-3 w-auto" data-testid="document-released-notice">
      <AlertTitle>
        Deleted from the Library. Kept while a task, proposal or Result references it.
      </AlertTitle>
    </Alert>
  );
}

function draftDocumentView(projectId: string): DocumentView {
  const now = new Date();
  return {
    id: "",
    projectId,
    seq: 0,
    kind: GENERAL_DOCUMENT_KIND_NAME,
    title: "",
    version: 0,
    placement: "library",
    revision: { id: "", version: 0, contentHash: "", createdAt: now },
    sourceTask: { id: null, wire: null, title: null, deleted: false },
    backing: { kind: "native" },
    released: null,
    canvasMirror: null,
    attachment: null,
    access: { read: true, edit: true, reason: "source_task" },
    retention: { pinned: false, reasons: [] },
    resultRef: "",
    createdAt: now,
    updatedAt: now,
    task: null,
    body: "",
  };
}

function baseFromView(view: DocumentView): EditorBase {
  return {
    version: view.version,
    revisionId: view.revision.id,
    observationId: view.backing.kind === "provider" ? view.backing.observationId : null,
    title: view.title,
    kind: view.kind,
    body: view.body,
  };
}

function LoadedDocumentEditor({
  viewId,
  initialRevisionId,
  unsaved = false,
  document,
  refreshDocument,
  refreshFailure,
  accountSlug,
  projectSlug,
  onDeleted,
  onSaved,
  repoUrl,
  defaultBranch,
  actingTaskId,
}: {
  viewId: string;
  initialRevisionId?: string;
  /**
   * This document does not exist yet: `document` is an empty draft, Save calls
   * `document.create`, and nothing is written until it does.
   *
   * The same component rather than a second "new document" form, because a
   * document IS this surface — a parallel form would carry its own field set
   * and drift from this one the first time either changed.
   */
  unsaved?: boolean;
  document: DocumentView;
  /** Refresh this editor's read; resolves to what it then holds, which a failed read leaves as it was. */
  refreshDocument: () => Promise<DocumentView | undefined>;
  /** The last refresh failed, so `document` may be out of date. */
  refreshFailure: RefRefreshFailure | null;
  accountSlug: string;
  projectSlug: string;
  onDeleted?: () => void;
  onSaved?: () => void;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  actingTaskId?: string;
}) {
  const { documentPath, projectPath } = useEntityUrls();
  const router = useRouter();
  const utils = trpc.useUtils();
  const [createdDocument, setCreatedDocument] = useState<{ id: string; seq: number }>();
  const creatingDocument = unsaved && !createdDocument;
  const documentId = createdDocument?.id ?? document.id;
  const [base, setBase] = useState<EditorBase>(() => baseFromView(document));
  const headerSlot = useDocumentHeaderSlot();
  const [title, setTitle] = useState(document.title);
  const [kind, setKind] = useState<DocumentKind>(document.kind);
  const { data: kinds } = trpc.document.kinds.useQuery({ projectId: document.projectId });
  // The editor's `value` prop. It follows the editor through `onChange` so a
  // reset or a merge that sets it reaches the document (the value-swap effect
  // replaces only the blocks that differ), and it is never what a save sends:
  // `onChange` runs 200ms behind the caret, so saves read the composer.
  const [editorBody, setEditorBody] = useState(document.body);
  /** Where the editor renders the body, for the section strip. */
  const [bodyRoot, setBodyRoot] = useState<HTMLDivElement | null>(null);
  const [rationale, setRationale] = useState<string>(
    unsaved ? DOCUMENT_RATIONALE_DEFAULTS.create : DOCUMENT_RATIONALE_DEFAULTS.update,
  );
  const [conflict, setConflict] = useState<string | null>(null);
  const [syncStop, setSyncStop] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveBar = useRef<HTMLDivElement>(null);
  const failSave = (message: string) => {
    if (actionSurfaceIsVisible(saveBar.current)) setSaveError(message);
    else toast.error(message);
  };
  const [isReloading, setIsReloading] = useState(false);
  const composerRef = useRef<MilkdownComposerHandle | null>(null);
  const rationaleRef = useRef<MilkdownComposerHandle | null>(null);
  const input = useMemo(
    () => ({ projectId: document.projectId, documentId }),
    [documentId, document.projectId],
  );
  const providerBacking = document.backing.kind === "provider" ? document.backing : null;
  const editableCanvas =
    providerBacking?.provider === "slack" &&
    providerBacking.availability === "available" &&
    providerBacking.observationId !== null;
  const [providerStopped, setProviderStopped] = useState(false);
  const activeEditableCanvas = editableCanvas && !providerStopped;
  const [remoteWarning, setRemoteWarning] = useState(false);
  const [remoteOverwriteNotice, setRemoteOverwriteNotice] = useState(false);
  const draftRef = useRef({ title, kind, editorBody });
  const providerContinuationFence = useRef(new EditorProviderContinuationFence());
  const editorMounted = useRef(false);
  const [pendingProviderAuthorityKey, setPendingProviderAuthorityKey] = useState<string | null>(
    null,
  );
  useEffect(() => {
    draftRef.current = { title, kind, editorBody };
  }, [editorBody, kind, title]);
  useEffect(() => {
    const continuationFence = providerContinuationFence.current;
    editorMounted.current = true;
    return () => {
      editorMounted.current = false;
      continuationFence.invalidate();
    };
  }, []);
  const editorAuthorityKey = `${document.id}:${providerBacking?.bindingId ?? "native"}:${providerBacking?.provider ?? "native"}`;
  const providerRequestPending = pendingProviderAuthorityKey === editorAuthorityKey;
  useEffect(() => {
    const continuationFence = providerContinuationFence.current;
    continuationFence.invalidate();
    return () => {
      continuationFence.invalidate();
    };
  }, [editorAuthorityKey]);

  /**
   * The body as it stands in the editor NOW, with untouched blocks restored to
   * their stored spelling. Every save and every merge reads this; before the
   * editor mounts, the value prop is the best answer.
   */
  const draftBody = useCallback(() => {
    const composer = composerRef.current;
    if (!composer) return draftRef.current.editorBody;
    return composeDraftBody(base.body, composer.roundTrip(base.body), composer.getMarkdown());
  }, [base.body]);

  const applyDraft = (draft: DocumentEditorDraft) => {
    setTitle(draft.title);
    setKind(draft.kind);
    setEditorBody(draft.body);
    setBase((current) => ({
      ...current,
      version: draft.baseVersion,
      title: draft.title,
      kind: draft.kind,
      body: draft.body,
    }));
    setRationale(draft.rationale);
    setConflict(null);
  };

  const update = trpc.document.update.useMutation({
    onMutate: () => {
      setSaveError(null);
    },
    onSuccess: async (saved, submitted) => {
      setSyncStop(null);
      // Revisions too: the metadata panel lists them from its own query, and
      // a save is exactly what adds one.
      const [refreshed] = await Promise.all([
        refreshDocument(),
        utils.document.list.invalidate({ projectId: document.projectId }),
        utils.document.groupCounts.invalidate({ projectId: document.projectId }),
        utils.document.revisions.invalidate(input),
      ]);
      const unchanged =
        draftRef.current.title.trim() === submitted.title &&
        draftRef.current.kind === submitted.kind &&
        draftBody() === submitted.body &&
        (rationaleRef.current?.getMarkdown() ?? rationale).trim() === submitted.rationale;
      if (unchanged) {
        applyDraft(documentDraftFromView(saved));
        if (createdDocument)
          router.replace(documentPath(accountSlug, projectSlug, createdDocument.seq));
        // View mode renders the fetched document. While that read still holds
        // an older version, the saved text stays on screen here.
        else if ((refreshed?.version ?? 0) >= saved.version) setEditing(false);
        onSaved?.();
      } else {
        setBase((current) => ({
          ...current,
          version: saved.version,
          title: saved.title,
          kind: saved.kind,
          body: saved.body,
        }));
        setConflict(null);
      }
    },
    onError: (error) => {
      if (error.data?.code === "CONFLICT") {
        const message =
          "This document changed after you opened it. Reload the latest version before saving again.";
        if (actionSurfaceIsVisible(saveBar.current)) setConflict(message);
        else toast.error(message);
      } else failSave(error.message);
    },
  });
  const create = trpc.document.create.useMutation({
    onMutate: () => {
      setSaveError(null);
    },
    onSuccess: async (created, submitted) => {
      setSyncStop(null);
      setCreatedDocument({ id: created.id, seq: created.seq });
      setBase({
        version: created.version,
        revisionId: created.revisionId,
        observationId: null,
        title: submitted.title,
        kind: submitted.kind,
        body: normalizeDocumentBody(submitted.body ?? ""),
      });
      await Promise.all([
        utils.document.list.invalidate({ projectId: document.projectId }),
        utils.document.groupCounts.invalidate({ projectId: document.projectId }),
      ]);
      toast.success("Document created");
      const unchanged =
        draftRef.current.title.trim() === submitted.title &&
        draftRef.current.kind === submitted.kind &&
        (composerRef.current?.getMarkdown() ?? draftRef.current.editorBody) ===
          (submitted.body ?? "") &&
        (rationaleRef.current?.getMarkdown() ?? rationale).trim() === submitted.rationale;
      // Keep the editor on the new route while it holds a newer draft. Save
      // and Cancel both target the persisted document.
      if (unchanged) router.replace(documentPath(accountSlug, projectSlug, created.seq));
    },
    onError: (error) => {
      failSave(error.message);
    },
  });
  // Delete's mutation lives here while its menu item is in
  // `DocumentActionsMenu`: it CASes on `deleteVersion`, or on the later one its
  // dialog has read. The menu calls it through the published
  // view, and its dialog shows every refusal.
  const remove = trpc.document.delete.useMutation({
    onSuccess: async (result) => {
      await Promise.all([
        utils.document.list.invalidate({ projectId: document.projectId }),
        utils.document.groupCounts.invalidate({ projectId: document.projectId }),
        utils.document.listAttachable.invalidate(),
        utils.document.get.invalidate({ projectId: document.projectId, documentId: document.id }),
      ]);
      toast.success(result.released ? "Document removed from the Library" : "Document deleted");
      if (onDeleted) onDeleted();
      else router.replace(projectPath(accountSlug, projectSlug));
    },
  });

  const reloadLatest = async (): Promise<string | null> => {
    setIsReloading(true);
    try {
      // Read outside the query cache: the control that asked reports the failure.
      const draft = await reloadLatestDocumentDraft(input, (selector) =>
        utils.client.document.get.query(selector),
      );
      applyDraft(draft);
      // By project: a drawer opened from a link reads the document by number.
      await utils.document.get.invalidate({ projectId: document.projectId });
      router.refresh();
      return null;
    } catch (error) {
      return errorText(error, "Could not reload the document");
    } finally {
      setIsReloading(false);
    }
  };

  // A degraded canvas mirror is otherwise a dead end: the failure is announced
  // in a Slack thread, the status is terminal, and nothing in the product could
  // clear it. `quarantined` is the one that matters — it also stops every later
  // sweep before it can recover itself.
  //
  // Listed explicitly rather than "anything but active/provisioning".
  // `ambiguous_create` must NOT be offered: its whole point is that a canvas may
  // exist which we cannot name, so `state.canvasId` is unset, and rebuilding
  // would delete nothing and provision a SECOND canvas — the duplicate the
  // status exists to prevent. `cleanup_unavailable` just cycles back to itself.
  const mirror = document.canvasMirror;
  const nativeEditable = providerBacking === null;
  const contentEditable = nativeEditable || activeEditableCanvas;
  const mirrorDegraded =
    mirror != null &&
    (mirror.status === "quarantined" ||
      mirror.status === "overflow" ||
      mirror.status === "capability_unavailable")
      ? mirror
      : null;
  const remirror = trpc.document.remirrorCanvas.useMutation({
    onSuccess: async () => {
      await utils.document.get.invalidate(input);
      toast.success("Rebuilding the Slack canvas");
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });

  const { selectedRevisionId, selectRevision, editing, setEditing } = useSelectedRevision(viewId);
  // An unsaved document has no revision to read, so it is always the editor.
  const editMode = unsaved || editing;
  const shownRevisionId = selectedRevisionId ?? document.revision.id;
  const showsCurrent = shownRevisionId === document.revision.id;
  // Picking a revision unmounts the fields with up to 200ms of typing they have
  // not reported. A layout effect runs while they can still be read. Save and
  // Cancel select no revision: they have already set the draft they leave.
  useLayoutEffect(() => {
    if (editMode || selectedRevisionId === null || !composerRef.current) return;
    // Read here, not in an updater: updaters run at the next render, too late.
    const typedRationale = rationaleRef.current?.getMarkdown();
    setEditorBody(draftBody());
    if (typedRationale !== undefined) setRationale(typedRationale);
  }, [editMode, selectedRevisionId, draftBody]);
  // For the reading view, where no field is mounted ahead of this state.
  const draftUntouched =
    title === base.title &&
    kind === base.kind &&
    editorBody === base.body &&
    rationale === DOCUMENT_RATIONALE_DEFAULTS.update;
  // Delete names the version the reader has seen: the live document in the
  // reading view, otherwise the one the draft was loaded at.
  const deleteVersion =
    !editMode && showsCurrent && draftUntouched ? document.version : base.version;

  // Publish for `DocumentMetaPanel`, which renders in the right sidebar — a
  // sibling of the page tree, so it cannot be reached by props, and must not
  // re-fetch (a second `document.get` forces a second Slack Canvas pull).
  //
  // The published object must be REFERENTIALLY STABLE while nothing meaningful
  // changed, because publishing sets state in a provider that re-renders this
  // subtree: a new object every render is an infinite loop, not just churn.
  //
  // That is why the action callbacks read a ref instead of closing over the
  // mutations. tRPC returns a NEW mutation object on every render, so any
  // callback depending on one is itself new every render — which is exactly the
  // loop above. The ref carries the live values; the callbacks are made once.
  const actionsRef = useRef({ remove, remirror, input, deleteVersion, document });
  useEffect(() => {
    actionsRef.current = { remove, remirror, input, deleteVersion, document };
  });
  const deleteDocument = useCallback(async (deleteRationale: string, readVersion?: number) => {
    const current = actionsRef.current;
    try {
      await current.remove.mutateAsync({
        projectId: current.document.projectId,
        documentId: current.document.id,
        version: readVersion ?? current.deleteVersion,
        rationale: deleteRationale,
      });
      return null;
    } catch (error) {
      if (trpcErrorCode(error) === "CONFLICT")
        return {
          message:
            "This document changed after you opened it. Reload the latest version before deleting it.",
          stale: true,
        };
      return { message: errorText(error, "Could not delete the document"), stale: false };
    }
  }, []);
  const rebuildCanvas = useCallback(() => {
    const current = actionsRef.current;
    current.remirror.mutate(current.input);
  }, []);
  const publishedView = useMemo<DocumentViewState>(
    () => ({
      document,
      accountSlug,
      projectSlug,
      actingTaskId,
      providerStopped,
      activeEditableCanvas,
      nativeEditable,
      deleteDocument,
      deletePending: remove.isPending,
      mirrorDegraded,
      rebuildCanvas,
      rebuildPending: remirror.isPending,
    }),
    [
      document,
      accountSlug,
      projectSlug,
      actingTaskId,
      providerStopped,
      activeEditableCanvas,
      nativeEditable,
      deleteDocument,
      remove.isPending,
      mirrorDegraded,
      rebuildCanvas,
      remirror.isPending,
    ],
  );
  // The revision a comment pinned, with the body it was read at. A live write
  // moves `document` on; the pinned snapshot keeps the commented body in place
  // without a refetch that would unmount the comments.
  const [pinned, setPinned] = useState<{ id: string; snapshot: DocumentView } | null>(null);
  // One-shot: the route seeds the selection, then the row owns it. Re-applying
  // would make releasing the row impossible while the URL still names it.
  //
  // In an effect, not during render: `selectRevision` writes to the PROVIDER's
  // state, and React refuses a setState aimed at another component mid-render.
  // The one-shot guard is a ref rather than state so seeding costs no extra
  // render of its own.
  const seededRevision = useRef<string | null>(null);
  useEffect(() => {
    if (initialRevisionId === undefined) return;
    if (seededRevision.current === initialRevisionId) return;
    seededRevision.current = initialRevisionId;
    selectRevision(initialRevisionId);
  }, [initialRevisionId, selectRevision]);
  const documentViews = useDocumentViewContext();
  const publishView = documentViews?.publishView;
  const retractView = documentViews?.retractView;
  // Nothing to publish for a document that does not exist: placement,
  // revisions, retention and access are facts about a saved document, and the
  // panel would otherwise show a rail of zeroes beside an empty draft.
  useEffect(() => {
    if (unsaved) return;
    publishView?.(viewId, publishedView);
  }, [unsaved, publishView, viewId, publishedView]);
  // Drop both the published facts AND any held revision when this editor goes
  // away. It is keyed by document id, so "goes away" includes navigating from
  // one document to another — and a revision id belongs to the document it came
  // from. Left behind, the next document opens asking for a revision that is not
  // its own, which resolves to nothing and renders as "not found".
  useEffect(
    () => () => {
      retractView?.(viewId);
      selectRevision(null);
      setEditing(false);
    },
    [retractView, viewId, selectRevision, setEditing],
  );

  const resetDraft = (source: DocumentView = document) => {
    applyDraft(documentDraftFromView(source));
    setBase(baseFromView(source));
  };
  /** Drop the draft for the newest version held: a save whose refresh failed is ahead of `document`. */
  const discardDraft = () => {
    if (base.version > document.version) {
      applyDraft({
        baseVersion: base.version,
        title: base.title,
        kind: base.kind,
        body: base.body,
        rationale: DOCUMENT_RATIONALE_DEFAULTS.update,
      });
    } else resetDraft();
  };

  const beginProviderSave = useCallback(() => {
    const continuation = providerContinuationFence.current.beginSave();
    setPendingProviderAuthorityKey(editorAuthorityKey);
    return continuation;
  }, [editorAuthorityKey]);

  /** `null` while a save runs: the save pulls first, so the poll has nothing to add. */
  const beginProviderPoll = useCallback(() => {
    const continuation = providerContinuationFence.current.beginPoll();
    if (continuation) setPendingProviderAuthorityKey(editorAuthorityKey);
    return continuation;
  }, [editorAuthorityKey]);

  const finishProviderContinuation = useCallback(
    (continuation: EditorProviderContinuation) => {
      if (providerContinuationFence.current.finish(continuation) && editorMounted.current) {
        setPendingProviderAuthorityKey((current) =>
          current === editorAuthorityKey ? null : current,
        );
      }
    },
    [editorAuthorityKey],
  );

  const syncProvider = useCallback(
    async (continuation: EditorProviderContinuation) => {
      providerContinuationFence.current.assertCurrent(continuation);
      if (!activeEditableCanvas)
        return {
          title: draftRef.current.title,
          body: draftBody(),
          revisionId: base.revisionId,
          observationId: base.observationId,
        };
      const pulled = await utils.client.document.providerPull.mutate(input, {
        signal: continuation.controller.signal,
      });
      providerContinuationFence.current.assertCurrent(continuation);
      if (pulled.kind === "not_provider_backed") {
        const error = new CanvasUnlinkedError();
        setSyncStop(error.message);
        setProviderStopped(true);
        throw error;
      }
      if (
        pulled.kind !== "content_changed" &&
        (pulled.kind === "busy" || pulled.documentRevisionId === base.revisionId)
      ) {
        const observationId =
          pulled.kind === "unchanged" || pulled.kind === "identity_changed"
            ? pulled.observationId
            : base.observationId;
        if (observationId !== null) {
          setBase((current) => ({ ...current, observationId }));
        }
        return {
          title: draftRef.current.title,
          body: draftBody(),
          revisionId: base.revisionId,
          observationId,
        };
      }
      const latest = await utils.client.document.get.query(input, {
        signal: continuation.controller.signal,
      });
      providerContinuationFence.current.assertCurrent(continuation);
      const merged = mergeProviderDraft(base, latest, {
        title: draftRef.current.title,
        body: draftBody(),
      });
      utils.document.get.setData(input, latest);
      const nextBase = baseFromView(latest);
      setTitle(merged.title);
      // The value-swap effect replaces only the blocks that differ, so a caret
      // outside the remote change stays exactly where it was.
      setEditorBody(merged.body);
      setBase(nextBase);
      setRemoteWarning(true);
      if (merged.overlap) setRemoteOverwriteNotice(true);
      return {
        title: merged.title,
        body: merged.body,
        revisionId: nextBase.revisionId,
        observationId: nextBase.observationId,
      };
    },
    [
      activeEditableCanvas,
      base,
      draftBody,
      input,
      utils.client.document.get,
      utils.client.document.providerPull,
      utils.document.get,
    ],
  );
  // The polling effect below reads `syncProvider` through a ref. Every pull
  // updates `base`, which gives `syncProvider` a new identity; an effect that
  // re-subscribed on it would tear the fence down on each pull, and that
  // teardown aborts whatever continuation is in flight — a save's mutation
  // included.
  const syncProviderRef = useRef(syncProvider);
  useEffect(() => {
    syncProviderRef.current = syncProvider;
  }, [syncProvider]);

  useEffect(() => {
    if (!activeEditableCanvas) return;
    const continuationFence = providerContinuationFence.current;
    const pullWhenVisible = () => {
      if (globalThis.document.visibilityState !== "visible") {
        if (continuationFence.suspend() && editorMounted.current) {
          setPendingProviderAuthorityKey((current) =>
            current === editorAuthorityKey ? null : current,
          );
        }
        return;
      }
      const continuation = beginProviderPoll();
      if (!continuation) return;
      void syncProviderRef
        .current(continuation)
        .catch((error) => {
          if (
            error instanceof CanvasUnlinkedError ||
            (error instanceof Error && isStaleEditorProviderError(error))
          )
            return;
          if (error instanceof Error && error.message.includes("provider_pull_busy")) return;
          if (providerContinuationFence.current.isCurrent(continuation)) {
            setProviderStopped(true);
            setSyncStop(
              `Slack Canvas sync failed: ${errorDetail(error)}. Live editing has stopped.`,
            );
          }
        })
        .finally(() => {
          finishProviderContinuation(continuation);
        });
    };
    const invalidateHiddenContinuation = () => {
      if (globalThis.document.visibilityState === "visible") {
        pullWhenVisible();
      } else if (continuationFence.suspend() && editorMounted.current) {
        setPendingProviderAuthorityKey((current) =>
          current === editorAuthorityKey ? null : current,
        );
      }
    };
    const interval = window.setInterval(pullWhenVisible, 10_000);
    window.addEventListener("focus", pullWhenVisible);
    globalThis.document.addEventListener("visibilitychange", invalidateHiddenContinuation);
    return () => {
      continuationFence.invalidate();
      window.clearInterval(interval);
      window.removeEventListener("focus", pullWhenVisible);
      globalThis.document.removeEventListener("visibilitychange", invalidateHiddenContinuation);
    };
  }, [activeEditableCanvas, beginProviderPoll, editorAuthorityKey, finishProviderContinuation]);

  // `rationale` trails the field by Milkdown's 200ms change debounce; a save
  // reads the field itself.
  const currentRationale = () => rationaleRef.current?.getMarkdown() ?? rationale;
  const nativeWrite = useAsyncWrite({
    key: `${documentId}:native-save`,
    write: update.mutateAsync,
  });
  const providerWrite = useAsyncWrite({
    key: `${document.id}:canvas-save`,
    write: () => Promise.resolve(),
  });
  const editorState =
    unsaved && create.isPending
      ? "saving"
      : activeEditableCanvas
        ? providerWrite.state
        : nativeWrite.state;
  const editorAsync = { "data-async": editorState };
  const currentProviderDraft = (proposed: { title: string; body: string }) => {
    const composer = composerRef.current;
    return {
      title: draftRef.current.title.trim(),
      body: composer
        ? composeDraftBody(proposed.body, composer.roundTrip(proposed.body), composer.getMarkdown())
        : draftRef.current.editorBody,
    };
  };
  const saveProvider = async (): Promise<AsyncWriteResult> => {
    if (!base.observationId) return { ok: false };
    const typedRationale = currentRationale();
    const continuation = beginProviderSave();
    setSaveError(null);
    try {
      const commandId = `canvas-editor:${crypto.randomUUID()}`;
      const merged = await syncProvider(continuation);
      providerContinuationFence.current.assertCurrent(continuation);
      if (merged.observationId === null) {
        failSave("Slack Canvas is unavailable. Live editing has stopped.");
        return { ok: false };
      }
      const request = {
        projectId: document.projectId,
        documentId: document.id,
        revisionId: merged.revisionId,
        observationId: merged.observationId,
        commandId,
        title: merged.title.trim(),
        body: merged.body,
        rationale: typedRationale.trim(),
      };
      let result: Awaited<ReturnType<typeof utils.client.document.providerUpdate.mutate>> | null =
        null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          result = await utils.client.document.providerUpdate.mutate(request, {
            signal: continuation.controller.signal,
          });
          providerContinuationFence.current.assertCurrent(continuation);
          break;
        } catch (error) {
          if (
            attempt < 4 &&
            error instanceof Error &&
            error.message.includes("provider_pull_busy")
          ) {
            await waitForProviderRetry(75, continuation);
            providerContinuationFence.current.assertCurrent(continuation);
            continue;
          }
          throw error;
        }
      }
      if (result === null) throw new Error("provider_pull_busy");
      if (result.kind !== "saved") {
        await utils.document.get.invalidate(input);
        providerContinuationFence.current.assertCurrent(continuation);
        if (result.kind === "conflict") {
          // The server raced a Slack edit: the same merge a poll runs, over the
          // base, Slack's latest and the proposal the server saw.
          const current = currentProviderDraft(result.proposed);
          const mergedSubmission = mergeProviderDraft(
            result.base,
            result.slackLatest,
            result.proposed,
          );
          // Overlay edits made after dispatch onto the merged submission. When
          // those edits overlap, keep that newer typing for the user's retry.
          const reconciled = mergeProviderDraft(result.proposed, current, mergedSubmission);
          setRemoteOverwriteNotice(mergedSubmission.overlap && !reconciled.overlap);
          setTitle(reconciled.title);
          setEditorBody(reconciled.body);
          setBase((current) => ({
            ...current,
            revisionId: result.latestRevisionId,
            observationId: result.latestObservationId,
            title: result.slackLatest.title,
            body: result.slackLatest.body,
          }));
        } else {
          failSave(
            "Slack may have accepted part of this save. Latest Canvas content was loaded before any retry.",
          );
        }
        return { ok: false };
      }
      const latest = await utils.client.document.get.query(input, {
        signal: continuation.controller.signal,
      });
      providerContinuationFence.current.assertCurrent(continuation);
      utils.document.get.setData(input, latest);
      void utils.document.revisions.invalidate(input);
      const current = currentProviderDraft(request);
      const unchanged =
        current.title === request.title &&
        current.body === request.body &&
        currentRationale().trim() === request.rationale;
      if (unchanged) {
        resetDraft(latest);
        setEditing(false);
        setRemoteOverwriteNotice(false);
        onSaved?.();
      } else {
        const rebased = mergeProviderDraft(request, current, latest);
        setBase(baseFromView(latest));
        setTitle(rebased.title);
        setEditorBody(rebased.body);
        setRemoteOverwriteNotice(false);
      }
      setRemoteWarning(false);
      setSyncStop(null);
      return { ok: true };
    } catch (error) {
      if (
        error instanceof CanvasUnlinkedError ||
        (error instanceof Error && isStaleEditorProviderError(error))
      )
        return { ok: false };
      if (!providerContinuationFence.current.isCurrent(continuation)) return { ok: false };
      const message = errorText(error, "Canvas save failed");
      if (/unavailable|authority|binding|revoked|disabled|health/i.test(message)) {
        setProviderStopped(true);
      }
      failSave(message);
      return { ok: false };
    } finally {
      finishProviderContinuation(continuation);
    }
  };

  const titleAndRationale = (typed: string) => title.trim() !== "" && typed.trim() !== "";
  const canCreate = (typed: string) => !create.isPending && titleAndRationale(typed);
  const canSaveNative = (typed: string) =>
    !create.isPending && nativeWrite.state !== "saving" && titleAndRationale(typed);
  const canSaveProvider = (typed: string) =>
    !providerRequestPending && titleAndRationale(typed) && base.observationId !== null;
  const createDocument = () => {
    create.mutate({
      projectId: document.projectId,
      placement: "library",
      title: title.trim(),
      kind,
      // The editor's markdown as it stands: there is no stored
      // spelling to restore yet, so the server normalizes it.
      body: composerRef.current?.getMarkdown() ?? editorBody,
      rationale: currentRationale().trim(),
    });
  };
  const saveNative = () => {
    const request = documentSaveInput(
      { id: documentId, projectId: document.projectId },
      {
        baseVersion: base.version,
        title,
        kind,
        body: draftBody(),
        rationale: currentRationale(),
      },
    );
    void nativeWrite.track(
      update.mutateAsync(request).then(
        () => ({ ok: true }),
        () => ({ ok: false }),
      ),
    );
  };
  // Cmd/Ctrl+Enter in the body runs the Save button the footer shows, and
  // does nothing while that button is disabled.
  const saveFromKeyboard = () => {
    const typed = currentRationale();
    if (creatingDocument) {
      if (canCreate(typed)) createDocument();
    } else if (nativeEditable) {
      if (canSaveNative(typed)) saveNative();
    } else if (activeEditableCanvas && canSaveProvider(typed)) {
      void providerWrite.track(saveProvider());
    }
  };

  // Outside edit mode the column reads a revision: the one held in the panel,
  // or the current one. The editor component stays mounted, so the draft and
  // the Canvas poll survive a trip through the revisions and back to Edit.
  const startEditing = () => {
    // A clean native draft follows the live document, so Edit opens on the
    // revision the reader just saw. A dirty one is kept; a stale base then
    // surfaces as the conflict on Save.
    if (nativeEditable && draftUntouched) discardDraft();
    setEditing(true);
  };
  const syncNotice = syncStop ? (
    <Alert
      variant="destructive"
      className="shrink-0 wrap-anywhere"
      data-testid="document-canvas-sync-stop"
    >
      <AlertDescription>{syncStop}</AlertDescription>
    </Alert>
  ) : null;
  if (!editMode) {
    const snapshot = showsCurrent
      ? document
      : pinned?.id === shownRevisionId
        ? pinned.snapshot
        : undefined;
    return (
      <DocumentRevisionView
        key={shownRevisionId}
        projectId={document.projectId}
        documentId={document.id}
        revisionId={shownRevisionId}
        actingTaskId={actingTaskId}
        snapshot={snapshot}
        current={showsCurrent}
        notice={
          syncNotice || document.released || refreshFailure ? (
            <>
              {refreshFailure ? (
                <RefRefreshNotice
                  className="border-b border-line px-5 py-2"
                  data-testid="document-refresh-error"
                  failure={refreshFailure}
                />
              ) : null}
              {document.released ? <DocumentReleasedNotice /> : null}
              {syncNotice ? <div className="mx-5 mt-3 shrink-0">{syncNotice}</div> : null}
            </>
          ) : undefined
        }
        onFirstComment={
          showsCurrent
            ? () => {
                setPinned({ id: document.revision.id, snapshot: document });
                selectRevision(document.revision.id);
              }
            : undefined
        }
        action={
          <>
            {contentEditable ? (
              headerSlot ? (
                <RefHeaderAction
                  label="Edit"
                  icon={<Pencil className="size-3.5" aria-hidden="true" />}
                  labelled
                  data-testid="document-edit"
                  onClick={startEditing}
                />
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost shrink-0"
                  data-testid="document-edit"
                  onClick={startEditing}
                >
                  Edit
                </button>
              )
            ) : null}
            <DocumentActionsMenu viewId={viewId} />
          </>
        }
      />
    );
  }

  // The title field and kind select, shared by the page header and the drawer's.
  const titleField = (
    <input
      type="text"
      aria-label="Document title"
      placeholder="Untitled document"
      className="w-full min-w-0 flex-1 border-0 bg-transparent p-0 text-16 font-semibold text-t1 outline-none placeholder:font-normal placeholder:text-t3"
      value={title}
      {...editorAsync}
      disabled={!contentEditable}
      onChange={(event) => {
        setTitle(event.target.value);
      }}
    />
  );
  // The option set is the project's own vocabulary, so it arrives after the
  // first render. Until it does the select still offers the kind it is
  // currently showing — a controlled `<select>` whose value matches no option
  // renders blank, and its DOM value diverges from React's. Its ENABLED state
  // deliberately does not wait on that query: flipping `disabled` when the
  // list lands is a second, asynchronous repaint of the header, and the only
  // thing it would prevent is choosing the value already selected.
  const kindSelect = (
    <select
      aria-label="Document kind"
      className="field async-border w-36 shrink-0"
      value={kind}
      {...editorAsync}
      disabled={!nativeEditable}
      onChange={(event) => {
        setKind(event.target.value);
      }}
    >
      {(kinds ?? [{ id: kind, name: kind }]).map((value) => (
        <option key={value.id} value={value.name}>
          {value.name}
        </option>
      ))}
    </select>
  );

  return (
    <article className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="document-editor">
      {/* The heading IS the title field, the way the task header's is: one
          line that reads as the document's name and edits in place, with the
          kind beside it. Every identity, revision, access, retention and
          provider fact lives in `DocumentMetaPanel`, so the reading column
          holds the document rather than a record of it. */}
      {headerSlot ? (
        <>
          <RefHeader
            surface="drawer"
            kind="document"
            kindLabel="Document"
            // The field is the visible title; the saved name is the drawer's.
            accessibleTitle={document.title || "Document"}
            title={titleField}
            badges={kindSelect}
            refValue={documentRefOfRevision(document.resultRef)}
            actions={<DocumentActionsMenu viewId={viewId} />}
          >
            {/* The draft's sections, standing on the header's bottom rule. */}
            <DocumentSectionStrip content={bodyRoot} className="absolute bottom-0 left-4" />
          </RefHeader>
          {headerSlot.belowHeader}
        </>
      ) : (
        <header className="relative flex items-center gap-2 border-b border-line px-5 py-4">
          <h1 className="flex min-w-0 flex-1 items-center text-16 font-semibold text-t1">
            {/* `min-w-0` is load-bearing: an `<input>`'s intrinsic size floors
                its flex basis, so a long title would push the controls out of
                the column instead of scrolling inside the field. */}
            {titleField}
          </h1>
          {kindSelect}
          <DocumentActionsMenu viewId={viewId} />
          {/* The draft's sections, standing on the divider under the title. */}
          <DocumentSectionStrip content={bodyRoot} className="absolute bottom-0 left-4" />
        </header>
      )}

      {document.released ? <DocumentReleasedNotice /> : null}

      {/* Provider facts, the canvas-mirror rebuild control and the revision
            history all live in `DocumentMetaPanel`. What stays here is the
            editing conversation, which the notices above the Save row carry. */}
      {/* `overflow-anchor: none` is load-bearing. A Canvas merge replaces the
            changed blocks of the ProseMirror document, so their heights
            re-measure — and Chrome's scroll anchoring answers that by moving
            `scrollTop` to keep the anchor node it picked visually still, which
            scrolled this column 250px out from under the caret. Anchoring is
            usually the thing that PREVENTS jumps; here the content it anchors to
            is what changed, so it is the cause. Turning it off keeps the reader
            where they were, which is the whole point of merging in place. */}
      <div
        data-testid="document-editor-body"
        className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto [overflow-anchor:none] px-5 py-5"
      >
        {/* One editor over the whole body. The surface is the memory
              editor's: the same border, radius and ground, growing with the
              document so the column above stays the only scroller. */}
        <div
          ref={setBodyRoot}
          data-testid="document-body"
          {...editorAsync}
          className="async-delegate relative flex min-w-0 flex-col"
        >
          <MilkdownEditor
            editable={contentEditable}
            enableMentions
            className="async-target min-h-[40vh] rounded-[var(--radius-8)] border border-[var(--line)] bg-[var(--content)] p-3 text-sm"
            placeholder="Write the document in Markdown"
            ariaLabel="Document body"
            value={editorBody}
            onChange={setEditorBody}
            projectId={document.projectId}
            taskId={document.task?.id}
            onMetaEnter={saveFromKeyboard}
            repoUrl={repoUrl}
            defaultBranch={defaultBranch}
            composerRef={composerRef}
          />
        </div>
      </div>
      {/* Between the scroller and the Save row: a notice arriving while someone
          types takes its height from the end of the scroller, so it neither
          covers the text nor moves the line being edited. */}
      {conflict || remoteWarning || remoteOverwriteNotice || syncNotice || refreshFailure ? (
        <div className="flex shrink-0 flex-col gap-2 px-5 py-2">
          {refreshFailure ? (
            <RefRefreshNotice data-testid="document-refresh-error" failure={refreshFailure} />
          ) : null}
          {conflict ? (
            <Alert
              variant="destructive"
              className="shrink-0 wrap-anywhere"
              data-testid="document-conflict"
            >
              <AlertTitle>Version conflict</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center gap-2">
                <span>{conflict}</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isReloading}
                  onClick={() => {
                    void reloadLatest().then((refusal) => {
                      if (refusal !== null) toast.error(refusal);
                    });
                  }}
                >
                  Reload latest
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {remoteWarning ? (
            <Alert className="shrink-0" data-testid="document-canvas-remote-warning">
              <AlertTitle>Someone is editing this Canvas in Slack.</AlertTitle>
            </Alert>
          ) : null}
          {remoteOverwriteNotice ? (
            <Alert variant="destructive" className="shrink-0" data-testid="document-canvas-overlap">
              <AlertTitle>
                Canvas changed in Slack. Slack&apos;s latest content was loaded and overlapping
                local changes were discarded.
              </AlertTitle>
            </Alert>
          ) : null}
          {syncNotice}
        </div>
      ) : null}
      {saveError ? (
        <p
          role="alert"
          className="shrink-0 px-5 pt-2 text-13 text-[var(--tone-error)]"
          data-testid="document-save-refusal"
        >
          {saveError}
        </p>
      ) : null}
      {/* The draft's submit row, fixed under the scroller where the comment
          bar sits in view mode: a long document never pushes Save off-screen.
          The rationale goes to the audit log with the revision. It opens on a
          default — "Initial" for the first revision, "User update" after — so a
          save never stalls on the field, and the author replaces it when the
          change deserves a reason of its own. Promote and Delete are in the
          header's `DocumentActionsMenu`. */}
      <div ref={saveBar} className="comment-bar px-5" data-testid="document-save-bar">
        <div className="comment-bar-note async-delegate" {...editorAsync}>
          <ProseInput
            ariaLabel="Save rationale"
            placeholder="Explain why this document is changing"
            required
            projectId={document.projectId}
            taskId={document.task?.id}
            repoUrl={repoUrl}
            defaultBranch={defaultBranch}
            value={rationale}
            disabled={!contentEditable}
            onChange={setRationale}
            composerRef={rationaleRef}
            onSubmit={saveFromKeyboard}
            variant="bare"
            className="comment-surface-note-field async-target min-w-0"
            editorClassName="comment-surface-note-input text-base md:text-14"
          />
        </div>
        <div className="comment-bar-actions">
          {nativeEditable ? (
            <button
              type="button"
              className="btn btn-ghost h-8"
              disabled={nativeWrite.state === "saving" || create.isPending}
              onClick={() => {
                setSaveError(null);
                // An unsaved draft has nothing to reset to; leaving is the cancel.
                if (createdDocument)
                  router.replace(documentPath(accountSlug, projectSlug, createdDocument.seq));
                else if (unsaved) router.replace(projectPath(accountSlug, projectSlug));
                else {
                  discardDraft();
                  setEditing(false);
                }
              }}
            >
              <X className="size-4" />
              Cancel
            </button>
          ) : null}
          {activeEditableCanvas ? (
            <button
              type="button"
              className="btn btn-ghost h-8"
              disabled={providerRequestPending}
              onClick={() => {
                // Back to the Canvas as last pulled, not to the document as
                // opened: the base moved with every merge since.
                setTitle(base.title);
                setEditorBody(base.body);
                setRationale(DOCUMENT_RATIONALE_DEFAULTS.update);
                setEditing(false);
              }}
            >
              <X className="size-4" />
              Cancel
            </button>
          ) : null}
          {creatingDocument ? (
            <button
              type="button"
              className="btn btn-primary h-8"
              data-testid="document-create-save"
              disabled={!canCreate(rationale)}
              onClick={createDocument}
            >
              <PendingIcon pending={create.isPending} icon={Plus} />
              Create
            </button>
          ) : nativeEditable ? (
            <button
              type="button"
              className="btn btn-primary h-8"
              disabled={!canSaveNative(rationale)}
              onClick={saveNative}
            >
              <PendingIcon pending={nativeWrite.state === "saving"} icon={Check} />
              Save
            </button>
          ) : null}
          {activeEditableCanvas ? (
            <button
              type="button"
              className="btn btn-primary h-8"
              disabled={!canSaveProvider(rationale)}
              onClick={() => {
                void providerWrite.track(saveProvider());
              }}
            >
              <PendingIcon pending={providerWrite.state === "saving"} icon={Check} />
              Save to Canvas
            </button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

export function DocumentEditor(props: DocumentEditorProps) {
  const headerSlot = useDocumentHeaderSlot();
  const selector =
    props.documentId !== undefined
      ? {
          projectId: props.projectId,
          documentId: props.documentId,
          ...(props.actingTaskId ? { actingTaskId: props.actingTaskId } : {}),
        }
      : {
          projectId: props.projectId,
          seq: props.seq ?? 0,
          ...(props.actingTaskId ? { actingTaskId: props.actingTaskId } : {}),
        };
  const {
    data: document,
    isLoading,
    isFetching,
    error,
    refetch,
  } = trpc.document.get.useQuery(selector, {
    enabled: props.documentId !== undefined || props.seq !== undefined,
    // A document that is not there will not be there on the fourth ask. Left to
    // the default the drawer spends React Query's whole backoff on a spinner
    // before admitting the row is gone.
    retry: (failureCount, queryError) => queryError.data?.code !== "NOT_FOUND" && failureCount < 3,
  });
  const utils = trpc.useUtils();
  // A failed refresh of a loaded document keeps the editor, with its draft and
  // dialogs. The read replaces it only when there is nothing loaded to keep, or
  // when the server refused this reader.
  const errorCode = error?.data?.code;
  const readFailed =
    error != null &&
    (document === undefined || errorCode === "FORBIDDEN" || errorCode === "UNAUTHORIZED");
  // `isLoading` rather than `isPending`: a disabled query is pending forever,
  // and the new-document route below deliberately runs without one.
  const { state: loadState, retry } = useRefQueryState(
    {
      isPending: isLoading,
      isError: readFailed,
      data: document,
      // An absent seq is reported as `NOT_FOUND`, not as a null row, so without
      // this a ref to a deleted document reads as a transient failure offering
      // a Retry that can only fail the same way.
      isMissing: errorCode === "NOT_FOUND",
    },
    {
      reset: () => {
        void utils.document.get.reset(selector);
      },
    },
  );
  const { data: project } = trpc.project.get.useQuery({ id: props.projectId });
  // No identity means there is nothing to fetch yet: this is the new-document
  // route, and the editor opens on a draft that Save will create.
  const unsaved = props.documentId === undefined && props.seq === undefined;
  const draft = useMemo(() => draftDocumentView(props.projectId), [props.projectId]);
  const view = unsaved ? draft : document;
  // A draft has no query behind it, so it is never any of these. The bounded
  // state is consulted BEFORE the page-level wait: `isLoading` stays true for a
  // request that never settles, so gating on it first would spin past the bound
  // forever and put the Retry out of reach — which is the failure the bound
  // exists for.
  // On the document page this is the page itself not being there yet, so it
  // waits on the brand mark like every route `loading.tsx`. In a drawer the page
  // behind it is already up; the drawer's body loads as a skeleton of itself.
  const loading =
    props.viewId === DOCUMENT_PAGE_VIEW_ID ? <AppLoadingMark /> : <DocumentSkeleton />;
  // In a drawer every state keeps the drawer's header, until the loaded editor
  // renders the document's own.
  const fallbackHeader = headerSlot ? <DocumentFallbackHeader slot={headerSlot} /> : null;
  if (!unsaved && (loadState !== "ready" || !view)) {
    if (loadState === "loading") {
      return (
        <>
          {fallbackHeader}
          {loading}
        </>
      );
    }
    return (
      <>
        {fallbackHeader}
        <RefDrawerState
          state={loadState === "ready" ? "missing" : loadState}
          label={
            props.documentId ?? (props.seq !== undefined ? `Document ${String(props.seq)}` : "")
          }
          missingText="Document not found"
          onRetry={retry}
        />
      </>
    );
  }
  if (isLoading) {
    return (
      <>
        {fallbackHeader}
        {loading}
      </>
    );
  }
  if (!view) {
    return (
      <>
        {fallbackHeader}
        <p className="p-5 text-sm text-t3">{error?.message ?? "Document not found"}</p>
      </>
    );
  }
  return (
    <LoadedDocumentEditor
      key={view.id}
      viewId={props.viewId}
      initialRevisionId={props.initialRevisionId}
      unsaved={unsaved}
      document={view}
      refreshDocument={async () => {
        await utils.document.get.invalidate(selector);
        return utils.document.get.getData(selector);
      }}
      refreshFailure={
        error && !unsaved
          ? {
              pending: isFetching,
              retry: () => {
                void refetch();
              },
            }
          : null
      }
      accountSlug={props.accountSlug}
      projectSlug={props.projectSlug}
      onDeleted={props.onDeleted}
      onSaved={props.onSaved}
      repoUrl={project?.repoUrl}
      defaultBranch={project?.defaultBranch}
      actingTaskId={props.actingTaskId}
    />
  );
}
