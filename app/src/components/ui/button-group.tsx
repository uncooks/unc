"use client";

import * as React from "react";

import { cn } from "@/lib/utils";

/**
 * Joins a row of buttons into a single control: segments sit flush and their
 * `bg-clip-padding` borders overlap (`-ml-px`) so adjacent buttons share one 1px
 * divider instead of leaving a transparent seam. Children keep their own
 * variant/size and own their corner rounding (flatten the inner edges with
 * `rounded-r-none`/`rounded-l-none`) — the group only removes the seam. Rounding
 * is left to the children on purpose: a `:last-child`-based flatten breaks when a
 * child opens a popup (Base UI shifts the open trigger out of `:last-child`),
 * squaring off the outer corner mid-interaction.
 *
 * Deliberately does NOT set `data-slot="button-group"`: that attribute activates
 * the `in-data-[slot=button-group]:rounded-lg` size variants in `button.tsx`,
 * which re-round every corner and fight the children's explicit flattening.
 */
function ButtonGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      role="group"
      className={cn("inline-flex items-stretch [&>*:not(:first-child)]:-ml-px", className)}
      {...props}
    />
  );
}

export { ButtonGroup };
