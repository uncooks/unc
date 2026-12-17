"use client";

import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";

import { FileDropOverlay } from "@/components/file-drop-overlay";
import {
  useCommentCommit,
  useBeginCommentUpload,
  useTrackCommentUpload,
  type CommentEditorProps,
  type CommentFeedbackFieldProps,
  type CommentProse,
} from "@/components/inline-comment";
import type { InsertRef, MilkdownComposerHandle } from "@/components/milkdown-editor";
import { PaperclipButton } from "@/components/paperclip-button";
import { ProseInput, useProseUploads } from "@/components/prose-input";
import { useFileDrop } from "@/hooks/use-file-drop";
import { cn } from "@/lib/utils";
import { appendCommittedUpload } from "@/components/comments/comment-commit";

/**
 * The Markdown halves of `inline-comment.tsx`. `lazyComponent` loads this
 * module only when a `CommentProseProvider` supplies a scope, so the Slack
 * review embed, which renders plain fields, never evaluates the editor, the
 * uploader or the toaster behind it.
 */

/** Comment editor with mentions, pills and uploads into the comment's task. */
export function ProseCommentEditor({
  prose,
  initialBody,
  placeholder,
  onSave,
  onCancel,
  onClose,
  autoFocus = true,
  disabled = false,
  saveBlocked = false,
  editorRef,
  onDraftChange,
  onAppendUpload,
  onUploadPendingChange,
  className,
}: CommentEditorProps & { prose: CommentProse }) {
  const [draft, setDraft] = useState(initialBody);
  const handle = useRef<MilkdownComposerHandle | null>(null);
  const insertRef = useRef<InsertRef | null>(null);
  const pickerOpenRef = useRef(false);
  // The body this editor last handed to `onSave`, or null while it is open or
  // after a cancel. A file whose upload finishes after the editor closed is
  // appended to it and saved again, so it reaches the host's stored comment.
  const committedRef = useRef<string | null>(null);
  const onSaveRef = useRef(onSave);
  useEffect(() => {
    onSaveRef.current = onSave;
  });
  const taskId = prose.taskId;
  const uploadScope = useMemo(() => (taskId ? { type: "task" as const, taskId } : null), [taskId]);
  const beginBatch = useBeginCommentUpload();
  const trackedBatches = useRef(0);
  useLayoutEffect(() => {
    return () => {
      insertRef.current = null;
    };
  }, []);
  const hold = useCallback(() => {
    toast("Wait for the upload to finish", { id: "comment-upload-hold" });
    handle.current?.focus();
  }, []);
  // No editor to insert into: it unmounted mid-upload and saved on the way out.
  const append = useCallback(
    (markdown: string) => {
      const next = appendCommittedUpload(committedRef.current, markdown);
      if (next === null) return;
      if (onAppendUpload) {
        onAppendUpload(markdown);
        return;
      }
      committedRef.current = next;
      onSaveRef.current(next);
    },
    [onAppendUpload],
  );
  const uploads = useProseUploads({
    projectId: prose.projectId,
    uploadScope,
    insertRef,
    onFallback: append,
    captureDestination: beginBatch
      ? () => ({
          insertRef,
          onFallback: append,
          batch: beginBatch(hold),
          beforeFinish: onAppendUpload
            ? () => {
                const markdown = handle.current?.getMarkdown();
                if (insertRef.current && markdown !== undefined) onSaveRef.current(markdown);
              }
            : undefined,
        })
      : undefined,
    onUploaded: prose.onUploaded,
  });
  const pendingRef = useRef(uploads.pending);
  useEffect(() => {
    pendingRef.current = uploads.pending;
  });
  const { wrapRef, onFocus, onBlur, save, close, cancel } = useCommentCommit({
    initialBody,
    onSave: (body, options) => {
      committedRef.current = body;
      onSave(body, options);
    },
    onCancel: () => {
      committedRef.current = null;
      onCancel();
    },
    onClose,
    current: () => handle.current?.getMarkdown() ?? draft,
    holdBlur: () =>
      disabled || pickerOpenRef.current || uploads.pending || trackedBatches.current > 0,
    uploading: () => pendingRef.current || trackedBatches.current > 0,
  });
  useImperativeHandle(
    editorRef,
    () => ({
      getBody: () => handle.current?.getMarkdown() ?? draft,
      save: () => save(),
      close,
      cancel,
    }),
    [draft, save, close, cancel],
  );
  // Clicking another line or comment while the upload lands would unmount this
  // editor before it saves; the host refuses and the reviewer stays here. The
  // host keeps counting the upload after this editor unmounts, until its file
  // is in the saved comment.
  const track = useTrackCommentUpload(hold);
  const { onFiles: uploadFiles } = uploads;
  const onFiles = useMemo(
    () => async (files: File[]) => {
      if (!beginBatch) return track(() => uploadFiles(files));
      trackedBatches.current += 1;
      try {
        await uploadFiles(files);
      } finally {
        trackedBatches.current -= 1;
      }
    },
    [beginBatch, track, uploadFiles],
  );
  const trackedUploads = { ...uploads, onFiles };
  // The row's one drop target. ProseInput draws none of its own under shared uploads.
  const { isDragging, dropRef } = useFileDrop({ enabled: uploads.enabled, onFiles });
  const setWrapElement = useCallback(
    (element: HTMLDivElement | null) => {
      wrapRef.current = element;
      dropRef(element);
    },
    [wrapRef, dropRef],
  );

  return (
    <div
      ref={setWrapElement}
      className={cn("comment-editor relative flex min-w-0 items-start gap-1", className)}
      onFocus={onFocus}
      onBlur={onBlur}
      data-testid="comment-editor"
    >
      {uploads.enabled && <FileDropOverlay isDragging={isDragging} />}
      <ProseInput
        variant="bare"
        projectId={prose.projectId}
        taskId={prose.taskId}
        repoUrl={prose.repoUrl}
        defaultBranch={prose.defaultBranch}
        uploads={trackedUploads}
        attachesDocuments={prose.attachesDocuments}
        insertRef={insertRef}
        composerRef={handle}
        value={draft}
        onChange={(body) => {
          setDraft(body);
          onDraftChange?.(body);
        }}
        onSubmit={() => {
          // The shortcut is the card's Save: commit and close.
          if (!saveBlocked) close();
        }}
        onEscape={close}
        autoFocus={autoFocus}
        disabled={disabled}
        onUploadPendingChange={onUploadPendingChange}
        placeholder={placeholder}
        ariaLabel={placeholder}
        className="min-w-0 flex-1"
        // 16px on narrow screens: iOS zooms the page on focus for anything below
        // it. `md:text-14` restores the row's own size on desktop.
        editorClassName="comment-editor-input text-base text-t1 md:text-14"
      />
      {uploads.enabled ? (
        <PaperclipButton
          onFiles={onFiles}
          disabled={disabled || uploads.pending}
          onPickerChange={(open) => {
            pickerOpenRef.current = open;
          }}
          className="size-6 shrink-0 rounded-6 text-t3 hover:text-t1 [&_svg]:size-3.5"
        />
      ) : null}
    </div>
  );
}

/**
 * The batch feedback field with mentions, pills and uploads.
 *
 * Collapse or a scope change unmounts it while the host keeps its text, so
 * nothing here may be lost with the field: each upload stays counted by the
 * host gate until its file lands (`useTrackCommentUpload`), and a file landing
 * after unmount is appended through `onChange` with an updater. The host reads
 * the editor's live text through `composerRef` before it unmounts.
 */
export function ProseCommentFeedbackField({
  prose,
  value,
  onChange,
  placeholder,
  ariaLabel,
  id,
  ariaLabelledBy,
  editorClassName,
  onSubmit,
  composerRef,
  disabled = false,
  required,
  autoFocus,
  onEscape,
  onBlur,
  onFocusChange,
  onEmptyChange,
  noteBinding,
  onUploadPendingChange,
  offerJoinableRoles,
  className,
}: CommentFeedbackFieldProps & { prose: CommentProse }) {
  const ownHandle = useRef<MilkdownComposerHandle | null>(null);
  const handle = composerRef ?? ownHandle;
  const insertRef = useRef<InsertRef | null>(null);
  useLayoutEffect(
    () =>
      noteBinding?.mount({
        read: () => handle.current?.getMarkdown(),
        refresh: (markdown) => handle.current?.setMarkdown?.(markdown),
      }),
    [handle, noteBinding],
  );
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  });
  const taskId = prose.taskId;
  const uploadScope = useMemo(() => (taskId ? { type: "task" as const, taskId } : null), [taskId]);
  const uploads = useProseUploads({
    projectId: prose.projectId,
    uploadScope,
    insertRef,
    onFallback: (markdown) => {
      onChangeRef.current((current) => {
        const separator = current && !/\s$/.test(current) ? " " : "";
        return `${current}${separator}${markdown}`;
      });
    },
    onUploaded: prose.onUploaded,
    captureDestination: noteBinding
      ? () => {
          const batch = noteBinding.captureUpload();
          return { insertRef, onFallback: batch.append, batch, canInsert: batch.canInsert };
        }
      : undefined,
  });
  const track = useTrackCommentUpload();
  const { onFiles: uploadFiles } = uploads;
  const onFiles = useMemo(
    () => (noteBinding ? uploadFiles : (files: File[]) => track(() => uploadFiles(files))),
    [noteBinding, track, uploadFiles],
  );
  const trackedUploads = { ...uploads, onFiles };
  // The field's one drop target and upload control: ProseInput draws neither
  // under shared uploads.
  const { isDragging, dropRef } = useFileDrop({ enabled: uploads.enabled, onFiles });
  return (
    <div
      ref={dropRef}
      className={cn("comment-surface-note relative min-w-0 flex-1", className)}
      onPointerDownCapture={(event) => {
        if (event.target instanceof Node && event.currentTarget.contains(event.target))
          noteBinding?.takeLease();
      }}
    >
      {uploads.enabled && <FileDropOverlay isDragging={isDragging} />}
      <ProseInput
        projectId={prose.projectId}
        taskId={prose.taskId}
        repoUrl={prose.repoUrl}
        defaultBranch={prose.defaultBranch}
        uploads={trackedUploads}
        attachesDocuments={prose.attachesDocuments}
        insertRef={insertRef}
        composerRef={handle}
        value={value}
        onChange={onChange}
        captureChange={noteBinding?.captureChange}
        // Tray submit commits the leased reader once, even when a sibling
        // host owns that lease. The field need not serialize its own editor.
        onSubmit={noteBinding ? undefined : onSubmit}
        onSubmitLive={
          noteBinding && onSubmit
            ? () => {
                onSubmit("");
              }
            : undefined
        }
        onEscape={onEscape}
        onBlur={onBlur}
        onFocusChange={(focused) => {
          if (focused) noteBinding?.takeLease();
          onFocusChange?.(focused);
        }}
        onEmptyChange={onEmptyChange}
        onUploadPendingChange={onUploadPendingChange}
        disabled={disabled}
        required={required}
        autoFocus={autoFocus}
        offerJoinableRoles={offerJoinableRoles}
        placeholder={placeholder}
        id={id}
        ariaLabelledBy={ariaLabelledBy}
        ariaLabel={ariaLabel ?? placeholder}
        trailing={
          uploads.enabled ? (
            <PaperclipButton
              onFiles={onFiles}
              disabled={disabled || uploads.pending}
              // The comment editor's paperclip; -my-px fits it into one 22px line.
              className="-my-px size-6 shrink-0 rounded-6 text-t3 hover:text-t1 [&_svg]:size-3.5"
            />
          ) : null
        }
        variant="bare"
        // One row: the paperclip sits at the field's end and stays on the last
        // line as the text grows.
        className="comment-surface-note-field min-w-0 flex-row items-end"
        editorClassName={cn(
          "comment-surface-note-input min-w-0 flex-1 text-base md:text-14",
          editorClassName,
        )}
      />
    </div>
  );
}
