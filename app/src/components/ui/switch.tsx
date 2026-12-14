"use client";

import { Switch as SwitchPrimitive } from "@base-ui/react/switch";

import { cn } from "@/lib/utils";

/**
 * OFF is `--tone-inactive`, ON is `--primary` with a `--primary-fg` thumb so it
 * inverts under b&w.
 *
 * Travel is measured against the CONTENT box, which the 1px (transparent)
 * border shrinks: `p-[3px]` inside a border-box 32px leaves 24, so a 14px thumb
 * travels 10, not 12 (`sm`: 8, not 10). Taken off the outer width instead, the
 * checked thumb ate 2px of its own padding and sat 2px from the edge where the
 * unchecked one sits at 4 — a pill lopsided by exactly the border it forgot.
 */
function Switch({
  className,
  size = "default",
  ...props
}: SwitchPrimitive.Root.Props & {
  size?: "sm" | "default";
}) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        "peer group/switch relative inline-flex shrink-0 items-center rounded-full border border-transparent transition-all outline-none after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:[outline:var(--focus-ring)] focus-visible:[outline-offset:2px] aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-[size=default]:h-[20px] data-[size=default]:w-[32px] data-[size=default]:p-[3px] data-[size=sm]:h-[14px] data-[size=sm]:w-[24px] data-[size=sm]:p-[2px] dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-checked:bg-primary data-unchecked:bg-[var(--tone-inactive)] data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      {...props}
    >
      {/* The TRACK's border shrinks the box the thumb travels in, which is
          where the 10px/8px below come from. */}
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="pointer-events-none block rounded-full bg-white ring-0 transition-transform group-data-[size=default]/switch:size-[14px] group-data-[size=sm]/switch:size-[10px] group-data-[size=default]/switch:translate-x-0 group-data-[size=sm]/switch:translate-x-0 group-data-[size=default]/switch:data-checked:translate-x-[10px] group-data-[size=sm]/switch:data-checked:translate-x-[8px] data-checked:bg-[var(--primary-fg)]"
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
