"use client";

import * as React from "react";
import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { mergeProps } from "@base-ui/react/merge-props";

import { cn } from "@/lib/utils";
import { ensureScrollActivityListeners, isScrolledUnderPointer } from "@/lib/scroll-activity";

// ---------------------------------------------------------------------------
// useCoarsePointer — SSR-safe hook returning true on touch/coarse-pointer devices
// ---------------------------------------------------------------------------
function subscribeCoarsePointer(callback: () => void) {
  const mq = window.matchMedia("(hover: none) and (pointer: coarse)");
  mq.addEventListener("change", callback);
  return () => {
    mq.removeEventListener("change", callback);
  };
}

function getCoarsePointerSnapshot(): boolean {
  return window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

function getCoarsePointerServerSnapshot(): boolean {
  return false;
}

export function useCoarsePointer(): boolean {
  return React.useSyncExternalStore(
    subscribeCoarsePointer,
    getCoarsePointerSnapshot,
    getCoarsePointerServerSnapshot,
  );
}

// ---------------------------------------------------------------------------
// Internal context shared between Tooltip (root) and TooltipTrigger
// ---------------------------------------------------------------------------
interface TouchTooltipContextValue {
  /** Root `disabled`: the trigger attaches no touch handlers, so taps pass straight through. */
  disabled: boolean;
  open: boolean;
  setOpen: React.Dispatch<React.SetStateAction<boolean>>;
  pressRef: React.RefObject<{
    startX: number;
    startY: number;
    cancelled: boolean;
    passthrough: boolean;
  }>;
  /** The open popup: a touch inside it is not an outside tap. */
  popupRef: React.RefObject<HTMLDivElement | null>;
}

const TouchTooltipContext = React.createContext<TouchTooltipContextValue | null>(null);

/**
 * A hover open whose pointer still rests where content last scrolled under it
 * came from the scroll, not from the user: rows sliding under a still cursor
 * would otherwise open and close one tooltip each for the whole scroll.
 */
export function shouldCancelTooltipOpen(
  open: boolean,
  reason: TooltipPrimitive.Root.ChangeEventReason,
  event: Event | undefined,
): boolean {
  if (!open || reason !== "trigger-hover") return false;
  if (typeof MouseEvent === "undefined" || !(event instanceof MouseEvent)) return false;
  return isScrolledUnderPointer(event.clientX, event.clientY);
}

// ---------------------------------------------------------------------------
// Tooltip
// ---------------------------------------------------------------------------
function Tooltip({
  open: openProp,
  onOpenChange,
  disabled = false,
  ...props
}: TooltipPrimitive.Root.Props) {
  const isCoarse = useCoarsePointer();

  // Internal open state for coarse-pointer mode
  const [openState, setOpenState] = React.useState(false);
  // Losing its content closes the tooltip for good: content that comes back
  // waits for a tap of its own.
  if (disabled && openState) setOpenState(false);
  const open = !disabled && (openProp ?? openState);

  const pressRef = React.useRef({
    startX: 0,
    startY: 0,
    cancelled: false,
    passthrough: false,
  });
  const popupRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!isCoarse) ensureScrollActivityListeners();
  }, [isCoarse]);

  if (!isCoarse) {
    const handleFineOpenChange: TooltipPrimitive.Root.Props["onOpenChange"] = (
      nextOpen,
      eventDetails,
    ) => {
      if (shouldCancelTooltipOpen(nextOpen, eventDetails.reason, eventDetails.event)) {
        eventDetails.cancel();
        return;
      }
      onOpenChange?.(nextOpen, eventDetails);
    };
    return (
      <TooltipPrimitive.Root
        data-slot="tooltip"
        open={openProp}
        onOpenChange={handleFineOpenChange}
        disabled={disabled}
        {...props}
      />
    );
  }

  // In coarse-pointer mode, the open state is fully driven by our touchHandlers
  // (tap to open, tap-again to close + run action) and the document-level
  // outside-click listener. Suppress base-ui's hover/focus-driven open requests
  // — otherwise the trigger remains focused after the first tap and base-ui
  // reopens the tooltip immediately after our second-tap setOpen(false).
  const handleOpenChange: TooltipPrimitive.Root.Props["onOpenChange"] = () => {
    /* no-op */
  };

  // setOpen for touch handler: just updates state + fires consumer callback without event details
  const setOpen: React.Dispatch<React.SetStateAction<boolean>> = (action) => {
    const next = typeof action === "function" ? action(open) : action;
    if (openProp === undefined) setOpenState(next);
    // For touch-initiated toggles, call onOpenChange without event details (cast required)
    (onOpenChange as ((open: boolean) => void) | undefined)?.(next);
  };

  return (
    <TouchTooltipContext.Provider value={{ disabled, open, setOpen, pressRef, popupRef }}>
      <TooltipPrimitive.Root
        data-slot="tooltip"
        open={open}
        onOpenChange={handleOpenChange}
        disabled={disabled}
        {...props}
      />
    </TouchTooltipContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// TooltipTrigger
// ---------------------------------------------------------------------------

/** True when the event's DOM target is inside the element its handler is on, i.e. it did not arrive from a portal. */
function isOwnEvent(e: React.SyntheticEvent<HTMLElement>): boolean {
  return e.target instanceof Node && e.currentTarget.contains(e.target);
}

/** A TooltipTrigger can render the popup trigger itself or wrap one. Tooltip
 * also stamps data-popup-open, so only the native popup's ARIA state tells
 * these two openings apart. */
function popupTriggerFor(e: React.SyntheticEvent<HTMLElement>): Element | null {
  const trigger =
    e.target instanceof Element ? e.target.closest("[aria-haspopup][aria-expanded]") : null;
  return trigger && e.currentTarget.contains(trigger) ? trigger : null;
}

function TooltipTrigger({ ...props }: TooltipPrimitive.Trigger.Props) {
  const isCoarse = useCoarsePointer();
  const ctx = React.useContext(TouchTooltipContext);
  const triggerRef = React.useRef<HTMLElement | null>(null);

  // Outside-click dismiss
  React.useEffect(() => {
    if (!isCoarse || !ctx || ctx.disabled) return;
    const handlePointerDown = (e: PointerEvent) => {
      const el = triggerRef.current;
      if (!el) return;
      // Close on a press outside both the trigger and the open popup: a touch
      // inside the popup reads or scrolls it.
      const target = e.target as Node;
      const triggerEl = el.closest("[data-slot='tooltip-trigger']") ?? el;
      if (!triggerEl.contains(target) && !ctx.popupRef.current?.contains(target)) {
        ctx.setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [isCoarse, ctx]);

  // A disabled tooltip has nothing to reveal, so the first tap must reach the
  // wrapped control instead of being spent on opening it.
  if (!isCoarse || !ctx || ctx.disabled) {
    return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
  }

  const { open, pressRef, setOpen } = ctx;

  // New gesture model:
  //   1st tap on a closed tooltip → open it, suppress underlying click.
  //   2nd tap on the same trigger (tooltip already open) → close it, let the
  //     click pass through to the underlying action.
  //   Tap outside the trigger and the open popup (handled by the
  //     document-level pointerdown listener above) → close the tooltip
  //     without firing anything. A touch inside the popup keeps it open, so
  //     a tall popup can be scrolled.
  //   Touch movement > 8 px (treated as a scroll/drag) → cancel: don't open
  //     the tooltip, but also don't suppress whatever the browser does.
  //
  //   Re-entrancy: some interactive children (e.g. base-ui Switch/Checkbox)
  //     implement their action by re-dispatching a synthetic, bubbling `click`
  //     on a hidden sibling <input>. That click bubbles back into this
  //     onClickCapture within the same gesture. Once a second tap has decided
  //     to pass through, the `passthrough` flag lets those nested clicks through
  //     instead of re-intercepting them as a fresh "first tap" (which would
  //     cancel the switch's toggle and reopen the tooltip). The flag is reset at
  //     the next pointerdown (gesture start).
  //
  //   Portals: React bubbles synthetic events along the React tree, so a tap
  //     inside a popover, menu or select rendered under this trigger reaches
  //     these handlers although its DOM target lives in a portal. Those taps
  //     belong to the popup: every handler ignores an event whose target is
  //     outside the trigger element, so it never counts as a trigger tap.
  const touchHandlers: React.HTMLAttributes<HTMLElement> = {
    onPointerDown(e) {
      if (!isOwnEvent(e)) return;
      const pr = pressRef.current;
      pr.passthrough = false;
      // Snapshot before native mousedown: it can close an open menu before
      // the click arrives. That whole gesture belongs to the popup.
      if (popupTriggerFor(e)?.getAttribute("aria-expanded") === "true") {
        pr.passthrough = true;
        if (open) setOpen(false);
      }
      if (e.pointerType !== "touch") return;
      pr.startX = e.clientX;
      pr.startY = e.clientY;
      pr.cancelled = false;
    },
    onPointerMove(e) {
      if (!isOwnEvent(e)) return;
      if (e.pointerType !== "touch") return;
      const pr = pressRef.current;
      const dx = e.clientX - pr.startX;
      const dy = e.clientY - pr.startY;
      if (Math.hypot(dx, dy) > 8) {
        pr.cancelled = true;
      }
    },
    onPointerCancel(e) {
      if (!isOwnEvent(e)) return;
      const pr = pressRef.current;
      pr.cancelled = true;
    },
    onMouseDownCapture(e) {
      if (!isOwnEvent(e) || e.button !== 0) return;
      const trigger = popupTriggerFor(e);
      if (!trigger) return;
      const pr = pressRef.current;
      if (pr.cancelled || pr.passthrough) return;
      // Base UI menus, selects and comboboxes activate on mousedown,
      // before click capture. Consume that native handler for the first
      // gesture; preserve the click so it can reveal the tooltip.
      if (!open && trigger.getAttribute("aria-expanded") !== "true") {
        e.stopPropagation();
        return;
      }
      // Close the tooltip before the second tap activates the popup. The
      // synchronous flag also covers a click before React flushes setOpen.
      pr.passthrough = true;
      if (open) setOpen(false);
    },
    onClickCapture(e) {
      if (!isOwnEvent(e)) return;
      const pr = pressRef.current;
      if (pr.passthrough) {
        // Nested/re-dispatched click from an interactive child within a
        // pass-through gesture (e.g. base-ui Switch's synthetic input click).
        // Let it through untouched.
        return;
      }
      if (pr.cancelled) {
        // Movement-cancelled tap (scroll). Reset and let the browser handle.
        pr.cancelled = false;
        return;
      }
      if (open) {
        // Second tap: close the tooltip and let the underlying action run.
        // Mark the gesture as passing through so any click the underlying
        // control re-dispatches (and bubbles back here) is not re-intercepted.
        pr.passthrough = true;
        setOpen(false);
      } else {
        // First tap: open the tooltip, suppress the click.
        e.preventDefault();
        e.stopPropagation();
        setOpen(true);
      }
    },
  };

  // mergeProps composes prop objects; it does not call the ref callback or
  // touch handlers during render, so the `react-hooks/refs` rule's heuristic
  // "passing a ref to a function may read its value during render" does not
  // apply here.
  /* eslint-disable react-hooks/refs */
  const mergedProps = mergeProps(
    {
      "data-slot": "tooltip-trigger",
      ref: (node: HTMLElement | null) => {
        triggerRef.current = node;
      },
    },
    touchHandlers,
    props,
  ) as TooltipPrimitive.Trigger.Props;
  /* eslint-enable react-hooks/refs */

  return <TooltipPrimitive.Trigger {...mergedProps} />;
}

// ---------------------------------------------------------------------------
// TooltipProvider and TooltipContent — unchanged pass-throughs
// ---------------------------------------------------------------------------
function TooltipProvider({ delay = 0, ...props }: TooltipPrimitive.Provider.Props) {
  return <TooltipPrimitive.Provider data-slot="tooltip-provider" delay={delay} {...props} />;
}

function TooltipContent({
  className,
  side = "top",
  sideOffset = 8,
  align = "center",
  alignOffset = 0,
  children,
  ...props
}: TooltipPrimitive.Popup.Props &
  Pick<TooltipPrimitive.Positioner.Props, "align" | "alignOffset" | "side" | "sideOffset">) {
  const touch = React.useContext(TouchTooltipContext);
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        className="isolate z-50"
      >
        <TooltipPrimitive.Popup
          data-slot="tooltip-content"
          ref={touch?.popupRef}
          className={cn(
            "z-50 inline-flex w-fit max-w-xs origin-(--transform-origin) items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-xs text-background has-data-[slot=kbd]:pr-1.5 data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
            className,
          )}
          {...props}
        >
          {children}
          <TooltipPrimitive.Arrow
            data-slot="tooltip-arrow"
            className="z-50 size-2.5 rotate-45 rounded-[2px] bg-foreground data-[side=bottom]:-top-1 data-[side=inline-end]:-left-1 data-[side=inline-start]:-right-1 data-[side=left]:-right-1 data-[side=right]:-left-1 data-[side=top]:-bottom-1"
          />
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
