"use client";

import { useLayoutEffect, useRef, useState } from "react";
import type { PointerDragZoneProps } from "@/hooks/use-pointer-drag";
import { middleEllipsis } from "@/lib/middle-ellipsis";
import { cn } from "@/lib/utils";

/** Each hairline keeps at least this much width beside the label. */
const MIN_HAIRLINE_PX = 12;
/** `gap-2` between the hairlines and the label. */
const LABEL_GAP_PX = 8;

let measureContext: CanvasRenderingContext2D | null | undefined;

/** Rendered width of `text` in `el`'s font, caps and tracking included. */
function measureIn(el: HTMLElement): (text: string) => number {
  measureContext ??= document.createElement("canvas").getContext("2d");
  const context = measureContext;
  const style = getComputedStyle(el);
  const tracking = Number.parseFloat(style.letterSpacing);
  const trackingPx = Number.isFinite(tracking) ? tracking : 0;
  if (context) {
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  }
  const fontSize = Number.parseFloat(style.fontSize) || 11;
  return (text) => {
    const shown = style.textTransform === "uppercase" ? text.toUpperCase() : text;
    const glyphs = Array.from(shown).length;
    // No canvas (a test DOM): a mono face is about 0.6em per glyph.
    const base = context ? context.measureText(shown).width : glyphs * fontSize * 0.6;
    return base + trackingPx * glyphs;
  };
}

/**
 * A group divider in the left sidebar: a backlog label in the Tasks pane, a
 * document group in Docs. `.sect` caps between two gradient hairlines, and the
 * button that folds the group. Collapsed, it carries the group's row count
 * (`INFRA 6`); `unit` names those rows in the tooltip.
 *
 * A name too long for the pane is cut in the middle ("Infrast…ions 12"),
 * measured here because CSS can only cut the end. The count is never cut, and
 * `title` keeps the full name.
 */
export function LabelDivider({
  name,
  count,
  open,
  onToggle,
  testId,
  unit = "tasks",
  dnd,
  isDropTarget = false,
}: {
  name: string;
  count: number;
  /** What `count` counts, for the collapsed tooltip (`INFRA, 6 tasks`). */
  unit?: string;
  open: boolean;
  onToggle: () => void;
  testId?: string;
  /** Drop zone props: a collapsed divider is its label's whole drop target. */
  dnd?: PointerDragZoneProps;
  isDropTarget?: boolean;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const [shownName, setShownName] = useState(name);
  const suffix = open ? "" : ` ${String(count)}`;

  useLayoutEffect(() => {
    const button = buttonRef.current;
    const label = labelRef.current;
    if (!button || !label) return;
    const fit = () => {
      const measure = measureIn(label);
      const room = button.clientWidth - 2 * (MIN_HAIRLINE_PX + LABEL_GAP_PX) - measure(suffix);
      setShownName(middleEllipsis(name, Math.max(0, room), measure));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(button);
    return () => {
      observer.disconnect();
    };
  }, [name, suffix]);

  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      title={open ? name : `${name}, ${String(count)} ${unit}`}
      data-testid={testId}
      {...dnd}
      className={cn(
        "label-div sect flex w-full min-w-0 items-center gap-2",
        !open && "label-div-closed",
        isDropTarget && "label-div-drop",
      )}
    >
      <span aria-hidden className="label-hair label-hair-l" />
      <span ref={labelRef} className="shrink-0 whitespace-nowrap">
        {shownName}
        {suffix}
      </span>
      <span aria-hidden className="label-hair label-hair-r" />
    </button>
  );
}
