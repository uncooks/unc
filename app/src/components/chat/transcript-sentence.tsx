"use client";

import Link from "next/link";
import { linkPrefetch } from "@/lib/link-prefetch";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * The past-tense sentence a transcript row opens with — `coordinator asked ⬤`.
 *
 * Shared because the same opening line sits above two different bodies: clamped
 * prose in `TranscriptProseRow`, and a user bubble on a person's answer to an
 * `ask_user` question. Both must agree on type, ink, spacing and what a click
 * does.
 *
 * `stopPropagation` is not incidental: the prose row toggles on any click in it,
 * so the sentence has to claim its own before the row expands underneath.
 */
export function TranscriptSentence({
  actor,
  children,
  trailing,
  onOpen,
  href,
  ariaLabel,
  wrap = false,
  className,
}: {
  /** The row's author, as the sentence's SUBJECT, when the run frame has handed
   *  its name line down rather than spending a line of its own on it. */
  actor?: string;
  /** The phrase itself. Rendered inside a button when `onOpen` is set, so it
   *  must not contain interactive elements of its own. */
  children: ReactNode;
  /** A status the sentence reports rather than says — a chip, parked at the
   *  line's far END.
   *
   *  A sibling of the phrase and not part of it: the phrase is `w-fit` so that
   *  its hit area is the words, which leaves nothing for `ml-auto` to push
   *  against inside it. Outside, the chip also stops being swallowed by the
   *  header's button, which is right — a chip is a label, never a control. */
  trailing?: ReactNode;
  /** Opens the surface the sentence names — a todo, a plan, a memory. Omit and
   *  the sentence renders inert rather than as a control that does nothing. */
  onOpen?: () => void;
  /** Same job as `onOpen` for a surface reached by URL rather than by a
   *  context — the plan drawer's `?planId=`. A real link, so it keeps
   *  middle-click and copy-link, which a button silently drops. `onOpen` wins
   *  if both are somehow passed. */
  href?: string;
  ariaLabel?: string;
  /** Wrap the phrase's pieces instead of holding them on one line. For a
   *  phrase made of several shrink-0 parts that together outgrow a phone
   *  column; without it the overflow lands in the timestamp gutter. */
  wrap?: boolean;
  className?: string;
}) {
  // `w-fit` keeps the hit area the phrase rather than the whole column, so the
  // row still reads as prose with a link in its header rather than as a control
  // The row that opens another surface is itself the trigger.
  const base = cn(
    "flex min-w-0 w-fit max-w-full items-center gap-1.5 font-sans text-13 leading-[18px] text-t2",
    wrap && "flex-wrap gap-y-0.5",
  );

  // One ink tier and one weight step above the verb that follows it — enough to
  // read as the actor rather than as another word in the phrase, without the
  // 12/600 of the name line it replaces, which at 13px inside a sentence would
  // read as a heading.
  const subject =
    actor != null ? <span className="shrink-0 font-medium text-t1">{actor}</span> : null;

  const phrase = onOpen ? (
    <button
      type="button"
      className={cn(base, "transition-colors hover:text-t1")}
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
      aria-label={ariaLabel}
    >
      {subject}
      {children}
    </button>
  ) : href ? (
    <Link
      href={href}
      prefetch={linkPrefetch(href)}
      className={cn(base, "transition-colors hover:text-t1")}
      onClick={(e) => {
        e.stopPropagation();
      }}
      aria-label={ariaLabel}
    >
      {subject}
      {children}
    </Link>
  ) : (
    <div className={base}>
      {subject}
      {children}
    </div>
  );

  return (
    <div className={cn("flex min-w-0 items-center gap-2", className)}>
      {phrase}
      {trailing != null ? <span className="ml-auto shrink-0">{trailing}</span> : null}
    </div>
  );
}
