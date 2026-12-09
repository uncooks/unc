import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  describeAgentErrorState,
  FIRST_START_CATALOG_FAILURE,
  humanizeErrorDetail,
  type AgentRecoveryOutcome,
} from "@/lib/agent-error-copy";
import {
  AGENT_ERROR_KINDS,
  AGENT_ERROR_MARKERS,
  AGENT_RETRY_REASONS,
  LAST_ERROR_MESSAGE_MAX,
  LAST_ERROR_PROVIDER_CODE_MAX,
  normalizeErrorKind,
  normalizeErrorLabel,
  truncateByCodePoint,
} from "@/lib/agent-error-kind";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";
import { buildAgentStatusLine } from "@/components/agent-status-line";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";
import { agentErrorTooltip } from "@/components/app-sidebar-right";

describe("agent-error-copy", () => {
  // `agent-error-kind.test.ts` owns the normalizers themselves — the blob, the
  // null/undefined/empty inputs, case sensitivity, `truncateByCodePoint`. This
  // file owns the copy map and the agreement between the surfaces that read it,
  // which is the drift this module exists to prevent.

  const ALL_LABELS = [...AGENT_ERROR_KINDS, ...AGENT_ERROR_MARKERS];

  /** The three kinds whose recovery is armed against a restart budget. */
  const RETRY_KINDS = ["overloaded", "rate_limited", "network"] as const;

  /** The production payload that reached a tooltip as its own label. */
  const CODEX_BLOB =
    '{"additionalDetails":null,"codexErrorInfo":"contextWindowExceeded","message":"context window exceeded"}';

  /** A provider sentence at the wire cap, i.e. what an unclassified error is. */
  const LONG_PROVIDER_SENTENCE = `Overloaded: the upstream model is refusing new requests right now, ${"x".repeat(180)} please retry shortly.`;

  const UNKNOWN_COPY = humanizeErrorDetail("unknown");

  describe("humanizeErrorDetail", () => {
    it("shows only the allowlisted first-start catalog guidance for a spawn failure", () => {
      expect(humanizeErrorDetail("spawn_failed", undefined, FIRST_START_CATALOG_FAILURE)).toBe(
        FIRST_START_CATALOG_FAILURE,
      );
      expect(humanizeErrorDetail("spawn_failed", undefined, "untrusted runtime error")).toBe(
        humanizeErrorDetail("spawn_failed"),
      );
    });

    it("maps every kind and both markers to copy that is not the token", () => {
      for (const label of ALL_LABELS) {
        const copy = humanizeErrorDetail(label);
        expect(copy.length, label).toBeGreaterThan(0);
        // The raw enum is what a pass-through arm leaks. Checked as containment
        // only for the snake_case tokens: "overloaded" is also an ordinary word
        // and the copy for that kind is allowed to use it.
        expect(copy, label).not.toBe(label);
        if (label.includes("_")) expect(copy, label).not.toContain(label);
      }
    });

    it("gives every label except unknown its own sentence", () => {
      // Two kinds sharing copy would make them indistinguishable to a user
      // deciding whether to wait or to press Start.
      const seen = new Map<string, string>();
      for (const label of ALL_LABELS) {
        const copy = humanizeErrorDetail(label);
        const prior = seen.get(copy);
        expect(prior, `${label} duplicates ${prior}`).toBeUndefined();
        seen.set(copy, label);
      }
    });

    it("names the one manual step on each kind nothing is armed for", () => {
      expect(humanizeErrorDetail("auth_failure")).toContain("Reconnect the provider account");
      expect(humanizeErrorDetail("context_exhausted")).toContain("Start a fresh session");
      expect(humanizeErrorDetail("insufficient_credits")).toContain("Add credits");
      expect(humanizeErrorDetail("policy_refusal")).toContain("Review the task, then press Start");
      expect(humanizeErrorDetail("nudge_loop")).toContain("send a message to recover");
      expect(humanizeErrorDetail("execution_repo_invalidated")).toContain(
        "Start begins a fresh session against the current repository.",
      );
    });

    it("ignores the outcome on every kind nothing is ever armed for", () => {
      // There is no recovery decision to report for a `user_action` kind or a
      // control-plane marker, so a caller that happens to know one must not
      // change the instruction.
      for (const label of [
        "auth_failure",
        "context_exhausted",
        "insufficient_credits",
        "policy_refusal",
        "permission_prompt",
        "unknown",
        ...AGENT_ERROR_MARKERS,
      ]) {
        const plain = humanizeErrorDetail(label);
        expect(humanizeErrorDetail(label, "armed"), label).toBe(plain);
        expect(humanizeErrorDetail(label, "exhausted"), label).toBe(plain);
      }
    });

    it("keeps a caller-formatted suffix behind a token it recognises", () => {
      const copy = humanizeErrorDetail("quota_exceeded · resets at 3:04 PM");
      expect(copy).toContain("Provider usage quota is exhausted");
      expect(copy).toContain("· resets at 3:04 PM");
      expect(copy).not.toContain("quota_exceeded");
    });

    it("drops a free-form tail even when the first word is a real kind", () => {
      // Being a recognised head is not enough to earn a tail. A legacy
      // `agents.error_type` holds whatever a pre-classification runtime wrote,
      // and that text starts with a real kind often enough to matter: splitting
      // at the first space handed the rest of the provider sentence straight
      // through, dressed as a classified failure.
      const copy = humanizeErrorDetail("network read ECONNRESET from api.internal, req_9fbc");
      expect(copy).toBe(UNKNOWN_COPY);
      expect(copy).not.toContain("ECONNRESET");
      expect(copy).not.toContain("req_9fbc");

      const overloaded = humanizeErrorDetail("overloaded capacity for organization org_secret");
      expect(overloaded).toBe(UNKNOWN_COPY);
      expect(overloaded).not.toContain("org_secret");
    });

    it("will not read a fake tail as an armed quota reset", () => {
      // The `quota_exceeded` arm infers the recovery outcome from suffix
      // presence when no outcome is passed. Only a suffix this codebase built
      // may set it, or the inference is a truth claim about `retry_not_before`
      // sourced from provider text.
      const copy = humanizeErrorDetail("quota_exceeded try again after your plan renews");
      expect(copy).toBe(UNKNOWN_COPY);
      expect(copy).not.toContain("Work resumes when the quota resets");
    });

    it("requires the suffix marker verbatim, not a lookalike", () => {
      for (const raw of [
        "quota_exceeded ·resets at 3:04 PM",
        "quota_exceeded - resets at 3:04 PM",
        "quota_exceeded · resets 3:04 PM",
      ]) {
        expect(humanizeErrorDetail(raw), raw).toBe(UNKNOWN_COPY);
      }
    });

    it("swallows the codex blob whole rather than splitting it at its first space", () => {
      const copy = humanizeErrorDetail(CODEX_BLOB);
      expect(copy).toBe(UNKNOWN_COPY);
      // The suffix rule would otherwise re-attach everything past the first
      // space, which is where the JSON happened to break.
      expect(copy).not.toContain("codexErrorInfo");
      expect(copy).not.toContain("{");
      expect(copy).not.toContain('"');
    });

    it("drops a whole provider sentence, not just its first word", () => {
      const copy = humanizeErrorDetail(LONG_PROVIDER_SENTENCE);
      expect(copy).toBe(UNKNOWN_COPY);
      expect(copy).not.toContain("upstream model");
      expect(copy).not.toContain("xxx");
      expect(copy.length).toBeLessThan(LONG_PROVIDER_SENTENCE.length);
    });

    it("keeps provider text off the surface whatever the outcome says", () => {
      // The outcome argument is new; the property it must not cost us is the
      // point of this module. An unrecognised head is still dropped whole, and a
      // recovery clause is never grafted onto one.
      for (const outcome of ["armed", "exhausted"] as const) {
        for (const raw of [CODEX_BLOB, LONG_PROVIDER_SENTENCE, "serverOverloaded 502"]) {
          expect(humanizeErrorDetail(raw, outcome)).toBe(UNKNOWN_COPY);
        }
      }
    });

    it("returns the unknown copy for an empty string", () => {
      // Callers guard on emptiness today, so this pins the contract rather than a
      // live path: the map is total, and total means no input throws.
      expect(humanizeErrorDetail("")).toBe(UNKNOWN_COPY);
    });

    it("returns the unknown copy for a single unmapped word", () => {
      // A legacy runtime's own vocabulary, and the shape with no space to split.
      expect(humanizeErrorDetail("serverOverloaded")).toBe(UNKNOWN_COPY);
      expect(humanizeErrorDetail("Overloaded")).toBe(UNKNOWN_COPY);
    });

    it("does not let a suffix ride alone, with no token in front of it", () => {
      const copy = humanizeErrorDetail("· resets at 3:04 PM");
      expect(copy).toBe(UNKNOWN_COPY);
      expect(copy).not.toContain("resets at");
    });
  });

  // ---------------------------------------------------------------------------
  // The promise, and who is entitled to make it
  // ---------------------------------------------------------------------------

  /**
   * The copy said "Retrying automatically" on the strength of the KIND, so the
   * fourth consecutive `overloaded` — budget spent, `armRetryFor` arming nothing,
   * the task degrading — still told the reader to relax about a task that was
   * waiting for them. And `quota_exceeded` said "Work resumes when the quota
   * resets" even for `QuotaExceeded(None)`, where there is no reset instant and
   * nothing to resume from.
   */
  describe("the recovery clause follows the committed decision, not the kind", () => {
    it("promises nothing on a retryable kind when the caller cannot know", () => {
      // The transcript and the status line render from immutable `events.payload`
      // rows, which carry no restart count. "We do not know" is not "there is
      // nothing left", and the sentence has to stop at the fact.
      for (const kind of RETRY_KINDS) {
        const copy = humanizeErrorDetail(kind);
        expect(copy, kind).not.toContain("Retrying");
        expect(copy, kind).not.toContain("Start");
      }
    });

    it("names the automatic recovery only while one is armed", () => {
      for (const kind of RETRY_KINDS) {
        expect(humanizeErrorDetail(kind, "armed"), kind).toContain("Retrying automatically");
      }
    });

    it("says the retries are spent, and names Start, once nothing is armed", () => {
      for (const kind of RETRY_KINDS) {
        const copy = humanizeErrorDetail(kind, "exhausted");
        expect(copy, kind).not.toContain("Retrying automatically");
        expect(copy, kind).toContain("Automatic retries are spent");
        expect(copy, kind).toContain("Press Start");
      }
    });

    it("promises a quota resumption only when a reset is armed and quota resume is enabled", () => {
      const armed = humanizeErrorDetail("quota_exceeded", "armed", null, true);
      expect(armed).toContain("Work resumes when the quota resets");

      const unarmed = humanizeErrorDetail("quota_exceeded", "exhausted");
      expect(unarmed).not.toContain("Work resumes");
      expect(unarmed).toContain("gave no reset time");
      expect(unarmed).toContain("press Start");
    });

    it("keeps unknown-policy quota copy factual and gives disabled-policy recovery instructions", () => {
      expect(humanizeErrorDetail("quota_exceeded · resets at 3:04 PM", "armed")).not.toContain(
        "Work resumes",
      );
      const label = agentErrorTooltip({
        errorType: null,
        lastErrorKind: "quota_exceeded",
        lastErrorMessage: null,
        retryNotBefore: new Date("2026-08-31T10:05Z"),
        autoResumeOnQuota: false,
      })?.label;
      expect(label).toContain("Automatic quota resume is disabled. Press Start to try again");
      expect(label).toContain(" · resets at ");
      expect(label).not.toContain("Work resumes");
      expect(
        agentErrorTooltip({
          errorType: null,
          lastErrorKind: "quota_exceeded",
          lastErrorMessage: null,
          retryNotBefore: null,
          autoResumeOnQuota: false,
        })?.label,
      ).toContain("Automatic quota resume is disabled");
      const enabled = agentErrorTooltip({
        errorType: null,
        lastErrorKind: "quota_exceeded",
        lastErrorMessage: null,
        retryNotBefore: new Date("2026-08-31T10:05Z"),
        autoResumeOnQuota: true,
      })?.label;
      expect(enabled).toContain("Work resumes when the quota resets");
    });

    it("reads a bare quota token as the no-reset case, which is what it is", () => {
      // The suffix and the armed marker come from ONE decision: `quotaResetTime`
      // parsed, or it did not (`server/runtime/signals.ts`). So a caller with no
      // outcome and no suffix is looking at a quota wall that armed nothing, and
      // `tests/runtime/provider-error-retry-loop.test.ts` holds the write path to
      // that.
      expect(humanizeErrorDetail("quota_exceeded")).toBe(
        humanizeErrorDetail("quota_exceeded", "exhausted"),
      );
      expect(humanizeErrorDetail("quota_exceeded · resets at 3:04 PM")).toBe(
        humanizeErrorDetail("quota_exceeded", "armed") + " · resets at 3:04 PM",
      );
    });
  });

  // ---------------------------------------------------------------------------
  // The three surfaces
  // ---------------------------------------------------------------------------

  /** What `renderToStaticMarkup` does to an apostrophe, so `toContain` can match. */
  function escapeHtml(value: string): string {
    return value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll("'", "&#x27;")
      .replaceAll('"', "&quot;");
  }

  function transcriptMessage(errorType: string, errorMessage?: string): string {
    const result = mapUiEventWireToTranscriptEvent({
      id: "evt-1",
      eventType: "AgentStateChanged",
      payload: {
        type: "AgentStateChanged",
        agentId: "7",
        newState: "errored",
        errorType,
        ...(errorMessage !== undefined && { errorMessage }),
      },
      source: "runtime",
      createdAt: "2026-08-31T10:00:00.000Z",
      agentId: 7,
      taskId: "task-1",
    });
    expect(result).toMatchObject({ kind: "error" });
    return (result as { message: string }).message;
  }

  function statusLineHtml(detail: string, providerMessage: string | null = null): string {
    return renderToStaticMarkup(
      createElement(
        "div",
        null,
        buildAgentStatusLine("errored", null, undefined, { detail, providerMessage }),
      ),
    );
  }

  function tooltipFor(label: string, outcome: AgentRecoveryOutcome) {
    return agentErrorTooltip({
      errorType: null,
      lastErrorKind: label,
      lastErrorMessage: null,
      retryNotBefore: outcome === "armed" ? new Date("2026-08-31T10:05:00.000Z") : null,
    });
  }

  /** The longest prefix every string in `values` shares. */
  function commonPrefix(values: readonly string[]): string {
    const [first = "", ...rest] = values;
    let end = first.length;
    for (const value of rest) {
      let i = 0;
      while (i < end && i < value.length && first[i] === value[i]) i++;
      end = i;
    }
    return first.slice(0, end);
  }

  it("shows the free-tier provider action on the status line, transcript and tooltip", () => {
    const message =
      "subscribe · https://opencode.ai/go · free_tier_limit · Free usage exceeded, subscribe to Go · Subscribe to OpenCode Go";
    const copy = humanizeErrorDetail("quota_exceeded", "armed", message, true);
    expect(copy).toContain("Work resumes when the quota resets");
    for (const surface of [
      statusLineHtml("quota_exceeded", message),
      transcriptMessage("quota_exceeded", message),
      agentErrorTooltip({
        errorType: null,
        lastErrorKind: "quota_exceeded",
        lastErrorMessage: message,
        retryNotBefore: new Date("2026-11-03T00:53:20Z"),
      })?.label ?? "",
    ]) {
      expect(surface).toContain("https://opencode.ai/go");
      expect(surface).toContain("free_tier_limit");
      expect(surface).toContain("Free usage exceeded, subscribe to Go");
    }
    expect(statusLineHtml("quota_exceeded", "<script>alert(1)</script>")).not.toContain("<script>");
    expect(statusLineHtml("quota_exceeded", "<script>alert(1)</script>")).toContain(
      "&lt;script&gt;",
    );
  });

  describe("the status line, the transcript row and the sidebar tooltip agree", () => {
    it("prints byte-identical copy on the two surfaces that read the event feed", () => {
      // These two are handed the same token by the same fold, so any difference
      // between them is a second translation that has already drifted.
      for (const label of ALL_LABELS) {
        const copy = humanizeErrorDetail(label);
        if (label !== "auth_failure")
          expect(transcriptMessage(label), label).toBe(`Agent error: ${copy}`);
        expect(statusLineHtml(label), label).toContain(escapeHtml(copy));
        if (label.includes("_")) expect(statusLineHtml(label), label).not.toContain(label);
      }
    });

    it("routes the tooltip through the same builder for both outcomes", () => {
      // The tooltip is the one surface holding the agent row, so it knows what
      // the other two cannot. Knowing more must mean a longer sentence from the
      // same map, never a second map.
      for (const label of ALL_LABELS) {
        for (const outcome of ["armed", "exhausted"] as const) {
          expect(tooltipFor(label, outcome), `${label}/${outcome}`).toEqual({
            label: humanizeErrorDetail(label, outcome),
            detail: null,
          });
        }
      }
    });

    it("never disagrees about what broke, whatever each surface knows about recovery", () => {
      // This is the agreement that survives the surfaces knowing different
      // things. The clause after the fact moves with the decision; the fact
      // itself is the same sentence everywhere, and it is what a reader matches
      // against the sidebar when they came from the transcript.
      for (const label of ALL_LABELS) {
        const fact = commonPrefix([
          humanizeErrorDetail(label),
          humanizeErrorDetail(label, "armed"),
          humanizeErrorDetail(label, "exhausted"),
        ]);
        expect(fact.length, label).toBeGreaterThan(20);
        if (label.includes("_")) expect(fact, label).not.toContain(label);

        if (label !== "auth_failure") expect(transcriptMessage(label), label).toContain(fact);
        expect(statusLineHtml(label), label).toContain(escapeHtml(fact));
        for (const outcome of ["armed", "exhausted"] as const) {
          expect(tooltipFor(label, outcome)?.label, `${label}/${outcome}`).toContain(fact);
        }
      }
    });

    it("leaves an auth failure to the sign-in panel and off the transcript", () => {
      expect(
        mapUiEventWireToTranscriptEvent({
          id: "evt-1",
          eventType: "AgentStateChanged",
          payload: {
            type: "AgentStateChanged",
            agentId: "7",
            newState: "errored",
            errorType: "auth_failure",
          },
          source: "runtime",
          createdAt: "2026-08-31T10:00:00.000Z",
          agentId: 7,
          taskId: "task-1",
        }),
      ).toBeNull();
    });

    it("shows no retry promise anywhere for an overload whose budget is spent", () => {
      // The fourth consecutive `overloaded`: `armRetryFor` leaves
      // `retry_not_before` NULL and the task derives degraded. Nothing is
      // retrying, and no surface may say otherwise.
      const spent = tooltipFor("overloaded", "exhausted");
      expect(spent?.label).not.toContain("Retrying automatically");
      expect(spent?.label).toContain("Automatic retries are spent");

      expect(transcriptMessage("overloaded")).not.toContain("Retrying");
      expect(statusLineHtml("overloaded")).not.toContain("Retrying");
    });

    it("shows the unknown copy on all three when the runtime sent provider prose", () => {
      expect(transcriptMessage(CODEX_BLOB)).toBe(`Agent error: ${UNKNOWN_COPY}`);
      expect(
        agentErrorTooltip({
          errorType: CODEX_BLOB,
          lastErrorKind: null,
          lastErrorMessage: null,
          retryNotBefore: null,
        }),
      ).toEqual({ label: UNKNOWN_COPY, detail: null });
      const html = statusLineHtml(CODEX_BLOB);
      expect(html).toContain(escapeHtml(UNKNOWN_COPY));
      expect(html).not.toContain("codexErrorInfo");
    });
  });

  describe("a policy refusal quotes the provider", () => {
    const MESSAGE = "This request has been flagged for potentially high-risk cyber activity.";

    it("quotes the message when there is one and stops at the fact when there is not", () => {
      const quoted = humanizeErrorDetail("policy_refusal", undefined, MESSAGE);
      expect(quoted).toContain("refused the request under its usage policy");
      expect(quoted).toContain(`Provider message: "${MESSAGE}"`);
      expect(quoted).toContain("Review the task, then press Start");
      expect(humanizeErrorDetail("policy_refusal")).not.toContain("Provider message");
      expect(humanizeErrorDetail("policy_refusal", undefined, "   ")).toBe(
        humanizeErrorDetail("policy_refusal"),
      );
    });

    it("collapses a multi-line provider body to one line", () => {
      expect(humanizeErrorDetail("policy_refusal", undefined, "flagged\n\n  for review")).toContain(
        'Provider message: "flagged for review"',
      );
    });

    it("prints the provider message only for quota, refusal, permission prompt and repository readiness copy", () => {
      for (const label of ALL_LABELS) {
        if (
          label === "policy_refusal" ||
          label === "permission_prompt" ||
          label === "repo_not_ready" ||
          label === "quota_exceeded"
        )
          continue;
        expect(humanizeErrorDetail(label, undefined, MESSAGE), label).toBe(
          humanizeErrorDetail(label),
        );
      }
    });

    it("repo_not_ready prints the stored connection problem and the way out", () => {
      const problem =
        "Nothing can clone or push to this repository. Set a Git token in Project settings › Repository & Git, or install the App or add the bot in org integrations.";
      expect(humanizeErrorDetail("repo_not_ready", undefined, problem)).toBe(
        `${problem} Open Project settings › Repository & Git, then press Start.`,
      );
      expect(humanizeErrorDetail("repo_not_ready")).toBe(
        "The project repository has no usable connection. Open Project settings › Repository & Git, then press Start.",
      );
    });

    it("prints the same quoted copy on all three surfaces, once each", () => {
      const copy = humanizeErrorDetail("policy_refusal", undefined, MESSAGE);
      expect(transcriptMessage("policy_refusal", MESSAGE)).toBe(`Agent error: ${copy}`);
      expect(statusLineHtml("policy_refusal", MESSAGE)).toContain(escapeHtml(copy));
      for (const outcome of ["armed", "exhausted"] as const) {
        expect(
          agentErrorTooltip({
            errorType: null,
            lastErrorKind: "policy_refusal",
            lastErrorMessage: MESSAGE,
            retryNotBefore: outcome === "armed" ? new Date("2026-10-13T10:05:00.000Z") : null,
          }),
        ).toEqual({ label: copy, detail: null });
      }
    });
  });

  describe("an unanswered permission prompt names the prompt and the way out", () => {
    // The runtime's summary of the prompt it would not answer, as the turn-stall
    // watchdog sends it in `errorMessage`.
    const SUMMARY =
      "Bash command · from the general-purpose agent: Compound command contains cd with write operation - manual approval required to prevent path resolution bypass";

    it("quotes the summary when there is one and tells the user to answer it in the terminal", () => {
      const quoted = humanizeErrorDetail("permission_prompt", undefined, SUMMARY);
      expect(quoted).toBe(
        `The agent is waiting on a permission prompt the runtime won't answer: "${SUMMARY}". Open terminal from the agent menu and answer it`,
      );
      // A client without the provider-message opt-in gets the event stripped.
      expect(humanizeErrorDetail("permission_prompt")).toBe(
        "The agent is waiting on a permission prompt the runtime won't answer. Open terminal from the agent menu and answer it",
      );
      expect(humanizeErrorDetail("permission_prompt")).not.toBe(UNKNOWN_COPY);
    });

    it("prints the same quoted copy on all three surfaces, once each", () => {
      const copy = humanizeErrorDetail("permission_prompt", undefined, SUMMARY);
      expect(transcriptMessage("permission_prompt", SUMMARY)).toBe(`Agent error: ${copy}`);
      expect(statusLineHtml("permission_prompt", SUMMARY)).toContain(escapeHtml(copy));
      expect(
        agentErrorTooltip({
          errorType: null,
          lastErrorKind: "permission_prompt",
          lastErrorMessage: SUMMARY,
          retryNotBefore: null,
        }),
      ).toEqual({ label: copy, detail: null });
    });

    it("degrades to the unclassified copy on a build that predates the kind", () => {
      // What an older tab does with the token: its normalizer has no such kind.
      expect(humanizeErrorDetail("permission_prompt_v2")).toBe(UNKNOWN_COPY);
    });
  });

  describe("agentErrorTooltip", () => {
    it("prefers the classified kind, since a runtime signal never writes errorType", () => {
      expect(
        agentErrorTooltip({
          errorType: null,
          lastErrorKind: "rate_limited",
          lastErrorMessage: "429 Too Many Requests: please slow down",
          retryNotBefore: new Date("2026-08-31T10:05:00.000Z"),
        }),
      ).toEqual({
        label: humanizeErrorDetail("rate_limited", "armed"),
        detail: "429 Too Many Requests: please slow down",
      });
    });

    it("reads the armed instant off the row, past due included", () => {
      // A marker whose instant has already passed is a resume the scheduler has
      // not run yet, not a spent budget. `armRetryFor` writes both retry columns
      // together, so presence is the whole test.
      const overdue = agentErrorTooltip({
        errorType: null,
        lastErrorKind: "overloaded",
        lastErrorMessage: null,
        retryNotBefore: new Date(Date.now() - 60_000),
      });
      expect(overdue?.label).toBe(humanizeErrorDetail("overloaded", "armed"));
    });

    it("falls back to errorType for the two control-plane markers", () => {
      for (const marker of AGENT_ERROR_MARKERS) {
        expect(
          agentErrorTooltip({
            errorType: marker,
            lastErrorKind: null,
            lastErrorMessage: null,
            retryNotBefore: null,
          }),
          marker,
        ).toEqual({ label: humanizeErrorDetail(marker), detail: null });
      }
    });

    it("does not hang a stale provider message off a marker", () => {
      // `lastErrorMessage` belongs to `lastErrorKind`. Pairing it with a fence
      // would blame the repository change on whatever the provider said last.
      expect(
        agentErrorTooltip({
          errorType: "execution_repo_invalidated",
          lastErrorKind: null,
          lastErrorMessage: "overloaded_error: the model is temporarily unavailable",
          retryNotBefore: null,
        }),
      ).toEqual({
        label: humanizeErrorDetail("execution_repo_invalidated"),
        detail: null,
      });
    });

    it("survives a kind with no message, which a bare errored frame leaves behind", () => {
      // The errored transition rebuilds the detail columns every time, so a frame
      // that omits the message nulls the column while the kind stays.
      expect(
        agentErrorTooltip({
          errorType: null,
          lastErrorKind: "overloaded",
          lastErrorMessage: null,
          retryNotBefore: null,
        }),
      ).toEqual({ label: humanizeErrorDetail("overloaded", "exhausted"), detail: null });
    });

    it("never renders a legacy errorType's free-form tail", () => {
      // The row-backed surface has no fold in front of it: `errorType` goes
      // straight into the copy map. A pre-classification row with
      // `last_error_kind` NULL is the one shape that reaches this fallback with
      // free-form text, and its first word is frequently a real kind.
      for (const legacy of [
        "network upstream returned secret provider prose",
        "overloaded anthropic says capacity for org_secret is gone",
      ]) {
        for (const retryNotBefore of [null, new Date("2026-08-31T10:05:00.000Z")]) {
          const tip = agentErrorTooltip({
            errorType: legacy,
            lastErrorKind: null,
            lastErrorMessage: null,
            retryNotBefore,
          });
          expect(tip, legacy).toEqual({ label: UNKNOWN_COPY, detail: null });
          expect(tip?.label).not.toContain("provider prose");
          expect(tip?.label).not.toContain("org_secret");
        }
      }
    });

    it("shows nothing at all on a row with no error columns set", () => {
      expect(
        agentErrorTooltip({
          errorType: null,
          lastErrorKind: null,
          lastErrorMessage: null,
          retryNotBefore: null,
        }),
      ).toBeNull();
    });
  });
});

describe("spawn failure transcript row", () => {
  const error = "mcp_unavailable: incarnation has no registered unc proxy";
  function spawnFailedRow(fields: { retryAt?: string; errorClass?: string }) {
    return mapUiEventWireToTranscriptEvent({
      id: "evt-spawn",
      eventType: "SpawnFailed",
      payload: { type: "SpawnFailed", agentId: "7", error, ...fields },
      source: "runtime",
      createdAt: "2026-11-10T15:13:34.000Z",
      agentId: 7,
      taskId: "task-1",
    });
  }

  it("renders a scheduled retry as an amber warning that says when", () => {
    const retryAt = "2026-11-10T15:14:05.000Z";
    const at = new Date(retryAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(spawnFailedRow({ retryAt, errorClass: "transient" })).toMatchObject({
      kind: "warning",
      message: `Agent failed to start, retrying at ${at}: ${error}`,
    });
  });

  it("renders a shutdown-cancelled spawn, retried at once, as a warning", () => {
    expect(spawnFailedRow({ errorClass: "shutdown_cancelled" })).toMatchObject({
      kind: "warning",
      message: `Agent failed to start, retrying: ${error}`,
    });
  });

  it.each([
    ["an exhausted transient", { errorClass: "transient" }],
    ["a permanent", { errorClass: "permanent" }],
    ["an unclassified", {}],
  ] as const)("keeps %s failure without a retry red", (_label, fields) => {
    expect(spawnFailedRow(fields)).toMatchObject({
      kind: "error",
      message: `Agent failed to start: ${error}`,
    });
  });

  it("gives the warning tone its own amber class and a wrapping label", () => {
    const html = renderToStaticMarkup(
      createElement(TranscriptMetaRow, { label: "retrying", tone: "warning" }),
    );
    expect(html).toContain("is-warning");
    expect(html).not.toContain("is-error");
    expect(html).toContain("break-words");
  });
});

describe("agent-error-kind", () => {
  /**
   * The two normalizers and the code-point truncator in `lib/agent-error-kind.ts`.
   *
   * Pure, no DB. These three functions sit between an untrusted wire string and
   * everything downstream — the recovery policy, the Slack allowlist, the copy
   * map, the agent row — and every one of them is total by contract. So the cases
   * that matter are the ugly inputs: the production JSON blob that started this
   * task, an empty string, a non-string, and the two control-plane markers, which
   * the two normalizers deliberately disagree about.
   *
   * The copy map's own tests live in `tests/lib/agent-error-copy.test.ts`; this
   * file stops one layer earlier, at "which token did we decide this is".
   */

  /**
   * The real thing, from the 554 incident: codex serialized its whole JSON-RPC
   * error object into `errorType` and the control plane stored the string. It is
   * the reason both normalizers exist, so it is the first case in both.
   */
  const PRODUCTION_BLOB =
    '{"additionalDetails":null,"codexErrorInfo":"contextWindowExceeded","message":"turn failed"}';

  describe("normalizeErrorKind", () => {
    it("passes through every member of the closed vocabulary", () => {
      for (const kind of AGENT_ERROR_KINDS) {
        expect(normalizeErrorKind(kind)).toBe(kind);
      }
    });

    it("collapses a control-plane marker to unknown", () => {
      // Deliberate, and the whole reason there are two functions. This normalizer
      // feeds the recovery policy, which must not treat `nudge_loop` as a
      // provider failure and arm a retry against it.
      for (const marker of AGENT_ERROR_MARKERS) {
        expect(normalizeErrorKind(marker)).toBe("unknown");
      }
    });

    it("collapses free-form provider text, including the production blob", () => {
      expect(normalizeErrorKind(PRODUCTION_BLOB)).toBe("unknown");
      expect(normalizeErrorKind("api_error")).toBe("unknown");
      expect(normalizeErrorKind("Selected model is at capacity. Please try again.")).toBe(
        "unknown",
      );
      // A prefix or a substring of a real kind is still not that kind: the check
      // is set membership, never `includes`, which is how the runtime's old
      // `contains("rate")` chain misclassified "failed to generate a response".
      expect(normalizeErrorKind("rate")).toBe("unknown");
      expect(normalizeErrorKind("overloaded: 529")).toBe("unknown");
      expect(normalizeErrorKind("529 overloaded")).toBe("unknown");
    });

    it("is case-sensitive — the wire vocabulary is snake_case and nothing else", () => {
      expect(normalizeErrorKind("Overloaded")).toBe("unknown");
      expect(normalizeErrorKind("QUOTA_EXCEEDED")).toBe("unknown");
      expect(normalizeErrorKind("quotaExceeded")).toBe("unknown");
    });

    it("never throws on a non-string or an empty string", () => {
      expect(normalizeErrorKind("")).toBe("unknown");
      expect(normalizeErrorKind(null)).toBe("unknown");
      expect(normalizeErrorKind(undefined)).toBe("unknown");
    });

    it("survives a historical event payload whose declared type lies", () => {
      // `events.payload` rows are immutable and predate the vocabulary, so the
      // declared `errorType?: string` is a claim, not a guarantee. The `typeof`
      // guard rather than the type is what has to hold here.
      const numeric = JSON.parse('{"errorType":42}') as { errorType?: string };
      const structured = JSON.parse('{"errorType":{"code":"boom"}}') as { errorType?: string };
      expect(normalizeErrorKind(numeric.errorType)).toBe("unknown");
      expect(normalizeErrorKind(structured.errorType)).toBe("unknown");
      expect(normalizeErrorLabel(numeric.errorType)).toBe("unknown");
    });
  });

  describe("normalizeErrorLabel", () => {
    it("passes through the ten kinds AND the control-plane markers", () => {
      for (const token of [...AGENT_ERROR_KINDS, ...AGENT_ERROR_MARKERS]) {
        expect(normalizeErrorLabel(token)).toBe(token);
      }
    });

    it("keeps the marker round-trip the display surfaces depend on", () => {
      // If this ever collapsed to `unknown`, the copy map's `nudge_loop` arm
      // ("send a message to recover") would become unreachable and the user would
      // be told nothing actionable about a loop-broken agent.
      expect(normalizeErrorLabel("nudge_loop")).toBe("nudge_loop");
      expect(normalizeErrorLabel("execution_repo_invalidated")).toBe("execution_repo_invalidated");
    });

    it("collapses everything else, same as the kind normalizer", () => {
      expect(normalizeErrorLabel(PRODUCTION_BLOB)).toBe("unknown");
      expect(normalizeErrorLabel("")).toBe("unknown");
      expect(normalizeErrorLabel(null)).toBe("unknown");
      expect(normalizeErrorLabel(undefined)).toBe("unknown");
      expect(normalizeErrorLabel("nudge_loop ")).toBe("unknown");
      expect(normalizeErrorLabel("Nudge_Loop")).toBe("unknown");
    });

    it("differs from normalizeErrorKind on exactly the two markers", () => {
      const tokens = [...AGENT_ERROR_KINDS, ...AGENT_ERROR_MARKERS, PRODUCTION_BLOB, ""];
      const disagreements = tokens.filter(
        (token) => normalizeErrorKind(token) !== normalizeErrorLabel(token),
      );
      expect(disagreements).toEqual([...AGENT_ERROR_MARKERS]);
    });
  });

  describe("the retry-reason union", () => {
    it("is a strict subset of the provider kinds — the column can never hold a marker", () => {
      for (const reason of AGENT_RETRY_REASONS) {
        expect(AGENT_ERROR_KINDS as readonly string[]).toContain(reason);
      }
      expect(AGENT_RETRY_REASONS as readonly string[]).not.toContain("unknown");
    });
  });

  describe("truncateByCodePoint", () => {
    it("returns the input untouched when it is already short enough", () => {
      expect(truncateByCodePoint("serverOverloaded", 64)).toBe("serverOverloaded");
      expect(truncateByCodePoint("", 64)).toBe("");
      // Exactly at the limit is not over it.
      expect(truncateByCodePoint("a".repeat(64), 64)).toBe("a".repeat(64));
    });

    it("cuts plain ASCII at the code-point count", () => {
      expect(truncateByCodePoint("a".repeat(500), 400)).toBe("a".repeat(400));
    });

    it("keeps an astral character whole instead of splitting its surrogate pair", () => {
      // This is the whole reason the function exists. `slice(0, 400)` on this
      // input cuts between the emoji's high and low surrogate and leaves a lone
      // surrogate: it survives JSON, renders as U+FFFD, and quietly breaks every
      // later equality check against the runtime's own truncation.
      const mixed = `${"a".repeat(399)}🙂${"b".repeat(50)}`;
      const cut = truncateByCodePoint(mixed, 400);

      expect(cut).toBe(`${"a".repeat(399)}🙂`);
      expect(Array.from(cut)).toHaveLength(400);
      // 399 BMP units + 2 surrogate units. The UTF-16 length is 401, which is why
      // counting `.length` here would be wrong in both directions.
      expect(cut).toHaveLength(401);
      expect(cut.codePointAt(399)).toBe(0x1f642);
      // No unpaired surrogate anywhere in the result.
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut),
      ).toBe(false);
    });

    it("truncates an all-astral string on a code-point boundary", () => {
      // Every scalar is exactly two units, so index 400 already lands on a
      // boundary: a `slice(0, max)` bug would return the wrong COUNT here (200
      // emoji) but could never leave a lone surrogate. Kept as its own case so
      // nobody mistakes an all-astral string for proof that the split-surrogate
      // hazard is covered — the mixed case above is the one that proves that.
      const emoji = "🙂".repeat(500);
      const cut = truncateByCodePoint(emoji, 400);
      expect(Array.from(cut)).toHaveLength(400);
      expect(cut).toBe("🙂".repeat(400));
    });

    it("exposes the two storage widths the ingestion path enforces", () => {
      expect(LAST_ERROR_PROVIDER_CODE_MAX).toBe(64);
      expect(LAST_ERROR_MESSAGE_MAX).toBe(400);
    });
  });
});

describe("describeAgentErrorState", () => {
  const now = new Date("2026-10-23T08:00:00Z");
  const errored = {
    lastErrorKind: "overloaded",
    errorType: "overloaded",
    lastErrorMessage: "Selected model is at capacity.",
    retryNotBefore: null,
  };

  it("says the retries are spent when nothing is armed", () => {
    expect(describeAgentErrorState(errored, now)).toBe(
      "The model provider is overloaded. Automatic retries are spent. Press Start to try again",
    );
  });

  it("names the armed retry's instant", () => {
    expect(
      describeAgentErrorState(
        { ...errored, retryNotBefore: new Date("2026-10-23T08:10:00Z") },
        now,
      ),
    ).toBe("The model provider is overloaded. Retrying automatically (next attempt at 08:10 UTC)");
    expect(
      describeAgentErrorState(
        { ...errored, retryNotBefore: new Date("2026-10-23T07:59:00Z") },
        now,
      ),
    ).toMatch(/\(next attempt due now\)$/);
  });

  it("falls back to the error marker, then to the unclassified copy", () => {
    expect(
      describeAgentErrorState({ ...errored, lastErrorKind: null, errorType: "nudge_loop" }, now),
    ).toMatch(/^Stuck in a loop/);
    expect(
      describeAgentErrorState({ ...errored, lastErrorKind: null, errorType: null }, now),
    ).toMatch(/^The agent stopped on an error we can't classify/);
  });
});
