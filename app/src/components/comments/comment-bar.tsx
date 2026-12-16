"use client";

import { useId, type ReactNode } from "react";
import { MessageSquareText, Plus, Send } from "lucide-react";
import {
  CommentNavigator,
  type CommentAction,
  type CommentNavigatorProps,
} from "./comment-navigator";
import { cn } from "@/lib/utils";

const trayVerbs = {
  send: { label: "Send", icon: Send },
  "create-task": { label: "Create task", icon: Plus },
  "request-changes": { label: "Request changes", icon: MessageSquareText },
};

interface SharedProps extends Omit<
  CommentNavigatorProps,
  "action" | "items" | "onClear" | "onReveal"
> {
  leading?: ReactNode;
  surfaceNote?: ReactNode;
  children?: ReactNode;
  className?: string;
  keyboardInset?: number;
  items?: CommentNavigatorProps["items"];
  onClear?: CommentNavigatorProps["onClear"];
  onReveal?: CommentNavigatorProps["onReveal"];
}

type TrayAction = Omit<CommentAction, "label" | "icon" | "size" | "variant">;
export type CommentBarProps = SharedProps &
  (
    | { verb?: undefined; action?: CommentAction }
    | {
        verb: keyof typeof trayVerbs;
        action: TrayAction;
        decisions?: ReactNode;
        hint?: string;
        disabledReason?: string | null;
        disabledReasonId?: string;
      }
  );

export function CommentBar(props: CommentBarProps) {
  const {
    leading,
    surfaceNote,
    children,
    className,
    keyboardInset = 0,
    items = [],
    onClear,
    onReveal,
    ...navigator
  } = props;
  const generatedReasonId = useId();
  const tray = props.verb === undefined ? null : props;
  const reasonId = tray?.disabledReasonId ?? generatedReasonId;
  const verb = tray ? trayVerbs[tray.verb] : null;
  const Icon = verb?.icon;
  const action: CommentAction | undefined =
    tray && verb && Icon
      ? {
          // The label hides below a 360px tray; the name and tooltip keep it.
          "aria-label": verb.label,
          tooltip: verb.label,
          ...tray.action,
          // Icon only: 1 + 6 + 14 + 6 + 1, the 28px of the tray's other controls.
          className: cn("@max-[360px]:px-1.5", tray.action.className),
          label: <span className="comment-bar-action-label">{verb.label}</span>,
          icon: <Icon aria-hidden />,
          size: "sm",
          variant: tray.decisions != null ? "outline" : "default",
          disabled: tray.disabledReason ? true : tray.action.disabled,
          "aria-describedby": tray.disabledReason
            ? [tray.action["aria-describedby"], reasonId].filter(Boolean).join(" ")
            : tray.action["aria-describedby"],
        }
      : props.verb === undefined
        ? props.action
        : undefined;
  const list = (
    <CommentNavigator
      items={items}
      onClear={onClear}
      onReveal={onReveal}
      action={action}
      listLabel={navigator.listLabel}
      count={navigator.count}
      disabled={navigator.disabled}
      uploading={navigator.uploading}
    />
  );
  const note = surfaceNote ? (
    <div className="comment-bar-note">{surfaceNote}</div>
  ) : (
    <div className="comment-bar-spacer" />
  );
  return (
    <div
      className={cn("comment-bar", tray && "comment-bar--tray", className)}
      style={keyboardInset > 0 ? { paddingBottom: keyboardInset + 12 } : undefined}
      data-testid="comment-bar"
      data-tray-decisions={tray?.decisions != null ? true : undefined}
    >
      {tray ? (
        <>
          <div className="comment-bar-row">
            {note}
            <div className="comment-bar-actions">{list}</div>
          </div>
          {tray.hint && items.length === 0 && <p className="comment-bar-hint">{tray.hint}</p>}
          {tray.disabledReason && (
            <p className="comment-bar-reason" id={reasonId} role="status">
              {tray.disabledReason}
            </p>
          )}
          {tray.decisions != null && <div className="comment-bar-decisions">{tray.decisions}</div>}
        </>
      ) : (
        <>
          {leading}
          {note}
          <div className="comment-bar-actions">
            {list}
            {children}
          </div>
        </>
      )}
    </div>
  );
}
