"use client";

import * as React from "react";
import type { SubagentTranscriptEvent } from "@/components/chat-transcript";

import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";

import { MobileDrawer } from "@/components/ui/mobile-drawer";

const SIDEBAR_WIDTH_MOBILE = "18rem";
const SIDEBAR_WIDTH_ICON = "3rem";
const SIDEBAR_KEYBOARD_SHORTCUT = "b";

interface SidebarContextProps {
  state: "expanded" | "collapsed";
  open: boolean;
  setOpen: (open: boolean) => void;
  openMobile: boolean;
  setOpenMobile: (open: boolean) => void;
  isMobile: boolean;
  toggleSidebar: () => void;
  widthPx: number;
  setWidthPx: (w: number) => void;
  /** Live edge-drag progress (0→1) for the mobile left drawer; null when idle. */
  mobileDragProgress: number | null;
  setMobileDragProgress: (p: number | null) => void;
}

interface RightSidebarContextProps {
  open: boolean;
  toggleOpen: () => void;
  setOpen: (open: boolean) => void;
  widthPx: number;
  setWidthPx: (w: number) => void;
  available: boolean;
  setAvailable: (a: boolean) => void;
  selectedSubagent: SubagentTranscriptEvent | null;
  setSelectedSubagent: (ev: SubagentTranscriptEvent | null) => void;
  /** Live edge-drag progress (0→1) for the narrow right drawer; null when idle. */
  dragProgress: number | null;
  setDragProgress: (p: number | null) => void;
}

const RightSidebarContext = React.createContext<RightSidebarContextProps | null>(null);

function useRightSidebar() {
  const ctx = React.useContext(RightSidebarContext);
  if (!ctx) throw new Error("useRightSidebar must be used within RightSidebarProvider");
  return ctx;
}

// Persist a sidebar width in a cookie (not localStorage) so the server layout
// can read it and render the same `--sidebar-width` the client will — reading
// storage in a useState initializer runs only on the client and desyncs from
// SSR (256px server vs stored client), tripping a hydration mismatch.
function persistSidebarWidth(name: string, w: number): void {
  if (typeof document === "undefined") return;
  document.cookie = `${name}=${String(w)}; path=/; max-age=31536000; samesite=lax`;
}

/* Width bounds, per side. The LEFT floor is not cosmetic: the mode rail is a
   fixed-width row that cannot reflow — it has no `flex-wrap`, and `.lsb-mode`'s
   `min-width: 32px` stops the buttons shrinking, so the first pixel below the
   floor overflows rather than reflowing. Against the rail's own 14px padding ×2:
     6 mode buttons  6 × 32 = 192   (mode rail buttons)
     gaps            7 × 4  =  28   (8 children: 6 modes, spacer, search)
     search button            32
                            = 252   + 28 padding = 280 exactly
   280 would therefore leave the `flex-1` spacer at zero and sit the search icon
   flush against Docs, so the floor is 296 — the same 16px of slack the rail had
   at five modes. A seventh mode needs this number raised again. The right
   sidebar (task meta) reflows freely, so it keeps a low floor. Applied in BOTH
   the resize handler and the providers' initial state, so a stale/hand-edited
   cookie can't SSR a too-narrow rail either. */
export const SIDEBAR_LEFT_MIN_WIDTH = 296;
export const SIDEBAR_LEFT_DEFAULT_WIDTH = 296;
export const SIDEBAR_RIGHT_MIN_WIDTH = 240;
export const SIDEBAR_RIGHT_DEFAULT_WIDTH = 288;
const SIDEBAR_MAX_WIDTH = 600;

const clampWidth = (w: number, min: number): number =>
  Math.min(SIDEBAR_MAX_WIDTH, Math.max(min, w));

function RightSidebarProvider({
  children,
  defaultWidth = SIDEBAR_RIGHT_DEFAULT_WIDTH,
  ...props
}: React.ComponentProps<"div"> & { defaultWidth?: number }) {
  const [open, setOpenState] = React.useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    const isNarrow = window.matchMedia("(max-width: 1023px)").matches;
    // A Result permalink needs the task panel mounted so its dialog can open.
    // Other narrow task views keep the panel closed until the user asks for it.
    return !isNarrow || new URLSearchParams(window.location.search).get("result") === "1";
  });
  const [widthPx, _setWidthPx] = React.useState<number>(() =>
    clampWidth(defaultWidth, SIDEBAR_RIGHT_MIN_WIDTH),
  );
  const [available, setAvailableState] = React.useState(false);
  const availableRef = React.useRef(false);
  const [selectedSubagent, setSelectedSubagent] = React.useState<SubagentTranscriptEvent | null>(
    null,
  );
  const [dragProgress, setDragProgress] = React.useState<number | null>(null);

  // A dock becoming a modal must not cover an already-open review drawer.
  // Listen only to transitions; initial narrow Result permalinks keep their intent.
  React.useEffect(() => {
    const narrow = window.matchMedia("(max-width: 1023px)");
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) setOpenState(false);
    };
    narrow.addEventListener("change", onChange);
    return () => {
      narrow.removeEventListener("change", onChange);
    };
  }, []);

  const setOpen = React.useCallback((next: boolean) => {
    setOpenState(next);
  }, []);

  const toggleOpen = React.useCallback(() => {
    setOpenState((prev) => !prev);
  }, []);

  const setWidthPx = React.useCallback((w: number) => {
    const next = clampWidth(w, SIDEBAR_RIGHT_MIN_WIDTH);
    _setWidthPx(next);
    persistSidebarWidth("sidebar_right_width", next);
  }, []);

  // Wrap the raw `setAvailable` so the available→unavailable / unavailable→available
  // transitions update `open` in the same call site rather than from a reactive
  // useEffect. This satisfies `react-hooks/set-state-in-effect` and keeps the
  // transition logic colocated with the state change. The initial mount has
  // available=false but the user's intent is open=true, which we must keep.
  const setAvailable = React.useCallback((next: boolean) => {
    const prev = availableRef.current;
    if (prev === next) return;
    availableRef.current = next;
    setAvailableState(next);
    if (prev && !next) {
      // available→unavailable: force closed so it can't get stuck open
      setOpenState(false);
    } else if (!prev && next) {
      // unavailable→available: reopen on desktop (≥1024px) so the sidebar
      // isn't stuck closed after navigating away from a running task and back
      if (typeof window !== "undefined" && !window.matchMedia("(max-width: 1023px)").matches) {
        setOpenState(true);
      }
    }
  }, []);

  const contextValue = React.useMemo<RightSidebarContextProps>(
    () => ({
      open,
      toggleOpen,
      setOpen,
      widthPx,
      setWidthPx,
      available,
      setAvailable,
      selectedSubagent,
      setSelectedSubagent,
      dragProgress,
      setDragProgress,
    }),
    [
      open,
      toggleOpen,
      setOpen,
      widthPx,
      setWidthPx,
      available,
      setAvailable,
      selectedSubagent,
      dragProgress,
    ],
  );

  return (
    <RightSidebarContext.Provider value={contextValue} {...props}>
      {children}
    </RightSidebarContext.Provider>
  );
}

const SidebarContext = React.createContext<SidebarContextProps | null>(null);

function useSidebar() {
  const context = React.useContext(SidebarContext);
  if (!context) {
    throw new Error("useSidebar must be used within a SidebarProvider.");
  }

  return context;
}

function SidebarProvider({
  defaultOpen = true,
  defaultWidth = SIDEBAR_LEFT_DEFAULT_WIDTH,
  open: openProp,
  onOpenChange: setOpenProp,
  className,
  style,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  defaultOpen?: boolean;
  defaultWidth?: number;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const isMobile = useIsMobile();
  const [openMobile, setOpenMobile] = React.useState(false);
  const [mobileDragProgress, setMobileDragProgress] = React.useState<number | null>(null);

  const [widthPx, _setWidthPx] = React.useState<number>(() =>
    clampWidth(defaultWidth, SIDEBAR_LEFT_MIN_WIDTH),
  );

  const setWidthPx = React.useCallback((w: number) => {
    const next = clampWidth(w, SIDEBAR_LEFT_MIN_WIDTH);
    _setWidthPx(next);
    persistSidebarWidth("sidebar_left_width", next);
  }, []);

  // This is the internal state of the sidebar.
  // We use openProp and setOpenProp for control from outside the component.
  const [_open, _setOpen] = React.useState(defaultOpen);
  const open = openProp ?? _open;
  const setOpen = React.useCallback(
    (value: boolean | ((value: boolean) => boolean)) => {
      const openState = typeof value === "function" ? value(open) : value;
      if (setOpenProp) {
        setOpenProp(openState);
      } else {
        _setOpen(openState);
      }
    },
    [setOpenProp, open],
  );

  // Helper to toggle the sidebar.
  const toggleSidebar = React.useCallback(() => {
    if (isMobile) {
      setOpenMobile((open) => !open);
    } else {
      setOpen((open) => !open);
    }
  }, [isMobile, setOpen, setOpenMobile]);

  // Adds a keyboard shortcut to toggle the sidebar.
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === SIDEBAR_KEYBOARD_SHORTCUT && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        toggleSidebar();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [toggleSidebar]);

  // We add a state so that we can do data-state="expanded" or "collapsed".
  // This makes it easier to style the sidebar with Tailwind classes.
  const state = open ? "expanded" : "collapsed";

  const contextValue = React.useMemo<SidebarContextProps>(
    () => ({
      state,
      open,
      setOpen,
      isMobile,
      openMobile,
      setOpenMobile,
      toggleSidebar,
      widthPx,
      setWidthPx,
      mobileDragProgress,
      setMobileDragProgress,
    }),
    [
      state,
      open,
      setOpen,
      isMobile,
      openMobile,
      setOpenMobile,
      toggleSidebar,
      widthPx,
      setWidthPx,
      mobileDragProgress,
    ],
  );

  return (
    <SidebarContext.Provider value={contextValue}>
      <div
        data-slot="sidebar-wrapper"
        style={
          {
            "--sidebar-width": `${String(widthPx)}px`,
            "--sidebar-width-icon": SIDEBAR_WIDTH_ICON,
            ...style,
          } as React.CSSProperties
        }
        className={cn(
          // `--banner-h` is the notice band's height, 0px when none is showing
          // (notice-shell.tsx). Every viewport anchor in the shell subtracts it,
          // so the band displaces the page instead of covering it. The variable
          // snaps, so the wrapper eases its own height in step with the band.
          "group/sidebar-wrapper flex max-lg:flex-1 lg:h-[calc(100svh-var(--banner-h,0px))] lg:max-h-[calc(100svh-var(--banner-h,0px))] min-h-0 w-full overflow-hidden transition-[height,max-height] duration-200 ease-out has-data-[variant=inset]:bg-sidebar",
          className,
        )}
        {...props}
      >
        {children}
      </div>
    </SidebarContext.Provider>
  );
}

function Sidebar({
  side = "left",
  variant = "sidebar",
  collapsible = "offcanvas",
  className,
  children,
  dir,
  ...props
}: React.ComponentProps<"div"> & {
  side?: "left" | "right";
  variant?: "sidebar" | "floating" | "inset";
  collapsible?: "offcanvas" | "icon" | "none";
}) {
  const { isMobile, state, openMobile, setOpenMobile, mobileDragProgress } = useSidebar();

  if (collapsible === "none") {
    return (
      <div
        data-slot="sidebar"
        className={cn(
          "flex h-full w-(--sidebar-width) flex-col text-sidebar-foreground",
          className,
        )}
        {...props}
      >
        {children}
      </div>
    );
  }

  if (isMobile) {
    return (
      <MobileDrawer
        open={openMobile}
        onClose={() => {
          setOpenMobile(false);
        }}
        side={side}
        progress={mobileDragProgress}
        aria-label="Sidebar"
        className={cn("sidebar-drawer bg-[var(--content)] text-sidebar-foreground", className)}
        style={{ width: SIDEBAR_WIDTH_MOBILE }}
        dir={dir}
      >
        {children}
      </MobileDrawer>
    );
  }

  return (
    <div
      // The persisted width is usable rail space. Both the spacer and the
      // sliding panel must also reserve the inset at the physical edge.
      className="group peer hidden text-sidebar-foreground [--panel-width:calc(var(--sidebar-width)+var(--panel-inset))] data-[side=left]:[--panel-inset:env(safe-area-inset-left)] data-[side=right]:[--panel-inset:env(safe-area-inset-right)] md:block"
      data-state={state}
      data-collapsible={state === "collapsed" ? collapsible : ""}
      data-variant={variant}
      data-side={side}
      data-slot="sidebar"
    >
      {/* This is what handles the sidebar gap on desktop */}
      <div
        data-slot="sidebar-gap"
        className={cn(
          "relative w-(--panel-width) bg-transparent transition-[width] duration-200 ease-linear",
          "group-data-[collapsible=offcanvas]:w-0",
          "group-data-[side=right]:rotate-180",
          variant === "floating" || variant === "inset"
            ? "group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4)))]"
            : "group-data-[collapsible=icon]:w-(--sidebar-width-icon)",
        )}
      />
      <div
        data-slot="sidebar-container"
        data-side={side}
        className={cn(
          // `top: var(--banner-h)` rather than `inset-y-0`: this is FIXED to the
          // viewport, so without it the sidebar slides under the band instead of
          // starting below it. Custom properties inherit through the DOM
          // regardless of `position: fixed`, so the value reaches here. `top`
          // eases with the band's 200ms ease-out; the collapse properties keep
          // their own linear timing.
          "fixed bottom-0 top-[var(--banner-h,0px)] z-10 hidden h-auto w-(--panel-width) [transition:left_200ms_linear,right_200ms_linear,width_200ms_linear,top_200ms_ease-out] data-[side=left]:left-0 data-[side=left]:group-data-[collapsible=offcanvas]:left-[calc(var(--panel-width)*-1)] data-[side=right]:right-0 data-[side=right]:group-data-[collapsible=offcanvas]:right-[calc(var(--panel-width)*-1)] md:flex",
          // Keep the sticky sidebar's content clear of the notch in landscape
          // (`viewport-fit=cover`); border-box keeps the bg to the edge.
          "data-[side=left]:pl-[env(safe-area-inset-left)] data-[side=right]:pr-[env(safe-area-inset-right)]",
          // Adjust the padding for floating and inset variants.
          variant === "floating" || variant === "inset"
            ? "p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]"
            : "group-data-[collapsible=icon]:w-(--sidebar-width-icon)",
          className,
        )}
        {...props}
      >
        <div
          data-sidebar="sidebar"
          data-slot="sidebar-inner"
          className="flex size-full flex-col group-data-[variant=floating]:rounded-lg group-data-[variant=floating]:shadow-sm group-data-[variant=floating]:ring-1 group-data-[variant=floating]:ring-sidebar-border"
        >
          {children}
        </div>
      </div>
    </div>
  );
}

function SidebarInset({ className, ...props }: React.ComponentProps<"main">) {
  return (
    <main
      data-slot="sidebar-inset"
      className={cn(
        "relative flex w-full flex-1 flex-col bg-transparent md:peer-data-[variant=inset]:m-2 md:peer-data-[variant=inset]:ml-0 md:peer-data-[variant=inset]:rounded-xl md:peer-data-[variant=inset]:shadow-sm md:peer-data-[variant=inset]:peer-data-[state=collapsed]:ml-2",
        className,
      )}
      {...props}
    />
  );
}

function SidebarFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-footer"
      data-sidebar="footer"
      className={cn("flex flex-col gap-2 p-2", className)}
      {...props}
    />
  );
}

function SidebarContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-content"
      data-sidebar="content"
      className={cn(
        "no-scrollbar flex min-h-0 flex-1 flex-col gap-0 overflow-auto group-data-[collapsible=icon]:overflow-hidden",
        className,
      )}
      {...props}
    />
  );
}

function SidebarResizeHandle({
  side,
  onToggle,
  widthPx,
  onResize,
  minWidth,
  maxWidth = SIDEBAR_MAX_WIDTH,
  className,
}: {
  side: "left" | "right";
  /** A click without a drag. Omit for a panel that only resizes. */
  onToggle?: () => void;
  widthPx: number;
  onResize: (w: number) => void;
  /** Bounds for a panel other than the app sidebars; they default to the app sidebars' own. */
  minWidth?: number;
  maxWidth?: number;
  className?: string;
}) {
  const min = minWidth ?? (side === "left" ? SIDEBAR_LEFT_MIN_WIDTH : SIDEBAR_RIGHT_MIN_WIDTH);
  const isDragging = React.useRef(false);
  const startX = React.useRef(0);
  const startWidth = React.useRef(0);
  const hasMoved = React.useRef(false);

  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    isDragging.current = true;
    hasMoved.current = false;
    startX.current = e.clientX;
    startWidth.current = widthPx;

    const onMouseMove = (e: MouseEvent) => {
      if (!isDragging.current) return;
      const delta = side === "left" ? e.clientX - startX.current : startX.current - e.clientX;
      if (Math.abs(delta) > 3) hasMoved.current = true;
      // Per-side floor — the left rail can't reflow below 280 (see the bounds
      // block above). `onResize` clamps again; doing it here too keeps the drag
      // from feeling like it's still moving after the edge stops.
      const newWidth = Math.min(maxWidth, Math.max(min, startWidth.current + delta));
      onResize(newWidth);
    };

    const onMouseUp = () => {
      if (!hasMoved.current) {
        onToggle?.();
      }
      isDragging.current = false;
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
    };

    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  };

  return (
    <div
      data-sidebar="resize-handle"
      onMouseDown={handleMouseDown}
      className={cn(
        "absolute inset-y-0 z-20 w-1 cursor-col-resize",
        "after:absolute after:inset-y-0 after:left-0 after:w-[2px] after:transition-colors",
        "hover:after:bg-sidebar-border active:after:bg-sidebar-border",
        side === "left" ? "-right-0.5" : "-left-0.5",
        className,
      )}
    />
  );
}
export {
  RightSidebarProvider,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarInset,
  SidebarProvider,
  SidebarResizeHandle,
  useRightSidebar,
  useSidebar,
};
