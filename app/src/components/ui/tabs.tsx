"use client";

import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

function Tabs({ className, orientation = "horizontal", ...props }: TabsPrimitive.Root.Props) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      data-orientation={orientation}
      className={cn("group/tabs flex gap-2 data-horizontal:flex-col", className)}
      {...props}
    />
  );
}

const tabsListVariants = cva(
  "group/tabs-list inline-flex w-fit items-center justify-center rounded-lg p-[3px] text-muted-foreground group-data-horizontal/tabs:h-8 group-data-vertical/tabs:h-fit group-data-vertical/tabs:flex-col data-[variant=line]:rounded-none data-[variant=chrome]:rounded-none data-[variant=chrome]:h-auto",
  {
    variants: {
      variant: {
        default: "bg-muted",
        line: "gap-1 bg-transparent",
        chrome: "gap-1 bg-transparent p-0",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

function TabsList({
  className,
  variant = "default",
  ...props
}: TabsPrimitive.List.Props & VariantProps<typeof tabsListVariants>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      data-variant={variant}
      className={cn(tabsListVariants({ variant }), className)}
      {...props}
    />
  );
}

function TabsTrigger({ className, ...props }: TabsPrimitive.Tab.Props) {
  return (
    <TabsPrimitive.Tab
      data-slot="tabs-trigger"
      className={cn(
        "relative inline-flex h-[calc(100%-1px)] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-transparent px-1.5 py-0.5 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all group-data-vertical/tabs:w-full group-data-vertical/tabs:justify-start hover:text-foreground focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1 disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 dark:text-muted-foreground dark:hover:text-foreground group-data-[variant=default]/tabs-list:data-active:shadow-sm group-data-[variant=line]/tabs-list:data-active:shadow-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        "group-data-[variant=line]/tabs-list:bg-transparent group-data-[variant=line]/tabs-list:data-active:bg-transparent dark:group-data-[variant=line]/tabs-list:data-active:border-transparent dark:group-data-[variant=line]/tabs-list:data-active:bg-transparent",
        "data-active:bg-background data-active:text-foreground dark:data-active:border-input dark:data-active:bg-input/30 dark:data-active:text-foreground",
        "after:absolute after:bg-foreground after:opacity-0 after:transition-opacity group-data-horizontal/tabs:after:inset-x-0 group-data-horizontal/tabs:after:bottom-[-5px] group-data-horizontal/tabs:after:h-0.5 group-data-vertical/tabs:after:inset-y-0 group-data-vertical/tabs:after:-right-1 group-data-vertical/tabs:after:w-0.5 group-data-[variant=line]/tabs-list:data-active:after:opacity-100",
        // Chrome variant: icon + label tab, no underline, tokens only. Extra
        // ancestor attribute selector (group-data-[variant=chrome]/tabs-list)
        // outranks the unscoped base rules above by specificity, same as the
        // `line` overrides do — no !important needed. The base rule two lines
        // up (`data-active:bg-background data-active:text-foreground
        // dark:data-active:...`) is exactly what the `line` overrides below
        // are also fighting: `bg-background` is the flat shell colour, an
        // opaque fill the chrome tab must not show. Every color/bg touched
        // here gets an explicit `dark:`-prefixed twin (matching the `line`
        // pattern's `dark:group-data-[variant=line]/tabs-list:...`) so it wins
        // over the base's own `dark:`-prefixed rules too, not just the
        // light-mode ones — same variant-stack depth, so no ambiguous tie.
        "group-data-[variant=chrome]/tabs-list:h-auto group-data-[variant=chrome]/tabs-list:min-h-8 group-data-[variant=chrome]/tabs-list:gap-2 group-data-[variant=chrome]/tabs-list:rounded-[var(--radius-8)] group-data-[variant=chrome]/tabs-list:border-transparent group-data-[variant=chrome]/tabs-list:px-2.5 group-data-[variant=chrome]/tabs-list:py-1.5 group-data-[variant=chrome]/tabs-list:text-14 group-data-[variant=chrome]/tabs-list:text-[var(--t2)] group-data-[variant=chrome]/tabs-list:[&_svg]:text-[var(--t3)] group-data-[variant=chrome]/tabs-list:bg-transparent group-data-[variant=chrome]/tabs-list:shadow-none group-data-[variant=chrome]/tabs-list:transition-colors group-data-[variant=chrome]/tabs-list:hover:bg-[var(--bubble)] group-data-[variant=chrome]/tabs-list:hover:text-[var(--t1)] group-data-[variant=chrome]/tabs-list:data-active:bg-[var(--sel)] group-data-[variant=chrome]/tabs-list:data-active:border-transparent group-data-[variant=chrome]/tabs-list:data-active:shadow-none group-data-[variant=chrome]/tabs-list:data-active:text-[var(--t1)] group-data-[variant=chrome]/tabs-list:data-active:[&_svg]:text-[var(--primary)] group-data-[variant=chrome]/tabs-list:data-active:after:opacity-0 group-data-[variant=chrome]/tabs-list:focus-visible:[outline:var(--focus-ring)] group-data-[variant=chrome]/tabs-list:focus-visible:outline-offset-2",
        "dark:group-data-[variant=chrome]/tabs-list:text-[var(--t2)] dark:group-data-[variant=chrome]/tabs-list:hover:text-[var(--t1)] dark:group-data-[variant=chrome]/tabs-list:data-active:bg-[var(--sel)] dark:group-data-[variant=chrome]/tabs-list:data-active:border-transparent dark:group-data-[variant=chrome]/tabs-list:data-active:text-[var(--t1)] dark:group-data-[variant=chrome]/tabs-list:data-active:[&_svg]:text-[var(--primary)]",
        className,
      )}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: TabsPrimitive.Panel.Props) {
  return (
    <TabsPrimitive.Panel
      data-slot="tabs-content"
      // Base UI keeps a deselected panel laid out (`data-ending-style`) until it
      // checks for exit animations a frame later. None of ours animate out, and
      // as a `flex-1` sibling it would squeeze the selected panel meanwhile.
      className={cn("flex-1 text-sm outline-none data-ending-style:hidden", className)}
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants };
