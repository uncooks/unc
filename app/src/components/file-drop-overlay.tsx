"use client";

import { cn } from "@/lib/utils";

interface FileDropOverlayProps {
  isDragging: boolean;
  className?: string;
}

/**
 * Absolute-positioned overlay shown when files are dragged over a drop target.
 */
export function FileDropOverlay({ isDragging, className }: FileDropOverlayProps) {
  if (!isDragging) return null;
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-md",
        "border-2 border-dashed border-primary bg-primary/5",
        className,
      )}
    >
      <span className="text-sm font-medium text-primary">Drop files to attach</span>
    </div>
  );
}
