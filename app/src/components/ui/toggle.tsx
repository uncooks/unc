"use client";

import { cva } from "class-variance-authority";

const toggleVariants = cva(
  // Match the segmented control's `.seg-item` in components.css. The grouped
  // track is a translucent `--tint` overlay so it contrasts with its parent
  // surface in both themes. Hover uses stronger text; a selected pill uses
  // opaque `--content` and a border to stand out against the track.
  // Reserve `--sel` for selections on a bare surface with no track.
  "group/toggle inline-flex items-center justify-center gap-1 rounded-6 border border-transparent text-13 font-medium whitespace-nowrap transition-all outline-none hover:text-t1 focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 aria-pressed:border-[var(--line)] aria-pressed:bg-content aria-pressed:text-t1 data-[state=on]:border-[var(--line)] data-[state=on]:bg-content data-[state=on]:text-t1 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        // No `outline` tier: a bordered item inside the `--tint` track is the
        // control drawn twice.
        default: "bg-transparent text-t2",
      },
      size: {
        // 26px, so the group measures 32px inside its 3px track padding —
        // matching `.seg`/`.seg-item`.
        default: "h-[26px] min-w-[26px] px-3",
        sm: "h-6 min-w-6 px-2 text-12",
        lg: "h-8 min-w-8 px-3.5",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);
export { toggleVariants };
