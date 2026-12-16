"use client";

import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { SurfaceNoteFieldProps } from "@/components/comments/surface-note-field";
import { useCommandDraftState, useCommandDraftStore } from "@/components/command-draft-provider";
import { useEventCallback } from "@/hooks/use-event-callback";
import { useCommentActionModEnter } from "@/hooks/use-review-root";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import type { BeginTrayUpload, TrayNoteBinding } from "@/lib/tray-note-runtime";

type TrayIntent<Payload> =
  | { kind: "submit"; payload: Payload }
  | { kind: "intent"; run: () => void }
  | { kind: "empty" };

interface TrayNoteOptions<Payload> {
  owner: string;
  field: string;
  prose?: SurfaceNoteFieldProps["prose"];
  root: HTMLElement | null;
  layers: { isOpen: () => boolean };
  blocked?: boolean;
  /** Must be pure: also used to preview limits for the disabled state. */
  prepare: (markdown: string) => TrayIntent<Payload>;
  limits?: (payload: Payload) => string | null;
  submit: (payload: Payload) => void | Promise<void>;
  /** Uses the host's upload delete transport for files that arrive after discard. */
  discardUploads: (ids: string[]) => void;
}

/**
 * The field can disappear without losing the source draft or its upload gate.
 * Hosts with a transient draft call discard only when that draft's lifetime ends.
 */
export function useTrayNote<Payload>({
  owner,
  field,
  prose,
  root,
  layers,
  blocked = false,
  prepare,
  limits,
  submit,
  discardUploads,
}: TrayNoteOptions<Payload>) {
  const drafts = useCommandDraftStore();
  const runtime = drafts.trayNotes;
  const [value, setValue] = useCommandDraftState(owner, field, "");
  const [focused, setFocused] = useState(false);
  const uploading = useSyncExternalStore(
    drafts.subscribe,
    () => runtime.isUploading(owner),
    () => false,
  );
  const empty = useSyncExternalStore(
    drafts.subscribe,
    () => runtime.isEmpty(owner, field),
    () => isBlankMarkdown(value),
  );
  const reader = useRef<Parameters<TrayNoteBinding["mount"]>[0] | null>(null);
  const captureUpload = useEventCallback(() =>
    runtime.captureNoteUpload(owner, field, reader.current, discardUploads),
  );
  const binding = useMemo(
    () =>
      ({
        mount(editor) {
          reader.current = editor;
          const unmount = runtime.mount(owner, field, editor);
          return () => {
            unmount();
            if (reader.current !== editor) return;
            reader.current = null;
            setFocused(false);
          };
        },
        takeLease() {
          if (reader.current) runtime.takeLease(owner, field, reader.current);
        },
        captureChange() {
          return reader.current ? runtime.captureChange(owner, field, reader.current) : undefined;
        },
        captureUpload,
      }) satisfies TrayNoteBinding,
    [runtime, owner, field, captureUpload],
  );

  const flush = useEventCallback(() => runtime.flush(owner, field));
  const commit = useEventCallback(() => runtime.commit(owner, field, reader.current));
  const readLive = useEventCallback(() => runtime.readLive(owner, field));
  const beginBatch: BeginTrayUpload = useEventCallback((hold) =>
    runtime.beginUpload(owner, discardUploads, hold),
  );
  const holdSwitch = useEventCallback(() => runtime.holdSwitch(owner));
  const discard = useCallback(() => {
    drafts.discard(owner);
  }, [drafts, owner]);

  const preview = prepare(value);
  const disabledReason = preview.kind === "submit" ? (limits?.(preview.payload) ?? null) : null;

  const { runPrimary, onRootKeyDown } = useCommentActionModEnter(root, layers.isOpen, {
    blocked: blocked || uploading,
    run: () => {
      if (runtime.isUploading(owner)) return;
      const markdown = commit();
      const intent = prepare(markdown);
      if (intent.kind === "intent") intent.run();
      if (intent.kind !== "submit") return;
      if (limits?.(intent.payload)) return;
      void submit(intent.payload);
    },
  });

  const submitPrimary: () => void = runPrimary;
  const fieldProps = {
    value,
    onChange: setValue,
    onBlur: () => {
      // Only a dirty leased reader writes. Focus may already have handed off.
      flush();
    },
    onFocusChange: setFocused,
    onEmptyChange: (isEmpty: boolean) => {
      if (reader.current) runtime.reportEmpty(owner, field, reader.current, isEmpty);
    },
    onSubmit: submitPrimary,
    noteBinding: binding,
    prose,
  } satisfies SurfaceNoteFieldProps;

  return {
    fieldProps,
    empty,
    focused,
    uploading,
    beginBatch,
    holdSwitch,
    flush,
    commit,
    readLive,
    discard,
    disabledReason,
    runPrimary: submitPrimary,
    onRootKeyDown,
  };
}
