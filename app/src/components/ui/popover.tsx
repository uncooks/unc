"use client";

import type { RefObject } from "react";
import { Popover as PopoverPrimitive } from "@base-ui/react/popover";

import { cn } from "@/lib/utils";
import { usePopupLayerRepaint } from "@/hooks/use-popup-layer-repaint";
import { DrawerFocusBridge } from "@/components/ui/drawer-focus-bridge";
import {
  PopupCoverProvider,
  coverAlignOffset,
  coverSideOffset,
  useCoverTriggerRef,
  usePopupCover,
  usePopupCoverRoot,
  withCoverStyle,
  type CoverSizeProps,
} from "@/components/ui/popup-cover";

function Popover({ open, defaultOpen, onOpenChange, ...props }: PopoverPrimitive.Root.Props) {
  const cover = usePopupCoverRoot({ open, defaultOpen, onOpenChange });
  return (
    <PopupCoverProvider value={cover.value}>
      <PopoverPrimitive.Root
        data-slot="popover"
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={cover.onOpenChange}
        {...props}
      />
    </PopupCoverProvider>
  );
}

function PopoverTrigger({ ref, ...props }: PopoverPrimitive.Trigger.Props) {
  const triggerRef = useCoverTriggerRef(ref);
  return <PopoverPrimitive.Trigger ref={triggerRef} data-slot="popover-trigger" {...props} />;
}

/**
 * The Popup is the frame (skin and bounds); `className` lays out
 * the body inside it, which scrolls when the frame is capped.
 */
function PopoverContent({
  className,
  children,
  align = "center",
  side = "bottom",
  collisionAvoidance,
  keepMounted,
  style,
  minWidth,
  maxWidth,
  maxHeight,
  anchor,
  ref,
  ...props
}: Omit<PopoverPrimitive.Popup.Props, "className"> & {
  /** Classes for the body: its width, padding, gap and layout. */
  className?: string;
  /**
   * The joined control around the trigger (a split button's group, a
   * segmented track). The popover attaches to the whole control, so every
   * segment stays visible and pressable while it is open.
   */
  anchor?: RefObject<HTMLElement | null>;
} & Pick<PopoverPrimitive.Portal.Props, "keepMounted"> &
  Pick<PopoverPrimitive.Positioner.Props, "align" | "side" | "collisionAvoidance"> &
  CoverSizeProps) {
  const repaintRef = usePopupLayerRepaint(ref);
  const {
    open,
    positionerRef,
    positionerProps,
    popupRef,
    popupProps,
    coverStyle,
    ornament,
    shield,
    twinSlot,
  } = usePopupCover({
    ground: "content",
    anchor,
    minWidth,
    maxWidth,
    maxHeight,
    ref: repaintRef,
  });
  return (
    <PopoverPrimitive.Portal keepMounted={keepMounted}>
      {/* Pauses a Vaul drawer's focus trap while open, and only then: a
          `keepMounted` popover stays in the tree after it closes. */}
      {open ? <DrawerFocusBridge /> : null}
      <PopoverPrimitive.Positioner
        ref={positionerRef}
        {...positionerProps}
        anchor={anchor}
        align={align}
        alignOffset={coverAlignOffset}
        side={side}
        sideOffset={coverSideOffset}
        collisionAvoidance={collisionAvoidance}
        className="isolate z-50"
      >
        {ornament}
        {shield}
        <PopoverPrimitive.Popup
          ref={popupRef}
          data-slot="popover-content"
          {...popupProps}
          className={
            // Edge and shadow are the menus' (the cover skin): a popover opens
            // over the shell as often as over content. The ground is NOT
            // theirs: a popover holds fields and segmented thumbs painted in
            // `--content`, and on an off-white ground each one becomes another
            // grey.
            "cover-popup z-50 origin-(--transform-origin) bg-popover text-sm text-popover-foreground outline-hidden duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0"
          }
          style={withCoverStyle(coverStyle, style)}
          {...props}
        >
          <div
            data-slot="popup-cover-body"
            className={cn(
              "flex min-h-0 w-72 max-w-full min-w-full flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain p-2.5",
              className,
            )}
          >
            {children}
          </div>
        </PopoverPrimitive.Popup>
        {twinSlot}
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}
export { Popover, PopoverContent, PopoverTrigger };
