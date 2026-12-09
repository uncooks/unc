"use client";

import type { ReactNode } from "react";
import { CommentNavigator, type CommentNavigatorProps } from "./comment-navigator";
import { cn } from "@/lib/utils";

export interface CommentBarProps extends CommentNavigatorProps {
  leading?: ReactNode;
  surfaceNote?: ReactNode;
  children?: ReactNode;
  className?: string;
  keyboardInset?: number;
}

/**
 * The host's primary action and the comment list share one split control at
 * the head of the actions row; other surface actions follow with their own
 * submission/readiness gates.
 */
export function CommentBar({
  leading,
  surfaceNote,
  children,
  className,
  keyboardInset = 0,
  ...navigator
}: CommentBarProps) {
  return (
    <div
      className={cn("comment-bar", className)}
      style={keyboardInset > 0 ? { paddingBottom: keyboardInset + 12 } : undefined}
      data-testid="comment-bar"
    >
      {leading}
      {surfaceNote ? (
        <div className="comment-bar-note">{surfaceNote}</div>
      ) : (
        <div className="comment-bar-spacer" />
      )}
      <div className="comment-bar-actions">
        <CommentNavigator {...navigator} />
        {children}
      </div>
    </div>
  );
}
