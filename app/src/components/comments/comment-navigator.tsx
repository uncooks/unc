"use client";

import { useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from "react";
import { ChevronUp, MessageSquarePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Tooltip, TooltipContent, TooltipTrigger, useCoarsePointer } from "@/components/ui/tooltip";
import { useCommentLayer } from "@/components/comments/comment-layers";
import { useEscapeWithin } from "@/hooks/use-escape-within";
import { cn } from "@/lib/utils";

export interface CommentNavigationItem {
  id: string;
  label: string;
  anchor?: string;
  detail?: string;
  number?: number;
}

/** The host's primary action, joined to the list chevron. */
export type CommentAction = Omit<ComponentProps<typeof Button>, "children"> & {
  label: ReactNode;
  /** Shown as a decorative badge when positive; the accessible name stays `label`. */
  count?: number;
  icon?: ReactNode;
  /** The label as a tooltip, for an action whose label can collapse to its icon. */
  tooltip?: string;
  pending?: boolean;
  "data-testid"?: string;
  "data-uploading"?: string;
};

export function commentCountLabel(count: number): string {
  return `${String(count)} ${count === 1 ? "comment" : "comments"}`;
}

export interface CommentNavigatorProps {
  items: readonly CommentNavigationItem[];
  action?: CommentAction;
  /** Accessible name of the list chevron; defaults to "N comments". */
  listLabel?: string;
  count?: number;
  onReveal?: (id: string) => void;
  /** Host clears this review/scope, including navigator-only comments; the overall note remains. */
  onClear?: () => void;
  disabled?: boolean;
  uploading?: boolean;
  className?: string;
}

export function CommentNavigator({
  items,
  action,
  listLabel,
  count = items.length,
  onReveal,
  onClear,
  disabled = false,
  uploading = false,
  className,
}: CommentNavigatorProps) {
  const [open, setOpen] = useState(false);
  // Registered as rendered: the list unmounts with its last item.
  useCommentLayer(open && items.length > 0);
  const contentRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const busy = disabled || uploading;
  useEscapeWithin(
    contentRef,
    open
      ? () => {
          setOpen(false);
          triggerRef.current?.focus();
        }
      : undefined,
  );
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const rows = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-comment-id]:not(:disabled)"),
    );
    if (!rows.length) return;
    const index = rows.findIndex((row) => row === document.activeElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? rows.length - 1
          : index < 0
            ? event.key === "ArrowDown"
              ? 0
              : rows.length - 1
            : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
    event.preventDefault();
    event.stopPropagation();
    rows[next]?.focus();
  };
  const hasList = items.length > 0;
  if (!action && !hasList) return null;
  // A list trigger without an action is a neutral secondary control.
  const variant = action?.variant ?? (action ? "default" : "outline");
  const size = action?.size === "sm" ? "sm" : "default";
  const divider =
    variant === "default"
      ? "shadow-[inset_1px_0_0_0_color-mix(in_oklab,var(--color-primary-foreground)_40%,transparent)]"
      : "shadow-[inset_1px_0_0_0_var(--line)]";
  const primary = action ? (
    <ActionButton action={action} joined={hasList} size={size} variant={variant} />
  ) : null;
  if (!hasList) return primary;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <ButtonGroup ref={groupRef} className={className} data-testid="comment-split">
        {primary}
        <PopoverTrigger
          render={
            <Button
              ref={triggerRef}
              type="button"
              variant={variant}
              size={size === "sm" ? "icon-sm" : "icon"}
              className={cn(action && "rounded-l-none bg-clip-border", action && divider)}
              data-testid="comment-list-trigger"
            />
          }
          aria-label={listLabel ?? commentCountLabel(count)}
        >
          <ChevronUp className="size-3.5" aria-hidden />
        </PopoverTrigger>
      </ButtonGroup>
      <PopoverContent
        anchor={action ? groupRef : undefined}
        side="top"
        align="end"
        className="comment-navigator"
        aria-label="Comments"
        finalFocus={false}
        initialFocus={() =>
          contentRef.current?.querySelector<HTMLButtonElement>(
            "[data-comment-id]:not(:disabled)",
          ) ?? contentRef.current
        }
      >
        <div ref={contentRef} tabIndex={-1} onKeyDown={onKeyDown}>
          <div className="comment-navigator-header">
            <span>{commentCountLabel(count)}</span>
            {onClear && (
              <button
                type="button"
                className="comment-navigator-clear"
                aria-label="Clear all comments"
                disabled={busy || items.length === 0}
                onClick={() => {
                  setOpen(false);
                  onClear();
                }}
              >
                Clear
              </button>
            )}
          </div>
          <ol className="comment-navigator-list">
            {items.map((item, index) => (
              <li key={item.id}>
                <button
                  type="button"
                  data-comment-id={item.id}
                  className="comment-navigator-item"
                  disabled={busy}
                  onClick={() => {
                    setOpen(false);
                    onReveal?.(item.id);
                  }}
                >
                  <span className="comment-navigator-number" aria-hidden>
                    {item.number ?? index + 1}
                  </span>
                  <span className="min-w-0">
                    <span className="comment-navigator-label">
                      {item.anchor && (
                        <span className="comment-navigator-anchor">{item.anchor} · </span>
                      )}
                      {item.label}
                    </span>
                    {item.detail ? (
                      <span className="comment-navigator-detail">{item.detail}</span>
                    ) : null}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ActionButton({
  action,
  joined,
  size,
  variant,
}: {
  action: CommentAction;
  joined: boolean;
  size: "default" | "sm";
  variant: NonNullable<CommentAction["variant"]>;
}) {
  const { label, count = 0, icon, tooltip, pending = false, className, ...props } = action;
  const coarse = useCoarsePointer();
  const button = (
    <Button
      type="button"
      {...props}
      variant={variant}
      size={size}
      className={cn(joined && "rounded-r-none bg-clip-border", className)}
    >
      <PendingIcon
        pending={pending}
        icon={MessageSquarePlus}
        idleIcon={icon}
        className={size === "sm" ? "size-3.5" : undefined}
      />
      {label}
      {count > 0 ? (
        <span className="btn-count" aria-hidden>
          {count}
        </span>
      ) : null}
    </Button>
  );
  if (tooltip === undefined) return button;
  // A touch press goes straight to the action, never to a tooltip first.
  return (
    <Tooltip disabled={coarse}>
      <TooltipTrigger render={button} />
      <TooltipContent side="top">{tooltip}</TooltipContent>
    </Tooltip>
  );
}
