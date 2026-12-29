import {
  COORDINATOR_FINDING_DECISION_GUIDANCE,
  GOALIE_FINDING_DECISION_GUIDANCE,
  GOALIE_OWN_PLAN_FINDING_GUIDANCE,
} from "./finding-decision-guidance";
import type {
  ValidationFindingDecisionStatus,
  ValidationFindingStatus,
  ValidationFindingClosedReason,
  ValidationItem,
  ValidationSettlementDeliveryIntentPayload,
} from "@/server/db/schema";

/** Closes every plan pass assignment: memory review belongs to Result passes. */
const PLAN_VALIDATION_MEMORY_SCOPE = "Do not audit existing memories during plan validation.";

/**
 * The ref header every validator assignment opens with, above its pass brief.
 * A plan pass ends with the memory scope line; a Result pass ends with its
 * memory changes, when there are any.
 */
export function formatValidatorAssignment(input: {
  taskRef: string;
  previousValidationRefs: readonly string[];
  targetRef: string;
  targetKind: "plan" | "result";
  content: string;
  memoryChangeLines: readonly string[];
}): string {
  return [
    `Review task: ${input.taskRef}`,
    `Target: ${input.targetRef}`,
    ...(input.previousValidationRefs.length > 0
      ? [`Previous validations: ${input.previousValidationRefs.join(", ")}`]
      : []),
    "",
    input.content,
    ...(input.targetKind === "plan"
      ? ["", PLAN_VALIDATION_MEMORY_SCOPE]
      : input.memoryChangeLines.length > 0
        ? ["", formatValidationMemoryChanges(input.memoryChangeLines)]
        : []),
  ].join("\n");
}

export function formatFindingRejectNotice(input: { ref: string; reason: string }): string {
  return (
    `The user rejected finding ${input.ref}: ${input.reason}\n\n` +
    "The finding is closed: do not repair it and do not record a finding_decision for it."
  );
}

/**
 * An owner comment is input, not a ruling: the finding stays open and the
 * agent weighs it. The coordinator owes a fresh `finding_decision`; a
 * reviewing validator weighs it at re-verification.
 */
export function formatFindingCommentNotice(input: {
  ref: string;
  text: string;
  recipient: "coordinator" | "validator";
}): string {
  return (
    `The user commented on finding ${input.ref}: ${input.text}\n\n` +
    (input.recipient === "coordinator"
      ? `Weigh it as the owner's input. Record a finding_decision on ${input.ref} that reflects it before your next submission.`
      : "Weigh it as the owner's input when you judge this finding.")
  );
}

export const GOAL_PLAN_VALIDATION_ASSIGNMENT = "Review this pending goal Plan.";

export const PLAN_VALIDATION_INSTRUCTION =
  "Plan validation in progress. The validator is reviewing this plan. Its findings " +
  "will be delivered to you; do not resubmit unless the findings ask for changes.";

export interface AgentFacingFinding {
  ref: string;
  severity: ValidationItem["severity"];
  title: string;
  detail: string | null;
  path?: string | null;
  decisionStatus?: ValidationFindingDecisionStatus | null;
  status?: ValidationFindingStatus | null;
  closedReason?: ValidationFindingClosedReason | null;
  refs?: readonly string[];
  notes?: readonly string[];
}

export function formatFindingLines(finding: AgentFacingFinding): string[] {
  const path = finding.path ? ` · ${finding.path}` : "";
  const decision =
    finding.status === "closed"
      ? ` (closed: ${finding.closedReason ?? "unspecified"})`
      : finding.decisionStatus === "pending"
        ? " (needs decision)"
        : finding.decisionStatus === "suggested"
          ? " (validator suggests an owner decision)"
          : "";
  const lines = [`${finding.severity} ${finding.ref} — ${finding.title}${path}${decision}`];
  if (finding.refs && finding.refs.length > 0) lines.push(`  refs: ${finding.refs.join(", ")}`);
  for (const note of finding.notes ?? []) lines.push(`  ${note}`);
  if (finding.detail) {
    for (const line of finding.detail.split("\n")) lines.push(line ? `  ${line}` : "");
  }
  return lines;
}

export function formatFindingBlocks(findings: readonly AgentFacingFinding[]): string[] {
  return findings.flatMap((finding, index) =>
    index === 0 ? formatFindingLines(finding) : ["", ...formatFindingLines(finding)],
  );
}

export function formatPlanValidationAssignment(planRevisionRef: string): string {
  return [
    `Run a **plan validation** pass: read the exact Plan revision with \`read ${planRevisionRef}\` and review it.`,
    "Keep your review concise but thorough. Focus on:",
    "  - Logical issues against current code",
    "  - Incomplete functionality / missing states / missing cases",
    "  - Code correctness",
    "  - Following project conventions",
    "  - Performance implications",
    "  - Test coverage",
    "  - Security considerations",
    "\n",
    "Report each finding via `report_finding`; the tool call is the only thing the coordinator receives. End with `complete_validation`.",
  ].join("\n");
}

/**
 * Memory changes a solo task's validator reviews on a Result pass.
 * Callers append this section only when there is at least one line.
 */
export function formatValidationMemoryChanges(lines: readonly string[]): string {
  return [
    "Review memory changes since the last review:",
    ...lines,
    "Read each change with `memory_changelog` (diffs, including deleted content) and the current body with `mem get <id>`. " +
      "Report each memory defect via report_finding with memory://<id> in its title and detail, never in refs. Do not edit memories yourself.",
  ].join("\n");
}

/** A re-verification pass that exists only because task memory has changes no Result pass has reviewed. */
export function formatMemoryReverificationAssignment(targetRef: string): string {
  return [
    `Re-verify memory for ${targetRef}: task memory has pending changes no Result review has covered, and no findings are assigned to you.`,
    "Review only the memory changes listed below. Report each finding via report_finding. End your turn with complete_validation.",
  ].join("\n");
}

export function formatFrozenResultValidationAssignment(input: {
  attemptRef: string;
  taskRef: string;
  approvedPlanRefs: readonly string[];
  itemLines: readonly string[];
  repairFindingRefs: readonly string[];
  ownerDecisionRefs: readonly string[];
}): string {
  return [
    `Run a review pass for Result ${input.attemptRef}.`,
    `task: ${input.taskRef}`,
    `approved plans: ${input.approvedPlanRefs.length === 0 ? "none" : input.approvedPlanRefs.join(", ")}`,
    "items:",
    ...(input.itemLines.length === 0 ? ["none"] : input.itemLines),
    `repair findings: ${input.repairFindingRefs.length === 0 ? "none" : input.repairFindingRefs.join(", ")}`,
    `owner decisions: ${input.ownerDecisionRefs.length === 0 ? "none" : input.ownerDecisionRefs.join(", ")}`,
    "Read referenced bodies on demand with read(ref).",
    "Report each finding via report_finding. End your turn with complete_validation.",
    "Use `todos raise --content TEXT` if blocked.",
  ].join("\n");
}

export interface GoalChildFindingPacketItem {
  ref: string;
  severity: "BLOCKER" | "MAJOR" | "MINOR";
  decision: "fix" | "answer";
  comment: string | null;
  authorizedChange: string | null;
  title: string;
  detail: string | null;
  refs?: readonly string[];
}

export function renderGoalChildFindingPacket(input: {
  resultAttemptRef: string;
  findings: readonly GoalChildFindingPacketItem[];
  assignment: string;
  bootstrap?: string;
}): string {
  return [
    `Validation of ${input.resultAttemptRef} found issues:`,
    "",
    ...formatFindingBlocks(
      input.findings.map((finding) => ({
        ref: finding.ref,
        severity: finding.severity,
        title: finding.title,
        detail: finding.detail,
        refs: finding.refs,
        notes: [
          ...(finding.comment ? [`comment: ${finding.comment}`] : []),
          ...(finding.decision === "answer" && finding.authorizedChange
            ? [`authorized_change: ${finding.authorizedChange}`]
            : []),
        ],
      })),
    ),
    "",
    "Assignment for this turn:",
    input.assignment,
    ...(input.bootstrap ? ["", input.bootstrap] : []),
    "",
    "Check findings against approved scope and recorded owner decisions. Repair authorized findings, then submit_result when ready.",
    ...(input.findings.length > 0 ? [COORDINATOR_FINDING_DECISION_GUIDANCE] : []),
  ].join("\n");
}

export interface GoalReviewContextInput {
  eligibleValidatorRoles?: readonly string[];
  changes: readonly {
    authorizedChange: string;
    decision: string;
    actorKind: string;
    actorAgentId: number | null;
    actorUserId: string | null;
  }[];
}

function formatDecisionActor(change: GoalReviewContextInput["changes"][number]): string {
  return change.actorAgentId !== null
    ? `${change.actorKind} ${String(change.actorAgentId)}`
    : change.actorUserId !== null
      ? `${change.actorKind} ${change.actorUserId}`
      : change.actorKind;
}

export function formatGoalReviewContext(input: GoalReviewContextInput): string[] {
  const lines: string[] = [];
  if (input.eligibleValidatorRoles) {
    lines.push(`eligible validator roles: ${input.eligibleValidatorRoles.join(", ") || "none"}`);
  }
  lines.push("behavioral and architectural changes since the task began:");
  if (input.changes.length === 0) lines.push("- none");
  for (const change of input.changes) {
    lines.push(
      `- ${change.authorizedChange} [${change.decision}; decided by ${formatDecisionActor(change)}]`,
    );
  }
  return lines;
}

/** Goalie settlement line when a pass of the round ended without a reviewer. */
export const GOALIE_UNAVAILABLE_REVIEWER_RECOVERY =
  "An unavailable reviewer's findings stay open. Once that agent is recovered or started, call request_validation on the same exact target and role; a repair review stays with its original reviewer.";

export function formatGoalieValidationSettlementNotice(input: {
  targetKind: "plan" | "result";
  planRef: string | null;
  passes: readonly SettlementPass[];
  changes: GoalReviewContextInput["changes"];
  overAttemptCap: boolean;
  /** The round reviewed the goal's own Plan, not a child's. */
  ownPlan?: boolean;
}): string {
  const lines: string[] = [];
  if (input.targetKind === "plan" && input.planRef !== null) {
    lines.push(`Validation round settled for Plan revision ${input.planRef}.`);
  }
  for (const pass of input.passes) {
    if (lines.length > 0) lines.push("");
    lines.push(...formatValidationSettlementPass(pass));
  }
  if (input.changes.length > 0) {
    lines.push("", "Behavioral and architectural changes since the task began:");
    for (const change of input.changes) {
      lines.push(
        `- ${change.authorizedChange} [${change.decision}; decided by ${formatDecisionActor(change)}]`,
      );
    }
  }
  lines.push("");
  if (input.passes.some((pass) => pass.status === "unavailable"))
    lines.push(GOALIE_UNAVAILABLE_REVIEWER_RECOVERY);
  if (input.ownPlan) {
    lines.push(
      input.passes.some((pass) => pass.findings.length > 0)
        ? GOALIE_OWN_PLAN_FINDING_GUIDANCE
        : "The goal Plan stays pending for the user's approval.",
    );
    return lines.join("\n");
  }
  // Only a pending decision is the goalie's to answer. A child's `wont_fix` is
  // its case to the validator that re-verifies the finding, so it is not
  // listed here and does not summon the decision guidance.
  if (
    input.passes.some((pass) =>
      pass.findings.some((finding) => finding.decisionStatus === "pending"),
    )
  ) {
    lines.push(GOALIE_FINDING_DECISION_GUIDANCE);
  }
  if (input.overAttemptCap) {
    lines.push(
      "Five reviewed attempts consumed this child's review budget; request_changes is unavailable.",
      "Choose: finding_decision for pending owner decisions within the approved goal, accept, create_child(from_result=<attempt ref>) to carry findings into a replacement, or ask_user for an unrelated blocker. For a pending decision beyond the approved goal, ask the user with ask_user.",
    );
  } else {
    lines.push(
      input.targetKind === "result"
        ? "Choose: request_validation, finding_decision for pending owner decisions, accept, or request_changes to send ordinary findings back to the child for repair."
        : "Choose: request_validation, finding_decision for pending owner decisions, accept, or request_changes.",
    );
  }
  return lines.join("\n");
}

export type SettlementPass = ValidationSettlementDeliveryIntentPayload["passes"][number];

export function formatValidationSettlementPass(pass: SettlementPass): string[] {
  const count = pass.findings.length;
  const role = pass.requestedRoleSlug ?? "validator";
  const findingBlocks =
    count === 0
      ? []
      : [
          "",
          ...formatFindingBlocks(
            pass.findings.map((finding) => ({
              ...finding,
              refs: finding.refs.flatMap((ref) => (ref.ref ? [ref.ref] : [])),
            })),
          ),
        ];
  // A pass that never returned a verdict carries its loss reason in `summary`.
  // Announcing it as a report with zero findings reads as a clean review of
  // work nobody looked at, which is how a lost validator became an approval.
  // Stored event payloads may omit status; those represent completed rounds.
  if (pass.status !== undefined && pass.status !== "completed") {
    return [
      `${role} did not review ${pass.validationRef}: the pass ended as ${pass.status}.`,
      ...(pass.unavailableCode ? [`Diagnostic: ${pass.unavailableCode}`] : []),
      pass.summary ?? "No reason recorded.",
      ...findingBlocks,
    ];
  }
  return [
    `${role} reported on ${pass.validationRef}: ${String(count)} finding${count === 1 ? "" : "s"}.`,
    pass.summary ?? "No summary recorded.",
    ...findingBlocks,
  ];
}

/** Where a task's current Plan revision or Result attempt stands after validation. */
export type SubmissionTargetState =
  | "validating"
  | "rejected"
  | "awaiting_user"
  | "awaiting_goalie"
  | "pending"
  | "approved"
  | "changes_requested"
  | "submitted"
  | "accepted"
  | "invalidated"
  | "cancelled";

export interface SubmissionOutlook {
  kind: "plan" | "result";
  targetRef: string;
  state: SubmissionTargetState;
  /** Findings of this kind whose answer the owner owes. */
  pendingRefs: readonly string[];
  /** Findings of this kind still lacking a coordinator decision. */
  undecidedRefs: readonly string[];
}

const SETTLED_TARGET_STATUS: Record<
  Exclude<SubmissionTargetState, "rejected" | "changes_requested" | "validating">,
  string
> = {
  awaiting_user: "awaits the owner's approval",
  awaiting_goalie: "awaits the goalie's review",
  pending: "is pending",
  approved: "is approved",
  submitted: "awaits review",
  accepted: "is accepted",
  invalidated: "is invalidated",
  cancelled: "is cancelled",
};

/**
 * One line naming the current target's state and the coordinator's next move.
 * A rejected Plan or a Result with changes requested stays that way until the
 * coordinator resubmits: no reviewer looks at a finding decision before then.
 */
export function formatSubmissionOutlook(outlook: SubmissionOutlook): string {
  const target = `${outlook.kind === "plan" ? "Plan" : "Result"} ${outlook.targetRef}`;
  const owed =
    outlook.pendingRefs.length > 0
      ? `The owner owes a decision on ${outlook.pendingRefs.join(", ")}`
      : null;
  switch (outlook.state) {
    case "rejected":
    case "changes_requested": {
      const verdict = outlook.state === "rejected" ? "was rejected" : "has changes requested";
      const resubmit =
        outlook.kind === "plan"
          ? `submit_plan a revision with current_plan: ${outlook.targetRef}`
          : "submit_result a new attempt";
      if (owed) return `${target} ${verdict}. ${owed}; wait for it before you resubmit.`;
      if (outlook.undecidedRefs.length > 0)
        return `${target} ${verdict}. Record a finding_decision on ${outlook.undecidedRefs.join(", ")}, then ${resubmit}.`;
      return `${target} ${verdict} and stays that way until you resubmit; nothing reviews your finding decisions before that. Next: ${resubmit}.`;
    }
    case "validating":
      return `${target} is under validation; wait for the settlement notice.`;
    default:
      return `${target} ${SETTLED_TARGET_STATUS[outlook.state]}.${owed ? ` ${owed}.` : ""}`;
  }
}

export function formatChildValidationSettlementNotice(
  payload: ValidationSettlementDeliveryIntentPayload,
  outlook: SubmissionOutlook | null = null,
): string {
  const lines: string[] = [];
  for (const pass of payload.passes) {
    if (lines.length > 0) lines.push("");
    lines.push(...formatValidationSettlementPass(pass));
  }
  const findings = payload.passes.flatMap((pass) => pass.findings);
  const openFindings = findings.filter((finding) => finding.status !== "closed");
  const acceptedAdvice = findings.filter(
    (finding) => finding.status === "closed" && finding.closedReason === "accepted",
  );
  if (acceptedAdvice.length > 0) {
    lines.push(
      "",
      "Advisory findings were accepted and closed. No finding_decision or resubmission is needed for that advice.",
    );
  }
  if (openFindings.length > 0) {
    lines.push(
      "",
      "Treat validator findings as evidence and assess them critically. Challenge requested work that drifts beyond the task brief; a validator's scope expansion carries no automatic authority. Escalate genuine task-scope ambiguity to the user.",
    );
  }
  if (outlook) lines.push(formatSubmissionOutlook(outlook));
  else if (openFindings.length > 0)
    lines.push(
      openFindings.every((finding) => finding.decisionStatus === "pending")
        ? "The owner owes the pending finding decisions; wait for the recorded answers."
        : "Resolve authorized findings in the next submission.",
    );
  // The outlook's undecided refs are what the submission gate refuses on. A
  // rejected target may be held by one outside this round (an earlier finding
  // an owner comment reopened); a released target asks only about this
  // round's own findings, never about someone else's open advice.
  const needsCoordinatorDecision = outlook
    ? outlook.state === "rejected" || outlook.state === "changes_requested"
      ? outlook.undecidedRefs.length > 0
      : openFindings.some((finding) => outlook.undecidedRefs.includes(finding.ref))
    : openFindings.some((finding) => finding.decisionStatus !== "pending");
  if (needsCoordinatorDecision) lines.push(COORDINATOR_FINDING_DECISION_GUIDANCE);
  return lines.join("\n");
}

/** Appended to a validation assignment when the user requested it from task chat. */
export function formatValidationUserInstructions(text: string): string {
  return `Additional instructions from the user:\n${text}`;
}

/**
 * Refusal when a goal admission would take the goal past its live-agent cap:
 * a fresh `request_validation` pass, a manual `add_worker`, or both reading the
 * same count.
 */
export function formatGoalAgentCapRefusal(input: {
  live: number;
  requested: number;
  cap: number;
}): string {
  return `goal concurrency cap: ${String(input.live)} live or reserved agent(s) on the goal + ${String(input.requested)} requested exceeds the goalie budget of ${String(input.cap)} (yourself + ${String(input.cap - 1)} concurrent validators). use \`workers stop\` to free the slot of a validator whose verdict you already have`;
}
