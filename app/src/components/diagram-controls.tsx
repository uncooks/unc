"use client";

import { useState } from "react";
import { Check, Copy, Maximize2 } from "lucide-react";
import { toast } from "sonner";
import { DiagramErrorBadge } from "@/components/diagram-error-badge";

/**
 * The corner controls of a diagram block: copy (the mermaid source) on every
 * one, then expand on a drawn one, or the error badge in the corner of a
 * failed one. Copy and expand sit over the drawing, so they show on hover,
 * always on touch; the error badge always shows.
 *
 * Expand only asks: the surface that draws the diagram owns its
 * `DiagramDialog`, outside the block, so the dialog outlives a re-render of
 * the block (a streamed reply replaces the prose and these controls with it).
 */
export function DiagramControls({
  source,
  error,
  onExpand,
}: {
  source: string;
  error: string | null;
  onExpand: () => void;
}) {
  const copy = useCopyDiagramSource(source);
  return (
    // The always-visible error badge takes the corner; the hover controls
    // appear to its left rather than leaving a gap where they hide.
    <div className="md-diagram-controls">
      <button
        type="button"
        aria-label="Copy diagram source"
        title="Copy diagram source"
        className="md-diagram-control md-diagram-hover-control"
        onClick={copy.copy}
      >
        {copy.copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </button>
      {error === null ? (
        <button
          type="button"
          aria-label="Expand diagram"
          title="Expand diagram"
          data-testid="diagram-expand"
          className="md-diagram-control md-diagram-hover-control"
          onClick={onExpand}
        >
          <Maximize2 className="size-3.5" />
        </button>
      ) : (
        <DiagramErrorBadge message={error} />
      )}
    </div>
  );
}

/** Copies a diagram's mermaid source; `copied` holds for 1.5s after it lands. */
export function useCopyDiagramSource(source: string): { copied: boolean; copy: () => void } {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard.writeText(source).then(
      () => {
        setCopied(true);
        window.setTimeout(() => {
          setCopied(false);
        }, 1500);
      },
      () => {
        toast.error("Could not copy the diagram source");
      },
    );
  };
  return { copied, copy };
}

/** The drawn SVG inside a diagram block or canvas, if it has one. */
export function drawnDiagramSvg(el: HTMLElement): SVGSVGElement | null {
  return el.querySelector<SVGSVGElement>(".md-diagram-scroll > svg");
}
