"use client";

import {
  ArrowUpRight,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  CircleQuestionMark,
  MessagesSquare,
  Shuffle,
} from "lucide-react";
import { useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { DISCUSSIONS_URL, DOCS_URL, HELP_TIPS } from "@/components/help-tips";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Footer link to unc's GitHub Discussions, in a new tab. */
export function SidebarDiscussionsLink() {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={DISCUSSIONS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="iconbtn size-7"
            aria-label="Discussions"
            data-testid="sidebar-discussions-link"
          />
        }
      >
        <MessagesSquare aria-hidden="true" className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="top">Discussions</TooltipContent>
    </Tooltip>
  );
}

/** A random tip index other than `current`, so a reopen or a shuffle always changes the tip. */
function otherTip(current: number | null): number {
  const count = HELP_TIPS.length;
  if (current === null || count < 2) return Math.floor(Math.random() * count);
  return (current + 1 + Math.floor(Math.random() * (count - 1))) % count;
}

/**
 * Width from the footer's content left edge to the trigger's right edge: the
 * popover spans the footer up to the button, so it widens with the sidebar.
 * Its 1px frame sits outside this width on both sides, matching the 1px the
 * cut tab grows past the trigger. Measured on open because the popover
 * portals out of the sidebar and cannot read its width variable.
 */
function footerSpan(trigger: HTMLElement | null): number | undefined {
  const footer = trigger?.closest<HTMLElement>('[data-sidebar="footer"]');
  if (!trigger || !footer) return undefined;
  const left =
    footer.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(footer).paddingLeft);
  return Math.round(trigger.getBoundingClientRect().right - left);
}

/**
 * Footer Help button: a popover holding one tip at a time and the docs link.
 * Tips stay out of sight until it opens, and each open lands on a random one.
 * Every tip is stacked invisibly under the current one, so the text takes the
 * tallest tip's height at the current width and the controls below never move.
 */
export function SidebarHelpMenu() {
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState<number | null>(null);
  const [width, setWidth] = useState<number>();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const tip = index ?? 0;
  const count = HELP_TIPS.length;
  const step = (delta: number) => {
    setIndex((current) => ((current ?? 0) + delta + count) % count);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    step(event.key === "ArrowRight" ? 1 : -1);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setIndex(otherTip(index));
          setWidth(footerSpan(triggerRef.current));
        }
        setOpen(next);
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              ref={triggerRef}
              className="iconbtn size-7"
              aria-label="Help"
              data-testid="sidebar-help-trigger"
            />
          }
        >
          <CircleQuestionMark aria-hidden="true" className="size-4" />
        </TooltipTrigger>
        <TooltipContent side="top">Help</TooltipContent>
      </Tooltip>
      <PopoverContent
        side="top"
        align="end"
        className="w-(--help-width,15rem) gap-0 p-1"
        style={{ "--help-width": width ? `${String(width)}px` : undefined } as CSSProperties}
        data-testid="sidebar-help-popover"
        onKeyDown={onKeyDown}
      >
        <div className="flex flex-col gap-2 px-2.5 pt-2.5 pb-1.5">
          <div className="flex items-center">
            <span className="sect">Tip</span>
            <span
              className="ml-auto font-mono text-12 text-t3 tabular-nums"
              data-testid="sidebar-help-tip-count"
            >
              {tip + 1}/{count}
            </span>
          </div>
          <div className="grid text-14 text-pretty text-t1">
            {HELP_TIPS.map((sizer, i) => (
              <p key={i} aria-hidden="true" className="invisible col-start-1 row-start-1">
                {sizer}
              </p>
            ))}
            <p
              className="col-start-1 row-start-1"
              aria-live="polite"
              data-testid="sidebar-help-tip"
            >
              {HELP_TIPS[tip]}
            </p>
          </div>
          <div className="-mx-1 flex items-center justify-between">
            <button
              type="button"
              className="iconbtn size-6"
              aria-label="Previous tip"
              data-testid="sidebar-help-prev"
              onClick={() => {
                step(-1);
              }}
            >
              <ChevronLeft aria-hidden="true" className="size-3.5" />
            </button>
            <button
              type="button"
              className="iconbtn size-6"
              aria-label="Random tip"
              data-testid="sidebar-help-shuffle"
              onClick={() => {
                setIndex(otherTip(tip));
              }}
            >
              <Shuffle aria-hidden="true" className="size-3.5" />
            </button>
            <button
              type="button"
              className="iconbtn size-6"
              aria-label="Next tip"
              data-testid="sidebar-help-next"
              onClick={() => {
                step(1);
              }}
            >
              <ChevronRight aria-hidden="true" className="size-3.5" />
            </button>
          </div>
        </div>
        <div className="-mx-1 my-1 h-px shrink-0 bg-line" />
        <a
          href={DOCS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="itm flex h-8 items-center gap-2 rounded-6 px-2 text-13 text-t1 outline-none focus-visible:[outline:var(--focus-ring)]"
          data-testid="sidebar-help-docs"
        >
          <BookOpen aria-hidden="true" className="size-4 shrink-0 text-t2" />
          Documentation
          <ArrowUpRight aria-hidden="true" className="ml-auto size-3.5 shrink-0 text-t3" />
        </a>
      </PopoverContent>
    </Popover>
  );
}
