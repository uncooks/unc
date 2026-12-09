import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * The reported delivery outcome of a removed input, under the message it
 * carried. Same tone and size as a failed chat bubble's line
 * (`user-chat-row.tsx`).
 */
export function DeliveryFailureLine({
  message,
  align = "start",
}: {
  message: string;
  align?: "start" | "end";
}) {
  return (
    <div
      data-testid="chat-delivery-failure-line"
      className={cn(
        "max-w-[min(100%,56rem)] text-13 text-[var(--tone-error-text)]",
        align === "end" ? "ml-auto text-right" : undefined,
      )}
    >
      {message}
    </div>
  );
}

/**
 * A non-bubble row whose input was removed without a delivery receipt: the row
 * as usual, framed the way a failed chat bubble is, with the outcome line
 * under it.
 */
export function DeliveryFailureFrame({
  message,
  children,
}: {
  message: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div
        data-delivery-failed="true"
        className="min-w-0 rounded-md border border-destructive/50 bg-destructive/10 px-2 py-1"
      >
        {children}
      </div>
      <DeliveryFailureLine message={message} />
    </div>
  );
}
