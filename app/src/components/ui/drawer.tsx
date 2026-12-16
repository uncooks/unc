"use client";

import * as React from "react";
import { Drawer as DrawerPrimitive } from "vaul";
import { Maximize2, Minimize2 } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * A side drawer's whole body is `data-vaul-no-drag`, so it can never be dragged,
 * yet Vaul still captures the pointer on every press in it, and a captured drag
 * never extends a text selection. `handleOnly` skips that press handling.
 */
function Drawer({ ...props }: React.ComponentProps<typeof DrawerPrimitive.Root>) {
  const side = props.direction === "left" || props.direction === "right";
  return <DrawerPrimitive.Root data-slot="drawer" handleOnly={side} {...props} />;
}

function DrawerPortal({ ...props }: React.ComponentProps<typeof DrawerPrimitive.Portal>) {
  return <DrawerPrimitive.Portal data-slot="drawer-portal" {...props} />;
}

function DrawerOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Overlay>) {
  return (
    <DrawerPrimitive.Overlay
      data-slot="drawer-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-black/10 supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
        className,
      )}
      {...props}
    />
  );
}

/** Vaul's slide and fade length. */
const VAUL_ENTRY_MS = 500;

/**
 * When the drawer's entry animation started, if an earlier panel started it.
 * Vaul plays its entry animation on every mounted panel element, so a host that
 * swaps a loading panel for the real one would slide the drawer in twice. The
 * replacement resumes the animation where the earlier panel left it instead.
 */
const DrawerEntryAnimationContext = React.createContext<number | null>(null);

function DrawerEntryAnimation({
  startedAt,
  children,
}: {
  startedAt: number | null;
  children: React.ReactNode;
}) {
  return (
    <DrawerEntryAnimationContext.Provider value={startedAt}>
      {children}
    </DrawerEntryAnimationContext.Provider>
  );
}

/** Portaled UI elements that should not trigger drawer close when clicked. */
const portaledSlots = [
  '[data-slot="select-content"]',
  '[data-slot="combobox-content"]',
  '[data-slot="alert-dialog-overlay"]',
  '[data-slot="alert-dialog-content"]',
  '[data-slot="dialog-overlay"]',
  '[data-slot="dialog-content"]',
  '[data-slot="dialog-popup"]',
  '[data-slot="sheet-overlay"]',
  '[data-slot="sheet-content"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="popover-content"]',
];
const openEscapeSurfaces = [
  '[data-slot="drawer-content"][data-state="open"]',
  ...portaledSlots.filter((slot) => !slot.includes("-overlay")).map((slot) => `${slot}[data-open]`),
].join(",");

/** A cover popup's shield lies under the popup, beside it in the positioner:
 *  a press on it is a press on the popup, but it owns no Escape. */
const coverShield = '[data-slot="popup-cover-shield"]';

const isPortaledTarget = (e: { target: EventTarget | null }) => {
  const t = e.target;
  return (
    typeof HTMLElement !== "undefined" &&
    t instanceof HTMLElement &&
    (portaledSlots.some((s) => t.closest(s)) || t.closest(coverShield) !== null)
  );
};

/** Keep a drawer dismissal from reaching another native Escape listener. */
export function containDrawerEscape(
  event: KeyboardEvent,
  onEscapeKeyDown?: (event: KeyboardEvent) => void,
): void {
  onEscapeKeyDown?.(event);
  // A consumer that prevents dismissal retains control of event propagation.
  if (event.defaultPrevented) return;
  // Ownership follows open portal order, including before a modal takes focus.
  const surfaces =
    typeof document === "undefined" ? [] : document.querySelectorAll(openEscapeSurfaces);
  const topSurface = surfaces[surfaces.length - 1];
  if (topSurface && !topSurface.matches('[data-slot="drawer-content"]')) {
    event.preventDefault();
    return;
  }
  event.stopImmediatePropagation();
}

function DrawerContent({
  className,
  children,
  onPointerDownOutside,
  onFocusOutside,
  onEscapeKeyDown,
  style,
  expanded: expandedProp,
  onExpandedChange,
  expandLabel,
  expandControls,
  expandable = true,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Content> & {
  /**
   * Lifts the expand/collapse state to the caller.
   *
   * A host that needs to read it — the commit drawer swaps its whole body for a
   * review surface when expanded — must NOT keep a second copy: the built-in
   * button would then toggle one state while the host renders off the other,
   * and the two drift apart on the first click. Omit both props for the
   * ordinary uncontrolled behaviour.
   */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  /**
   * Text beside the expand icon, turning the bare icon into a labelled button.
   *
   * For a drawer where expanding does more than widen the panel — the commit
   * drawer swaps a manifest for a full review surface — a 14px glyph in the
   * corner does not read as the way in. Given a label, this IS that control;
   * hosts must not render a second one.
   */
  expandLabel?: React.ReactNode;
  /**
   * Controls placed to the LEFT of the expand button, sharing its row.
   *
   * Supplying any makes the cluster RESPONSIVE to the drawer's own width: it
   * keeps overlaying the corner on a wide one and drops into normal flow as a
   * row of its own on a narrow one. Use it for controls that belong with
   * expand/collapse rather than with the drawer's title.
   *
   * Without it the cluster is one 24px glyph, which has nothing to overflow and
   * gets no row.
   */
  expandControls?: React.ReactNode;
  /** False hides the expand button, for a host whose wider layout has nothing to show. */
  expandable?: boolean;
}) {
  const entryStartedAt = React.useContext(DrawerEntryAnimationContext);
  const [entryElapsed] = React.useState(() =>
    entryStartedAt === null ? null : performance.now() - entryStartedAt,
  );
  const entryDone = entryElapsed !== null && entryElapsed >= VAUL_ENTRY_MS;
  // A variable read only while open: an inline `animation-delay` would also cut
  // the close slide short.
  const entryResume =
    entryElapsed !== null && !entryDone
      ? ({
          "--drawer-entry-delay": `-${String(Math.round(entryElapsed))}ms`,
        } as React.CSSProperties)
      : undefined;
  const entryClass = entryDone
    ? "data-[state=open]:animate-none!"
    : entryResume
      ? "data-[state=open]:[animation-delay:var(--drawer-entry-delay)]!"
      : undefined;
  const [uncontrolled, setUncontrolled] = React.useState(false);
  const expanded = expandedProp ?? uncontrolled;
  const setExpanded = (next: boolean) => {
    if (onExpandedChange) onExpandedChange(next);
    else setUncontrolled(next);
  };

  return (
    <DrawerPortal data-slot="drawer-portal">
      <DrawerOverlay className={entryClass} style={entryResume} />
      <DrawerPrimitive.Content
        data-slot="drawer-content"
        onEscapeKeyDown={(event) => {
          // Radix still performs this layer's default dismissal after the callback.
          containDrawerEscape(event, onEscapeKeyDown);
        }}
        onPointerDownOutside={(e) => {
          if (isPortaledTarget(e)) e.preventDefault();
          onPointerDownOutside?.(e);
        }}
        onFocusOutside={(e) => {
          if (isPortaledTarget(e)) e.preventDefault();
          onFocusOutside?.(e);
        }}
        // `overflow-clip`: Vaul's right-drawer `::after` extends past the panel,
        // and an `overflow-hidden` panel is still a scroll container that a
        // menu opening inside it scrolls sideways. A clipped panel cannot scroll.
        className={cn(
          "group/drawer-content fixed z-50 flex h-auto flex-col overflow-clip bg-popover text-sm text-popover-foreground data-[vaul-drawer-direction=bottom]:inset-x-0 data-[vaul-drawer-direction=bottom]:bottom-0 data-[vaul-drawer-direction=bottom]:mt-24 data-[vaul-drawer-direction=bottom]:max-h-[80vh] data-[vaul-drawer-direction=bottom]:rounded-t-xl data-[vaul-drawer-direction=bottom]:border-t data-[vaul-drawer-direction=left]:inset-y-0 data-[vaul-drawer-direction=left]:left-0 data-[vaul-drawer-direction=left]:w-3/4 data-[vaul-drawer-direction=left]:rounded-r-xl data-[vaul-drawer-direction=left]:border-r data-[vaul-drawer-direction=right]:inset-y-0 data-[vaul-drawer-direction=right]:right-0 data-[vaul-drawer-direction=right]:w-[95vw] data-[vaul-drawer-direction=right]:max-w-[18rem] data-[vaul-drawer-direction=right]:rounded-l-xl data-[vaul-drawer-direction=right]:border-l data-[vaul-drawer-direction=right]:sm:max-w-[80vw] data-[vaul-drawer-direction=right]:md:max-w-[60vw] data-[vaul-drawer-direction=right]:lg:max-w-[50vw] data-[vaul-drawer-direction=top]:inset-x-0 data-[vaul-drawer-direction=top]:top-0 data-[vaul-drawer-direction=top]:mb-24 data-[vaul-drawer-direction=top]:max-h-[80vh] data-[vaul-drawer-direction=top]:rounded-b-xl data-[vaul-drawer-direction=top]:border-b data-[vaul-drawer-direction=left]:sm:max-w-sm",
          entryClass,
          className,
        )}
        style={{ ...entryResume, ...(expanded ? { maxWidth: "95vw" } : null), ...style }}
        {...props}
      >
        <div className="mx-auto mt-4 hidden h-1 w-[100px] shrink-0 rounded-full bg-muted group-data-[vaul-drawer-direction=bottom]/drawer-content:block" />
        {/*
          `@container/drawer`: the cluster below sizes against the DRAWER, not
          the viewport. The same drawer is 288px collapsed and 96vw expanded on
          the same screen, so a viewport breakpoint answers the wrong question
          in one of those two states — and answering it in JS would paint the
          desktop layout through hydration first.
        */}
        <div
          className="@container/drawer relative flex min-h-0 flex-1 flex-col select-text"
          data-vaul-no-drag
        >
          {/*
            The expand control and whatever the host puts beside it, as one
            cluster.

            Overlaid on a wide drawer: content is never padded down to make room
            for chrome, and hosts that render a title reserve horizontal room
            for the cluster instead, which costs nothing when the title is short
            and truncates it when it is not.

            That trade stops working once the cluster is most of the drawer.
            With `expandControls` the cluster runs to ~360px (a segmented
            switcher, an icon button and a labelled toggle); against a 390px
            phone the reserved padding leaves the title and subtitle at zero
            width, and the cluster itself overflows the left edge and gets
            clipped. So below `@2xl` it becomes a row of its own above the
            header, wrapping rather than clipping when even that is too narrow.

            A bare expand glyph is 24px and has neither problem, so it keeps the
            corner at every width.
          */}
          {expandControls != null || expandable ? (
            <div
              data-vaul-no-drag
              className={cn(
                "z-10 flex items-center gap-2",
                expandControls == null
                  ? "absolute top-2 right-2"
                  : "@max-2xl/drawer:flex-wrap @max-2xl/drawer:justify-end @max-2xl/drawer:gap-y-1.5 @max-2xl/drawer:border-b @max-2xl/drawer:border-[var(--line)] @max-2xl/drawer:px-3 @max-2xl/drawer:py-2 @2xl/drawer:absolute @2xl/drawer:top-2 @2xl/drawer:right-2",
              )}
            >
              {expandControls}
              {expandable ? (
                <button
                  type="button"
                  aria-label={expanded ? "Collapse drawer" : "Expand drawer"}
                  onClick={() => {
                    setExpanded(!expanded);
                  }}
                  data-slot="drawer-expand"
                  className={cn(
                    "inline-flex items-center justify-center transition-colors focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1",
                    expandLabel == null
                      ? "size-6 rounded-md text-muted-foreground/50 hover:bg-accent hover:text-accent-foreground"
                      : // Labelled: the app-wide ghost button, so it reads as the
                        // control it is rather than as decoration in a corner.
                        "btn btn-ghost",
                  )}
                >
                  {expanded ? (
                    <Minimize2 className="size-3.5" />
                  ) : (
                    <Maximize2 className="size-3.5" />
                  )}
                  {expandLabel}
                </button>
              ) : null}
            </div>
          ) : null}
          {children}
        </div>
      </DrawerPrimitive.Content>
    </DrawerPortal>
  );
}

function DrawerClose({ ...props }: React.ComponentProps<typeof DrawerPrimitive.Close>) {
  return <DrawerPrimitive.Close data-slot="drawer-close" {...props} />;
}

function DrawerHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="drawer-header"
      className={cn(
        "flex flex-col gap-0.5 p-4 group-data-[vaul-drawer-direction=bottom]/drawer-content:text-center group-data-[vaul-drawer-direction=top]/drawer-content:text-center md:gap-0.5 md:text-left",
        className,
      )}
      {...props}
    />
  );
}

function DrawerTitle({ className, ...props }: React.ComponentProps<typeof DrawerPrimitive.Title>) {
  return (
    <DrawerPrimitive.Title
      data-slot="drawer-title"
      className={cn("font-heading text-base font-medium text-foreground", className)}
      {...props}
    />
  );
}

function DrawerDescription({
  className,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Description>) {
  return (
    <DrawerPrimitive.Description
      data-slot="drawer-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}
export {
  Drawer,
  DrawerClose,
  DrawerPortal,
  DrawerOverlay,
  DrawerContent,
  DrawerEntryAnimation,
  DrawerHeader,
  DrawerTitle,
  DrawerDescription,
};
