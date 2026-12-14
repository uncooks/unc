import { normalizeErrorLabel } from "@/lib/agent-error-kind";

export const FIRST_START_CATALOG_FAILURE =
  "The pinned runtime no longer supports the committed first-start model or effort. Restore catalog support on that runtime, then press Start.";

export const FIRST_START_PROVISION_FAILURE =
  "The base branch could not be prepared. Press Start to retry preparation before launching the agent.";
export const FIRST_START_PROVISION_UNVERIFIED =
  "The original base-branch setup could not be verified. Start a new task to choose the branch again.";

export function isFirstStartProvisionGuidance(message: string | null | undefined) {
  return message === FIRST_START_PROVISION_FAILURE || message === FIRST_START_PROVISION_UNVERIFIED;
}

/**
 * What the control plane actually committed for this error.
 *
 * - `armed` — `agents.retry_not_before` holds an instant. Something really is
 *   going to happen without a human.
 * - `exhausted` — nothing is armed. The restart budget is spent, or the
 *   provider never told us when it would let us back in. The row sits errored
 *   until somebody acts.
 * - `null`/absent — the surface cannot know. That is not the same as
 *   `exhausted` and must never be collapsed into it: the transcript renders
 *   from immutable `events.payload` rows, which carry no restart count, so it
 *   is permanently in this state for the three budget kinds.
 *
 * Copy keyed on the KIND alone is how "Retrying automatically" ended up under
 * an `overloaded` row whose fourth failure spent the budget and armed nothing.
 * The kind says what broke; only this says what was decided about it.
 */
export type AgentRecoveryOutcome = "armed" | "exhausted";

/**
 * The recovery clause for the three `policy: "retry"` kinds.
 *
 * Empty when the caller does not know, so the sentence stops at the fact.
 */
function retryClause(outcome: AgentRecoveryOutcome | null | undefined): string {
  if (outcome === "armed") return ". Retrying automatically";
  // Names the one control that moves it along. A user who presses Start while
  // a retry is genuinely in flight spends budget for nothing, which is why this
  // arm is gated on the committed decision rather than on the kind.
  if (outcome === "exhausted") return ". Automatic retries are spent. Press Start to try again";
  return "";
}

/**
 * The one suffix shape a caller may append to a token, matched literally.
 *
 * Two places build it, `lib/chat-transcript-events.ts` and
 * `lib/working-activity-from-ui-events.ts`, both formatting a parsed `Date`.
 * The check stops at this prefix and never looks at the time itself:
 * `toLocaleTimeString` output varies by locale, and a regex over the clock
 * would fail closed in whatever locale it did not anticipate.
 *
 * If a second suffix shape is ever needed, widen this deliberately. Do not
 * loosen the rule back to "anything behind a recognised head".
 */
const RESET_SUFFIX_MARKER = " · resets at ";

/**
 * User-facing copy for an agent's error label.
 *
 * Shared by every surface that shows why an agent is errored: the status line
 * under the agent header, the transcript's error row, the sidebar agent
 * tooltip. It lives here rather than next to any one of them so the three
 * cannot describe the same failure differently.
 *
 * Tokens arrive either plain (`nudge_loop`) or already augmented by the caller
 * with a formatted suffix (`quota_exceeded · resets at 3:04 PM`). The leading
 * token is translated and a suffix is preserved verbatim only when it matches
 * {@link RESET_SUFFIX_MARKER}, so a caller that computed a reset time keeps it
 * and nothing else survives.
 *
 * `outcome` is the committed recovery decision, for the callers that hold it.
 * Retry promises require `outcome`. Quota-resume promises also require an
 * enabled project policy. Callers without policy context report the quota fact.
 *
 * The map is TOTAL over {@link AgentErrorLabel}: the ten error kinds plus
 * control-plane markers, with `unknown` as the only fallback. There is
 * no arm that returns its input. Provider prose arrives here routinely, and a
 * pass-through arm is how a 256-character API sentence, or the production
 * `{"additionalDetails":null,"codexErrorInfo":…}` blob, ends up as the label in
 * a tooltip.
 *
 * `providerMessage` is the provider's own sentence for the error
 * (`errorMessage` on the wire, `agents.last_error_message` on the row). The
 * `quota_exceeded` and `policy_refusal` arms print it, labelled as the provider's:
 * a refusal is the provider's verdict on the content, and its wording is the
 * one thing that tells the user what was flagged. The `permission_prompt` arm
 * quotes it too: there it is the runtime's summary of the unanswered prompt. The `repo_not_ready` arm
 * prints it too: there it holds the control plane's connection problem copy.
 * Other arms ignore it.
 *
 * {@link normalizeErrorLabel}, not `normalizeErrorKind`: the provider-only
 * normalizer collapses `nudge_loop` and `execution_repo_invalidated` to
 * `unknown`, which would erase the loop breaker's recovery instruction and make
 * both marker arms below unreachable.
 */
export function humanizeErrorDetail(
  detail: string,
  outcome?: AgentRecoveryOutcome | null,
  providerMessage?: string | null,
  autoResumeOnQuota?: boolean,
): string {
  const sepIdx = detail.indexOf(RESET_SUFFIX_MARKER);
  const rawHead = sepIdx >= 0 ? detail.slice(0, sepIdx) : detail;
  const label = normalizeErrorLabel(rawHead);
  // Both halves have to check out: the head is a token we recognise AND the
  // remainder opens with the one suffix this codebase generates. Splitting at
  // the first space instead let anything behind a recognised head through, so
  // a legacy `agents.error_type` of `network <provider prose>` rendered that
  // prose as a classified network failure — raw provider text back on the one
  // surface this module exists to keep it off.
  const tail = label === rawHead && sepIdx >= 0 ? detail.slice(sepIdx) : "";
  switch (label) {
    case "nudge_loop":
      return `Stuck in a loop — send a message to recover${tail}`;
    case "execution_repo_invalidated":
      // Deliberately does NOT promise that Start will succeed: it throws when
      // the project or scope link behind the agent is gone. And it says the session
      // is not resumed, because Start drops the session id and the queued
      // input — a user told only "press Start" would lose a transcript without
      // being warned. Says what happened, what to do, and what it costs.
      return `Execution repository changed — this session can't be resumed. Start begins a fresh session against the current repository.${tail}`;
    // The three `policy: "retry"` kinds. The scheduler really does re-prompt
    // the live process, but only while the restart budget lasts, and the budget
    // lives on `agents.restart_attempts`, which no event payload carries. So
    // the fact is stated here and the promise comes from `outcome`.
    case "overloaded":
      return `The model provider is overloaded${retryClause(outcome)}${tail}`;
    case "rate_limited":
      return `Rate limited by the model provider${retryClause(outcome)}${tail}`;
    case "network":
      return `Could not reach the model provider${retryClause(outcome)}${tail}`;
    case "quota_exceeded": {
      const quoted = providerMessage?.replace(/\s+/g, " ").trim();
      const said = quoted ? ` Provider message: "${quoted}"` : "";
      if (autoResumeOnQuota === false) {
        return `Provider usage quota is exhausted. Automatic quota resume is disabled. Press Start to try again.${tail}${said}`;
      }
      const armed = outcome === undefined || outcome === null ? tail !== "" : outcome === "armed";
      if (!armed) {
        return `Provider usage quota is exhausted. The provider gave no reset time, so press Start once it is back${tail}${said}`;
      }
      return autoResumeOnQuota === true
        ? `Provider usage quota is exhausted. Work resumes when the quota resets${tail}${said}`
        : `Provider usage quota is exhausted${tail}${said}`;
    }
    // The `user_action` kinds. Each names the one thing that moves the agent
    // along, since nothing is ever armed for them and the row sits errored
    // until a human acts. `outcome` is not consulted: there is no decision to
    // report, and the instruction is the same either way.
    case "auth_failure":
      return `Provider authentication failed. Reconnect the provider account, then press Start${tail}`;
    case "context_exhausted":
      return `The conversation outgrew the model's context window. Start a fresh session to continue${tail}`;
    case "insufficient_credits":
      return `The provider account is out of credits. Add credits, then press Start${tail}`;
    case "policy_refusal": {
      // Whitespace collapsed so a multi-line provider body stays one line in
      // the status bar. The runtime caps the message at 400 scalars.
      const quoted = providerMessage?.replace(/\s+/g, " ").trim();
      const said = quoted ? ` Provider message: "${quoted}"` : "";
      return `The model provider refused the request under its usage policy.${said} Review the task, then press Start${tail}`;
    }
    case "permission_prompt": {
      // The CLI is still alive and holding the prompt; answering it in the
      // terminal resumes the turn. Start would not answer it.
      const quoted = providerMessage?.replace(/\s+/g, " ").trim();
      const said = quoted ? `: "${quoted}"` : "";
      return `The agent is waiting on a permission prompt the runtime won't answer${said}. Open terminal from the agent menu and answer it${tail}`;
    }
    case "code_target_spawn_refused":
      return `PR branch checkout refused. Check the transcript; Archive this task, then send a follow-up to reopen it on the current PR head${tail}`;
    case "restart_loop":
      return "Started too many times without user input. Inspect the transcript, then press Start or send a message.";
    case "spawn_failed":
      if (
        providerMessage === FIRST_START_CATALOG_FAILURE ||
        (providerMessage && isFirstStartProvisionGuidance(providerMessage))
      )
        return providerMessage;
      return `The agent failed to start. Check the transcript, then press Start or send a message to try again${tail}`;
    case "repo_not_ready": {
      // The stored copy is the connection problem text the control plane
      // wrote with the marker, the same sentence the settings alert shows.
      const problem = providerMessage?.replace(/\s+/g, " ").trim();
      const said = problem ? `${problem} ` : "The project repository has no usable connection. ";
      return `${said}Open Project settings › Repository & Git, then press Start.${tail}`;
    }
    case "unknown":
      return `The agent stopped on an error we can't classify. Check the transcript, then press Start${tail}`;
  }
}

/**
 * Server-side sentence for an errored agent row: what broke (its last error
 * kind, else its error marker) and what the control plane committed about it,
 * plus the armed retry's instant. Refusals, settlement reasons and coordinator
 * notices use it so none of them claims a crash the row does not record.
 */
export function describeAgentErrorState(
  row: {
    lastErrorKind: string | null;
    errorType: string | null;
    lastErrorMessage: string | null;
    retryNotBefore: Date | null;
  },
  now: Date = new Date(),
): string {
  const label = normalizeErrorLabel(
    row.errorType === "restart_loop"
      ? row.errorType
      : (row.lastErrorKind ?? row.errorType ?? "unknown"),
  );
  const outcome: AgentRecoveryOutcome = row.retryNotBefore ? "armed" : "exhausted";
  const description = humanizeErrorDetail(label, outcome, row.lastErrorMessage);
  if (!row.retryNotBefore) return description;
  const next =
    row.retryNotBefore.getTime() <= now.getTime()
      ? "due now"
      : `at ${row.retryNotBefore.toISOString().slice(11, 16)} UTC`;
  return `${description} (next attempt ${next})`;
}
