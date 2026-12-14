import type { CommentSave } from "@/components/inline-comment";

interface CommitOptions {
  onSave: CommentSave;
  onCancel: () => void;
  onClose?: () => void;
  current: () => string;
  holdBlur?: () => boolean;
  uploading?: () => boolean;
}

/** Repeatable saves share one lifetime, including the final unmount/upload handoff. */
export function createCommentCommitLifecycle(initialBody: string, initialOptions: CommitOptions) {
  let latest = initialOptions;
  const options = () => latest;
  let focused = false;
  let cancelled = false;
  let saved: { body: string; uploading: boolean } | null = null;
  const commit = (body: string, uploading: boolean) => {
    if (cancelled) return;
    if (saved?.body === body && saved.uploading === uploading) return;
    saved = { body, uploading };
    options().onSave(body, uploading ? { uploading: true } : undefined);
  };
  const save = (body?: string): boolean => {
    const current = options();
    if (cancelled || current.holdBlur?.() || current.uploading?.()) return false;
    commit(body ?? current.current(), false);
    return true;
  };
  return {
    update: (next: CommitOptions) => {
      latest = next;
    },
    save,
    close: () => {
      if (cancelled) return;
      const current = options();
      commit(current.current(), current.uploading?.() ?? false);
      current.onClose?.();
    },
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      options().onCancel();
    },
    focus: () => {
      focused = true;
    },
    blur: () => {
      if (focused) save();
    },
    unmount: () => {
      if (cancelled) return;
      const current = options();
      const body = current.current();
      const uploading = current.uploading?.() ?? false;
      if (!uploading && body === (saved?.body ?? initialBody)) return;
      commit(body, uploading);
    },
  };
}

/** Upload completion can append to a closed editor, but never to a cancelled one. */
export function appendCommittedUpload(body: string | null, markdown: string): string | null {
  if (body === null) return null;
  return `${body}${body && !/\s$/.test(body) ? " " : ""}${markdown}`;
}
