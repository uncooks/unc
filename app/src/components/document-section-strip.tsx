"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  PITCH_PX,
  useMinimapPosition,
  type MinimapMark,
} from "@/components/minimap/use-minimap-position";
import { documentSections } from "@/lib/document-sections";
import { cn } from "@/lib/utils";

/**
 * Top-level headings of every body a document surface renders: static
 * Markdown (`MarkdownView`), the editor and the rendered diff (Milkdown).
 * Headings nested in a list or a quote are not sections.
 */
const HEADINGS = ":is(.md-prose, .ProseMirror) > :is(h1, h2, h3, h4, h5, h6)";
const SECTION_ID = "section-";
/** A jumped-to heading lands this far below the scroller's top edge. */
const JUMP_INSET_PX = 16;
const CARD_MAX_PX = 320;
/** The card keeps this far from either side of the header it opens under. */
const CARD_GUTTER_PX = 20;

/** An end marker's hit box: an 8px circle centred in one tick's height. */
const END_BUTTON = "group relative grid h-4 w-4 place-items-center rounded-full outline-none";

/** The ticks run along the header, so the scroller's width is their room. */
const viewportWidth = (vp: HTMLElement) => vp.clientWidth;

function scrollBehavior(): ScrollBehavior {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

/** The scroller a body sits in: a `ScrollArea` viewport, else the nearest scrolling ancestor. */
function scrollerOf(content: HTMLElement): HTMLElement | null {
  const area = content.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  if (area) return area;
  for (let node = content.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

function sameMarks(a: readonly MinimapMark[], b: readonly MinimapMark[]): boolean {
  return (
    a.length === b.length &&
    a.every((mark, i) => {
      const other = b[i];
      return other !== undefined && mark.title === other.title && mark.detail === other.detail;
    })
  );
}

/**
 * A document's sections as ticks along the divider under its header: the
 * horizontal counterpart of the task chat's minimap. Always visible once the
 * body settles; a click scrolls that heading to the top, the ring and the disc
 * jump to either end, and the active tick follows the reader.
 *
 * The sections are read from the rendered body, so every surface gets them
 * the same way and a live edit, a re-render or a switched diff mode re-reads
 * them. Ticks are numbered by position, so whenever the heading elements
 * change a clicked tick stops being held: its number may now name another
 * section.
 *
 * Renders nothing without `content` (a body with no rendered headings, like
 * the line diff) or when the body has no level with two sections.
 */
export function DocumentSectionStrip({
  content,
  className,
}: {
  /** The element the document body renders into. */
  content: HTMLElement | null;
  className?: string;
}) {
  const [marks, setMarks] = useState<MinimapMark[]>([]);
  /** The heading behind each mark, by mark position. */
  const elementsRef = useRef<HTMLElement[]>([]);
  const viewportOf = useCallback(() => (content ? scrollerOf(content) : null), [content]);
  const contentOf = useCallback(() => content, [content]);
  const markOffset = useCallback(
    (id: string) => {
      const vp = viewportOf();
      const heading = elementsRef.current[Number(id.slice(SECTION_ID.length))];
      if (!vp || !heading) return undefined;
      return heading.getBoundingClientRect().top - vp.getBoundingClientRect().top + vp.scrollTop;
    },
    [viewportOf],
  );
  const { pos, settled, start, visible, pin, unpin, measure } = useMinimapPosition({
    marks,
    viewportOf,
    contentOf,
    markOffset,
    extent: viewportWidth,
  });
  const latest = useRef({ measure, unpin });
  useEffect(() => {
    latest.current = { measure, unpin };
  });

  useEffect(() => {
    if (!content) return;
    let raf = 0;
    const scan = () => {
      raf = 0;
      const headings = [...content.querySelectorAll<HTMLElement>(HEADINGS)];
      const sections = documentSections(
        headings.map((heading) => ({
          level: Number(heading.tagName.slice(1)),
          title: heading.textContent.replace(/\s+/g, " "),
        })),
      );
      const chosen = sections.flatMap((section) => headings[section.index] ?? []);
      const previous = elementsRef.current;
      if (chosen.length !== previous.length || chosen.some((el, i) => el !== previous[i])) {
        latest.current.unpin();
      }
      elementsRef.current = chosen;
      const next = sections.map((section, k) => ({
        id: `${SECTION_ID}${String(k)}`,
        title: section.title,
        detail: section.detail,
      }));
      setMarks((current) => (sameMarks(current, next) ? current : next));
      // Headings can move without the body changing size, and equal marks
      // re-render nothing: measure after every read.
      latest.current.measure();
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(scan);
    };
    schedule();
    const observer = new MutationObserver(schedule);
    observer.observe(content, { childList: true, subtree: true, characterData: true });
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [content]);

  const navRef = useRef<HTMLElement>(null);
  const ticksRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ index: number; left: number; width: number } | null>(null);

  if (!content || marks.length === 0) return null;
  const hovered = hover ? marks[hover.index] : undefined;
  const scrollTo = (top: (vp: HTMLElement) => number) => {
    const vp = viewportOf();
    vp?.scrollTo({ top: top(vp), behavior: scrollBehavior() });
  };

  return (
    <nav
      ref={navRef}
      aria-label="Sections"
      data-testid="document-section-strip"
      className={cn(
        "flex h-4 items-end transition-opacity duration-300 motion-reduce:transition-none",
        settled ? "opacity-100" : "pointer-events-none opacity-0",
        className,
      )}
    >
      {/* The two ends of the document: a hollow ring for the top, a filled
          disc for the bottom. `invisible`, not unmounted: the ticks must not
          shift when one goes. */}
      <button
        type="button"
        aria-label="Scroll to top"
        className={cn(END_BUTTON, pos.atTop && "invisible")}
        onClick={() => {
          unpin();
          scrollTo(() => 0);
        }}
      >
        <span className="size-2 rounded-full border-2 border-line-strong transition-[border-color,scale] duration-100 group-hover:scale-150 group-hover:border-t3 group-focus-visible:border-t1" />
      </button>
      <div
        ref={ticksRef}
        className="relative flex h-4 items-end"
        onMouseLeave={() => {
          setHover(null);
        }}
      >
        {visible.map((mark, k) => {
          const i = start + k;
          const isActive = i === pos.active;
          // The card opens under the divider at its tick, kept inside the
          // header it hangs from.
          const show = (tick: HTMLElement) => {
            const host = navRef.current?.offsetParent;
            const ticks = ticksRef.current;
            if (!(host instanceof HTMLElement) || !navRef.current || !ticks) return;
            const width = Math.min(CARD_MAX_PX, host.clientWidth - 2 * CARD_GUTTER_PX);
            const origin = navRef.current.offsetLeft + ticks.offsetLeft;
            const left = Math.max(
              CARD_GUTTER_PX - origin,
              Math.min(tick.offsetLeft, host.clientWidth - CARD_GUTTER_PX - width - origin),
            );
            setHover({ index: i, left, width });
          };
          return (
            <button
              key={mark.id}
              type="button"
              aria-label={mark.title}
              aria-current={isActive ? "location" : undefined}
              className="group flex h-4 items-end justify-center outline-none"
              style={{ width: PITCH_PX }}
              onMouseEnter={(e) => {
                show(e.currentTarget);
              }}
              onFocus={(e) => {
                show(e.currentTarget);
              }}
              onBlur={() => {
                setHover(null);
              }}
              onClick={() => {
                pin(mark.id);
                measure();
                const offset = markOffset(mark.id);
                if (offset !== undefined) scrollTo(() => Math.max(0, offset - JUMP_INSET_PX));
              }}
            >
              {/* Hover grows a resting tick to exactly the active height,
                  so the active one has nothing to grow into. */}
              <span
                className={cn(
                  "w-0.5 origin-bottom rounded-full transition-[height,background-color,scale] duration-100",
                  isActive
                    ? "h-3 bg-t1"
                    : "h-2 bg-line-strong group-hover:scale-y-150 group-hover:bg-t3 group-focus-visible:bg-t1",
                )}
              />
            </button>
          );
        })}
        {hovered && hover ? (
          <div
            role="presentation"
            className="floating pointer-events-none absolute top-full z-30 mt-2 flex flex-col gap-1 p-3 font-sans"
            style={{ left: hover.left, width: hover.width }}
            data-testid="document-section-card"
          >
            <div className="line-clamp-2 text-14 font-medium text-t1">{hovered.title}</div>
            {hovered.detail ? (
              <div className="line-clamp-2 text-13 text-t2">{hovered.detail}</div>
            ) : null}
          </div>
        ) : null}
      </div>
      <button
        type="button"
        aria-label="Scroll to bottom"
        className={cn(END_BUTTON, pos.atBottom && "invisible")}
        onClick={() => {
          unpin();
          scrollTo((vp) => vp.scrollHeight);
        }}
      >
        <span className="size-2 rounded-full bg-line-strong transition-[background-color,scale] duration-100 group-hover:scale-150 group-hover:bg-t3 group-focus-visible:bg-t1" />
      </button>
    </nav>
  );
}
