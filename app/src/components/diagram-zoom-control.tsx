"use client";

import { useEffect, useState } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ZoomPan } from "@/components/zoom-pan";
import { useIsMobile } from "@/hooks/use-mobile";

/** The SVG's natural width, as the renderer published it. */
function naturalWidth(svg: SVGSVGElement): number {
  return Number.parseFloat(svg.style.getPropertyValue("--md-diagram-w"));
}

/**
 * The corner control on a drawn diagram, shown only while the diagram is
 * shrunk to fit its column. On desktop it switches the block between fit and
 * natural size (`data-natural`, which scrolls sideways). On a phone a natural
 * size diagram is a strip nobody can see whole, so it opens the diagram full
 * screen in `ZoomPan` instead.
 */
export function DiagramZoomControl({ el }: { el: HTMLElement }) {
  const isMobile = useIsMobile();
  const [shrunk, setShrunk] = useState(false);
  const [natural, setNatural] = useState(false);
  const [zoomHtml, setZoomHtml] = useState<string | null>(null);

  useEffect(() => {
    const svg = el.querySelector("svg");
    if (!svg) return;
    const measure = () => {
      const scale =
        Number.parseFloat(getComputedStyle(el).getPropertyValue("--md-diagram-scale")) || 1;
      const width = naturalWidth(svg) * scale;
      // The block's own width, never the SVG's: natural mode scrolls inside
      // it, so the answer stays "shrunk" and the control stays to switch back.
      setShrunk(Number.isFinite(width) && width > el.clientWidth + 0.5);
    };
    // A ResizeObserver reports once on observe, which is the first measure.
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [el]);

  const showsNatural = natural && !isMobile;
  useEffect(() => {
    el.toggleAttribute("data-natural", showsNatural);
  }, [el, showsNatural]);

  if (!shrunk) return null;

  const label = isMobile ? "Open diagram" : natural ? "Fit to width" : "Actual size";
  return (
    <>
      <button
        type="button"
        aria-label={label}
        title={label}
        className="md-diagram-control md-diagram-hover-control"
        onClick={() => {
          if (isMobile) {
            setZoomHtml(el.querySelector("svg")?.outerHTML ?? null);
          } else {
            setNatural((n) => !n);
          }
        }}
      >
        {showsNatural ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
      </button>
      <Dialog
        open={zoomHtml !== null}
        onOpenChange={(open) => {
          if (!open) setZoomHtml(null);
        }}
      >
        <DialogContent className="flex h-[100dvh] max-h-[100dvh] w-screen max-w-[100vw] flex-col gap-3 rounded-none p-3">
          <DialogTitle className="sr-only">Diagram</DialogTitle>
          {zoomHtml !== null && (
            <ZoomPan className="mt-8 min-h-0 flex-1">
              <div
                className="md-diagram md-diagram-zoomed"
                dangerouslySetInnerHTML={{ __html: zoomHtml }}
              />
            </ZoomPan>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
