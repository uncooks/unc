"use client";

import { useContext, useEffect } from "react";
import { BookOpen } from "lucide-react";
import { MemoryDescriptionsContext } from "@/components/chat/memory-descriptions";
import { useMemoryRowNavigation } from "@/hooks/use-memory-row-navigation";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";

/** The memory-write tools, and what each one DID. */
export const MEMORY_WRITE_PHRASES = {
  save_memory: "saved a memory",
  update_memory: "updated a memory",
  patch_memory: "edited a memory",
  delete_memory: "deleted a memory",
} as const;

export type MemoryWriteTool = keyof typeof MEMORY_WRITE_PHRASES;

export function isMemoryWriteTool(tool: string): tool is MemoryWriteTool {
  return tool in MEMORY_WRITE_PHRASES;
}

/**
 * A memory an agent wrote: the act as `lead`, the memory's description as the
 * label (falling back to the task's change title, then to the act alone).
 * Clicking opens the task's newest change for the memory, otherwise the shared
 * memory drawer.
 */
export function MemoryRow({
  tool,
  memoryId,
  projectId,
  taskId,
}: {
  tool: MemoryWriteTool;
  memoryId: number;
  projectId: string;
  /** The chat's task: its own memory change for this seq opens before the shared row. */
  taskId?: string;
}) {
  const { describe, register } = useContext(MemoryDescriptionsContext);
  const navigation = useMemoryRowNavigation({
    projectId,
    taskId,
    seq: memoryId,
    deleted: tool === "delete_memory",
  });

  useEffect(() => {
    register(memoryId);
  }, [memoryId, register]);

  // A staged create has no shared row yet, so its title comes from the change.
  const description = describe(memoryId) ?? navigation.title;
  const phrase = MEMORY_WRITE_PHRASES[tool];

  return (
    <TranscriptMetaRow
      icon={<BookOpen className="size-3" />}
      lead={description ? phrase : undefined}
      label={description ?? phrase}
      tier="outcome"
      onClick={navigation.onClick}
      ariaLabel={navigation.onClick ? "Open memory" : undefined}
      data={navigation.busy ? { "aria-busy": "true" } : undefined}
    />
  );
}
