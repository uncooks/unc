"use client";

import { errorText } from "@/lib/error-text";
import {
  useEffect,
  useId,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { Check, History, Pencil, RotateCcw } from "lucide-react";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import { RefHeader, RefHeaderAction } from "@/components/ref-header/ref-header";
import { SkeletonRows } from "@/components/ui/skeleton";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { Button } from "@/components/ui/button";
import {
  CommentProseProvider,
  CommentUploadsProvider,
  type CommentEditorHandle,
} from "@/components/inline-comment";
import { AnchorRail, RAIL_PIN_SIZE } from "@/components/comments/anchor-rail";
import { AnchoredCommentPopover } from "@/components/comments/anchored-comment-popover";
import { CommentBar } from "@/components/comments/comment-bar";
import { SurfaceNoteField } from "@/components/comments/surface-note-field";
import { useTrayNote } from "@/components/comments/use-tray-note";
import { WIREFRAME_COMMENT_LIMITS } from "@/lib/wireframe/comment-limits";
import { formatWireframeCommentsMessage } from "@/server/engine/messages/delivery";
import { CommentLayerProvider, useCommentLayerScope } from "@/components/comments/comment-layers";
import { useReviewRoot } from "@/hooks/use-review-root";
import {
  toggleCommentPopover,
  type CommentPopoverState,
} from "@/components/comments/popover-layout";
import { useWireframeCommentAnchors } from "@/components/wireframe/use-wireframe-comment-anchors";
import { useKeyboardInset } from "@/hooks/use-keyboard-inset";
import { useIsNarrow } from "@/hooks/use-mobile";
import {
  RefDrawerState,
  UNC_REF_DRAWER_CONTENT_CLASS,
  useRefQueryState,
} from "@/components/unc-ref-state";
import { useUncLink } from "@/contexts/unc-link";
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";
import { WireframeSurface } from "@/components/wireframe/wireframe-surface";
import { displayName, node, ROOT_ID } from "@/components/wireframe/model";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { cn } from "@/lib/utils";
import {
  wireframeElementLocalOffset,
  wireframeNoteCanvasPoint,
  type WireframeNoteAnchor,
} from "@/lib/wireframe/notes";

const HISTORY_PAGE_SIZE = 20;

/** The viewer's `p-6` on each side. */
const VIEWPORT_PADDING = 48;

interface PendingWireframeNote extends WireframeNoteAnchor {
  id: string;
  body: string;
}

export function WireframeBody({
  projectId,
  initialRef,
  wire,
  actingTaskId,
  onClose,
}: {
  projectId: string;
  initialRef: string;
  wire: string;
  actingTaskId?: string;
  onClose: () => void;
}) {
  const uncLink = useUncLink();
  const [viewRef, setViewRef] = useState(initialRef);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [notes, setNotes] = useState<PendingWireframeNote[]>([]);
  const [feedbackGeneration, setFeedbackGeneration] = useState(0);
  const [clears, setClears] = useState(0);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [active, setActive] = useState<CommentPopoverState | null>(null);
  const narrow = useIsNarrow();
  const keyboardInset = useKeyboardInset();
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitAttempt, setSubmitAttempt] = useState<{
    signature: string;
    commandId: string;
  } | null>(null);
  const queryInput = { projectId, ref: viewRef };
  const revision = trpc.wireframe.get.useQuery(queryInput, {
    retry: (failureCount, error) => error.data?.code !== "NOT_FOUND" && failureCount < 3,
  });
  const history = trpc.wireframe.listRevisions.useInfiniteQuery(
    { projectId, ref: wire, limit: HISTORY_PAGE_SIZE },
    { getNextPageParam: (page) => page.nextCursor ?? undefined },
  );
  const utils = trpc.useUtils();
  const { state, retry } = useRefQueryState(
    {
      isPending: revision.isPending,
      isError: revision.isError,
      data: revision.data,
      isMissing: revision.error?.data?.code === "NOT_FOUND",
    },
    {
      reset: () => {
        void utils.wireframe.get.reset(queryInput);
      },
    },
  );
  const revisions = history.data?.pages.flatMap((page) => page.items) ?? [];
  // History lists the newest revision first, so its head is the current one.
  // `initialRef` may pin an older revision.
  const currentRef = revisions[0]?.ref ?? null;
  const isViewingCurrent = viewRef === currentRef;
  const root = useMemo(
    () => (revision.data ? node(revision.data.document.elements, ROOT_ID) : null),
    [revision.data],
  );
  useEffect(() => {
    if (!viewport) return;
    const observer = new ResizeObserver(() => {
      setViewportWidth(viewport.clientWidth - VIEWPORT_PADDING);
    });
    observer.observe(viewport);
    return () => {
      observer.disconnect();
    };
  }, [viewport]);
  const scale = root && viewportWidth > 0 && viewportWidth < root.w ? viewportWidth / root.w : 1;
  const submitComments = trpc.wireframe.submitComments.useMutation();
  // The notes are this drawer's state, so their uploads belong to this instance.
  const instanceId = useId();
  const owner = `wireframe-notes:${wire}:${instanceId}`;
  const uploadOwnership = useComposerUploadOwnership(owner, {
    storage: "page",
  });
  // Clear only discards uploads no remaining editor holds; history navigation
  // resets both the notes and the general comment before this effect runs.
  useEffect(() => {
    if (clears > 0) void uploadOwnership?.discardAll();
  }, [clears, uploadOwnership]);
  const canAddNotes = Boolean(actingTaskId && revision.data);
  // Read the open editor directly: prose changes settle after a short debounce.
  const [noteHandles] = useState(() => new Map<string, RefObject<CommentEditorHandle | null>>());
  const anchors = useWireframeCommentAnchors({
    notes,
    elements: revision.data?.document.elements,
    frame,
    viewport,
    scale,
  });
  const orderedNotes = useMemo(
    () =>
      notes.toSorted((a, b) => {
        const left = anchors.get(a.id)?.last;
        const right = anchors.get(b.id)?.last;
        return (left?.top ?? 0) - (right?.top ?? 0) || (left?.left ?? 0) - (right?.left ?? 0);
      }),
    [notes, anchors],
  );
  const activeNote = notes.find((note) => note.id === active?.id);
  const prose = useMemo(
    () => ({
      projectId,
      taskId: actingTaskId,
      attachesDocuments: true,
      onUploaded: (ids: string[]) => {
        uploadOwnership?.add(ids);
      },
    }),
    [projectId, actingTaskId, uploadOwnership],
  );
  const filledNotes = notes.filter((note) => !isBlankMarkdown(note.body));
  const { root: reviewRoot, rootRef: reviewRootRef } = useReviewRoot();
  const layers = useCommentLayerScope();
  function prepareBatch(markdown: string, drafts = notes) {
    const feedback = isBlankMarkdown(markdown) ? undefined : markdown.trim();
    const comments = drafts.flatMap(({ elementId, offsetX, offsetY, body }) =>
      isBlankMarkdown(body) ? [] : [{ elementId, offsetX, offsetY, body: body.trim() }],
    );
    return { comments, ...(feedback === undefined ? {} : { feedback }) };
  }
  type Batch = ReturnType<typeof prepareBatch>;
  function limitReason({ comments, feedback }: Batch) {
    if (comments.length + Number(feedback !== undefined) > WIREFRAME_COMMENT_LIMITS.comments)
      return "A batch can contain at most 32 comments.";
    if (
      comments.some(({ body }) => noteBytes(body) > WIREFRAME_COMMENT_LIMITS.bodyBytes) ||
      (feedback !== undefined && noteBytes(feedback) > WIREFRAME_COMMENT_LIMITS.bodyBytes)
    )
      return "Each comment must fit within 4,096 UTF-8 bytes.";
    const source = revision.data;
    if (source) {
      const delivery = formatWireframeCommentsMessage({
        ref: source.ref,
        feedback,
        comments: comments.map((comment) => ({
          ...comment,
          elementName: displayName(node(source.document.elements, comment.elementId)),
        })),
      });
      if (new TextEncoder().encode(delivery).byteLength > WIREFRAME_COMMENT_LIMITS.payloadBytes)
        return "Formatted comments must fit within 192 KiB.";
    }
    return null;
  }
  const note = useTrayNote<Batch>({
    owner,
    field: "feedback",
    root: reviewRoot,
    layers,
    blocked: !canAddNotes || submitComments.isPending,
    discardUploads: (ids) => {
      void uploadOwnership?.discardUploaded(ids);
    },
    prepare: (markdown) => {
      const payload = prepareBatch(markdown);
      return payload.comments.length || payload.feedback !== undefined
        ? { kind: "submit", payload }
        : { kind: "empty" };
    },
    limits: limitReason,
    submit: sendComments,
  });
  const { discard, readLive } = note;
  const busy = submitComments.isPending || note.uploading;
  useEffect(() => uploadOwnership?.holdText(readLive), [uploadOwnership, readLive]);
  useEffect(
    () => () => {
      discard();
      queueMicrotask(() => void uploadOwnership?.discardAll());
    },
    [discard, uploadOwnership],
  );

  function noteHandle(id: string): RefObject<CommentEditorHandle | null> {
    let handle = noteHandles.get(id);
    if (!handle) {
      handle = { current: null };
      noteHandles.set(id, handle);
    }
    return handle;
  }

  function removeNote(id: string) {
    noteHandles.get(id)?.current?.cancel();
    noteHandles.delete(id);
    setNotes((current) => current.filter((note) => note.id !== id));
    setActive((current) => (current?.id === id ? null : current));
    setSubmitError(null);
  }

  function openNote(id: string, toggle = false) {
    if (submitComments.isPending || note.holdSwitch()) return;
    if (active?.id !== id) noteHandles.get(active?.id ?? "")?.current?.close();
    const anchor = anchors.get(id);
    if (!toggle && anchor && viewport) {
      const center = anchor.last;
      const top = Math.max(0, center.top - viewport.clientHeight / 3);
      let left = viewport.scrollLeft;
      if (
        center.left < viewport.scrollLeft + 40 ||
        center.right > viewport.scrollLeft + viewport.clientWidth - 24
      ) {
        left = Math.max(0, center.left - viewport.clientWidth / 2);
      }
      viewport.scrollTo({ top, left });
    }
    if (toggle && active?.id === id) {
      noteHandles.get(id)?.current?.close();
      setActive(null);
    } else setActive(toggle ? toggleCommentPopover(active, id) : { id, mode: "read" });
  }

  function navigateToRef(ref: string) {
    if (busy || note.holdSwitch()) return;
    noteHandles.get(active?.id ?? "")?.current?.cancel();
    setActive(null);
    setViewRef(ref);
    setNotes([]);
    discard();
    setFeedbackGeneration((generation) => generation + 1);
    setClears((count) => count + 1);
    noteHandles.clear();
    setSubmitAttempt(null);
    setSubmitError(null);
  }

  function addNote(event: ReactMouseEvent<HTMLDivElement>) {
    if (!canAddNotes || submitComments.isPending || !revision.data || note.holdSwitch()) return;
    const target =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-wireframe-id]")
        : null;
    const elementId = target?.dataset.wireframeId;
    if (!target || !elementId) return;
    const liveFeedback = readLive();
    if (
      notes.length + Number(!isBlankMarkdown(liveFeedback)) >=
      WIREFRAME_COMMENT_LIMITS.comments
    ) {
      toast.error("A batch can contain at most 32 comments");
      return;
    }
    const element = node(revision.data.document.elements, elementId);
    const offset = wireframeElementLocalOffset(element, target.getBoundingClientRect(), {
      x: event.clientX,
      y: event.clientY,
    });
    noteHandles.get(active?.id ?? "")?.current?.close();
    const id = crypto.randomUUID();
    setNotes((current) => [...current, { id, elementId, ...offset, body: "" }]);
    setActive({ id, mode: "edit" });
    setSubmitError(null);
  }

  function sendFromButton() {
    // A pointer press may close an anchored comment; include its live text.
    const live = notes.map((comment) => ({
      ...comment,
      body: noteHandles.get(comment.id)?.current?.getBody() ?? comment.body,
    }));
    const batch = prepareBatch(note.flush(), live);
    if ((batch.comments.length || batch.feedback !== undefined) && !limitReason(batch))
      void sendComments(batch);
  }

  async function sendComments(batch: Batch) {
    if (!actingTaskId || !revision.data || busy) return;
    const { comments, feedback } = batch;
    const signature = JSON.stringify({ ref: revision.data.ref, ...batch });
    const attempt =
      submitAttempt?.signature === signature
        ? submitAttempt
        : { signature, commandId: crypto.randomUUID() };
    setSubmitAttempt(attempt);
    setSubmitError(null);
    const request = {
      projectId,
      taskId: actingTaskId,
      ref: revision.data.ref,
      commandId: attempt.commandId,
      ...batch,
    };
    const send = async () => {
      await submitComments.mutateAsync(request);
      return true;
    };
    try {
      // A send carries every note, so nothing else holds an upload afterwards.
      await (uploadOwnership
        ? uploadOwnership.track(
            [...comments.map((comment) => comment.body), ...(feedback ? [feedback] : [])].join(
              "\n\n",
            ),
            send,
            () => "",
          )
        : send());
      setSubmitAttempt(null);
      noteHandles.get(active?.id ?? "")?.current?.cancel();
      setActive(null);
      setNotes([]);
      discard();
      noteHandles.clear();
      setSubmitError(null);
      await utils.task.snapshot.invalidate({ projectId, taskId: actingTaskId });
      toast.success("Wireframe comments sent");
      onClose();
    } catch (error) {
      const message = errorText(error, "Could not send wireframe comments");
      setSubmitError(message);
      toast.error(message);
    }
  }

  const header = (
    <RefHeader
      surface="drawer"
      kind="wireframe"
      kindLabel="Wireframe"
      title={revision.data?.title ?? "Wireframe"}
      refValue={revision.data?.ref ?? viewRef}
      description={
        revision.data?.rationale ? (
          <span className="whitespace-pre-wrap">{revision.data.rationale}</span>
        ) : undefined
      }
      viewControls={
        <RefHeaderAction
          label="History"
          icon={<History className="size-3.5" aria-hidden="true" />}
          labelled
          pressed={historyOpen}
          onClick={() => {
            setHistoryOpen((open) => !open);
          }}
        />
      }
      actions={
        <RefHeaderAction
          label="Edit"
          icon={<Pencil className="size-3.5" aria-hidden="true" />}
          labelled
          variant="primary"
          disabled={!revision.data || !uncLink || busy}
          onClick={() => {
            if (!revision.data || !uncLink) return;
            uncLink.editWireframe({
              projectId,
              ref: revision.data.ref,
              wire,
              sourceTaskId: actingTaskId,
            });
            onClose();
          }}
        />
      }
    />
  );

  return (
    <CommentProseProvider value={prose}>
      <CommentUploadsProvider beginBatch={note.beginBatch}>
        <RefDrawerContent
          ref={setHost}
          className={cn(UNC_REF_DRAWER_CONTENT_CLASS, "lg:max-w-[70vw]")}
          data-testid="wireframe-drawer"
          header={header}
        >
          <CommentLayerProvider value={layers}>
            <div
              ref={reviewRootRef}
              tabIndex={-1}
              onKeyDown={note.onRootKeyDown}
              className="flex min-h-0 flex-1 flex-col outline-none"
              data-testid="wireframe-review"
            >
              {state !== "ready" || !revision.data || !root ? (
                <RefDrawerState
                  state={state === "ready" ? "missing" : state}
                  label={viewRef}
                  missingText="Wireframe not found"
                  onRetry={retry}
                />
              ) : (
                <div className="flex min-h-0 flex-1" data-wireframe-viewer>
                  <div className="relative flex min-w-0 flex-1">
                    <div
                      ref={setViewport}
                      data-testid="wireframe-viewport"
                      className="min-w-0 flex-1 overflow-auto bg-[var(--bg)] p-6"
                    >
                      {/* The frame takes the scaled size; the surface keeps its own
                  pixel size and is scaled from the corner into it. */}
                      <div
                        ref={setFrame}
                        className="relative mx-auto ring-1 ring-line"
                        style={{ width: root.w * scale, height: root.h * scale }}
                      >
                        <WireframeSurface
                          elements={revision.data.document.elements}
                          theme={revision.data.document.theme}
                          mode="viewer"
                          aria-label={`${revision.data.title}, revision ${String(revision.data.version)}`}
                          onClick={addNote}
                          data-note-mode={canAddNotes ? true : undefined}
                          className={canAddNotes ? "cursor-crosshair" : undefined}
                          style={
                            scale < 1
                              ? {
                                  transform: `scale(${String(scale)})`,
                                  transformOrigin: "top left",
                                }
                              : undefined
                          }
                        >
                          {canAddNotes
                            ? orderedNotes.map((note, index) => {
                                const point = wireframeNoteCanvasPoint(
                                  revision.data.document.elements,
                                  note,
                                );
                                return (
                                  <button
                                    key={note.id}
                                    type="button"
                                    aria-label={`Comment ${String(index + 1)} on ${displayName(node(revision.data.document.elements, note.elementId))}`}
                                    aria-expanded={active?.id === note.id}
                                    data-testid="wireframe-note-marker"
                                    data-note-id={note.id}
                                    className="wireframe-comment-dot"
                                    disabled={submitComments.isPending}
                                    style={{
                                      left: point.x,
                                      top: point.y,
                                      scale: String(1 / scale),
                                      translate: "-50% -50%",
                                    }}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      openNote(note.id, true);
                                    }}
                                  >
                                    <span className="wireframe-comment-dot-face" aria-hidden />
                                  </button>
                                );
                              })
                            : null}
                        </WireframeSurface>
                      </div>
                    </div>
                    <AnchorRail
                      anchors={orderedNotes.flatMap((note, index) => {
                        const anchor = anchors.get(note.id);
                        const center = anchor ? (anchor.top + anchor.bottom) / 2 : 0;
                        return anchor
                          ? [
                              {
                                id: note.id,
                                top: center - RAIL_PIN_SIZE / 2,
                                bottom: center + RAIL_PIN_SIZE / 2,
                                face: String(index + 1),
                                label: `Open comment ${String(index + 1)}`,
                              },
                            ]
                          : [];
                      })}
                      scrollRoot={viewport}
                      label="Wireframe comments"
                      activeId={active?.id}
                      disabled={busy}
                      onActivate={(id) => {
                        openNote(id);
                      }}
                    />
                  </div>
                  {historyOpen ? (
                    <aside
                      className="w-64 shrink-0 overflow-y-auto border-l border-line bg-content p-3"
                      aria-label="Wireframe revision history"
                    >
                      <Button
                        type="button"
                        size="sm"
                        variant={isViewingCurrent ? "secondary" : "ghost"}
                        className="mb-2 w-full justify-start"
                        disabled={currentRef === null}
                        onClick={() => {
                          if (currentRef !== null) navigateToRef(currentRef);
                        }}
                      >
                        <RotateCcw className="size-3.5" />
                        Current revision
                      </Button>
                      <div className="space-y-1">
                        {revisions.map((item) => {
                          const selected = !isViewingCurrent && viewRef === item.ref;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              aria-pressed={selected}
                              className={cn(
                                "flex w-full items-start gap-2 rounded-[var(--radius-8)] px-2.5 py-2 text-left hover:bg-bubble",
                                selected && "bg-bubble",
                              )}
                              onClick={() => {
                                navigateToRef(item.ref);
                              }}
                            >
                              <span className="mt-0.5 w-7 shrink-0 font-mono text-11 text-t3">
                                v{String(item.version)}
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-12 text-t1">
                                  {item.rationale}
                                </span>
                                <span className="block text-11 text-t3">
                                  {new Date(item.createdAt).toLocaleDateString()}
                                </span>
                              </span>
                              {selected ? <Check className="mt-0.5 size-3.5 shrink-0" /> : null}
                            </button>
                          );
                        })}
                      </div>
                      {history.isPending ? (
                        <SkeletonRows widths={[70, 54, 62]} rowClassName="min-h-12 px-2.5 py-2" />
                      ) : null}
                      {history.isError ? (
                        <p className="mt-3 text-11 text-[var(--tone-error)]" role="alert">
                          Could not load revision history.
                        </p>
                      ) : null}
                      {history.hasNextPage ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="mt-2 w-full"
                          disabled={history.isFetchingNextPage}
                          onClick={() => {
                            void history.fetchNextPage();
                          }}
                        >
                          Load older
                        </Button>
                      ) : null}
                    </aside>
                  ) : null}
                </div>
              )}
              {state === "ready" && revision.data && canAddNotes ? (
                <>
                  <AnchoredCommentPopover
                    anchor={active ? (anchors.get(active.id) ?? null) : null}
                    anchorKind="point"
                    scrollRoot={viewport}
                    contentRoot={frame}
                    host={host}
                    mode={active?.mode ?? "read"}
                    narrow={narrow}
                    keyboardInset={keyboardInset}
                    editorRef={activeNote ? noteHandle(activeNote.id) : undefined}
                    returnFocus={reviewRoot}
                    onClose={() => {
                      setActive(null);
                    }}
                    ignoreOutsidePress={(event) =>
                      event.target instanceof Element &&
                      event.target.closest(".wireframe-comment-dot") !== null
                    }
                    card={{
                      body: activeNote?.body ?? "",
                      pending: submitComments.isPending,
                      uploading: note.uploading,
                      onSave: (body) => {
                        if (!activeNote) return;
                        setNotes((current) =>
                          current.map((note) =>
                            note.id === activeNote.id ? { ...note, body } : note,
                          ),
                        );
                        setSubmitError(null);
                      },
                      onDraftChange: (body) => {
                        if (!activeNote) return;
                        setNotes((current) =>
                          current.map((note) =>
                            note.id === activeNote.id ? { ...note, body } : note,
                          ),
                        );
                        setSubmitError(null);
                      },
                      onRemove: () => {
                        if (activeNote) removeNote(activeNote.id);
                      },
                    }}
                  />
                  <div data-testid="wireframe-note-composer">
                    {submitError ? (
                      <p className="px-4 py-2 text-12 text-tone-error" role="alert">
                        {submitError}
                      </p>
                    ) : null}
                    <CommentBar
                      verb="send"
                      hint="Click an element to add a comment."
                      disabledReason={note.disabledReason}
                      items={orderedNotes.map((note) => ({
                        id: note.id,
                        label: note.body || "New comment",
                        anchor: displayName(node(revision.data.document.elements, note.elementId)),
                        detail: `(${String(note.offsetX)}, ${String(note.offsetY)}) px`,
                      }))}
                      onReveal={(id) => {
                        openNote(id);
                      }}
                      onClear={() => {
                        if (busy) return;
                        noteHandles.get(active?.id ?? "")?.current?.cancel();
                        setActive(null);
                        setNotes([]);
                        noteHandles.clear();
                        setClears((count) => count + 1);
                        setSubmitError(null);
                      }}
                      disabled={submitComments.isPending}
                      uploading={note.uploading}
                      surfaceNote={
                        <SurfaceNoteField
                          key={feedbackGeneration}
                          {...note.fieldProps}
                          disabled={submitComments.isPending}
                        />
                      }
                      action={{
                        count: filledNotes.length,
                        pending: submitComments.isPending,
                        disabled: busy || (filledNotes.length === 0 && note.empty),
                        onClick: sendFromButton,
                      }}
                    />
                  </div>
                </>
              ) : null}
            </div>
          </CommentLayerProvider>
        </RefDrawerContent>
      </CommentUploadsProvider>
    </CommentProseProvider>
  );
}

function noteBytes(body: string): number {
  return new TextEncoder().encode(body.trim()).byteLength;
}
