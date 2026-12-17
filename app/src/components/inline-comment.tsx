"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";

import { lazyComponent } from "@/components/lazy-component";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { Textarea } from "@/components/ui/textarea";
import { useEscapeWithin } from "@/hooks/use-escape-within";
import { cn } from "@/lib/utils";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import type { BeginTrayUpload, TrayNoteBinding } from "@/lib/tray-note-runtime";
import { createCommentCommitLifecycle } from "@/components/comments/comment-commit";

// The Markdown parts load on demand: the Slack review embed renders only the
// plain fields below and must not evaluate the editor, uploader or toaster.
// Until the chunk arrives each part draws an inert stand-in in its own place,
// so the row, the plan and the drawer around it stay on screen.
const ProseCommentEditor = lazyComponent(
  () => import("@/components/inline-comment-prose").then((module) => module.ProseCommentEditor),
  {
    fallback: ({ initialBody, placeholder }) => (
      <div
        aria-busy
        className="min-w-0 whitespace-pre-wrap break-words text-base text-t3 md:text-13"
      >
        {initialBody || placeholder}
      </div>
    ),
  },
);
const ProseCommentFeedbackField = lazyComponent(
  () =>
    import("@/components/inline-comment-prose").then((module) => module.ProseCommentFeedbackField),
  {
    fallback: ({ value, placeholder }) => (
      <div
        aria-busy
        className="min-h-8 min-w-0 flex-1 whitespace-pre-wrap break-words rounded-[var(--radius-8)] border border-[var(--line)] bg-[var(--content)] p-3 text-13 text-t3"
      >
        {value || placeholder}
      </div>
    ),
  },
);

/**
 * Where review comments live. Under a provider, comment fields are
 * `ProseInput`s with mentions and pills, uploads go to `taskId`, and saved
 * bodies render as Markdown. Without one (the Slack review embed, which has
 * no tRPC session) fields are plain textareas and bodies plain text.
 */
export interface CommentProse {
  projectId: string;
  taskId?: string | null;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  /** Ids of uploads a comment field created, for the host's upload ownership. */
  onUploaded?: (uploadIds: string[]) => void;
  /** Sending the comments grants their document refs; the `@` menu marks attached ones. */
  attachesDocuments?: boolean;
}

const CommentProseContext = createContext<CommentProse | null>(null);

export const CommentProseProvider = CommentProseContext.Provider;

/** The comment fields' scope, or null for plain-text fields. */
export function useCommentProse(): CommentProse | null {
  return useContext(CommentProseContext);
}

type ReportCommentUpload = (key: string, pending: boolean, hold?: () => void) => void;

const CommentUploadsContext = createContext<ReportCommentUpload | null>(null);

/**
 * Collects in-flight uploads from every comment field below it. A review host
 * renders it with `report` from `useCommentUploadGate` and refuses to submit
 * while `uploading`: a pill lands only when its upload returns, and a line
 * comment holds its blur-save until then, so a submit during an upload sends
 * the comment without the file.
 */
const TrayUploadContext = createContext<BeginTrayUpload | undefined>(undefined);

export function CommentUploadsProvider({
  value,
  beginBatch,
  children,
}: {
  value?: ReportCommentUpload | null;
  beginBatch?: BeginTrayUpload;
  children: ReactNode;
}) {
  const parentBatch = useContext(TrayUploadContext);
  return (
    <CommentUploadsContext.Provider value={value ?? null}>
      <TrayUploadContext.Provider value={beginBatch ?? parentBatch}>
        {children}
      </TrayUploadContext.Provider>
    </CommentUploadsContext.Provider>
  );
}

export function useBeginCommentUpload(): BeginTrayUpload | undefined {
  return useContext(TrayUploadContext);
}

/** What `useCommentUploadGate` returns. A drawer host owns one so it outlives `DiffReview`. */
export interface CommentUploadGate {
  uploading: boolean;
  report: ReportCommentUpload;
  holdSwitch: () => boolean;
}

/**
 * The host side of `CommentUploadsProvider`: `uploading` is true while any field
 * below has an upload in flight.
 *
 * `holdSwitch` guards every host path that opens another comment editor or
 * swaps the file under the open one. Opening B unmounts editor A, and an A with
 * an upload in flight has not saved its draft yet (blur-save waits for the
 * pill), so A's edit and its file would both be lost. While such an upload
 * exists `holdSwitch` hands focus back to its editor with a hint and returns
 * true, and the caller does nothing.
 *
 * A line comment's upload stays counted after its editor unmounts, until the
 * file lands in the stored comment (`useTrackCommentUpload`). A host whose
 * review surface can unmount (the drawer's Collapse and scope tabs) owns the
 * gate above that surface, so Send stays blocked across the round trip.
 */
export function useCommentUploadGate(): CommentUploadGate {
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => new Set());
  const holds = useRef(new Map<string, () => void>());
  const report = useCallback<ReportCommentUpload>((key, pending, hold) => {
    if (pending && hold) holds.current.set(key, hold);
    else holds.current.delete(key);
    setKeys((current) => {
      if (current.has(key) === pending) return current;
      const next = new Set(current);
      if (pending) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const holdSwitch = useCallback(() => {
    const hold = holds.current.values().next().value;
    if (!hold) return false;
    hold();
    return true;
  }, []);
  return useMemo(
    () => ({ uploading: keys.size > 0, report, holdSwitch }),
    [keys, report, holdSwitch],
  );
}

let uploadSeq = 0;

/**
 * A comment field's side: wraps one upload batch so the host gate counts it
 * from the call until the batch settles, whether or not the field is still
 * mounted by then. A line comment editor passes `onHold`, which runs when the
 * host refuses an editor switch for this upload's sake. The batch feedback
 * field passes none: switching editors never unmounts it, so its uploads
 * block Send and leave switching alone.
 */
export function useTrackCommentUpload(
  onHold?: () => void,
): (upload: () => Promise<void>) => Promise<void> {
  const report = useContext(CommentUploadsContext);
  const onHoldRef = useRef(onHold);
  useEffect(() => {
    onHoldRef.current = onHold;
  });
  return useCallback(
    async (upload) => {
      uploadSeq += 1;
      const key = `comment-upload-${String(uploadSeq)}`;
      const hold = onHoldRef.current;
      report?.(
        key,
        true,
        hold
          ? () => {
              onHoldRef.current?.();
            }
          : undefined,
      );
      try {
        await upload();
      } finally {
        report?.(key, false);
      }
    },
    [report],
  );
}

/**
 * `uploading`: the editor closed while an upload into it was still in flight.
 * The host keeps the comment even when `body` is blank, because the file is
 * still to land in it through a second `onSave`.
 */
export interface CommentSaveOptions {
  uploading: boolean;
}

export type CommentSave = (body: string, options?: CommentSaveOptions) => void;

export interface CommentEditorHandle {
  getBody: () => string;
  save: () => boolean;
  close: () => void;
  cancel: () => void;
}

export interface CommentEditorProps {
  initialBody: string;
  placeholder: string;
  onSave: CommentSave;
  onCancel: () => void;
  /** Close after committing, independently of an ordinary Save/blur. */
  onClose?: () => void;
  autoFocus?: boolean;
  disabled?: boolean;
  /**
   * The host's Save is unavailable (pending, or an upload it waits for). The
   * submit shortcut is Save, so it does nothing either; Escape still closes.
   */
  saveBlocked?: boolean;
  editorRef?: RefObject<CommentEditorHandle | null>;
  onDraftChange?: (body: string) => void;
  /** Append to the current stored anchor when an upload outlives its editor. */
  onAppendUpload?: (markdown: string) => void;
  onUploadPendingChange?: (pending: boolean) => void;
  className?: string;
}

export interface CommentFeedbackFieldProps {
  ariaLabel?: string;
  id?: string;
  ariaLabelledBy?: string;
  editorClassName?: string;
  value: string;
  /** Late uploads append through this updater, including after the field unmounts. */
  onChange: Dispatch<SetStateAction<string>>;
  placeholder: string;
  onSubmit?: (text: string) => void;
  composerRef?: RefObject<MilkdownComposerHandle | null>;
  disabled?: boolean;
  required?: boolean;
  autoFocus?: boolean;
  onEscape?: () => void;
  onBlur?: (body: string) => void;
  onFocusChange?: (focused: boolean) => void;
  onEmptyChange?: (empty: boolean) => void;
  noteBinding?: TrayNoteBinding;
  onUploadPendingChange?: (pending: boolean) => void;
  offerJoinableRoles?: boolean;
  className?: string;
}

/** Save can repeat without unmounting; Escape commits before closing the host. */
export function useCommentCommit({
  initialBody,
  ...options
}: {
  initialBody: string;
  onSave: CommentSave;
  onCancel: () => void;
  onClose?: () => void;
  current: () => string;
  holdBlur?: () => boolean;
  uploading?: () => boolean;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [commit] = useState(() => createCommentCommitLifecycle(initialBody, options));
  useLayoutEffect(() => {
    commit.update(options);
  });
  useLayoutEffect(
    () => () => {
      commit.unmount();
    },
    [commit],
  );
  return {
    wrapRef,
    onFocus: commit.focus,
    onBlur: (event: ReactFocusEvent<HTMLDivElement>) => {
      const next = event.relatedTarget;
      if (next instanceof Node && wrapRef.current?.contains(next)) return;
      commit.blur();
    },
    save: commit.save,
    close: commit.close,
    cancel: commit.cancel,
  };
}

/** Cmd/Ctrl+Enter in a plain field: stop it here and hand over the text. */
function onModEnter(onSubmit: ((text: string) => void) | undefined) {
  return (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || !onSubmit) return;
    event.preventDefault();
    event.stopPropagation();
    onSubmit(event.currentTarget.value);
  };
}

function PlainCommentEditor({
  initialBody,
  placeholder,
  onSave,
  onCancel,
  onClose,
  autoFocus = true,
  disabled,
  saveBlocked = false,
  editorRef,
  onDraftChange,
  className,
}: CommentEditorProps) {
  const [draft, setDraft] = useState(initialBody);
  const { wrapRef, onFocus, onBlur, save, close, cancel } = useCommentCommit({
    initialBody,
    onSave,
    onCancel,
    onClose,
    current: () => draft,
    holdBlur: () => disabled === true,
  });
  useImperativeHandle(editorRef, () => ({ getBody: () => draft, save, close, cancel }), [
    draft,
    save,
    close,
    cancel,
  ]);
  useEscapeWithin(wrapRef, close);
  return (
    <div
      ref={wrapRef}
      className={cn("comment-editor min-w-0", className)}
      onFocus={onFocus}
      onBlur={onBlur}
      data-testid="comment-editor"
    >
      <Textarea
        rows={1}
        value={draft}
        disabled={disabled}
        onChange={(event) => {
          setDraft(event.target.value);
          onDraftChange?.(event.target.value);
        }}
        onKeyDown={onModEnter(() => {
          // The shortcut is the card's Save: commit and close.
          if (!saveBlocked) close();
        })}
        autoFocus={autoFocus}
        placeholder={placeholder}
        aria-label={placeholder}
        className="comment-editor-input block min-w-0 w-full resize-none rounded-none border-0 bg-transparent p-0 text-base text-t1 shadow-none field-sizing-content md:text-14"
      />
    </div>
  );
}

/**
 * The in-place comment editor shared by the plan surface and the review
 * drawers. It sits where the read-only body was, so entering edit mode
 * changes the row background and little else. See `useCommentCommit` for
 * its save, close and explicit cancellation lifecycle.
 */
export function CommentEditor(props: CommentEditorProps) {
  const prose = useCommentProse();
  return prose ? (
    <ProseCommentEditor prose={prose} {...props} />
  ) : (
    <PlainCommentEditor {...props} />
  );
}

/**
 * The batch's free-text feedback field. Cmd/Ctrl+Enter submits the batch;
 * without a submit action it is an ordinary field.
 */
function PlainCommentFeedbackField(props: CommentFeedbackFieldProps) {
  const ref = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const binding = props.noteBinding;
  useLayoutEffect(
    () =>
      binding?.mount({
        read: () => inputRef.current?.value,
        refresh: (markdown) => {
          if (inputRef.current && inputRef.current.value !== markdown)
            inputRef.current.value = markdown;
        },
      }),
    [binding],
  );
  useEscapeWithin(ref, props.onEscape);
  return (
    <div ref={ref} className="comment-surface-note min-w-0 flex-1">
      <Textarea
        ref={inputRef}
        id={props.id}
        aria-labelledby={props.ariaLabelledBy}
        value={props.value}
        onPointerDownCapture={binding?.takeLease}
        onFocus={() => {
          binding?.takeLease();
          props.onFocusChange?.(true);
        }}
        onChange={(event) => {
          (binding ? binding.captureChange() : props.onChange)?.(event.target.value);
          props.onEmptyChange?.(isBlankMarkdown(event.target.value));
        }}
        onKeyDown={onModEnter(props.onSubmit)}
        placeholder={props.placeholder}
        aria-label={props.ariaLabel ?? props.placeholder}
        rows={1}
        disabled={props.disabled}
        required={props.required}
        autoFocus={props.autoFocus}
        onBlur={(event) => {
          props.onBlur?.(event.target.value);
          props.onFocusChange?.(false);
        }}
        className={cn(
          "comment-surface-note-input min-h-0 min-w-0 flex-1 resize-none px-2.5 py-1.5 text-base md:text-14 field-sizing-content",
          props.className,
          props.editorClassName,
        )}
      />
    </div>
  );
}

export function CommentFeedbackField(props: CommentFeedbackFieldProps) {
  const prose = useCommentProse();
  return prose ? (
    <ProseCommentFeedbackField prose={prose} {...props} />
  ) : (
    <PlainCommentFeedbackField {...props} />
  );
}
