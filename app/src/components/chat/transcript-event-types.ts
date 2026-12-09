import { isGoalReturnToWorkEvent, type ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { userActBody } from "@/lib/user-act-body";

/**
 * Event narrowings shared by the rows and by their consumers outside the
 * transcript (the subagent drawer, the validation drawer).
 *
 * Here rather than in `chat-transcript.tsx` so a row module never has to import
 * from the container it is rendered by — the cycle typechecks (both sides are
 * `import type`, which erases) but it is exactly the kind of thing that stops
 * erasing the moment someone needs a value.
 */
export type SubagentTranscriptEvent = Extract<ChatTranscriptEvent, { kind: "subagent" }>;
export type ValidationTranscriptEvent = Extract<ChatTranscriptEvent, { kind: "validation" }>;
export type ResultTranscriptEvent = Extract<ChatTranscriptEvent, { kind: "result" }>;

/**
 * Kinds that render WRITING — a body of prose in the reading column — as
 * opposed to one quiet metadata line.
 *
 * The transcript spaces the two differently: a metadata row is pulled 7px into
 * the block above it (`compact` in `ChatTranscript`), which is the tight rhythm
 * a run of them wants and completely wrong for a paragraph.
 *
 * The list lives here so that moving a kind onto `TranscriptProseRow` moves its
 * spacing with it. Inline at the call site, a kind can render prose while still
 * taking the metadata pull, and the symptom is two rule-bearing blocks sitting
 * at different heights with everything between them dragged along.
 *
 * `satisfies` over the event union: a kind renamed out from under this fails to
 * compile rather than silently falling into the metadata rhythm.
 */
export const PROSE_TRANSCRIPT_KINDS = [
  "user",
  "agent",
  "delta",
  "directed",
  "validation",
  "result",
  "task-summary",
  "goal-findings",
  "child-transition",
] as const satisfies readonly ChatTranscriptEvent["kind"][];

/**
 * Kinds that render prose for SOME rows and a metadata line for others, with the
 * predicate that decides.
 *
 * `user-act` is one: a plan rejection or a comment batch carrying what the
 * person wrote is a bubble, and an approval — where nobody wrote anything — is
 * one quiet row. Both are the same kind, so the choice cannot be made by kind
 * alone. Hence the whole predicate takes the EVENT: a bubble that inherited the
 * metadata rhythm gets pulled 7px into the block above it. `userActBody` is the
 * same function the row renders, so the two cannot disagree.
 */
const CONDITIONAL_PROSE: {
  [K in ChatTranscriptEvent["kind"]]?: (ev: Extract<ChatTranscriptEvent, { kind: K }>) => boolean;
} = {
  "user-act": (ev) => userActBody(ev) != null,
  // Every other tool call is one quiet line. A Result change request carries a
  // brief, and a paragraph that inherited the metadata rhythm is
  // pulled 7px into whatever sits above it.
  tool: isGoalReturnToWorkEvent,
};

export function rendersProse(ev: ChatTranscriptEvent): boolean {
  const conditional = CONDITIONAL_PROSE[ev.kind] as
    | ((e: ChatTranscriptEvent) => boolean)
    | undefined;
  if (conditional) return conditional(ev);
  return (PROSE_TRANSCRIPT_KINDS as readonly string[]).includes(ev.kind);
}

/**
 * The unc member behind a right-aligned bubble that is not a plain `user` turn.
 *
 * A person answering `ask_user` arrives as a `directed` row — not `user`, not
 * and a plan verdict or comment batch carrying what they
 * wrote arrives as `user-act`. Both wear the same bubble as their own Slack message twelve
 * pixels above, so both have to resolve to the same face. Skip one and the
 * 1.75rem track is reserved beside it and left empty.
 *
 * Three places in `chat-transcript.tsx` read this: the author set deciding
 * whether the avatar column renders at all, `timeBelowAvatar`, and the avatar
 * cell itself. It lives here so a row module can reach it without importing
 * the container.
 *
 * Only a resolvable HUMAN sender qualifies: an agent-sent directed row is an
 * agent's act and belongs to the run frame's avatar on the left.
 *
 * `user-act` gates on `rendersProse(ev)`. An approval, or a legacy
 * row that stored only a comment count, is the same kind as a rejection carrying
 * feedback, but renders one quiet metadata line with no bubble under it — a face
 * beside those attributes a paragraph nobody wrote.
 * A control-plane verdict never reaches here at all: an empty `userId` maps to
 * `rail` in `chat-transcript-events.ts`.
 */
export function humanBubbleAuthorId(ev: ChatTranscriptEvent): string | null {
  if (ev.kind === "directed") return ev.senderUserId ?? null;
  if (ev.kind === "user-act") return rendersProse(ev) ? ev.userId : null;
  return null;
}

/**
 * Kinds whose row OPENS with a past-tense sentence about its own author.
 *
 * The run frame folds its name line into that sentence as the subject.
 *
 * For these the run frame's name line says exactly what the sentence is about
 * to say: `coordinator` on one line, `asked ⬤ ts` on the next — two lines, two
 * names and two avatar sizes for one act. The frame drops its name line for
 * these and hands the author down as the sentence's subject instead, so the row
 * reads `coordinator asked ⬤ ts`.
 *
 * The gutter avatar is NOT dropped: it is the run marker, and it is what makes
 * a stretch of rows scannable by author. What goes is the duplicated name.
 *
 * A side effect worth having: under an agent filter there is no frame and no
 * author, so the filtered view renders the identical sentence minus its first
 * word. The two views finally share a shape.
 *
 * Everything else keeps the name line — a plain agent bubble has no sentence
 * for a subject to lead, so folding the name into it would delete the
 * attribution outright.
 *
 * `goal-findings` looks like it belongs here and does not: its author is a goal
 * on another task, the event carries no `agentId`, and there is consequently no
 * frame name to fold. Its sentence names the goal itself.
 */
export const SENTENCE_TRANSCRIPT_KINDS = [
  "directed",
  "validation",
  // `coordinator submitted a Result for review · ts` — the card opens with a
  // sentence about its author, so the run frame folds its name line in.
  "result",
  // `coordinator posted to Slack · #eng`. Its own byline used to sit directly
  // under the frame's name line, spending two lines and two names on one act.
] as const satisfies readonly ChatTranscriptEvent["kind"][];

/**
 * The sentence counterpart of `CONDITIONAL_PROSE`, and it exists for the same
 * reason: `tool` is a kind whose rows are metadata lines with one exception.
 *
 * The two tables have to agree row for row. A row that opens with a sentence
 * while the frame still prints its name line reads `coordinator` over
 * `sent a task back to work` — one act, two names, which is precisely what the
 * fold was built to stop.
 */
const CONDITIONAL_SENTENCE: {
  [K in ChatTranscriptEvent["kind"]]?: (ev: Extract<ChatTranscriptEvent, { kind: K }>) => boolean;
} = {
  tool: isGoalReturnToWorkEvent,
};

export function opensWithSentence(ev: ChatTranscriptEvent): boolean {
  const conditional = CONDITIONAL_SENTENCE[ev.kind] as
    | ((e: ChatTranscriptEvent) => boolean)
    | undefined;
  if (conditional) return conditional(ev);
  return (SENTENCE_TRANSCRIPT_KINDS as readonly string[]).includes(ev.kind);
}
