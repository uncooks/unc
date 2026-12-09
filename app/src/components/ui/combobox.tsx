"use client";

import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";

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
import { CheckIcon, ChevronDownIcon, SearchIcon } from "lucide-react";

function Combobox<Value, Multiple extends boolean | undefined = false, Item = Value>({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: ComboboxPrimitive.Root.Props<Value, Multiple, Item>) {
  const cover = usePopupCoverRoot({ open, defaultOpen, onOpenChange });
  return (
    <PopupCoverProvider value={cover.value}>
      <ComboboxPrimitive.Root
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={cover.onOpenChange}
        {...props}
      />
    </PopupCoverProvider>
  );
}
const ComboboxGroup = ComboboxPrimitive.Group;
const ComboboxGroupLabel = ComboboxPrimitive.GroupLabel;
const ComboboxCollection = ComboboxPrimitive.Collection;
const ComboboxSeparator = ComboboxPrimitive.Separator;

/**
 * Base UI renders the selected `value` in the trigger and does not render its own
 * element (so no className). Pass a **function child** to map opaque ids to display
 * labels, mirroring `ui/select`'s `SelectValue`.
 */
const ComboboxValue = ComboboxPrimitive.Value;

function ComboboxTrigger({
  className,
  size = "default",
  children,
  ref,
  ...props
}: ComboboxPrimitive.Trigger.Props & {
  size?: "sm" | "default";
}) {
  const triggerRef = useCoverTriggerRef(ref);
  return (
    <ComboboxPrimitive.Trigger
      ref={triggerRef}
      data-slot="combobox-trigger"
      data-size={size}
      className={cn(
        "flex w-fit items-center justify-between gap-1.5 async-border overflow-hidden rounded-lg border border-input bg-transparent py-2 pr-2 pl-2.5 text-sm whitespace-nowrap transition-colors outline-none select-none focus-visible:[outline:var(--focus-ring)] focus-visible:[outline-offset:-1px] disabled:cursor-not-allowed disabled:opacity-50 data-[size=default]:h-8 data-[size=sm]:h-7 data-[size=sm]:rounded-[min(var(--radius-md),10px)] dark:bg-input/30 dark:[--async-fill:color-mix(in_srgb,var(--input)_30%,transparent)] dark:hover:bg-input/50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      {children}
      <ComboboxPrimitive.Icon
        render={<ChevronDownIcon className="pointer-events-none size-4 text-muted-foreground" />}
      />
    </ComboboxPrimitive.Trigger>
  );
}

function ComboboxContent({
  className,
  children,
  side = "bottom",
  align = "start",
  style,
  minWidth,
  maxWidth = "32rem",
  maxHeight,
  ref,
  ...props
}: ComboboxPrimitive.Popup.Props &
  Pick<ComboboxPrimitive.Positioner.Props, "align" | "side"> &
  CoverSizeProps) {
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
    <ComboboxPrimitive.Portal>
      <DrawerFocusBridge>
        <ComboboxPrimitive.Positioner
          ref={positionerRef}
          {...positionerProps}
          side={side}
          sideOffset={coverSideOffset}
          align={align}
          alignOffset={coverAlignOffset}
          className="isolate z-50"
        >
          {ornament}
          {shield}
          <ComboboxPrimitive.Popup
            ref={popupRef}
            data-slot="combobox-content"
            {...popupProps}
            className={cn(
              "cover-popup isolate z-50 w-max origin-(--transform-origin) text-t1 duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
              className,
            )}
            style={withCoverStyle(coverStyle, style)}
            {...props}
          >
            {children}
          </ComboboxPrimitive.Popup>
          {twinSlot}
        </ComboboxPrimitive.Positioner>
      </DrawerFocusBridge>
    </ComboboxPrimitive.Portal>
  );
}

function ComboboxInput({ className, ...props }: ComboboxPrimitive.Input.Props) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-(--menu-line) px-2.5">
      <SearchIcon className="size-3.5 shrink-0 text-muted-foreground/60" />
      <ComboboxPrimitive.Input
        data-slot="combobox-input"
        className={cn(
          // `text-base` below `md`: under 16px iOS Safari zooms in on focus and
          // never zooms back out.
          "flex h-9 w-full bg-transparent py-2 text-base outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
          className,
        )}
        {...props}
      />
    </div>
  );
}

function ComboboxList({ className, ...props }: ComboboxPrimitive.List.Props) {
  return (
    <ComboboxPrimitive.List
      data-slot="combobox-list"
      className={cn(
        // The popup's bounded body; `max-h-72` is an inner cap the popup's own
        // height cap still bounds.
        "max-h-72 min-h-0 flex-1 scroll-py-1 overflow-x-hidden overflow-y-auto overscroll-contain p-1",
        className,
      )}
      {...props}
    />
  );
}

function ComboboxItem({ className, children, ...props }: ComboboxPrimitive.Item.Props) {
  return (
    <ComboboxPrimitive.Item
      data-slot="combobox-item"
      className={cn(
        // Menu row geometry and highlight from the cover rows (components.css).
        "itm relative w-full cursor-default py-1 pr-8 outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className,
      )}
      {...props}
    >
      <span className="min-w-0 flex-1 break-all">{children}</span>
      <ComboboxPrimitive.ItemIndicator
        render={
          <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center" />
        }
      >
        <CheckIcon className="pointer-events-none" />
      </ComboboxPrimitive.ItemIndicator>
    </ComboboxPrimitive.Item>
  );
}

function ComboboxEmpty({ className, children, ...props }: ComboboxPrimitive.Empty.Props) {
  // Base UI keeps this element mounted for screen readers and only renders its
  // children when the list is empty. Keep padding on the inner node so the
  // element reserves zero space while matches exist (no phantom gap).
  return (
    <ComboboxPrimitive.Empty data-slot="combobox-empty" {...props}>
      <div className={cn("px-2.5 py-6 text-center text-xs text-muted-foreground", className)}>
        {children}
      </div>
    </ComboboxPrimitive.Empty>
  );
}

export {
  Combobox,
  ComboboxContent,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxCollection,
  ComboboxSeparator,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  ComboboxValue,
};
