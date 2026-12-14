"use client";

import { useEffect, useRef, useState } from "react";
import { DiagramControls } from "@/components/diagram-controls";
import { useExpandedDiagram } from "@/components/diagram-dialog";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { markDiagramDiff } from "@/lib/diagram-diff";
import { drawDiagram, renderDiagramDetached } from "@/lib/markdown-diagram";

/** One run of a diffed code block's text, with its diff mark if it has one. */
export interface DiagramDiffSegment {
  text: string;
  kind: "inserted" | "deleted" | null;
}

type DiffSide = "after" | "before" | "source";

/**
 * A mermaid block in `PlanDiffView`. Unchanged, it draws like any diagram.
 * Changed, it draws the new version, with a toggle to the old one and to the
 * word-diffed source, the exact edit and the fallback for diagram types a
 * drawing compares badly.
 */
export function DiagramDiffBlock({ segments }: { segments: readonly DiagramDiffSegment[] }) {
  const changed = segments.some((segment) => segment.kind !== null);
  const inserted = segments.some((segment) => segment.kind === "inserted");
  const deleted = segments.some((segment) => segment.kind === "deleted");
  // The change rail's anchor: the drawn views mark SVG elements with
  // `.md-diff-mark`, which the rail's `[data-diff]` selector does not match, so
  // the block itself is the change and its Source spans count only through it.
  const blockKind =
    inserted && deleted ? "mixed" : inserted ? "inserted" : deleted ? "deleted" : undefined;
  const before = segments
    .filter((segment) => segment.kind !== "inserted")
    .map((segment) => segment.text)
    .join("");
  const after = segments
    .filter((segment) => segment.kind !== "deleted")
    .map((segment) => segment.text)
    .join("");
  const [side, setSide] = useState<DiffSide>("after");
  // What each drawn version marks: on After, what is new or changed; on
  // Before, what is gone or changed. A changed element counts on both sides.
  const [added, setAdded] = useState<number | null>(null);
  const [removed, setRemoved] = useState<number | null>(null);

  return (
    <div className="md-diagram-diff" data-diff-block={blockKind}>
      {changed && (
        <div className="md-diagram-diff-bar">
          <span
            className="flex items-center gap-2 text-13 font-medium tabular-nums"
            title={`${String(added ?? 0)} added or changed, ${String(removed ?? 0)} removed or changed`}
          >
            <span className="text-tone-active">+{added ?? "…"}</span>
            <span className="text-tone-error-text">−{removed ?? "…"}</span>
          </span>
          <ToggleGroup
            value={[side]}
            onValueChange={(value) => {
              const next = value[value.length - 1];
              if (next === "after" || next === "before" || next === "source") setSide(next);
            }}
            aria-label="Diagram version"
          >
            <ToggleGroupItem value="after">After</ToggleGroupItem>
            <ToggleGroupItem value="before">Before</ToggleGroupItem>
            <ToggleGroupItem value="source">Source</ToggleGroupItem>
          </ToggleGroup>
        </div>
      )}
      {/* Every view stays mounted and the toggle only hides the others: a
          remounted diagram is empty until mermaid draws it, and that collapse
          shortens the page and throws the reader's scroll position. */}
      <div hidden={side !== "after"}>
        <DiagramCanvas source={after} compareTo={changed ? before : null} onMarked={setAdded} />
      </div>
      {changed && (
        <>
          <div hidden={side !== "before"}>
            <DiagramCanvas source={before} compareTo={after} onMarked={setRemoved} />
          </div>
          <pre hidden={side !== "source"}>
            <code>
              {segments.map((segment, i) =>
                segment.kind === null ? (
                  segment.text
                ) : (
                  <span key={i} data-diff={segment.kind} className={`plan-diff-${segment.kind}`}>
                    {segment.text}
                  </span>
                ),
              )}
            </code>
          </pre>
        </>
      )}
    </div>
  );
}

/** A diagram block React owns: the drawing goes into an inner canvas element
 *  `drawDiagram` manages, the controls stay React's. With `compareTo`, what
 *  differs from that version is marked on the drawing (`markDiagramDiff`). */
function DiagramCanvas({
  source,
  compareTo,
  onMarked,
}: {
  source: string;
  compareTo: string | null;
  /** How many elements were marked, once compared. */
  onMarked?: (count: number) => void;
}) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState<{ el: HTMLElement; error: string | null } | null>(null);
  const expanded = useExpandedDiagram();

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const stale = new AbortController();
    // A call, so the check after each await is not narrowed by the one before.
    const isStale = () => stale.signal.aborted;
    void (async () => {
      const error = await drawDiagram(el, source);
      if (isStale()) return;
      setDrawn({ el, error });
      if (error !== null || compareTo === null) return;
      const svg = el.querySelector("svg");
      const other = await renderDiagramDetached(compareTo);
      // A later draw replaced the SVG while the other version rendered.
      if (isStale() || !svg?.isConnected || !other) return;
      onMarked?.(markDiagramDiff(svg, other));
    })();
    return () => {
      stale.abort();
    };
  }, [source, compareTo, onMarked]);

  return (
    <div className="md-diagram">
      <div ref={canvasRef} className="md-diagram-canvas" />
      {drawn && (
        <DiagramControls
          source={source}
          error={drawn.error}
          onExpand={() => {
            expanded.expand(drawn.el, source);
          }}
        />
      )}
      {expanded.dialog}
    </div>
  );
}
