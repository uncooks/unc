"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useTranscriptDisclosure } from "@/contexts/transcript-row-state";
import { cn } from "@/lib/utils";
import { MarkdownView } from "@/components/markdown-view";
import { TranscriptSentence } from "@/components/chat/transcript-sentence";
import { roleAvatarBackground, roleAvatarSeed, type AgentAvatarIdentity } from "@/lib/role-avatar";

/**
 * The transcript's SECOND primitive: a sentence header over a body of prose.
 *
 * `TranscriptMetaRow` is one quiet line about something that happened.
 * This is for events that *carry writing* — a directed message, a validation
 * verdict, a dreaming prompt, or a saved memory. All share these rules:
 *
 * - the header is a past-tense phrase, not a noun and a chevron;
 * - the body is prose in the reading column, clamped to 3 lines of 15/24 = 72px
 *   — six times the transcript's 12px rhythm unit;
 * - the ROW is the trigger, so "Read more" only appears on hover
 *   and the whole block toggles on click;
 * - it only reads as pressable when there is actually something hidden.
 *
 * Everything specific to an event kind — what the sentence says, who it names,
 * where a click on the header goes — arrives as props. Nothing about the shape
 * is decided by the caller.
 */
export function TranscriptProseRow({
  stateKey = "prose",
  actor,
  header,
  headerTrailing,
  headerAction,
  headerAriaLabel,
  headerWrap,
  body,
  footer,
  collapsible = true,
  audience = "reader",
  marker = "none",
  markerIdentity,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  testId,
  data,
}: {
  /** The row's author, as the sentence's SUBJECT — `coordinator asked · ts`.
   *
   *  Set by the run frame when it has a name to give and this row opens with a
   *  sentence: the frame's own name line and this sentence are the same fact,
   *  so rendering both spends two lines and two names on one act. The frame
   *  keeps the gutter avatar — that is the run marker — and hands the name down
   *  here. Absent (under an agent filter, where there is no frame at all) the
   *  sentence is the same one minus its first word. */
  stateKey?: string;
  actor?: string;
  /** The sentence. Rendered inside the header's button when `headerAction` is
   *  set, so it must not contain interactive elements of its own. Omitted
   *  where the host already said who wrote the body — a Result review's
   *  feedback under its decision line — and the row is the body alone. */
  header?: ReactNode;
  /** A status chip for the header's far end, rather than another word inside
   *  the sentence. See `TranscriptSentence`'s `trailing`. */
  headerTrailing?: ReactNode;
  /** Opens the surface the header names — a todo, a plan, a memory. Omit and
   *  the header renders inert. */
  headerAction?: () => void;
  headerAriaLabel?: string;
  /** Lets the header's pieces wrap onto a second line on a narrow column. */
  headerWrap?: boolean;
  /** Markdown, rendered through Milkdown at the chat body's 15/24. Omit for an
   *  event that has a sentence but nothing written under it — a validation pass
   *  whose findings live in a drawer, a memory whose description has not loaded
   *  yet. The row then renders the header alone: no clamp, no "Read more", and
   *  no click target, because there is nothing to reveal. */
  body?: string;
  /** Structured content under the prose — a validation's finding lines. A
   *  sibling of the body, so it sits outside the clamp (the measure reads the
   *  body wrapper's first child) and outside the toggle (its own buttons are
   *  ignored by the row click, and a row with no body attaches no click). */
  footer?: ReactNode;
  /** Whether the body is clamped at rest.
   *
   *  `false` for a row that IS the thing the reader came for rather than one
   *  line of the log — the Result the task exists to deliver. It renders whole:
   *  no clamp, no "Read more", and no click-to-toggle, because there is nothing
   *  left to reveal and a card that swallows a click to hide its own point is
   *  worse than a long one. */
  collapsible?: boolean;
  /** Who the body was written FOR, which is what decides how much of it the
   *  transcript shows at rest.
   *
   *  `"reader"` — 3 lines. Writing the reader came here for: a reply, a set of
   *  findings, a summary.
   *
   *  `"agent"` — 2 lines. An instruction addressed to a worker: the reader is
   *  overhearing it, and it is usually the longest thing on screen. Two lines
   *  is still enough to tell one brief from another, and the row opens in full
   *  on click like every other.
   *
   *  Length only — the ink stays t1 either way. A t2 body would sit at the same
   *  tone as the sentence header above it, flattening the row into one grey
   *  block where nothing reads as a header. */
  audience?: "reader" | "agent";
  /** `"inbound"` draws the hairline rule and the line-wide indent that says
   *  this arrived from somewhere else. */
  marker?: "none" | "inbound";
  /** Who WROTE an inbound message. Its avatar colour becomes the marker's rule
   *  and a 6% wash behind the row.
   *
   *  The identity rather than a colour, so the hue is derived from the same
   *  seed `RoleAvatar` paints with and the rule cannot drift from the face
   *  beside it. Absent — a directed message from a person, or a legacy row with
   *  no avatar — both fall back to the neutral hairline on bare paper.
   *
   *  Inbound only, and deliberately: outbound is prose, and prose carries no
   *  colour. */
  markerIdentity?: AgentAvatarIdentity;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  testId?: string;
  /** Extra `data-*` attributes for e2e, since the wrapper is not exposed. */
  data?: Record<string, string>;
}) {
  const [openedByReader, setOpenedByReader] = useTranscriptDisclosure(stateKey);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(openedByReader);
  // An uncollapsible row is a row that is permanently open, so it travels
  // through this one flag: the measure bails, `overflowing` stays false, and
  // with it go the clamp, the "Read more" and the row's click handler.
  const expanded = openedByReader || !collapsible;
  // The toggle exists only where the clamp does. Gated on `collapsible` and
  // not on `overflowing` alone, so a row that is never clamped can never grow
  // a "Read less" — not even from an `overflowing` that an earlier measure, or
  // a Fast Refresh across an edit to this file, left standing.
  const togglable = collapsible && overflowing;

  // Whether the clamp is actually clamping anything. A one-line answer must not
  // grow a "Read more" that expands to the same one line.
  //
  // Measured rather than estimated: Milkdown mounts asynchronously and reflows
  // as images and code blocks settle, so the height at first paint is not the
  // height that matters. The effect bails while expanded, which LATCHES the
  // last collapsed verdict — expanding makes scrollHeight equal clientHeight,
  // and re-measuring there would delete the control that undoes it.
  useEffect(() => {
    if (expanded || body == null) return;
    // The clamp lives on the CHILD, not the wrapper (see
    // `.chat-directed-collapsed > *`), so the wrapper never overflows and
    // measuring it would always say "fits".
    const el = bodyRef.current?.firstElementChild;
    if (!el) return;
    const check = () => {
      setOverflowing(el.scrollHeight - el.clientHeight > 1);
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [expanded, body]);

  const hasBody = body != null && body !== "";

  const toggle = () => {
    setOpenedByReader((p) => !p);
  };

  // The whole row toggles, so the clamped prose does not need a control to be
  // discoverable. Two things must NOT toggle it, though: a click that landed on
  // a link or button inside the prose is that element's, and a click that ends a
  // text selection is a copy — collapsing the paragraph out from under it is the
  // opposite of what was wanted.
  const onRowClick = (e: React.MouseEvent) => {
    if (e.target instanceof Element && e.target.closest("a, button")) return;
    if (window.getSelection()?.toString()) return;
    toggle();
  };

  // The one colour on a transcript row, and it is not a new one: it is the
  // sender's own avatar colour, resolved from the seed `RoleAvatar` paints
  // with. The CSS decides how much of it to use — see `--peer-hue`.
  const peerHue =
    marker === "inbound" && markerIdentity
      ? roleAvatarBackground(roleAvatarSeed(markerIdentity.roleId, markerIdentity.avatarVariant))
      : undefined;

  return (
    <div
      className={cn(
        "chat-directed-row min-w-0",
        marker === "inbound" && "chat-directed-inbound",
        audience === "agent" && "chat-directed-briefing",
        togglable && "is-expandable",
      )}
      style={peerHue ? ({ "--peer-hue": peerHue } as CSSProperties) : undefined}
      data-testid={testId}
      {...data}
      onClick={togglable ? onRowClick : undefined}
    >
      {header != null ? (
        <TranscriptSentence
          actor={actor}
          trailing={headerTrailing}
          onOpen={headerAction}
          ariaLabel={headerAriaLabel}
          wrap={headerWrap}
        >
          {header}
        </TranscriptSentence>
      ) : null}
      {hasBody ? (
        <div className="relative min-w-0">
          <div
            ref={bodyRef}
            className={cn(
              "min-w-0 whitespace-normal text-t1",
              !expanded && "chat-directed-collapsed",
            )}
          >
            <MarkdownView
              value={body}
              projectId={projectId}
              taskId={taskId}
              repoUrl={repoUrl}
              defaultBranch={defaultBranch}
            />
          </div>
          {/* Collapsed, this lands ON the third line behind a short fade rather
            than claiming a fourth — the clamp is a rhythm decision and an extra
            line would undo it. Expanded, it drops back into flow.

            Hidden until the row is hovered (or this is focused): the row itself
            is the trigger, so a permanently visible control would announce a
            second way to do the same thing on every long message. It stays a
            real button rather than becoming decoration, because the row's own
            click handler is a convenience and this is the part a keyboard
            reaches. On touch, which has no hover, it is always shown. */}
          {togglable ? (
            <button
              type="button"
              className={cn(
                // 13px metadata on the chat body's 24px leading,
                // because it sits ON the clamped third line of 15/24 prose.
                "chat-directed-more font-sans text-13 leading-[24px] text-t3 transition-colors hover:text-t1",
                !expanded && "is-inline",
              )}
              aria-expanded={expanded}
              onClick={(e) => {
                e.stopPropagation();
                toggle();
              }}
            >
              {expanded ? "Read less" : "Read more"}
            </button>
          ) : null}
        </div>
      ) : null}
      {footer != null ? <div className="min-w-0">{footer}</div> : null}
    </div>
  );
}
