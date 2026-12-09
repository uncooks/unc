"use client";

import { useLinkStatus } from "next/link";
import { useTaskLinkPending } from "@/components/task-link";
import { cn } from "@/lib/utils";
import { Spinner } from "@/components/ui/spinner";

/** Pending feedback for both Next links and acknowledged in-place task navigation. */
export function LinkPendingDot({ className }: { className?: string }) {
  const { pending } = useLinkStatus();
  const taskPending = useTaskLinkPending();
  if (!pending && !taskPending) return null;
  return (
    <Spinner
      data-link-pending=""
      className={cn("size-3.5 text-t3", className)}
      aria-label="Loading"
    />
  );
}
