"use client";

import { useId, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/**
 * Says why a control is blocked, invalid or waiting without changing the
 * layout around it: the reason sits in a tooltip on the control, so a row
 * keeps its size when the reason comes and goes. The caller keeps a visible
 * sign on the control itself (`aria-invalid`, a status dot, a disabled look)
 * or asks for `mark`.
 *
 * The wrapper is always rendered: a control under it never remounts, and so
 * keeps its focus and open popup when a reason appears.
 *
 * `children` receives the id of the reason. Put it in the `aria-describedby`
 * of the element that takes focus: the tooltip's own popup exists only while
 * it is open.
 */
export function ControlHint({
  hint,
  role,
  testId,
  focusLabel,
  mark = false,
  className,
  children,
}: {
  hint: ReactNode;
  /** Announces the reason as it appears: `alert` for an error, `status` for a state. */
  role?: "status" | "alert";
  /** Names the reason's text, which is in the document whenever there is one. */
  testId?: string | undefined;
  /**
   * For a child that takes no focus: a plain value or a disabled control. With
   * a reason, the wrapper is the focus target under this label and the pointer
   * target over the child's whole box. An `alert` marks it `data-invalid`, for
   * a form that moves focus to its first invalid field.
   */
  focusLabel?: string | undefined;
  /** Draws an attention icon, whose space is kept while there is no reason. */
  mark?: boolean;
  className?: string;
  children: (describedBy: string | undefined) => ReactNode;
}) {
  const id = useId();
  const active = Boolean(hint);
  const stands = active && focusLabel !== undefined;
  return (
    <Tooltip disabled={!active}>
      <TooltipTrigger
        render={<span />}
        className={cn(
          "relative inline-flex min-w-0 max-w-full items-center gap-1.5",
          stands && "cursor-default rounded-[var(--radius-8)] *:pointer-events-none",
          className,
        )}
        {...(stands
          ? {
              role: "group",
              tabIndex: 0,
              "aria-label": focusLabel,
              "aria-describedby": id,
              "data-invalid": role === "alert" ? "" : undefined,
            }
          : {})}
        onFocus={(event) => {
          // Focus moving inside a popup opened from the control reaches this
          // handler through React; it is not focus on the control.
          if (!event.currentTarget.contains(event.target)) event.preventBaseUIHandler();
        }}
      >
        {children(active ? id : undefined)}
        {mark ? (
          <CircleAlert
            aria-hidden
            data-slot="control-hint-mark"
            className={cn("size-3.5 shrink-0 text-attention", !active && "invisible")}
          />
        ) : null}
        {active ? (
          <span id={id} role={role} className="sr-only" data-testid={testId}>
            {hint}
          </span>
        ) : null}
      </TooltipTrigger>
      <TooltipContent className="wrap-anywhere">{hint}</TooltipContent>
    </Tooltip>
  );
}
