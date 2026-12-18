"use client";

import { currentTaskRepository } from "@/lib/repo-blob-url";
import {
  subscribeUploadLinks,
  uploadLinkCurrent,
  uploadRevision,
  uploadOpeningRevision,
} from "@/lib/upload-link-authority";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import { retryRepositoryRead } from "@/lib/task-repository-pair";
import { trpcErrorCode } from "@/lib/write-outcome";
import { keepPreviousData } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent, ReactNode, RefObject, SyntheticEvent } from "react";
import { Download } from "lucide-react";
import { ZoomPan } from "@/components/zoom-pan";
import { VIEWER_DIALOG_BODY_CLASS, viewerDialogClass } from "@/components/viewer-dialog-size";
import type { ArtifactType } from "@/server/db/schema";
import { cn } from "@/lib/utils";
import {
  COMMENTABLE_ARTIFACT_TYPES,
  STORED_FILE_ARTIFACT_TYPES,
  TEXT_ARTIFACT_RENDER_MAX_BYTES,
  artifactHasInlineViewer,
  artifactNeighbor,
  fencedTextMarkdown,
  textArtifactBodyState,
  type TextArtifactBodyState,
} from "@/lib/artifact-view";
import { formatBytes } from "@/lib/format-bytes";
import { lazyComponent } from "@/components/lazy-component";
import { MarkdownView } from "@/components/markdown-view";
import { ArtifactTypeIcon } from "@/components/artifact-type-icon";
import { trpc } from "@/components/providers";
import { usePageScope } from "@/contexts/page-scope";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { RefHeader, RefHeaderAction } from "@/components/ref-header/ref-header";
import {
  ArtifactCommentSurface,
  ArtifactImageReview,
  ArtifactRegionReview,
  type ArtifactCommentGate,
} from "@/components/artifact-comments";
import { formatArtifactRef } from "@/lib/unc-ref";

// Loaded on first patch open: it carries the patch tokenizer and refractor.
const DiffArtifactContent = lazyComponent(
  () => import("@/components/artifact-patch-body").then((m) => m.DiffArtifactContent),
  { fallback: () => <p className="text-sm text-t3">Loading…</p> },
);

/** Minimal artifact shape the renderer needs. `id` is the ulid used to build the file URL. */
export interface ResolvedArtifact {
  id: string;
  source?: "artifact" | "upload";
  type: ArtifactType;
  title: string;
  seq: number | null;
}

/**
 * Dialog that expands an artifact. Body depends on type:
 * - html-snippet → sandboxed, bidirectionally-resizable iframe (no same-origin)
 * - screenshot   → zoom/pan image viewer
 * - diff         → the patch, rendered file by file
 * - markdown     → rendered, owner-scoped Markdown
 * - text         → one fenced code block through the same Markdown renderer
 * - pdf          → the browser's own PDF viewer in an iframe
 * - video/audio  → native media controls (the file route serves byte ranges)
 * - file         → direct download affordance
 *
 * The header carries the ref (the href it was opened from, until the artifact
 * resolves), Open in new tab (inline previews only), Download and a maximize
 * toggle. A task-owned Markdown, text or screenshot
 * artifact takes comments sent to its task's chat. Arrow keys step through the
 * owner task's stored-file artifacts: Left/Up older, Right/Down newer. Pending
 * uploads and sends keep the dialog, and its artifact, in place.
 */
export function ArtifactDialog({
  artifact,
  open,
  onOpenChange,
  unresolved,
  requestedRef,
  guardRef,
}: {
  artifact: ResolvedArtifact | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Reference resolution stays in this modal before an artifact id is known. */
  unresolved?: ReactNode;
  /**
   * The href this dialog was opened from. It names the artifact until the
   * artifact's own ref is known: a dialog never reads a drawer's requested href.
   */
  requestedRef?: string | null;
  /**
   * Filled with a check a host runs before replacing `artifact` with `next`.
   * False keeps the shown artifact: an upload or send in flight holds it, and
   * unsent comments stay mounted while `next` opens in a new tab.
   */
  guardRef?: RefObject<((next: ResolvedArtifact) => boolean) | null>;
}) {
  const [maximized, setMaximized] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const commentGate = useRef<ArtifactCommentGate | null>(null);
  // A step through the owner task's artifacts overrides the host's artifact
  // until the host names another one or the dialog opens again.
  const baseKey = artifact ? `${artifact.source ?? "artifact"}:${artifact.id}` : null;
  const [stepped, setStepped] = useState<{ baseKey: string; artifact: ResolvedArtifact } | null>(
    null,
  );
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) setStepped(null);
  }
  const shown = stepped?.baseKey === baseKey ? stepped.artifact : artifact;
  useEffect(() => {
    if (!guardRef) return;
    guardRef.current = (next) => {
      const gate = commentGate.current;
      if (!gate) return true;
      if (gate.busy()) {
        gate.hold();
        return false;
      }
      if (!gate.dirty()) return true;
      window.open(artifactFileSrc(next), "_blank", "noopener");
      return false;
    };
    return () => {
      guardRef.current = null;
    };
  }, [guardRef]);

  const isUpload = shown?.source === "upload";
  const artifactMetadata = trpc.project.artifactViewer.useQuery(
    { artifactId: shown?.id ?? "" },
    { enabled: open && shown !== null && !isUpload },
  );
  const uploadMetadata = useUploadViewer(open && isUpload ? shown.id : null);
  const metadata = isUpload ? uploadMetadata : artifactMetadata;
  const needsTask =
    !isUpload && metadata.data?.type === "markdown" && metadata.data.taskId !== null;
  const taskMeta = trpc.task.taskMetaSlice.useQuery(
    { projectId: metadata.data?.projectId ?? "", taskId: metadata.data?.taskId ?? "" },
    { enabled: open && needsTask },
  );
  const ownerTaskId = isUpload ? null : (artifactMetadata.data?.taskId ?? null);
  const siblings = trpc.task.artifactSlice.useQuery(
    { projectId: artifactMetadata.data?.projectId ?? "", taskId: ownerTaskId ?? "" },
    // A step's metadata is still loading on the next key press; the owner's
    // list holds meanwhile, and a list without the shown id steps nowhere.
    { enabled: open && ownerTaskId !== null, placeholderData: keepPreviousData },
  );
  const steps = useMemo<ResolvedArtifact[]>(
    () =>
      (siblings.data?.artifacts ?? [])
        // Handoff copies (`<id>:source`) belong to another task's list.
        .filter((row) => STORED_FILE_ARTIFACT_TYPES.has(row.type) && !row.id.includes(":"))
        .toSorted(
          (a, b) =>
            (a.seq ?? 0) - (b.seq ?? 0) ||
            new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
        )
        .map((row) => ({ id: row.id, type: row.type, title: row.title, seq: row.seq })),
    [siblings.data],
  );
  const viewerArtifact =
    shown && metadata.data
      ? {
          ...shown,
          type: metadata.data.type,
          title: isUpload ? (metadata.data.filename ?? "File") : shown.title,
        }
      : null;
  const repository = currentTaskRepository(taskMeta);
  const viewerScope = needsTask
    ? taskMeta.data && metadata.data
      ? {
          ...metadata.data,
          repoUrl: repository?.repoUrl ?? null,
          defaultBranch: repository?.defaultBranch ?? null,
        }
      : null
    : (metadata.data ?? null);
  const artifactRef =
    !isUpload && artifactMetadata.data && artifactMetadata.data.seq !== null
      ? formatArtifactRef(artifactMetadata.data.projectSlug, artifactMetadata.data.seq)
      : null;
  // Every inline viewer benefits from extra room except an audio player, which
  // is one bar of controls. A plain file is a download affordance.
  const shownType = viewerArtifact?.type ?? shown?.type ?? null;
  const canMaximize =
    shownType !== null && artifactHasInlineViewer(shownType) && shownType !== "audio";
  const file = viewerArtifact
    ? {
        src: artifactFileSrc(viewerArtifact),
        downloadName:
          metadata.data?.filename ??
          (viewerArtifact.title.length > 0 ? viewerArtifact.title : "artifact"),
      }
    : null;

  const changeOpen = (next: boolean) => {
    const gate = commentGate.current;
    if (!next && gate?.busy()) {
      gate.hold();
      return;
    }
    if (!next) setMaximized(false);
    onOpenChange(next);
  };

  // The viewer belongs to the page it opened on: a navigation from inside it
  // (Create & open in a nested drawer) closes it through the same gate as a
  // user close, so an upload or send in flight still holds it.
  const pageKey = usePageScope().key;
  const seenPage = useRef(pageKey);
  const leavePage = useEffectEvent(() => {
    if (open) changeOpen(false);
  });
  useEffect(() => {
    if (seenPage.current === pageKey) return;
    seenPage.current = pageKey;
    leavePage();
  }, [pageKey]);

  const step = (event: KeyboardEvent<HTMLDivElement>) => {
    const direction =
      event.key === "ArrowLeft" || event.key === "ArrowUp"
        ? "previous"
        : event.key === "ArrowRight" || event.key === "ArrowDown"
          ? "next"
          : null;
    if (!direction || !shown || !baseKey) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target;
    // React bubbles keys through portals: a dialog opened from inside this
    // one (an expanded diagram) is a React child but not a DOM one, and its
    // arrows must not step the artifact out from under it.
    if (!(target instanceof Node) || !event.currentTarget.contains(target)) return;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        target.closest("input, textarea, select, video, audio, [contenteditable]") !== null)
    )
      return;
    const gate = commentGate.current;
    if (gate?.busy()) {
      gate.hold();
      return;
    }
    if (gate?.dirty()) return;
    const next = artifactNeighbor(steps, shown.id, direction);
    if (!next) return;
    event.preventDefault();
    setStepped({ baseKey, artifact: next });
  };

  // Unresolved until the viewer metadata names the artifact: the requested
  // href stands in. An upload, or an artifact without a sequence number, has
  // no ref at all.
  const identity: string | null | undefined =
    artifactRef ?? (isUpload || artifactMetadata.data ? null : undefined);
  const seqFact =
    identity === undefined && !requestedRef && shown?.seq != null ? (
      <span className="font-mono">#{shown.seq}</span>
    ) : null;
  // An untitled artifact is named by its kind label alone.
  const shownTitle = viewerArtifact?.title ?? (isUpload ? undefined : shown?.title);
  const title = shownTitle === "" ? undefined : shownTitle;

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent
        ref={popupRef}
        // The popup, not its first control: a header control's tooltip opens on
        // keyboard focus and would take the first Escape.
        initialFocus={popupRef}
        data-comment-host
        onKeyDown={step}
        showCloseButton={false}
        className={cn(
          "flex flex-col gap-0 p-0",
          canMaximize ? viewerDialogClass(maximized) : "sm:max-w-lg",
        )}
      >
        <RefHeader
          surface="dialog"
          kind="artifact"
          kindLabel="Artifact"
          title={title}
          lead={
            shownType && title !== undefined ? (
              <ArtifactTypeIcon type={shownType} className="size-4 shrink-0 text-t2" />
            ) : undefined
          }
          refValue={identity}
          requestedRef={requestedRef ?? null}
          facts={seqFact}
          actions={
            file ? (
              <>
                {shownType !== null && artifactHasInlineViewer(shownType) ? (
                  <RefHeaderAction label="Open in new tab" href={file.src} external />
                ) : null}
                <RefHeaderAction
                  label="Download"
                  icon={<Download className="size-3.5" aria-hidden="true" />}
                  href={`${file.src}?download=1`}
                  download={file.downloadName}
                />
              </>
            ) : null
          }
          expand={
            canMaximize
              ? {
                  mode: "maximize",
                  expanded: maximized,
                  onToggle: () => {
                    setMaximized((m) => !m);
                  },
                  // A phone's dialog already fills the screen.
                  className: "max-sm:hidden",
                }
              : false
          }
        />
        <div className={VIEWER_DIALOG_BODY_CLASS}>
          {!shown && unresolved}
          {shown && (!metadata.data || (needsTask && !taskMeta.data)) && (
            <p className="text-sm text-t3">
              {metadata.isError
                ? "Could not open this artifact."
                : metadata.isSuccess
                  ? metadata.data === null
                    ? "Artifact not found."
                    : taskMeta.isError
                      ? "Could not load this artifact's task."
                      : "Loading artifact…"
                  : "Loading artifact…"}
            </p>
          )}
          {open && viewerArtifact && viewerScope && (
            <ArtifactDialogBody
              key={`${viewerArtifact.source ?? "artifact"}:${viewerArtifact.id}`}
              artifact={viewerArtifact}
              scope={viewerScope}
              artifactRef={artifactRef}
              commentGate={commentGate}
              onSent={() => {
                changeOpen(false);
              }}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

let nextOpening = 0;
const uploadRefusals = new Set(["NOT_FOUND", "UNAUTHORIZED", "FORBIDDEN"]);

function useUploadViewer(id: string | null) {
  // A new opening must not join an earlier draft preview, even for the
  // same upload ID. Isolate in-flight replies across signal boundaries too.
  const opening = useMemo(
    () => (id === null ? null : { key: ++nextOpening, revision: uploadOpeningRevision() }),
    [id],
  );
  const [last, setLast] = useState<{
    opening: NonNullable<typeof opening>;
    revision: number;
    data: inferRouterOutputs<AppRouter>["upload"]["viewer"] | null;
  } | null>(null);
  const previous = last?.opening === opening ? last : null;
  const revision = useSyncExternalStore(
    subscribeUploadLinks,
    () =>
      id
        ? Math.max(
            previous?.revision ?? opening?.revision ?? 0,
            uploadRevision(previous?.data ?? undefined),
          )
        : 0,
    () => 0,
  );
  const query = trpc.upload.viewer.useQuery(
    { id: id ?? "" },
    {
      enabled: id !== null && (!previous?.data || uploadLinkCurrent(previous.data, revision)),
      retry: retryRepositoryRead,
      gcTime: 0,
      queryKeyHashFn: () => JSON.stringify(["upload.viewer", opening?.key, revision]),
    },
  );
  const refused = uploadRefusals.has(trpcErrorCode(query.error) ?? "");
  if (!opening) {
    if (last) setLast(null);
  } else if (refused) {
    // Drop the document without returning to an earlier draft query key.
    if (previous?.data !== null || previous.revision !== revision)
      setLast({ opening, revision, data: null });
  } else if (query.data && previous?.data !== query.data) {
    setLast({ opening, revision, data: query.data });
  }
  // Retain the displayed document through refresh, never its link authority.
  const data = refused ? undefined : (query.data ?? previous?.data);
  const confirmed = !!query.data && !query.isError && !query.isFetching;
  return {
    ...query,
    data: data && {
      ...data,
      uploadLinkCurrent: () => confirmed && uploadLinkCurrent(data, revision),
    },
  };
}

function artifactFileSrc(artifact: ResolvedArtifact): string {
  return artifact.source === "upload"
    ? `/api/upload/${encodeURIComponent(artifact.id)}`
    : `/api/artifact-file/${artifact.id}`;
}

interface ArtifactScope {
  uploadLinkCurrent?: () => boolean;
  filename: string | null;
  projectId: string;
  taskId: string | null;
  repoUrl: string | null;
  defaultBranch: string | null;
  previewTtlSeconds: number;
}

/** Body of the artifact dialog, rendered only when an artifact is resolved. */
function ArtifactDialogBody({
  artifact,
  scope,
  artifactRef,
  commentGate,
  onSent,
}: {
  artifact: ResolvedArtifact;
  scope: ArtifactScope;
  artifactRef: string | null;
  commentGate: RefObject<ArtifactCommentGate | null>;
  onSent: () => void;
}) {
  const fileSrc = artifactFileSrc(artifact);
  const downloadName = artifact.title.length > 0 ? artifact.title : "artifact";

  if (
    artifact.source !== "upload" &&
    scope.taskId !== null &&
    COMMENTABLE_ARTIFACT_TYPES.has(artifact.type)
  ) {
    const kind = artifact.type === "screenshot" ? "image" : "region";
    return (
      <ArtifactCommentSurface
        projectId={scope.projectId}
        taskId={scope.taskId}
        artifactId={artifact.id}
        title={artifact.title}
        artifactRef={artifactRef}
        kind={kind}
        gateRef={commentGate}
        onSent={onSent}
      >
        {artifact.type === "screenshot" ? (
          <ArtifactImageReview src={fileSrc} alt={artifact.title} />
        ) : artifact.type === "markdown" ? (
          <MarkdownArtifactBody fileSrc={fileSrc} scope={scope} commentable />
        ) : (
          <TextArtifactBody fileSrc={fileSrc} filename={scope.filename} commentable />
        )}
      </ArtifactCommentSurface>
    );
  }

  if (artifact.type === "html-snippet") {
    return (
      <iframe
        title={artifact.title}
        src={fileSrc}
        // Sandboxed with scripts but WITHOUT allow-same-origin, so the snippet
        // runs in an opaque origin and cannot reach app cookies.
        sandbox="allow-scripts"
        // Fills the bounded-height dialog; `resize: both` lets the user drag
        // the frame larger within the dialog bounds, and native iframe
        // scrollbars keep oversized content reachable.
        className="w-full min-h-0 flex-1 rounded border border-line/50 bg-white"
        style={{ resize: "both", overflow: "auto" }}
      />
    );
  }

  if (artifact.type === "screenshot") {
    return <ZoomPanImage src={fileSrc} alt={artifact.title} className="min-h-0 flex-1" />;
  }

  if (artifact.type === "diff") {
    return <DiffArtifactBody fileSrc={fileSrc} title={artifact.title} />;
  }

  if (artifact.type === "markdown") {
    return <MarkdownArtifactBody fileSrc={fileSrc} scope={scope} />;
  }

  if (artifact.type === "text") {
    return <TextArtifactBody fileSrc={fileSrc} filename={scope.filename} />;
  }

  if (artifact.type === "pdf") {
    return (
      <ArtifactPdfPreview
        fileSrc={fileSrc}
        title={artifact.title}
        ttlSeconds={scope.previewTtlSeconds}
      />
    );
  }

  if (artifact.type === "video") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center rounded border border-line/50 bg-black">
        <ArtifactMediaPreview kind="video" fileSrc={fileSrc} title={artifact.title} />
      </div>
    );
  }

  if (artifact.type === "audio") {
    return <ArtifactMediaPreview kind="audio" fileSrc={fileSrc} title={artifact.title} />;
  }

  return (
    <div className="flex flex-col gap-2 text-sm">
      <p className="text-t3">This artifact is a file. Download it to view its contents.</p>
      <a
        href={`${fileSrc}?download=1`}
        download={scope.filename ?? downloadName}
        className="inline-flex w-fit items-center gap-1.5 rounded-md border border-line/60 bg-bubble/40 px-3 py-1.5 text-xs font-medium hover:bg-bubble"
      >
        <Download className="size-3.5" /> Download {artifact.title}
      </a>
    </div>
  );
}

interface RecoverableMedia {
  currentTime: number;
  paused: boolean;
  src: string;
  load(): void;
  play(): Promise<void>;
}

/** A fresh app request obtains a new signed URL while keeping playback position. */
export function createArtifactMediaRecovery(fileSrc: string) {
  let attempts = 0;
  let playing = false;
  let pending: { time: number; playing: boolean } | null = null;
  return {
    playing(value: boolean) {
      playing = value;
    },
    retry(media: RecoverableMedia): boolean {
      if (attempts >= 3) return false;
      pending ??= {
        time: Number.isFinite(media.currentTime) ? media.currentTime : 0,
        playing: playing || !media.paused,
      };
      attempts++;
      media.src = `${fileSrc}?r=${String(attempts)}`;
      media.load();
      return true;
    },
    restore(media: RecoverableMedia): void {
      if (!pending) return;
      const saved = pending;
      pending = null;
      media.currentTime = saved.time;
      if (saved.playing) void media.play().catch(() => undefined);
    },
  };
}

function ArtifactMediaPreview({
  kind,
  fileSrc,
  title,
}: {
  kind: "video" | "audio";
  fileSrc: string;
  title: string;
}) {
  const recovery = useMemo(() => createArtifactMediaRecovery(fileSrc), [fileSrc]);
  const handlers = {
    onError: (event: SyntheticEvent<HTMLMediaElement>) => {
      recovery.retry(event.currentTarget);
    },
    onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => {
      recovery.restore(event.currentTarget);
    },
    onPlay: () => {
      recovery.playing(true);
    },
    onPause: () => {
      recovery.playing(false);
    },
  };
  return kind === "video" ? (
    <video
      src={fileSrc}
      controls
      preload="metadata"
      className="max-h-full max-w-full"
      aria-label={title}
      {...handlers}
    />
  ) : (
    <audio
      src={fileSrc}
      controls
      preload="metadata"
      className="w-full"
      aria-label={title}
      {...handlers}
    />
  );
}

/** The dialog owns this timer and releases it when its PDF viewer unmounts. */
export function scheduleArtifactPdfRefresh(ttlSeconds: number, refresh: () => void): () => void {
  const timer = setInterval(refresh, ttlSeconds * 1000);
  return () => {
    clearInterval(timer);
  };
}

function ArtifactPdfPreview({
  fileSrc,
  title,
  ttlSeconds,
}: {
  fileSrc: string;
  title: string;
  ttlSeconds: number;
}) {
  const [revision, setRevision] = useState(0);
  useEffect(
    () =>
      scheduleArtifactPdfRefresh(ttlSeconds, () => {
        setRevision((value) => value + 1);
      }),
    [ttlSeconds, fileSrc],
  );
  // The browser PDF viewer needs an unsandboxed frame and an application/pdf response.
  return (
    <iframe
      key={revision}
      title={title}
      src={revision ? `${fileSrc}?r=${String(revision)}` : fileSrc}
      className="w-full min-h-0 flex-1 rounded border border-line/50 bg-white"
    />
  );
}

/** What `useArtifactBytes` has for one `fileSrc`. */
export interface ArtifactBytes {
  status: "loading" | "error" | "loaded";
  /** Decoded UTF-8, or null while loading, on error, or past `maxBytes`. */
  text: string | null;
  byteSize: number | null;
  message: string | null;
}

/**
 * The artifact's bytes read as text, from the same route the download link
 * points at. Bytes first, decode second: the cap is in bytes, and past it
 * there is no reason to build a multi-megabyte string.
 */
function useArtifactBytes(fileSrc: string, maxBytes: number): ArtifactBytes {
  // The fetch's own state, tagged with the src it belongs to: a src change
  // reads as loading during render, which keeps the reset out of the effect.
  const [fetched, setFetched] = useState<(ArtifactBytes & { src: string }) | null>(null);

  useEffect(() => {
    // The AbortController stops the request itself, and both awaits below
    // reject once it does, so there is no late write.
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(fileSrc, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
        const buffer = await res.arrayBuffer();
        const byteSize = buffer.byteLength;
        const text = byteSize > maxBytes ? null : new TextDecoder().decode(new Uint8Array(buffer));
        setFetched({ src: fileSrc, status: "loaded", text, byteSize, message: null });
      } catch (error) {
        if (controller.signal.aborted) return;
        setFetched({
          src: fileSrc,
          status: "error",
          text: null,
          byteSize: null,
          message: error instanceof Error ? error.message : null,
        });
      }
    })();
    return () => {
      controller.abort();
    };
  }, [fileSrc, maxBytes]);

  return fetched?.src === fileSrc
    ? fetched
    : { status: "loading", text: null, byteSize: null, message: null };
}

/** Loading, error and over-cap messages shared by the Markdown and text bodies. */
function TextArtifactStateBody({
  state,
  noun,
  children,
}: {
  state: TextArtifactBodyState;
  noun: string;
  children: (text: string) => ReactNode;
}) {
  switch (state.kind) {
    case "loading":
      return <p className="text-sm text-t3">Loading {noun}…</p>;
    case "error":
      return (
        <p className="text-sm text-tone-error">
          Could not load {noun}: {state.message}
        </p>
      );
    case "too_large":
      return (
        <p className="text-sm text-t3">
          This file is {formatBytes(state.byteSize)}. Download it to read it.
        </p>
      );
    case "text":
      return <>{children(state.text)}</>;
  }
}

function MarkdownArtifactBody({
  fileSrc,
  scope,
  commentable = false,
}: {
  fileSrc: string;
  scope: {
    uploadLinkCurrent?: () => boolean;
    projectId: string;
    taskId: string | null;
    repoUrl: string | null;
    defaultBranch: string | null;
  };
  commentable?: boolean;
}) {
  const state = textArtifactBodyState(useArtifactBytes(fileSrc, TEXT_ARTIFACT_RENDER_MAX_BYTES));
  const body = (
    <TextArtifactStateBody state={state} noun="Markdown">
      {(text) =>
        commentable ? (
          <ArtifactRegionReview
            content={text}
            rawText={false}
            repoUrl={scope.repoUrl}
            defaultBranch={scope.defaultBranch}
          />
        ) : (
          <MarkdownView
            value={text}
            uploadLinkCurrent={scope.uploadLinkCurrent}
            projectId={scope.projectId}
            taskId={scope.taskId}
            repoUrl={scope.repoUrl}
            defaultBranch={scope.defaultBranch}
          />
        )
      }
    </TextArtifactStateBody>
  );
  return <ArtifactTextFrame commentable={commentable}>{body}</ArtifactTextFrame>;
}

/**
 * The bordered scroll box of a Markdown or text body. A commentable body
 * scrolls in a `ScrollArea`, whose viewport the comment anchors measure
 * against, with a left gutter for the comment rail.
 */
function ArtifactTextFrame({
  commentable,
  compact = false,
  children,
}: {
  commentable: boolean;
  compact?: boolean;
  children: ReactNode;
}) {
  return commentable ? (
    <ScrollArea className="min-h-0 flex-1 rounded border border-line/50 bg-content">
      <div className={cn("pl-8", compact ? "py-2 pr-2" : "py-4 pr-4")}>{children}</div>
    </ScrollArea>
  ) : (
    <div
      className={cn(
        "min-h-0 flex-1 overflow-auto rounded border border-line/50 bg-content",
        compact ? "p-2" : "p-4",
      )}
    >
      {children}
    </div>
  );
}

/**
 * A text file: one fenced code block through `MarkdownView`. `.md-prose pre`
 * caps a block at 15rem for transcript bubbles; `.md-prose-file` takes the cap
 * off so the dialog scrolls instead.
 */
function TextArtifactBody({
  fileSrc,
  filename,
  commentable = false,
}: {
  fileSrc: string;
  filename: string | null;
  commentable?: boolean;
}) {
  const state = textArtifactBodyState(useArtifactBytes(fileSrc, TEXT_ARTIFACT_RENDER_MAX_BYTES));
  const text = state.kind === "text" ? state.text : null;
  const markdown = useMemo(
    () => (text === null ? "" : fencedTextMarkdown(text, filename)),
    [text, filename],
  );
  return (
    <ArtifactTextFrame commentable={commentable} compact>
      <TextArtifactStateBody state={state} noun="this file">
        {() =>
          commentable ? (
            <ArtifactRegionReview content={markdown} rawText />
          ) : (
            <MarkdownView value={markdown} taskId={null} className="md-prose-file" />
          )
        }
      </TextArtifactStateBody>
    </ArtifactTextFrame>
  );
}

/**
 * A `.diff` / `.patch` artifact, rendered.
 *
 * The bytes come from the same route the download link points at, read as text
 * rather than navigated to. Parsing and highlighting live in
 * `artifact-patch-body.tsx`, loaded on first open, so the patch tokenizer stays
 * out of every page that only shows artifact chips.
 */
function DiffArtifactBody({ fileSrc, title }: { fileSrc: string; title: string }) {
  const current = useArtifactBytes(fileSrc, TEXT_ARTIFACT_RENDER_MAX_BYTES);
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <DiffArtifactContent current={current} title={title} />
    </div>
  );
}

/** Screenshot viewer: the image `object-contain` fit at zoom 1, see `ZoomPan`. */
function ZoomPanImage({ src, alt, className }: { src: string; alt: string; className?: string }) {
  return (
    <ZoomPan className={className}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={alt}
        draggable={false}
        className="max-h-full max-w-full select-none object-contain"
      />
    </ZoomPan>
  );
}
