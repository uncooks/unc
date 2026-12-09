import { GOAL_DOCUMENT_ENTRIES } from "./goal-documents";
import { formatDocumentProposalRef } from "@/lib/unc-ref";
import {
  GOAL_TIP_RESUBMIT_NEXT_STEP,
  RESULT_DOCUMENT_BASE_CONFLICT_MESSAGE,
  RESULT_DOCUMENT_PARTIAL_PROVIDER_MESSAGE,
  resultDocumentPostmergeMessage,
  staleDocumentProposalBaseMessage,
} from "@/server/engine/results/document-repair";
import { FROZEN_INPUT_CHANGE_REASONS } from "@/server/engine/results/invalidation";
import { sample, sourceEntry } from "../render-fixtures";
import type { ResultIncludeErrorCode } from "@/server/engine/messages";
import type { ResultAssessmentSafetyBlocker } from "@/server/engine/results/assessment-safety";
import {
  GOAL_DOCUMENT_STAGING_CLOSED_MESSAGE,
  RESULT_ACCEPT_PENDING_MESSAGE,
  formatResultCarriedDocumentBlocked,
  formatResultCarriedItemRefused,
  formatGoalReopenedResultClosedMessage,
  formatResultExcludeError,
  formatResultIncludeError,
  formatResultIncludeUnreadRevisionError,
  formatResultInvalidatedMessage,
  formatResultReviewExitedMessage,
  formatWorkerIntegrationGapMessage,
  formatDiffEntityRefRefusal,
  resultAssessmentSafetyMessage,
  resultReviewAbandonmentRefusal,
} from "@/server/engine/messages";
import {
  DOCUMENT_PROPOSAL_REF,
  DOCUMENT_REF,
  DOCUMENT_REVISION_REF,
  NEXT_DOCUMENT_REVISION_REF,
  OLDER_SHA,
} from "../fixtures";
import type { Group } from "../types";

const GOAL_TIP_PROPOSAL_REF = formatDocumentProposalRef("unc", 12, 4, 4);

const SAFETY_BLOCKERS: ResultAssessmentSafetyBlocker[] = [
  "result_snapshot_stale",
  "worker_work_unintegrated",
  "worker_dream_pending",
  "worker_not_stopped",
  "coordinator_dream_pending",
];

const INCLUDE_CODES: ResultIncludeErrorCode[] = [
  "invalid_ref",
  "document_not_found",
  "stale_document_revision",
  "document_content_missing",
  "document_unrelated",
  "unknown_ref_type",
  "observation_not_found",
  "observation_content_missing",
  "stale_observation",
  "observation_unrelated",
  "observation_revision_unauthorized",
];

export const RESULTS_GROUP: Group = {
  slug: "results",
  title: "Results",
  blurb:
    "Result submission refusals and invalidations identify the violated gate and the next action.",
  entries: [
    ...GOAL_DOCUMENT_ENTRIES,
    {
      symbol: "RESULT_ACCEPT_PENDING_MESSAGE",
      module: "results.ts",
      onBarrel: true,
      what: "Deferred application admits the parent's accept without settling it.",
      senders: ["server/mcp/tools/goalie.ts"],
      recipient: "the goalie or collab coordinator",
      trigger: "`accept` schedules application of the exact attempt's documents or memories",
      branches: [],
      variants: [sample("Accepted pending", RESULT_ACCEPT_PENDING_MESSAGE)],
    },
    {
      symbol: "resultReviewAbandonmentRefusal",
      module: "results.ts",
      onBarrel: true,
      what: "The refusal associated with a retained acceptance command that ended without committing.",
      senders: ["server/engine/results/review.ts", "server/task-state/command-outcome.ts"],
      recipient: "the caller replaying the exact acceptance command",
      trigger: "the pending acceptance review is abandoned",
      branches: [],
      variants: [
        "converted_to_changes_requested",
        "result_cancelled",
        "result_invalidated",
        "parent_deleted",
        "document_application_owner_dead",
      ].map((code) => sample(code, resultReviewAbandonmentRefusal(code))),
    },
    {
      symbol: "GOAL_DOCUMENT_STAGING_CLOSED_MESSAGE",
      module: "results.ts",
      onBarrel: true,
      what: "A child cannot stage document changes into a terminal or archived goal.",
      senders: ["server/engine/goal-document-staging.ts"],
      recipient: "the accepting member or goalie",
      trigger: "child acceptance finds its owning goal closed under the goal-first task lock",
      branches: [],
      variants: [
        {
          label: "Closed goal",
          when: "always",
          covers: [],
          text: GOAL_DOCUMENT_STAGING_CLOSED_MESSAGE,
        },
      ],
    },
    sourceEntry(
      "RESULT_DOCUMENT_BASE_CONFLICT_MESSAGE",
      "server/engine/results/document-repair.ts",
      "The approved document moved past the proposal's base before acceptance.",
      [sample("Base moved", RESULT_DOCUMENT_BASE_CONFLICT_MESSAGE(DOCUMENT_REF))],
      ["server/engine/results/review.ts"],
    ),
    sourceEntry(
      "RESULT_DOCUMENT_PARTIAL_PROVIDER_MESSAGE",
      "server/engine/results/document-repair.ts",
      "Some provider document writes were confirmed before the Result failed.",
      [sample("Partial provider writes", RESULT_DOCUMENT_PARTIAL_PROVIDER_MESSAGE)],
      ["server/engine/results/provider-document-application.ts"],
    ),
    sourceEntry(
      "resultDocumentPostmergeMessage",
      "server/engine/results/document-repair.ts",
      "A merged code Result reopens for post-merge document repair.",
      [sample("Post-merge repair", resultDocumentPostmergeMessage(OLDER_SHA))],
      ["server/engine/results/provider-document-application.ts"],
    ),
    sourceEntry(
      "staleDocumentProposalBaseMessage",
      "server/engine/results/document-repair.ts",
      "An included proposal is stale against the private goal tip.",
      [
        sample(
          "Stale private goal base",
          staleDocumentProposalBaseMessage({
            ref: DOCUMENT_PROPOSAL_REF,
            documentRef: DOCUMENT_REF,
            baseVersion: 4,
            currentVersion: 4,
            goalTipProposalRef: GOAL_TIP_PROPOSAL_REF,
            nextStep: GOAL_TIP_RESUBMIT_NEXT_STEP,
          }),
        ),
      ],
      ["server/engine/results/items.ts", "server/engine/results/review.ts"],
    ),
    {
      symbol: "formatResultInvalidatedMessage",
      module: "notices.ts",
      onBarrel: true,
      what: "A submitted Result stopped being valid before it was accepted. The reason names the frozen input that changed.",
      senders: ["server/engine/results/invalidation.ts"],
      recipient: "the submitting coordinator",
      trigger: "a pending Result is invalidated",
      branches: [],
      variants: [
        {
          label: "Invalidated",
          when: "always",
          covers: [],
          text: formatResultInvalidatedMessage(FROZEN_INPUT_CHANGE_REASONS.newerArtifact),
        },
      ],
    },
    {
      symbol: "formatResultReviewExitedMessage",
      module: "notices.ts",
      onBarrel: true,
      what: "Something took the task out of Result review before anyone decided: a user chat message, a new assignment, a revived worker.",
      senders: ["server/engine/review.ts"],
      recipient: "the submitting coordinator",
      trigger:
        "an input or action resumes execution while a submitted Result attempt owns the review",
      branches: [
        {
          id: "B1",
          when: "a goal returns to assessment before resubmitting",
          source: "#formatResultReviewExitedMessage",
        },
        {
          id: "B2",
          when: "an ordinary task resubmits directly",
          source: "#formatResultReviewExitedMessage",
        },
      ],
      variants: [
        {
          label: "Ordinary task",
          when: "the task is not a goal",
          covers: ["B2"],
          text: formatResultReviewExitedMessage({ goal: false }),
        },
        {
          label: "Goal",
          when: "the task is a goal",
          covers: ["B1"],
          text: formatResultReviewExitedMessage({ goal: true }),
        },
      ],
    },
    {
      symbol: "formatGoalReopenedResultClosedMessage",
      module: "notices.ts",
      onBarrel: true,
      what: "The goalie lowered goal progress with `set_task_progress` while its submitted goal Result was in review, which invalidates that Result.",
      senders: ["server/engine/review.ts"],
      recipient: "the goalie",
      trigger:
        "`set_task_progress` below 100 reopens a goal whose submitted Result owns the review",
      branches: [],
      variants: [
        {
          label: "Goal reopened",
          when: "always",
          covers: [],
          text: formatGoalReopenedResultClosedMessage(),
        },
      ],
    },
    {
      symbol: "resultAssessmentSafetyMessage",
      module: "results.ts",
      onBarrel: true,
      what: "Why a Result cannot be assessed yet. Three of the five are about memory review: a worker's dream is its last chance to write down what it learned, and accepting a Result before it runs loses that permanently.",
      senders: ["server/engine/goal-tools.ts", "server/engine/results/review.ts"],
      recipient: "the coordinator, as a refusal reason",
      trigger: "Result acceptance is attempted while a safety condition holds",
      branches: SAFETY_BLOCKERS.map((code, index) => ({
        id: `B${String(index + 1)}`,
        when: `\`${code}\``,
        source: "#resultAssessmentSafetyMessage",
      })),
      variants: [],
      table: {
        header: ["Blocker", "Message"],
        rows: SAFETY_BLOCKERS.map((code): [string, string] => [
          code,
          resultAssessmentSafetyMessage(code),
        ]),
        covers: SAFETY_BLOCKERS.map((_, index) => `B${String(index + 1)}`),
      },
    },
    {
      symbol: "formatResultIncludeError",
      module: "results.ts",
      onBarrel: true,
      what: "An explicit include on `submit_result` that cannot be accepted. Eleven codes, split evenly between documents and provider observations, because the two fail in the same ways for different reasons.",
      senders: ["server/engine/results/items.ts"],
      recipient: "the submitting coordinator, as a tool error",
      trigger: "`submit_result` with an include that does not resolve",
      branches: INCLUDE_CODES.map((code, index) => ({
        id: `B${String(index + 1)}`,
        when: `\`${code}\``,
        source: "#formatResultIncludeError",
      })),
      notes: [
        "Rendered against a sample document proposal ref; the ref is always appended verbatim.",
      ],
      variants: [],
      table: {
        header: ["Code", "Message"],
        rows: INCLUDE_CODES.map((code): [string, string] => [
          code,
          formatResultIncludeError(code, DOCUMENT_PROPOSAL_REF),
        ]),
        covers: INCLUDE_CODES.map((_, index) => `B${String(index + 1)}`),
      },
    },
    {
      symbol: "formatResultIncludeUnreadRevisionError",
      module: "results.ts",
      onBarrel: true,
      what: "An include names the current revision of a document the task has attached, but the attachment's last read is an older revision. Names both revisions and the recovery: read again, then submit what was read.",
      senders: ["server/engine/results/items.ts"],
      recipient: "the submitting coordinator, as a tool error",
      trigger:
        "`submit_result` with a revision newer than the task's last read, such as a Canvas write that merged a Slack edit",
      branches: [],
      variants: [
        {
          label: "Unread revision",
          when: "always",
          covers: [],
          text: formatResultIncludeUnreadRevisionError(
            NEXT_DOCUMENT_REVISION_REF,
            DOCUMENT_REVISION_REF,
          ),
        },
      ],
    },
    {
      symbol: "formatWorkerIntegrationGapMessage",
      module: "results.ts",
      onBarrel: true,
      what: "Worker commits are newer than the coordinator's, which means work exists that the Result does not contain.",
      senders: ["server/engine/results/service.ts"],
      recipient: "the submitting coordinator, as a tool error",
      trigger: "`submit_result` with unintegrated worker commits",
      branches: [
        { id: "B1", when: "one commit is singular", source: "#formatWorkerIntegrationGapMessage" },
        { id: "B2", when: "several are plural", source: "#formatWorkerIntegrationGapMessage" },
        {
          id: "B3",
          when: "an empty sha drops the `starting at` clause",
          source: "#formatWorkerIntegrationGapMessage",
        },
      ],
      variants: [
        {
          label: "One commit",
          when: "a single unintegrated commit",
          covers: ["B1"],
          text: formatWorkerIntegrationGapMessage({ count: 1, oldestSha: OLDER_SHA }),
        },
        {
          label: "Several commits",
          when: "more than one",
          covers: ["B2"],
          text: formatWorkerIntegrationGapMessage({ count: 3, oldestSha: OLDER_SHA }),
        },
        {
          label: "Sha unknown",
          when: "the oldest sha could not be resolved",
          covers: ["B3"],
          text: formatWorkerIntegrationGapMessage({ count: 2, oldestSha: "" }),
        },
      ],
    },
    {
      symbol: "formatDiffEntityRefRefusal",
      module: "results.ts",
      onBarrel: true,
      what: "The first `submit_result` whose task diff adds unc refs.",
      senders: ["server/engine/results/service.ts"],
      recipient: "the submitting coordinator, as a tool error",
      trigger: "The first `submit_result` whose task diff adds unc refs.",
      branches: [
        { id: "B1", when: "the first 20 hits are listed", source: "#formatDiffEntityRefRefusal" },
        { id: "B2", when: "the rest are counted", source: "#formatDiffEntityRefRefusal" },
      ],
      variants: [
        {
          label: "Overflow",
          when: "always",
          covers: ["B1", "B2"],
          text: formatDiffEntityRefRefusal([{ path: "src/a.ts", line: 7, ref: "memory://12" }], 3),
        },
      ],
    },
    {
      symbol: "formatResultExcludeError",
      module: "results.ts",
      onBarrel: true,
      what: "An `exclude` ref of `submit_result` cannot apply. `exclude` names documents of the previous attempt to leave out of a resubmission.",
      senders: ["server/engine/results/items.ts"],
      recipient: "the submitting coordinator, as a tool error",
      trigger:
        "`submit_result` with `exclude` on a first attempt, naming no document of the previous attempt, or naming a document also in `include`",
      branches: [
        { id: "B1", when: "first attempt of the Result", source: "#formatResultExcludeError" },
        {
          id: "B2",
          when: "no previous-attempt document matches",
          source: "#formatResultExcludeError",
        },
        { id: "B3", when: "the document is also included", source: "#formatResultExcludeError" },
      ],
      variants: [
        {
          label: "First attempt",
          when: "the Result has no previous attempt",
          covers: ["B1"],
          text: formatResultExcludeError("first_attempt", DOCUMENT_REF),
        },
        {
          label: "Nothing to exclude",
          when: "the previous attempt has no item for that document",
          covers: ["B2"],
          text: formatResultExcludeError("nothing_to_exclude", DOCUMENT_REF),
        },
        {
          label: "Also included",
          when: "the same document is in `include`",
          covers: ["B3"],
          text: formatResultExcludeError("also_included", DOCUMENT_REF),
        },
      ],
    },
    {
      symbol: "formatResultCarriedDocumentBlocked",
      module: "results.ts",
      onBarrel: true,
      what: "A resubmission carries every document of the previous attempt it does not include or exclude. This one cannot carry, because its proposal is no longer pending (a native base conflict marks it `conflicted`).",
      senders: ["server/engine/results/items.ts"],
      recipient: "the submitting coordinator, as a tool error",
      trigger:
        "`submit_result` that neither includes nor excludes a document whose previous-attempt proposal is conflicted, rejected, cancelled or invalidated",
      branches: [],
      variants: [
        {
          label: "Conflicted proposal",
          when: "acceptance found the proposal base stale",
          covers: [],
          text: formatResultCarriedDocumentBlocked({
            documentRef: DOCUMENT_REF,
            sourceRef: DOCUMENT_PROPOSAL_REF,
            proposalState: "conflicted",
            attemptNumber: 2,
          }),
        },
      ],
    },
    {
      symbol: "formatResultCarriedItemRefused",
      module: "results.ts",
      onBarrel: true,
      what: "A ref carried from the previous attempt failed the same check an explicit include gets. The reason is that check's own refusal.",
      senders: ["server/engine/results/items.ts"],
      recipient: "the submitting coordinator, as a tool error",
      trigger:
        "`submit_result` carrying a proposal whose base moved, a revision that is no longer current, or a stale observation",
      branches: [],
      variants: [
        {
          label: "Stale revision",
          when: "the document moved past the carried revision",
          covers: [],
          text: formatResultCarriedItemRefused({
            ref: DOCUMENT_REVISION_REF,
            attemptNumber: 2,
            reason: formatResultIncludeError("stale_document_revision", DOCUMENT_REVISION_REF),
          }),
        },
      ],
    },
  ],
};
