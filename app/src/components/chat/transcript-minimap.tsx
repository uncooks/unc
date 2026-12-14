"use client";

import { useCallback, useState, type RefObject } from "react";

import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { withoutEmptyLinePlaceholders } from "@/lib/markdown-render";
import { stripMarkdownToPlainText } from "@/lib/strip-markdown";
import { firstTextLine, integrationAuthorLabel } from "@/lib/channel-presentation";
import { cn } from "@/lib/utils";
import {
  PITCH_PX,
  useMinimapPosition,
  type MinimapMark,
} from "@/components/minimap/use-minimap-position";

const PREVIEW_CHARS = 300;

/**
 * An end marker's hit box. 16px tall: an 8px circle centred 13px from the
 * nearest tick leaves the same 8px of air a 2px tick leaves to the next one at
 * the 10px pitch. As wide as a resting tick, so the circle centres on it.
 */
// Positioned controls paint above the nav's expanded ::before hover surface.
const END_BUTTON = "group relative grid h-4 w-4 place-items-center rounded-full outline-none";

/** The chat transcript's length runs down the viewport. */
const viewportHeight = (vp: HTMLElement) => vp.clientHeight;

/**
 * A card string: the text a reader sees, on one line, with no markdown markers.
 * An excerpt is formatted as given; a branch drops empty-line placeholders from
 * its whole body (`withoutEmptyLinePlaceholders`) before taking one, since a
 * line alone cannot say whether it is a placeholder.
 */
function oneLine(text: string): string {
  return stripMarkdownToPlainText(text, PREVIEW_CHARS);
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** The key point an event is, or null when it is not one. */
function keyMark(ev: ChatTranscriptEvent): MinimapMark | null {
  const mark = (title: string, detail = ""): MinimapMark => ({
    id: ev.id,
    title: oneLine(title),
    detail: oneLine(detail),
  });
  switch (ev.kind) {
    case "validation": {
      // The outcome is the key point; a pass that only started has none yet.
      if (ev.status === "started") return null;
      const what = ev.validationKind === "plan" ? "Plan" : "Code";
      const summary = withoutEmptyLinePlaceholders(ev.summary ?? "");
      if (ev.status === "errored") return mark(`${what} validation failed to run`, summary);
      if (ev.status === "cancelled") return mark(`${what} validation stopped`, summary);
      if (ev.rejectedPlan) return mark("Plan rejected by validation", summary);
      if (ev.approvedPlan) return mark("Plan approved by validation", summary);
      const count = ev.findings.length;
      return count === 0
        ? mark(`${what} validation passed`, summary)
        : mark(`${what} validation: ${plural(count, "finding")}`, summary);
    }
    // A person's verdict, and below it the control plane's own when no
    // validation row absorbed it.
    case "user-act":
      if (ev.variant === "plan-approved") return mark("Plan approved");
      if (ev.variant === "plan-rejected")
        return mark("Plan rejected", withoutEmptyLinePlaceholders(ev.feedback ?? ""));
      return null;
    case "rail":
      if (ev.variant === "plan-approved") return mark("Plan approved");
      if (ev.variant === "plan-rejected")
        return mark("Plan rejected", withoutEmptyLinePlaceholders(ev.detail ?? ""));
      return null;
    case "result":
      return mark("Result submitted", withoutEmptyLinePlaceholders(ev.summary));
    // A person writing in from outside is a turn like one typed here.
    case "channel-message": {
      const author = ev.integration
        ? integrationAuthorLabel(ev.integration.author, ev.integration.provider).name
        : "Integration message";
      return mark(author, firstTextLine(withoutEmptyLinePlaceholders(ev.body)));
    }
    default:
      return null;
  }
}

/**
 * Human turns and key points in transcript order. A human turn carries the
 * message; a key point — a validation outcome, a plan verdict, a result
 * submission — says what happened. A Slack-inbound message is an ordinary
 * user turn here, as it is in the transcript.
 *
 * A turn shows the message alone: its first line as the title, the rest as
 * the detail. No agent text — the next reply can land an hour later and be
 * about something else entirely.
 */
export function transcriptMarks(events: readonly ChatTranscriptEvent[]): MinimapMark[] {
  const marks: MinimapMark[] = [];
  for (const ev of events) {
    if (ev.kind === "user") {
      const text = withoutEmptyLinePlaceholders(ev.text).trim();
      const br = text.indexOf("\n");
      marks.push({
        id: ev.id,
        title: oneLine(br < 0 ? text : text.slice(0, br)),
        detail: br < 0 ? "" : oneLine(text.slice(br + 1)),
      });
      continue;
    }
    const key = keyMark(ev);
    if (key) marks.push(key);
  }
  return marks;
}

/**
 * Turn and key-point ticks plus jump-to-top/bottom along the transcript's
 * left edge.
 *
 * It only reads the scroller. Every move goes back through the transcript's
 * own `onJump*` callbacks, which set the stick-to-bottom flag themselves —
 * a `scrollTop` written from here would be undone by the next content growth.
 */
export function TranscriptMinimap({
  marks,
  viewportOf,
  contentRef,
  markOffset,
  onJumpMark,
  onJumpTop,
  onJumpBottom,
  className,
}: {
  marks: readonly MinimapMark[];
  viewportOf: () => HTMLElement | null;
  contentRef: RefObject<HTMLElement | null>;
  markOffset?: (id: string) => number | undefined;
  onJumpMark: (id: string) => void;
  onJumpTop: () => void;
  onJumpBottom: () => void;
  className?: string;
}) {
  const contentOf = useCallback(() => contentRef.current, [contentRef]);
  const { pos, settled, start, visible, pin, unpin, measure } = useMinimapPosition({
    marks,
    viewportOf,
    contentOf,
    markOffset,
    extent: viewportHeight,
  });
  const [hover, setHover] = useState<{ index: number; top: number } | null>(null);
  const hovered = hover ? marks[hover.index] : undefined;

  return (
    <nav
      aria-label="Conversation"
      data-testid="transcript-minimap"
      className={cn(
        "flex-col items-start opacity-0 transition-opacity duration-300 motion-reduce:transition-none",
        "before:absolute before:-inset-x-3 before:-inset-y-1/2 before:content-['']",
        settled ? "hover:opacity-100 focus-within:opacity-100" : "pointer-events-none",
        className,
      )}
    >
      {/* The two ends of the conversation: a hollow ring for the beginning,
          a filled disc for the end, centred on the tick column. `invisible`,
          not unmounted: the ticks must not shift when one goes. */}
      <button
        type="button"
        aria-label="Scroll to top"
        className={cn(END_BUTTON, pos.atTop && "invisible")}
        onClick={() => {
          unpin();
          onJumpTop();
        }}
      >
        <span className="size-2 rounded-full border-2 border-line-strong transition-[border-color,scale] duration-100 group-hover:scale-150 group-hover:border-t3 group-focus-visible:border-t1" />
      </button>
      {visible.length > 0 ? (
        <div
          className="relative flex flex-col"
          onMouseLeave={() => {
            setHover(null);
          }}
        >
          {visible.map((mark, k) => {
            const i = start + k;
            const isActive = i === pos.active;
            const show = (el: HTMLElement) => {
              setHover({ index: i, top: el.offsetTop + PITCH_PX / 2 });
            };
            return (
              <button
                key={mark.id}
                type="button"
                aria-label={mark.title || "Message"}
                aria-current={isActive ? "location" : undefined}
                className="group flex h-2.5 w-6 items-center outline-none"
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
                  onJumpMark(mark.id);
                }}
              >
                {/* Hover grows a resting tick to exactly the active length,
                    so the active one has nothing to grow into. */}
                <span
                  className={cn(
                    "h-0.5 origin-left rounded-full transition-[width,background-color,scale] duration-100",
                    isActive
                      ? "w-6 bg-t1"
                      : "w-4 bg-line-strong group-hover:scale-x-150 group-hover:bg-t3 group-focus-visible:bg-t1",
                  )}
                />
              </button>
            );
          })}
          {hovered && hover ? (
            <div
              role="presentation"
              className="floating pointer-events-none absolute left-full z-20 ml-2 flex w-80 -translate-y-1/2 flex-col gap-1 p-3 font-sans"
              style={{ top: hover.top }}
            >
              <div className="line-clamp-2 text-14 font-medium text-t1">{hovered.title}</div>
              {hovered.detail ? (
                <div className="line-clamp-2 text-13 text-t2">{hovered.detail}</div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <button
        type="button"
        aria-label="Scroll to bottom"
        className={cn(END_BUTTON, pos.atBottom && "invisible")}
        onClick={() => {
          unpin();
          onJumpBottom();
        }}
      >
        <span className="size-2 rounded-full bg-line-strong transition-[background-color,scale] duration-100 group-hover:scale-150 group-hover:bg-t3 group-focus-visible:bg-t1" />
      </button>
    </nav>
  );
}
