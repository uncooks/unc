"use client";

import * as React from "react";

import { InlineSaveCheck } from "@/components/ui/inline-save-check";
import { useAsyncControl } from "@/hooks/use-async-control";
import type { AsyncValueSource } from "@/lib/async-value-core";
import type { AsyncWriteQueue } from "@/lib/async-write-queue";
import { cn } from "@/lib/utils";

type InlineEditProps<R> = {
  value: string;
  /** Runs whenever the input loses focus, in either mode. */
  onBlur?: () => void;
  type?: "text" | "password" | "url";
  inputMode?: React.InputHTMLAttributes<HTMLInputElement>["inputMode"];
  /** Bind a `SettingsRow`'s `htmlFor` to the actual input, so the label is
   *  clickable and programmatically associated rather than `aria-label` only. */
  id?: string;
  /** A form mid-submit must not accept more typing: the in-flight request will
   *  not carry it, but the field would re-render as though it had been saved. */
  disabled?: boolean;
  autoFocus?: boolean;
  /**
   * Required. The field collapses to a bare right-aligned value with no border,
   * so an empty one with no placeholder is literally nothing on screen — an
   * invisible control in a row whose label promises something editable.
   */
  placeholder: string;
  /**
   * A refusal of this field's value from outside the widget (a server input
   * error, a form-level check), shown under the input like a `validate` error.
   * Passing the prop, even as null, keeps the error wrapper mounted so the
   * input never remounts when an error appears.
   */
  error?: string | null;
  className?: string;
  ariaLabel?: string;
  /** ID of a note that describes the input independently of an error. */
  describedBy?: string;
  "data-testid"?: string;
  "data-async"?: string;
} & (
  | {
      /** A lazy remote write with a required post-ack confirmation read. */
      save: (value: string) => Promise<R>;
      confirm: () => Promise<void>;
      source?: AsyncValueSource<string>;
      normalize?: (value: string) => string;
      /** Validate the raw draft before submission, including sibling-dependent constraints. */
      validate?: (raw: string) => string | null;
      /** Serialize this field's writes with other controls sharing a persisted value. */
      queue?: AsyncWriteQueue;
      /** Approve, cancel, or hand off a submission before starting the remote write. */
      requestSave?: (value: string, decide: (approved: boolean) => void) => void;
      /**
       * Whether a draft exists: from the first edit until it saves or is
       * discarded. A draft kept through a failed save, or past focus moving to
       * the Save check and on out, still counts. Reported on each change, and
       * to each new callback; pass a stable one.
       */
      onDraftChange?: (drafting: boolean) => void;
      onSave?: never;
      onChange?: never;
    }
  | {
      /** Commits through the caller, including synchronous or deferred flows. */
      onSave?: (value: string) => void;
      /** Parent-controlled draft, with no independent Save or blur-revert. */
      onChange?: (value: string) => void;
      save?: never;
      confirm?: never;
      source?: never;
      normalize?: never;
      validate?: never;
      queue?: never;
      requestSave?: never;
      onDraftChange?: never;
    }
);

const noop = () => Promise.resolve();
const trim = (value: string) => value.trim();

/**
 * A settings value that is simply a field.
 *
 * Replaces the pencil-reveal widget (a read-only borderless input that grew a
 * border when a pencil was clicked, the pencil morphing into a check). That
 * design put a standing column of pencils down the right edge of every settings
 * panel and left the values themselves looking like static text, so the pencil
 * had to carry the whole "this is editable" message on its own.
 *
 * It is a real input at every moment — focusable, tabbable, no mode to enter —
 * but it wears only an underline until it has focus, so at rest the row reads
 * as a label and a right-aligned value that is visibly typeable. Focus is the
 * trigger the pencil used to be.
 *
 * The save button sits INSIDE the field, over the input's right end, which is
 * why the input reserves right padding rather than letting the button overlap
 * the text. It appears only once the draft differs from the saved value, so an
 * untouched panel has nothing floating in it.
 *
 * Enter saves, Escape reverts. Blur discards an unsubmitted draft, except
 * when it includes edits during a remote write or a refused submission.
 * Blur never saves.
 */
export function InlineEdit<R>({
  value,
  onSave,
  save,
  confirm,
  source,
  normalize = trim,
  validate,
  queue,
  requestSave,
  onDraftChange,
  onChange,
  onBlur,
  id,
  type = "text",
  inputMode,
  disabled,
  autoFocus,
  placeholder,
  error: fieldError,
  className,
  ariaLabel,
  describedBy,
  "data-testid": testId,
  "data-async": asyncState,
}: InlineEditProps<R>) {
  const controlled = onChange != null;
  const inputRef = React.useRef<HTMLInputElement>(null);
  const saveRef = React.useRef<HTMLButtonElement>(null);
  const focusInteraction = React.useRef(0);
  const pointerFocus = React.useRef<{ interaction: number; value: string } | null>(null);
  const [draft, setDraft] = React.useState(value);
  // A value that changed underneath us (a save landing, another client, a
  // refetch) replaces a draft the user has not touched, but must not silently
  // discard one they have.
  const [lastValue, setLastValue] = React.useState(value);
  if (value !== lastValue) {
    setLastValue(value);
    if (draft === lastValue) setDraft(value);
  }

  const remoteKey = React.useId();
  const remote = useAsyncControl({
    key: remoteKey,
    value,
    commit: async (next) => {
      await save?.(next);
    },
    confirm: confirm ?? noop,
    source,
    normalize,
    queue,
  });
  const [remoteDraft, setRemoteDraft] = React.useState<{
    value: string;
    keepOnBlur: boolean;
  }>();
  const saveRequest = React.useRef<{ value: string } | null>(null);
  const drafting = remoteDraft !== undefined;
  React.useEffect(() => {
    onDraftChange?.(drafting);
  }, [drafting, onDraftChange]);
  const shown = save ? (remoteDraft?.value ?? remote.value) : controlled ? value : draft;
  const dirty = save ? normalize(shown) !== remote.value : !controlled && draft !== value;
  const error = dirty ? (validate?.(shown) ?? null) : null;
  const shownError = error ?? fieldError ?? null;
  const wrapped = validate != null || fieldError !== undefined;
  const errorId = `${remoteKey}-error`;

  function submitRemote(): void {
    if (saveRequest.current) return;
    const submitted = { value: normalize(shown), keepOnBlur: true };
    setRemoteDraft(submitted);
    saveRequest.current = submitted;
    const decide = (approved: boolean) => {
      if (saveRequest.current !== submitted) return;
      saveRequest.current = null;
      if (!approved) {
        setRemoteDraft((current) => (current === submitted ? undefined : current));
        return;
      }
      // Keep the editor draft through settlement and preserve it on refusal.
      // Only this submission may replace its draft.
      void remote.set(shown).then(({ ok }) => {
        setRemoteDraft((current) => {
          if (current !== submitted) return current;
          return ok ? undefined : { value: shown, keepOnBlur: true };
        });
      });
    };
    if (requestSave) requestSave(submitted.value, decide);
    else decide(true);
  }

  function close(commit: boolean): void {
    if (controlled || (commit && error)) return;
    const el = inputRef.current;
    const inputFocused = el != null && document.activeElement === el;
    if (save) {
      if (commit && dirty) submitRemote();
      else if (!commit) setRemoteDraft(undefined);
    } else {
      if (commit && dirty) onSave?.(draft);
      setDraft(value);
    }
    if (el && inputFocused) el.blur();
    else saveRef.current?.blur();
  }

  const field = (
    <div
      className={cn("iedit", dirty && "dirty", wrapped ? "w-full" : className)}
      {...(save ? remote.asyncProps : { "data-async": asyncState })}
    >
      <input
        ref={inputRef}
        id={id}
        type={type}
        inputMode={inputMode}
        disabled={disabled}
        autoFocus={autoFocus}
        data-testid={testId}
        // Nothing here is a browser-known field — these are project slugs,
        // aliases, header names. An autofill dropdown over a collapsed value is
        // noise at best and overwrites it at worst. `new-password` rather than
        // `off` for secrets: browsers ignore `off` on password inputs and offer
        // a saved credential anyway.
        autoComplete={type === "password" ? "new-password" : "off"}
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        // Password managers ignore `autocomplete` and go by their own opt-outs.
        data-1p-ignore
        data-lpignore="true"
        className="field iedit-input"
        value={shown}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-invalid={shownError ? true : undefined}
        aria-describedby={
          shownError ? [errorId, describedBy].filter(Boolean).join(" ") : describedBy
        }
        onPointerDown={(e) => {
          const el = e.currentTarget;
          const interaction = ++focusInteraction.current;
          pointerFocus.current =
            e.isPrimary && e.button === 0 && document.activeElement !== el
              ? { interaction, value: el.value }
              : null;
        }}
        onPointerCancel={() => {
          pointerFocus.current = null;
          focusInteraction.current += 1;
        }}
        onClick={(e) => {
          const pending = pointerFocus.current;
          pointerFocus.current = null;
          const el = e.currentTarget;
          if (
            pending &&
            pending.interaction === focusInteraction.current &&
            pending.value === el.value &&
            document.activeElement === el &&
            el.selectionStart !== null &&
            el.selectionStart === el.selectionEnd
          ) {
            const end = el.value.length;
            el.setSelectionRange(end, end);
          }
        }}
        onInput={() => {
          focusInteraction.current += 1;
        }}
        onChange={(e) => {
          if (onChange) onChange(e.target.value);
          else if (save) {
            const value = e.target.value;
            setRemoteDraft((current) => ({
              value,
              keepOnBlur: remote.state === "saving" || current?.keepOnBlur === true,
            }));
          } else setDraft(e.target.value);
        }}
        onFocus={(e) => {
          const el = e.currentTarget;
          const interaction = ++focusInteraction.current;
          // Pointer focus completes at click, after the browser places its
          // caret. Keyboard and programmatic focus use the guarded frame.
          if (pointerFocus.current) {
            pointerFocus.current = { interaction, value: el.value };
            return;
          }
          const { value, selectionStart, selectionEnd, selectionDirection } = el;
          requestAnimationFrame(() => {
            if (
              !el.isConnected ||
              document.activeElement !== el ||
              focusInteraction.current !== interaction ||
              el.value !== value ||
              selectionStart === null ||
              el.selectionStart !== selectionStart ||
              el.selectionEnd !== selectionEnd ||
              el.selectionDirection !== selectionDirection
            )
              return;
            const end = el.value.length;
            el.setSelectionRange(end, end);
          });
        }}
        onKeyDown={(e) => {
          focusInteraction.current += 1;
          if (e.key === "Enter") {
            if (controlled) return;
            e.preventDefault();
            close(true);
          } else if (e.key === "Escape") {
            // Escape belongs to the field only when the field has something to
            // cancel. Base UI's dismiss hook listens on `document` and React's
            // root listener sits below it, so swallowing it unconditionally
            // meant the first Escape in a freshly-opened create form — whose
            // first field is autofocused — did nothing at all.
            if (!dirty) return;
            e.preventDefault();
            e.stopPropagation();
            close(false);
          }
        }}
        onBlur={(e) => {
          pointerFocus.current = null;
          focusInteraction.current += 1;
          onBlur?.();
          if (controlled) return;
          // Tabbing to this widget's own save button is a move WITHIN the
          // control, not a click-away — reverting here would empty the draft
          // out from under the button before its keydown could commit it.
          if (e.relatedTarget === saveRef.current) return;
          if (save) setRemoteDraft((current) => (current?.keepOnBlur ? current : undefined));
          else setDraft(value);
        }}
      />
      {dirty ? (
        <InlineSaveCheck
          ref={saveRef}
          disabled={!!error}
          onSave={() => {
            close(true);
          }}
        />
      ) : null}
    </div>
  );
  return wrapped ? (
    <div className={cn("iedit flex-col items-stretch gap-1", className)}>
      {field}
      {shownError && (
        <p id={errorId} role="alert" className="text-xs text-destructive wrap-anywhere">
          {shownError}
        </p>
      )}
    </div>
  ) : (
    field
  );
}
