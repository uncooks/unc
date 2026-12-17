"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  ComposerAddMenu,
  useWireframeInsert,
  type WireframeInsert,
} from "@/components/composer-add-menu";
import { FileDropOverlay } from "@/components/file-drop-overlay";
import {
  type InsertRef,
  MilkdownEditor,
  type MilkdownComposerHandle,
} from "@/components/milkdown-editor";
import type { RepositoryFileLinks, RepositoryFileSource } from "@/lib/task-repository-pair";
import { PaperclipButton } from "@/components/paperclip-button";
import { trpc } from "@/components/providers";
import { Textarea } from "@/components/ui/textarea";
import { useEscapeWithin } from "@/hooks/use-escape-within";
import { useEnterSubmits } from "@/contexts/user-prefs";
import { useFileDrop } from "@/hooks/use-file-drop";
import { useFileUploader, type UploadScope } from "@/hooks/use-file-uploader";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { type RefPillInput, refsMarkdown, uploadRefs } from "@/lib/milkdown-ref-pill";
import { cn } from "@/lib/utils";
import type { TrayUploadBatch } from "@/lib/tray-note-runtime";

const NO_SCOPE: UploadScope = { type: "task", taskId: "" };

export interface ProseUploads {
  /** False without an upload scope: no paperclip, no drop target, paste ignored. */
  enabled: boolean;
  /** Where files go, or null without a scope. The `@` menu lists its uploads. */
  scope: UploadScope | null;
  /** True from the moment files arrive until their pills are in the editor. */
  pending: boolean;
  /** Upload and insert one pill per file at the caret. */
  onFiles: (files: File[]) => Promise<void>;
}

/**
 * Uploads for a prose field. Files go to `/api/upload` under `uploadScope`
 * and land as upload pills through `insertRef`. When no editor is mounted to
 * take them, `onFallback` gets the same refs as Markdown to append.
 */
export function useProseUploads({
  projectId,
  uploadScope,
  insertRef,
  onFallback,
  onUploaded,
  captureDestination,
}: {
  projectId: string;
  /** Capture a field identity before a shared upload starts. */
  captureDestination?: () => {
    insertRef: RefObject<InsertRef | null>;
    onFallback?: (markdown: string) => void;
    batch?: TrayUploadBatch;
    canInsert?: () => boolean;
    beforeFinish?: () => void;
  };
  uploadScope?: UploadScope | null;
  insertRef: RefObject<InsertRef | null>;
  onFallback?: (markdown: string) => void;
  /** Ids of uploads this field created, before their pills land. */
  onUploaded?: (uploadIds: string[]) => void;
}): ProseUploads {
  const { upload } = useFileUploader({ projectId, scope: uploadScope ?? NO_SCOPE });
  const utils = trpc.useUtils();
  const enabled = uploadScope != null;
  // Counts batches from the call until their pills land. `useFileUploader`'s
  // own flag clears before the insert, one step too early for a submit guard.
  const [inFlight, setInFlight] = useState(0);
  const onFallbackRef = useRef(onFallback);
  const onUploadedRef = useRef(onUploaded);
  useEffect(() => {
    onFallbackRef.current = onFallback;
    onUploadedRef.current = onUploaded;
  });
  const onFiles = useCallback(
    async (files: File[]) => {
      if (!uploadScope || files.length === 0) return;
      const destination = captureDestination?.() ?? {
        insertRef,
        onFallback: onFallbackRef.current,
      };
      const { batch, canInsert } = destination;
      const onBatchUploaded = onUploadedRef.current;
      const current = () => batch?.isCurrent() ?? true;
      const canPlace = () => current() && (canInsert?.() ?? true);
      setInFlight((count) => count + 1);
      // A pending pill per file at the caret now; each turns into the file's
      // pill when its upload returns.
      let placeholders: ReturnType<InsertRef["pending"]> = [];
      // Refs whose pending pill is gone by the time they land.
      const unplaced: RefPillInput[] = [];
      try {
        if (canPlace())
          placeholders =
            destination.insertRef.current?.pending(files.map((file) => file.name)) ?? [];
        const results = await upload(files, (index, result) => {
          const placeholder = placeholders[index];
          if (!result) {
            placeholder?.cancel();
            return;
          }
          if (batch) {
            if (!batch.onUploaded([result.id], onBatchUploaded)) return;
          } else onBatchUploaded?.([result.id]);
          for (const ref of uploadRefs([result])) {
            if (!canPlace() || !placeholder?.resolve(ref)) unplaced.push(ref);
          }
        });
        if (results.length === 0) return;
        // The `@` menu caches the scope's uploads; the new files belong in it.
        void utils.upload.list.invalidate(
          uploadScope.type === "task"
            ? { projectId, taskId: uploadScope.taskId }
            : { projectId, draftId: uploadScope.draftId },
        );
        if (!current() || unplaced.length === 0) return;
        if (canPlace() && destination.insertRef.current) destination.insertRef.current(unplaced);
        else destination.onFallback?.(refsMarkdown(unplaced));
      } finally {
        try {
          for (const placeholder of placeholders) placeholder.cancel();
        } finally {
          try {
            if (current()) destination.beforeFinish?.();
          } finally {
            batch?.finish();
            setInFlight((count) => count - 1);
          }
        }
      }
    },
    [captureDestination, insertRef, projectId, upload, uploadScope, utils],
  );
  return { enabled, scope: enabled ? uploadScope : null, pending: inFlight > 0, onFiles };
}

export interface ProseInputProps {
  value: string;
  onChange?: (markdown: string) => void;
  captureChange?: () => ((markdown: string) => void) | undefined;
  onFocusChange?: (focused: boolean) => void;
  projectId: string;
  /** The task the field belongs to. Scopes agent mentions and documents. */
  taskId?: string | null;
  /** Where uploads go. Without it the field takes no files. */
  uploadScope?: UploadScope | null;
  /**
   * Uploads owned by the caller, for one drop target and one upload control
   * shared by several fields. The field takes pasted files through them and
   * draws no drop target or upload control of its own. Wins over `uploadScope`.
   */
  uploads?: ProseUploads;
  /**
   * Cmd/Ctrl+Enter, with the document as it stands now (not the debounced
   * `value`). The owner's own validation decides; see `required`.
   */
  onSubmit?: (markdown: string) => void;
  /** A tray owns the live read, validation and upload gate for its submit. */
  onSubmitLive?: () => void;
  /** Escape with no popover open. The press stops here. */
  onEscape?: () => void;
  onBlur?: (markdown: string) => void;
  /** A document picked from the `@` menu. The pill is inserted either way. */
  onDocumentSelect?: (ref: string) => void;
  /** Submitting this text grants its document refs; the `@` menu marks attached ones. */
  attachesDocuments?: boolean;
  /** The `@` menu offers roles a mention adds to the task; the server routes them like chat. */
  offerJoinableRoles?: boolean;
  /** Ids of uploads the field's own uploader created, before their pills land. */
  onUploaded?: (uploadIds: string[]) => void;
  /** Hrefs whose last pill a user edit removed. */
  onRefsRemoved?: (hrefs: string[]) => void;
  onEmptyChange?: (isEmpty: boolean) => void;
  /**
   * Whether an upload is in flight. Cmd/Ctrl+Enter does nothing until its
   * pills land; an owner with its own submit button disables it on `true`.
   */
  onUploadPendingChange?: (pending: boolean) => void;
  /** The upload control. `add-menu` adds wireframes beside files. Hidden without a scope. */
  addMenu?: "paperclip" | "add-menu" | "none";
  placeholder?: string;
  ariaLabel?: string;
  id?: string;
  ariaLabelledBy?: string;
  /** Cmd/Ctrl+Enter on a blank value does nothing. Sets `aria-required`. */
  required?: boolean;
  /** Focus once mounted, caret at the end. */
  autoFocus?: boolean;
  /** The editor is mounted and `composerRef` works. */
  onReady?: () => void;
  /** The field stays mounted and keeps its draft, but takes no input. */
  disabled?: boolean;
  /** `field` is a bordered box like `Textarea`; `bare` draws nothing around the text. */
  variant?: "field" | "bare";
  composerRef?: RefObject<MilkdownComposerHandle | null>;
  /** Receives the insert-at-caret handle the field's own uploads use. */
  insertRef?: RefObject<InsertRef | null>;
  /** Controls after the upload control, in the field's action row. */
  trailing?: ReactNode;
  /**
   * The wireframe editor `/` → New wireframe opens, for an owner that shares
   * one across several fields (it renders the dialog). Without it, a field
   * that takes uploads owns one that inserts at its caret.
   */
  wireframe?: WireframeInsert;
  /**
   * A plain textarea with no mentions, uploads or pills, for surfaces with no
   * tRPC session (the Slack review embed). Cmd/Ctrl+Enter and Escape behave
   * the same.
   */
  plainText?: boolean;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  /** `#` file search scoped to one repository pair; see `MilkdownEditor`. */
  repoFiles?: RepositoryFileSource | null;
  /** Where file references open; see `MilkdownEditor`. */
  fileLinks?: RepositoryFileLinks;
  className?: string;
  /** Classes for the editor itself (font size, scroll cap). */
  editorClassName?: string;
  "data-testid"?: string;
}

const FIELD_BOX =
  "rounded-[var(--radius-8)] border border-[var(--line)] bg-[var(--content)] px-3 py-2 text-base transition-colors md:text-sm";

/**
 * The app's prose input: Markdown with `@` mentions, ref pills, uploads where
 * a scope exists, and Cmd/Ctrl+Enter submit. Every place a user writes text
 * an agent or a reviewer reads uses it.
 */
export function ProseInput({
  value,
  onChange,
  captureChange,
  onFocusChange,
  projectId,
  taskId,
  uploadScope,
  uploads: sharedUploads,
  onSubmit,
  onSubmitLive,
  onEscape,
  onBlur,
  onDocumentSelect,
  attachesDocuments,
  offerJoinableRoles,
  onUploaded,
  onRefsRemoved,
  onEmptyChange,
  onUploadPendingChange,
  addMenu = "paperclip",
  placeholder,
  ariaLabel,
  id,
  ariaLabelledBy,
  required,
  autoFocus,
  onReady,
  disabled,
  variant = "field",
  composerRef,
  insertRef,
  trailing,
  wireframe: sharedWireframe,
  plainText,
  repoUrl,
  defaultBranch,
  repoFiles,
  fileLinks,
  className,
  editorClassName,
  "data-testid": testId,
}: ProseInputProps) {
  const ownHandle = useRef<MilkdownComposerHandle | null>(null);
  const handle = composerRef ?? ownHandle;
  const enterSubmits = useEnterSubmits();
  const ownInsert = useRef<InsertRef | null>(null);
  const insert = insertRef ?? ownInsert;
  const plainWrapRef = useRef<HTMLDivElement>(null);
  useEscapeWithin(plainWrapRef, plainText ? onEscape : undefined);

  const valueRef = useRef(value);
  const onSubmitRef = useRef(onSubmit);
  const onSubmitLiveRef = useRef(onSubmitLive);
  const onBlurRef = useRef(onBlur);
  const onChangeRef = useRef(onChange);
  const disabledRef = useRef(disabled);
  useEffect(() => {
    valueRef.current = value;
    onSubmitRef.current = onSubmit;
    onSubmitLiveRef.current = onSubmitLive;
    onBlurRef.current = onBlur;
    onChangeRef.current = onChange;
    disabledRef.current = disabled;
  });

  const ownUploads = useProseUploads({
    projectId,
    uploadScope: plainText || sharedUploads ? null : uploadScope,
    insertRef: insert,
    onFallback: (markdown) => {
      const current = valueRef.current;
      const separator = current && !/\s$/.test(current) ? " " : "";
      onChangeRef.current?.(`${current}${separator}${markdown}`);
    },
    onUploaded,
  });
  const { isDragging, dropRef } = useFileDrop({
    enabled: ownUploads.enabled,
    onFiles: ownUploads.onFiles,
  });
  const uploads = plainText ? ownUploads : (sharedUploads ?? ownUploads);
  const ownWireframe = useWireframeInsert({
    projectId,
    sourceTaskId: taskId ?? undefined,
    onSaved: (ref) => {
      insert.current?.(`${ref} `);
    },
  });
  const wireframe = sharedWireframe ?? ownWireframe;
  // Wireframes ride with uploads: a field that takes no files has nowhere a
  // wireframe's attachment would land either.
  const wireframeEnabled = uploads.enabled && !plainText;
  const uploadPending = uploads.pending;
  const uploadPendingRef = useRef(uploadPending);
  useEffect(() => {
    uploadPendingRef.current = uploadPending;
  });
  const onUploadPendingChangeRef = useRef(onUploadPendingChange);
  useEffect(() => {
    onUploadPendingChangeRef.current = onUploadPendingChange;
  });
  useEffect(() => {
    onUploadPendingChangeRef.current?.(uploadPending);
  }, [uploadPending]);
  // An owner told `true` hears `false` when the field unmounts mid-upload.
  useEffect(
    () => () => {
      if (uploadPendingRef.current) onUploadPendingChangeRef.current?.(false);
    },
    [],
  );

  const submitText = useCallback(
    (markdown: string) => {
      if (disabledRef.current || uploadPendingRef.current) return;
      if (required && isBlankMarkdown(markdown)) return;
      onSubmitRef.current?.(markdown);
    },
    [required],
  );
  const submitEditor = useCallback(() => {
    if (onSubmitLiveRef.current) onSubmitLiveRef.current();
    else submitText(handle.current?.getMarkdown() ?? valueRef.current);
  }, [handle, submitText]);

  const handleReady = useCallback(() => {
    if (autoFocus) handle.current?.focus("end");
    onReady?.();
  }, [autoFocus, handle, onReady]);

  const onPlainKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && (onSubmit || onSubmitLive)) {
      event.preventDefault();
      event.stopPropagation();
      if (onSubmitLive) onSubmitLive();
      else submitText(event.currentTarget.value);
    }
  };

  const showUploadControl = ownUploads.enabled && addMenu !== "none";
  const actions =
    showUploadControl || trailing ? (
      <div className="flex items-center justify-end gap-0.5">
        {showUploadControl &&
          (addMenu === "add-menu" ? (
            <ComposerAddMenu
              projectId={projectId}
              onFiles={ownUploads.onFiles}
              wireframe={wireframe}
              disabled={ownUploads.pending || disabled}
              className="iconbtn size-7"
            />
          ) : (
            <PaperclipButton
              onFiles={ownUploads.onFiles}
              disabled={ownUploads.pending || disabled}
              className="size-7 rounded-[var(--radius-8)] text-[var(--t2)] hover:bg-[var(--bubble)] hover:text-[var(--t1)]"
            />
          ))}
        {trailing}
      </div>
    ) : null;

  if (plainText) {
    return (
      <div ref={plainWrapRef} className={cn("flex flex-col gap-1", className)} data-testid={testId}>
        <Textarea
          id={id}
          value={value}
          onChange={(event) => {
            (captureChange ? captureChange() : onChange)?.(event.target.value);
            onEmptyChange?.(isBlankMarkdown(event.target.value));
          }}
          onKeyDown={onPlainKeyDown}
          onFocus={() => onFocusChange?.(true)}
          onBlur={(event) => {
            onBlur?.(event.target.value);
            onFocusChange?.(false);
          }}
          placeholder={placeholder}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          required={required}
          disabled={disabled}
          autoFocus={autoFocus}
          className={editorClassName}
        />
        {actions}
      </div>
    );
  }

  return (
    <div
      ref={dropRef}
      data-testid={testId}
      onFocusCapture={(event) => {
        if (event.currentTarget.contains(event.target)) onFocusChange?.(true);
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onFocusChange?.(false);
      }}
      inert={disabled}
      aria-disabled={disabled === true ? true : undefined}
      className={cn(
        "relative flex min-w-0 flex-col gap-1",
        variant === "field" && FIELD_BOX,
        disabled && "opacity-50",
        className,
      )}
    >
      {ownUploads.enabled && <FileDropOverlay isDragging={isDragging} />}
      {wireframeEnabled && !sharedWireframe ? ownWireframe.element : null}
      <MilkdownEditor
        editable
        readOnly={disabled}
        enableMentions
        value={value}
        onChange={onChange}
        captureChange={captureChange}
        projectId={projectId}
        taskId={taskId ?? undefined}
        uploadScope={uploads.scope ?? undefined}
        repoUrl={repoUrl}
        defaultBranch={defaultBranch}
        repoFiles={repoFiles}
        fileLinks={fileLinks}
        onMetaEnter={onSubmit || onSubmitLive ? submitEditor : undefined}
        enterSubmits={enterSubmits}
        onEscape={onEscape}
        onBlur={() => onBlurRef.current?.(handle.current?.getMarkdown() ?? valueRef.current)}
        onDocumentSelect={onDocumentSelect}
        attachesDocuments={attachesDocuments}
        offerJoinableRoles={offerJoinableRoles}
        onRefsRemoved={onRefsRemoved}
        onEmptyChange={onEmptyChange}
        onFiles={uploads.enabled ? uploads.onFiles : undefined}
        onNewWireframe={wireframeEnabled ? wireframe.openNew : undefined}
        onInsertRef={insert}
        composerRef={handle}
        onReady={handleReady}
        placeholder={placeholder}
        id={id}
        ariaLabel={ariaLabel}
        ariaLabelledBy={ariaLabelledBy}
        required={required}
        className={cn("min-w-0", variant === "field" && "milkdown-scroll", editorClassName)}
      />
      {actions}
    </div>
  );
}
