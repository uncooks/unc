"use client";

import * as React from "react";
import { Check, ChevronUp, type LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { PendingIcon } from "@/components/ui/pending-icon";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export interface SplitButtonItem {
  /** Stable key + default `data-testid` suffix source. */
  key: string;
  label: React.ReactNode;
  /** Leading 16px icon: every menu row carries one. */
  icon: LucideIcon;
  onSelect: () => void;
  testId?: string;
  /** Hides the item: the menu never shows an option that cannot run. */
  disabled?: boolean;
}

/** An item built before its menu attaches the icon (the menu owner picks it). */
export type SplitButtonAction = Omit<SplitButtonItem, "icon">;

/** The menu surface matching the segments' fill. */
export function splitButtonMenuClass({
  variant,
  tone,
}: {
  variant?: "default" | "outline";
  tone?: "attention";
}): string | undefined {
  if (tone === "attention") return "menu-attention";
  return variant === "outline" ? undefined : "menu-primary";
}

/**
 * A primary action joined to a chevron that opens an **upward** menu of extra
 * actions — one joined control, not two loose buttons. The generic mechanics
 * live here; callers supply the primary label/handler and the menu `items`.
 *
 * Rendering notes baked in so consumers don't re-derive them:
 * - `ButtonGroup` joins the segments; the chevron height is matched to the
 *   primary segment (`default`→h-8, `sm`→h-7).
 * - `bg-clip-border` overrides the base button's `bg-clip-padding`, otherwise
 *   the 1px transparent border strip at the seam reveals the page background as
 *   a black/white line no border color can override.
 * - The divider is a translucent inset shadow rather than a border, since the
 *   base button's `border-transparent` would override any border color.
 *
 * - The two segments read as one fill in every state. Hover is the group's
 *   (`group/split`), so hovering either half fills both; the open chevron shares
 *   the primary's idle palette.
 *   `btn-attention` gets the same treatment in components.css via
 *   `[data-split-button]`.
 *
 * - The menu is a cut menu attached to the WHOLE control (`anchor`, see
 *   `ui/popup-cover`): its tab hugs both segments, it is at least as wide as
 *   the control, and its twin redraws both, so the primary label never
 *   disappears under the menu. It wears the segments' resting fill, and its
 *   tone comes from `.menu-primary` (filled) or `.menu-attention` (attention)
 *   in components.css; a neutral outline takes the default tone.
 * - The menu is not modal: with it open, a press on the primary closes it and
 *   runs the primary action, rather than landing on a backdrop.
 *
 * With no enabled `items` the chevron is omitted and only the plain primary button
 * renders (kept fully rounded). A disabled primary disables the chevron too.
 */
export function SplitButton({
  primaryLabel,
  onPrimary,
  items,
  primaryPending,
  primaryIcon = Check,
  primaryDisabled,
  menuPending,
  size = "default",
  variant,
  tone,
  className,
  testIdPrefix,
}: {
  primaryLabel: React.ReactNode;
  onPrimary: () => void;
  items: SplitButtonItem[];
  primaryPending?: boolean;
  primaryIcon?: LucideIcon;
  primaryDisabled?: boolean;
  /** Spinner + disabled state on the chevron while a menu action is in flight. */
  menuPending?: boolean;
  size?: "default" | "sm";
  /** Both segments share it, so the joined control reads as one button. */
  variant?: "default" | "outline";
  /** Attention tone: both segments wear `.btn-attention`, the menu its amber. */
  tone?: "attention";
  /** Applied to both segments. */
  className?: string;
  testIdPrefix?: string;
}) {
  // A disabled option is never shown: the menu lists only what can run now.
  const groupRef = React.useRef<HTMLDivElement>(null);
  const visibleItems = items.filter((item) => item.disabled !== true);
  const segmentClass = cn(className, tone === "attention" && "btn-attention");
  const hasMenu = visibleItems.length > 0;
  const chevronSize = size === "sm" ? "icon-sm" : "icon";
  const groupHover =
    variant === "outline"
      ? "group-hover/split:bg-sel group-hover/split:text-t1"
      : "group-hover/split:bg-primary/80";

  return (
    <ButtonGroup ref={groupRef} className="group/split" data-split-button="">
      <Button
        size={size}
        variant={variant}
        className={cn(segmentClass, hasMenu && ["rounded-r-none bg-clip-border", groupHover])}
        disabled={primaryDisabled}
        onClick={onPrimary}
        data-testid={testIdPrefix ? `${testIdPrefix}-primary` : undefined}
      >
        <PendingIcon pending={primaryPending === true} icon={primaryIcon} />
        {primaryLabel}
      </Button>
      {hasMenu && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger
            render={
              <Button
                size={chevronSize}
                variant={variant}
                className={cn(
                  segmentClass,
                  "rounded-l-none bg-clip-border",
                  groupHover,
                  variant === "outline"
                    ? "border-l-0 aria-expanded:bg-tint aria-expanded:text-t2 group-hover/split:aria-expanded:bg-sel group-hover/split:aria-expanded:text-t1"
                    : "shadow-[inset_1px_0_0_0_color-mix(in_oklab,var(--color-primary-foreground)_40%,transparent)]",
                )}
                disabled={menuPending === true || primaryDisabled === true}
                data-testid={testIdPrefix ? `${testIdPrefix}-chevron` : undefined}
              >
                <PendingIcon pending={menuPending === true} icon={ChevronUp} className="size-3" />
              </Button>
            }
          />
          <DropdownMenuContent
            anchor={groupRef}
            side="top"
            align="end"
            className={splitButtonMenuClass({ variant, tone })}
          >
            {visibleItems.map((item) => (
              <DropdownMenuItem
                key={item.key}
                className="cursor-pointer"
                onClick={item.onSelect}
                data-testid={item.testId}
              >
                <item.icon />
                {item.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </ButtonGroup>
  );
}
