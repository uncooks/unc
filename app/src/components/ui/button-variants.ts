// The button's class recipe, deliberately OUTSIDE `button.tsx`.
//
// `button.tsx` is `"use client"`, and every export of a client module — plain
// functions included — reaches a Server Component as a client reference proxy,
// not the function itself. Server-rendered pages that only want the *classes*
// for a `<Link>` (the claim and invitation landing pages) therefore crashed at
// render with "Attempted to call buttonVariants() from the server". Keeping the
// recipe in a module with no directive lets both graphs call it for real.
import { cva, type VariantProps } from "class-variance-authority";

// Disabled is one rule for every variant: the control keeps its fill and label
// and fades to 50%, so a split control with one disabled segment still reads as
// one control. Same rule as Select, Toggle, menu items and `.btn:disabled`.
export const buttonVariants = cva(
  "group/button inline-flex shrink-0 cursor-pointer items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        // Plain `hover:`, not the `[a]:hover:` this was copied from. That gate
        // is a Badge idiom — a badge is only interactive when it renders as a
        // link — so on a real <button> the hover never matched and the one
        // filled tier was the only variant with no hover at all.
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        // Deliberately no longer outlined — kept under the name `outline`
        // because it is the neutral secondary action everywhere, and this is
        // the same treatment `.btn-ghost` uses in components.css. The two used
        // to disagree, so a drawer's Cancel and a settings dialog's Cancel
        // rendered differently. Tint fill, no border: these sit next to tables
        // and inside dialogs that already draw their own lines.
        outline:
          "bg-tint text-t2 hover:bg-sel hover:text-t1 aria-expanded:bg-sel aria-expanded:text-t1",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80 aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        // Same reason as `outline` above and the toggle: `--muted` is opaque
        // and nearly matches `--content` in dark, so an open/expanded ghost
        // showed no state at all. `--bubble`/`--sel` are alpha overlays.
        ghost: "hover:bg-bubble hover:text-t1 aria-expanded:bg-sel aria-expanded:text-t1",
        destructive:
          "bg-destructive/10 text-destructive hover:bg-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        xs: "h-6 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3",
        icon: "size-8",
        "icon-xs":
          "size-6 rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3",
        "icon-sm":
          "size-7 rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg",
        "icon-lg": "size-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export type ButtonVariantProps = VariantProps<typeof buttonVariants>;
