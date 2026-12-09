"use client";

import { commandOverlay } from "@/lib/command-overlay";
import { useTaskCommand } from "@/hooks/use-task-command";
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";
import type { ComposerUploadOwnership } from "@/lib/composer-upload-ownership";

import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";
import { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { FileDiff, MessageSquarePlus, Search, X } from "lucide-react";

import { trpc } from "@/components/providers";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { DiffSkeleton } from "@/components/diff-review/diff-skeleton";
import {
  CommentProseProvider,
  CommentUploadsProvider,
  useCommentUploadGate,
  type CommentEditorHandle,
  type CommentUploadGate,
} from "@/components/inline-comment";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { CommentBar } from "@/components/comments/comment-bar";
import { CommentCard } from "@/components/comments/comment-card";
import { useOutsidePress } from "@/components/comments/use-outside-press";
import { SurfaceNoteField } from "@/components/comments/surface-note-field";
import {
  newLineLocation,
  getChangeKey,
  type ChangeData,
  type DiffPaneComment,
  type DiffRevealRequest,
} from "@/components/diff-review/diff-pane";
import { FileTree, TREE_INDENT_STEP, TREE_INSET } from "@/components/diff-review/file-tree";
import { ResizeHandle } from "@/components/diff-review/resizable-pane";
import {
  displaySnapshotFile,
  RebasedSnapshotChip,
  SnapshotChip,
  SnapshotEmpty,
} from "./snapshot-presentation";
import { SnapshotFileView } from "./snapshot-file-view";
import { DiffLineCounts, kindChipClass, kindLetter } from "@/components/diff-review/file-meta";
import { useIsNarrow, useViewportResolved } from "@/hooks/use-mobile";
import { useKeyboardInset } from "@/hooks/use-keyboard-inset";
import { useCommentActionModEnter, useReviewRoot } from "@/hooks/use-review-root";
import {
  CommentLayerProvider,
  useCommentLayer,
  useCommentLayerScope,
} from "@/components/comments/comment-layers";
import { cn } from "@/lib/utils";

/** The review target is derived from the result slice and the action envelope. */
const DIFF_REVIEW_SLICES = ["results"] as const;
import { type ResultCommandAttempt } from "@/lib/result-command-attempt";

export type DiffScope = "commit" | "uncommitted" | "task";

/** A draft comment, held client-side until the batch is submitted. */
export interface DiffComment {
  id: string;
  /** Path in the changed tree. */
  file: string;
  /** Line in `file`'s new text: comments anchor to the new side only. */
  line: number;
  side: "new";
  /**
   * The scope this comment was written against (`commit:<sha>`, `task:`, …).
   *
   * A comment means "this line, in what I was looking at". Switching scope
   * changes what that is, so the batch shows — and submits — only the comments
   * belonging to the current one. Without this, a note written on a commit
   * would be delivered claiming it was about the whole task.
   */
  scopeKey: string;
  /**
   * react-diff-view's own key for the line, captured at click time.
   *
   * Kept rather than recomputed from `(side, line)`: a context line is keyed
   * `N<oldLineNumber>` while a reviewer pointing at it means its NEW line
   * number, so the two do not round-trip. Rebuilding the key is how a comment
   * on unchanged code ends up rendering under nothing.
   */
  changeKey: string;
  body: string;
}

/** The active review card. Its editor focuses only when the host requests typing. */
export type DiffCommentEdit = { id: string; where?: "navigator" } | null;

/**
 * Caller-owned draft, so collapsing or unmounting the host does not discard
 * half-written comments — the same reason `PlanApprovalView` lifts its own.
 *
 * `uploads` is the caller's upload gate. A line comment editor that unmounts
 * on Collapse or a scope change saves its text through `setComments`, and a
 * file still uploading into it lands there later. The gate keeps that upload
 * counted meanwhile, so Send stays blocked when the review comes back.
 *
 * `feedback` is the batch's "Anything else" text, one per host across scopes.
 * `DiffReview` hands the editor's live text to it on unmount, and a file
 * landing in it after Collapse is appended there.
 *
 * The command outbox retains submitted payloads and retry identities across
 * Collapse, reload and transport failures.
 *
 * `uploadOwnership` is keyed by the host instance: two open drawers on one
 * task hold two drafts, and a Send settles only its own draft's uploads.
 */
export interface DiffReviewDraft {
  comments: DiffComment[];
  setComments: Dispatch<SetStateAction<DiffComment[]>>;
  editing: DiffCommentEdit;
  setEditing: Dispatch<SetStateAction<DiffCommentEdit>>;
  uploads: CommentUploadGate;
  feedback: string;
  setFeedback: Dispatch<SetStateAction<string>>;
  submitAttempt: ResultCommandAttempt | null;
  setSubmitAttempt: Dispatch<SetStateAction<ResultCommandAttempt | null>>;
  uploadOwnership: ComposerUploadOwnership | null;
}

/** A drawer host's draft. The host stays mounted across Collapse and scope changes. */
export function useDiffReviewDraft(taskId: string): DiffReviewDraft {
  const [comments, setComments] = useState<DiffComment[]>([]);
  const [editing, setEditing] = useState<DiffCommentEdit>(null);
  const uploads = useCommentUploadGate();
  const [feedback, setFeedback] = useState("");
  const [submitAttempt, setSubmitAttempt] = useState<ResultCommandAttempt | null>(null);
  const instanceId = useId();
  const uploadOwnership = useComposerUploadOwnership(`diff:${taskId}:${instanceId}`, {
    storage: "page",
  });
  return {
    comments,
    setComments,
    editing,
    setEditing,
    uploads,
    feedback,
    setFeedback,
    submitAttempt,
    setSubmitAttempt,
    uploadOwnership,
  };
}

/**
 * File-tree width, in px: default, and the range the divider allows.
 *
 * The floor keeps a filename plus its status badge and counts readable; the
 * ceiling stops the tree from squeezing a split diff below the ~160 columns it
 * needs before every line starts wrapping.
 */
const TREE_DEFAULT_WIDTH = 288;
const TREE_MIN_WIDTH = 180;
const TREE_MAX_WIDTH = 560;

/** Remembered per browser, so a reviewer sets the split once. */
const TREE_WIDTH_KEY = "unc.diff-review.tree-width";

function readStoredTreeWidth(): number {
  // `typeof window` first: this runs as a `useState` initializer, which the
  // server render executes too. Private windows and blocked site data then
  // throw on ACCESS, not just on read, hence the catch as well.
  if (typeof window === "undefined") return TREE_DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(TREE_WIDTH_KEY);
    const parsed = raw === null ? NaN : Number.parseInt(raw, 10);
    if (Number.isNaN(parsed)) return TREE_DEFAULT_WIDTH;
    return Math.min(TREE_MAX_WIDTH, Math.max(TREE_MIN_WIDTH, parsed));
  } catch {
    return TREE_DEFAULT_WIDTH;
  }
}

/** Segment order, and the only place these are named for a person. */
const SCOPES: { id: DiffScope; label: string }[] = [
  { id: "commit", label: "Commit" },
  { id: "uncommitted", label: "Uncommitted" },
  { id: "task", label: "Task" },
];

/**
 * The scope query. Owned by the host so it can render snapshot time on the
 * same line as the commit identity, and hand the result down here.
 */
export function useScopeDiff(input: {
  projectId: string;
  taskId: string;
  scope: DiffScope;
  sha?: string;
  /** Whose working tree scope `uncommitted` reads; the coordinator by default. */
  agentId?: number;
}) {
  const query = trpc.diff.getScopeDiff.useQuery(
    {
      projectId: input.projectId,
      taskId: input.taskId,
      scope: input.scope,
      ...(input.sha ? { sha: input.sha } : {}),
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
    },
    // `commit` without a sha is the caller mid-switch, not a query.
    {
      enabled: input.scope !== "commit" || Boolean(input.sha),
      // CommitDetected can precede snapshot publication; published commits are
      // immutable. A pre-rebase fallback (`capturedSha`) also polls, so the
      // replay's own snapshot replaces it once published.
      refetchInterval:
        input.scope === "commit"
          ? (query) =>
              query.state.data?.snapshotId === null || query.state.data?.capturedSha ? 5_000 : false
          : 10_000,
    },
  );
  return {
    ...query,
    data: query.data
      ? {
          ...query.data,
          files: query.data.files.map(displaySnapshotFile),
        }
      : undefined,
  };
}

export type ScopeDiffQuery = ReturnType<typeof useScopeDiff>;

/**
 * The scope switcher, as its own control so the host can place it in the drawer
 * header beside the expand button rather than in a strip of its own.
 *
 * Only scopes with a persisted snapshot are offered.
 */
export function DiffScopeSwitcher({
  scope,
  available,
  onScopeChange,
}: {
  scope: DiffScope;
  available: DiffScope[] | undefined;
  onScopeChange: (scope: DiffScope) => void;
}) {
  const offered = SCOPES.filter((s) => (available ?? [scope]).includes(s.id));
  if (offered.length === 0 || (offered.length === 1 && offered[0]?.id === scope)) return null;
  return (
    <div className="seg" role="tablist" aria-label="Review scope">
      {offered.map((s) => (
        <button
          key={s.id}
          type="button"
          role="tab"
          aria-selected={scope === s.id}
          onClick={() => {
            onScopeChange(s.id);
          }}
          className={cn("seg-item", scope === s.id && "active")}
          data-testid={`diff-scope-${s.id}`}
        >
          {s.label}
        </button>
      ))}
    </div>
  );
}

/** Snapshot identity is visible even while a file body is loading. */
export function DiffQualityChips({ diff }: { diff: ScopeDiffQuery }) {
  return (
    <>
      <SnapshotChip at={diff.data?.snapshotAt ?? null} />
      <RebasedSnapshotChip capturedSha={diff.data?.capturedSha ?? null} />
    </>
  );
}

/** The tree's own placeholder, indented the way real rows nest. Silent: it
 *  only ever shows beside a `DiffSkeleton`, which carries the status. */
function TreeSkeleton() {
  const rows = [
    { indent: 0, width: 62 },
    { indent: 1, width: 78 },
    { indent: 1, width: 54 },
    { indent: 1, width: 70 },
    { indent: 0, width: 48 },
    { indent: 1, width: 66 },
    { indent: 1, width: 40 },
  ];
  return (
    <div className="flex flex-col gap-2 py-2" aria-hidden data-testid="diff-tree-skeleton">
      {rows.map((r, i) => (
        <div
          key={i}
          className="flex items-center gap-2"
          style={{ paddingLeft: `${String(r.indent * TREE_INDENT_STEP + TREE_INSET)}px` }}
        >
          <Skeleton className="size-4 shrink-0" />
          <Skeleton className="h-3" style={{ width: `${String(r.width)}%` }} />
        </div>
      ))}
    </div>
  );
}

/**
 * The code-review surface: a scope switcher, a file tree, one file's split diff
 * with context expansion, and a batch of line comments sent to the coordinator
 * in one submit.
 *
 * Renders ONE file at a time. That is what makes expansion affordable — a
 * twenty-file commit rendering every diff cannot also fetch twenty blobs — and
 * it is the reason the tree exists rather than a scroll through a stack.
 */
export function DiffReview({
  projectId,
  taskId,
  scope,
  sha,
  agentId: _agentId,
  initialPath,
  diff,
  draft,
  onSubmitted,
  className,
}: {
  projectId: string;
  taskId: string;
  scope: DiffScope;
  /** Required while `scope === "commit"`. */
  sha?: string;
  /** Whose uncommitted snapshot the host selected. */
  agentId?: number;
  /** File to select on mount, instead of the first one in the tree. */
  initialPath?: string;
  /**
   * The scope query, owned by the CALLER.
   *
   * Hoisted out because the host renders the header — the commit sha, the
   * branch, and snapshot time all belong on the same line as the title, and a
   * second header strip inside this component put the same identity on screen
   * twice.
   */
  diff: ScopeDiffQuery;
  draft?: DiffReviewDraft;
  /** The batch reached the coordinator. A drawer host closes itself here. */
  onSubmitted?: () => void;
  className?: string;
}) {
  const isNarrow = useIsNarrow();
  // The focusable root: the keyboard lands here when a line comment closes,
  // and a Cmd/Ctrl+Enter no field consumed submits the batch.
  const { root, rootRef, refocusRoot } = useReviewRoot();
  const onSubmittedRef = useRef(onSubmitted);
  useEffect(() => {
    onSubmittedRef.current = onSubmitted;
  });
  // A lifted draft owns its uploads. Without one, this review's state does.
  const instanceId = useId();
  const localOwnership = useComposerUploadOwnership(draft ? null : `diff:${taskId}:${instanceId}`, {
    storage: "page",
  });
  const uploadOwnership = draft ? draft.uploadOwnership : localOwnership;
  const proseScope = useMemo(
    () => ({
      projectId,
      taskId,
      onUploaded: (ids: string[]) => {
        uploadOwnership?.add(ids);
      },
      attachesDocuments: true,
    }),
    [projectId, taskId, uploadOwnership],
  );
  const kbInset = useKeyboardInset();
  // `useIsNarrow`'s server snapshot is `false`, so the hydration render is
  // always the desktop one. Rendering the diff before that resolves paints
  // split view on a phone and then remounts the whole thing: `viewType` swaps
  // the `<colgroup>` AND `SplitHunk`↔`UnifiedHunk`, so nothing is reused.
  const viewportResolved = useViewportResolved();
  /**
   * The picked file, tagged with the scope it was picked in.
   *
   * A host that opened on one file seeds it here rather than through an effect:
   * an effect renders the tree's first file for a frame and then jumps.
   */
  const [selection, setSelection] = useState<{ scopeKey: string; path: string } | null>(() =>
    initialPath === undefined ? null : { scopeKey: `${scope}:${sha ?? ""}`, path: initialPath },
  );
  /** `${rev}:${path}` the reviewer asked to expand, or null. */
  const [treeOpen, setTreeOpen] = useState(false);
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const focusSearch = useRef(false);
  useLayoutEffect(() => {
    if (focusSearch.current && searchRef.current) {
      searchRef.current.focus();
      focusSearch.current = false;
    }
  }, [treeOpen]);
  useEffect(() => {
    const host = root?.closest<HTMLElement>('[data-slot="drawer-content"]') ?? root;
    if (!host) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        !["t", "f"].includes(event.key)
      )
        return;
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        target.closest('input,textarea,select,[contenteditable="true"],[role="textbox"]')
      )
        return;
      if (
        target.closest('[data-slot="drawer-content"]') !==
        root?.closest('[data-slot="drawer-content"]')
      )
        return;
      event.preventDefault();
      if (isNarrow && !treeOpen) {
        focusSearch.current = true;
        setTreeOpen(true);
      } else searchRef.current?.focus();
    };
    host.addEventListener("keydown", onKey);
    return () => {
      host.removeEventListener("keydown", onKey);
    };
  }, [root, isNarrow, treeOpen]);
  // Lazy initializer, not a plain default: reading `localStorage` during the
  // server render would throw, and reading it in an effect would paint the
  // default width first and then jump.
  const [treeWidth, setTreeWidthState] = useState(readStoredTreeWidth);
  const setTreeWidth = useCallback((next: number) => {
    setTreeWidthState(next);
    try {
      window.localStorage.setItem(TREE_WIDTH_KEY, String(Math.round(next)));
    } catch {
      // Storage is a convenience here; a viewer who blocks it still resizes.
    }
  }, []);
  const feedbackRef = useRef<MilkdownComposerHandle | null>(null);
  const lineEditorRef = useRef<CommentEditorHandle | null>(null);
  const navigatorCardRef = useRef<HTMLDivElement | null>(null);
  const focusNavigatorCard = useCallback((node: HTMLDivElement | null) => {
    navigatorCardRef.current = node;
    node?.focus({ preventScroll: true });
  }, []);
  const [typingId, setTypingId] = useState<string | null>(null);
  // Uploads into any line comment or the feedback. Send waits for them.
  // `holdSwitch` keeps an editor with an upload in flight open until it saves.
  const localUploads = useCommentUploadGate();
  const { uploading, report: reportUpload, holdSwitch } = draft?.uploads ?? localUploads;

  // Local fallback when the caller does not lift the draft. Hooks run either
  // way — `draft` never changes identity for a given mount site.
  const localComments = useState<DiffComment[]>([]);
  const localEditing = useState<DiffCommentEdit>(null);
  const [comments, setComments] = draft ? [draft.comments, draft.setComments] : localComments;
  const [editing, setEditing] = draft ? [draft.editing, draft.setEditing] : localEditing;
  // An outside press saves through the editor, which then runs the card's
  // onClose. The press places focus itself, so the root does not take it back.
  const pressedAway = useRef(false);
  useOutsidePress(
    navigatorCardRef,
    editing?.where === "navigator"
      ? () => {
          const editor = lineEditorRef.current;
          if (!editor) {
            setEditing(null);
            return;
          }
          pressedAway.current = true;
          try {
            editor.close();
          } finally {
            pressedAway.current = false;
          }
        }
      : undefined,
  );
  const localFeedback = useState("");
  const [feedback, setFeedback] = draft ? [draft.feedback, draft.setFeedback] : localFeedback;
  const localSubmitAttempt = useState<ResultCommandAttempt | null>(null);
  const [, setSubmitAttempt] = draft
    ? [draft.submitAttempt, draft.setSubmitAttempt]
    : localSubmitAttempt;
  // `feedback` trails the editor by 200ms. Collapse or a scope change unmounts
  // this review while the host keeps the draft, so the editor's last keys go
  // there on the way out. A layout cleanup of this ancestor runs before the
  // editor below detaches its handle.
  const feedbackOnUnmount = useRef({ feedback, setFeedback });
  useLayoutEffect(() => {
    feedbackOnUnmount.current = { feedback, setFeedback };
  });
  useLayoutEffect(() => {
    const latest = feedbackOnUnmount;
    const handle = feedbackRef;
    return () => {
      const live = handle.current?.getMarkdown();
      if (live !== undefined && live !== latest.current.feedback) latest.current.setFeedback(live);
    };
  }, []);

  // Every comment in every scope and the feedback, read when a send settles.
  const heldRef = useRef({ comments, feedback, editingId: editing?.id });
  useEffect(() => {
    heldRef.current = { comments, feedback, editingId: editing?.id };
  });
  const heldReviewText = () =>
    [
      ...heldRef.current.comments.map((c) =>
        c.id === heldRef.current.editingId ? (lineEditorRef.current?.getBody() ?? c.body) : c.body,
      ),
      feedbackRef.current?.getMarkdown() ?? heldRef.current.feedback,
    ].join("\n\n");

  const files = useMemo(() => diff.data?.files ?? [], [diff.data]);

  // The selection is stored WITH the scope it was made in, and read back only
  // when they still agree — rather than reset from an effect when the scope
  // changes. A path picked in one scope usually does not exist in the next, and
  // an effect that clears it renders the stale one for a frame first.
  const scopeKey = `${scope}:${sha ?? ""}`;
  const selected = useMemo(
    () =>
      files.find((f) => selection?.scopeKey === scopeKey && f.path === selection.path) ??
      files[0] ??
      null,
    [files, selection, scopeKey],
  );

  const { refetch } = diff;
  const refetchScope = useCallback(() => {
    void refetch();
  }, [refetch]);

  const addComment = useCallback(
    (change: ChangeData) => {
      const location = newLineLocation(change);
      if (!selected || !location || holdSwitch()) return;
      const { side, line } = location;
      const file = selected.path;
      const changeKey = getChangeKey(change);
      const id =
        comments.find(
          (comment) =>
            comment.scopeKey === scopeKey &&
            comment.file === file &&
            comment.line === line &&
            comment.changeKey === changeKey,
        )?.id ?? `${scopeKey}:${file}:${side}:${changeKey}`;
      setComments((prev) =>
        prev.some((c) => c.id === id)
          ? prev
          : [...prev, { id, scopeKey, file, line, side, changeKey, body: "" }],
      );
      // Opened from the line, so the editor belongs to the line.
      setTypingId(id);
      setEditing({ id });
    },
    [selected, scopeKey, comments, setComments, setEditing, setTypingId, holdSwitch],
  );

  // Reveal requests survive file selection and deferred body/source loading.
  const [reveal, setReveal] = useState<{
    path: string;
    commentId: string;
    scopeKey: string;
    request: DiffRevealRequest;
  } | null>(null);
  const revealAttempt = useRef(0);
  const revealComment = useCallback(
    (comment: DiffComment) => {
      const owner = files.find(
        (file) => file.path === comment.file || file.oldPath === comment.file,
      );
      if (holdSwitch()) return;
      if (!owner) {
        setReveal(null);
        setTypingId(null);
        setEditing({ id: comment.id, where: "navigator" });
        return;
      }
      setSelection({ scopeKey, path: owner.path });
      setReveal({
        path: owner.path,
        commentId: comment.id,
        scopeKey,
        request: {
          key: `${comment.id}:${String(++revealAttempt.current)}`,
          side: comment.side,
          line: comment.line,
        },
      });
    },
    [files, scopeKey, holdSwitch, setSelection, setReveal, setEditing],
  );

  // Read-mode navigation focuses the review root. An open
  // floating menu gets Escape first; the navigator card shares the root's close handling.
  useEffect(() => {
    if (!root || !editing) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const insideNavigator =
        event.target instanceof Node && navigatorCardRef.current?.contains(event.target);
      if (event.target !== root && !insideNavigator) return;
      if (
        document.querySelector(
          '[data-slot="popover-content"][data-open], [data-show="true"]:not(.milkdown-selection-toolbar)',
        )
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (lineEditorRef.current) lineEditorRef.current.close();
      else setEditing(null);
    };
    window.addEventListener("keydown", onEscape, true);
    return () => {
      window.removeEventListener("keydown", onEscape, true);
    };
  }, [root, editing, setEditing]);

  const removeComment = useCallback(
    (id: string) => {
      setComments((prev) => prev.filter((c) => c.id !== id));
      setEditing((cur) => (cur?.id === id ? null : cur));
    },
    [setComments, setEditing],
  );

  const scopeComments = useMemo(
    () =>
      orderDiffComments(
        comments.filter((comment) => comment.scopeKey === scopeKey),
        files,
      ),
    [comments, scopeKey, files],
  );
  // A card can unmount while its upload is still in flight. Reopening uses
  // the settled draft after that upload completes.
  useLayoutEffect(
    () => () => {
      setEditing(null);
    },
    [selected?.path, scopeKey, setEditing],
  );

  const clearComments = () => {
    if (submit.isPending || uploading || holdSwitch()) return;
    lineEditorRef.current?.cancel();
    setComments((previous) => clearDiffCommentScope(previous, scopeKey));
    setEditing(null);
    setReveal(null);
    refocusRoot();
  };

  /** Side-path buckets are combined by FileTree for rename rows. */
  const commentCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const comment of scopeComments) {
      if (comment.body.trim()) counts.set(comment.file, (counts.get(comment.file) ?? 0) + 1);
    }
    return counts;
  }, [scopeComments]);

  const commentCards = useMemo<(DiffPaneComment & DiffComment)[]>(() => {
    return scopeComments.map((comment, index) => {
      return {
        ...comment,
        face: String(index + 1),
        autoFocus: typingId === comment.id,
        editorRef: lineEditorRef,
        onDraftChange: (body) => {
          setComments((previous) =>
            previous.map((candidate) =>
              candidate.id === comment.id ? { ...candidate, body } : candidate,
            ),
          );
        },
        onSave: (body, options) => {
          const trimmed = body.trim();
          if (!trimmed && !options?.uploading) removeComment(comment.id);
          else
            setComments((previous) =>
              previous.map((candidate) =>
                candidate.id === comment.id ? { ...candidate, body: trimmed } : candidate,
              ),
            );
        },
        onClose: () => {
          setEditing(null);
          if (!pressedAway.current) refocusRoot();
        },
        onRemove: () => {
          removeComment(comment.id);
          refocusRoot();
        },
      };
    });
  }, [scopeComments, removeComment, setComments, setEditing, refocusRoot, typingId]);
  const lineComments = useMemo(
    () => commentCards.filter((comment) => comment.file === selected?.path),
    [commentCards, selected],
  );
  const navigatorComment =
    editing?.where === "navigator"
      ? commentCards.find((comment) => comment.id === editing.id)
      : null;

  const { data: taskSnapshotBase } = useNormalizedTaskSnapshot({ projectId, taskId });
  // The review target is recomputed from the live result and action slices, so
  // it follows review ownership from one attempt to the next while this diff
  // stays mounted.
  const { data: taskSnapshot } = useTaskHeavySlices({
    projectId,
    taskId,
    snapshot: taskSnapshotBase,
    slices: DIFF_REVIEW_SLICES,
  });
  const command = useTaskCommand(projectId, taskId, "result", `diff:${taskId}:${scopeKey}`);
  const submit = { isPending: command.pending };
  // The inline card waits on the same host gates as the navigator card: while
  // the batch sends or any upload on the surface is in flight, nothing saves.
  const paneComments = useMemo(
    () => lineComments.map((comment) => ({ ...comment, pending: command.pending, uploading })),
    [lineComments, command.pending, uploading],
  );
  useEffect(
    () =>
      commandOverlay.onSettled((entry, failure) => {
        if (failure || entry.ownerRef !== `diff:${taskId}:${scopeKey}`) return;
        setSubmitAttempt(null);
        setComments((prev) => prev.filter((c) => c.scopeKey !== scopeKey));
        setEditing(null);
        setFeedback("");
        onSubmittedRef.current?.();
      }),
    [taskId, scopeKey, setSubmitAttempt, setComments, setEditing, setFeedback],
  );

  // One flag for both panes, so the tree and the diff never resolve a frame
  // apart. `viewportResolved` is in it because `viewType` decides the whole
  // table structure — painting split and remounting to unified is worse than
  // one extra skeleton frame.
  //
  // `isPending`, NOT `isLoading`. React Query defines `isLoading` as
  // `isPending && isFetching`, which is false in two states this surface
  // reaches: the render where the query flips from disabled to enabled (the
  // drawer supplies the sha on `Review`, and the fetch starts an effect later),
  // and any time the query is PAUSED because the browser is offline. In both,
  // `files` is empty and the pane fell through to `emptyLabel` — telling a
  // reviewer on a phone that the working tree is clean while the read had not
  // even been sent. `isPaused` is listed on its own because a paused query is
  // not pending once it has data.
  const loading =
    !viewportResolved || diff.isPending || diff.isPaused || (diff.isFetching && !diff.data);

  /**
   * Send the scope's written comments and the feedback. `typedFeedback` is
   * the feedback field's text at Cmd/Ctrl+Enter or Send; without it the
   * editor is read here, since `feedback` trails it by 200ms. Does nothing
   * while a send or an upload into any comment field is in flight, or the
   * batch is empty.
   */
  const submitBatch = (typedFeedback?: string) => {
    if (uploading) return;
    const feedbackText = (typedFeedback ?? feedbackRef.current?.getMarkdown() ?? feedback).trim();
    const submittedComments = scopeComments
      .map((comment) =>
        comment.id === editing?.id
          ? { ...comment, body: lineEditorRef.current?.getBody() ?? comment.body }
          : comment,
      )
      .filter((c) => !isBlankMarkdown(c.body))
      .map(({ file, line, side, body }) => ({ file, line, side, body }));
    if (submit.isPending) return;
    if (submittedComments.length === 0 && isBlankMarkdown(feedbackText)) return;
    const target = taskSnapshot?.resultReviewTarget;
    const resultReview = target
      ? { resultId: target.resultId, attemptId: target.attemptId, action: target.action }
      : null;
    setSubmitAttempt(null);
    const send = async () =>
      (
        await command.enqueue(
          "submitReviewComments",
          {
            projectId,
            taskId,
            ...(resultReview ? { resultReview } : {}),
            scope,
            ...(sha ? { sha } : {}),
            comments: submittedComments,
            ...(feedbackText ? { feedback: feedbackText } : {}),
          },
          "Changes requested",
        )
      ).ok;
    const text = [...submittedComments.map((c) => c.body), feedbackText].join("\n\n");
    void (uploadOwnership ? uploadOwnership.track(text, send, heldReviewText) : send()).catch(
      () => undefined,
    );
  };
  // A line comment, the comment list, a picker or the narrow file panel open
  // holds the batch: the root shortcut and the general note's both wait for it.
  const layers = useCommentLayerScope();
  useCommentLayer(isNarrow && treeOpen, layers);
  const { runPrimary, onRootKeyDown } = useCommentActionModEnter(root, layers.isOpen, {
    run: submitBatch,
    blocked: uploading || submit.isPending,
  });

  const searchRow = (
    <div
      className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2"
      data-testid="diff-search-row"
    >
      <Search className="size-3.5 shrink-0 text-t3" aria-hidden />
      <input
        ref={searchRef}
        aria-label="Filter changed files"
        placeholder="Filter files…"
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
        }}
        className="min-w-0 flex-1 bg-transparent font-mono text-12 outline-none"
      />
      {search && (
        <button
          type="button"
          className="iconbtn size-6"
          aria-label="Clear file filter"
          onClick={() => {
            setSearch("");
            searchRef.current?.focus();
          }}
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  );

  const tree = (
    <FileTree
      files={files}
      query={search}
      commentCounts={commentCounts}
      selected={selected?.path ?? null}
      onSelect={(path) => {
        if (path !== selected?.path && holdSwitch()) return;
        setSelection({ scopeKey, path });
        setTreeOpen(false);
      }}
    />
  );

  return (
    // `relative`: the narrow-viewport file sheet is absolutely positioned
    // against this box, not the drawer.
    // `border-t`: the drawer header above has no rule of its own, so without
    // one here the tree and the diff start mid-air under the title.
    <CommentProseProvider value={proseScope}>
      {command.pending ? (
        <div role="status" className="text-13 text-t2">
          Changes requested
          {command.entries.some((entry) => entry.hadUnknownAttempt) ? (
            <button
              type="button"
              className="iconbtn"
              aria-label="Stop retrying review comments"
              onClick={() => {
                for (const entry of command.entries) command.discard(entry.commandId);
              }}
            >
              ×
            </button>
          ) : null}
        </div>
      ) : null}
      <CommentUploadsProvider value={reportUpload}>
        <CommentLayerProvider value={layers}>
          <div
            ref={rootRef}
            tabIndex={-1}
            data-testid="diff-review-root"
            className={cn(
              "relative flex min-h-0 flex-1 flex-col border-t border-line outline-none",
              className,
            )}
            onKeyDown={onRootKeyDown}
          >
            {isNarrow && files.length > 0 && (
              <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setTreeOpen((o) => !o);
                  }}
                  className="btn btn-ghost"
                  data-testid="diff-file-sheet-trigger"
                >
                  <FileDiff className="size-4" />
                  {files.length} {files.length === 1 ? "file" : "files"}
                </button>
              </div>
            )}

            <div className="flex min-h-0 flex-1">
              {/* No files means no tree — an empty `--tint` column with a divider
            beside an error message reads as a panel that failed to load rather
            than as a scope with nothing in it. */}
              {!isNarrow && (loading || files.length > 0) && (
                <>
                  {/* A quiet panel a step below the content surface it sits beside,
                so the tree reads as chrome and the diff as the document.
                Composited: `--tint` 243 against `--content` 255.
                No `border-r` — the drag handle draws that hairline, and two
                would stack into a 2px rule under the cursor. */}
                  <aside
                    className="flex shrink-0 flex-col bg-tint"
                    style={{ width: `${String(treeWidth)}px` }}
                  >
                    {searchRow}
                    <div className="min-h-0 flex-1 overflow-hidden px-2 pb-4">
                      {loading ? <TreeSkeleton /> : tree}
                    </div>
                  </aside>
                  {/* Carries the tree's own surface, so the 9px hit area reads as
                part of the panel rather than as a white gap beside it. */}
                  <ResizeHandle
                    width={treeWidth}
                    onWidthChange={setTreeWidth}
                    min={TREE_MIN_WIDTH}
                    max={TREE_MAX_WIDTH}
                    className="bg-tint"
                  />
                </>
              )}

              <main className="flex min-w-0 flex-1 flex-col">
                {loading ? (
                  <DiffSkeleton />
                ) : diff.isError ? (
                  // A failed read must not claim that the working tree is clean.
                  <div
                    className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-13 text-t3"
                    data-testid="diff-error"
                  >
                    <span>Could not read this diff.</span>
                    <span className="max-w-prose text-12 break-words">{diff.error.message}</span>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => {
                        void diff.refetch();
                      }}
                      data-testid="diff-retry"
                    >
                      Retry
                    </button>
                  </div>
                ) : selected ? (
                  <>
                    <div
                      data-testid="diff-file-subheader"
                      className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3"
                    >
                      <span
                        className={cn("chip min", kindChipClass(selected.kind))}
                        title={selected.kind}
                      >
                        {kindLetter(selected.kind)}
                      </span>
                      <span className="min-w-0 truncate font-mono text-12">
                        {selected.oldPath ? (
                          <>
                            <span className="text-t3">{selected.oldPath}</span>
                            <span className="mx-1.5 text-t3">→</span>
                          </>
                        ) : null}
                        {/* The directory recedes, the filename carries. Twenty full
                      paths in uniform weight is why nothing scans. */}
                        <span className="text-t3">{dirOf(selected.path)}</span>
                        <span className="text-t1">{baseOf(selected.path)}</span>
                      </span>
                      <span className="ml-auto flex">
                        <DiffLineCounts file={selected} />
                      </span>
                    </div>
                    <ScrollArea className="min-h-0 flex-1">
                      <div className="pb-4" data-testid="diff-content-padding">
                        {diff.data?.snapshotId && (
                          <SnapshotFileView
                            key={`${diff.data.snapshotId}:${selected.path}`}
                            projectId={projectId}
                            taskId={taskId}
                            snapshotId={diff.data.snapshotId}
                            file={selected}
                            onExpired={refetchScope}
                            paneProps={{
                              viewType: isNarrow ? "unified" : "split",
                              comments: paneComments,
                              revealRequest:
                                reveal?.scopeKey === scopeKey && reveal.path === selected.path
                                  ? reveal.request
                                  : null,
                              onRevealResult: (result) => {
                                if (result.key !== reveal?.request.key) return;
                                if (!holdSwitch()) {
                                  setTypingId(null);
                                  setEditing({
                                    id: reveal.commentId,
                                    where:
                                      result.status === "unavailable" ? "navigator" : undefined,
                                  });
                                  if (result.status === "revealed") refocusRoot();
                                }
                                setReveal(null);
                              },
                              activeCommentId:
                                editing?.where === "navigator" ? null : (editing?.id ?? null),
                              onCommentActivate: (id) => {
                                if (!holdSwitch()) {
                                  setTypingId(null);
                                  setEditing({ id });
                                  refocusRoot();
                                }
                              },
                              onLineClick: addComment,
                            }}
                          />
                        )}
                      </div>
                    </ScrollArea>
                  </>
                ) : (
                  <div className="flex flex-1 items-center justify-center px-6 text-center text-13 text-t3">
                    {/* Neither pending, paused, erroring nor holding a file: the
                  query resolved, and the scope really is empty. */}
                    <SnapshotEmpty scope={scope} snapshotId={diff.data?.snapshotId ?? null} />
                  </div>
                )}
              </main>
            </div>

            {/* The file list on a narrow viewport: the whole review area, not a slab
          across the bottom half of it.
          A 60dvh sheet pinned to the bottom edge showed ~8 rows of a tree that
          routinely runs to hundreds, with the diff still lit above it and no
          way back except picking a file. Full height is the honest shape for a
          list that IS the navigation, and it gets the close control that a
          floating panel over live content needs. */}
            {isNarrow && treeOpen && (
              <div
                className="absolute inset-0 z-20 flex flex-col bg-content"
                data-testid="diff-file-panel"
              >
                <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-1.5">
                  <FileDiff className="size-4 text-t3" />
                  <span className="flex-1 text-13 text-t2">
                    {files.length} {files.length === 1 ? "file" : "files"}
                  </span>
                  <button
                    type="button"
                    className="iconbtn size-7"
                    aria-label="Close file list"
                    onClick={() => {
                      setTreeOpen(false);
                    }}
                    data-testid="diff-file-panel-close"
                  >
                    <X className="size-4" />
                  </button>
                </div>
                {searchRow}
                <div className="min-h-0 flex-1 overflow-hidden px-2 pb-4">{tree}</div>
              </div>
            )}

            {navigatorComment && (
              <div
                key={navigatorComment.id}
                ref={focusNavigatorCard}
                role="dialog"
                aria-label={`Comment on ${navigatorComment.file}:${String(navigatorComment.line)}`}
                tabIndex={-1}
                data-testid="diff-navigator-comment"
                className="absolute top-1/2 left-1/2 z-30 w-90 max-w-[calc(100%_-_24px)] -translate-x-1/2 -translate-y-1/2 rounded-12 bg-content shadow-md outline-none"
              >
                <div className="px-4 pt-3 font-mono text-12 break-words text-t3">
                  {navigatorComment.file}:{navigatorComment.line}
                </div>
                <CommentCard
                  key={navigatorComment.id}
                  {...navigatorComment}
                  autoFocus={false}
                  pending={submit.isPending}
                  uploading={uploading}
                />
              </div>
            )}

            <CommentBar
              items={scopeComments.map((comment, index) => ({
                id: comment.id,
                number: index + 1,
                label: `${comment.file}:${String(comment.line)}`,
                detail: comment.body.trim() || "New comment",
              }))}
              onReveal={(id) => {
                const comment = scopeComments.find((candidate) => candidate.id === id);
                if (comment) {
                  setTreeOpen(false);
                  setSearch("");
                  revealComment(comment);
                }
              }}
              onClear={clearComments}
              disabled={submit.isPending}
              uploading={uploading}
              keyboardInset={kbInset}
              action={{
                label: "Send",
                count: scopeComments.filter((comment) => !isBlankMarkdown(comment.body)).length,
                size: "sm",
                "data-testid": "diff-review-submit",
                disabled:
                  submit.isPending ||
                  uploading ||
                  (scopeComments.every((comment) => isBlankMarkdown(comment.body)) &&
                    isBlankMarkdown(feedback)),
                "aria-busy": submit.isPending || uploading,
                "data-uploading": uploading ? "true" : undefined,
                title: uploading ? "Waiting for an upload to finish" : undefined,
                pending: submit.isPending || uploading,
                icon: <MessageSquarePlus className="size-3.5" />,
                onClick: () => {
                  submitBatch();
                },
              }}
              surfaceNote={
                <SurfaceNoteField
                  value={feedback}
                  onChange={setFeedback}
                  composerRef={feedbackRef}
                  onSubmit={runPrimary}
                />
              }
            />
          </div>
        </CommentLayerProvider>
      </CommentUploadsProvider>
    </CommentProseProvider>
  );
}

function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i + 1);
}
function baseOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

export { dirOf, baseOf };

/** Stable file/line reading order shared by the navigator and gutter ordinals. */
export function orderDiffComments(
  comments: readonly DiffComment[],
  files: readonly { path: string; oldPath?: string }[],
): DiffComment[] {
  const index = (comment: DiffComment) => {
    const found = files.findIndex((file) => file.path === comment.file);
    return found < 0 ? Number.MAX_SAFE_INTEGER : found;
  };
  return [...comments].sort((a, b) => index(a) - index(b) || a.line - b.line);
}

/** Clear only the current review scope; overall feedback and other scopes are held separately. */
export function clearDiffCommentScope(
  comments: readonly DiffComment[],
  scopeKey: string,
): DiffComment[] {
  return comments.filter((comment) => comment.scopeKey !== scopeKey);
}
