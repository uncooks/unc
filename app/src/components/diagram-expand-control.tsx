"use client";

import { useState } from "react";
import { Maximize2 } from "lucide-react";
import { DiagramDialog } from "@/components/diagram-dialog";
import { useRetainTranscriptRow } from "@/contexts/transcript-row-state";

/**
 * The corner control on a drawn diagram: opens it in `DiagramDialog`, the
 * image preview's zoom-and-pan dialog. A transcript row keeps itself mounted
 * while the dialog is open, so scrolling the transcript cannot unmount it.
 */
export function DiagramExpandControl({ el, source }: { el: HTMLElement; source: string }) {
  const [open, setOpen] = useState(false);
  useRetainTranscriptRow(open);
  return (
    <>
      <button
        type="button"
        aria-label="Expand diagram"
        title="Expand diagram"
        data-testid="diagram-expand"
        className="md-diagram-control md-diagram-hover-control"
        onClick={() => {
          setOpen(true);
        }}
      >
        <Maximize2 className="size-3.5" />
      </button>
      <DiagramDialog
        open={open}
        onOpenChange={setOpen}
        svg={open ? el.querySelector("svg") : null}
        source={source}
      />
    </>
  );
}
