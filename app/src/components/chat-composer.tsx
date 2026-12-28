"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import {
  memo,
  createContext,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEventHandler,
  type ReactNode,
} from "react";
import { ArrowUp, ChevronRight, Eraser } from "lucide-react";
import {
  type InsertRef,
  MilkdownEditor,
  type MilkdownComposerHandle,
} from "@/components/milkdown-editor";
import { FileDropOverlay } from "@/components/file-drop-overlay";
import { ComposerAddMenu, useWireframeInsert } from "@/components/composer-add-menu";
import { PaperclipButton } from "@/components/paperclip-button";
import { useProseUploads } from "@/components/prose-input";
import { useFileDrop } from "@/hooks/use-file-drop";
import { useEnterSubmits } from "@/contexts/user-prefs";
import { useComposerUploadOwnership } from "@/hooks/use-composer-upload-ownership";
import type { ForgeChannelRef } from "@/lib/forge-channel-ref";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { cn } from "@/lib/utils";
import type { UploadScope } from "@/hooks/use-file-uploader";
import type { RegisterLiveDraft } from "@/hooks/use-draft-storage";

const ComposerSendAvailability = createContext(true);
export const ComposerSendAvailabilityProvider = ComposerSendAvailability.Provider;

function isHandoffKey(key: string) {
  return ["Enter", " ", "ArrowUp", "ArrowDown", "Escape"].includes(key);
}

export function useComposerSendAvailability() {
  return useContext(ComposerSendAvailability);
}

/** The composer's editor when it holds focus, else null. A focused Send
 *  button (the keyboard path) or a field outside the composer is not it. */
export function focusedComposerEditor<T extends { closest(selector: string): object | null }>(
  composer: { contains(node: NoInfer<T>): boolean } | null,
  active: T | null,
): T | null {
  if (!composer || !active || !composer.contains(active)) return null;
  return active.closest(".ProseMirror") ? active : null;
}

function activeHtmlElement() {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

/** Confirmation updates the control without rendering the editor. */
export function ComposerSendButton({
  disabled,
  sending,
  onClick,
  onMouseDown,
  testId,
  className,
  describedBy,
}: {
  disabled: boolean;
  sending: boolean;
  onClick: () => void;
  onMouseDown?: MouseEventHandler<HTMLButtonElement>;
  testId: string;
  /** Overrides the 28px composer-chrome size, e.g. `size-8` in a 32px row. */
  className?: string;
  /** The id of the reason `ControlHint` shows on this control. */
  describedBy?: string | undefined;
}) {
  const available = useComposerSendAvailability();
  return (
    <button
      type="button"
      disabled={!available || disabled}
      onClick={onClick}
      onMouseDown={onMouseDown}
      aria-label="Send message"
      aria-describedby={describedBy}
      data-testid={testId}
      className={cn("iconbtn btn-primary md:ml-1 size-7", "disabled:opacity-40", className)}
    >
      <PendingIcon pending={sending} icon={ArrowUp} className="size-3.5" />
    </button>
  );
}

// ---------------------------------------------------------------------------
// The chat composer shell for ordinary and manager tasks. Presentation only:
// geometry, editor wiring and trailing controls. TaskChatView owns submission.
//
// Geometry matches the transcript column in `chat-transcript.tsx` — same
// `mx-auto max-w-4xl` and 32px gutter — so text lines up across the hairline.
// No box: the composer is text on the page paper, the wrapper's top hairline is
// the only divider, and a mono `>` marks where input starts.
//
// MEMO, like `ChatTranscript` and for the same reason. A working agent pushes
// `/ws/ui` events and `/ws/user` entity frames many times a second, each one
// re-rendering the chat view; without this every one of them also re-rendered a
// live ProseMirror tree and its mention/slash popovers, which is what makes
// characters arrive out of order under load. Callers owe
// this component stable callbacks — a handler rebuilt per render turns the memo
// back off — hence `useEventCallback` in `task-chat-view`. `draft` and `sending`
// are the props that legitimately change while the composer is in use.
// ---------------------------------------------------------------------------

export const ChatComposer = memo(function ChatComposer({
  projectId,
  repoUrl,
  defaultBranch,
  uploadScope,
  sourceTaskId,
  draft,
  setDraft,
  clearDraft,
  registerLiveDraft,
  takeDraftFocusRestore,
  onSend,
  sending,
  canSend,
  sendDisabledReason,
  placeholder,
  sendTestId,
  clearTestId,
  enableWireframe = false,
  trailing,
  onDocumentSelect,
  onRefsRemoved,
  offerJoinableRoles,
  onClearDocuments,
  uploadOwnershipKey,
  onFocusChange,
}: {
  projectId: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  /** Absent until the owning task exists — the manager creates its task on first
   *  send. Uploads (paperclip, drop, paste) need it. */
  uploadScope?: UploadScope;
  sourceTaskId?: string;
  draft: string;
  setDraft: (value: string) => void;
  clearDraft: () => void;
  registerLiveDraft: RegisterLiveDraft;
  takeDraftFocusRestore: () => boolean;
  /** Receives live editor text. Resolve after device persistence; false keeps
   *  the draft. Successful persistence clears an unchanged editor. */
  onSend: (text: string, channelRefs?: ForgeChannelRef[]) => Promise<boolean | undefined>;
  sending: boolean;
  /** Checked before clearing the editor, including keyboard submission. */
  canSend?: () => boolean;
  /** Blocks sending. The composer draws no text for it: the status line says why. */
  sendDisabledReason?: string;
  placeholder: string;
  /* Passed whole, not built from a prefix: a template-generated `data-testid`
     cannot be found by grepping for the id an e2e spec uses, which is exactly
     how a spec goes stale without anyone noticing. */
  sendTestId: string;
  clearTestId: string;
  enableWireframe?: boolean;
  /** Controls between the clear and send buttons (e.g. a restart popover). */
  trailing?: ReactNode;
  /** Records a canonical document ref chosen from the mention picker. */
  onDocumentSelect?: (ref: string) => void;
  /** Hrefs whose last pill a user edit removed. */
  onRefsRemoved?: (hrefs: string[]) => void;
  /** Task chat only: the mention popover lists roles a mention adds to the task. */
  offerJoinableRoles?: boolean;
  /** Clears refs recorded for the draft when the whole composer is cleared. */
  onClearDocuments?: () => void;
  /**
   * Persists the uploads this composer created under this key. A send deletes
   * the ones whose pill is gone; Clear deletes every unsent one.
   */
  uploadOwnershipKey?: string;
  onFocusChange?: (focused: boolean) => void;
}) {
  const [focused, setFocused] = useState(false);
  const focusWithin = useRef(false);
  const auxiliaryHandoff = useRef(false);
  const ownedEvents = useRef(new WeakSet<Event>());
  const editorFocusVersion = useRef(0);
  useEffect(() => {
    onFocusChange?.(focused);
    return () => onFocusChange?.(false);
  }, [focused, onFocusChange]);
  const composerRef = useRef<HTMLDivElement>(null);
  const auxiliaryRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!focused) return;
    const frames = new Set<number>();
    const checkOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && composerRef.current?.contains(target)) return;
      // Body focus can be the gap between an editor blur and a widget's
      // deferred focus. An actual pointer down on the page still exits.
      if (
        event.type === "focusin" &&
        (target === document.body || target === document.documentElement)
      )
        return;
      const version = editorFocusVersion.current;
      // Document capture also sees events in React portals. Classify them
      // after their logical composer capture handler has marked ownership,
      // even if a widget stops propagation.
      const frame = requestAnimationFrame(() => {
        frames.delete(frame);
        if (
          ownedEvents.current.has(event) ||
          editorFocusVersion.current !== version ||
          (event.type === "focusin" && document.activeElement !== target && focusWithin.current)
        )
          return;
        auxiliaryHandoff.current = false;
        setFocused(false);
      });
      frames.add(frame);
    };
    document.addEventListener("pointerdown", checkOutside, true);
    document.addEventListener("focusin", checkOutside, true);
    return () => {
      document.removeEventListener("pointerdown", checkOutside, true);
      document.removeEventListener("focusin", checkOutside, true);
      for (const frame of frames) cancelAnimationFrame(frame);
    };
  }, [focused]);
  const insertRef = useRef<InsertRef | null>(null);
  const uploadOwnership = useComposerUploadOwnership(
    uploadScope && uploadOwnershipKey ? uploadOwnershipKey : null,
  );
  const uploads = useProseUploads({
    projectId,
    uploadScope,
    insertRef,
    onUploaded: (ids) => {
      uploadOwnership?.add(ids);
    },
    // The hook calls the latest render's fallback, so `draft` is current.
    onFallback: (markdown) => {
      setDraft(`${draft}${draft && !/\s$/.test(draft) ? " " : ""}${markdown}`);
    },
  });
  const onFiles = uploads.onFiles;
  const wireframe = useWireframeInsert({
    projectId,
    sourceTaskId,
    onSaved: (ref) => {
      const text = `${ref} `;
      if (insertRef.current) insertRef.current(text);
      else setDraft(`${draft}${draft && !draft.endsWith(" ") ? " " : ""}${text}`);
    },
  });
  const { isDragging, dropRef } = useFileDrop({ enabled: uploads.enabled, onFiles });
  const setComposerElement = useCallback(
    (element: HTMLDivElement | null) => {
      composerRef.current = element;
      dropRef(element);
    },
    [dropRef],
  );

  // The memo above is observable only as an ABSENCE of renders, and no spec can
  // see React's work from the outside. So the count goes on the DOM: a socket
  // frame that re-renders the chat view must leave this number alone, and
  // `e2e/composer-hydration-stability.spec.ts` fails if it moves. One attribute
  // write per composer render, which is rare by construction — and on the
  // wrapper, never on the editor's own DOM, which must not be written from a
  // dispatch.
  const renderCount = useRef(0);
  useEffect(() => {
    renderCount.current += 1;
    composerRef.current?.setAttribute("data-composer-renders", String(renderCount.current));
  });

  // `draft` is React state fed by the editor's 200ms-debounced change flush, so it
  // trails the caret. That is fine for persistence, which is all it is for, and
  // wrong for everything the user does in the moment after a keystroke:
  //
  //  - what gets SENT. `editorRef.getMarkdown()` reads the document at the
  //    instant of the click, so a message cannot go out missing its last
  //    characters.
  //  - CLEARING. `clearDraft` only empties React state. The document still
  //    holds the sent text, and the pending change flush serialises it and
  //    hands it back, so the message reappears in the composer. The document
  //    has to be emptied here, in the same turn.
  //  - whether the buttons are THERE. Emptiness flips at most twice per message,
  //    so the editor reports it live without re-rendering the chat per keystroke
  //    (doing that made ProseMirror reorder characters under load).
  const editorRef = useRef<MilkdownComposerHandle | null>(null);
  const enterSubmits = useEnterSubmits();
  const draftRef = useRef(draft);
  const [hasContent, setHasContent] = useState(() => draft.trim().length > 0);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useLayoutEffect(
    () =>
      registerLiveDraft(() => ({
        value: editorRef.current?.getMarkdown() ?? draftRef.current,
        focused: composerRef.current?.contains(document.activeElement) ?? false,
      })),
    [registerLiveDraft],
  );

  useEffect(() => {
    if (!takeDraftFocusRestore()) return;
    const frame = requestAnimationFrame(() => {
      editorRef.current?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [takeDraftFocusRestore]);

  const submit = useCallback(() => {
    // The button and keyboard shortcut share this guard. Persistence keeps
    // the editor intact, and a later edit keeps the next draft from being cleared.
    if (sendDisabledReason || canSend?.() === false || sending || uploads.pending) return;
    const channelSubmission = editorRef.current?.getChannelSubmission?.();
    const text = channelSubmission?.text ?? editorRef.current?.getMarkdown() ?? draft;
    const channelRefs = channelSubmission?.channelRefs ?? [];
    if (isBlankMarkdown(text)) return;
    // The submitted uploads stay put while the send persists, whatever the
    // editor does meanwhile.
    const reservation = uploadOwnership?.reserve(text);
    const release = () => {
      if (reservation !== undefined) uploadOwnership?.release(reservation);
    };
    const saving = channelRefs.length > 0 ? onSend(text, channelRefs) : onSend(text);
    void saving.then((saved) => {
      if (saved === false) {
        release();
        return;
      }
      // A null editor unmounted mid-send; its draft lives on in storage.
      const currentSubmission = editorRef.current?.getChannelSubmission?.();
      const current = currentSubmission?.text ?? editorRef.current?.getMarkdown() ?? null;
      if (
        current === text &&
        editorRef.current &&
        JSON.stringify(currentSubmission?.channelRefs ?? []) === JSON.stringify(channelRefs)
      ) {
        clearDraft();
        editorRef.current.clear();
      }
      if (reservation !== undefined) void uploadOwnership?.settleSent(reservation, text, current);
    }, release);
  }, [
    draft,
    onSend,
    sending,
    canSend,
    sendDisabledReason,
    uploads.pending,
    clearDraft,
    uploadOwnership,
  ]);

  // A primary Send press leaves focus in the editor (see the Send button's
  // mousedown); the click attempts submission, then blurs the editor whether
  // or not the send was accepted, ending the editing session. A
  // keyboard-focused Send keeps its focus.
  const sendClick = useCallback(() => {
    submit();
    focusedComposerEditor(composerRef.current, activeHtmlElement())?.blur();
  }, [submit]);

  const clearAll = useCallback(() => {
    editorRef.current?.clear();
    editorRef.current?.focus();
    clearDraft();
    onClearDocuments?.();
    void uploadOwnership?.discardAll();
  }, [clearDraft, onClearDocuments, uploadOwnership]);

  return (
    <div
      ref={setComposerElement}
      data-testid="chat-composer"
      data-editing={focused || undefined}
      onPointerDownCapture={(event) => {
        auxiliaryHandoff.current = false;
        const target = event.target;
        // Modal backdrops are logical portal descendants, but a press on
        // them is a press outside the composer, not an auxiliary gesture.
        if (
          target instanceof Element &&
          !composerRef.current?.contains(target) &&
          target.closest('[data-base-ui-inert][role="presentation"], [data-slot$="-overlay"]')
        )
          return;
        ownedEvents.current.add(event.nativeEvent);
      }}
      onPointerCancelCapture={() => {
        auxiliaryHandoff.current = false;
        if (!focusWithin.current) setFocused(false);
      }}
      onKeyDownCapture={(event) => {
        if (event.key === "Tab" || isHandoffKey(event.key)) {
          auxiliaryHandoff.current = false;
        }
      }}
      onFocusCapture={(event) => {
        ownedEvents.current.add(event.nativeEvent);
        focusWithin.current = true;
        // Only the editor begins an editing session. Auxiliary buttons and
        // their portals retain it during a focus handoff, but opening them
        // from rest must not move their own tap target.
        const target = event.target;
        if (target instanceof HTMLElement && composerRef.current?.contains(target)) {
          if (!auxiliaryRef.current?.contains(target)) auxiliaryHandoff.current = false;
          if (target.closest(".ProseMirror")) {
            editorFocusVersion.current += 1;
            setFocused(true);
          }
        }
      }}
      onBlurCapture={(event) => {
        focusWithin.current = false;
        // Focus transfers with a concrete destination are classified by
        // focusin, including logically owned portaled widgets.
        if (
          event.relatedTarget &&
          event.relatedTarget !== document.body &&
          event.relatedTarget !== document.documentElement
        )
          return;
        queueMicrotask(() => {
          if (!focusWithin.current && !auxiliaryHandoff.current && composerRef.current) {
            setFocused(false);
          }
        });
      }}
      className={cn(
        "relative mx-auto w-full max-w-4xl py-2 pl-6",
        focused ? "pr-2 md:pr-12" : "pr-12",
      )}
    >
      <FileDropOverlay isDragging={isDragging} />
      {/* Send shares the editor row. Focused mobile editing moves auxiliary controls above it. */}
      <div className="flex w-full flex-row items-end gap-2">
        <div className="flex-1 min-w-0">
          {/* Prompt marker. A boxless composer gives the caret nothing to sit
              against, so the chevron is what says "type here". Top-aligned so
              it pins to the FIRST line as the draft grows. `[&>*]:flex-1` would
              have stretched it too, hence the `:last-child` scope. */}
          <div className="min-h-8 flex items-start gap-1 py-1 [&>*:last-child]:flex-1 [&>*:last-child]:min-w-0">
            {/* Centred in an `h-6` box rather than nudged with a margin: 24px is
                the first line's box (15px at `leading-relaxed`), so the glyph
                lands on the text's optical centre and stays there if the type
                changes. Hangs into the 24px left page gutter (`-ml-5` = its own
                16px plus the 4px gap) so the draft text keeps the same left line as
                the transcript prose above the hairline. */}
            <span aria-hidden className="-ml-5 flex h-6 shrink-0 items-center">
              <ChevronRight className="size-4 text-t3" />
            </span>
            <MilkdownEditor
              editable
              enableMentions
              projectId={projectId}
              repoUrl={repoUrl}
              defaultBranch={defaultBranch}
              uploadScope={uploadScope}
              onDocumentSelect={onDocumentSelect}
              onRefsRemoved={onRefsRemoved}
              offerJoinableRoles={offerJoinableRoles}
              attachesChannels
              onInsertRef={insertRef}
              onFiles={uploads.enabled ? onFiles : undefined}
              onNewWireframe={enableWireframe ? wireframe.openNew : undefined}
              ariaLabel={placeholder}
              value={draft}
              onChange={setDraft}
              onMetaEnter={submit}
              enterSubmits={enterSubmits}
              onUndoAll={clearAll}
              composerRef={editorRef}
              onEmptyChange={(isEmpty) => {
                setHasContent(!isEmpty);
              }}
              placeholder={placeholder}
              /* The editor scrolls at 40vh rather than growing without limit:
                 an uncapped draft grows the composer past the top of the
                 page's `overflow-hidden` container on a short phone screen. */
              className="milkdown-scroll rounded-none border-0 bg-transparent text-15"
            />
          </div>
        </div>
        <div className="flex h-8 items-center gap-0.5 shrink-0 self-end">
          <div
            ref={auxiliaryRef}
            data-testid="composer-auxiliary-controls"
            onPointerDownCapture={(event) => {
              // Only the toolbar and its React portals can retain editing
              // across a deferred focus handoff. Ordinary actions such as
              // Send can end with their button disabled and focus on body.
              if (focused && ownedEvents.current.has(event.nativeEvent)) {
                auxiliaryHandoff.current = true;
              }
            }}
            onKeyDownCapture={(event) => {
              if (focused && isHandoffKey(event.key)) auxiliaryHandoff.current = true;
            }}
            className={cn(
              "flex items-center gap-0.5",
              focused &&
                "absolute right-2 bottom-full z-10 mb-2 rounded-md bg-content md:static md:mb-0 md:bg-transparent",
            )}
          >
            {enableWireframe ? (
              <ComposerAddMenu
                projectId={projectId}
                onFiles={onFiles}
                showFile={uploads.enabled}
                disabled={uploads.pending}
                wireframe={wireframe}
              />
            ) : (
              uploads.enabled && (
                <PaperclipButton
                  onFiles={onFiles}
                  disabled={uploads.pending}
                  className="size-7 rounded-[var(--radius-8)] text-[var(--t2)] hover:bg-[var(--bubble)] hover:text-[var(--t1)]"
                />
              )
            )}
            {hasContent && !sending && (
              <button
                type="button"
                onClick={clearAll}
                aria-label="Clear message"
                data-testid={clearTestId}
                className="iconbtn size-7"
              >
                <Eraser className="size-3.5" />
              </button>
            )}
            {trailing}
          </div>
          {(hasContent || sending) && (
            <ComposerSendButton
              disabled={!hasContent || sending || uploads.pending || Boolean(sendDisabledReason)}
              sending={sending}
              onClick={sendClick}
              // Safari by default never focuses a pressed plain button, so an
              // uncancelled press would blur the editor, end editing and move
              // Send before the release. Keeping the editor's focus until the
              // click means the press either reaches Send's click or does
              // nothing. Focus held elsewhere keeps the default, so a field
              // such as the task title still blurs and commits.
              onMouseDown={(event) => {
                if (
                  event.button === 0 &&
                  focusedComposerEditor(composerRef.current, activeHtmlElement())
                )
                  event.preventDefault();
              }}
              testId={sendTestId}
            />
          )}
        </div>
      </div>
      {enableWireframe ? wireframe.element : null}
    </div>
  );
});
