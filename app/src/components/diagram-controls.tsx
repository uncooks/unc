"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { DiagramErrorBadge } from "@/components/diagram-error-badge";
import { DiagramExpandControl } from "@/components/diagram-expand-control";

/**
 * The corner controls of a diagram block: copy (the mermaid source) on every
 * one, then expand on a drawn one, or the error badge in the corner of a
 * failed one. Copy and expand sit over the drawing, so they show on hover,
 * always on touch; the error badge always shows.
 */
export function DiagramControls({
  el,
  source,
  error,
}: {
  el: HTMLElement;
  source: string;
  error: string | null;
}) {
  return (
    // The always-visible error badge takes the corner; the hover controls
    // appear to its left rather than leaving a gap where they hide.
    <div className="md-diagram-controls">
      <DiagramCopyButton source={source} />
      {error === null ? (
        <DiagramExpandControl el={el} source={source} />
      ) : (
        <DiagramErrorBadge message={error} />
      )}
    </div>
  );
}

function DiagramCopyButton({ source }: { source: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label="Copy diagram source"
      title="Copy diagram source"
      className="md-diagram-control md-diagram-hover-control"
      onClick={() => {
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
      }}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  );
}
