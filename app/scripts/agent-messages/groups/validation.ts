import type { SettlementPass } from "@/server/engine/messages";
import {
  GOAL_PLAN_VALIDATION_ASSIGNMENT,
  formatChildValidationSettlementNotice,
  formatFindingBlocks,
  formatFindingDecisionMessage,
  formatFindingDecisionNotice,
  formatFindingCommentNotice,
  formatFindingRejectNotice,
  formatFindingLines,
  formatFreshPlanValidationAssignment,
  formatFrozenResultValidationAssignment,
  formatGoalAgentCapRefusal,
  formatGoalReviewContext,
  formatGoalieFindingDecisionNotice,
  formatGoalieValidationSettlementNotice,
  GOALIE_UNAVAILABLE_REVIEWER_RECOVERY,
  formatMemoryReverificationAssignment,
  formatPlanValidationAssignment,
  formatQuestionDispositionFollowup,
  formatReverificationAssignment,
  formatReverificationUnavailableMessage,
  formatSubmissionOutlook,
  formatValidationBudgetFailureReason,
  formatValidationMemoryChanges,
  formatValidatorAssignment,
  formatValidationSettlementPass,
  formatValidationUserInstructions,
} from "@/server/engine/messages";
import {
  COORDINATOR_FINDING_DECISION_GUIDANCE,
  FINDING_DECISION_WAIT_GUIDANCE,
  GOALIE_FINDING_DECISION_GUIDANCE,
  GOALIE_OWN_PLAN_FINDING_GUIDANCE,
  formatFindingDecisionReceiptGuidance,
} from "@/server/engine/messages/finding-decision-guidance";
import { renderGoalChildFindingPacket } from "@/server/engine/messages";
import {
  summarizeChangelog,
  type ChangelogRowWithSeq,
} from "@/server/engine/memory/changelog-lines";
import {
  ATTEMPT_REF,
  BRANCH,
  FINDING_REF,
  GOAL_TASK_REF,
  PLAN_REF,
  RESULT_ITEM_REFS,
  SECOND_FINDING_REF,
  SECOND_VALIDATION_REF,
  TASK_REF,
  THIRD_FINDING_REF,
  VALIDATION_REF,
  WIREFRAME_REVISION_REF,
  resultItemLine,
} from "../fixtures";
import type { Group } from "../types";
import type { SubmissionOutlook } from "@/server/engine/messages";

const DETAIL =
  "The renderer right-trims every emitted line before asserting stability, so a block\ncannot hold the formatter's real bytes.\n\nMove the degenerate states out of the block path.";

function pass(overrides: Partial<SettlementPass> = {}): SettlementPass {
  return {
    validationId: "val_1",
    validationRef: VALIDATION_REF,
    status: "completed",
    requestedRoleSlug: "reviewer",
    requesterKind: "system",
    requestedByAgentId: null,
    requesterUserId: null,
    requesterTaskId: null,
    summary: "Two shape problems, both in the renderer rather than the catalogue.",
    findings: [
      {
        id: "f1",
        ref: FINDING_REF,
        severity: "MAJOR",
        title: "The renderer edits the bytes it claims to quote",
        detail: DETAIL,
        path: "app/scripts/render-agent-messages.ts",
        refs: [],
        decisionStatus: null,
        proposal: null,
      },
    ],
    ...overrides,
  };
}

const CHANGES = [
  {
    authorizedChange: "Catalogue the two off-barrel modules as well",
    decision: "answer",
    actorKind: "user",
    actorAgentId: null,
    actorUserId: "user_joe",
  },
  {
    authorizedChange: "Drop the stale-comment edit",
    decision: "reject",
    actorKind: "goalie",
    actorAgentId: 42,
    actorUserId: null,
  },
];

function memoryChange(
  seq: number,
  action: "memory-created" | "memory-deleted",
  status: "applied" | "staged",
  description: { old: string | null; new: string | null },
): ChangelogRowWithSeq {
  return {
    memoryId: `memory-${String(seq)}`,
    action,
    diff: { type: "memory", description },
    rationale: "Record the change",
    status: status === "staged" ? "pending" : "applied",
    projectId: "project-1",
    seq,
    memorySeq: seq,
  };
}

export const VALIDATION_GROUP: Group = {
  slug: "validation-and-findings",
  title: "Validation and findings",
  blurb:
    "Plan and Result findings distinguish repair obligations, recorded disagreements with the validator, and decisions only a person can make.",
  entries: [
    {
      symbol: "GOAL_PLAN_VALIDATION_ASSIGNMENT",
      module: "validation.ts",
      onBarrel: true,
      what: "The browser's manual own-goal Plan review assignment.",
      senders: ["server/trpc/routers/task-orchestration.ts"],
      recipient: "the goal's Plan validator",
      trigger: "the user validates a pending goal Plan",
      branches: [],
      variants: [
        {
          label: "Pending goal Plan",
          when: "always",
          covers: [],
          text: GOAL_PLAN_VALIDATION_ASSIGNMENT,
        },
      ],
    },
    {
      symbol: "formatValidatorAssignment",
      module: "validation.ts",
      onBarrel: true,
      what: "The ref header every validator assignment opens with.",
      notes: [
        "Wraps the pass brief (formatPlanValidationAssignment, formatFreshPlanValidationAssignment, or Result briefs). A plan pass ends with the memory scope line; a Result pass ends with the memory section when it has changes.",
      ],
      senders: ["server/engine/validation-assignment.ts"],
      recipient: "the validator",
      trigger: "any plan or Result validation pass is dispatched",
      branches: [
        {
          id: "B1",
          when: "memory change lines follow a Result brief",
          source: "#formatValidatorAssignment",
        },
        {
          id: "B2",
          when: "previous completed validation refs exist",
          source: "#formatValidatorAssignment",
        },
        {
          id: "B3",
          when: "plan target appends the memory scope line",
          source: "#formatValidatorAssignment",
        },
      ],
      variants: [
        {
          label: "Plan pass",
          when: "a plan target",
          covers: ["B3"],
          text: formatValidatorAssignment({
            taskRef: TASK_REF,
            previousValidationRefs: [],
            targetRef: PLAN_REF,
            targetKind: "plan",
            content: formatPlanValidationAssignment(PLAN_REF),
            memoryChangeLines: [],
          }),
        },
        {
          label: "Plan pass with previous validations",
          when: "completed passes from previous rounds exist",
          covers: ["B2", "B3"],
          text: formatValidatorAssignment({
            taskRef: TASK_REF,
            previousValidationRefs: [VALIDATION_REF, SECOND_VALIDATION_REF],
            targetRef: PLAN_REF,
            targetKind: "plan",
            content: formatPlanValidationAssignment(PLAN_REF),
            memoryChangeLines: [],
          }),
        },
      ],
      fragments: [
        {
          label: "Memory changes",
          when: "a Result pass on a memory-enabled solo task whose pending memory-change list is nonempty",
          covers: ["B1"],
          text: formatValidationMemoryChanges(
            summarizeChangelog([
              memoryChange(412, "memory-created", "applied", {
                old: null,
                new: "Result validation reads frozen attempts",
              }),
            ]).memoryLines,
          ),
        },
      ],
    },
    {
      symbol: "formatPlanValidationAssignment",
      module: "validation.ts",
      onBarrel: true,
      what: "The plan validator's brief.",
      senders: ["server/engine/validation.ts"],
      recipient: "the validator",
      trigger: "a plan validation pass is dispatched",
      branches: [],
      variants: [
        {
          label: "Plan validation brief",
          when: "always",
          covers: [],
          text: formatPlanValidationAssignment(PLAN_REF),
        },
      ],
    },
    {
      symbol: "formatFreshPlanValidationAssignment",
      module: "notices.ts",
      onBarrel: true,
      what: "The shorter brief for a fresh pass on a plan revision, addressed by ref rather than by file.",
      senders: ["server/engine/validation.ts"],
      recipient: "the validator",
      trigger: "a fresh plan validation round opens on a revision",
      branches: [],
      variants: [
        {
          label: "Fresh plan validation",
          when: "always",
          covers: [],
          text: formatFreshPlanValidationAssignment(PLAN_REF),
        },
      ],
    },
    {
      symbol: "formatValidationUserInstructions",
      module: "validation.ts",
      onBarrel: true,
      what: "The user's chat text for a mentioned validator. It is appended to the plan or Result validation brief, or sent alone when a pass is already running on that target.",
      senders: [
        "server/engine/validation.ts",
        "server/engine/result-validation-lifecycle.ts",
        "server/engine/task-colleagues.ts",
      ],
      recipient: "the validator",
      trigger: "a task-chat message mentions a validator with text",
      branches: [],
      variants: [
        {
          label: "User instructions",
          when: "always",
          covers: [],
          text: formatValidationUserInstructions(
            "[@reviewer](agent://reviewer) focus on the error paths",
          ),
        },
      ],
    },
    {
      symbol: "formatFrozenResultValidationAssignment",
      module: "validation.ts",
      onBarrel: true,
      what: "The review brief for a frozen Result attempt. Everything is named by ref and read on demand, so the brief stays short no matter how much the attempt carries.",
      senders: ["server/engine/results/validation-content.ts"],
      recipient: "the validator",
      trigger: "a Result validation pass is dispatched",
      branches: [
        {
          id: "B1",
          when: "no approved plans reads `none`",
          source: "#formatFrozenResultValidationAssignment",
        },
        {
          id: "B2",
          when: "no items reads `none`",
          source: "#formatFrozenResultValidationAssignment",
        },
        {
          id: "B3",
          when: "no repair findings reads `none`",
          source: "#formatFrozenResultValidationAssignment",
        },
        {
          id: "B4",
          when: "no owner decisions reads `none`",
          source: "#formatFrozenResultValidationAssignment",
        },
      ],
      notes: [
        "The four are independent; a round can be empty on any subset of them.",
        "The formatter takes the item lines already rendered, so their shape belongs to the caller: `- <item ref> (<registeredType>) <title>`, built at `server/engine/results/validation-content.ts#buildFrozenResultValidationContent (itemLines)`. Only PRIMARY items are listed. An attempt registers every commit and merge on the branch as a supporting artifact, and putting fifty lines of `Merge branch` in front of the reviewer buries the substance.",
        "Approved plan refs carry the plan claim number from `task_plan_cycle_claims`, one claim per task cycle. The plan and task counters are independent, so the plan number in `unc://<project>/plan/<claim>-<revision>` matches the task number only by coincidence.",
      ],
      variants: [
        {
          label: "Populated",
          when: "a repeat attempt with repairs and a recorded owner decision",
          covers: [],
          text: formatFrozenResultValidationAssignment({
            attemptRef: ATTEMPT_REF,
            taskRef: TASK_REF,
            approvedPlanRefs: [PLAN_REF],
            itemLines: [
              resultItemLine(RESULT_ITEM_REFS[0] ?? "", "repository_snapshot", BRANCH),
              resultItemLine(RESULT_ITEM_REFS[1] ?? "", "document_proposal", "Agent messages"),
            ],
            repairFindingRefs: [FINDING_REF],
            ownerDecisionRefs: [SECOND_FINDING_REF],
          }),
        },
        {
          label: "First attempt, nothing to carry",
          when: "all four lists empty",
          covers: ["B1", "B2", "B3", "B4"],
          text: formatFrozenResultValidationAssignment({
            attemptRef: ATTEMPT_REF,
            taskRef: TASK_REF,
            approvedPlanRefs: [],
            itemLines: [],
            repairFindingRefs: [],
            ownerDecisionRefs: [],
          }),
        },
      ],
    },
    {
      symbol: "formatValidationMemoryChanges",
      module: "validation.ts",
      onBarrel: true,
      what: "Lists the solo task's pending memory changes for its validator to review. Appended to the Result validation brief only, and only when there is at least one change.",
      senders: ["server/engine/validation-assignment.ts"],
      recipient: "the validator",
      trigger:
        "a Result validation pass is dispatched on a memory-enabled solo task whose pending memory-change list is nonempty",
      branches: [],
      notes: [
        "The change lines are rendered by `server/engine/memory/changelog-lines.ts#summarizeChangelog`, the same lines the coordinator memory review dream reads. Validator-authored changes are excluded.",
        "Pending changes are the window described under formatMemoryReverificationAssignment: from the newest completed Result pass in a settled round, or from task start when there is none.",
      ],
      variants: [
        {
          label: "Memory changes",
          when: "always",
          covers: [],
          text: formatValidationMemoryChanges(
            summarizeChangelog([
              memoryChange(412, "memory-created", "applied", {
                old: null,
                new: "Result validation reads frozen attempts",
              }),
              memoryChange(97, "memory-deleted", "staged", {
                old: "Legacy validation flag",
                new: null,
              }),
            ]).memoryLines,
          ),
        },
      ],
    },
    {
      symbol: "formatMemoryReverificationAssignment",
      module: "validation.ts",
      onBarrel: true,
      what: "Opens a re-verification pass whose only subject is memory changes no Result review has covered. The memory change list follows it in the brief.",
      senders: ["server/engine/solo-memory-reverification.ts"],
      recipient: "the validator that ran the last review, or a fresh one of its role",
      trigger:
        "a Result is submitted or its follow-up reconciliation runs on a solo task, nothing else needs review, a task validator has completed a pass in a settled round, and task memory has pending changes",
      branches: [],
      notes: [
        "Reviewer and change window are separate. The newest completed pass in a settled round, of any kind and a Plan pass included, supplies the reviewer. The window starts at the creation of the newest completed Result pass in a settled round, or at task start when there is none, so it includes edits made before that Plan pass. An edit made while a Result pass runs stays pending after that round settles.",
      ],
      variants: [
        {
          label: "Memory re-verification",
          when: "always",
          covers: [],
          text: formatValidatorAssignment({
            taskRef: TASK_REF,
            previousValidationRefs: [VALIDATION_REF],
            targetRef: ATTEMPT_REF,
            targetKind: "result",
            content: formatMemoryReverificationAssignment(ATTEMPT_REF),
            memoryChangeLines: summarizeChangelog([
              memoryChange(412, "memory-created", "applied", {
                old: null,
                new: "Result validation reads frozen attempts",
              }),
            ]).memoryLines,
          }),
        },
      ],
    },
    {
      symbol: "formatReverificationAssignment",
      module: "notices.ts",
      onBarrel: true,
      what: "Sends a validator back over its own findings.",
      senders: ["server/engine/validation.ts"],
      recipient: "the validator that filed the findings",
      trigger: "a resubmission carrying repairs and disputes",
      branches: [
        {
          id: "B1",
          when: "nothing disputed keeps the brief short",
          source: "#formatReverificationAssignment",
        },
        {
          id: "B2",
          when: "disputed findings add the judgement block",
          source: "#formatReverificationAssignment",
        },
        {
          id: "B3",
          when: "a disputed finding with no rationale reads `no rationale`",
          source: "#formatReverificationAssignment",
        },
        {
          id: "B4",
          when: "owner comments add a block that asks the validator to weigh them",
          source: "#formatReverificationAssignment",
        },
      ],
      variants: [
        {
          label: "All repaired",
          when: "every finding was fixed",
          covers: ["B1"],
          text: formatReverificationAssignment(ATTEMPT_REF, [
            { ref: FINDING_REF, disputed: false },
            { ref: SECOND_FINDING_REF, disputed: false },
          ]),
        },
        {
          label: "Some disputed",
          when: "the coordinator answered `wont_fix` on one, with and without a rationale",
          covers: ["B2", "B3"],
          text: formatReverificationAssignment(ATTEMPT_REF, [
            { ref: FINDING_REF, disputed: false },
            {
              ref: SECOND_FINDING_REF,
              disputed: true,
              rationale:
                "The branch is unreachable: the caller resolves the fallback before the formatter runs.",
            },
            { ref: THIRD_FINDING_REF, disputed: true, rationale: null },
          ]),
        },
        {
          label: "Owner commented",
          when: "the user commented on a finding the coordinator repaired",
          covers: ["B4"],
          text: formatReverificationAssignment(ATTEMPT_REF, [
            {
              ref: FINDING_REF,
              disputed: false,
              ownerComments: ["Quote the bytes as stored; do not normalise line endings."],
            },
          ]),
        },
      ],
    },
    {
      symbol: "formatReverificationUnavailableMessage",
      module: "notices.ts",
      onBarrel: true,
      what: "The validator role that filed the findings can no longer be dispatched. Says what happens next so the coordinator does not wait for a pass that is not coming.",
      senders: ["server/engine/validation.ts"],
      recipient: "the coordinator",
      trigger: "re-verification is requested for a role that is gone or ineligible",
      branches: [
        {
          id: "B1",
          when: "a null role slug reads `unknown`",
          source: "#formatReverificationUnavailableMessage",
        },
      ],
      variants: [
        {
          label: "Named role",
          when: "the role slug is on record",
          covers: [],
          text: formatReverificationUnavailableMessage("reviewer"),
        },
        {
          label: "Unknown role",
          when: "the slug is null",
          covers: ["B1"],
          text: formatReverificationUnavailableMessage(null),
        },
      ],
    },
    {
      symbol: "formatFindingLines",
      module: "validation.ts",
      onBarrel: true,
      what: "One finding, as the lines every finding-bearing message shares.",
      senders: ["embedded by the settlement and packet messages"],
      recipient: "embedded in other messages",
      trigger: "any message that lists findings",
      branches: [
        { id: "B1", when: "a path is appended to the title line", source: "#formatFindingLines" },
        {
          id: "B2",
          when: "a pending decision adds `(needs decision)`",
          source: "#formatFindingLines",
        },
        {
          id: "B6",
          when: "a validator suggestion adds `(validator suggests an owner decision)`",
          source: "#formatFindingLines",
        },
        {
          id: "B3",
          when: "structured entity refs are indented under the title",
          source: "#formatFindingLines",
        },
        { id: "B4", when: "notes are indented under the title", source: "#formatFindingLines" },
        {
          id: "B5",
          when: "detail is indented, blank lines left blank rather than indented",
          source: "#formatFindingLines",
        },
      ],
      variants: [
        {
          label: "Bare finding",
          when: "no path, no notes, no detail",
          covers: [],
          text: formatFindingLines({
            ref: FINDING_REF,
            severity: "MINOR",
            title: "The commands omit the formatting gate",
            detail: null,
          }).join("\n"),
        },
        {
          label: "Everything at once",
          when: "path, refs, notes and multi-paragraph detail",
          covers: ["B1", "B3", "B4", "B5"],
          text: formatFindingLines({
            ref: FINDING_REF,
            severity: "MAJOR",
            title: "The renderer edits the bytes it claims to quote",
            detail: DETAIL,
            path: "app/scripts/render-agent-messages.ts",
            refs: [WIREFRAME_REVISION_REF],
            notes: ["decision: needs_decision", "proposal: assert instead of trimming"],
          }).join("\n"),
        },
        {
          label: "Pending owner decision",
          when: "the coordinator escalated the finding to the owner",
          covers: ["B2"],
          text: formatFindingLines({
            ref: FINDING_REF,
            severity: "MAJOR",
            title: "The catalogue needs an explicit size policy",
            detail: null,
            decisionStatus: "pending",
          }).join("\n"),
        },
        {
          label: "Validator suggestion",
          when: "the validator reported needs_decision and the coordinator has not triaged it",
          covers: ["B6"],
          text: formatFindingLines({
            ref: FINDING_REF,
            severity: "MINOR",
            title: "The catalogue could group goal notices separately",
            detail: null,
            decisionStatus: "suggested",
          }).join("\n"),
        },
      ],
    },
    {
      symbol: "formatFindingBlocks",
      module: "validation.ts",
      onBarrel: true,
      what: "Several findings in sequence, blank-separated. The first carries no leading blank so it sits flush under whatever introduced it.",
      senders: ["embedded by the settlement and packet messages"],
      recipient: "embedded in other messages",
      trigger: "any message that lists more than one finding",
      branches: [
        { id: "B1", when: "an empty list renders nothing", source: "#formatFindingBlocks" },
        {
          id: "B2",
          when: "later findings get a leading blank line",
          source: "#formatFindingBlocks",
        },
      ],
      variants: [
        {
          label: "Two findings",
          when: "more than one",
          covers: ["B2"],
          text: formatFindingBlocks([
            {
              ref: FINDING_REF,
              severity: "MAJOR",
              title: "The renderer edits the bytes it claims to quote",
              detail: null,
              path: "app/scripts/render-agent-messages.ts",
            },
            {
              ref: SECOND_FINDING_REF,
              severity: "MINOR",
              title: "The commands omit the formatting gate",
              detail: "`pnpm check` is oxlint plus check:docs. `format:check` is separate.",
            },
          ]).join("\n"),
        },
      ],
      branchNotes: [
        {
          covers: ["B1"],
          reachability: "degenerate",
          why: "A pass with no findings passes an empty array; callers guard on the count and omit the section entirely, so there are no bytes to show.",
          exactReturn: formatFindingBlocks([]).join("\n"),
        },
      ],
    },
    {
      symbol: "formatValidationSettlementPass",
      module: "validation.ts",
      onBarrel: true,
      what: "One validator's pass, reported back.",
      senders: ["embedded by the settlement notices"],
      recipient: "embedded in other messages",
      trigger: "a validation round settles",
      branches: [
        {
          id: "B1",
          when: "a status other than `completed` takes the lost-pass shape",
          source: "#formatValidationSettlementPass",
        },
        {
          id: "B2",
          when: "`completed`, or an absent status on a stored payload, reports normally",
          source: "#formatValidationSettlementPass",
        },
        {
          id: "B3",
          when: "zero findings omits the finding blocks",
          source: "#formatValidationSettlementPass",
        },
        {
          id: "B4",
          when: "one finding is singular, several plural",
          source: "#formatValidationSettlementPass",
        },
        {
          id: "B5",
          when: "a null summary reads `No summary recorded.` or `No reason recorded.`",
          source: "#formatValidationSettlementPass",
        },
        {
          id: "B6",
          when: "a null role slug reads `validator`",
          source: "#formatValidationSettlementPass",
        },
        {
          id: "B7",
          when: "truthy frozen canonical refs are rendered and entries without a spelling are omitted",
          source: "#formatValidationSettlementPass",
        },
      ],
      variants: [
        {
          label: "Completed with findings",
          when: "the normal case",
          covers: ["B2", "B4", "B7"],
          text: formatValidationSettlementPass(
            pass({
              findings: [
                {
                  id: "f1",
                  ref: FINDING_REF,
                  severity: "MAJOR",
                  title: "The renderer edits the bytes it claims to quote",
                  detail: DETAIL,
                  path: "app/scripts/render-agent-messages.ts",
                  refs: [
                    {
                      kind: "wireframeRevision",
                      id: "wireframe_revision_14_3",
                      ref: WIREFRAME_REVISION_REF,
                    },
                    { kind: "task", id: "legacy_ref_without_spelling" },
                  ],
                  decisionStatus: null,
                  proposal: null,
                },
              ],
            }),
          ).join("\n"),
        },
        {
          label: "Completed, clean",
          when: "zero findings; note the plural and the absent blocks",
          covers: ["B3"],
          text: formatValidationSettlementPass(
            pass({
              findings: [],
              summary: "Clean. The branch assertion covers the last round's finding.",
            }),
          ).join("\n"),
        },
        {
          label: "Pass errored",
          when: "the validator errored",
          covers: ["B1", "B5", "B6"],
          text: formatValidationSettlementPass(
            pass({
              status: "errored",
              requestedRoleSlug: null,
              summary: null,
              findings: [],
            }),
          ).join("\n"),
        },
        {
          label: "Pass cancelled",
          when: "the validation pass was cancelled",
          covers: [],
          text: formatValidationSettlementPass(
            pass({
              status: "cancelled",
              summary: "Validation cancelled.",
              findings: [],
            }),
          ).join("\n"),
        },
        {
          label: "Pass unavailable",
          when: "the requested validator was unavailable",
          covers: [],
          text: formatValidationSettlementPass(
            pass({
              status: "unavailable",
              summary: "No validator available.",
              findings: [],
            }),
          ).join("\n"),
        },
      ],
    },
    {
      symbol: "formatChildValidationSettlementNotice",
      module: "validation.ts",
      onBarrel: true,
      what: "The settled round as the coordinator under review reads it: every pass, then the decision rules.",
      senders: ["server/engine/goal-bridge.ts"],
      recipient: "the coordinator whose work was reviewed",
      trigger: "a validation round settles on that coordinator's plan or Result",
      branches: [
        {
          id: "B1",
          when: "several passes are blank-separated",
          source: "#formatChildValidationSettlementNotice",
        },
        {
          id: "B2",
          when: "the task has a current target of the round's kind: its `formatSubmissionOutlook` line replaces the generic resubmission line",
          source: "#formatChildValidationSettlementNotice",
        },
      ],
      variants: [
        {
          label: "One pass",
          when: "a single validator, no current target (the generic line)",
          covers: [],
          text: formatChildValidationSettlementNotice({
            roundId: "round_1",
            projectId: "unc",
            taskId: "task_412",
            targetKind: "result",
            planId: null,
            resultId: "res_77",
            attemptId: "att_2",
            passes: [pass()],
          }),
        },
        {
          label: "Two passes",
          when: "two validators on the same round, one of them lost",
          covers: ["B1"],
          text: formatChildValidationSettlementNotice({
            roundId: "round_1",
            projectId: "unc",
            taskId: "task_412",
            targetKind: "result",
            planId: null,
            resultId: "res_77",
            attemptId: "att_2",
            passes: [
              pass(),
              pass({
                validationId: "val_2",
                validationRef: SECOND_VALIDATION_REF,
                status: "unavailable",
                requestedRoleSlug: "security",
                summary: "No agent is configured for the security role.",
                findings: [],
              }),
            ],
          }),
        },
      ],
      fragments: [
        {
          label: "Outlook line",
          when: "replaces `Resolve authorized findings in the next submission.` when the round's Plan was rejected and a finding still needs a decision",
          covers: ["B2"],
          text: formatSubmissionOutlook(outlook({ undecidedRefs: [FINDING_REF] })),
        },
      ],
    },
    {
      symbol: "formatGoalieValidationSettlementNotice",
      module: "validation.ts",
      onBarrel: true,
      what: "The same round as the goalie reads it, ending in the choice the goalie actually has.",
      senders: ["server/engine/goal-bridge.ts"],
      recipient: "the goalie",
      trigger:
        "a goalie-requested validation round settles on a goal child's plan or Result, or any round settles on the goal's own Plan",
      branches: [
        {
          id: "B1",
          when: "a plan target with a ref adds the header",
          source: "#formatGoalieValidationSettlementNotice",
        },
        {
          id: "B2",
          when: "a Result target has no header",
          source: "#formatGoalieValidationSettlementNotice",
        },
        {
          id: "B3",
          when: "recorded changes add the change-history block",
          source: "#formatGoalieValidationSettlementNotice",
        },
        {
          id: "B4",
          when: "any pending decision appends the goalie guidance",
          source: "#formatGoalieValidationSettlementNotice",
        },
        {
          id: "B5",
          when: "past the attempt cap, `request_changes` is gone",
          source: "#formatGoalieValidationSettlementNotice",
        },
        {
          id: "B6",
          when: "below the attempt cap, offer the target-specific choice line",
          source: "#formatGoalieValidationSettlementNotice",
        },
        {
          id: "B7",
          when: "a Result target directs ordinary findings back to the child through `request_changes`",
          source: "#formatGoalieValidationSettlementNotice",
        },
        {
          id: "B8",
          when: "the goal's own Plan round replaces B4-B6 with the own-Plan guidance or pending line",
          source: "#formatGoalieValidationSettlementNotice",
        },
        {
          id: "B9",
          when: "a pass that ended `unavailable` adds the reviewer recovery line, on child and own-Plan rounds alike",
          source: "#formatGoalieValidationSettlementNotice",
        },
      ],
      notes: [
        "B3 and B4 are independent of the B5/B6 tail. A child coordinator's `wont_fix` is deliberately absent: it is that coordinator's case to the validator, not the goalie's to settle, so it neither appears here nor summons the guidance.",
      ],
      variants: [
        {
          label: "Child Plan",
          when: "a goalie-requested round on a child's Plan: the header, the report, then the choice line",
          covers: ["B1", "B6"],
          text: formatGoalieValidationSettlementNotice({
            targetKind: "plan",
            planRef: PLAN_REF,
            passes: [pass({ requesterKind: "goalie" })],
            changes: [],
            overAttemptCap: false,
          }),
        },
        {
          label: "Own goal Plan",
          when: "a clean round on the goal's own Plan; with findings it ends in `GOALIE_OWN_PLAN_FINDING_GUIDANCE`",
          covers: ["B1", "B8"],
          text: formatGoalieValidationSettlementNotice({
            targetKind: "plan",
            planRef: PLAN_REF,
            passes: [pass({ requesterKind: "goalie", findings: [], summary: "No findings." })],
            changes: [],
            overAttemptCap: false,
            ownPlan: true,
          }),
        },
        {
          label: "Result, with change history and a pending decision",
          when: "a Result round carrying recorded scope changes and a finding waiting on an owner",
          covers: ["B2", "B3", "B4", "B7"],
          text: formatGoalieValidationSettlementNotice({
            targetKind: "result",
            planRef: null,
            passes: [
              pass({
                findings: [
                  {
                    id: "f2",
                    ref: FINDING_REF,
                    severity: "MAJOR",
                    title: "Catalogue scope goes past the approved plan",
                    detail: null,
                    path: null,
                    refs: [],
                    decisionStatus: "pending",
                    proposal: "Include the two off-barrel modules",
                  },
                ],
              }),
            ],
            changes: CHANGES,
            overAttemptCap: false,
          }),
        },
        {
          label: "Result, past the attempt cap",
          when: "the fifth attempt; `request_changes` is no longer offered",
          covers: ["B5"],
          text: formatGoalieValidationSettlementNotice({
            targetKind: "result",
            planRef: null,
            passes: [pass()],
            changes: [],
            overAttemptCap: true,
          }),
        },
        {
          label: "Result, original reviewer unavailable",
          when: "a repair pass settled `unavailable`, so its findings stay open for the recovered reviewer",
          covers: ["B9"],
          text: formatGoalieValidationSettlementNotice({
            targetKind: "result",
            planRef: null,
            passes: [
              pass({
                status: "unavailable",
                unavailableCode: "validator_session_lost",
                summary: "The original reviewer's session ended before the repair review.",
                findings: [],
              }),
            ],
            changes: [],
            overAttemptCap: false,
          }),
        },
      ],
    },
    {
      symbol: "GOALIE_UNAVAILABLE_REVIEWER_RECOVERY",
      module: "validation.ts",
      onBarrel: true,
      what: "How the goalie gets an unavailable reviewer's open findings re-verified: recover that agent, then request validation again on the same target and role.",
      senders: ["embedded by `formatGoalieValidationSettlementNotice`"],
      recipient: "the goalie",
      trigger: "a goalie settlement round has a pass that ended `unavailable`",
      branches: [],
      variants: [
        {
          label: "Recovery",
          when: "always",
          covers: [],
          text: GOALIE_UNAVAILABLE_REVIEWER_RECOVERY,
        },
      ],
    },
    {
      symbol: "renderGoalChildFindingPacket",
      module: "validation.ts",
      onBarrel: true,
      what: "Findings plus the turn's assignment, handed to a goal child that must repair and resubmit. Combines the review outcome and the work order in one delivery so the child does not act on one without the other.",
      senders: ["server/engine/goal-tools.ts", "server/engine/goal-child-finding-packet.ts"],
      recipient: "the goal child's coordinator",
      trigger: "a goalie requests changes on a child's Result",
      branches: [
        {
          id: "B1",
          when: "a decision comment is added under the finding",
          source: "#renderGoalChildFindingPacket",
        },
        {
          id: "B2",
          when: "an approved scope change adds `authorized_change`",
          source: "#renderGoalChildFindingPacket",
        },
        {
          id: "B3",
          when: "a plain `fix` decision adds neither",
          source: "#renderGoalChildFindingPacket",
        },
        {
          id: "B4",
          when: "a bootstrap block is inserted after the assignment",
          source: "#renderGoalChildFindingPacket",
        },
      ],
      variants: [
        {
          label: "Findings packet",
          when: "one referenced repair and one owner answer, with a bootstrap block",
          covers: ["B1", "B2", "B3", "B4"],
          text: renderGoalChildFindingPacket({
            resultAttemptRef: ATTEMPT_REF,
            findings: [
              {
                ref: FINDING_REF,
                severity: "MAJOR",
                decision: "fix",
                comment: "Assert coverage rather than listing it in prose.",
                authorizedChange: null,
                title: "The renderer edits the bytes it claims to quote",
                detail: null,
                refs: [WIREFRAME_REVISION_REF],
              },
              {
                ref: SECOND_FINDING_REF,
                severity: "MINOR",
                decision: "answer",
                comment: null,
                authorizedChange: "Catalogue the two off-barrel modules as well",
                title: "Catalogue scope goes past the approved plan",
                detail: null,
              },
            ],
            assignment: "Repair the renderer and act on the owner answer, then resubmit.",
            bootstrap:
              "Your worktree is at /home/joe/repos/worktrees/demo/102 on branch unc/update-report-1/coordinator.",
          }),
        },
      ],
    },
    {
      symbol: "formatGoalReviewContext",
      module: "validation.ts",
      onBarrel: true,
      what: "What has been authorized to change since the task began, and who authorized it.",
      senders: ["embedded by the goal notices"],
      recipient: "embedded in other messages",
      trigger: "any goalie review notice",
      branches: [
        {
          id: "B1",
          when: "an undefined role list omits the line entirely",
          source: "#formatGoalReviewContext",
        },
        { id: "B2", when: "an empty role list reads `none`", source: "#formatGoalReviewContext" },
        { id: "B3", when: "a populated role list", source: "#formatGoalReviewContext" },
        { id: "B4", when: "no changes reads `- none`", source: "#formatGoalReviewContext" },
        {
          id: "B5",
          when: "changes are listed with decision and actor",
          source: "#formatGoalReviewContext",
        },
        { id: "B6", when: "an actor with an agent id", source: "#formatGoalReviewContext" },
        { id: "B7", when: "an actor with a user id", source: "#formatGoalReviewContext" },
        {
          id: "B8",
          when: "an actor with neither reads the bare kind",
          source: "#formatGoalReviewContext",
        },
      ],
      variants: [
        {
          label: "No roles named, no changes",
          when: "`eligibleValidatorRoles` undefined — the roles line is absent, not empty",
          covers: ["B1", "B4"],
          text: formatGoalReviewContext({ changes: [] }).join("\n"),
        },
        {
          label: "Empty role list",
          when: "the list is present but has nothing in it",
          covers: ["B2"],
          text: formatGoalReviewContext({ eligibleValidatorRoles: [], changes: [] }).join("\n"),
        },
        {
          label: "Roles and changes",
          when: "populated, with all three actor shapes",
          covers: ["B3", "B5", "B6", "B7", "B8"],
          text: formatGoalReviewContext({
            eligibleValidatorRoles: ["reviewer", "security"],
            changes: [
              ...CHANGES,
              {
                authorizedChange: "Skip the CI gate for the generated document",
                decision: "answer",
                actorKind: "system",
                actorAgentId: null,
                actorUserId: null,
              },
            ],
          }).join("\n"),
        },
      ],
    },
    {
      symbol: "formatFindingRejectNotice",
      module: "validation.ts",
      onBarrel: true,
      what: "An urgent notice that the user rejected a finding. It says the finding is closed and forbids both repair work and a duplicate finding decision.",
      senders: ["server/engine/finding-owner-action.ts"],
      recipient: "the task coordinator and any validator reviewing the finding lineage",
      trigger: "a project member rejects an open finding of a task that is not closed",
      branches: [],
      variants: [
        {
          label: "Finding rejected",
          when: "always",
          covers: [],
          text: formatFindingRejectNotice({
            ref: FINDING_REF,
            reason: "The requested change is outside the approved task scope.",
          }),
        },
      ],
    },
    {
      symbol: "formatFindingCommentNotice",
      module: "validation.ts",
      onBarrel: true,
      what: "An urgent notice carrying the user's comment on an open finding.",
      senders: ["server/engine/finding-owner-action.ts"],
      recipient: "the task coordinator and any validator reviewing the finding lineage",
      trigger: "a project member comments on an open finding of a task that is not closed",
      branches: [
        {
          id: "B1",
          when: "the coordinator is asked for a fresh decision",
          source: "#formatFindingCommentNotice",
        },
        {
          id: "B2",
          when: "a validator is asked to weigh the comment",
          source: "#formatFindingCommentNotice",
        },
      ],
      variants: [
        {
          label: "To the coordinator",
          when: '`recipient: "coordinator"`',
          covers: ["B1"],
          text: formatFindingCommentNotice({
            ref: FINDING_REF,
            text: "Keep the quoted bytes exact; the fixture depends on them.",
            recipient: "coordinator",
          }),
        },
        {
          label: "To a reviewing validator",
          when: '`recipient: "validator"`',
          covers: ["B2"],
          text: formatFindingCommentNotice({
            ref: FINDING_REF,
            text: "Keep the quoted bytes exact; the fixture depends on them.",
            recipient: "validator",
          }),
        },
      ],
    },
    {
      symbol: "formatGoalAgentCapRefusal",
      module: "validation.ts",
      onBarrel: true,
      what: "The goal already holds its budget of live agents: the goalie plus three validators. Names the counts and the way to free a slot.",
      senders: ["server/engine/goal-validator-instances.ts"],
      recipient: "the goalie, as a tool or command error",
      trigger:
        "goalie `request_validation` or `workers add` would take the goal past 4 live or spawn-reserved agents",
      branches: [],
      variants: [
        {
          label: "Cap refusal",
          when: "always",
          covers: [],
          text: formatGoalAgentCapRefusal({ live: 4, requested: 1, cap: 4 }),
        },
      ],
    },
    {
      symbol: "formatValidationBudgetFailureReason",
      module: "notices.ts",
      onBarrel: true,
      what: "Validation ran out of attempts with serious findings still open. The task fails with this as its reason, so the refs have to be in it.",
      senders: ["server/engine/validation-budget-failure.ts"],
      recipient: "recorded as the failure reason; read by the user and the goalie",
      trigger: "the validation budget is exhausted with BLOCKER or MAJOR findings open",
      branches: [
        {
          id: "B1",
          when: "`plan` or `result` names what was under review",
          source: "#formatValidationBudgetFailureReason",
        },
        {
          id: "B2",
          when: "each open finding ref is listed",
          source: "#formatValidationBudgetFailureReason",
        },
      ],
      variants: [
        {
          label: "Plan budget exhausted",
          when: '`kind: "plan"`',
          covers: ["B1", "B2"],
          text: formatValidationBudgetFailureReason("plan", [FINDING_REF, SECOND_FINDING_REF]),
        },
        {
          label: "Result budget exhausted",
          when: '`kind: "result"`',
          covers: ["B1"],
          text: formatValidationBudgetFailureReason("result", [FINDING_REF]),
        },
      ],
    },
    {
      symbol: "formatFindingDecisionMessage",
      module: "notices.ts",
      onBarrel: true,
      what: "The two-line frame every recorded finding decision arrives in.",
      senders: ["via `formatFindingDecisionNotice`"],
      recipient: "the coordinator",
      trigger: "a finding decision is recorded",
      branches: [],
      variants: [
        {
          label: "Decision frame",
          when: "always",
          covers: [],
          text: formatFindingDecisionMessage(
            FINDING_REF,
            "The user answered: Catalogue the two off-barrel modules as well",
          ),
        },
      ],
    },
    {
      symbol: "formatFindingDecisionNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "An owner answered a finding the coordinator escalated, or rejected it.",
      senders: [
        "server/trpc/routers/task-orchestration.ts",
        "server/engine/goalie-finding-decision.ts",
      ],
      recipient: "the coordinator",
      trigger:
        "the user answers a pending finding in the decision panel, a goalie answers or rejects one, or the parent task's coordinator does for a parent-managed child",
      branches: [
        { id: "B1", when: "`answer` quotes the answer", source: "#formatFindingDecisionNotice" },
        {
          id: "B2",
          when: "an answer with a note adds a `Note:` line",
          source: "#formatFindingDecisionNotice",
        },
        { id: "B3", when: "`reject` quotes the reason", source: "#formatFindingDecisionNotice" },
        {
          id: "B4",
          when: '`decidedBy: "goalie"` names the goalie',
          source: "#formatFindingDecisionNotice",
        },
        {
          id: "B5",
          when: "`decidedBy: { parentTaskRef }` names the parent task's coordinator",
          source: "#formatFindingDecisionNotice",
        },
      ],
      variants: [
        {
          label: "Answered with a note",
          when: "`answer` by the user, option text plus a note",
          covers: ["B1", "B2"],
          text: formatFindingDecisionNotice({
            ref: FINDING_REF,
            action: "answer",
            answer: "Catalogue the two off-barrel modules as well",
            note: "Keep them in a separate group.",
          }),
        },
        {
          label: "Rejected by the goalie",
          when: "`reject` recorded by the goalie",
          covers: ["B3", "B4"],
          text: formatFindingDecisionNotice({
            ref: FINDING_REF,
            action: "reject",
            note: "Out of scope for this task; file it separately.",
            decidedBy: "goalie",
          }),
        },
        {
          label: "Answered by the parent task's coordinator",
          when: "`answer` recorded for a parent-managed child",
          covers: ["B1", "B5"],
          text: formatFindingDecisionNotice({
            ref: FINDING_REF,
            action: "answer",
            answer: "Catalogue the two off-barrel modules as well",
            decidedBy: { parentTaskRef: GOAL_TASK_REF },
          }),
        },
      ],
    },
    {
      symbol: "formatGoalieFindingDecisionNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "The user's answer, forwarded to the goalie watching the child.",
      senders: ["server/trpc/routers/task-orchestration.ts"],
      recipient: "the goalie of the child's goal",
      trigger: "the user answers a pending finding on a goal child",
      branches: [],
      notes: [
        "The decision panel only answers; a user rejection goes through `actOnValidationFinding` and reaches the goalie through the settlement, not this notice.",
      ],
      variants: [
        {
          label: "Answered",
          when: "always",
          covers: [],
          text: formatGoalieFindingDecisionNotice({
            ref: FINDING_REF,
            answer: "Catalogue the two off-barrel modules as well",
            note: null,
            childTaskRef: TASK_REF,
          }),
        },
      ],
    },
    {
      symbol: "formatQuestionDispositionFollowup",
      module: "notices.ts",
      onBarrel: true,
      what: "Closes the loop on a question whose disposition the agent would otherwise have to infer from silence.",
      senders: ["server/trpc/routers/task-orchestration.ts"],
      recipient: "the asking agent",
      trigger: "a pending question is answered or dismissed out of band",
      branches: [
        { id: "B1", when: "answered or dismissed", source: "#formatQuestionDispositionFollowup" },
      ],
      variants: [
        {
          label: "Answered",
          when: '`disposition: "answered"`',
          covers: ["B1"],
          text: formatQuestionDispositionFollowup(15, "answered"),
        },
        {
          label: "Dismissed",
          when: '`disposition: "dismissed"`',
          covers: ["B1"],
          text: formatQuestionDispositionFollowup(15, "dismissed"),
        },
      ],
    },
    {
      symbol: "COORDINATOR_FINDING_DECISION_GUIDANCE",
      module: "finding-decision-guidance.ts",
      onBarrel: false,
      what: "The rules a coordinator answers findings under. Three decisions, and the middle one is the one agents get wrong: `wont_fix` is an argument against the finding, not a question aimed at a person, and like `fixed` it takes effect only when the coordinator resubmits.",
      senders: [
        "embedded by `formatOpenValidationFindingsNudge`, `renderGoalChildFindingPacket`, `formatChildValidationSettlementNotice`",
      ],
      recipient: "the coordinator",
      trigger: "any message that leaves findings open",
      branches: [],
      notes: [
        "Not re-exported by `index.ts`, but its text reaches agents through three messages that are.",
      ],
      variants: [
        {
          label: "Guidance",
          when: "always",
          covers: [],
          text: COORDINATOR_FINDING_DECISION_GUIDANCE,
        },
      ],
    },
    {
      symbol: "GOALIE_FINDING_DECISION_GUIDANCE",
      module: "finding-decision-guidance.ts",
      onBarrel: false,
      what: "The goalie's narrower authority.",
      senders: [
        "embedded by `formatGoalFindingOwnerReviewNotice` and `formatGoalieValidationSettlementNotice`",
      ],
      recipient: "the goalie",
      trigger: "a child finding needs an owner decision",
      branches: [],
      notes: ["Not re-exported by `index.ts`."],
      variants: [
        { label: "Guidance", when: "always", covers: [], text: GOALIE_FINDING_DECISION_GUIDANCE },
      ],
    },
    {
      symbol: "GOALIE_OWN_PLAN_FINDING_GUIDANCE",
      module: "finding-decision-guidance.ts",
      onBarrel: false,
      what: "The goalie's coordinator authority over its own goal Plan's findings.",
      senders: ["embedded by `formatGoalieValidationSettlementNotice`"],
      recipient: "the goalie",
      trigger: "a validation round on the goal's own Plan settles with findings",
      branches: [],
      notes: ["Not re-exported by `index.ts`."],
      variants: [
        { label: "Guidance", when: "always", covers: [], text: GOALIE_OWN_PLAN_FINDING_GUIDANCE },
      ],
    },
    {
      symbol: "FINDING_DECISION_WAIT_GUIDANCE",
      module: "finding-decision-guidance.ts",
      onBarrel: false,
      what: "The short form, for nudges. An idle agent waiting on a finding tends to open a duplicate `ask_user`; this says to end the turn instead.",
      senders: ["embedded by `formatIncompleteTodosNudge` and `formatGoalIdleNudge`"],
      recipient: "coordinators and goalies",
      trigger: "an idle-agent nudge while a finding is pending",
      branches: [],
      notes: ["Not re-exported by `index.ts`."],
      variants: [
        { label: "Guidance", when: "always", covers: [], text: FINDING_DECISION_WAIT_GUIDANCE },
      ],
    },
    {
      symbol: "formatSubmissionOutlook",
      module: "validation.ts",
      onBarrel: true,
      what: "Where the task's current Plan revision or Result attempt stands and the coordinator's next move. A rejected Plan or a Result with changes requested stays that way until the coordinator resubmits, so every finding decision leads back to a submission.",
      senders: [
        "embedded by `formatChildValidationSettlementNotice` and `formatOpenValidationFindingsNudge`",
        "server/mcp/tools/coordinator.ts",
      ],
      recipient: "the coordinator",
      trigger:
        "a validation round settles, a `finding_decision` is recorded (the receipt's `next` line), or the open-findings reminder fires",
      branches: [
        {
          id: "B1",
          when: "Plan rejected or Result changes requested",
          source: "#formatSubmissionOutlook",
        },
        {
          id: "B2",
          when: "the owner owes a decision on a finding of that kind",
          source: "#formatSubmissionOutlook",
        },
        {
          id: "B3",
          when: "a rejected target still has findings without a coordinator decision",
          source: "#formatSubmissionOutlook",
        },
        { id: "B4", when: "a round on the target is running", source: "#formatSubmissionOutlook" },
        {
          id: "B5",
          when: "any other state, from `SETTLED_TARGET_STATUS`",
          source: "#formatSubmissionOutlook",
        },
      ],
      variants: [
        {
          label: "Rejected Plan, undecided findings",
          when: "a Plan round settled with findings the coordinator has not answered",
          covers: ["B1", "B3"],
          text: formatSubmissionOutlook(
            outlook({ undecidedRefs: [FINDING_REF, SECOND_FINDING_REF] }),
          ),
        },
        {
          label: "Rejected Plan, all decided",
          when: "every finding has a `fixed` or `wont_fix` decision",
          covers: ["B1"],
          text: formatSubmissionOutlook(outlook({})),
        },
        {
          label: "Rejected Plan, owner decision pending",
          when: "an escalated finding awaits the owner",
          covers: ["B1", "B2"],
          text: formatSubmissionOutlook(outlook({ pendingRefs: [FINDING_REF] })),
        },
        {
          label: "Result changes requested",
          when: "a Result round requested changes",
          covers: ["B1"],
          text: formatSubmissionOutlook(
            outlook({ kind: "result", targetRef: ATTEMPT_REF, state: "changes_requested" }),
          ),
        },
        {
          label: "Under validation",
          when: "a round on the current target is running",
          covers: ["B4"],
          text: formatSubmissionOutlook(outlook({ state: "validating" })),
        },
      ],
      table: {
        header: ["State", "Line"],
        rows: (
          [
            "awaiting_user",
            "awaiting_goalie",
            "pending",
            "approved",
            "submitted",
            "accepted",
            "invalidated",
            "cancelled",
          ] as const
        ).map((state) => [
          `\`${state}\``,
          formatSubmissionOutlook(
            outlook({
              state,
              ...(state === "submitted" ||
              state === "accepted" ||
              state === "invalidated" ||
              state === "cancelled"
                ? { kind: "result" as const, targetRef: ATTEMPT_REF }
                : {}),
            }),
          ),
        ]),
        covers: ["B5"],
      },
      fragments: [
        {
          label: "Owner decision on a settled target",
          when: "a non-rejected target with an escalated finding",
          covers: ["B2", "B5"],
          text: formatSubmissionOutlook(
            outlook({ state: "awaiting_user", pendingRefs: [FINDING_REF] }),
          ),
        },
      ],
    },
    {
      symbol: "formatFindingDecisionReceiptGuidance",
      module: "finding-decision-guidance.ts",
      onBarrel: false,
      what: "The `guidance` field of a coordinator `finding_decision` receipt. Only an escalation waits on someone; `fixed` and `wont_fix` point at the receipt's `next` line, a `formatSubmissionOutlook` line.",
      senders: ["server/mcp/tools/coordinator.ts"],
      recipient: "the coordinator",
      trigger: "a coordinator records `finding_decision`",
      branches: [
        {
          id: "B1",
          when: "`needs_decision` waits for the owner",
          source: "#formatFindingDecisionReceiptGuidance",
        },
      ],
      notes: ["Not re-exported by `index.ts`."],
      variants: [
        {
          label: "Escalation",
          when: "`needs_decision`",
          covers: ["B1"],
          text: formatFindingDecisionReceiptGuidance("needs_decision"),
        },
        {
          label: "Repair or dispute",
          when: "`fixed` or `wont_fix`",
          covers: [],
          text: formatFindingDecisionReceiptGuidance("wont_fix"),
        },
      ],
    },
  ],
};

function outlook(overrides: Partial<SubmissionOutlook>): SubmissionOutlook {
  return {
    kind: "plan",
    targetRef: PLAN_REF,
    state: "rejected",
    pendingRefs: [],
    undecidedRefs: [],
    ...overrides,
  };
}
