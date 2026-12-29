import {
  COORDINATOR_FINDING_DECISION_GUIDANCE,
  FINDING_DECISION_WAIT_GUIDANCE,
} from "./finding-decision-guidance";
import { formatSubmissionOutlook, type SubmissionOutlook } from "./validation";

// ---------------------------------------------------------------------------
// Incomplete-todos nudge (runtime/signals.ts)
// ---------------------------------------------------------------------------

// Count-free: a queued reminder can outlive some of the todos it was queued for.
export function formatIncompleteTodosNudge(opts?: {
  isCoordinator?: boolean;
  isValidator?: boolean;
}): string {
  // A validator completes its validation assignment with complete_validation.
  if (opts?.isValidator) {
    return `You have incomplete todos and appear idle. Finish your validation pass: report findings with report_finding, then complete_validation. If you're blocked, use \`todos raise --content TEXT\`.`;
  }
  const head = `You have incomplete todos and appear idle. Use \`todos list\` to review them.`;
  if (opts?.isCoordinator) {
    return `${head} Act on work you can do and complete resolved todos. Use ask_user for unrelated blockers.\n${FINDING_DECISION_WAIT_GUIDANCE}`;
  }
  // Worker variant: the common cause of an idle worker holding open todos is
  // that it is blocked/waiting on another agent but hasn't said so. Tell it to
  // signal that instead of idle-looping (which just re-triggers this nudge).
  return `${head} If you're blocked or waiting on another agent, use \`todos raise --content TEXT\` or \`todos ask AGENT --content TEXT\` so the work can proceed — do not sit idle. Otherwise finish or complete them.`;
}

// ---------------------------------------------------------------------------
// Pre-plan file-change nudge (runtime/signals.ts)
// ---------------------------------------------------------------------------

export function formatPrePlanChangesNudge(): string {
  return "File changes detected before plan approval. Inspect the diff and revert only edits you made before approval. Do not discard changes you did not create or use a blanket working-tree reset. You are not allowed to make file changes until your plan is approved by the user.";
}

// ---------------------------------------------------------------------------
// Unsubmitted-Result nudge (engine/unsubmitted-result-nudge.ts)
// ---------------------------------------------------------------------------

/**
 * What submitting a Result actually does with the work, which is not the same
 * for every task that can submit one.
 *
 * - `repository`: an ordinary code task. Nothing it committed is on origin;
 *   publication pushes the branch and opens the PR from the frozen head.
 * - `goal_child`: `loadResultPublishIntent` refuses every task with a
 *   `goalTaskId`, so a child never pushes and never opens a PR. Its commits
 *   wait on the local child branch for the goalie to merge.
 * - `goal`: the goal branch is already on origin and its PR is already open:
 *   `set_task_progress(100)` arms `goal_reached_publish`, which pushes once the
 *   goal is in `assess`, the same phase that lifts the PR deferral. The Result
 *   freezes the deliverable and designates that PR.
 * - `itemless`: a Result without a repository primary. No branch or PR to deliver.
 */
export type UnsubmittedResultSubject = "repository" | "goal_child" | "goal" | "itemless";

/** Why the coordinator owes a Result right now. */
export type UnsubmittedResultReason =
  | "never_submitted"
  | "changes_requested"
  | "invalidated"
  | "goal_reached_unsubmitted"
  | "goal_needs_reassessment"
  | "goal_invalidated";

const UNSUBMITTED_RESULT_DELIVERY: Record<UnsubmittedResultSubject, string> = {
  repository:
    "Nothing you committed is on the remote yet. Publishing the Result is what pushes your branch and opens its pull request from the frozen head.",
  goal_child:
    "Your commits stay on your local branch until the goalie merges them into the goal branch. Nothing is pushed for a goal child and no pull request opens. The Result is the handoff.",
  goal: "Your branch is already on origin and its pull request is already open. What is missing is the Result, which freezes the deliverable and designates that pull request.",
  itemless: "This project has no repository. The Result itself is the deliverable.",
};

const UNSUBMITTED_RESULT_OPENING: Record<UnsubmittedResultReason, string> = {
  never_submitted: "You have gone idle without submitting a Result.",
  changes_requested:
    "Your last Result attempt came back with changes requested, and you have gone idle without resubmitting.",
  invalidated:
    "Your last Result attempt was invalidated after you submitted it, and you have gone idle without resubmitting.",
  goal_reached_unsubmitted:
    "You reported the goal reached and then went idle without submitting its Result.",
  goal_needs_reassessment:
    "Your last goal Result attempt came back with changes requested, which returned the goal to execution, and you have gone idle there.",
  goal_invalidated:
    "Your last goal Result attempt was invalidated after you submitted it, which returned the goal to execution, and you have gone idle there.",
};

/**
 * Fired from `handleTaskQuiescence` when the coordinator is idle, nothing else
 * on the task is running, and a Result is owed. Deliberately NOT in
 * `COUNTED_SYSTEM_INPUT_KINDS`: at threshold the loop circuit breaker errors
 * the agent, and failing a task whose work exists but was never submitted is
 * the worst available answer to "you forgot to submit".
 *
 * `recordedCommitsSinceAttempt` counts `commit` ARTIFACTS recorded on the
 * coordinator's branch. It is never described as a branch head and carries no
 * sha: the head a Result freezes comes from the assigned ref, not from an
 * artifact.
 */
export function formatUnsubmittedResultNudge(input: {
  subject: UnsubmittedResultSubject;
  projectHasRepository?: boolean;
  reason: UnsubmittedResultReason;
  recordedCommitsSinceAttempt: number;
  failingChecks?: readonly string[];
  firstCiError?: string;
}): string {
  const lines = [UNSUBMITTED_RESULT_OPENING[input.reason]];
  if (input.recordedCommitsSinceAttempt > 0) {
    const n = input.recordedCommitsSinceAttempt;
    // With no prior attempt there is no "then" to count from.
    lines.push(
      input.reason === "never_submitted"
        ? n === 1
          ? "1 commit is recorded on your branch."
          : `${String(n)} commits are recorded on your branch.`
        : n === 1
          ? "1 commit has been recorded on your branch since then."
          : `${String(n)} commits have been recorded on your branch since then.`,
    );
  }
  let msg = lines.join(" ");
  msg += `\n\n${
    input.subject === "itemless" && input.projectHasRepository === true
      ? "The Result itself is the deliverable."
      : UNSUBMITTED_RESULT_DELIVERY[input.subject]
  }`;
  if (input.failingChecks && input.failingChecks.length > 0) {
    msg += `\n\nCI is still failing: ${input.failingChecks.join(", ")}.`;
    if (input.firstCiError) msg += `\nFirst failing check: ${input.firstCiError}`;
  }
  msg +=
    input.reason === "goal_needs_reassessment" || input.reason === "goal_invalidated"
      ? "\n\nCall `set_task_progress(100)` to return the goal to assessment, then `submit_result`."
      : input.subject === "itemless"
        ? "\n\nFix what needs fixing and call `submit_result`."
        : "\n\nFix what needs fixing, commit it, and call `submit_result`.";
  return msg;
}

// ---------------------------------------------------------------------------
// Unfixed-CI reminder (engine/ci-failure-unfixed-nudge.ts) — once per failing set
// ---------------------------------------------------------------------------

/**
 * Fired from `handleTaskQuiescence` when the coordinator went idle with its
 * Result attempt under review and the PR's settled CI still red on the
 * current head. It goes out once per (cycle, head, failing check set), so
 * going idle after it is the acknowledgment; nothing repeats it.
 */
export function formatCiFailureUnfixedNudge(input: {
  failingChecks: readonly string[];
  headSha?: string;
  firstCiError?: string;
}): string {
  const head = input.headSha ? ` on \`${input.headSha.slice(0, 8)}\`` : "";
  let msg = `CI is still failing${head} while your Result is under review: ${input.failingChecks.join(", ")}.`;
  if (input.firstCiError) msg += `\nFirst failing check: ${input.firstCiError}`;
  msg +=
    "\n\nIf your change causes a failure, fix it, commit and call `submit_result`." +
    " If it does not (environment, flaky test, a break already on the base branch), say so in your reply, naming each check and the cause." +
    "\nThe full logs are linked in the CI failure notice. This reminder is sent once for this set of failures.";
  return msg;
}

export function formatOpenValidationFindingsNudge(
  outlook: SubmissionOutlook | null = null,
): string {
  const guidance =
    !outlook || outlook.undecidedRefs.length > 0
      ? `\n${COORDINATOR_FINDING_DECISION_GUIDANCE}`
      : "";
  return `Validation findings are still open. ${outlook ? formatSubmissionOutlook(outlook) : "Resubmit after fixing authorized findings."}${guidance}`;
}

// ---------------------------------------------------------------------------
// Worker-work-unintegrated nudge (engine/review.ts) — once per task
// ---------------------------------------------------------------------------

/**
 * Once-per-task nudge fired from `handleTaskQuiescence` when a worker has
 * committed but the coordinator has not produced a newer commit on its own
 * branch (i.e. has not integrated the worker's work). The per-task dedup is
 * the SystemInput event row itself — the nudge is NOT in
 * `COUNTED_SYSTEM_INPUT_KINDS`.
 *
 * Worded so the coordinator can deliberately skip integration when the
 * worker output should be discarded — the warning's job is visibility, not
 * forcing a merge.
 */
export function formatWorkerWorkUnintegratedNudge(
  workerCount: number,
  commitCount: number,
  oldestWorkerCommitSha: string,
  ownerScoped = false,
): string {
  const workers = workerCount === 1 ? "1 worker has" : `${String(workerCount)} workers have`;
  const commits = commitCount === 1 ? "1 commit" : `${String(commitCount)} commits`;
  return (
    `${workers} ${commits} on their own branches that you haven't merged into the coordinator branch yet. ` +
    `Worker worktrees can be wiped at any time (workers stop, PR close, task cancel) and the work will be lost — ` +
    `it never reaches the remote because workers can't push. ` +
    `Oldest unintegrated commit: ${oldestWorkerCommitSha.slice(0, 12)}.\n\n` +
    `If you want to keep the work: from your worktree, \`git merge --no-ff <worker-branch>\` for each worker, ` +
    `resolve any conflicts, and commit. Committing records the work; submitting your Result is what hands it off.\n\n` +
    `If the worker output should be discarded, run \`workers stop\` — this is a one-time reminder per ` +
    (ownerScoped ? "Plan or Result attempt in this cycle, " : "follow-up cycle, ") +
    `not a block. The choice is yours, but make it deliberately.`
  );
}

// ---------------------------------------------------------------------------
// Refused member Result acceptance (engine/results/acceptance-refusal.ts)
// ---------------------------------------------------------------------------

export interface ResultAcceptBlockingWorker {
  wireName: string;
  working: boolean;
}

/**
 * A member pressed Accept and the Result safety gate refused it because
 * non-validator workers are still live. `stoppable` are working or idle workers
 * with no stop request; `exiting` were stopped and are finishing their memory
 * review, which no further `stop_agent` speeds up.
 */
export function formatResultAcceptWorkersUnstoppedNudge(input: {
  stoppable: readonly ResultAcceptBlockingWorker[];
  exiting: readonly string[];
}): string {
  const lines = input.stoppable
    .map((worker) => `- \`${worker.wireName}\` (${worker.working ? "working" : "idle"})`)
    .join("\n");
  const exiting =
    input.exiting.length > 0
      ? `\n\nAlready stopping, no action needed: ${input.exiting.map((name) => `\`${name}\``).join(", ")}.`
      : "";
  return (
    `The user tried to accept your Result, but acceptance was refused: workers must be stopped first so their memory review can run.\n\n` +
    `Still running:\n${lines}${exiting}\n\n` +
    `Call \`workers stop\` on each worker whose work is done and integrated. Let a working worker finish its assignment first, or stop it if its work is no longer needed. ` +
    `The user will retry acceptance once the workers are stopped.`
  );
}

/**
 * A member pressed Accept and the Result safety gate refused it because worker
 * commits are newer than the coordinator's integration. Stopping a worker never
 * clears this gate: only integration does, and integration moves the frozen
 * head, so the coordinator resubmits.
 */
export function formatResultAcceptWorkUnintegratedNudge(input: {
  count: number;
  oldestSha: string;
}): string {
  const commits =
    input.count === 1 ? "1 worker commit is" : `${String(input.count)} worker commits are`;
  return (
    `The user tried to accept your Result, but acceptance was refused: ${commits} newer than your integration` +
    (input.oldestSha ? ` (oldest ${input.oldestSha.slice(0, 12)})` : "") +
    `.\n\n` +
    `From your worktree, \`git merge --no-ff <worker-branch>\` for each worker, resolve conflicts and commit. ` +
    `Integrating changes the Result's frozen head, so then call \`submit_result\` for a new attempt; the user reviews that attempt.\n\n` +
    `Do not stop a worker before its branch is merged: its worktree is the only copy of that work, and stopping it does not clear this refusal.`
  );
}

/**
 * A member pressed Accept on a goal and acceptance was refused because direct
 * children or untriaged backlog tasks of the goal are still open.
 */
export function formatResultAcceptGoalChildrenNudge(taskNumbers: readonly number[]): string {
  const refs = taskNumbers.map((n) => `#${String(n)}`).join(", ");
  return (
    `The user tried to accept this goal's Result, but acceptance was refused: these tasks are still open: ${refs}.\n\n` +
    `Drive each direct child to completion or \`cancel_child\` it. Triage each backlog task: \`promote_task_to_backlog\` hands it to the user, \`cancel_task\` drops it. ` +
    `The user will retry acceptance once none remain.`
  );
}

/**
 * Once-per-review-episode nudge fired from `handleTaskQuiescence` when the task
 * has moved to review and one or more non-validator workers are sitting IDLE
 * and were never stopped — so they will never get their memory-review dream and
 * the coordinator would otherwise dream before them. The nudge asks the
 * coordinator to decide: stop the finished workers (which triggers their dreams,
 * after which the coordinator dreams last) or keep working. The coordinator's
 * own dream is held until no live un-stopped worker remains, so the memory
 * review does not start until the coordinator acts.
 *
 * `wireNames` lists only idle workers with no shutdown request and no dream
 * marker, and the caller reads them under the task row lock. Workers that are mid-turn are none of this message's
 * business, which is why it never claims the whole task is idle. Dedup is the
 * SystemInput event row itself (re-armed each fresh review episode); the kind
 * is NOT in `COUNTED_SYSTEM_INPUT_KINDS`.
 */
export function formatWorkersIdleUnstoppedNudge(wireNames: readonly string[]): string {
  const subj =
    wireNames.length === 1
      ? "1 worker is idle and was never stopped"
      : `${String(wireNames.length)} workers are idle and were never stopped`;
  const lines = wireNames.map((name) => `- \`${name}\``).join("\n");
  return (
    `This task moved to review and ${subj} ` +
    `and need you to decide how to wrap up:\n\n${lines}\n\n` +
    `decide one of:\n\n` +
    `1. If their work is done and integrated, call \`workers stop\` on each finished ` +
    `worker so they wrap up (memory review) and their worktrees are freed.\n` +
    `2. If there's more to do, keep working or delegate follow-ups with \`todos assign AGENT --content TEXT\`.\n\n` +
    `This is a one-time reminder for this review, not a block.`
  );
}

/**
 * Committed with the review notification claim (`maybeNotifyTaskReview`) when
 * the task has `runDevServer` enabled, and when the user turns Run dev server on
 * during a Result review. Asks the coordinator to boot the app's dev server so
 * the user can review the running result live via the preview tunnel. The kind
 * is NOT in `COUNTED_SYSTEM_INPUT_KINDS`. Warm-up (avoiding the cold-compile 502)
 * is the dev script's job, not this prompt's — see `app/server.ts`.
 */
export function formatRunDevServerNudge(): string {
  return "Do `mem search dev server`, read memories if needed and then call `run_dev_server` so user could verify your work, leave it running";
}

/**
 * Nudge for a goalie that has gone idle with NOTHING running toward its goal:
 * no live child, an approved plan
 * and progress under 100. That combination is the goal quietly stalling — the
 * goalie's own idling between waves is normal, so nothing else in the
 * quiescence path says anything about it.
 *
 * NOT counted by the loop breaker (see `maybeFireGoalIdleNudge`): erroring a
 * goalie fails the whole goal, which is far too destructive a response to "you
 * have been idle for a while". It is throttled instead.
 */
export function formatGoalIdleNudge(opts: {
  pct: number | null;
  backlogLeftovers: number;
}): string {
  const progress =
    opts.pct == null ? "no progress reported yet" : `progress at ${String(opts.pct)}%`;
  const leftovers =
    opts.backlogLeftovers > 0
      ? `\n\nThere ${opts.backlogLeftovers === 1 ? "is 1 task" : `are ${String(opts.backlogLeftovers)} tasks`} ` +
        `under this goal still waiting to be triaged (\`list_tasks\`). For each: fold it into an upcoming wave, ` +
        `\`cancel_task\` it if it is out of scope, or \`promote_task_to_backlog\` to hand it to the user's global ` +
        `backlog. A goal cannot be marked reached while any of them are pending.`
      : "";
  return (
    `Nothing is running toward this goal right now — no child task is active (${progress}).\n\n` +
    `Decide the next move: plan the next wave and create its children with \`create_child\`, or — if the target is ` +
    `actually met — finish with \`set_task_progress({pct: 100, note})\`. If you are blocked on a user's decision not already represented by a pending or disputed finding, use \`ask_user\`.${leftovers}\n${FINDING_DECISION_WAIT_GUIDANCE}`
  );
}

/** One child finding escalated to the goalie and still waiting on its decision. */
export interface GoalPendingDecisionNudgeItem {
  childRef: string;
  findingRef: string;
  title: string;
}

/**
 * Nudge for a goalie that went idle while a child finding escalated to it is
 * still pending: the notice was delivered, nobody answered, and the goalie has
 * no open `ask_user`. The child stays blocked on that decision, and because
 * the child is live `formatGoalIdleNudge` never speaks.
 *
 * Throttled, not counted by the loop breaker, for the same reason as the
 * goal-idle nudge: erroring a goalie fails the whole goal.
 */
export function formatGoalPendingDecisionNudge(opts: {
  items: readonly GoalPendingDecisionNudgeItem[];
}): string {
  const lines = opts.items.map(
    (item) => `- child ${item.childRef}: ${item.findingRef} — ${item.title}`,
  );
  const header =
    opts.items.length === 1
      ? "A child task's validation finding is waiting on your decision:"
      : `${String(opts.items.length)} child validation findings are waiting on your decision:`;
  return (
    `${header}\n\n${lines.join("\n")}\n\n` +
    `Answer with \`finding_decision\` (the option number or your own answer, or reject with a reason) when it stays within the approved goal. ` +
    `If it goes beyond the approved goal, ask the user with \`ask_user\`, then record their answer with \`finding_decision\`. ` +
    `The child stays blocked until the decision is recorded. You are reminded again, at most every 5 minutes, while it stays unanswered.`
  );
}

/**
 * Nudge fired by the scheduler's `long_idle_workers` pass when a task that is
 * still EXECUTING has a worker sitting idle past
 * `LONG_IDLE_WORKER_MIN_IDLE_MS` while its coordinator is itself idle.
 *
 * The review-time `workers_idle_unstopped_nudge` cannot cover this: it needs
 * the whole task quiet AND flipped to review. A worker that finished its
 * assignment mid-execution just keeps holding its worktree and its runtime
 * slot, and nothing says so.
 *
 * Throttled per task (`LONG_IDLE_WORKERS_NUDGE_THROTTLE_MS`) and NOT in
 * `COUNTED_SYSTEM_INPUT_KINDS`. "One of your workers has been idle a while"
 * must never error a coordinator that is deliberately keeping a worker around.
 */
export function formatLongIdleWorkersNudge(
  workers: readonly { wireName: string; idleMinutes: number }[],
): string {
  const lines = workers
    .map((w) => `- \`${w.wireName}\`: idle for ${String(w.idleMinutes)} min`)
    .join("\n");
  const subj = workers.length === 1 ? "This worker has" : "These workers have";
  return (
    `${subj} been idle for a while and the task is still running:\n\n${lines}\n\n` +
    `If their work is done and integrated, \`workers stop\` each one. That is what triggers their memory-review ` +
    `dream and frees the worktree. If you still need them, give them work ` +
    `(\`todos assign AGENT --content TEXT\`). Repeats at most every 30 minutes.`
  );
}

export interface StaleBlockerNudgeBlocker {
  seq: number;
  fromWire: string;
  openMinutes: number;
  content: string;
}

export interface StaleBlockerNudgeQuestion {
  seq: number;
  fromWire: string;
}

const STALE_BLOCKER_EXCERPT_CHARS = 160;

function blockerExcerpt(content: string): string {
  const flat = content.replace(/\s+/g, " ").trim();
  return flat.length > STALE_BLOCKER_EXCERPT_CHARS
    ? `${flat.slice(0, STALE_BLOCKER_EXCERPT_CHARS)}…`
    : flat;
}

/**
 * Nudge fired by the scheduler's `stale_blocker` pass when a blocker addressed
 * to the coordinator has been open past `STALE_BLOCKER_MIN_AGE_MS` with no open
 * delegation (`assign`) or escalation (`ask_user`) under it.
 *
 * A blocked worker is idle until the coordinator acts, so every minute a
 * blocker sits behind new work costs a worker. Blockers and questions are
 * listed oldest first, the order the coordinator is asked to handle them in.
 *
 * Throttled per task (`STALE_BLOCKER_NUDGE_THROTTLE_MS`) and NOT in
 * `COUNTED_SYSTEM_INPUT_KINDS`: a slow blocker must never error the coordinator.
 */
export function formatStaleBlockerNudge(
  blockers: readonly StaleBlockerNudgeBlocker[],
  questions: readonly StaleBlockerNudgeQuestion[],
): string {
  const blockerLines = blockers
    .map(
      (b) =>
        `- todo #${String(b.seq)} from \`${b.fromWire}\` (open ${String(b.openMinutes)} min): ${blockerExcerpt(b.content)}`,
    )
    .join("\n");
  const header =
    blockers.length === 1
      ? "This blocker has been waiting on you for more than 10 minutes:"
      : "These blockers have been waiting on you for more than 10 minutes:";
  const questionClause =
    questions.length === 0
      ? ""
      : ` Then use \`todos answer ID --content TEXT\` for your open questions, oldest first: ${questions
          .map((q) => `#${String(q.seq)} from \`${q.fromWire}\``)
          .join(", ")}.`;
  return (
    `${header}\n\n${blockerLines}\n\n` +
    `Stop starting or relaying new work. Resolve the open blockers first, oldest first: ` +
    `\`todos resolve ID --content TEXT\`, or \`todos assign AGENT --content TEXT --blocker ID\` to delegate the fix.${questionClause}\n\n` +
    `If you cannot resolve a blocker yourself, escalate it with \`ask_user\` (\`parent_id\` set to the blocker's todo id) instead of holding it. ` +
    `Repeats at most every 10 minutes while a blocker stays unhandled.`
  );
}

export const RESUME_CONTINUE_NUDGE = "continue";

/** Continue input for a goal coordinator whose session Pause/Resume carried over. */
export const GOALIE_RESUME_CONTINUE_NUDGE =
  "continue. The goal resumed on the same goal branch and session: re-read your progress note and `list_tasks` to recover where you were. If the user amended the target, update the goal content and re-plan the next wave against it — do not rewrite already-merged history.";
