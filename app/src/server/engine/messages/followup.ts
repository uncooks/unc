import type { events } from "@/server/db/schema";
import { formatProvenanceClause } from "./delivery";

// ---------------------------------------------------------------------------
// Follow-up header (review.ts / webhooks.ts / task-orchestration.ts)
// ---------------------------------------------------------------------------

/**
 * Header injected at the top of a follow-up message when a completed task is
 * reopened. Code targets retain their PR branch; finite follow-ups describe
 * the new branch. Preserve the original user text after the divider.
 *
 * `prRef` is optional: omitted when no PR artifact exists (e.g. user-initiated
 * follow-up on a task that completed without a tracked PR).
 */
export function formatFollowupHeader(opts: {
  memoryRepair?: boolean;
  prRef?: string;
  prUrl?: string;
  newBranch: string;
  /** Retained PR branch for a trigger-head follow-up; no merge or new-branch inference. */
  codeTargetBranch?: string;
  /**
   * The branch the follow-up branch was cut from. `null`/absent for a REPO-LESS
   * project, where there is no branch at all: the reopen still happens (the
   * agent resumes in its scratch workspace), so the header degrades to a bare
   * "Follow-up" divider rather than orienting the agent on branches that do not
   * exist.
   */
  defaultBranch?: string | null;
  projectRemoteName?: string;
  localBase?: boolean;
  userText: string;
}): string {
  // Render prRef as a link when a URL is available
  const prRefDisplay = opts.prRef
    ? opts.prUrl
      ? `[${opts.prRef}](${opts.prUrl})`
      : opts.prRef
    : null;
  if (opts.codeTargetBranch !== undefined) {
    const title = prRefDisplay ? `## Follow-up on PR ${prRefDisplay}` : "## Follow-up";
    const remote = opts.projectRemoteName
      ? ` on project remote \`${opts.projectRemoteName}\` (checkout \`origin\`)`
      : "";
    return `${title}\nContinue on the retained PR branch \`${opts.codeTargetBranch}\` at its current remote head${remote}.\n\n---\n\n${opts.userText}`;
  }
  const base = !opts.defaultBranch
    ? ""
    : opts.localBase
      ? `local base \`${opts.defaultBranch}\``
      : opts.projectRemoteName
        ? `latest \`origin/${opts.defaultBranch}\` (project remote \`${opts.projectRemoteName}\`)`
        : `latest \`${opts.defaultBranch}\``;
  const branchLine = base
    ? ` You're on a fresh follow-up branch \`${opts.newBranch}\` cut from the ${base}.`
    : "";
  const prLine = prRefDisplay
    ? `## Follow-up on merged PR ${prRefDisplay}\n` +
      `Your previous PR (${prRefDisplay}) was merged.${branchLine}`
    : `## Follow-up${branchLine ? `\n${branchLine.trimStart()}` : ""}`;
  const header = opts.memoryRepair ? "## Memory repair after completion" : prLine;
  return `${header}\n\n---\n\n${opts.userText}`;
}

/**
 * Attribute a UI-authored human message to the signed-in account member
 * who spoke, with the time of their input.
 */
export function formatUiUserMessage(
  senderWire: string,
  text: string,
  atMs: number,
  options?: { resultReview?: boolean },
): string {
  return (
    (options?.resultReview === true ? `${RESULT_REVIEW_CHAT_NOTE}\n` : "") +
    `Message from ${senderWire}${formatProvenanceClause({ atMs })}:\n${text}`
  );
}

/** Tells a coordinator in Result review that a chat message leaves the review in place. */
const RESULT_REVIEW_CHAT_NOTE =
  "Your submitted Result is in review. This message did not reopen execution, and answering it does not affect the review. " +
  "Changing the submitted Result's frozen inputs (for example, a new commit on its branch) invalidates it and reopens execution; then resubmit with `submit_result`.";

/** The durable UserChat event owns the attachment notice on every delivery path. */
export function formatUserChatInput(
  event: Pick<typeof events.$inferSelect, "payload" | "createdAt">,
  senderWire: string,
  options?: { resultReview?: boolean },
): string {
  if (event.payload.type !== "UserChat") throw new Error("UserChat event required");
  const userText = formatUiUserMessage(
    senderWire,
    event.payload.text,
    event.createdAt.getTime(),
    options,
  );
  return event.payload.channelAttachmentNotice
    ? `${event.payload.channelAttachmentNotice}\n\n${userText}`
    : userText;
}
