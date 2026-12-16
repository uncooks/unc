"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { toast } from "sonner";
import { errorText } from "@/lib/error-text";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { codeSelectionLines } from "@/lib/comment-source-line";
import { formatArtifactCommentsMessage } from "@/lib/artifact-view";
import {
  CommentProseProvider,
  CommentUploadsProvider,
  type CommentEditorHandle,
  type CommentUploadGate,
} from "@/components/inline-comment";
import { PlanReview, type PlanComment, type PlanReviewHandle } from "@/components/plan-review";
import { useRegionCommentActions } from "@/components/comments/use-region-comment-actions";
import { CommentBar } from "@/components/comments/comment-bar";
import { SurfaceNoteField } from "@/components/comments/surface-note-field";
import { CommentLayerProvider, useCommentLayerScope } from "@/components/comments/comment-layers";
import { useReviewRoot } from "@/hooks/use-review-root";
import { useTrayNote } from "@/components/comments/use-tray-note";
import { useCommandDraftStore } from "@/components/command-draft-provider";
import { AnchoredCommentPopover } from "@/components/comments/anchored-comment-popover";
import {
  toggleCommentPopover,
  type CommentPopoverState,
} from "@/components/comments/popover-layout";
import { clientRectToContentRect } from "@/components/comments/use-text-comment-anchors";
import type { TextAnchorMeasurement } from "@/components/comments/types";
import { ZoomPan, type ZoomPanHandle } from "@/components/zoom-pan";
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";
import { useSubmitCommand } from "@/hooks/use-submit-command";
import { useKeyboardInset } from "@/hooks/use-keyboard-inset";
import { useIsNarrow } from "@/hooks/use-mobile";

const MAX_PINS = 32;

/**
 * What the dialog asks the comment surface before it closes, swaps or steps
 * away from the artifact. `busy` is an upload or a send in flight: nothing may
 * tear the surface down then. `dirty` is any unsent draft.
 */
export interface ArtifactCommentGate {
  busy: () => boolean;
  dirty: () => boolean;
  /** Hands focus back to an uploading editor, when there is one. */
  hold: () => void;
}

interface ArtifactPin {
  id: string;
  /** Position as a fraction of the image's width and height. */
  fx: number;
  fy: number;
  body: string;
}

interface ArtifactComments {
  projectId: string;
  taskId: string;
  regions: PlanComment[];
  pins: ArtifactPin[];
  sending: boolean;
  uploadGate: CommentUploadGate;
  bindReview: (handle: PlanReviewHandle | null) => void;
  bindZoom: (handle: ZoomPanHandle | null) => void;
  resetZoom: () => void;
  regionActions: ReturnType<typeof useRegionCommentActions>;
  addUploads: (ids: string[]) => void;
  holdText: (read: () => string) => () => void;
  imageSize: { width: number; height: number } | null;
  setImageSize: (size: { width: number; height: number }) => void;
  activePin: CommentPopoverState | null;
  setActivePin: (state: CommentPopoverState | null) => void;
  /** The open pin card's editor; one card is mounted at a time. */
  pinEditor: RefObject<CommentEditorHandle | null>;
  addPin: (fx: number, fy: number) => void;
  updatePin: (id: string, body: string) => void;
  removePin: (id: string) => void;
  /** The image surface reveals a pin: it resets its zoom when the pin is out of view. */
  bindRevealPin: (reveal: ((id: string) => void) | null) => void;
  /** The surface's review root: focus returns there when a comment closes. */
  reviewRoot: HTMLElement | null;
}

const ArtifactCommentsContext = createContext<ArtifactComments | null>(null);

function useArtifactComments(): ArtifactComments {
  const comments = useContext(ArtifactCommentsContext);
  if (!comments) throw new Error("ArtifactCommentSurface is required");
  return comments;
}

/**
 * Comments on one artifact, sent as one message to the artifact's own task
 * chat: region comments on text, pins on an image, and a general note. The
 * surface owns the drafts, their uploads and the Send; the commentable body
 * below it (`ArtifactRegionReview`, `ArtifactImageReview`) reads them from
 * context.
 */
export function ArtifactCommentSurface({
  projectId,
  taskId,
  artifactId,
  title,
  artifactRef,
  kind,
  gateRef,
  onSent,
  children,
}: {
  projectId: string;
  taskId: string;
  artifactId: string;
  title: string;
  artifactRef: string | null;
  kind: "region" | "image";
  gateRef: RefObject<ArtifactCommentGate | null>;
  onSent: () => void;
  children: ReactNode;
}) {
  const [regions, setRegions] = useState<PlanComment[]>([]);
  const [, setEditingId] = useState<string | null>(null);
  const regionActions = useRegionCommentActions(setRegions, setEditingId);
  const [pins, setPins] = useState<ArtifactPin[]>([]);
  const [activePin, setActivePin] = useState<CommentPopoverState | null>(null);
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const reviewRef = useRef<PlanReviewHandle | null>(null);
  const zoomRef = useRef<ZoomPanHandle | null>(null);
  const revealPinRef = useRef<((id: string) => void) | null>(null);
  const bindReview = useCallback((handle: PlanReviewHandle | null) => {
    reviewRef.current = handle;
  }, []);
  const bindZoom = useCallback((handle: ZoomPanHandle | null) => {
    zoomRef.current = handle;
  }, []);
  const resetZoom = useCallback(() => {
    zoomRef.current?.reset();
  }, []);
  const bindRevealPin = useCallback((reveal: ((id: string) => void) | null) => {
    revealPinRef.current = reveal;
  }, []);
  const pinEditor = useRef<CommentEditorHandle | null>(null);
  const submitCommand = useSubmitCommand();
  // The drafts are this surface's state, so their uploads belong to this instance.
  const instanceId = useId();
  const owner = `artifact-comments:${artifactId}:${instanceId}`;
  const uploadOwnership = useComposerUploadOwnership(owner, { storage: "page" });
  const drafts = useCommandDraftStore();
  const { root: reviewRoot, rootRef: reviewRootRef } = useReviewRoot();
  const layers = useCommentLayerScope();
  const addUploads = useCallback(
    (ids: string[]) => {
      uploadOwnership?.add(ids);
    },
    [uploadOwnership],
  );
  const holdText = useCallback(
    (read: () => string) => uploadOwnership?.holdText(read) ?? (() => undefined),
    [uploadOwnership],
  );
  const prepareText = (markdown: string, pinBodies = pins) => {
    if (
      isBlankMarkdown(markdown) &&
      !regions.some((comment) => !isBlankMarkdown(comment.body)) &&
      !pinBodies.some((pin) => !isBlankMarkdown(pin.body))
    )
      return null;
    return formatArtifactCommentsMessage({
      title,
      ref: artifactRef,
      regions,
      points: imageSize
        ? pinBodies.map((pin) => ({
            x: Math.round(pin.fx * imageSize.width),
            y: Math.round(pin.fy * imageSize.height),
            body: pin.body,
          }))
        : [],
      note: markdown,
    });
  };
  const limitReason = (text: string) =>
    text.length > 65535 ? "Comments must fit in a message of 65,535 characters." : null;
  const note = useTrayNote<string>({
    owner,
    field: "note",
    root: reviewRoot,
    layers,
    blocked: sending,
    prepare: (markdown) => {
      const text = prepareText(markdown);
      return text === null ? { kind: "empty" } : { kind: "submit", payload: text };
    },
    limits: limitReason,
    submit: send,
    discardUploads: (ids) => {
      void uploadOwnership?.discardUploaded(ids);
    },
  });
  const { discard, readLive, holdSwitch } = note;
  const uploadGate: CommentUploadGate = useMemo(
    () => ({ uploading: note.uploading, report: () => undefined, holdSwitch }),
    [note.uploading, holdSwitch],
  );
  useEffect(() => holdText(readLive), [holdText, readLive]);
  // Dismissal or a step to another artifact drops the drafts; their files go with them.
  useEffect(
    () => () => {
      discard();
      queueMicrotask(() => void uploadOwnership?.discardAll());
    },
    [discard, uploadOwnership],
  );

  const dirtyAnchors = regions.length > 0 || pins.length > 0;
  useEffect(() => {
    gateRef.current = {
      busy: () => drafts.trayNotes.isUploading(owner) || sendingRef.current,
      dirty: () => dirtyAnchors || !isBlankMarkdown(readLive()),
      hold: holdSwitch,
    };
    return () => {
      gateRef.current = null;
    };
  }, [gateRef, drafts, owner, dirtyAnchors, readLive, holdSwitch]);

  const addPin = useCallback(
    (fx: number, fy: number) => {
      if (sendingRef.current || uploadGate.uploading) {
        uploadGate.holdSwitch();
        return;
      }
      if (pins.length >= MAX_PINS) {
        toast.error(`An image can carry at most ${String(MAX_PINS)} comments`);
        return;
      }
      pinEditor.current?.close();
      const id = crypto.randomUUID();
      setPins((current) => [...current, { id, fx, fy, body: "" }]);
      setActivePin({ id, mode: "edit" });
    },
    [pins.length, uploadGate],
  );
  const updatePin = useCallback((id: string, body: string) => {
    setPins((current) => current.map((pin) => (pin.id === id ? { ...pin, body } : pin)));
  }, []);
  const removePin = useCallback(
    (id: string) => {
      if (activePin?.id === id) pinEditor.current?.cancel();
      setPins((current) => current.filter((pin) => pin.id !== id));
      setActivePin((current) => (current?.id === id ? null : current));
    },
    [activePin],
  );

  const filledCount =
    regions.filter((comment) => !isBlankMarkdown(comment.body)).length +
    pins.filter((pin) => !isBlankMarkdown(pin.body)).length;
  const busy = sending || uploadGate.uploading;

  function clearDrafts() {
    reviewRef.current?.close();
    pinEditor.current?.cancel();
    setActivePin(null);
    setRegions([]);
    setEditingId(null);
    setPins([]);
  }

  async function send(text: string) {
    if (sendingRef.current || drafts.trayNotes.isUploading(owner)) return;
    sendingRef.current = true;
    setSending(true);
    let sent = false;
    try {
      reviewRef.current?.close();
      const enqueue = async () => {
        const result = await submitCommand({
          kind: "sendCoordinatorInput",
          projectId,
          taskId,
          ownerRef: taskId,
          surface: "chat",
          label: text,
          draftFields: [],
          input: { projectId, taskId, text, commandId: crypto.randomUUID() },
        });
        if (!result.ok) toast.error("Comments not sent", { description: result.error });
        return result.ok;
      };
      // One message carries every draft, so nothing holds an upload afterwards.
      sent = await (uploadOwnership ? uploadOwnership.track(text, enqueue, () => "") : enqueue());
      if (sent) {
        clearDrafts();
        discard();
      }
    } catch (error) {
      toast.error("Comments not sent", {
        description: errorText(error, "Could not queue the comments"),
      });
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
    if (sent) onSent();
  }

  function sendFromButton() {
    // A pointer press can close an anchored editor; include its live text.
    const pinBodies = pins.map((pin) => ({
      ...pin,
      body: (pin.id === activePin?.id ? pinEditor.current?.getBody() : undefined) ?? pin.body,
    }));
    const text = prepareText(note.flush(), pinBodies);
    if (text !== null && !limitReason(text)) void send(text);
  }

  const comments: ArtifactComments = {
    reviewRoot,
    projectId,
    taskId,
    regions,
    pins,
    sending,
    uploadGate,
    bindReview,
    bindZoom,
    resetZoom,
    regionActions,
    addUploads,
    holdText,
    imageSize,
    setImageSize,
    activePin,
    setActivePin,
    pinEditor,
    addPin,
    updatePin,
    removePin,
    bindRevealPin,
  };

  const items =
    kind === "region"
      ? regions
          .filter((comment) => comment.quote.trim())
          .toSorted((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity))
          .map((comment, index) => ({
            id: comment.id,
            number: index + 1,
            label: comment.body || "New comment",
            anchor: comment.line === undefined ? undefined : `Line ${String(comment.line)}`,
            detail: comment.quote,
          }))
      : pins.map((pin, index) => ({
          id: pin.id,
          number: index + 1,
          label: pin.body || "New comment",
          anchor: imageSize
            ? `(${String(Math.round(pin.fx * imageSize.width))}, ${String(Math.round(pin.fy * imageSize.height))}) px`
            : undefined,
        }));

  return (
    <CommentUploadsProvider beginBatch={note.beginBatch}>
      <CommentProseProvider value={{ projectId, taskId, onUploaded: addUploads }}>
        <CommentLayerProvider value={layers}>
          <div
            ref={reviewRootRef}
            tabIndex={-1}
            onKeyDown={note.onRootKeyDown}
            className="flex min-h-0 flex-1 flex-col gap-2 outline-none"
            data-testid="artifact-comments"
          >
            <ArtifactCommentsContext.Provider value={comments}>
              {children}
            </ArtifactCommentsContext.Provider>
            <CommentBar
              verb="send"
              disabledReason={note.disabledReason}
              hint={
                kind === "region"
                  ? "Select text to add a comment."
                  : "Click the image to add a comment."
              }
              items={items}
              onReveal={(id) => {
                if (kind === "region") reviewRef.current?.reveal(id);
                else revealPinRef.current?.(id);
              }}
              onClear={() => {
                if (busy) {
                  uploadGate.holdSwitch();
                  return;
                }
                clearDrafts();
                void uploadOwnership?.discardAll();
              }}
              disabled={sending}
              uploading={note.uploading}
              surfaceNote={<SurfaceNoteField {...note.fieldProps} disabled={sending} />}
              action={{
                count: filledCount,
                pending: sending,
                "data-testid": "artifact-comments-send",
                disabled: busy || (filledCount === 0 && note.empty),
                onClick: sendFromButton,
              }}
            />
          </div>
        </CommentLayerProvider>
      </CommentProseProvider>
    </CommentUploadsProvider>
  );
}

/** Markdown or a text file through the region-comment adapter, in its own scroll area. */
export function ArtifactRegionReview({
  content,
  rawText,
  repoUrl,
  defaultBranch,
}: {
  content: string;
  /** A text file: lines count within its one code block, and the fence cap is lifted. */
  rawText: boolean;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}) {
  const {
    bindReview,
    projectId,
    taskId,
    regions,
    sending,
    regionActions,
    addUploads,
    holdText,
    uploadGate,
    reviewRoot,
  } = useArtifactComments();
  return (
    <PlanReview
      returnFocus={reviewRoot}
      ref={bindReview}
      content={content}
      projectId={projectId}
      taskId={taskId}
      repoUrl={repoUrl}
      defaultBranch={defaultBranch}
      comments={regions}
      onAddComment={sending ? undefined : regionActions.add}
      onEditComment={regionActions.edit}
      onRemoveComment={regionActions.remove}
      onUploaded={addUploads}
      holdText={holdText}
      uploadGate={uploadGate}
      pending={sending}
      className={rawText ? "md-prose-file" : undefined}
      selectionLines={rawText ? codeSelectionLines : undefined}
    />
  );
}

/**
 * The screenshot viewer with comment pins. A tap on the image places a pin;
 * pins sit in the zoomed content, counter-scaled so they keep their size, and
 * their card stays inside the clipped zoom surface.
 */
export function ArtifactImageReview({ src, alt }: { src: string; alt: string }) {
  const {
    pins,
    activePin,
    setActivePin,
    imageSize,
    setImageSize,
    uploadGate,
    sending,
    pinEditor,
    bindRevealPin,
    bindZoom,
    resetZoom,
    addPin,
    updatePin,
    removePin,
    reviewRoot,
  } = useArtifactComments();
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [surface, setSurface] = useState<{ width: number; height: number } | null>(null);
  const [transform, setTransform] = useState({ zoom: 1, x: 0, y: 0 });
  const [anchors, setAnchors] = useState<ReadonlyMap<string, TextAnchorMeasurement>>(new Map());
  const narrow = useIsNarrow();
  const keyboardInset = useKeyboardInset();

  useEffect(() => {
    if (!root) return;
    const measure = () => {
      setSurface({ width: root.clientWidth, height: root.clientHeight });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    measure();
    return () => {
      observer.disconnect();
    };
  }, [root]);

  // The fitted box the image and its pins share: contain, never upscaled.
  const fit =
    imageSize && surface && imageSize.width > 0 && imageSize.height > 0
      ? Math.min(1, surface.width / imageSize.width, surface.height / imageSize.height)
      : null;
  const box =
    fit !== null && imageSize
      ? { width: imageSize.width * fit, height: imageSize.height * fit }
      : { width: 0, height: 0 };

  useEffect(() => {
    if (!root || !frame) return;
    let scheduled: number | null = null;
    const measure = () => {
      scheduled = null;
      const next = new Map<string, TextAnchorMeasurement>();
      for (const node of frame.querySelectorAll<HTMLElement>("[data-artifact-pin]")) {
        const id = node.dataset.artifactPin;
        if (!id) continue;
        const rect = node.getBoundingClientRect();
        const cx = (rect.left + rect.right) / 2;
        const cy = (rect.top + rect.bottom) / 2;
        const last = clientRectToContentRect(
          { left: cx - 4, top: cy - 4, right: cx + 4, bottom: cy + 4 },
          root,
        );
        next.set(id, { id, top: last.top, bottom: last.bottom, fragments: [last], last });
      }
      setAnchors(next);
    };
    const schedule = () => {
      scheduled ??= requestAnimationFrame(measure);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(root);
    observer.observe(frame);
    root.addEventListener("transitionend", schedule);
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      observer.disconnect();
      root.removeEventListener("transitionend", schedule);
      window.removeEventListener("resize", schedule);
      if (scheduled !== null) cancelAnimationFrame(scheduled);
    };
  }, [root, frame, pins, transform, box.width, box.height]);

  useEffect(() => {
    bindRevealPin((id: string) => {
      if (sending || uploadGate.holdSwitch()) return;
      pinEditor.current?.close();
      const pin = frame?.querySelector(`[data-artifact-pin="${CSS.escape(id)}"]`);
      if (pin && root) {
        const rect = pin.getBoundingClientRect();
        const bounds = root.getBoundingClientRect();
        if (
          rect.left < bounds.left ||
          rect.right > bounds.right ||
          rect.top < bounds.top ||
          rect.bottom > bounds.bottom
        )
          resetZoom();
      }
      setActivePin({ id, mode: "read" });
    });
    return () => {
      bindRevealPin(null);
    };
  });

  const active = pins.find((pin) => pin.id === activePin?.id);
  const host = root?.closest<HTMLElement>("[data-comment-host]") ?? null;

  return (
    <>
      <ZoomPan
        ref={bindZoom}
        rootRef={setRoot}
        className="min-h-0 flex-1"
        doubleClickZoom={false}
        onTransformChange={setTransform}
        onTap={(point) => {
          if (!frame || sending) return;
          const rect = frame.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return;
          const fx = (point.clientX - rect.left) / rect.width;
          const fy = (point.clientY - rect.top) / rect.height;
          if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return;
          addPin(fx, fy);
        }}
      >
        <div
          ref={setFrame}
          className="relative shrink-0"
          style={{ width: box.width, height: box.height }}
          data-testid="artifact-image-frame"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={alt}
            draggable={false}
            className="block size-full select-none"
            onLoad={(event) => {
              setImageSize({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              });
            }}
          />
          {pins.map((pin, index) => (
            <button
              key={pin.id}
              type="button"
              aria-label={`Comment ${String(index + 1)}`}
              aria-expanded={activePin?.id === pin.id}
              data-artifact-pin={pin.id}
              data-zoom-pan-ignore
              data-testid="artifact-comment-pin"
              className="wireframe-comment-dot"
              disabled={sending}
              style={{
                left: `${String(pin.fx * 100)}%`,
                top: `${String(pin.fy * 100)}%`,
                scale: String(1 / transform.zoom),
                translate: "-50% -50%",
              }}
              onClick={(event) => {
                event.stopPropagation();
                if (uploadGate.holdSwitch()) return;
                pinEditor.current?.close();
                if (activePin?.id === pin.id) setActivePin(null);
                else setActivePin(toggleCommentPopover(activePin, pin.id));
              }}
            >
              <span className="wireframe-comment-dot-face" aria-hidden />
            </button>
          ))}
        </div>
      </ZoomPan>
      <AnchoredCommentPopover
        anchor={activePin ? (anchors.get(activePin.id) ?? null) : null}
        anchorKind="point"
        scrollRoot={root}
        contentRoot={frame}
        host={host}
        mode={activePin?.mode ?? "read"}
        narrow={narrow}
        keyboardInset={keyboardInset}
        scrollReveal={false}
        editorRef={pinEditor}
        returnFocus={reviewRoot}
        onClose={() => {
          setActivePin(null);
        }}
        // A pin press toggles through its own handler; any press while an upload
        // is in flight keeps the card and hands focus back to the uploading editor.
        ignoreOutsidePress={(event) => {
          if (uploadGate.holdSwitch()) {
            // Don't let the pointer's default focus change undo the upload hold.
            event.preventDefault();
            return true;
          }
          return (
            event.target instanceof Element && event.target.closest("[data-artifact-pin]") !== null
          );
        }}
        card={{
          body: active?.body ?? "",
          pending: sending,
          uploading: uploadGate.uploading,
          onSave: (body) => {
            if (active) updatePin(active.id, body);
          },
          onDraftChange: (body) => {
            if (active) updatePin(active.id, body);
          },
          onRemove: () => {
            if (active) removePin(active.id);
          },
        }}
      />
    </>
  );
}
