"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { StartingDetail } from "@/lib/spawn-progress";
import { cn } from "@/lib/utils";
import { humanizeErrorDetail } from "@/lib/agent-error-copy";
import {
  type AgentDisplayState,
  agentStateLabel,
  agentStateMark,
  barClass,
  markAnimation,
  markTone,
} from "@/lib/status-tone";
import type {
  LatestErrorSnapshot,
  WorkingActivitySnapshot,
} from "@/lib/working-activity-from-ui-events";
import type { WireWorkingActivity } from "@/server/runtime/protocol";

// ---------------------------------------------------------------------------
// Agent status labels
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Elapsed time on the current working activity
// ---------------------------------------------------------------------------

/** Below this the counter stays hidden, so fast tool calls don't flicker a number. */
const ELAPSED_VISIBLE_AFTER_MS = 5_000;
/** Past this the timestamp is not plausibly a live activity — clock skew, or a replayed row. */
const ELAPSED_MAX_MS = 24 * 60 * 60 * 1000;

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * How long the current activity has been running, or null when it should not
 * be shown at all.
 *
 * Null covers three cases on purpose: too young to be interesting, negative
 * (the viewer's clock is behind the server's), and implausibly old. All three
 * render nothing rather than a misleading number — this counter exists so a
 * two-minute compaction is distinguishable from a dead agent, and a wrong
 * number would be worse than none.
 */
export function formatActivityElapsed(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < ELAPSED_VISIBLE_AFTER_MS || ms > ELAPSED_MAX_MS) return null;
  return formatDuration(ms);
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${String(totalSeconds)}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${String(totalMinutes)}m ${pad2(totalSeconds % 60)}s`;
  return `${String(Math.floor(totalMinutes / 60))}h ${pad2(totalMinutes % 60)}m`;
}

/** What the counter last computed, and the activity start it was computed for. */
export interface ElapsedTick {
  since: string;
  text: string | null;
}

/**
 * The counter text to render for `since`, given the last tick.
 *
 * A tick belonging to an earlier activity renders nothing. React keeps the
 * component mounted when only the `since` prop changes, and the effect that
 * recomputes runs after the paint, so without this guard a tool call that
 * starts right after a ten-minute compaction would show "10m 00s" for one
 * frame — a number that was never true of the activity beside it.
 */
export function visibleElapsed(tick: ElapsedTick, since: string): string | null {
  return tick.since === since ? tick.text : null;
}

/**
 * Ticking elapsed counter for the activity that started at `since`.
 *
 * The text starts null so the server render and the first client render both
 * emit nothing — there is no `Date.now()` in the render path, so no formatting
 * boundary can land between the two and mismatch on hydration. The effect fills
 * it in immediately after mount and then once a second.
 */
function ActivityElapsed({ since }: { since: string }) {
  const [tick, setTick] = useState<ElapsedTick>({ since, text: null });
  useEffect(() => {
    const startedAt = Date.parse(since);
    const recompute = () => {
      setTick({
        since,
        text: Number.isNaN(startedAt) ? null : formatActivityElapsed(Date.now() - startedAt),
      });
    };
    recompute();
    const timer = setInterval(recompute, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [since]);
  const text = visibleElapsed(tick, since);
  if (text === null) return null;
  return <span className="shrink-0 tabular-nums">{text}</span>;
}

/**
 * Starting time remains anchored to the durable request across reloads. It
 * shows from zero, unlike the working counter: a start is one bounded wait the
 * reader is watching, not a stream of tool calls that would flicker a number.
 */
export function formatStartingElapsed(since: string, now: number): string | null {
  const startedAt = Date.parse(since);
  if (!Number.isFinite(startedAt)) return null;
  return formatDuration(Math.max(0, now - startedAt));
}

function StartingElapsed({ since }: { since: string }) {
  const [tick, setTick] = useState<ElapsedTick>({ since, text: null });
  useEffect(() => {
    const recompute = () => {
      setTick({ since, text: formatStartingElapsed(since, Date.now()) });
    };
    recompute();
    const timer = setInterval(recompute, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [since]);
  const text = visibleElapsed(tick, since);
  return text === null ? null : <span className="shrink-0 tabular-nums">{text}</span>;
}

/**
 * The first row (bar, label, actions) as a fixed 20px box: the actions menu is
 * a 20px icon button, and `align-top` keeps the 16px line's strut from adding
 * a baseline offset on top of it. The chat's attention actions centre their
 * 28px controls on this row by that known height (`task-chat-view.tsx`).
 */
const STATUS_FIRST_ROW_CLASS = "inline-flex h-5 items-center gap-2 whitespace-nowrap align-top";

/**
 * The second row's typography; `min-h-[1lh]` keeps an emptied row one line tall.
 * `contain: inline-size` keeps a long tool command out of the block's intrinsic
 * width, so a flex row sizes the block by its first row (bar, label, actions)
 * and wraps neighbours by that, not by text that truncates anyway.
 */
const STATUS_DETAIL_CLASS =
  "mt-0.5 min-h-[1lh] pl-6 text-[0.65rem] normal-case tracking-normal text-t3/60 [contain:inline-size]";

/**
 * "Retrying at 6:02 AM · 1m 32s" for a spawn retry due at `retryAt`, or null
 * once it is due (or unparseable): a retry already under way has nothing left
 * to count down.
 */
export function formatSpawnRetry(retryAt: string, now: number): string | null {
  const due = Date.parse(retryAt);
  if (!Number.isFinite(due) || due <= now) return null;
  const at = new Date(due).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `Retrying at ${at} · ${formatDuration(due - now)}`;
}

/**
 * Countdown to a scheduled spawn retry, or `fallback` while there is none to
 * show. Computed in the effect only, like the elapsed counters, so the server
 * render and the first client render agree.
 */
function SpawnRetryCountdown({
  retryAt,
  fallback = null,
}: {
  retryAt: string;
  fallback?: React.ReactNode;
}) {
  const [tick, setTick] = useState<ElapsedTick>({ since: retryAt, text: null });
  useEffect(() => {
    const recompute = () => {
      setTick({ since: retryAt, text: formatSpawnRetry(retryAt, Date.now()) });
    };
    recompute();
    const timer = setInterval(recompute, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [retryAt]);
  const text = visibleElapsed(tick, retryAt);
  if (text === null) return fallback;
  return (
    <span
      className="min-w-0 truncate whitespace-nowrap tabular-nums"
      data-testid="spawn-retry"
      data-retry-at={retryAt}
    >
      {text}
    </span>
  );
}

/**
 * Holds the second row's height when there is nothing to say, so the block is
 * two rows tall in every state and the transcript above never shifts.
 */
export function StatusLinePlaceholderRow() {
  return (
    <p className={STATUS_DETAIL_CLASS} aria-hidden data-testid="status-line-placeholder">
      &nbsp;
    </p>
  );
}

/**
 * The status line while a task visit is still syncing: an amber pulsing bar
 * and "Syncing", with the parts still outstanding on the second row. The row
 * names the first `TASK_SYNC_SHOWN_PARTS` and folds the rest into "N more", so
 * it stays one short line. `pendingPaths` and
 * `conversationPending` are exposed as attributes for tests to tell which work
 * is still out.
 *
 * Returns the same root and first-row element types as `buildAgentStatusLine`
 * and places `actions` at the same index, so swapping one line for the other
 * keeps the action subtree (an open preview or dialog) mounted.
 */
export function buildTaskSyncStatusLine({
  actions,
  parts,
  pendingPaths,
  conversationPending,
}: {
  /** The agent controls the status line it stands in for would carry. */
  actions?: React.ReactNode;
  parts: readonly string[];
  pendingPaths: string;
  conversationPending: boolean;
}): React.ReactElement {
  return (
    <div
      data-testid="task-sync-status"
      data-pending-paths={pendingPaths}
      data-conversation-pending={conversationPending ? "true" : "false"}
      className="min-w-0 max-w-[min(100%,56rem)] font-mono text-xs tracking-widest uppercase text-t3"
    >
      <span className={STATUS_FIRST_ROW_CLASS}>
        <span className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center">
          <span className="sync-bar pulse-soft inline-block h-0.5 w-4 rounded-full" aria-hidden />
        </span>
        <span key="sync" role="status" className="text-attention">
          Syncing
        </span>
        {actions}
      </span>
      <p className={STATUS_DETAIL_CLASS}>{parts.length > 0 ? syncPartsText(parts) : "\u00a0"}</p>
    </div>
  );
}

/** How many pending parts the Syncing line names before folding the rest into "N more". */
const TASK_SYNC_SHOWN_PARTS = 2;

function syncPartsText(parts: readonly string[]): string {
  if (parts.length <= TASK_SYNC_SHOWN_PARTS) return parts.join(" · ");
  const more = `${String(parts.length - TASK_SYNC_SHOWN_PARTS)} more`;
  return [...parts.slice(0, TASK_SYNC_SHOWN_PARTS), more].join(" · ");
}

/** The first row draws its state or command label without a trailing ellipsis. */
const withoutEllipsis = (text: string) => text.replace(/…$/, "");

// ---------------------------------------------------------------------------
// The stub row
// ---------------------------------------------------------------------------

/**
 * What the second row says when the agent is working and nothing has told us
 * what it is doing.
 *
 * That is most of a turn, not an edge case. Over a measured live session a tool
 * call was actually outstanding for 14 seconds out of 530 seconds of turn time
 * — the rest is the model thinking and streaming, and an adapter that reports
 * only what the provider gave it has nothing to name for all of it. So the row
 * is here to hold the block's height and give the elapsed counter somewhere to
 * live, and the words may as well be ours.
 */
export const STUB_WORKING_WORDS = [
  "Unclouding…",
  "Unciphering…",
  "Uncrusting…",
  "Uncertaining…",
  "Uncommitting…",
  "Unconcurrenting…",
  "Uncucumbering…",
  "Uncobwebbing…",
  "Uncorkscrewing…",
  "Uncrating…",
  "Uncurling…",
  "Unclamping…",
] as const;

/**
 * Pick a stub word for the stretch that began at `since`.
 *
 * Hashed, never random: this renders on the server and hydrates on the client,
 * so a `Math.random()` word would mismatch across that boundary. Keying it to
 * the timestamp also holds one word steady for the whole silent stretch instead
 * of shuffling under the reader every second.
 */
export function stubWorkingLabel(since?: string | null): string {
  let hash = 0;
  for (const ch of since ?? "") {
    hash = (hash * 31 + ch.charCodeAt(0)) % 0xffffffff;
  }
  return STUB_WORKING_WORDS[hash % STUB_WORKING_WORDS.length] ?? STUB_WORKING_WORDS[0];
}

// ---------------------------------------------------------------------------
// Holding a retracted tool label
// ---------------------------------------------------------------------------

/**
 * How long a retracted tool, MCP or subagent label stays on the detail row
 * after the call finishes. The Claude adapter retracts each call the moment
 * its result lands, and a run of quick sequential calls would otherwise flip
 * the row between the tool and the stub word every second.
 */
export const WORKING_ACTIVITY_HOLD_MS = 3_000;

/** What the hold tracker saw on the previous render. */
export interface HoldTracker {
  agentId: number | null;
  /** `held.key` of the snapshot, the id of the retracting event. */
  key: string | null;
  /** Id of the newest event in the stream. */
  tailId: string | null;
  /** Caught up with the task's history and connected. */
  settled: boolean;
}

/**
 * Whether a retraction just arrived live and should hold its label.
 *
 * `events` fills asynchronously (cache restore, journal merge, catch-up
 * batches), so a new key alone does not prove a live retraction. A hold starts
 * only when the chat was settled on both observations, the agent is unchanged
 * and the retraction was appended past the previous tail. Every other change,
 * including mount, catch-up, merges of older history and agent switches,
 * re-baselines silently.
 *
 * Accepted bound: a tail append while settled counts as live, which includes
 * replay after a reconnect and a resumed replay that runs after a stale-low
 * persisted target is reached. Such a hold still ends after
 * `WORKING_ACTIVITY_HOLD_MS`.
 */
export function nextHoldTracker(
  prev: HoldTracker | null,
  obs: HoldTracker,
): { tracker: HoldTracker; startHold: boolean } {
  const startHold =
    prev != null &&
    prev.settled &&
    obs.settled &&
    prev.agentId === obs.agentId &&
    obs.key != null &&
    obs.key !== prev.key &&
    obs.key > (prev.tailId ?? "");
  return { tracker: obs, startHold };
}

/** The activity and anchor the status line renders. */
export interface DisplayedWorkingActivity {
  activity: WireWorkingActivity | null;
  since: string;
  /** True while `activity` is a retracted label held past its call. */
  held: boolean;
}

/**
 * The working activity to render, given which retraction (if any) is being
 * held. The anchor is the retracted tool's start through the hold and the stub
 * after it, so the counter and the stub word stay put until a new activity
 * arrives.
 */
export function displayedWorkingActivity(
  snapshot: WorkingActivitySnapshot | null,
  holdingKey: string | null,
): DisplayedWorkingActivity | null {
  if (!snapshot) return null;
  const held = snapshot.held;
  const since = held?.since ?? snapshot.since;
  if (held && holdingKey != null && held.key === holdingKey) {
    return { activity: held.activity, since, held: true };
  }
  return { activity: snapshot.activity, since, held: false };
}

/**
 * Hold a live-retracted label for `WORKING_ACTIVITY_HOLD_MS`.
 *
 * The tracker runs in a layout effect so a retraction never paints the stub for
 * a frame before the hold applies. Expiry is a plain timer, with no
 * comparison between the viewer's clock and server timestamps.
 */
export function useDisplayedWorkingActivity(
  snapshot: WorkingActivitySnapshot | null,
  obs: { agentId: number | null; tailId: string | null; settled: boolean },
): DisplayedWorkingActivity | null {
  const key = snapshot?.held?.key ?? null;
  const { agentId, tailId, settled } = obs;
  const tracker = useRef<HoldTracker | null>(null);
  const [holding, setHolding] = useState<string | null>(null);

  useLayoutEffect(() => {
    const prev = tracker.current;
    const next = nextHoldTracker(prev, { agentId, key, tailId, settled });
    tracker.current = next.tracker;
    if (next.startHold) setHolding(key);
    else if (prev && prev.agentId !== agentId) setHolding(null);
  }, [agentId, key, tailId, settled]);

  useEffect(() => {
    if (holding == null) return;
    const timer = setTimeout(() => {
      setHolding((current) => (current === holding ? null : current));
    }, WORKING_ACTIVITY_HOLD_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [holding]);

  return displayedWorkingActivity(snapshot, holding);
}

// ---------------------------------------------------------------------------
// buildAgentStatusLine
// ---------------------------------------------------------------------------

/**
 * The status block for a chat transcript: always two rows, the second blank
 * when the state has nothing to add.
 *
 * `actions` is whatever the caller wants beside the label — the dev-server and
 * Playwright chips, and the per-agent actions menu. The tone bar is inert: every
 * action, Interrupt included, lives in that menu, so there is exactly one place
 * to look for one.
 */
export function buildAgentStatusLine(
  state: AgentDisplayState | null,
  workingDetail: string | null,
  actions?: React.ReactNode,
  errorDetail?: LatestErrorSnapshot | null,
  /**
   * When the working state started (`WorkingActivitySnapshot.since`). Drives
   * the elapsed counter beside the detail — and beside the stub row, which is
   * the whole reason it is no longer gated on there being a detail. Omit it and
   * no counter renders.
   */
  workingSince?: string | null,
  /**
   * Label of the agent command in flight ("Starting…", "Stopping…"). It names
   * what the agent is about to become, so it replaces the state label. The
   * actions menu beside it shows only a spinner.
   */
  commandLabel?: string | null,
  startingDetail?: StartingDetail,
  /**
   * When the agent's failed spawn is retried automatically
   * (`latestSpawnRetryFromUiEvents`). Counts down after the error, or in place
   * of the spawn phase while the agent reads as starting.
   */
  spawnRetryAt?: string | null,
  /** The working detail is a retracted label held past its call. */
  workingHeld?: boolean,
): React.ReactNode {
  if (!state) return undefined;
  const label = agentStateLabel(state);
  const mark = agentStateMark(state);
  // Red is for a process that broke, not for one that simply isn't there:
  // "Not running" and "Agent exited" are absences, and tinting them like a
  // crash was the last place the bar disagreed with the agent's own dot.
  //
  // The same flag gates the cause below, because there is only one question
  // here: did this agent error? An error detail on a non-error state could only
  // be a stale cause scanned back past a socket drop, and a clean exit has no
  // cause to show at all.
  const isError = mark === "red";

  // The bar is the status line's dot: same mark, same tone, same animation.
  const barColor = barClass(markTone(mark) ?? "inactive", markAnimation(mark) !== "none");
  const humanizedError = errorDetail
    ? humanizeErrorDetail(errorDetail.detail, undefined, errorDetail.providerMessage)
    : null;
  const detailClass = STATUS_DETAIL_CLASS;
  const startingText = startingDetail?.waitingForToolchains
    ? "Waiting for runtime toolchains"
    : startingDetail?.text;
  const startingPhase =
    startingText || startingDetail?.since ? (
      <>
        {startingText ? (
          <span className="min-w-0 truncate whitespace-nowrap">{startingText}</span>
        ) : null}
        {startingDetail?.since ? <StartingElapsed since={startingDetail.since} /> : null}
      </>
    ) : null;

  return (
    <div
      data-testid="agent-status-line"
      className={cn(
        "min-w-0 max-w-[min(100%,56rem)] font-mono text-xs tracking-widest uppercase",
        isError ? "text-destructive/70" : "text-t3",
      )}
    >
      <span className={STATUS_FIRST_ROW_CLASS}>
        <span className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center">
          <span className={cn("inline-block h-0.5 w-4 rounded-full", barColor)} aria-hidden />
        </span>
        {/* A pending command is a status message: the live region announces
            it without focus. A distinct key mounts it fresh each time. */}
        {commandLabel ? (
          <span key="command" role="status">
            {withoutEllipsis(commandLabel)}
          </span>
        ) : (
          <span key="state" role="status">
            {withoutEllipsis(label)}
          </span>
        )}
        {/* Shown on an errored agent too, unlike the icon row this replaces.
            Errored is precisely when Start and the terminal are wanted, and one
            quiet `⋯` no longer competes with the explanation below. */}
        {actions}
      </span>
      {isError && (humanizedError || spawnRetryAt) ? (
        <p className={cn(detailClass, spawnRetryAt && "flex items-baseline gap-1.5")}>
          {humanizedError ? <span className="min-w-0">{humanizedError}</span> : null}
          {spawnRetryAt ? <SpawnRetryCountdown retryAt={spawnRetryAt} /> : null}
        </p>
      ) : state === "starting" &&
        (!commandLabel || commandLabel === label) &&
        (startingPhase || spawnRetryAt) ? (
        // The spawn phase and its counter take the row the working detail
        // uses, so the first row holds one word from Starting through Working.
        // A scheduled retry replaces the phase until it is due.
        <p className={cn(detailClass, "flex items-baseline gap-1.5")} data-testid="starting-detail">
          {spawnRetryAt ? (
            <SpawnRetryCountdown retryAt={spawnRetryAt} fallback={startingPhase} />
          ) : (
            startingPhase
          )}
        </p>
      ) : state === "working" ? (
        // Always present while working, even with nothing to name. The block
        // used to collapse to one row the moment the provider went quiet, which
        // is most of a turn — so it jumped between one and two rows all the way
        // through, and the elapsed counter had nowhere to live in between.
        //
        // Two rows in one line: the detail truncates, the counter never does.
        // A tool command is long enough to push a 4-character duration off the
        // end, and the duration is the half that says whether anything is
        // still happening.
        <p
          className={cn(detailClass, "flex items-baseline gap-1.5")}
          data-testid="working-detail"
          data-held={workingHeld ? "true" : undefined}
        >
          <span className="min-w-0 truncate whitespace-nowrap" title={workingDetail ?? undefined}>
            {workingDetail ?? stubWorkingLabel(workingSince)}
          </span>
          {workingSince ? <ActivityElapsed since={workingSince} /> : null}
        </p>
      ) : (
        <StatusLinePlaceholderRow />
      )}
    </div>
  );
}
