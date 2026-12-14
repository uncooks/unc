"use client";

import { createContext, useContext, useLayoutEffect, useState } from "react";

/**
 * What a review surface has open over itself: a comment card, the comment
 * list, a composer's mention or slash picker, or one of the host's dialogs.
 * The surface's primary action (Send, Comment, Create task) waits while any is
 * open, so Cmd/Ctrl+Enter never sends past a popover the reviewer is still in.
 */
export interface CommentLayerScope {
  /** Registers one open layer; the returned release is idempotent. */
  open: () => () => void;
  isOpen: () => boolean;
}

const CommentLayerContext = createContext<CommentLayerScope | null>(null);

export const CommentLayerProvider = CommentLayerContext.Provider;

/** A ref count of open layers. Counting does not re-render: readers ask at key time. */
export function createCommentLayerScope(): CommentLayerScope {
  let count = 0;
  return {
    open: () => {
      count += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        count -= 1;
      };
    },
    isOpen: () => count > 0,
  };
}

/** A host's scope, stable for its lifetime. */
export function useCommentLayerScope(): CommentLayerScope {
  const [scope] = useState(createCommentLayerScope);
  return scope;
}

/**
 * Marks a layer open in the nearest review scope; outside one it does nothing.
 * A host registers its own dialogs by passing its scope.
 */
export function useCommentLayer(open: boolean, own?: CommentLayerScope) {
  const nearest = useContext(CommentLayerContext);
  const scope = own ?? nearest;
  useLayoutEffect(() => {
    if (!open || !scope) return;
    return scope.open();
  }, [open, scope]);
}
