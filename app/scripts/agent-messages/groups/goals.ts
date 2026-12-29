import type { GoalReviewIntegrationHint } from "@/server/engine/messages";
import {
  formatChildClosedNotice,
  formatChildStatusOnlyNotice,
  formatCollabChildQuestionNotice,
  formatCollabChildReviewNotice,
  formatCollabPlanReviewNotice,
  formatDescendantTaskNotice,
  formatGoalChildQuestionNotice,
  formatGoalChildStatusNotice,
  formatGoalFindingOwnerReviewNotice,
  formatGoalNotice,
  formatGoalPlanReviewNotice,
  formatGoalieChildAssignment,
  formatReplacementRetirementNotice,
  formatReplacementStartFailureNotice,
  formatResultAcceptOutcomeNotice,
} from "@/server/engine/messages";
import {
  ATTEMPT_REF,
  FINDING_REF,
  HEAD_SHA,
  PLAN_REF,
  REPLACEMENT_TASK_REF,
  TASK_REF,
} from "../fixtures";
import { formatTaskRef, formatTodoRef } from "@/lib/unc-ref";
import type { Group } from "../types";

const DESCENDANT_TASK = {
  creatorTaskId: "task_418",
  creatorRef: formatTaskRef("unc", 418),
  creatorNumber: 418,
  creatorTitle: "Move the retry budget to the scheduler",
  createdTaskId: "task_421",
  createdRef: formatTaskRef("unc", 421),
  createdNumber: 421,
  createdTitle: "Delete the adapter's old retry path",
};

const CHILD = {
  projectSlug: "unc",
  childNumber: 418,
  childTitle: "Move the retry budget to the scheduler",
};

/** The goal-side mirror of the child's question, which the parent answers. */
const QUESTION_SEQ = 3;
const QUESTION_REF = formatTodoRef("unc", 417, QUESTION_SEQ);

const RESULT_HINT: GoalReviewIntegrationHint = {
  kind: "result",
  attemptRef: ATTEMPT_REF,
  context: {
    eligibleValidatorRoles: ["reviewer"],
    changes: [
      {
        authorizedChange: "Keep the adapter entry point behind a flag",
        decision: "answer",
        actorKind: "user",
        actorAgentId: null,
        actorUserId: "user_joe",
      },
    ],
  },
};

const COLLAB_CHILD = {
  projectSlug: "unc",
  childNumber: 418,
  childTitle: "Document retry-budget ownership",
};
const COLLAB_RESULT_HINT: GoalReviewIntegrationHint = {
  kind: "result",
  attemptRef: ATTEMPT_REF,
  context: { changes: [] },
};

export const GOALS_GROUP: Group = {
  slug: "goal-orchestration-notices",
  title: "Goal and collab orchestration notices",
  blurb:
    "Goalies and collab coordinators delegate to child tasks and review what comes back without reading a child's terminal. Member-managed children send status and refs without child content; parent-managed children send actionable content in a fixed frame: an instruction naming the next call, then labelled facts with every control character escaped.",
  entries: [
    {
      symbol: "formatChildStatusOnlyNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "A member-managed child reports member approval with only its status and task ref, without its title, summary, questions or findings.",
      senders: ["server/engine/child-status-notice.ts"],
      recipient: "the parent coordinator",
      trigger: "the child's current exact Result attempt receives member approval",
      branches: [],
      variants: [
        {
          label: "member_approved",
          when: "the approved attempt is still the child's current submitted attempt",
          covers: [],
          text: formatChildStatusOnlyNotice({
            status: "member_approved",
            projectSlug: "unc",
            childNumber: CHILD.childNumber,
          }),
        },
      ],
    },
    {
      symbol: "formatChildClosedNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "A child closed with the outcome of its applied terminal fact; a failed child whose content routes to its parent adds the recovery step, since its branch and worktree survive the failure untouched. A failed close that reclaims the child's worktrees (a replacement that could not start) reads only the line.",
      senders: ["server/engine/child-status-notice.ts"],
      recipient: "the parent coordinator",
      trigger:
        "a goal or collab child (or a child whose parent receives status notices) applies a terminal fact; dropped if a later terminal fact or a reopen supersedes it, or if a failed child is retired before delivery. A failed parent-routed child with no parent coordinator to receive it raises a push to the parent owner instead",
      branches: [
        {
          id: "B1",
          when: "completed, cancelled, a failed member-routed child, or a failed close that reclaims the worktrees reads only the line",
          source: "#formatChildClosedNotice",
        },
        {
          id: "B2",
          when: "a failed goal child adds the goalie recovery step",
          source: "#formatChildClosedNotice",
        },
        {
          id: "B3",
          when: "a failed collab child adds the collab recovery step",
          source: "#formatChildClosedNotice",
        },
      ],
      variants: [
        ...(["completed", "cancelled", "failed"] as const).map((outcome) => ({
          label: outcome,
          when:
            outcome === "failed"
              ? "the child failed and its content routes to members"
              : `the child's terminal fact is ${outcome}`,
          covers: ["B1"],
          text: formatChildClosedNotice({
            projectSlug: "unc",
            childNumber: CHILD.childNumber,
            outcome,
          }),
        })),
        {
          label: "failed goal child",
          when: "a parent-routed goal child failed",
          covers: ["B2"],
          text: formatChildClosedNotice({
            projectSlug: "unc",
            childNumber: CHILD.childNumber,
            outcome: "failed",
            recovery: "goal",
          }),
        },
        {
          label: "failed collab child",
          when: "a parent-routed collab child failed",
          covers: ["B3"],
          text: formatChildClosedNotice({
            projectSlug: "unc",
            childNumber: CHILD.childNumber,
            outcome: "failed",
            recovery: "collab",
          }),
        },
      ],
    },
    {
      symbol: "formatResultAcceptOutcomeNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "The final outcome of a parent's deferred acceptance, bound to one exact Result attempt: what happened and what to do next. The status route does not include the child's title or repair feedback.",
      senders: ["server/engine/child-status-notice.ts"],
      recipient: "the parent coordinator",
      trigger:
        "a deferred accept commits, returns for changes, is released unstarted, or ends when the attempt exits",
      branches: [],
      variants: (
        [
          { mode: "content", status: "acceptance_confirmed" },
          {
            mode: "content",
            status: "acceptance_returned",
            reasonCategory: "memory_conflict",
            reason: "Memory conflict: memory 312 must be reconciled.",
          },
          { mode: "content", status: "acceptance_not_applied" },
          { mode: "status", status: "acceptance_confirmed" },
          {
            mode: "status",
            status: "acceptance_returned",
            reasonCategory: "document_conflict",
          },
          { mode: "status", status: "acceptance_not_applied" },
          {
            mode: "status",
            status: "acceptance_ended",
            reasonCategory: "cancelled",
          },
          {
            mode: "status",
            status: "acceptance_ended",
            reasonCategory: "invalidated",
          },
        ] as const
      ).map((variant) => ({
        label: [
          variant.mode,
          variant.status,
          "reasonCategory" in variant ? variant.reasonCategory : undefined,
        ]
          .filter(Boolean)
          .join(" "),
        when: `the parent receives ${variant.status} in ${variant.mode} mode`,
        covers: [],
        text: formatResultAcceptOutcomeNotice({
          ...variant,
          projectSlug: "unc",
          childNumber: CHILD.childNumber,
          ...(variant.mode === "content" ? { childTitle: CHILD.childTitle } : {}),
          attemptRef: ATTEMPT_REF,
        }),
      })),
    },
    {
      symbol: "formatCollabChildQuestionNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "A collab child's question mirrored into a collab-owned question todo, which the collab answers with `todos answer`.",
      senders: ["server/engine/goal-bridge.ts"],
      recipient: "the collab coordinator",
      trigger: "a collab child asks its parent a question",
      branches: [
        {
          id: "B1",
          when: "multiple structured questions become a numbered list",
          source: "#formatCollabChildQuestionNotice",
        },
        {
          id: "B2",
          when: "one or no structured question uses the todo content",
          source: "#formatCollabChildQuestionNotice",
        },
      ],
      variants: [
        {
          label: "One question",
          when: "no structured multi-question list is present",
          covers: ["B2"],
          text: formatCollabChildQuestionNotice({
            ...COLLAB_CHILD,
            content: "Should the decision record include the rollout schedule?",
            questions: null,
          }),
        },
        {
          label: "Several questions",
          when: "the child asks multiple structured questions",
          covers: ["B1"],
          text: formatCollabChildQuestionNotice({
            ...COLLAB_CHILD,
            content: "Two decisions before I continue.",
            questions: [
              { content: "Should the decision record include the rollout schedule?" },
              { content: "Which member should approve the proposed date?" },
            ],
          }),
        },
      ],
    },
    {
      symbol: "formatCollabChildReviewNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "A collab-managed child needs Result review or a question answered without goalie-only instructions.",
      senders: ["server/engine/goal-bridge.ts"],
      recipient: "the collab coordinator",
      trigger: "a collab child submits a Result or escalates a question",
      branches: [
        {
          id: "B1",
          when: "Result review requires member consultation before acceptance",
          source: "#formatCollabChildReviewNotice",
        },
        {
          id: "B2",
          when: "a question escalation names the collab-side question todo",
          source: "#formatCollabChildReviewNotice",
        },
      ],
      variants: [
        {
          label: "Result review",
          when: "the child submitted a Result",
          covers: ["B1"],
          text: formatCollabChildReviewNotice({
            ...COLLAB_CHILD,
            reason: "review",
            reviewHint: COLLAB_RESULT_HINT,
          }),
        },
        {
          label: "Question escalation",
          when: "a question is waiting for the parent",
          covers: ["B2"],
          text: formatCollabChildReviewNotice({
            ...COLLAB_CHILD,
            reason: "escalation",
            questionRef: QUESTION_REF,
            questionSeq: QUESTION_SEQ,
          }),
        },
      ],
    },
    {
      symbol: "formatCollabPlanReviewNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "A collab child's Plan awaits collab parent approval.",
      senders: ["server/engine/goal-bridge.ts"],
      recipient: "the collab coordinator",
      trigger: "a collab child submits a Plan requiring parent approval",
      branches: [],
      variants: [
        {
          label: "Plan awaiting parent approval",
          when: "always",
          covers: [],
          text: formatCollabPlanReviewNotice({
            ref: PLAN_REF,
            projectSlug: COLLAB_CHILD.projectSlug,
            childNumber: COLLAB_CHILD.childNumber,
          }),
        },
      ],
    },
    {
      symbol: "formatGoalieChildAssignment",
      module: "notices.ts",
      onBarrel: true,
      what: "The goalie's request_changes assignment, forwarded to a child coordinator.",
      senders: ["server/engine/goal-tools.ts"],
      recipient: "the child task's coordinator",
      trigger: "the goalie requests changes on a child task",
      branches: [],
      variants: [
        {
          label: "Assignment",
          when: "always",
          covers: [],
          text: formatGoalieChildAssignment(
            "Bound the retry budget at five attempts, then resubmit.",
          ),
        },
      ],
    },
    {
      symbol: "formatGoalNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "The frame every goal notice is built from.",
      senders: ["embedded by the goal notices below"],
      recipient: "the goalie",
      trigger: "any goal notice",
      branches: [
        {
          id: "B1",
          when: "every detail line passes the C0/DEL escaper, which preserves line feeds",
          source: "#formatGoalNotice",
        },
      ],
      notes: [
        "Labelled readable text, deliberately not a JSON envelope and not boundary markers. Children are identified by task ref and title.",
      ],
      variants: [
        {
          label: "Frame with an escaped control character",
          when: "a detail line carries a carriage return and a DEL; both are rewritten, the newline is kept",
          covers: ["B1"],
          text: formatGoalNotice("A goal child needs attention.", [
            `child: ${formatTaskRef("unc", 418)} (Move the retry budget)`,
            "note: first line\rsecond line",
            "status: review",
          ]),
        },
      ],
    },
    {
      symbol: "formatGoalChildStatusNotice",
      module: "notices.ts",
      onBarrel: true,
      what: 'A child reached a state the goalie has to act on. Two reasons, and each names the exact next call, because "a child settled into review" is not by itself actionable.',
      senders: ["server/engine/goal-bridge.ts"],
      recipient: "the goalie",
      trigger:
        "a goal child enters review, or its question is mirrored into a goalie-owned question todo",
      notes: [
        "The escalation notice names the goal-side question todo that mirrors the child's question and directs the goalie to `todos answer ID --content TEXT`, using the goal-side todo number. That todo carries `formatGoalChildQuestionNotice`; answering it propagates the recorded answer to the child.",
        "A Result review names only the exact attempt: its summary, items, branch, head and frozen evidence come from `read` on the attempt and its item refs. Eligible validator roles and recorded scope changes stay inline because no read returns them.",
      ],
      branches: [
        {
          id: "B1",
          when: "`review` asks to read the attempt, then validation and accept or request changes",
          source: "#formatGoalChildStatusNotice",
        },
        {
          id: "B2",
          when: "`escalation` names the goal-side question todo",
          source: "#formatGoalChildStatusNotice",
        },
        {
          id: "B3",
          when: "no review hint omits the review row and reads the child",
          source: "#formatGoalChildStatusNotice",
        },
        {
          id: "B4",
          when: "a legacy branch hint with a head sha",
          source: "#formatGoalChildStatusNotice",
        },
        {
          id: "B5",
          when: "a legacy branch hint without one",
          source: "#formatGoalChildStatusNotice",
        },
        {
          id: "B6",
          when: "recorded scope changes are listed after the review row",
          source: "#formatGoalChildStatusNotice",
        },
        {
          id: "B7",
          when: "a running validation round says to wait",
          source: "#formatGoalChildStatusNotice",
        },
        {
          id: "B8",
          when: "a settled goalie round asks to review it before deciding",
          source: "#formatGoalChildStatusNotice",
        },
      ],
      variants: [
        {
          label: "Child in review",
          when: '`reason: "review"`',
          covers: ["B1", "B6"],
          text: formatGoalChildStatusNotice({
            ...CHILD,
            reason: "review",
            reviewHint: RESULT_HINT,
          }),
        },
        {
          label: "Child escalated",
          when: '`reason: "escalation"`',
          covers: ["B2"],
          text: formatGoalChildStatusNotice({
            ...CHILD,
            reason: "escalation",
            questionRef: QUESTION_REF,
            questionSeq: QUESTION_SEQ,
          }),
        },
      ],
      fragments: [
        {
          label: "Validation running",
          when: "a validation round on the exact attempt is still running",
          covers: ["B7"],
          text: formatGoalChildStatusNotice({
            ...CHILD,
            reason: "review",
            reviewHint: {
              ...RESULT_HINT,
              validation: {
                round: {
                  id: "round_9",
                  status: "running",
                  requesters: ["goalie"],
                  passRefs: [],
                  reason: null,
                },
                lastCancelled: null,
                hasSettledGoalieRound: false,
              },
              context: { eligibleValidatorRoles: ["reviewer"], changes: [] },
            },
          }),
        },
        {
          label: "Validation settled",
          when: "a goalie validation round has settled",
          covers: ["B8"],
          text: formatGoalChildStatusNotice({
            ...CHILD,
            reason: "review",
            reviewHint: {
              ...RESULT_HINT,
              validation: { round: null, lastCancelled: null, hasSettledGoalieRound: true },
              context: { eligibleValidatorRoles: ["reviewer"], changes: [] },
            },
          }),
        },
        {
          label: "Legacy branch hint, with sha",
          when: "a pre-Result child that only has a branch",
          covers: ["B4"],
          text: formatGoalChildStatusNotice({
            ...CHILD,
            reason: "review",
            reviewHint: {
              kind: "legacy_branch",
              branch: "unc/retry-budget-418/coordinator",
              headSha: HEAD_SHA,
            },
          }),
        },
        {
          label: "Legacy branch hint, no sha",
          when: "the head could not be resolved",
          covers: ["B5"],
          text: formatGoalChildStatusNotice({
            ...CHILD,
            reason: "review",
            reviewHint: {
              kind: "legacy_branch",
              branch: "unc/retry-budget-418/coordinator",
              headSha: null,
            },
          }),
        },
        {
          label: "No review hint",
          when: "a review with neither a Result nor a branch",
          covers: ["B3"],
          text: formatGoalChildStatusNotice({ ...CHILD, reason: "review", reviewHint: null }),
        },
      ],
    },
    {
      symbol: "formatGoalChildQuestionNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "The content of the goalie-owned question todo mirrored from a child's user-targeted question. The goalie answers this todo with `todos answer`.",
      senders: ["server/engine/goal-bridge.ts"],
      recipient: "the goalie",
      trigger: "a goal child raises a question that routes to the goalie",
      branches: [
        {
          id: "B1",
          when: "more than one question becomes a numbered list",
          source: "#formatGoalChildQuestionNotice",
        },
        {
          id: "B2",
          when: "one or none falls back to the todo content",
          source: "#formatGoalChildQuestionNotice",
        },
      ],
      variants: [
        {
          label: "One question",
          when: "a single question, or none recorded structurally",
          covers: ["B2"],
          text: formatGoalChildQuestionNotice({
            ...CHILD,
            content: "Does the flag default on for existing projects?",
            questions: null,
          }),
        },
        {
          label: "Several questions",
          when: "a structured multi-question ask",
          covers: ["B1"],
          text: formatGoalChildQuestionNotice({
            ...CHILD,
            content: "Two things before I continue.",
            questions: [
              { content: "Does the flag default on for existing projects?" },
              { content: "Should the old adapter path be deleted in this task or a follow-up?" },
            ],
          }),
        },
      ],
    },
    {
      symbol: "formatDescendantTaskNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "Something under a goal or collab filed a backlog task. Its coordinator has to triage it, because the owner cannot be marked reached or completed while that draft is still pending.",
      senders: ["server/engine/goal-bridge.ts"],
      recipient: "the goalie or the collab coordinator",
      trigger: "a descendant of the goal or collab calls `create_task`",
      branches: [
        {
          id: "B1",
          when: "a goal owner triages into a goal wave, cancellation, or the user backlog",
          source: "#formatDescendantTaskNotice",
        },
        {
          id: "B2",
          when: "a collab owner folds into a child, cancels, or promotes to the user backlog",
          source: "#formatDescendantTaskNotice",
        },
      ],
      variants: [
        {
          label: "Goal descendant task created",
          when: "the owner is a goal",
          covers: ["B1"],
          text: formatDescendantTaskNotice({ ownerKind: "goal", ...DESCENDANT_TASK }),
        },
        {
          label: "Collab descendant task created",
          when: "the owner is a collab",
          covers: ["B2"],
          text: formatDescendantTaskNotice({ ownerKind: "collab", ...DESCENDANT_TASK }),
        },
      ],
    },
    {
      symbol: "formatGoalPlanReviewNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "A goal child submitted a plan and cannot proceed without goalie approval. Goal validation is mandatory here even when the child's own validation already passed.",
      senders: ["server/engine/goal-bridge.ts"],
      recipient: "the goalie",
      trigger: "a core goal child submits a plan revision",
      branches: [],
      notes: [
        "The middle section is `formatGoalReviewContext`; see its entry for the branches it contributes.",
      ],
      variants: [
        {
          label: "Plan awaiting goalie approval",
          when: "always",
          covers: [],
          text: formatGoalPlanReviewNotice(
            { ref: PLAN_REF, projectSlug: CHILD.projectSlug, childNumber: CHILD.childNumber },
            {
              eligibleValidatorRoles: ["reviewer", "security"],
              changes: [
                {
                  authorizedChange: "Keep the adapter entry point behind a flag",
                  decision: "answer",
                  actorKind: "user",
                  actorAgentId: null,
                  actorUserId: "user_joe",
                },
              ],
            },
          ),
        },
      ],
    },
    {
      symbol: "formatGoalFindingOwnerReviewNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "A child finding was escalated to its goalie or collab parent as owner.",
      senders: ["server/engine/goal-bridge.ts"],
      recipient: "the parent coordinator",
      trigger:
        "a child coordinator records `needs_decision` and its content parent owns the decision",
      branches: [
        {
          id: "B1",
          when: "a null question reads `none`",
          source: "#formatGoalFindingOwnerReviewNotice",
        },
        {
          id: "B2",
          when: "severity is BLOCKER, MAJOR or MINOR",
          source: "#formatGoalFindingOwnerReviewNotice",
        },
        {
          id: "B3",
          when: "a null detail omits the detail lines",
          source: "#formatGoalFindingOwnerReviewNotice",
        },
        {
          id: "B4",
          when: "each option is listed by number",
          source: "#formatGoalFindingOwnerReviewNotice",
        },
        {
          id: "B5",
          when: "a collab parent receives member-consultation guidance instead of goalie merge instructions",
          source: "#formatGoalFindingOwnerReviewNotice",
        },
      ],
      variants: [
        {
          label: "Collab-owned decision",
          when: "the child's content parent is a collab",
          covers: ["B5"],
          text: formatGoalFindingOwnerReviewNotice({
            parentKind: "collab",
            ref: FINDING_REF,
            severity: "MAJOR",
            title: "The proposed rollout date needs member approval",
            detail: "The assignment does not authorize the proposed schedule.",
            path: null,
            decision: "needs_decision",
            proposal: "Should the decision record include the proposed date?",
            options: ["Include the date approved by members.", "Leave the date undecided."],
          }),
        },
        {
          label: "With a question and options",
          when: "the child coordinator escalated with its question and choices",
          covers: ["B2", "B4"],
          text: formatGoalFindingOwnerReviewNotice({
            ref: FINDING_REF,
            severity: "MAJOR",
            title: "Catalogue scope goes past the approved plan",
            detail:
              "The plan approved the twelve barrel modules.\nThe catalogue also covers two that are not on it.",
            path: "app/scripts/agent-messages/groups/validation.ts",
            decision: "needs_decision",
            proposal: "Should the catalogue cover the two off-barrel modules?",
            options: [
              "Include the two off-barrel modules in this task.",
              "Keep the catalogue to the twelve barrel modules.",
            ],
          }),
        },
        {
          label: "No question, no detail",
          when: "a legacy escalation with neither question nor options",
          covers: ["B1", "B3"],
          text: formatGoalFindingOwnerReviewNotice({
            ref: FINDING_REF,
            severity: "BLOCKER",
            title: "The approved plan does not cover this change",
            detail: null,
            path: null,
            decision: "needs_decision",
            proposal: null,
          }),
        },
      ],
    },
    {
      symbol: "formatReplacementStartFailureNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "A replacement child died before it consumed its first assignment. Ends by naming the retry call, because otherwise the goalie has a dead child and no obvious way forward.",
      senders: ["server/engine/goal-child-replacement-start-failure.ts"],
      recipient: "the goalie",
      trigger: "a replacement child fails before its first assignment",
      branches: [],
      variants: [
        {
          label: "Replacement failed to start",
          when: "always",
          covers: [],
          text: formatReplacementStartFailureNotice({
            replacementRef: REPLACEMENT_TASK_REF,
            sourceTaskRef: TASK_REF,
            sourceResultRef: ATTEMPT_REF,
            reason: "worktree creation failed: no space left on device",
          }),
        },
      ],
    },
    {
      symbol: "formatReplacementRetirementNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "A replacement child retired in a way nothing can recover from.",
      senders: ["server/engine/goal-child-replacement-retirement.ts"],
      recipient:
        "the goalie — `notifyGoalie` resolves the goal task's coordinator and passes this as the `deliverOrQueueToAgent` payload (`server/engine/goal-child-replacement-retirement.ts#notifyGoalie`)",
      trigger: "a replacement child retires unrecoverably",
      branches: [],
      variants: [
        {
          label: "Retirement code",
          when: "always",
          covers: [],
          text: formatReplacementRetirementNotice("worktree_unrecoverable", "task_418"),
        },
      ],
    },
  ],
};
