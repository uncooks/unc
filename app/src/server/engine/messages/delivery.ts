import {
  formatBlockerReference,
  formatQuestionAnswerBody,
  formatQuestionAnswerLines,
  formatQuestionAnsweredHead,
  type MatchedQuestionAnswers,
} from "@/lib/question-answer";
import { formatRegionComments } from "@/lib/region-comment-lines";

// ---------------------------------------------------------------------------
// Plan approval / rejection (task-orchestration.ts)
// ---------------------------------------------------------------------------

export const PLAN_APPROVED = "Plan approved by user.";

/** MCP tools refused in every plan phase, whatever the approval and validation policy. */
export type PlanningRefusedTool = "create_task" | "create_child" | "submit_result";

/**
 * Refusal for a tool that only runs once the task is in execution.
 *
 * `authoring` means no plan is under review yet, so the way out is
 * `submit_plan`. The approval branch names no approver: a direct goal child's
 * Plan goes to its goalie, every other Plan to the user.
 */
export function formatPlanningPhaseRefusal(input: {
  tool: PlanningRefusedTool;
  planGate: string;
  requirePlanApproval: boolean;
  validationEffort: string;
}): string {
  const head = `\`${input.tool}\` is refused while the task is in planning.`;
  if (input.planGate !== "authoring") {
    return `${head} Your plan is submitted; retry once the task moves to execution.`;
  }
  const submit = `${head} Submit your plan with \`submit_plan\` first`;
  if (input.requirePlanApproval) {
    return `${submit}; the task moves to execution once the plan is approved.`;
  }
  return input.validationEffort !== "off"
    ? `${submit}; the task moves to execution once plan validation passes.`
    : `${submit}.`;
}

export interface PlanRegionComment {
  /** The quoted plan region the comment refers to. */
  quote: string;
  /** The user's comment about that region. */
  body: string;
  /** Source lines of the region in the plan, when the surface recorded them. */
  line?: number;
  lineEnd?: number;
}

/** One comment left on a line of a diff in the code-review drawer. */
export interface DiffLineComment {
  /** Path in the changed tree. */
  file: string;
  /** Line number within `file`'s new text: comments anchor to the new side only. */
  line: number;
  side: "new";
  body: string;
}

export type DiffCommentsScope =
  | { kind: "commit"; sha: string }
  | { kind: "uncommitted" }
  | { kind: "task" };

function diffCommentsScopeLabel(scope: DiffCommentsScope): string {
  if (scope.kind === "commit") return `commit ${scope.sha.slice(0, 7)}`;
  return scope.kind === "uncommitted" ? "the uncommitted changes" : "the whole task";
}

/**
 * Formats a batch of diff comments delivered to the coordinator.
 *
 * NOT `formatPlanRejectedMessage`: that one says "Plan rejected" in its first
 * words and quotes plan prose. A reviewer commenting on code has not rejected a
 * plan, and the coordinator needs the file and line to act on — a quoted region
 * would be ambiguous the moment the same line appears twice.
 *
 * `scope` names what the reviewer was looking at (`commit 7094b08`,
 * `the uncommitted changes`, `the whole task`), because the same file and line
 * mean different things in different scopes.
 */
export function formatDiffCommentsMessage(input: {
  scope: DiffCommentsScope;
  comments: readonly DiffLineComment[];
  feedback?: string;
}): string {
  const parts: string[] = [
    `The user reviewed ${diffCommentsScopeLabel(input.scope)} and left ${
      input.comments.length === 1 ? "a comment" : `${String(input.comments.length)} comments`
    }:`,
  ];
  input.comments.forEach((c, i) => {
    // `path:line` is the form every editor and every agent already resolves.
    parts.push(`\n[${String(i + 1)}] ${c.file}:${String(c.line)}\n${c.body}`);
  });
  const feedback = input.feedback?.trim();
  if (feedback) {
    parts.push(`\nAdditional feedback:\n\n${feedback}`);
  }
  return parts.join("\n");
}

export interface DocumentDiffComment {
  field: "title" | "kind" | "body";
  /** Comments anchor to the revised document only. */
  side: "after";
  line?: number;
  quote: string;
  body: string;
}

export type DocumentDiffCommentTarget =
  | { kind: "proposal_diff"; proposalRef: string }
  | { kind: "revision_diff"; fromRef: string | null; toRef: string };

function documentDiffSubject(target: DocumentDiffCommentTarget): string {
  return target.kind === "proposal_diff"
    ? `document proposal ${target.proposalRef}`
    : `document diff ${target.fromRef ?? "empty"} -> ${target.toRef}`;
}

/** Numbered document comment blocks, each quoting the region it is about. */
function documentDiffCommentBlocks(comments: readonly DocumentDiffComment[]): string[] {
  return comments.map(
    (comment, index) =>
      `[${String(index + 1)}] ${comment.field}${
        comment.line === undefined ? "" : `, line ${String(comment.line)}`
      }\n> ${comment.quote}\n\n${comment.body}`,
  );
}

export function formatDocumentDiffCommentsMessage(input: {
  target: DocumentDiffCommentTarget;
  resultAttemptRef?: string;
  comments: readonly DocumentDiffComment[];
  feedback?: string;
}): string {
  const subject = documentDiffSubject(input.target);
  const firstLine =
    input.resultAttemptRef !== undefined
      ? `The user commented on ${subject} while reviewing ${input.resultAttemptRef}. The Result remains pending and has not been rejected:`
      : `The user commented on ${subject}:`;
  return [
    firstLine,
    ...documentDiffCommentBlocks(input.comments),
    ...(input.feedback?.trim() ? ["Additional feedback:", input.feedback.trim()] : []),
  ].join("\n\n");
}

/** A member's change request on a Result attempt, with their note. */
export function formatResultChangesRequestedMessage(input: {
  resultAttemptRef: string;
  feedback: string;
}): string {
  // Markdown feedback starts its own block, so a leading list or heading keeps
  // its meaning.
  return `The user requested changes on ${input.resultAttemptRef}.\n\nAdditional feedback:\n\n${input.feedback.trim()}`;
}

/** Head of a plan comment that quotes no region: free-form feedback on the whole plan. */
const PLAN_FEEDBACK_HEAD = "Additional feedback";

/**
 * A plan rejection with content: freeform feedback alone, or region
 * comments, where any feedback is the last, excerpt-less comment.
 */
export type PlanRejection =
  | { kind: "feedback"; feedback: string }
  | { kind: "comments"; comments: readonly [PlanRegionComment, ...PlanRegionComment[]] };

export function formatPlanRejectedMessage(rejection: PlanRejection): string {
  if (rejection.kind === "feedback") return `Plan rejected: ${rejection.feedback}`;
  return `Plan rejected. Comments on the plan (line, quote, comment):\n${formatRegionComments(
    rejection.comments,
    PLAN_FEEDBACK_HEAD,
  )}`;
}

/**
 * Comments left on a plan that the user did NOT reject.
 *
 * Same comment blocks as the rejection, opposite verdict: the plan is still the
 * current one and still pending the user's decision. The framing has to say
 * that outright — a coordinator reading region comments in the shape it only
 * ever sees on a rejection will resubmit, and a resubmission rejects the plan
 * the user was still weighing.
 */
export function formatPlanCommentsMessage(input: {
  /** Exact revision ref of the plan the comments were written against. */
  planRef: string;
  comments: readonly PlanRegionComment[];
}): string {
  return [
    `The user commented on your plan ${input.planRef}. The plan is NOT rejected — it is still the current plan and still pending approval. Comments (line, quote, comment):`,
    formatRegionComments(input.comments, PLAN_FEEDBACK_HEAD),
  ].join("\n");
}

export interface WireframeElementComment {
  elementId: string;
  elementName: string;
  offsetX: number;
  offsetY: number;
  body: string;
}

/** Agent delivery for one batch of comments pinned to an immutable revision. */
export function formatWireframeCommentsMessage(input: {
  ref: string;
  comments: readonly WireframeElementComment[];
  feedback?: string;
}): string {
  return [
    `Wireframe comments on ${input.ref}:`,
    ...input.comments.map(
      (comment) =>
        `- ${comment.elementName} [${comment.elementId}] at (${String(comment.offsetX)}, ${String(comment.offsetY)}) px within the element: ${comment.body}`,
    ),
    ...(input.feedback ? [`\nAdditional feedback:\n\n${input.feedback.trim()}\n`] : []),
    `Read ${input.ref} and inspect its PNG before revising, if needed.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Todo delivery lines (todo-create.ts)
// ---------------------------------------------------------------------------

export function formatAssignmentLine(agentWire: string, content: string, seq: number): string {
  return `[assignment #${String(seq)}] from ${agentWire}: ${content} (use \`todos finish ${String(seq)} --content TEXT\`)`;
}

export function formatQuestionLine(agentWire: string, content: string, seq: number): string {
  return `[question #${String(seq)}] from ${agentWire}: ${content} (use \`todos answer ${String(seq)} --content TEXT\`)`;
}

// ---------------------------------------------------------------------------
// Parent-to-child questions (ask-child.ts)
// ---------------------------------------------------------------------------

/** `ask_child` delivery line for the child coordinator's mirrored question todo. */
export function formatParentQuestionLine(input: {
  parentRef: string;
  content: string;
  seq: number;
  /** `ask_child(return_to_planning)`: the same call returned this task to planning. */
  returnedToPlanning?: boolean;
}): string {
  const line = `[question #${String(input.seq)}] from parent task (${input.parentRef}) coordinator: ${input.content} (use \`todos answer ${String(input.seq)} --content TEXT\`)`;
  return input.returnedToPlanning
    ? `${line}\nYour parent task also returned this task to planning: answer this question, then submit a replacement Plan that reflects it.`
    : line;
}

/** Content of the asker's own question todo recorded on the parent task. */
export function formatAskChildSourceContent(input: { childRef: string; content: string }): string {
  return `Asked child ${input.childRef}: ${input.content}`;
}

/** Sender of the answer delivered back to the asking parent coordinator. */
export function formatChildCoordinatorSender(childRef: string): string {
  return `child task (${childRef}) coordinator`;
}

// ---------------------------------------------------------------------------
// ask_user tool reply (mcp/tools/coordinator.ts)
// ---------------------------------------------------------------------------

/** What `ask_user` did with the todo. */
export type AskUserReplyOutcome =
  | { kind: "created" }
  | { kind: "merged"; addedCount: number; totalCount: number }
  | { kind: "replaced"; replacedSeq: number }
  | { kind: "nothing_to_replace" };

function pluralQuestions(count: number): string {
  return `${String(count)} ${count === 1 ? "question" : "questions"}`;
}

/** The `note` beside `id` in the `ask_user` tool result. */
export function formatAskUserReply(args: { id: number; outcome: AskUserReplyOutcome }): string {
  const { id, outcome } = args;
  const outcomeNote =
    outcome.kind === "merged"
      ? `Added ${pluralQuestions(outcome.addedCount)} to your open question todo #${String(id)}, which now has ${pluralQuestions(outcome.totalCount)}. The user answers them together; do not call ask_user again for these. To drop the earlier questions and ask only a new list, call ask_user with replace: true and the full list.`
      : outcome.kind === "replaced"
        ? `Closed todo #${String(outcome.replacedSeq)} and replaced it with todo #${String(id)}; the user answers only the new questions.`
        : outcome.kind === "nothing_to_replace"
          ? `You had no open question to replace, so this created todo #${String(id)}.`
          : `Created question todo #${String(id)}.`;
  return outcomeNote;
}

/** What `request_document_access` did with the request todo; counts are documents. */
export type DocumentAccessReplyOutcome =
  | { kind: "created" }
  | { kind: "merged"; addedCount: number; totalCount: number }
  | { kind: "replaced"; replacedSeq: number }
  | { kind: "nothing_to_replace" };

function pluralDocuments(count: number): string {
  return `${String(count)} ${count === 1 ? "document" : "documents"}`;
}

/** The `note` beside `id` in the `request_document_access` tool result. */
export function formatDocumentAccessReply(args: {
  id: number;
  outcome: DocumentAccessReplyOutcome;
}): string {
  const { id, outcome } = args;
  const outcomeNote =
    outcome.kind === "merged"
      ? outcome.addedCount === 0
        ? `Added your message to your open access request todo #${String(id)}; its ${pluralDocuments(outcome.totalCount)} already covered these refs.`
        : `Added ${pluralDocuments(outcome.addedCount)} to your open access request todo #${String(id)}, which now lists ${pluralDocuments(outcome.totalCount)}. The user answers the whole request; do not call request_document_access again for these. To drop the earlier request and ask only for a new list, call request_document_access with replace: true and the full list.`
      : outcome.kind === "replaced"
        ? `Closed todo #${String(outcome.replacedSeq)} and replaced it with access request todo #${String(id)}; the user answers only the new request.`
        : outcome.kind === "nothing_to_replace"
          ? `You had no open access request to replace, so this created todo #${String(id)}.`
          : `Created access request todo #${String(id)}.`;
  return `${outcomeNote} The user's answer arrives like an ask_user answer. Documents they grant are attached to this task with edit access.`;
}

/**
 * Validation-question variant. Validators report structured findings and then
 * complete the pass rather than answering the todo as a free-text question.
 */
export function formatValidationQuestionLine(
  agentWire: string,
  content: string,
  seq: number,
): string {
  return `[validation request #${String(seq)}] from ${agentWire}: ${content} (report findings individually, then complete the validation)`;
}

export function formatBlockerLine(agentWire: string, content: string, seq: number): string {
  return `[blocker #${String(seq)}] from ${agentWire}: ${content} (use \`todos resolve ${String(seq)} --content TEXT\`)`;
}

// ---------------------------------------------------------------------------
// Input provenance (where a delivered line came from, and when)
// ---------------------------------------------------------------------------

/** Human UI input attribution. */
export interface InputProvenance {
  atMs: number;
}

export function formatChannelPrivacyMarker(privacy: "public" | "private" | undefined): string {
  return privacy === "private"
    ? " [owner-only channel; task content is visible to project members]"
    : "";
}

/** ISO-8601 UTC to the second. One format, everywhere. */
export function formatProvenanceTimestamp(atMs: number): string {
  return `${new Date(atMs).toISOString().slice(0, 19)}Z`;
}

/**
 * The human UI attribution clause for the header of a delivered answer or chat.
 * Empty for an agent's own `answer_question` or a goal-bridge propagation.
 */
export function formatProvenanceClause(provenance: InputProvenance | undefined): string {
  return provenance ? ` via unc UI at ${formatProvenanceTimestamp(provenance.atMs)}` : "";
}

// ---------------------------------------------------------------------------
// Todo completion delivery lines (todos.ts)
// ---------------------------------------------------------------------------

export function formatAnswerLine(
  senderWire: string,
  parentSeq: number | null,
  seq: number,
  answer: string,
  provenance?: InputProvenance,
): string {
  return `${formatQuestionAnsweredHead(senderWire, seq, parentSeq)}${formatProvenanceClause(provenance)}: ${answer}`;
}

export function formatAnswersLine(
  senderWire: string,
  parentSeq: number | null,
  seq: number,
  lines: string,
  provenance?: InputProvenance,
): string {
  return `${formatQuestionAnsweredHead(senderWire, seq, parentSeq)}${formatProvenanceClause(provenance)}:\n${lines}`;
}

export function buildAnswerPayload(
  seq: number,
  answered: MatchedQuestionAnswers,
  senderWire: string,
  parentSeq: number | null,
  provenance?: InputProvenance,
): { deliveryLine: string; resolution: string } {
  const resolution = formatQuestionAnswerBody(answered, senderWire, seq, parentSeq);
  const deliveryLine =
    answered.kind === "multi"
      ? formatAnswersLine(
          senderWire,
          parentSeq,
          seq,
          formatQuestionAnswerLines(answered.pairs),
          provenance,
        )
      : formatAnswerLine(senderWire, parentSeq, seq, answered.answer, provenance);
  return { deliveryLine, resolution };
}

export function formatDismissedLine(
  senderWire: string,
  parentSeq: number | null,
  seq: number,
  message: string,
): string {
  return `[question #${String(seq)} dismissed] by ${senderWire}${formatBlockerReference(parentSeq)}: ${message}`;
}

function formatCommitClause(commitSha: string | undefined): string {
  return commitSha ? ` (commit ${commitSha})` : "";
}

export function formatBlockerResolvedLine(
  agentWire: string,
  seq: number,
  resolution: string,
  commitSha?: string,
): string {
  return `[blocker #${String(seq)} resolved] by ${agentWire}: ${resolution}${formatCommitClause(commitSha)}`;
}

export function formatAssignmentFinishedLine(
  agentWire: string,
  seq: number,
  outcome: string,
  commitSha?: string,
): string {
  return `[assignment #${String(seq)} finished] by ${agentWire}: ${outcome}${formatCommitClause(commitSha)}`;
}

/** An assignment created under a still-open blocker finished, so the blocker can be resolved. */
export function formatCascadeReadyLine(
  childSeq: number,
  agentWire: string,
  outcome: string,
  commitSha: string | undefined,
  parentSeq: number,
): string {
  return `[assignment #${String(childSeq)} finished] by ${agentWire}${formatBlockerReference(parentSeq)}: ${outcome}${formatCommitClause(commitSha)} (use \`todos resolve ${String(parentSeq)} --content TEXT\`)`;
}

export function formatChannelAttachmentReply(input: {
  attachedNotices: readonly string[];
  alreadyAttached: readonly { ref: string; channelId: string }[];
  notSelected: readonly string[];
}): string {
  const status: string[] = [];
  if (!input.attachedNotices.length) status.push("No new channels attached.");
  if (input.alreadyAttached.length) {
    status.push(
      `Already attached: ${input.alreadyAttached.map(({ ref, channelId }) => `${channelId} (${ref})`).join(", ")}`,
    );
  }
  if (input.notSelected.length) status.push(`Not selected: ${input.notSelected.join(", ")}`);
  return [...input.attachedNotices, ...(status.length ? [status.join("\n")] : [])].join("\n\n");
}
