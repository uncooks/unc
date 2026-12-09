"use client";

import { useEffect, useState } from "react";
import { clientRectToContentRect } from "@/components/comments/use-text-comment-anchors";
import type { TextAnchorMeasurement } from "@/components/comments/types";
import type { WireframeElement } from "@/lib/wireframe/model";
import { wireframeNoteCanvasPoint, type WireframeNoteAnchor } from "@/lib/wireframe/notes";

interface NoteAnchor extends WireframeNoteAnchor {
  id: string;
}

/** Measure scaled canvas points in the unscaled scroll viewport's content space. */
export function useWireframeCommentAnchors({
  notes,
  elements,
  frame,
  viewport,
  scale,
}: {
  notes: readonly NoteAnchor[];
  elements: WireframeElement[] | undefined;
  frame: HTMLElement | null;
  viewport: HTMLElement | null;
  scale: number;
}) {
  const [anchors, setAnchors] = useState<ReadonlyMap<string, TextAnchorMeasurement>>(new Map());
  useEffect(() => {
    let scheduled: number | null = null;
    const measure = () => {
      scheduled = null;
      const next = new Map<string, TextAnchorMeasurement>();
      if (frame && viewport && elements) {
        const origin = clientRectToContentRect(frame.getBoundingClientRect(), viewport);
        for (const note of notes) {
          const point = wireframeNoteCanvasPoint(elements, note);
          const left = origin.left + point.x * scale - 4;
          const top = origin.top + point.y * scale - 4;
          const last = { left, top, right: left + 8, bottom: top + 8 };
          next.set(note.id, { id: note.id, top, bottom: top + 8, fragments: [last], last });
        }
      }
      setAnchors((previous) => {
        if (previous.size !== next.size) return next;
        for (const [id, anchor] of next) {
          const saved = previous.get(id);
          if (!saved || saved.last.left !== anchor.last.left || saved.last.top !== anchor.last.top)
            return next;
        }
        return previous;
      });
    };
    const schedule = () => {
      scheduled ??= requestAnimationFrame(measure);
    };
    const observer = new ResizeObserver(schedule);
    if (frame) observer.observe(frame);
    if (viewport) observer.observe(viewport);
    viewport?.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      observer.disconnect();
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (scheduled !== null) cancelAnimationFrame(scheduled);
    };
  }, [notes, elements, frame, viewport, scale]);
  return anchors;
}
