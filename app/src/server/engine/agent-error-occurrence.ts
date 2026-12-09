import { fenceRestartLoopInTransaction } from "@/server/engine/restart-loop-fence";
import {
  asRetryReason,
  LAST_ERROR_MESSAGE_MAX,
  LAST_ERROR_PROVIDER_CODE_MAX,
  normalizeErrorKind,
  truncateByCodePoint,
  type AgentErrorKind,
  type AgentRetryReason,
} from "@/lib/agent-error-kind";
import {
  AGENT_ERROR_POLICY,
  PROVIDER_RETRY_MAX_ATTEMPTS,
  retryDelayMs,
} from "@/lib/agent-error-policy";
import { and, desc, eq, gte } from "drizzle-orm";
import { events, agents } from "@/server/db/schema";
import { armCoordinatorNoRecoveryFailure } from "@/server/engine/coordinator-exhaustion";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { armAgentAttentionNotice } from "@/server/integrations/outbound/agent-attention";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import type { Tx } from "@/server/task-state/tx";

/**
 * The rules one reported provider error applies to its agent row, shared by
 * the live `AgentStateChanged(errored)` handler and reconnect reconciliation
 * of an errored `ActiveAgents` entry, so a kind that changed while the socket
 * was down arms exactly what the live frame would have.
 */

type AgentRow = typeof agents.$inferSelect;

/**
 * Window after a spawn during which a runtime-reported `quota_exceeded` is
 * treated as a stale replay of the pre-restart quota line (the resumed CLI
 * repaints the old transcript) and suppressed.
 *
 * Only a report the runtime read off the SCREEN can be that replay, and the
 * runtime says which ones those are: its screen classifier is the one producer
 * that leaves `providerCode` unset (see `isReplayableQuotaReport`).
 */
export const RESUME_WARMUP_QUOTA_GRACE_MS = 90 * 1000;

/** An errored state frame's `state` as stored on its transcript event. */
type WireAgentState = WireAgentError & { newState?: string };

/** The error fields an errored state frame or snapshot entry carries. */
export interface WireAgentError {
  errorType: string;
  quotaResetTime?: string;
  providerCode?: string;
  errorMessage?: string;
}

/** The three `agents.last_error_*` detail columns. */
export interface AgentErrorDetail {
  lastErrorKind: AgentErrorKind | null;
  lastErrorProviderCode: string | null;
  lastErrorMessage: string | null;
}

/** One reported error, normalized for the row. */
export interface ReportedAgentError {
  kind: AgentErrorKind;
  detail: AgentErrorDetail & { lastErrorKind: AgentErrorKind };
  /** The parseable reset time of a `quota_exceeded` report, else null. */
  quotaResetAt: Date | null;
  /**
   * A `quota_exceeded` the runtime read off the screen (no provider code):
   * the one report a resumed Claude session can repaint from history. A cap
   * learned from the CLI's own rate-limit modal or the session log carries
   * `"quota_live"`, and codex/opencode carry the provider's own code.
   */
  replayableQuota: boolean;
}

/**
 * The classified provider detail. `agents.error_type` deliberately keeps
 * carrying its old value forward (it is control-plane-only, holding
 * `nudge_loop` / `execution_repo_invalidated` and nothing else), so these
 * three columns are where a runtime-reported error becomes readable from the
 * row instead of only from the event feed.
 *
 * Truncation is by CODE POINT: `String.prototype.slice` counts UTF-16 units
 * and would cut an astral character in half, leaving a lone surrogate that
 * survives JSON and breaks every later equality check. The runtime already
 * caps at the same widths, so this normally does nothing.
 */
export function reportedAgentError(wire: WireAgentError): ReportedAgentError {
  const kind = normalizeErrorKind(wire.errorType);
  let quotaResetAt: Date | null = null;
  if (wire.errorType === "quota_exceeded" && wire.quotaResetTime) {
    const resetAt = new Date(wire.quotaResetTime);
    if (!Number.isNaN(resetAt.getTime())) quotaResetAt = resetAt;
  }
  return {
    kind,
    detail: {
      lastErrorKind: kind,
      lastErrorProviderCode:
        wire.providerCode === undefined
          ? null
          : truncateByCodePoint(wire.providerCode, LAST_ERROR_PROVIDER_CODE_MAX),
      lastErrorMessage:
        wire.errorMessage === undefined
          ? null
          : truncateByCodePoint(wire.errorMessage, LAST_ERROR_MESSAGE_MAX),
    },
    quotaResetAt,
    replayableQuota: wire.errorType === "quota_exceeded" && wire.providerCode === undefined,
  };
}

/**
 * Whether a screen-read quota report lands inside the resume warm-up window
 * of the agent's latest spawn, where it is a repaint rather than a new error.
 */
export function isResumeWarmupQuotaReplay(
  reported: ReportedAgentError,
  lastSpawnAt: Date | null,
  now: Date,
): boolean {
  return (
    reported.replayableQuota &&
    lastSpawnAt !== null &&
    now.getTime() - lastSpawnAt.getTime() < RESUME_WARMUP_QUOTA_GRACE_MS
  );
}

/**
 * Whether a quota report describes the cap this process's transcript already
 * shows.
 *
 * One cap reaches the control plane in parts: the screen gives the reset but
 * no provider code, the rate-limit modal gives `quota_live` but no reset, and
 * the session log gives both. The runtime publishes each part it learns,
 * because only the control plane knows which earlier report it kept (the
 * resume warm-up drops a code-less one). A report whose reset agrees with the
 * shown cap's, or where either is unknown, completes that cap's evidence and
 * is not a second error to show; a different reset is a different cap.
 *
 * Whether a cap is shown is read from this process's latest
 * `AgentStateChanged` transcript event, because a reconnect snapshot can
 * project an error onto the row without one. The shown cap's reset is that
 * event's, or, when the event had none, the quota resume time the row has
 * learned for it since.
 */
export async function confirmsKeptQuotaReport(
  tx: Tx,
  agent: Pick<
    AgentRow,
    "id" | "state" | "lastErrorKind" | "lastSpawnAt" | "retryNotBefore" | "retryReason"
  >,
  reported: ReportedAgentError | null,
): Promise<boolean> {
  if (
    reported?.kind !== "quota_exceeded" ||
    agent.state !== "errored" ||
    normalizeErrorKind(agent.lastErrorKind) !== "quota_exceeded"
  ) {
    return false;
  }
  const [latest] = await tx
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.agentId, agent.id),
        eq(events.eventType, "AgentStateChanged"),
        agent.lastSpawnAt === null ? undefined : gte(events.createdAt, agent.lastSpawnAt),
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(1);
  const shown = (latest?.payload as { state?: WireAgentState } | undefined)?.state;
  if (shown?.newState !== "errored" || shown.errorType !== "quota_exceeded") {
    return false;
  }
  const eventReset = shown.quotaResetTime ? new Date(shown.quotaResetTime) : null;
  const shownReset =
    eventReset !== null && !Number.isNaN(eventReset.getTime())
      ? eventReset
      : agent.retryReason === "quota_exceeded"
        ? agent.retryNotBefore
        : null;
  return (
    shownReset === null ||
    reported.quotaResetAt === null ||
    shownReset.getTime() === reported.quotaResetAt.getTime()
  );
}

/**
 * A NEW error occurrence rather than a repaint of the one already on the row.
 *
 * An occurrence gate, deliberately not a bare `errored` state edge. The
 * runtime re-emits when the classification improves, and codex has three
 * separate error paths for a single turn: a weak first frame (`unknown`)
 * followed by one carrying `serverOverloaded` would, under a state edge,
 * update `last_error_kind` and arm nothing, leaving the row errored with no
 * marker and nothing to resume it. Keying on the kind instead means an
 * identical reconnect or replay report is still suppressed (same kind), while
 * an upgrade can arm one retry. The provider retry streak bounds flapping.
 */
export function isNewErrorOccurrence(
  agent: Pick<AgentRow, "state" | "lastErrorKind">,
  reported: ReportedAgentError | null,
): boolean {
  return (
    reported !== null &&
    (agent.state !== "errored" || reported.kind !== normalizeErrorKind(agent.lastErrorKind))
  );
}

/**
 * Whether a report repeats the error occurrence the row already recorded, so it
 * adds no transcript row.
 *
 * The runtime sends an unchanged error again to carry a delivery id (the
 * control plane settles the delivery on that frame), and a reconnect snapshot
 * reports the error the process still holds. Neither is a new error.
 *
 * The row holds an occurrence while it is `errored`, and while a disconnect
 * has parked it `unknown`: parking keeps the error columns, and only a live
 * `working` or `idle` clears them. The report must come from the same process
 * and, when it names one, the same turn — the same error answering a later
 * prompt is a new occurrence. The row's turn is the observed one, or once
 * parking has cleared that, `turnEpoch`, the last turn the row recorded.
 *
 * A quota cap's identity includes its reset, so `confirmsKeptQuotaReport`
 * decides quota reports.
 */
export function repeatsRecordedError(
  agent: Pick<
    AgentRow,
    | "state"
    | "lastErrorKind"
    | "lastErrorProviderCode"
    | "runtimeObservedSpawnIncarnationId"
    | "runtimeObservedTurnEpoch"
    | "turnEpoch"
  >,
  reported: ReportedAgentError,
  source: { spawnIncarnationId: string | null; turnEpoch: number | null },
): boolean {
  return (
    reported.kind !== "quota_exceeded" &&
    (agent.state === "errored" || agent.state === "unknown") &&
    agent.lastErrorKind !== null &&
    normalizeErrorKind(agent.lastErrorKind) === reported.kind &&
    agent.lastErrorProviderCode === reported.detail.lastErrorProviderCode &&
    source.spawnIncarnationId !== null &&
    agent.runtimeObservedSpawnIncarnationId === source.spawnIncarnationId &&
    (source.turnEpoch === null ||
      (agent.runtimeObservedTurnEpoch ?? agent.turnEpoch) === source.turnEpoch)
  );
}

type QuotaHistory = Pick<AgentRow, "state" | "lastErrorAt" | "lastErrorKind" | "retryReason">;

function holdsQuotaCap(agent: QuotaHistory): boolean {
  return (
    agent.lastErrorKind === "quota_exceeded" &&
    (agent.state === "errored" ||
      (agent.state === "unknown" &&
        (agent.lastErrorAt !== null || agent.retryReason === "quota_exceeded")))
  );
}

/**
 * The three recovery columns one reported error leaves on the agent row.
 *
 * `retryNotBefore` doubles as the committed recovery decision the Slack arm
 * reads: an instant means something is scheduled, null means nothing is,
 * whether because the provider retry streak is exhausted, because the policy arms
 * nothing, or because a quota wall came with no reset time. One value, so the
 * notice and the row cannot disagree about what was decided.
 */
export interface ArmedAgentRetry {
  retryNotBefore: Date | null;
  retryReason: AgentRetryReason | null;
  restartAttempts: number;
}

/**
 * What this report leaves in the three recovery columns.
 *
 * **A total replacement, never an addition.** Every new occurrence writes both
 * retry columns unconditionally, to a value or to NULL. Otherwise an
 * `overloaded` arms a thirty-second retry, the still-errored row is upgraded
 * to `auth_failure`, and the stale marker outlives the policy that set it: the
 * scheduler resumes an error whose policy forbids retry, and the health
 * derivation sees a non-null marker and reports the task healthy forever.
 *
 * The provider retry streak is capped at one retry per backoff slot, separately
 * from the lifetime automatic-start count. Only a completed turn or a user reset
 * resets the streak. Reaching `working` is the retry starting, not the recovery
 * finishing.
 */
export function armRetryForError(
  agent: Pick<
    AgentRow,
    "state" | "lastErrorAt" | "lastErrorKind" | "retryNotBefore" | "retryReason" | "restartAttempts"
  >,
  reported: ReportedAgentError | null,
  at: Date,
): ArmedAgentRetry {
  const carried = {
    retryNotBefore: agent.retryNotBefore,
    retryReason: agent.retryReason,
    restartAttempts: agent.restartAttempts,
  };
  if (reported === null) return carried;
  const { kind, quotaResetAt } = reported;
  if (
    !isNewErrorOccurrence(agent, reported) ||
    (kind === "quota_exceeded" && holdsQuotaCap(agent))
  ) {
    // Same occurrence, but this report knows the reset time and the row does
    // not. Fill it in.
    //
    // A quota halt can be reported before its reset time is known — the CLI's
    // rate-limit modal proves the cap without naming the window, and the
    // session log names it a moment later. The occurrence gate is right to
    // refuse a second arming for one error, but refusing the reset time too
    // leaves the row errored with nothing to bring it back, which is the whole
    // failure this marker exists to prevent.
    //
    // An armed quota marker is also replaced when this report names a
    // different reset: that is a second cap (a weekly window on top of a
    // session one), and resuming on the earlier deadline wakes the agent into
    // the cap still in force. A banner left on screen past its reset cannot
    // look like one, because the runtime keeps the reset it first read for
    // that banner. Updating the quota marker spends neither a provider retry
    // nor an automatic start, and no other kind reaches here.
    if (
      kind === "quota_exceeded" &&
      quotaResetAt !== null &&
      (agent.retryNotBefore === null ||
        (agent.retryReason === "quota_exceeded" &&
          agent.retryNotBefore.getTime() !== quotaResetAt.getTime()))
    ) {
      return { ...carried, retryNotBefore: quotaResetAt, retryReason: "quota_exceeded" };
    }
    return carried;
  }
  const policy = AGENT_ERROR_POLICY[kind];
  if (policy === "wait_for_reset") {
    // A quota reset arms a time without spending a retry. Without a known
    // reset time (`QuotaExceeded(None)`), it arms nothing.
    return {
      ...carried,
      retryNotBefore: quotaResetAt,
      retryReason: quotaResetAt === null ? null : "quota_exceeded",
    };
  }
  if (policy === "user_action") {
    return { ...carried, retryNotBefore: null, retryReason: null };
  }
  if (agent.restartAttempts >= PROVIDER_RETRY_MAX_ATTEMPTS) {
    // Provider retry streak exhausted. Arm nothing: errored with no marker is the shape the
    // health derivation turns into degraded + recovery, which is how a human
    // learns this needs them.
    return { ...carried, retryNotBefore: null, retryReason: null };
  }
  const attempt = agent.restartAttempts + 1;
  const reason = asRetryReason(kind);
  const delayMs = retryDelayMs(kind, attempt);
  if (reason === null || delayMs === null) {
    // Unreachable: a `retry` policy implies both. Narrowing only.
    return { ...carried, retryNotBefore: null, retryReason: null };
  }
  return {
    retryNotBefore: new Date(at.getTime() + delayMs),
    retryReason: reason,
    restartAttempts: attempt,
  };
}

/** The detail columns a report leaves: its own, or the row's carried forward. */
export function errorDetailFor(
  agent: Pick<AgentRow, "lastErrorKind" | "lastErrorProviderCode" | "lastErrorMessage">,
  reported: ReportedAgentError | null,
): AgentErrorDetail {
  return (
    reported?.detail ?? {
      lastErrorKind: agent.lastErrorKind,
      lastErrorProviderCode: agent.lastErrorProviderCode,
      lastErrorMessage: agent.lastErrorMessage,
    }
  );
}

/**
 * When the error occurrence this report leaves on the row began. A new
 * occurrence is a row entering `errored`, or a reported `(kind, provider
 * code)` that differs from the stored one: the runtime re-emits only when one
 * of those changes, so an identical report is a replay of the same occurrence
 * and carries the instant. Every other non-live state carries it too; only
 * positive recovery evidence clears it.
 *
 * New occurrences require a connected runtime.
 */
export async function errorOccurrenceAt(
  tx: Tx,
  agent: Pick<AgentRow, "state" | "lastErrorAt" | "lastErrorKind" | "lastErrorProviderCode">,
  reported: ReportedAgentError | null,
  runtimeId: string,
  at: Date,
): Promise<Date | null> {
  if (reported === null) return agent.lastErrorAt;
  const sameOccurrence =
    agent.state === "errored" &&
    agent.lastErrorAt !== null &&
    normalizeErrorKind(agent.lastErrorKind) === reported.kind &&
    agent.lastErrorProviderCode === reported.detail.lastErrorProviderCode;
  if (sameOccurrence) return agent.lastErrorAt;
  return (await isRuntimeConnectedDb(tx, runtimeId)) ? at : null;
}

/**
 * Everything a committed error report arms beyond its own row, in the
 * transaction that wrote the row. `agent` is the row as read before the write;
 * `retry`, `errorDetail` and `lastErrorAt` are what the write left.
 */
export async function armErrorOccurrenceFollowups(
  tx: Tx,
  input: {
    agent: AgentRow;
    reported: ReportedAgentError | null;
    retry: ArmedAgentRetry;
    errorDetail: AgentErrorDetail;
    lastErrorAt: Date | null;
    armedBy: { kind: "signal" } | { kind: "reconcile"; lifecycleEventId: string };
    now: Date;
  },
) {
  const { agent, reported, retry, errorDetail, lastErrorAt, now } = input;
  let fenceEvents: Awaited<ReturnType<typeof fenceRestartLoopInTransaction>> = [];
  // A coordinator error with no automatic recovery fails its task, once per
  // occurrence. A definitive kind closes on the next sweep, and that close's
  // failed-task notice is the one message a human gets for it.
  const noRecoverySettle =
    reported !== null && lastErrorAt !== null && lastErrorAt !== agent.lastErrorAt
      ? await armCoordinatorNoRecoveryFailure(tx, {
          agent: { ...agent, ...errorDetail, lastErrorAt },
          armedBy: input.armedBy,
          now,
        })
      : null;
  // The reported kind never reaches `agents.error_type`: that column is
  // control-plane-only and the row write carries the old value forward. So
  // the notice is armed here, where the runtime kind is in hand.
  const quota =
    reported?.kind === "quota_exceeded"
      ? {
          held: holdsQuotaCap(agent),
          previousReset: agent.retryReason === "quota_exceeded" ? agent.retryNotBefore : null,
          previousOccurrence: agent.lastErrorAt,
          occurrence: lastErrorAt ?? now,
          reset: reported.quotaResetAt,
        }
      : undefined;
  if (
    reported !== null &&
    (quota || isNewErrorOccurrence(agent, reported)) &&
    noRecoverySettle !== 0
  ) {
    await armAgentAttentionNotice(tx, {
      taskId: agent.taskId,
      agentId: agent.id,
      errorType: reported.kind,
      quota,
      recovery: retry.retryNotBefore === null ? "exhausted" : "armed",
      now,
    });
  }
  // A coordinator whose provider retries are spent fails its task; quota
  // parks and user-action errors stay degraded.
  if (
    reported !== null &&
    AGENT_ERROR_POLICY[reported.kind] === "retry" &&
    isNewErrorOccurrence(agent, reported) &&
    retry.retryNotBefore === null &&
    retry.restartAttempts >= PROVIDER_RETRY_MAX_ATTEMPTS
  ) {
    const [current] = await tx
      .select()
      .from(agents)
      .where(eq(agents.id, agent.id))
      .for("update")
      .limit(1);
    if (
      current &&
      current.runtimeId === agent.runtimeId &&
      current.executionGeneration === agent.executionGeneration &&
      current.turnIncarnationId === agent.turnIncarnationId
    ) {
      fenceEvents = await fenceRestartLoopInTransaction(tx, {
        agent: current,
        limit: "provider_retries",
        occurrenceId:
          current.lastLifecycleEventId ?? lastErrorAt?.toISOString() ?? now.toISOString(),
      });
    }
  }
  if (retry.retryNotBefore !== null || agent.retryNotBefore !== null) {
    await requestTaskDispatch(tx, agent.taskId, {
      ...(retry.retryNotBefore ? { dueAt: retry.retryNotBefore } : {}),
    });
  }
  return fenceEvents;
}
