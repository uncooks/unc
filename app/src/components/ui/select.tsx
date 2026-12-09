"use client";

import * as React from "react";
import { Select as SelectPrimitive } from "@base-ui/react/select";
import { DrawerFocusBridge } from "@/components/ui/drawer-focus-bridge";

import { SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { pickerTriggerClass } from "@/components/ui/picker-trigger";
import { usePopupLayerRepaint } from "@/hooks/use-popup-layer-repaint";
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
import { ChevronDownIcon, CheckIcon, ChevronUpIcon } from "lucide-react";

function Select<Value, Multiple extends boolean | undefined = false>({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: SelectPrimitive.Root.Props<Value, Multiple>) {
  const cover = usePopupCoverRoot({ open, defaultOpen, onOpenChange });
  return (
    <PopupCoverProvider value={cover.value}>
      <SelectPrimitive.Root
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={cover.onOpenChange}
        {...props}
      />
    </PopupCoverProvider>
  );
}

function SelectGroup({ className, ...props }: SelectPrimitive.Group.Props) {
  return (
    <SelectPrimitive.Group
      data-slot="select-group"
      className={cn("scroll-my-1 p-1", className)}
      {...props}
    />
  );
}

/**
 * Base UI shows the control’s string `value` in the trigger unless you pass a **function
 * child** to map opaque ids to labels (see `manager-chat-view` / `project-settings-workflows`).
 */
function SelectValue({ className, ...props }: SelectPrimitive.Value.Props) {
  return (
    <SelectPrimitive.Value
      data-slot="select-value"
      className={cn("flex flex-1 text-left", className)}
      {...props}
    />
  );
}

function SelectTrigger({
  className,
  size = "default",
  variant = "box",
  children,
  ref,
  ...props
}: SelectPrimitive.Trigger.Props & {
  size?: "sm" | "default";
  /**
   * `box` is the form field. `picker` is a settings VALUE — no box, the shared
   * `pickerTriggerClass` look (Runtime, Workflow, Subtasks).
   */
  variant?: "box" | "picker";
}) {
  const triggerRef = useCoverTriggerRef(ref);
  if (variant === "picker") {
    return (
      <SelectPrimitive.Trigger
        ref={triggerRef}
        data-slot="select-trigger"
        data-variant="picker"
        className={cn(pickerTriggerClass({ compact: size === "sm" }), className)}
        {...props}
      >
        {children}
        <SelectPrimitive.Icon
          render={
            <ChevronDownIcon
              className={cn(
                "pointer-events-none shrink-0 text-t3",
                size === "sm" ? "size-3" : "size-3.5",
              )}
            />
          }
        />
      </SelectPrimitive.Trigger>
    );
  }
  return (
    <SelectPrimitive.Trigger
      ref={triggerRef}
      data-slot="select-trigger"
      data-size={size}
      className={cn(
        // Box aligned to `.field` — same 32px height, `--line` border, radius 8
        // and `--content` fill — because the two render the same kind of
        // control side by side in a settings row.
        "flex w-fit items-center justify-between gap-1.5 async-border rounded-[8px] border border-[var(--line)] bg-[var(--content)] py-0 pr-2 pl-3 text-14 whitespace-nowrap transition-colors outline-none select-none focus-visible:[outline:var(--focus-ring)] focus-visible:[outline-offset:-1px] disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-placeholder:text-muted-foreground data-[size=default]:h-8 data-[size=sm]:h-7 data-[size=sm]:rounded-[min(var(--radius-md),10px)] *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-1.5 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon
        render={<ChevronDownIcon className="pointer-events-none size-4 text-muted-foreground" />}
      />
    </SelectPrimitive.Trigger>
  );
}

function SelectContent({
  className,
  children,
  side = "bottom",
  align = "start",
  alignItemWithTrigger = false,
  container,
  style,
  minWidth,
  maxWidth,
  maxHeight,
  ref,
  ...props
}: SelectPrimitive.Popup.Props &
  Pick<SelectPrimitive.Positioner.Props, "align" | "side" | "alignItemWithTrigger"> &
  CoverSizeProps & {
    /** Render portal into this container (useful inside modal drawers). */
    container?: HTMLElement | React.RefObject<HTMLElement | null> | null;
  }) {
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
    minWidth,
    maxWidth,
    maxHeight,
    ref: repaintRef,
  });
  return (
    <SelectPrimitive.Portal container={container}>
      {/* In a Vaul drawer, the drawer's focus trap would snap focus back
          before Base UI focuses the popup, closing it at once. */}
      <DrawerFocusBridge>
        <SelectPrimitive.Positioner
          ref={positionerRef}
          {...positionerProps}
          side={side}
          sideOffset={coverSideOffset}
          align={align}
          alignOffset={coverAlignOffset}
          alignItemWithTrigger={alignItemWithTrigger}
          className="isolate z-50"
        >
          {ornament}
          {shield}
          <SelectPrimitive.Popup
            ref={popupRef}
            data-slot="select-content"
            data-align-trigger={alignItemWithTrigger}
            {...popupProps}
            className={cn(
              // A select is at least as wide as its trigger (the cover's
              // floor), never pinned to it: an option longer than the trigger
              // widens the list instead of wrapping. Skin is `.floating` under
              // the cover.
              "cover-popup isolate z-50 origin-(--transform-origin) floating text-t1 duration-100 data-[align-trigger=true]:animate-none data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
              className,
            )}
            style={withCoverStyle(coverStyle, style)}
            {...props}
          >
            <div className="relative flex min-h-0 flex-1 flex-col">
              <SelectScrollUpButton />
              <SelectPrimitive.List
                data-slot="popup-cover-body"
                className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain p-1"
              >
                {children}
              </SelectPrimitive.List>
              <SelectScrollDownButton />
            </div>
          </SelectPrimitive.Popup>
          {twinSlot}
        </SelectPrimitive.Positioner>
      </DrawerFocusBridge>
    </SelectPrimitive.Portal>
  );
}

function SelectItem({ className, children, ...props }: SelectPrimitive.Item.Props) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(
        "itm relative w-full whitespace-nowrap pr-8 outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className,
      )}
      {...props}
    >
      <SelectPrimitive.ItemText className="flex flex-1 shrink-0 gap-2 whitespace-nowrap">
        {children}
      </SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator
        render={
          <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center" />
        }
      >
        <CheckIcon className="pointer-events-none" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpArrow>) {
  return (
    <SelectPrimitive.ScrollUpArrow
      data-slot="select-scroll-up-button"
      className={cn(
        "top-0 z-10 flex w-full cursor-default items-center justify-center py-1 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      <ChevronUpIcon />
    </SelectPrimitive.ScrollUpArrow>
  );
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownArrow>) {
  return (
    <SelectPrimitive.ScrollDownArrow
      data-slot="select-scroll-down-button"
      className={cn(
        "bottom-0 z-10 flex w-full cursor-default items-center justify-center py-1 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      <ChevronDownIcon />
    </SelectPrimitive.ScrollDownArrow>
  );
}

/** Options that have not loaded, on the menu row geometry, so the list fills
 *  in where these stood. */
function SelectItemsSkeleton() {
  return <SkeletonRows widths={[58, 72, 44]} rowClassName="min-h-(--cover-row,32px) px-2" />;
}
export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectItemsSkeleton,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectTrigger,
  SelectValue,
};
