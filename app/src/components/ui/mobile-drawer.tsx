"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { Maximize2, Minimize2 } from "lucide-react";

import { cn } from "@/lib/utils";

// Module-level ref-count so that multiple simultaneously-mounted drawers (e.g. a
// brief overlap while one settles closed and another opens) don't clobber each
// other's body scroll-lock restore.
let scrollLockCount = 0;
let savedBodyOverflow: string | null = null;

function lockBodyScroll(): () => void {
  if (typeof document === "undefined") return () => undefined;
  if (scrollLockCount === 0) {
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
  scrollLockCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    scrollLockCount -= 1;
    if (scrollLockCount === 0) {
      document.body.style.overflow = savedBodyOverflow ?? "";
      savedBodyOverflow = null;
    }
  };
}

export interface MobileDrawerProps {
  /** Controlled open state (settled). */
  open: boolean;
  /** Called when the user closes via overlay click or Escape. */
  onClose: () => void;
  side: "left" | "right";
  /**
   * Live drag progress in [0, 1] while a gesture is in flight, or `null` when
   * not dragging. When null the drawer follows `open` (0 or 1) WITH a CSS
   * transition; while dragging the panel tracks the finger with NO transition.
   */
  progress?: number | null;
  /** Structural + color classes merged onto the panel (width, bg, border…). */
  className?: string;
  /** Inline styles merged onto the panel (e.g. a fixed width). */
  style?: React.CSSProperties;
  dir?: string;
  /** When set, an expand/maximize toggle widens the panel to 95vw. */
  expandable?: boolean;
  "aria-label"?: string;
  children: React.ReactNode;
}

/**
 * A controlled, touch-oriented modal drawer whose openness is a continuous
 * progress value so an external gesture controller can make it follow the
 * finger (see `useEdgeDrawerGesture`). Used for the phone left sidebar and the
 * narrow (<1024px) right sidebar, replacing base-ui Sheet / vaul Drawer there.
 */
export function MobileDrawer({
  open,
  onClose,
  side,
  progress = null,
  className,
  style,
  dir,
  expandable = false,
  "aria-label": ariaLabel,
  children,
}: MobileDrawerProps) {
  const dragging = progress != null;
  const effProgress = dragging ? Math.min(1, Math.max(0, progress)) : open ? 1 : 0;

  // Keep the drawer mounted while open, while a drag is in flight, and while a
  // closing transition is still running (so the slide-out animates). Mounting is
  // turned ON during render (the React-endorsed "adjust state on prop change"
  // pattern); it is turned OFF from the transitionend handler / timeout below.
  const [rendered, setRendered] = React.useState(open);
  if ((open || dragging) && !rendered) setRendered(true);
  // Fallback unmount in case no transitionend fires (e.g. panel was already at
  // rest when it closed). setState runs inside the async timeout, not the effect
  // body, so it doesn't trigger cascading renders.
  React.useEffect(() => {
    if (open || dragging || !rendered) return;
    const id = window.setTimeout(() => {
      setRendered(false);
    }, 250);
    return () => {
      window.clearTimeout(id);
    };
  }, [open, dragging, rendered]);

  // Reset the expand toggle whenever the drawer closes, tracked via a previous
  // value in state so we don't need a set-state-in-effect.
  const [expanded, setExpanded] = React.useState(false);
  const [prevOpen, setPrevOpen] = React.useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (!open) setExpanded(false);
  }

  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = React.useRef<HTMLElement | null>(null);

  // Body scroll-lock while mounted-and-not-fully-closed.
  React.useEffect(() => {
    if (!rendered) return;
    const release = lockBodyScroll();
    return release;
  }, [rendered]);

  // Focus move-in on open; restore on close.
  React.useEffect(() => {
    if (open) {
      restoreFocusRef.current = (document.activeElement as HTMLElement | null) ?? null;
      // Focus the panel next frame so it exists and is laid out.
      const id = window.requestAnimationFrame(() => {
        panelRef.current?.focus();
      });
      return () => {
        window.cancelAnimationFrame(id);
      };
    }
    const toRestore = restoreFocusRef.current;
    restoreFocusRef.current = null;
    if (toRestore && typeof toRestore.focus === "function") toRestore.focus();
    return undefined;
  }, [open]);

  // Escape to close while open.
  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  if (!rendered || typeof document === "undefined") return null;

  const translate =
    side === "left"
      ? `translateX(${String((effProgress - 1) * 100)}%)`
      : `translateX(${String((1 - effProgress) * 100)}%)`;

  const onPanelTransitionEnd = (e: React.TransitionEvent) => {
    if (e.target !== panelRef.current) return;
    if (!open && !dragging) setRendered(false);
  };

  // Portal to <body> so the drawer stacks above the app's fixed top bar (same
  // technique base-ui Sheet / vaul use). Rendered inline it would share a
  // stacking context with — and be painted under — that z-50 top bar.
  return createPortal(
    <div
      className="fixed inset-0 z-50 lg:hidden"
      data-slot="mobile-drawer"
      // Read by `.ios-top-edge` in globals.css: an open drawer recolours the
      // iOS status-bar band to the panel's own background.
      data-state={open ? "open" : "closed"}
    >
      {/* Overlay */}
      <div
        aria-hidden="true"
        onClick={onClose}
        className={cn(
          "absolute inset-0 bg-black/10 supports-backdrop-filter:backdrop-blur-xs",
          !dragging && "transition-opacity duration-200 ease-out",
        )}
        style={{ opacity: effProgress, pointerEvents: effProgress <= 0.01 ? "none" : "auto" }}
      />
      {/* Panel */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        dir={dir}
        tabIndex={-1}
        data-slot="mobile-drawer-content"
        data-side={side}
        onTransitionEnd={onPanelTransitionEnd}
        className={cn(
          "group/mobile-drawer absolute inset-y-0 flex h-full flex-col overflow-hidden outline-none",
          side === "left" ? "left-0 border-r" : "right-0 border-l rounded-l-xl",
          !dragging && "transition-transform duration-200 ease-out",
          className,
        )}
        style={{
          ...style,
          transform: translate,
          willChange: "transform",
          // Keep content clear of the notch/rounded corner in landscape while
          // the panel background still fills to the screen edge (border-box).
          ...(side === "left"
            ? { paddingLeft: "env(safe-area-inset-left)" }
            : { paddingRight: "env(safe-area-inset-right)" }),
          ...(expanded ? { maxWidth: "95vw" } : null),
        }}
      >
        {expandable && (
          <button
            type="button"
            aria-label={expanded ? "Collapse drawer" : "Expand drawer"}
            onClick={() => {
              setExpanded((v) => !v);
            }}
            // `.iconbtn`, like every other quiet icon button in the app.
            // shadcn's `hover:bg-accent` would land on `--accent`, which is the
            // menu-row fill (`--sel`) rather than this button's `--bubble`.
            className="iconbtn absolute top-2 right-2 z-10 size-6"
          >
            {expanded ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
          </button>
        )}
        <div className="flex h-full w-full flex-col">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
