"use client";

import { useCallback, useState } from "react";
import { Plus } from "lucide-react";
import { lazyComponent } from "@/components/lazy-component";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SkeletonRows } from "@/components/ui/skeleton";
import { useIsMobile } from "@/hooks/use-mobile";

// The form carries the Milkdown editor. Every project row in the sidebar mounts
// this popover, so the form loads when a trigger is hovered or focused, and at
// the latest when the popover opens.
const QuickCreateForm = lazyComponent(
  () => import("@/components/quick-create-form").then((m) => m.QuickCreateForm),
  { fallback: () => <SkeletonRows /> },
);
const preloadForm = () => {
  QuickCreateForm.preload().catch(() => {
    /* the open retries the chunk */
  });
};

export function QuickCreatePopover({
  projectId,
  onNavigate,
}: {
  projectId: string;
  onNavigate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const isMobile = useIsMobile();
  const close = useCallback(() => {
    setOpen(false);
  }, []);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="quick-create-trigger"
        onPointerEnter={preloadForm}
        onFocus={preloadForm}
        // Matches the other project-row actions (settings/toggles): reveal-on-
        // hover is driven entirely by the `.reveal` wrapper around this trigger,
        // so it carries no opacity/pointer-events gate of its own — avoids a
        // double-gated, out-of-sync animation. Open, the popover draws it as a
        // tab at rest.
        className="iconbtn size-7"
        title="Quick create task"
      >
        <Plus className="size-4" />
        <span className="sr-only">Quick create task</span>
      </PopoverTrigger>
      {/* Opens down at the trigger. Below `md` the sidebar is a drawer and
          the form does not fit beside the trigger: the popover ends at it and
          shifts on both axes, so a viewport shrunk by the iOS keyboard moves
          it up and it never lands past the screen edge. Shifted, it no longer
          attaches to the trigger and draws no tab. */}
      <PopoverContent
        side="bottom"
        align={isMobile ? "end" : "start"}
        collisionAvoidance={
          isMobile ? { side: "shift", align: "shift", fallbackAxisSide: "none" } : undefined
        }
        className="flex w-[min(28rem,calc(100vw-1rem))] flex-col gap-2.5"
      >
        <QuickCreateForm
          projectId={projectId}
          open={open}
          onClose={close}
          onNavigate={onNavigate}
        />
      </PopoverContent>
    </Popover>
  );
}
