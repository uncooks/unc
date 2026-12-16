"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Editor } from "@milkdown/kit/core";
import { editorViewCtx } from "@milkdown/kit/core";
import { SlashProvider } from "@milkdown/kit/plugin/slash";
import type { EditorView } from "@milkdown/kit/prose/view";
import { trpc } from "@/components/providers";
import {
  repositoryResponseMatches,
  retryRepositoryRead,
  type RepositoryFileSource,
} from "@/lib/task-repository-pair";
import {
  isNoopViewUpdate,
  MenuDismissal,
  milkdownPopoverPositioning,
  repositionMilkdownPopover,
} from "@/lib/milkdown-floating";
import {
  mentionArmed,
  mentionQueryRange,
  mentionTextRange,
  type MentionTrigger,
} from "@/lib/milkdown-mention";
import { insertForgeItemPill } from "@/lib/milkdown-forge-item-pill";
import { insertRefPill } from "@/lib/milkdown-ref-pill";
import { cn } from "@/lib/utils";
import { MentionQueryStatus } from "@/components/mention-query-status";
import {
  buildAtMentionSections,
  buildReferenceSections,
  filterPeople,
  type ReferenceCategory,
  filterAgents,
  filterRoles,
  flattenMentionSections,
  MENTION_POPOVER_CLASS,
  MentionSectionList,
  type MentionRow,
} from "@/components/mention-rows";
import type { UploadScope } from "@/hooks/use-file-uploader";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useRepositoryReadFreshness } from "@/lib/repository-access-ledger";
import { useNow } from "@/hooks/use-now";
import { useCommentLayer } from "@/components/comments/comment-layers";

// ---------------------------------------------------------------------------
// Bridge (shared between plugin view config and this popover component)
// ---------------------------------------------------------------------------

export class MentionBridge {
  provider: SlashProvider | null = null;
  onViewUpdate: ((view: EditorView) => void) | null = null;
  private latestView: EditorView | null = null;

  update(view: EditorView, prevState?: Parameters<SlashProvider["update"]>[1]): void {
    this.latestView = view;
    if (!isNoopViewUpdate(view, prevState)) this.provider?.update(view, prevState);
    this.onViewUpdate?.(view);
  }

  setProvider(provider: SlashProvider | null): void {
    this.provider = provider;
    if (provider && this.latestView) provider.update(this.latestView);
  }

  setViewHandler(handler: ((view: EditorView) => void) | null): void {
    this.onViewUpdate = handler;
    if (handler && this.latestView) handler(this.latestView);
  }
}

/** Extract the active @ or boundary-delimited # query before the caret. */
export function extractMentionQuery(text: string, pos: number): string | null {
  return mentionTextRange(text.slice(0, pos))?.query ?? null;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function MentionPopover({
  getEditor,
  mentionBridge,
  projectId,
  uploadScope,
  taskId: taskIdProp,
  onDocumentSelect,
  attachesDocuments = false,
  offerJoinableRoles = false,
  attachesChannels = false,
  repoFiles,
}: {
  getEditor: () => Editor | undefined;
  mentionBridge: MentionBridge;
  projectId: string;
  uploadScope?: UploadScope;
  /** The task the editor belongs to. Scopes agents and documents even when the
   *  editor has no upload scope. */
  taskId?: string | null;
  onDocumentSelect?: (ref: string) => void;
  /** Sending the text grants its document refs, so attached ones get a check. */
  attachesDocuments?: boolean;
  /** Task chat only: list roles that a mention adds to the task. */
  offerJoinableRoles?: boolean;
  attachesChannels?: boolean;
  /** The file tree to search, scoped to one repository pair; null offers no files. */
  repoFiles?: RepositoryFileSource | null;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [show, setShow] = useState(false);
  // An open picker holds a review surface's Cmd/Ctrl+Enter, which it lets through to the editor.
  useCommentLayer(show);
  const [trigger, setTrigger] = useState<MentionTrigger>("@");
  const triggerRef = useRef<MentionTrigger>("@");
  const [category, setCategory] = useState<ReferenceCategory | null>(null);
  const categoryRef = useRef<ReferenceCategory | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const now = useNow(60_000);

  const showRef = useRef(false);
  const selectedRef = useRef(0);
  const queryRef = useRef("");
  const bridgeRef = useRef(mentionBridge);
  const viewRef = useRef<EditorView | null>(null);
  const dismissalRef = useRef(new MenuDismissal());

  const taskId = taskIdProp ?? (uploadScope?.type === "task" ? uploadScope.taskId : null);

  const { data: projects } = trpc.project.list.useQuery();
  const project = projects?.find((p) => p.id === projectId);
  // A scoped editor searches only its repository pair's tree, and none while
  // the pair is unconfirmed.
  const scopedFiles = repoFiles !== undefined;
  const hasRepo = scopedFiles ? repoFiles !== null : !!project?.repoUrl;
  const hasForge = attachesChannels && !!project?.connection?.kind;
  const accountId = project?.accountId;
  const atOpen = show && trigger === "@";
  const referenceOpen = show && trigger === "#";
  const { data: people, isFetching: peopleFetching } = trpc.member.list.useQuery(
    { accountId: accountId ?? "" },
    { enabled: atOpen && !!accountId },
  );
  // Data
  const { data: agentSlice, isFetching: agentsFetching } = trpc.task.agentSlice.useQuery(
    { projectId, taskId: taskId ?? "" },
    { enabled: atOpen && !!taskId },
  );
  const offerJoin = offerJoinableRoles && !!taskId;
  const { data: joinableRoles, isFetching: joinableFetching } =
    trpc.task.joinableRolesSlice.useQuery(
      { projectId, taskId: taskId ?? "" },
      { enabled: atOpen && offerJoin },
    );
  const { data: roleRows, isFetching: rolesFetching } = trpc.role.list.useQuery(
    { projectId },
    { enabled: atOpen && !!projectId && !taskId },
  );
  const treeInput = repoFiles
    ? { projectId, scope: repoFiles.scope, ref: repoFiles.pair.baseBranch }
    : null;
  /**
   * Whether the tree read in flight is the one an opening made on an outdated
   * tree; it stays set until that read settles, open or closed.
   */
  const openingRead = useRef(false);
  const {
    data: filesData,
    isFetching: filesFetching,
    isError: filesError,
    refetch: refetchFiles,
  } = trpc.project.listRepoFiles.useQuery(treeInput ?? { projectId }, {
    enabled: referenceOpen && hasRepo,
    // The read an opening makes on an outdated tree is its only one: a
    // failure waits for the next opening instead of retrying.
    ...(repoFiles
      ? {
          retry: (failures: number, error: object) =>
            !openingRead.current && retryRepositoryRead(failures, error),
        }
      : {}),
  });
  // A scoped tree lists only an answer for its pair that the access ledger
  // still counts: asked after the pair's latest refusal and under the latest
  // repository signal. A refused or failed refresh hides what it listed.
  const treeFreshness = useRepositoryReadFreshness("listRepoFiles", treeInput);
  const repoFileRows =
    !scopedFiles ||
    (repoFiles &&
      !filesError &&
      treeFreshness === "usable" &&
      repositoryResponseMatches(filesData, repoFiles.pair))
      ? (filesData?.files ?? [])
      : [];
  // An opening on a cached tree that lists nothing now (refused, failed, or
  // answered before the pair's latest refusal or repository signal) reads it
  // again, once: a read the query starts by itself on opening is that one
  // read, and its refusal or failure does not ask again until `#` opens anew.
  const treeReadThisOpening = useRef(false);
  const treeOutdated = filesData !== undefined && (filesError || treeFreshness !== "usable");
  const opened = useRef(false);
  useEffect(() => {
    if (!referenceOpen) {
      opened.current = false;
      treeReadThisOpening.current = false;
      // A recovery read still out when # closes keeps its single request
      // until it settles: only a new opening asks again.
      if (!filesFetching) openingRead.current = false;
      return;
    }
    if (!opened.current) {
      opened.current = true;
      if (!openingRead.current) openingRead.current = !!repoFiles && treeOutdated;
    }
    if (filesFetching) {
      treeReadThisOpening.current = true;
      return;
    }
    if (treeReadThisOpening.current) {
      openingRead.current = false;
      return;
    }
    if (!repoFiles || !treeOutdated) return;
    treeReadThisOpening.current = true;
    void refetchFiles();
  }, [referenceOpen, filesFetching, repoFiles, treeOutdated, refetchFiles]);
  const uploadListInput = uploadScope
    ? uploadScope.type === "task"
      ? { projectId, taskId: uploadScope.taskId }
      : { projectId, draftId: uploadScope.draftId }
    : null;
  // Uploads exist only as mention suggestions here. Start this read on open so
  // it cannot hold page-load queries in the same tRPC batch.
  const { data: uploadsData, isFetching: uploadsFetching } = trpc.upload.list.useQuery(
    uploadListInput ?? { projectId, taskId: "" },
    { enabled: referenceOpen && !!uploadListInput },
  );
  // Documents, tasks and wireframes are searched by title on the server, so
  // each query refetches as the `@query` changes.
  const mentionQuery = query || undefined;
  const attachableDocuments = trpc.document.listAttachable.useQuery(
    taskId === null
      ? { projectId, query: mentionQuery, limit: 20 }
      : { taskId, query: mentionQuery, limit: 20 },
    { enabled: referenceOpen },
  );
  const mentionTasks = trpc.mention.tasks.useQuery(
    { projectId, query: mentionQuery, limit: 20 },
    { enabled: referenceOpen },
  );
  const mentionWireframes = trpc.mention.wireframes.useQuery(
    { projectId, query: mentionQuery, limit: 20 },
    { enabled: referenceOpen },
  );

  const forgeOpen =
    referenceOpen && hasForge && (category === "channels" || (!category && Boolean(query)));
  const forgeQuery = query.trim().slice(0, 256);
  const forgeQuerySettled = useDebouncedValue(forgeQuery, 400) === forgeQuery;
  // A new key releases the old request immediately; only settled queries fetch.
  const forgeItems = trpc.mention.forgeItems.useQuery(
    { projectId, query: forgeQuery },
    { enabled: forgeOpen && forgeQuerySettled, trpc: { abortOnUnmount: true } },
  );

  const isLoading =
    show &&
    (trigger === "@"
      ? peopleFetching ||
        (taskId ? agentsFetching : rolesFetching) ||
        (offerJoin && joinableFetching)
      : filesFetching ||
        uploadsFetching ||
        attachableDocuments.isFetching ||
        mentionTasks.isFetching ||
        mentionWireframes.isFetching ||
        (forgeOpen && (!forgeQuerySettled || forgeItems.isFetching)));
  const hasFilesError = referenceOpen && hasRepo && filesError && !filesFetching;
  const failedSources = referenceOpen
    ? [
        attachableDocuments.isError && !attachableDocuments.isFetching ? "Documents" : null,
        mentionTasks.isError && !mentionTasks.isFetching ? "Tasks" : null,
        mentionWireframes.isError && !mentionWireframes.isFetching ? "Wireframes" : null,
        forgeOpen && forgeQuerySettled && forgeItems.isError && !forgeItems.isFetching
          ? "Channels"
          : null,
      ].filter((source) => source !== null)
    : [];
  const hasSourceError = failedSources.length > 0;
  const showsAttached = attachesDocuments || onDocumentSelect !== undefined;
  const sections =
    trigger === "@"
      ? buildAtMentionSections({
          agents: taskId ? filterAgents(agentSlice?.agents ?? [], query) : [],
          roles: taskId ? [] : filterRoles(roleRows ?? [], query),
          joinRoles: offerJoin ? filterRoles(joinableRoles?.roles ?? [], query) : [],
          people: filterPeople(people ?? [], query),
          now,
        })
      : buildReferenceSections({
          documents: (attachableDocuments.data ?? []).map((document) => ({
            ...document,
            title: document.title ?? "Untitled document",
            attached: showsAttached ? document.attachmentId !== null : undefined,
          })),
          tasks: mentionTasks.data ?? [],
          wireframes: mentionWireframes.data ?? [],
          forgeItems: forgeOpen && forgeQuerySettled ? (forgeItems.data?.items ?? []) : [],
          hasForge,
          uploads: uploadsData ?? [],
          files: repoFileRows.filter((f) => f.type === "blob"),
          query,
          category,
          hasRepo,
          hasUploads: !!uploadScope,
          projectId,
          now,
        });
  const rows = flattenMentionSections(sections);
  const totalItems = rows.length;

  const rowsRef = useRef(rows);
  useEffect(() => {
    rowsRef.current = rows;
  });

  // One provider shares visibility, query and replacement ranges for both triggers.
  useEffect(() => {
    const el = menuRef.current;
    if (!el) return;

    const dismissal = dismissalRef.current;
    const provider = new SlashProvider({
      content: el,
      trigger: ["@", "#"],
      debounce: 50,
      ...milkdownPopoverPositioning(),
      // Keep the popover open while there's an unbroken `@query` (no whitespace)
      // before the cursor. The default shouldShow only matches when the very
      // last char IS the trigger, which hides the popover the moment the user
      // types a query character.
      shouldShow: (view) => {
        // The popover outlives an `editable` flip (see the wrapper's render
        // note), so a read-only view has to refuse it here: a selection change
        // beside an old `@query` would otherwise open it on a surface that
        // cannot take an insert. Nor does a mounted or restored `@query`
        // before the first user edit (`mentionArmedPlugin`), nor the state an
        // Escape dismissed (`MenuDismissal`).
        if (!view.editable || !view.hasFocus() || !mentionArmed(view.state)) return false;
        if (dismissal.holds(view.state)) return false;
        return mentionQueryRange(view.state) !== null;
      },
    });
    provider.onShow = () => {
      setShow(true);
      showRef.current = true;
      setSelected(0);
      selectedRef.current = 0;
      // Do NOT reset the query here: provider.update (hence onShow) is debounced,
      // so by the time the popover shows the user has usually already typed a
      // query that onViewUpdate captured. Resetting would discard it and render
      // the list unfiltered.
    };
    provider.onHide = () => {
      setShow(false);
      showRef.current = false;
      setCategory(null);
      categoryRef.current = null;
      setQuery("");
      queryRef.current = "";
      setSelected(0);
      selectedRef.current = 0;
    };
    const bridge = bridgeRef.current;
    bridge.setProvider(provider);
    el.dataset.providerReady = "true";

    return () => {
      provider.destroy();
      bridge.setProvider(null);
      delete el.dataset.providerReady;
    };
  }, []);

  // Register view-update handler
  useEffect(() => {
    const bridge = bridgeRef.current;
    bridge.setViewHandler((view: EditorView) => {
      viewRef.current = view;
      // Track the query on every editor update — not just while shown. The
      // popover is shown by SlashProvider on a debounced update, so keystrokes
      // typed before it appears must still be captured here; otherwise the list
      // renders unfiltered.
      const range = mentionQueryRange(view.state);
      if (!range) {
        if (showRef.current) bridge.provider?.hide();
        return;
      }
      if (range.trigger !== triggerRef.current) {
        triggerRef.current = range.trigger;
        setTrigger(range.trigger);
        setCategory(null);
        categoryRef.current = null;
        setSelected(0);
        selectedRef.current = 0;
      }
      const q = range.query;
      if (q !== queryRef.current) {
        queryRef.current = q;
        setQuery(q);
        setSelected(0);
        selectedRef.current = 0;
      }
    });
    return () => {
      bridge.setViewHandler(null);
    };
  }, []);

  // SlashProvider only repositions on editor updates, but the rows come from
  // asynchronous queries. Results that land while the popover is already open
  // grow it with no positioning pass behind them, which is how a popover that
  // opened correctly ends up hanging off the window. Recompute the coordinates
  // directly whenever the rendered row count changes — going through
  // `provider.update` would be a semantic reopen: debounced, re-running
  // `onShow`, so it would reset the keyboard selection a moment after the user
  // arrowed down.
  useEffect(() => {
    if (!show) return;
    const view = viewRef.current;
    const el = menuRef.current;
    if (!view || !el) return;
    repositionMilkdownPopover(view, el);
  }, [show, totalItems, isLoading, hasFilesError, hasSourceError]);

  // `size` caps the popover against the space the caret leaves, so a long list
  // scrolls inside it — keep the keyboard-selected row in that scrollport.
  useEffect(() => {
    if (!show) return;
    menuRef.current
      ?.querySelector(`[data-mention-index="${String(selected)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [show, selected]);

  // Replace the active trigger and query with a pill for the picked row.
  const insert = useCallback(
    (row: MentionRow) => {
      const editor = getEditor();
      if (!editor) return;
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const range = mentionQueryRange(view.state);
        if (!range || (row.forgeItem && range.trigger !== "#")) return;
        const inserted = row.forgeItem
          ? insertForgeItemPill(view, range, { ...row.forgeItem, url: row.url, label: row.text })
          : insertRefPill(view, { from: range.from, to: range.to, href: row.url, label: row.text });
        if (inserted) {
          view.focus();
        }
      });
      bridgeRef.current.provider?.hide();
    },
    [getEditor],
  );

  const pick = useCallback(
    (row: MentionRow) => {
      if (row.category) {
        setCategory(row.category);
        categoryRef.current = row.category;
        setSelected(0);
        selectedRef.current = 0;
        return;
      }
      if (row.documentRef !== undefined) onDocumentSelect?.(row.documentRef);
      insert(row);
    },
    [insert, onDocumentSelect],
  );
  const pickRef = useRef(pick);
  useEffect(() => {
    pickRef.current = pick;
  });

  // Keyboard navigation (capture phase)
  useEffect(() => {
    if (!show) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const total = rowsRef.current.length;

      if (
        triggerRef.current === "#" &&
        categoryRef.current &&
        !queryRef.current &&
        (e.key === "ArrowLeft" || e.key === "Backspace")
      ) {
        e.preventDefault();
        setCategory(null);
        categoryRef.current = null;
        setSelected(0);
        selectedRef.current = 0;
      } else if (e.key === "ArrowRight" && rowsRef.current[selectedRef.current]?.category) {
        e.preventDefault();
        const row = rowsRef.current[selectedRef.current];
        if (row) pickRef.current(row);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        if (total === 0) return;
        setSelected((prev) => {
          const next = prev < total - 1 ? prev + 1 : 0;
          selectedRef.current = next;
          return next;
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (total === 0) return;
        setSelected((prev) => {
          const next = prev > 0 ? prev - 1 : total - 1;
          selectedRef.current = next;
          return next;
        });
      } else if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) {
        // Cmd/Ctrl+Enter is a submit, not a pick: it falls through to the editor.
        e.preventDefault();
        const row = rowsRef.current[selectedRef.current];
        if (row) pickRef.current(row);
      } else if (e.key === "Escape") {
        // Window capture runs before any dialog's or drawer's own Escape
        // listener, so stopping here closes the popover and nothing else.
        e.preventDefault();
        e.stopPropagation();
        if (viewRef.current) dismissalRef.current.dismiss(viewRef.current.state);
        bridgeRef.current.provider?.hide();
      }
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, [show]);

  return (
    <div
      ref={menuRef}
      data-testid="mention-popover"
      data-trigger={trigger}
      data-category={category ?? undefined}
      // `invisible`, not `hidden`: SlashProvider measures this element with
      // floating-ui BEFORE `onShow` flips React's `show` state, so a
      // `display: none` box measures 0x0 and `flip()` sees nothing to avoid —
      // the popover then opens under the caret and off the bottom of the window.
      className={cn(MENTION_POPOVER_CLASS, !show && "invisible pointer-events-none")}
    >
      <MentionSectionList
        sections={sections}
        selected={selected}
        onHover={(i) => {
          setSelected(i);
          selectedRef.current = i;
        }}
        onPick={pick}
      />
      <MentionQueryStatus
        isLoading={isLoading}
        hasFilesError={hasFilesError}
        hasRows={totalItems > 0}
      />
      {failedSources.map((source) => (
        <div key={source} role="status" className="px-2.5 py-1.5 text-13 text-danger">
          {source} could not be loaded.
        </div>
      ))}
      {show && category === "files" && !query && (
        <div className="px-2.5 py-1.5 text-13 text-t3">Type to search files</div>
      )}
      {show &&
        !(category === "files" && !query) &&
        totalItems === 0 &&
        !isLoading &&
        !hasFilesError &&
        !hasSourceError && <div className="px-2.5 py-1.5 text-13 text-t3">No results</div>}
    </div>
  );
}
