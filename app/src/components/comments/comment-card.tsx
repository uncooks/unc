"use client";

import { useRef, useState, type RefObject } from "react";
import { Trash2 } from "lucide-react";
import {
  CommentEditor,
  type CommentEditorHandle,
  type CommentSave,
} from "@/components/inline-comment";
import { isBlankMarkdown } from "@/lib/blank-markdown";
import { useCommentLayer } from "@/components/comments/comment-layers";
import { cn } from "@/lib/utils";

export interface CommentCardProps {
  body: string;
  onSave: CommentSave;
  onRemove: () => void;
  onClose?: () => void;
  /** New selections focus typing; navigation leaves the editor available without autofocus. */
  autoFocus?: boolean;
  pending?: boolean;
  uploading?: boolean;
  editorRef?: RefObject<CommentEditorHandle | null>;
  onDraftChange?: (body: string) => void;
  onAppendUpload?: (markdown: string) => void;
  className?: string;
}

/** The same editing surface is used by prose, diff widgets and canvas notes. */
export function CommentCard({
  body,
  onSave,
  onRemove,
  onClose,
  autoFocus = false,
  pending = false,
  uploading = false,
  editorRef,
  onDraftChange,
  onAppendUpload,
  className,
}: CommentCardProps) {
  const ownRef = useRef<CommentEditorHandle | null>(null);
  const handle = editorRef ?? ownRef;
  useCommentLayer(true);
  const [pendingUpload, setPendingUpload] = useState(false);
  // Save appears once there is something to save; a blank draft only offers delete.
  const [hasText, setHasText] = useState(() => !isBlankMarkdown(body));
  const busy = pending || uploading || pendingUpload;
  return (
    <div className={cn("comment-card", className)} data-testid="comment-card" aria-busy={busy}>
      <CommentEditor
        initialBody={body}
        placeholder="What should change?"
        autoFocus={autoFocus}
        disabled={pending}
        saveBlocked={busy}
        editorRef={handle}
        onDraftChange={(draft) => {
          setHasText(!isBlankMarkdown(draft));
          onDraftChange?.(draft);
        }}
        onAppendUpload={onAppendUpload}
        onUploadPendingChange={setPendingUpload}
        onSave={(text, options) => {
          if (isBlankMarkdown(text) && !options?.uploading) onRemove();
          else onSave(text, options);
        }}
        onCancel={() => undefined}
        onClose={onClose}
      />
      <div className="comment-card-footer">
        <button
          type="button"
          className="comment-card-trash"
          aria-label="Delete comment"
          disabled={busy}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={() => {
            handle.current?.cancel();
            onRemove();
          }}
        >
          <Trash2 size={14} />
        </button>
        {hasText || pendingUpload ? (
          <button
            type="button"
            className="comment-card-save"
            disabled={busy}
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => {
              // Saving finishes the comment: the host's card closes with it.
              handle.current?.close();
            }}
          >
            Save
          </button>
        ) : null}
      </div>
    </div>
  );
}
