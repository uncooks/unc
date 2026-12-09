"use client";

import { useCallback, useEffect, useRef, useState } from "react";

interface UseFileDropOptions {
  onFiles: (files: File[]) => void | Promise<void>;
  /** False detaches the listeners and clears the overlay. Defaults to true. */
  enabled?: boolean;
}

/**
 * Drop events whose files a handler already took. An editor inside a drop
 * target uploads its own drops and claims them, so the target skips them and a
 * file uploads once. The same holds for nested drop targets.
 */
const claimedDrops = new WeakSet<Event>();

export function claimDroppedFiles(event: Event): void {
  claimedDrops.add(event);
}

export function droppedFilesClaimed(event: Event): boolean {
  return claimedDrops.has(event);
}

/**
 * Counter-based drag-enter/leave DnD hook.
 * Put `dropRef` on the target element. The listeners attach whenever that
 * element mounts or changes, so a target that renders after the first commit,
 * or remounts, still takes drops.
 */
export function useFileDrop({ onFiles, enabled = true }: UseFileDropOptions): {
  isDragging: boolean;
  dropRef: (element: HTMLElement | null) => void;
} {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const counterRef = useRef(0);
  const onFilesRef = useRef(onFiles);
  useEffect(() => {
    onFilesRef.current = onFiles;
  });

  const dropRef = useCallback((element: HTMLElement | null) => {
    setTarget(element);
  }, []);

  useEffect(() => {
    if (!target || !enabled) return;
    const onDragEnter = (e: DragEvent) => {
      e.preventDefault();
      counterRef.current += 1;
      if (counterRef.current === 1) setIsDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      e.preventDefault();
    };
    const onDragLeave = (e: DragEvent) => {
      e.preventDefault();
      counterRef.current = Math.max(0, counterRef.current - 1);
      if (counterRef.current === 0) setIsDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      counterRef.current = 0;
      setIsDragging(false);
      if (droppedFilesClaimed(e)) return;
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      claimDroppedFiles(e);
      void onFilesRef.current(files);
    };
    target.addEventListener("dragenter", onDragEnter);
    target.addEventListener("dragover", onDragOver);
    target.addEventListener("dragleave", onDragLeave);
    target.addEventListener("drop", onDrop);
    return () => {
      target.removeEventListener("dragenter", onDragEnter);
      target.removeEventListener("dragover", onDragOver);
      target.removeEventListener("dragleave", onDragLeave);
      target.removeEventListener("drop", onDrop);
      counterRef.current = 0;
      setIsDragging(false);
    };
  }, [target, enabled]);

  return { isDragging, dropRef };
}
