import type {
  ResultAcceptOutcomeReason,
  ResultAcceptOutcomeStatus,
} from "@/lib/result-accept-outcome";
import { formatTaskRef } from "@/lib/unc-ref";
import type { ChildStatusNoticeStatus } from "@/server/db/schema";
import { GOALIE_FINDING_DECISION_GUIDANCE } from "./finding-decision-guidance";
import {
  formatFindingLines,
  formatGoalReviewContext,
  type GoalReviewContextInput,
} from "./validation";

export function formatResultInvalidatedMessage(reason: string): string {
  return `Your submitted Result is invalid because ${reason}. Submit a new Result.`;
}

/**
 * An action took the task out of Result review before anyone decided, so the
 * submitted attempt closed. Unchanged work is resubmitted as-is.
 */
export function formatResultReviewExitedMessage(input: { goal: boolean }): string {
  const resubmit = input.goal
    ? "call `set_task_progress(100)` to return the goal to assessment, then `submit_result` with the same summary and items"
    : "call `submit_result` again with the same summary and items";
  return `The task left review before a decision on your submitted Result, so that attempt is closed. Read the new input that took it out of review; it arrives next to this notice, before or after it. If that input needs no changes, ${resubmit}.`;
}

/** The goalie lowered progress during review, closing its submitted goal Result. */
export function formatGoalReopenedResultClosedMessage(): string {
  return "You reopened the goal with `set_task_progress`, so your submitted goal Result is closed. Finish the new work, then call `set_task_progress(100)` and `submit_result` again.";
}

export function formatReverificationUnavailableMessage(roleSlug: string | null): string {
  return `Re-verification is unavailable for validator role '${roleSlug ?? "unknown"}'. The next submission will assign its open findings to the default validator role.`;
}

export function formatFindingDecisionMessage(ref: string, actionLine: string): string {
  return `Finding decision for ${ref}\n${actionLine}`;
}

function escapeGoalNoticeControlCharacters(value: string): string {
  let escaped = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint !== undefined &&
      ((codePoint <= 0x1f && codePoint !== 0x0a) || codePoint === 0x7f)
    ) {
      escaped += `\\u${codePoint.toString(16).padStart(4, "0")}`;
    } else {
      escaped += character;
    }
  }
  return escaped;
}

export function formatGoalNotice(instruction: string, dataLines: readonly string[]): string {
  return [instruction, ...dataLines.map(escapeGoalNoticeControlCharacters)].join("\n");
}

interface GoalChildNoticeData {
  projectSlug: string;
  childNumber: number;
  childTitle: string;
}

function formatChildLine(data: GoalChildNoticeData): string {
  return `child: ${formatTaskRef(data.projectSlug, data.childNumber)} (${data.childTitle})`;
}

export interface GoalResultValidationHint {
  round: {
    id: string;
    status: "running" | "settled" | "cancelled";
    requesters: readonly string[];
    passRefs: readonly string[];
    reason: string | null;
  } | null;
  lastCancelled: { id: string; reason: string | null } | null;
  hasSettledGoalieRound: boolean;
}

export type GoalReviewIntegrationHint =
  | {
      kind: "result";
      attemptRef: string;
      validation?: GoalResultValidationHint;
      context: GoalReviewContextInput;
    }
  | {
      kind: "legacy_branch";
      branch: string;
      headSha: string | null;
    };

/** What the parent reads to review: the exact attempt, or the child when it has no Result. */
function reviewReadTarget(hint: GoalReviewIntegrationHint | null): string {
  return hint?.kind === "result" ? "its exact attempt" : "the child";
}

/** The review rows; the summary, items and evidence are read from the exact attempt. */
function formatReviewLines(hint: GoalReviewIntegrationHint | null): string[] {
  if (hint === null) return [];
  if (hint.kind === "legacy_branch") {
    return [
      `review: branch \`${hint.branch}\`${hint.headSha ? ` @ ${hint.headSha.slice(0, 7)}` : ""}`,
    ];
  }
  const { eligibleValidatorRoles, changes } = hint.context;
  return [
    `review: ${hint.attemptRef}`,
    ...(eligibleValidatorRoles
      ? [`eligible validator roles: ${eligibleValidatorRoles.join(", ") || "none"}`]
      : []),
    ...(changes.length > 0 ? formatGoalReviewContext({ changes }) : []),
  ];
}

function goalResultReviewInstruction(hint: GoalReviewIntegrationHint | null): string {
  const validation = hint?.kind === "result" ? hint.validation : undefined;
  if (validation?.round?.status === "running")
    return "A goal child is in Result review. Its exact attempt has a running validation round. Wait for its terminal notice before choosing a review action.";
  if (validation?.hasSettledGoalieRound)
    return "A goal child is in Result review. Call `read` on its exact attempt and review its settled goalie validation, then accept it or request changes subject to the existing finding, frozen-head, and merge gates.";
  return `A goal child settled into review. Call \`read\` on ${reviewReadTarget(hint)}, then request validation for its exact Result attempt and accept it or request changes. Child-owned settlement alone does not authorize goalie acceptance.`;
}

/** A child notice that needs the parent: Result review, or an escalated question. */
export type ChildReviewNoticeInput = GoalChildNoticeData &
  (
    | { reason: "review"; reviewHint: GoalReviewIntegrationHint | null }
    | { reason: "escalation"; questionRef: string; questionSeq: number }
  );

/** Status-only parent notification: never includes child content or review evidence. */
export function formatChildStatusOnlyNotice(input: {
  status: Exclude<ChildStatusNoticeStatus, "closed">;
  projectSlug: string;
  childNumber: number;
}): string {
  return `${input.status} ${formatTaskRef(input.projectSlug, input.childNumber)}`;
}

export type ChildClosedOutcome = "completed" | "cancelled" | "failed";

/**
 * `<outcome> <ref>`. A failed child that reports to its parent adds the
 * recovery step: its branch and worktree survive the failure untouched.
 */
export function formatChildClosedNotice(input: {
  projectSlug: string;
  childNumber: number;
  outcome: ChildClosedOutcome;
  /** Set only for a failed child whose content routes to its parent. */
  recovery?: "goal" | "collab";
}): string {
  const line = `${input.outcome} ${formatTaskRef(input.projectSlug, input.childNumber)}`;
  if (input.outcome !== "failed" || input.recovery === undefined) return line;
  return [
    line,
    input.recovery === "goal"
      ? "Read the child with `read` and recover its branch and worktree, then create a replacement child for the rest or ask_user."
      : "Read the child with `read` and recover its branch and worktree, then create a replacement child for the rest, ask_user, or consult members.",
  ].join("\n");
}

const ACCEPT_OUTCOME_REASON_TEXT: Record<ResultAcceptOutcomeReason, string> = {
  memory_conflict: "a memory conflict",
  document_conflict: "a document conflict",
  document_repair: "document repair",
  cancelled: "the attempt was cancelled",
  invalidated: "the attempt was invalidated",
};

/**
 * One sentence names the outcome and the next step. Content mode adds the
 * child's title and the request_changes feedback as escaped detail lines.
 */
export function formatResultAcceptOutcomeNotice(input: {
  mode: "content" | "status";
  status: ResultAcceptOutcomeStatus;
  projectSlug: string;
  childNumber: number;
  childTitle?: string;
  attemptRef: string;
  reason?: string;
  reasonCategory?: ResultAcceptOutcomeReason;
}): string {
  const subject = `Your acceptance of ${input.attemptRef} (child ${formatTaskRef(input.projectSlug, input.childNumber)})`;
  const because = input.reasonCategory
    ? `: ${ACCEPT_OUTCOME_REASON_TEXT[input.reasonCategory]}`
    : "";
  const sentence =
    input.status === "acceptance_confirmed"
      ? `${subject} is confirmed. No action needed.`
      : input.status === "acceptance_returned"
        ? `${subject} was returned for changes${because}. The child will repair and resubmit; review its next Result.`
        : input.status === "acceptance_not_applied"
          ? `${subject} was not applied. Use \`read\` on the child and accept its Result attempt currently awaiting review, if any.`
          : `${subject} ended${because}. Do not retry this ref.`;
  if (input.mode === "status" || input.status === "acceptance_ended") return sentence;
  return formatGoalNotice(sentence, [
    ...(input.childTitle ? [`title: ${input.childTitle}`] : []),
    ...(input.reason ? [`reason: ${input.reason}`] : []),
  ]);
}

export function formatGoalChildStatusNotice(data: ChildReviewNoticeInput): string {
  return data.reason === "review"
    ? formatGoalNotice(goalResultReviewInstruction(data.reviewHint), [
        formatChildLine(data),
        ...formatReviewLines(data.reviewHint),
      ])
    : formatGoalNotice(
        `A goal child escalated a question. Read ${data.questionRef} and use \`todos answer ${String(data.questionSeq)} --content TEXT\` to unblock it.`,
        [formatChildLine(data)],
      );
}

export function formatDescendantTaskNotice(data: {
  ownerKind: "goal" | "collab";
  creatorTaskId: string;
  creatorRef: string;
  creatorNumber: number;
  creatorTitle: string;
  createdTaskId: string;
  createdRef: string;
  createdNumber: number;
  createdTitle: string;
}): string {
  return formatGoalNotice(
    data.ownerKind === "goal"
      ? "A goal descendant created a backlog task. Read its task ref with `read` and triage it into a goal wave, cancellation, or the user backlog."
      : "A collab descendant created a backlog task. Read its task ref with `read` and triage it: fold it into a `create_child` and then `cancel_task` it, `cancel_task` it, or `promote_task_to_backlog` it to the user backlog.",
    [
      `creator task id: ${data.creatorTaskId}`,
      `creator: #${String(data.creatorNumber)} (${data.creatorTitle})`,
      `creator ref: ${data.creatorRef}`,
      `created task id: ${data.createdTaskId}`,
      `created task: #${String(data.createdNumber)} (${data.createdTitle})`,
      `created task ref: ${data.createdRef}`,
    ],
  );
}

interface ChildQuestionNoticeData extends GoalChildNoticeData {
  content: string;
  questions: readonly { content: string }[] | null;
}

/** A child's question as asked: its numbered items when it has several, else its content. */
export function formatChildQuestionBody(
  data: Pick<ChildQuestionNoticeData, "content" | "questions">,
): string {
  return data.questions && data.questions.length > 1
    ? data.questions.map((item, i) => `${String(i + 1)}. ${item.content}`).join("\n")
    : data.content;
}

function formatChildQuestionLines(data: ChildQuestionNoticeData): string[] {
  return [formatChildLine(data), `question: ${formatChildQuestionBody(data)}`];
}

export function formatGoalChildQuestionNotice(data: ChildQuestionNoticeData): string {
  return formatGoalNotice("A goal child asks a question.", formatChildQuestionLines(data));
}

export function formatGoalPlanReviewNotice(
  input: { ref: string; projectSlug: string; childNumber: number },
  context: GoalReviewContextInput,
): string {
  return [
    `A goal child ${formatTaskRef(input.projectSlug, input.childNumber)} submitted Plan revision ${input.ref} and requires your approval.`,
    ...formatGoalReviewContext(context),
    "Call request_validation for this ref. After the round settles, call accept or request_changes.",
  ].join("\n");
}

export function formatGoalFindingOwnerReviewNotice(input: {
  parentKind?: string;
  ref: string;
  severity: "BLOCKER" | "MAJOR" | "MINOR";
  title: string;
  detail: string | null;
  path: string | null;
  decision: string;
  proposal: string | null;
  /** The coordinator's numbered choices, from the lineage root. */
  options?: readonly string[] | null;
  refs?: readonly string[];
}): string {
  const options = input.options ?? [];
  return [
    `Finding ${input.ref} needs owner review.`,
    ...formatFindingLines({
      ref: input.ref,
      severity: input.severity,
      title: input.title,
      detail: input.detail,
      path: input.path,
      refs: input.refs,
      notes: [
        `decision: ${input.decision}`,
        `question: ${input.proposal ?? "none"}`,
        ...options.map((option, index) => `option ${String(index + 1)}: ${option}`),
      ],
    }),
    input.parentKind === "collab"
      ? "Use finding_decision to answer the pending owner decision, or reject it with a reason. Consult members for decisions outside the approved scope; do not treat chat as a recorded decision. Read the child’s current Plan or Result before accepting or requesting changes."
      : GOALIE_FINDING_DECISION_GUIDANCE,
  ].join("\n");
}

/** `create_child` refusal while the Plan authorizing a goal's execution is not approved. */
export const GOAL_CHILD_PLAN_APPROVAL_REFUSAL =
  "the goal plan must be approved before creating children";

/** `ask_child` refusal for a direct child whose lifecycle is closed. */
export const ASK_CHILD_CLOSED_REFUSAL =
  "the child is closed; ask_child only reaches a live (nonterminal) direct child";

/** `ask_child` refusal for a direct child that has no coordinator agent yet. */
export const ASK_CHILD_NO_COORDINATOR_REFUSAL =
  "the child has no coordinator to receive the question yet; ask again once it has started";

/** `ask_child(return_to_planning)` refusal for a child whose workflow has no planning phase. */
export const ASK_CHILD_REPLAN_PLANLESS_REFUSAL =
  "return_to_planning refused: the child's workflow starts without a planning phase. No question was sent.";

/** `ask_child(return_to_planning)` refusal for an executing child with no Plan to replace. */
export const ASK_CHILD_REPLAN_NO_PLAN_REFUSAL =
  "return_to_planning refused: the child has no executing Plan and is not a reopened follow-up. No question was sent.";

/** `ask_child(return_to_planning)` refusal for a child that is not executing or in review. */
export function formatAskChildReplanPhaseRefusal(phase: string): string {
  return `return_to_planning refused: the child is in ${phase}; only an executing child or one in Result review returns to planning. No question was sent.`;
}

export function formatReplacementStartFailureNotice(input: {
  replacementRef: string;
  sourceTaskRef: string;
  sourceResultRef: string;
  reason: string;
}): string {
  return [
    `Replacement child ${input.replacementRef} failed before consuming its first assignment and is archived.`,
    `source child: ${input.sourceTaskRef}`,
    `source Result: ${input.sourceResultRef}`,
    `reason: ${input.reason}`,
    `You can call create_child(from_result="${input.sourceResultRef}") again.`,
  ].join("\n");
}

export function formatReplacementRetirementNotice(code: string, sourceTaskId: string): string {
  return `replacement_retirement_unrecoverable:${code};source_task_id=${sourceTaskId}`;
}

export function formatValidationBudgetFailureReason(
  kind: "plan" | "result",
  refs: readonly string[],
): string {
  const what = kind === "plan" ? "Plan" : "Result";
  return [
    `Validation ran its full budget on this ${what} and BLOCKER or MAJOR findings are still open.`,
    ...refs.map((ref) => `finding: ${ref}`),
  ].join("\n");
}

export function formatFindingDecisionNotice(input: {
  ref: string;
  action: "answer" | "reject";
  /** The chosen option's text or the owner's own answer. */
  answer?: string | null;
  /** The owner's note on an answer, or the reason for a rejection. */
  note?: string | null;
  /**
   * Who recorded the decision: the user in the finding panel, the goal's
   * goalie, or the coordinator of the parent task named by its ref.
   */
  decidedBy?: "user" | "goalie" | { parentTaskRef: string };
}): string {
  const decidedBy = input.decidedBy ?? "user";
  const owner =
    typeof decidedBy === "object"
      ? `The parent task (${decidedBy.parentTaskRef}) coordinator`
      : decidedBy === "goalie"
        ? "The goalie"
        : "The user";
  const note = input.note?.trim();
  if (input.action === "answer") {
    return [
      formatFindingDecisionMessage(input.ref, `${owner} answered: ${input.answer?.trim() ?? ""}`),
      ...(note ? [`Note: ${note}`] : []),
      `Act on this answer, then record finding_decision fixed on ${input.ref}.`,
    ].join("\n");
  }
  return [
    formatFindingDecisionMessage(input.ref, `${owner} rejected the finding: ${note ?? ""}`),
    "The finding is closed: do not repair it and do not record a finding_decision for it.",
  ].join("\n");
}

/** The user's answer on a child finding, relayed to the goalie that owns it. */
export function formatGoalieFindingDecisionNotice(input: {
  ref: string;
  answer: string | null;
  note: string | null;
  childTaskRef: string;
}): string {
  return [
    formatFindingDecisionNotice({
      ref: input.ref,
      action: "answer",
      answer: input.answer,
      note: input.note,
    }),
    `Child task: ${input.childTaskRef}`,
    "The user recorded this decision in the child task's finding decision panel. Do not ask the user to answer it again.",
    "Reread the child's current Plan or Result and remaining validation gates. Resume the review: accept if the current target is eligible, or request changes for authorized repairs. Do not request changes solely for a finding the user rejected.",
  ].join("\n");
}

export interface ReverificationRepair {
  ref: string;
  disputed: boolean;
  rationale?: string | null;
  /** The owner's comments on the finding, oldest first. */
  ownerComments?: readonly string[];
}

export function formatReverificationAssignment(
  targetRef: string,
  repairs: readonly ReverificationRepair[],
): string {
  const disputed = repairs.filter((repair) => repair.disputed);
  const commented = repairs.filter((repair) => (repair.ownerComments ?? []).length > 0);
  return [
    `Perform re-verification of your findings for ${targetRef}.`,
    ...repairs.map((repair) => `finding: ${repair.ref}`),
    "Use update_finding to report on every existing finding.",
    ...(disputed.length === 0
      ? []
      : [
          "The coordinator disputed these and did not repair them. Judge the rationale on its merits: close the finding with update_finding if it holds, or report the finding again if it does not.",
          ...disputed.map(
            (repair) => `disputed: ${repair.ref} - ${repair.rationale?.trim() ?? "no rationale"}`,
          ),
        ]),
    ...(commented.length === 0
      ? []
      : [
          "The owner commented on these. Weigh each comment as the owner's input when you judge the finding.",
          ...commented.flatMap((repair) =>
            (repair.ownerComments ?? []).map(
              (comment) => `owner comment: ${repair.ref} - ${comment.trim()}`,
            ),
          ),
        ]),
    "Perform broader checks according to the criteria and file them with report_finding.",
    "End your turn with complete_validation. Use `todos raise --content TEXT` if blocked.",
  ].join("\n");
}

export function formatFreshPlanValidationAssignment(targetRef: string): string {
  return [
    `Run a plan validation pass: read the plan ${targetRef} and review it.`,
    "Report each finding via report_finding.",
    "Compare the plan against the task assignment and mark unauthorized changes needs_decision.",
    "End your validation with complete_validation.",
  ].join("\n");
}

export function formatQuestionDispositionFollowup(
  todoSeq: number,
  disposition: "answered" | "dismissed",
): string {
  const verb = disposition === "answered" ? "has been answered" : "was dismissed";
  return `Your pending question (todo #${String(todoSeq)}) ${verb}.`;
}

export interface ColleagueJoinedNoticeInput {
  userWire: string;
  agentWire: string;
  /** The role's selector in `request_validation`, named only for a goal validator. */
  roleSlug: string;
  roleDescription: string;
  /** A validator joined a goal: the goalie names its role in `request_validation`. */
  goalValidator: boolean;
}

export function formatColleagueJoinedNotice(input: ColleagueJoinedNoticeInput): string {
  const who = `@${input.agentWire} (${input.roleDescription})`;
  if (input.goalValidator) {
    return `${input.userWire} added validator ${who} to this goal. Its role \`${input.roleSlug}\` is now eligible in \`request_validation\` for child reviews.`;
  }
  return `${input.userWire} added ${who} to this task. Start delegating work that fits its role. It is idle until it gets work. Use \`todos assign ${input.agentWire} --content TEXT\` or \`todos ask ${input.agentWire} --content TEXT\` when the work fits its role.`;
}

export interface UserMentionNoticeInput {
  /** Where the user wrote the mentions; task chat when absent. */
  surface?:
    | "chat"
    | "question_answer"
    | "question_dismissal"
    | "tui_answer"
    | "plan_rejection"
    | "replanning"
    | "result_changes";
  userWire: string;
  /** The user's message, mentions included. */
  text: string;
  joined: readonly { wire: string }[];
  assignments: readonly { wire: string; seq: number }[];
  validations: readonly { wire: string; kind: "plan" | "result" }[];
  warnings: readonly string[];
}

const MENTION_SURFACE_LABEL: Record<NonNullable<UserMentionNoticeInput["surface"]>, string> = {
  chat: "task chat",
  question_answer: "a question answer",
  question_dismissal: "a question dismissal",
  tui_answer: "a terminal question answer",
  plan_rejection: "Plan rejection feedback",
  replanning: "replanning instructions",
  result_changes: "a Result change request",
};

export function formatUserMentionNotice(input: UserMentionNoticeInput): string {
  const lines = [
    `${input.userWire} addressed colleagues in ${MENTION_SURFACE_LABEL[input.surface ?? "chat"]}.`,
  ];
  lines.push("Message:", input.text, "");
  for (const joined of input.joined) {
    lines.push(`- joined: @${joined.wire}`);
  }
  for (const assignment of input.assignments) {
    lines.push(
      `- assigned in your name: @${assignment.wire} todo #${String(assignment.seq)}. Its outcome comes back to you.`,
    );
  }
  for (const validation of input.validations) {
    lines.push(
      `- ${validation.kind === "plan" ? "plan validation" : "code review"} started: @${validation.wire}. Findings arrive as usual.`,
    );
  }
  for (const warning of input.warnings) lines.push(`- not done: ${warning}`);
  lines.push("No reply is needed. Act on these only when their outcomes reach you.");
  return lines.join("\n");
}

/** Fork cancellation recipients and stable ordering are owned by the Resume transaction. */
export function formatTaskPauseForkCancellationNotice(
  forks: readonly { wireName: string; reason: string }[],
): string {
  return `Forks cancelled while paused: ${forks.map((fork) => `${fork.wireName} (${fork.reason})`).join(", ")}. Re-fork them if needed.`;
}

/** The goalie's request_changes assignment to a child coordinator. */
export function formatGoalieChildAssignment(assignment: string): string {
  return `Assignment from the goalie:\n\n${assignment}`;
}

/** Manager-authorized memory repair finished; the coordinator resubmits without memory edits. */
export const MEMORY_REPAIR_CONTINUE_MESSAGE =
  "Authorized memory repair is complete. Continue the task and resubmit its Result for normal review. No memory file edits are required; memory visibility is unchanged.";

/** The post-merge variant of `MEMORY_REPAIR_CONTINUE_MESSAGE`. */
export const POSTMERGE_MEMORY_REPAIR_CONTINUE_MESSAGE =
  "Authorized memory repair is complete. Continue the post-merge task and resubmit its Result for normal review. No memory file edits are required; memory visibility is unchanged.";

/** A post-merge memory repair's replacement carries the merged Result's documents. */
export const POSTMERGE_REPAIR_DOCUMENT_CARRY_NOTE =
  "The merged Result's documents carry into your next submit_result automatically. Do not include them again; pass a document ref in `exclude` to drop one.";

/** Restricted memories were repaired by a manager; the listed materialized conflicts remain. */
export function formatRestrictedMemoryRepairRemainder(unresolvedSeqs: readonly number[]): string {
  return `Authorized repair is complete for restricted memories. Resolve the remaining materialized conflicts (${unresolvedSeqs.map((seq) => `memory://${String(seq)}`).join(", ")}), then resubmit the post-merge Result. Do not edit restricted memories.`;
}

/** Collab review does not integrate a goal branch or request goalie validation. */
export function formatCollabChildReviewNotice(data: ChildReviewNoticeInput): string {
  return data.reason === "review"
    ? formatGoalNotice(
        `A child submitted a Result for your review. Consult members before accepting. Call \`read\` on ${reviewReadTarget(data.reviewHint)}, then accept or request_changes.`,
        [formatChildLine(data), ...formatReviewLines(data.reviewHint)],
      )
    : formatGoalNotice(
        `A child escalated a question. Read ${data.questionRef} and use \`todos answer ${String(data.questionSeq)} --content TEXT\` to unblock it.`,
        [formatChildLine(data)],
      );
}
export function formatCollabChildQuestionNotice(data: ChildQuestionNoticeData): string {
  return formatGoalNotice("A child asks a question.", formatChildQuestionLines(data));
}
export function formatCollabPlanReviewNotice(input: {
  ref: string;
  projectSlug: string;
  childNumber: number;
}): string {
  return `A child ${formatTaskRef(input.projectSlug, input.childNumber)} submitted Plan revision ${input.ref} for your approval. Read it, then accept or request_changes. Consult members when its scope needs a decision.`;
}
