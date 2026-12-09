"use client";

import { Slider as SliderPrimitive } from "@base-ui/react/slider";

import { cn } from "@/lib/utils";

/**
 * Single-value slider. The track and fill are the switch's OFF/ON colours
 * (`--tone-inactive`, `--primary`), so a dark theme keeps the fill visible —
 * the native range input's `accent-color` drew both halves near-white there.
 */
function Slider({
  className,
  thumbLabel,
  ...props
}: SliderPrimitive.Root.Props<number> & {
  /** Accessible name of the thumb's nested range input. */
  thumbLabel: string;
}) {
  return (
    <SliderPrimitive.Root data-slot="slider" className={cn("w-full", className)} {...props}>
      <SliderPrimitive.Control className="flex h-5 w-full touch-none items-center select-none data-disabled:cursor-not-allowed data-disabled:opacity-50">
        <SliderPrimitive.Track className="relative h-1 w-full rounded-full bg-[var(--tone-inactive)]">
          <SliderPrimitive.Indicator className="rounded-full bg-primary" />
          <SliderPrimitive.Thumb
            getAriaLabel={() => thumbLabel}
            className="size-3.5 rounded-full border border-[var(--line-strong)] bg-white shadow-sm outline-none has-[:focus-visible]:[outline:var(--focus-ring)] has-[:focus-visible]:[outline-offset:2px]"
          />
        </SliderPrimitive.Track>
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  );
}

export { Slider };
