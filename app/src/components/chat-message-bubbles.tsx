import type { ReactNode } from "react";
import { ArrowUp, Copy, RotateCcw, X } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

type ChatBubbleRole = "user" | "agent";

export function ChatBubble({
  role,
  children,
  "data-testid": dataTestId,
  innerClassName,
  copyText,
  pending,
  failed,
  interruptDisabled = false,
  cancelDisabled = false,
  retryDisabled = false,
  onInterruptAndSend,
  onCancel,
  onDiscard,
  onRetry,
}: {
  role: ChatBubbleRole;
  children: ReactNode;
  "data-testid"?: string;
  /** Merged into the bubble content wrapper (e.g. `whitespace-normal` for markdown). */
  innerClassName?: string;
  /** If set, render a copy-to-clipboard button in the top-right, visible on hover. */
  copyText?: string;
  /** When true (user bubble), render pending actions and suppress the copy button. */
  pending?: boolean;
  /** When true, the runtime discarded or expired this user message. */
  failed?: boolean;
  /** When set and pending, render an "Interrupt & send" hover button instead of copy. */
  interruptDisabled?: boolean;
  cancelDisabled?: boolean;
  retryDisabled?: boolean;
  onInterruptAndSend?: () => void;
  /** When set and pending, render a cancel (X) button beside interrupt-and-send. */
  onCancel?: () => void;
  onDiscard?: () => void;
  /** Retry the failed coordinator delivery or mentioned recipients. */
  onRetry?: () => void;
}) {
  const isFailed = role === "user" && failed === true;
  const isPending = role === "user" && pending === true && !isFailed;
  const hasTwoActions = isFailed
    ? onRetry && onDiscard
    : (onCancel ?? onDiscard) && onInterruptAndSend;
  const hasActions = isFailed
    ? (onRetry ?? onDiscard)
    : (onCancel ?? onInterruptAndSend ?? onDiscard);
  return (
    <div
      className={cn("flex", role === "user" ? "justify-end" : "justify-start")}
      data-testid={dataTestId}
      {...(isPending ? { "data-pending": "true" } : {})}
      {...(isFailed ? { "data-delivery-failed": "true" } : {})}
    >
      <div
        className={cn(
          "group whitespace-pre-wrap",
          // A pending bubble hangs its actions off its left edge
          // (`right-full mr-2`: 24px buttons, 2px apart, 8px off the bubble).
          // Its cap leaves exactly that room inside the column, so a message
          // long enough to fill it keeps Cancel/Interrupt on screen instead of
          // in, or past, the 24px left gutter. Delivered, the actions go and the
          // bubble takes the full width back.
          !isPending && !isFailed
            ? "max-w-[min(100%,56rem)]"
            : hasTwoActions
              ? "max-w-[min(100%-58px,56rem)]"
              : hasActions
                ? "max-w-[min(100%-32px,56rem)]"
                : "max-w-[min(100%,56rem)]",
          // An agent turn has no fill, so full width is visually identical to
          // shrinking to its own text — but it puts the box's right edge on the
          // transcript column's, which is where the row's control gutter is.
          // Left to shrink, a two-word reply parked its copy button in the
          // middle of the row instead of in the column every other control
          // lines up in.
          //
          // NOT a containing block, deliberately: its copy button belongs to
          // the row's gutter, and it has to measure from the same box the
          // timestamp above it measures from (`.chat-row-anchor`). Off the
          // bubble it would start below whatever header the row happens to
          // carry, so the two controls sat a sender-name apart on some rows
          // and flush on others. A person's own bubble stays positioned — its
          // actions genuinely are laid over the fill.
          role === "agent" ? "w-full" : "relative",
          role === "user"
            ? cn(
                "chat-bubble text-[var(--bubble-user-fg)]",
                // `.chat-bubble.unsent` animates `background-color` itself; the
                // utility would outrank the component layer and pin the fill.
                isPending
                  ? "unsent"
                  : isFailed
                    ? "border border-destructive/50 bg-destructive/10"
                    : "bg-[var(--bubble-user)]",
              )
            : "text-[var(--t1)]",
          innerClassName,
        )}
        {...(role === "user" ? { "data-user-bubble": "true" } : {})}
      >
        {/* The not-settled-yet signal is the bubble's own fill breathing
            (`.chat-bubble.unsent`) alone: a second fade on the prose would make
            a short message read as disabled rather than queued. */}
        {children}
        {isPending || isFailed ? (
          <div
            className={cn(
              // OUTSIDE the bubble's left edge, not over the prose: an overlay
              // would occlude a two-character message entirely. The bubble is
              // right-aligned with an empty column to its left, so there is
              // somewhere free to put these.
              "bubble-acts reveal-fade absolute top-2 right-full mr-2 z-10",
            )}
          >
            {onDiscard ? (
              <button
                type="button"
                disabled={isFailed && cancelDisabled}
                aria-label={isFailed ? "Discard message" : "Stop retrying this message"}
                title={
                  isFailed
                    ? "Discard message"
                    : "Stop retrying. The server may already have received this message."
                }
                data-testid={isFailed ? "chat-bubble-discard" : "command-outbox-discard"}
                onClick={onDiscard}
                className="bubble-act danger"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
            {isPending && onCancel ? (
              <button
                type="button"
                disabled={cancelDisabled}
                aria-label="Cancel pending message"
                data-testid="chat-message-cancel"
                onClick={() => {
                  onCancel();
                }}
                className="bubble-act danger"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
            {isFailed && onRetry ? (
              <button
                type="button"
                disabled={retryDisabled}
                aria-label="Retry message"
                title="Retry delivery"
                data-testid="chat-bubble-retry"
                onClick={onRetry}
                className="bubble-act"
              >
                <RotateCcw className="size-3.5" />
              </button>
            ) : null}
            {isPending && onInterruptAndSend ? (
              <button
                type="button"
                disabled={interruptDisabled}
                aria-label="Interrupt and send now"
                data-testid="chat-message-interrupt-send"
                onClick={() => {
                  onInterruptAndSend();
                  toast.message("Interrupting agent…");
                }}
                className="bubble-act"
              >
                <ArrowUp className="size-3.5" />
              </button>
            ) : null}
          </div>
        ) : copyText ? (
          <button
            type="button"
            aria-label="Copy message"
            data-testid="chat-message-copy"
            onClick={() => {
              void (async () => {
                try {
                  await navigator.clipboard.writeText(copyText);
                  toast.success("Copied");
                } catch {
                  toast.error("Could not copy to clipboard");
                }
              })();
            }}
            className={cn(
              "absolute flex size-6 items-center justify-center rounded-md",
              // Slot TWO of the row's control gutter. Slot one is the
              // timestamp (`.chat-row-time`), which every row in the
              // transcript carries and this button only some of — the item
              // that is always there is the one that has to hold one line.
              //
              // A person's own bubble has no gutter on this side (the avatar
              // column is there, and the timestamp takes the free left edge),
              // so its copy stays laid over the fill.
              // `top-6` is the timestamp chip's own height: slot two starts
              // where slot one ends, measured from the shared row anchor.
              role === "agent"
                ? "top-6 left-full ml-[var(--gutter-gap)] bg-transparent text-t3/70"
                : "top-1 right-1 bg-content/60 text-t3/70 backdrop-blur-sm",
              // In the gutter the two controls are one cluster: `chat-row-act`
              // shares the row anchor's reveal with the timestamp above it, so
              // reaching for either does not make the other vanish out from
              // under the pointer. Laid over the fill there is no cluster to
              // join, and the bubble's own `group` is the right scope.
              role === "agent" ? "chat-row-act" : "reveal-fade",
              role === "agent"
                ? "hover:bg-bubble hover:text-t1"
                : "hover:bg-content/80 hover:text-t1",
            )}
          >
            <Copy className="size-3" />
          </button>
        ) : null}
      </div>
    </div>
  );
}
