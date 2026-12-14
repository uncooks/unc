"use client";

import type { ReactNode } from "react";

import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";

export function TranscriptScrollArea({
  children,
  className,
  native = false,
}: {
  children?: ReactNode;
  className?: string;
  native?: boolean;
}) {
  if (!native) {
    return <ScrollArea className={cn("chat-transcript-scroll", className)}>{children}</ScrollArea>;
  }

  return (
    <div data-slot="scroll-area" className={cn("chat-transcript-scroll relative", className)}>
      <div
        data-slot="scroll-area-viewport"
        role="presentation"
        tabIndex={0}
        className="size-full overflow-y-auto rounded-[inherit] transition-[color,box-shadow] outline-none focus-visible:[outline:var(--focus-ring)] focus-visible:[outline-offset:-2px]"
      >
        {children}
      </div>
    </div>
  );
}
