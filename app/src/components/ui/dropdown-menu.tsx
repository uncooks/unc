"use client";

import * as React from "react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";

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
import { ChevronRightIcon, CheckIcon, type LucideIcon } from "lucide-react";

function DropdownMenu({ open, defaultOpen, onOpenChange, ...props }: MenuPrimitive.Root.Props) {
  const cover = usePopupCoverRoot({ open, defaultOpen, onOpenChange }, { menu: true });
  return (
    <PopupCoverProvider value={cover.value}>
      <MenuPrimitive.Root
        data-slot="dropdown-menu"
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={cover.onOpenChange}
        {...props}
      />
    </PopupCoverProvider>
  );
}

function DropdownMenuTrigger({ ref, ...props }: MenuPrimitive.Trigger.Props) {
  const triggerRef = useCoverTriggerRef(ref);
  return <MenuPrimitive.Trigger ref={triggerRef} data-slot="dropdown-menu-trigger" {...props} />;
}

type DropdownMenuContentProps = MenuPrimitive.Popup.Props &
  Pick<MenuPrimitive.Positioner.Props, "align" | "alignOffset" | "side" | "sideOffset"> &
  CoverSizeProps & {
    /**
     * False: no twin. The popup does not redraw its trigger, and `sideOffset`
     * and `alignOffset` place it (the account menu, which pins its own).
     * Otherwise a menu opening up or down covers its trigger and the cover
     * owns both offsets.
     */
    twin?: boolean;
    /**
     * The joined control around the trigger (a split button's group). The
     * menu attaches to the whole control, so every segment stays visible and
     * pressable while it is open.
     */
    anchor?: React.RefObject<HTMLElement | null>;
  };

function MenuContent({
  align = "start",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  className,
  children,
  style,
  ref,
  twin = true,
  anchor,
  minWidth = "10rem",
  maxWidth,
  maxHeight,
  sub = false,
  ...props
}: DropdownMenuContentProps & { sub?: boolean }) {
  const repaintRef = usePopupLayerRepaint(ref);
  const {
    positionerRef,
    positionerProps,
    popupRef,
    popupProps,
    coverStyle,
    ornament,
    shield,
    twinSlot,
  } = usePopupCover({
    ground: "trigger",
    twin,
    sub,
    anchor,
    minWidth,
    maxWidth,
    maxHeight,
    ref: repaintRef,
  });
  return (
    <MenuPrimitive.Portal>
      {/* Inside a drawer, its focus trap would pull focus back to the trigger,
          and the arrow keys would never reach the menu. */}
      <DrawerFocusBridge>
        <MenuPrimitive.Positioner
          ref={positionerRef}
          {...positionerProps}
          className="isolate z-50 outline-none"
          anchor={anchor}
          align={align}
          alignOffset={twin ? coverAlignOffset : alignOffset}
          side={side}
          sideOffset={twin ? coverSideOffset : sideOffset}
        >
          {ornament}
          {shield}
          <MenuPrimitive.Popup
            ref={popupRef}
            data-slot="dropdown-menu-content"
            {...popupProps}
            className={cn(
              // `.floating` + `.itm` (components.css) under the cover skin: the
              // fill is the trigger's at rest, the edge its border. A menu sizes
              // to its content, from a 10rem floor (`minWidth`).
              "cover-popup floating z-50 origin-(--transform-origin) text-t1 duration-100 outline-none data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
              // Open, it takes presses even under a drawer's `pointer-events:
              // none` body; closing, it lets them through to the page.
              !twin && "data-open:pointer-events-auto",
              className,
            )}
            style={withCoverStyle(coverStyle, style)}
            {...props}
          >
            <div
              data-slot="popup-cover-body"
              className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain p-1"
            >
              {children}
            </div>
          </MenuPrimitive.Popup>
          {twinSlot}
        </MenuPrimitive.Positioner>
      </DrawerFocusBridge>
    </MenuPrimitive.Portal>
  );
}

function DropdownMenuContent(props: DropdownMenuContentProps) {
  return <MenuContent {...props} />;
}

/** Required parent of `DropdownMenuLabel`: Base UI's group label reads the
 *  group context and throws without one. */
function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
  return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: MenuPrimitive.GroupLabel.Props & {
  inset?: boolean;
}) {
  return (
    <MenuPrimitive.GroupLabel
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn("sect px-2.5 pt-1.5 pb-1 data-inset:pl-7", className)}
      {...props}
    />
  );
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: MenuPrimitive.Item.Props & {
  inset?: boolean;
  variant?: "default" | "destructive";
}) {
  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        // Sizing, gap, icon, highlight and the destructive tone come from the
        // cover rows in components.css: as utilities here they would win from
        // the utilities layer (DESIGN.md §8.1).
        "group/dropdown-menu-item itm relative whitespace-nowrap outline-hidden select-none data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuSub({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: MenuPrimitive.SubmenuRoot.Props) {
  const cover = usePopupCoverRoot({ open, defaultOpen, onOpenChange }, { menu: true });
  return (
    <PopupCoverProvider value={cover.value}>
      <MenuPrimitive.SubmenuRoot
        data-slot="dropdown-menu-sub"
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={cover.onOpenChange}
        {...props}
      />
    </PopupCoverProvider>
  );
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: MenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean;
}) {
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        "itm whitespace-nowrap outline-hidden select-none data-inset:pl-7 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </MenuPrimitive.SubmenuTrigger>
  );
}

/** Opens beside its trigger, with no twin, in the root menu's fill, tone and
 *  row height. */
function DropdownMenuSubContent({
  align = "start",
  alignOffset = -3,
  side = "right",
  sideOffset = 0,
  className,
  ...props
}: Omit<DropdownMenuContentProps, "twin" | "anchor">) {
  return (
    <MenuContent
      sub
      twin={false}
      data-slot="dropdown-menu-sub-content"
      className={cn("w-auto", className)}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  );
}

function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props) {
  return <MenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />;
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  description,
  icon: Icon,
  ...props
}: MenuPrimitive.RadioItem.Props & {
  inset?: boolean;
  /** 12px t3 line under the label. The row wraps, so it takes vertical padding. */
  description?: React.ReactNode;
  /** Leading 16px icon; a description lines up under the label, past it. */
  icon?: LucideIcon;
}) {
  return (
    <MenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      data-inset={inset}
      className={cn(
        // `pr-8` overrides `.itm`'s padding shorthand from the utilities layer,
        // reserving the indicator slot.
        "itm relative whitespace-nowrap pr-8 outline-hidden select-none data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        description && "flex-col items-start gap-0.5 py-1.5 whitespace-normal",
        className,
      )}
      {...props}
    >
      <span
        className={cn(
          "pointer-events-none absolute right-2 flex items-center justify-center",
          // Centred on the label's line, not on the whole two-line row.
          description && "top-1.5 h-[1lh]",
        )}
        data-slot="dropdown-menu-radio-item-indicator"
      >
        <MenuPrimitive.RadioItemIndicator>
          <CheckIcon />
        </MenuPrimitive.RadioItemIndicator>
      </span>
      {description ? (
        <>
          <span className="flex items-center gap-2">
            {Icon ? <Icon /> : null}
            {children}
          </span>
          <span className={cn("text-12 leading-snug text-t3", Icon && "pl-6")}>{description}</span>
        </>
      ) : (
        <>
          {Icon ? <Icon /> : null}
          {children}
        </>
      )}
    </MenuPrimitive.RadioItem>
  );
}

function DropdownMenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props) {
  return (
    <MenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn("-mx-1 my-1 h-px shrink-0 bg-(--menu-line)", className)}
      {...props}
    />
  );
}
export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
};
