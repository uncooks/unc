"use client";

import * as React from "react";
import { Toggle as TogglePrimitive } from "@base-ui/react/toggle";
import { ToggleGroup as ToggleGroupPrimitive } from "@base-ui/react/toggle-group";
import { type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";
import { toggleVariants } from "@/components/ui/toggle";

const ToggleGroupContext = React.createContext<
  VariantProps<typeof toggleVariants> & {
    orientation?: "horizontal" | "vertical";
  }
>({
  size: "default",
  variant: "default",
  orientation: "horizontal",
});

/**
 * The app's segmented control. Renders the `.seg` track — a `--tint` well with
 * 3px of padding — around individually-rounded `.seg-item`-shaped toggles; see
 * `toggleVariants` for why the selected pill is opaque rather than an overlay.
 *
 * There is deliberately no joined-bar shape (square middles, rounded ends):
 * that is a different control, and the `group-data-[spacing=*]` rules it needs
 * silently outrank each item's own radius.
 */
function ToggleGroup({
  className,
  variant,
  size,
  orientation = "horizontal",
  children,
  ...props
}: ToggleGroupPrimitive.Props &
  VariantProps<typeof toggleVariants> & {
    orientation?: "horizontal" | "vertical";
  }) {
  return (
    <ToggleGroupPrimitive
      data-slot="toggle-group"
      data-variant={variant}
      data-size={size}
      data-orientation={orientation}
      className={cn(
        // `items-center`, not the default stretch: items carry an explicit
        // height, so they opt out of stretching and would sit at the track's
        // top edge.
        "group/toggle-group flex w-fit flex-row items-center gap-0.5 rounded-8 bg-tint p-[3px] data-vertical:flex-col data-vertical:items-stretch aria-invalid:inset-ring aria-invalid:inset-ring-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20",
        className,
      )}
      {...props}
    >
      <ToggleGroupContext.Provider value={{ variant, size, orientation }}>
        {children}
      </ToggleGroupContext.Provider>
    </ToggleGroupPrimitive>
  );
}

function ToggleGroupItem({
  className,
  children,
  variant = "default",
  size = "default",
  ...props
}: TogglePrimitive.Props & VariantProps<typeof toggleVariants>) {
  const context = React.useContext(ToggleGroupContext);

  return (
    <TogglePrimitive
      data-slot="toggle-group-item"
      data-variant={context.variant ?? variant}
      data-size={context.size ?? size}
      className={cn(
        "shrink-0 focus:z-10 focus-visible:z-10",
        toggleVariants({
          variant: context.variant ?? variant,
          size: context.size ?? size,
        }),
        className,
      )}
      {...props}
    >
      {children}
    </TogglePrimitive>
  );
}

export { ToggleGroup, ToggleGroupItem };
