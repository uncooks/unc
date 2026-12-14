import {
  RESUME_CONTINUE_NUDGE,
  GOALIE_RESUME_CONTINUE_NUDGE,
  formatCiFailureUnfixedNudge,
  formatGoalIdleNudge,
  formatGoalPendingDecisionNudge,
  formatIncompleteTodosNudge,
  formatLongIdleWorkersNudge,
  formatOpenValidationFindingsNudge,
  formatSubmissionOutlook,
  formatPrePlanChangesNudge,
  formatResultAcceptGoalChildrenNudge,
  formatResultAcceptWorkUnintegratedNudge,
  formatResultAcceptWorkersUnstoppedNudge,
  formatRunDevServerNudge,
  formatStaleBlockerNudge,
  formatUnsubmittedResultNudge,
  formatWorkerWorkUnintegratedNudge,
  formatWorkersIdleUnstoppedNudge,
} from "@/server/engine/messages";
import {
  FINDING_REF,
  OLDER_SHA,
  PLAN_REF,
  SIBLING_FINDING_REF,
  SIBLING_TASK_REF,
  TASK_REF,
} from "../fixtures";
import type { Group } from "../types";

export const NUDGES_GROUP: Group = {
  slug: "nudges",
  title: "Nudges",
  blurb:
    "Sent when an agent goes idle with something unfinished, or, for the three Result acceptance nudges, when a member's Accept press is refused for a blocker the coordinator can clear. Most are throttled or fire once per task; a few count against the system-input loop breaker, which errors the agent if it keeps going nowhere. The ones that do not count are the ones where erroring would be worse than the idling, which is why a goalie is never errored for being quiet.",
  entries: [
    {
      symbol: "formatIncompleteTodosNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "Open todos and an idle agent. The variants differ because the usual cause differs: a coordinator is sitting on work it could do, a worker is usually blocked on somebody and has not said so, and a validator completes its validation assignment with complete_validation.",
      senders: ["server/engine/incomplete-todos-nudge.ts"],
      recipient: "any idle or idle-rested agent with open todos",
      trigger:
        "an observed Idle with incomplete todos, settled once by the live Idle handler or the stranded-idle sweep",
      branches: [
        {
          id: "B1",
          when: "coordinator variant, with the finding-decision wait guidance",
          source: "#formatIncompleteTodosNudge",
        },
        {
          id: "B2",
          when: "worker variant, told to signal rather than idle-loop",
          source: "#formatIncompleteTodosNudge",
        },
        {
          id: "B3",
          when: "validator variant, told to finish its validation pass",
          source: "#formatIncompleteTodosNudge",
        },
      ],
      variants: [
        {
          label: "Coordinator",
          when: "`isCoordinator: true`",
          covers: ["B1"],
          text: formatIncompleteTodosNudge(3, { isCoordinator: true }),
        },
        {
          label: "Worker",
          when: "default",
          covers: ["B2"],
          text: formatIncompleteTodosNudge(2),
        },
        {
          label: "Validator",
          when: "`isValidator: true`",
          covers: ["B3"],
          text: formatIncompleteTodosNudge(1, { isValidator: true }),
        },
      ],
    },
    {
      symbol: "formatPrePlanChangesNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "Files changed while the plan is still waiting on its user approval.",
      senders: ["server/runtime/signals.ts"],
      recipient: "the agent whose worktree went dirty",
      trigger:
        "a dirty `WorktreeChanged` signal on a first-time-planning task: `plan` phase, `requirePlanApproval`, no `TaskReplanningRequested` in its history",
      branches: [],
      notes: [
        "Counted by the system-input loop breaker, and it fires on every change to the dirty diff. An agent that keeps editing through 15 nudges is stopped for user recovery.",
      ],
      variants: [
        {
          label: "Pre-plan changes",
          when: "always",
          covers: [],
          text: formatPrePlanChangesNudge(),
        },
      ],
    },
    {
      symbol: "formatUnsubmittedResultNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "The coordinator went idle owing a Result.",
      senders: ["server/engine/unsubmitted-result-nudge.ts"],
      recipient: "the coordinator",
      trigger: "quiescence with commits on the assigned branch and no submitted attempt",
      branches: [
        {
          id: "B1",
          when: "the opening per reason: no attempt yet, changes requested, invalidated, or a goal reached or knocked back",
          source: "#formatUnsubmittedResultNudge",
        },
        {
          id: "B2",
          when: "recorded commits are counted, since the last attempt when there is one",
          source: "#formatUnsubmittedResultNudge",
        },
        {
          id: "B3",
          when: "the delivery paragraph per subject",
          source: "#formatUnsubmittedResultNudge",
        },
        { id: "B4", when: "failing CI checks are named", source: "#formatUnsubmittedResultNudge" },
      ],
      notes: [
        "Fires on the first quiescence signal with no elapsed-idle threshold, then holds for 30 minutes. Not counted by the loop breaker: a coordinator that owes a Result should be reminded, not errored.",
      ],
      variants: [
        {
          label: "Repository task, nothing submitted yet",
          when: "the primary is a repository snapshot",
          covers: ["B1", "B3"],
          text: formatUnsubmittedResultNudge({
            subject: "repository",
            reason: "never_submitted",
            recordedCommitsSinceAttempt: 0,
          }),
        },
        {
          label: "Repository task, commits but nothing submitted",
          when: "no attempt yet, so the count has no attempt to date from",
          covers: ["B1", "B2", "B3"],
          text: formatUnsubmittedResultNudge({
            subject: "repository",
            reason: "never_submitted",
            recordedCommitsSinceAttempt: 3,
          }),
        },
        {
          label: "Changes requested, with red CI",
          when: "the newest attempt came back and CI still fails",
          covers: ["B1", "B2", "B4"],
          text: formatUnsubmittedResultNudge({
            subject: "repository",
            reason: "changes_requested",
            recordedCommitsSinceAttempt: 2,
            failingChecks: ["test-app", "lint"],
            firstCiError: "test-app: 3 failing in tests/engine/messages.test.ts",
          }),
        },
        {
          label: "Invalidated attempt",
          when: "the assigned branch or another frozen input moved after submission",
          covers: ["B1", "B2", "B3"],
          text: formatUnsubmittedResultNudge({
            subject: "repository",
            reason: "invalidated",
            recordedCommitsSinceAttempt: 1,
          }),
        },
        {
          label: "Goal child",
          when: "the primary is a goal child's deliverable",
          covers: ["B3"],
          text: formatUnsubmittedResultNudge({
            subject: "goal_child",
            reason: "never_submitted",
            recordedCommitsSinceAttempt: 0,
          }),
        },
        {
          label: "Goal at 100, sitting in assessment",
          when: "the goalie reported the goal reached and stopped",
          covers: ["B3"],
          text: formatUnsubmittedResultNudge({
            subject: "goal",
            reason: "goal_reached_unsubmitted",
            recordedCommitsSinceAttempt: 0,
          }),
        },
        {
          label: "Goal knocked back to execute",
          when: "the goal is back under assessment's gate after changes were requested",
          covers: ["B1", "B3"],
          text: formatUnsubmittedResultNudge({
            subject: "goal",
            reason: "goal_needs_reassessment",
            recordedCommitsSinceAttempt: 1,
          }),
        },
        {
          label: "Goal invalidated back to execute",
          when: "the goal's submitted attempt was invalidated, which returned it to execute",
          covers: ["B1", "B3"],
          text: formatUnsubmittedResultNudge({
            subject: "goal",
            reason: "goal_invalidated",
            recordedCommitsSinceAttempt: 1,
          }),
        },
        {
          label: "Project with no repository",
          when: "the Result itself is the deliverable",
          covers: ["B3"],
          text: formatUnsubmittedResultNudge({
            subject: "itemless",
            reason: "never_submitted",
            recordedCommitsSinceAttempt: 0,
          }),
        },
      ],
    },
    {
      symbol: "formatCiFailureUnfixedNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "The coordinator went idle with its Result under review and the PR's CI still red on the current head. It either fixes the failure and resubmits, or says in its reply which checks are not its doing and why.",
      senders: ["server/engine/ci-failure-unfixed-nudge.ts"],
      recipient: "the coordinator",
      trigger: "quiescence in assessment with a submitted attempt and settled red CI",
      branches: [
        { id: "B1", when: "the PR head sha is known", source: "#formatCiFailureUnfixedNudge" },
        {
          id: "B2",
          when: "the first failing check carries an error line",
          source: "#formatCiFailureUnfixedNudge",
        },
      ],
      notes: [
        "Sent once per cycle, head sha and set of failing checks. A new head or a changed failing set re-arms it; nothing else repeats it. Not counted by the loop breaker.",
      ],
      variants: [
        {
          label: "Failing checks on a known head",
          when: "the PR artifact recorded its head and an error line",
          covers: ["B1", "B2"],
          text: formatCiFailureUnfixedNudge({
            failingChecks: ["test-runtime", "test-app-postgres-concurrency"],
            headSha: OLDER_SHA,
            firstCiError: "test-runtime",
          }),
        },
        {
          label: "No head recorded",
          when: "the PR artifact has no head sha yet",
          covers: [],
          text: formatCiFailureUnfixedNudge({ failingChecks: ["lint"] }),
        },
      ],
    },
    {
      symbol: "formatOpenValidationFindingsNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "Findings are open and the coordinator stopped. Carries the full decision guidance, since the usual cause is not knowing which of the three decisions applies.",
      senders: ["server/engine/quiescence-nudges.ts"],
      recipient: "the coordinator",
      trigger: "quiescence with open validation findings",
      branches: [
        {
          id: "B1",
          when: "the task has a current target of the round's kind: its `formatSubmissionOutlook` line replaces the generic resubmission line",
          source: "#formatOpenValidationFindingsNudge",
        },
      ],
      variants: [
        {
          label: "Open findings",
          when: "no current target (carried findings)",
          covers: [],
          text: formatOpenValidationFindingsNudge(),
        },
      ],
      fragments: [
        {
          label: "Outlook line",
          when: "replaces `Resubmit after fixing authorized findings.` when the round's Plan is current and rejected with every finding decided",
          covers: ["B1"],
          text: formatSubmissionOutlook({
            kind: "plan",
            targetRef: PLAN_REF,
            state: "rejected",
            pendingRefs: [],
            undecidedRefs: [],
          }),
        },
      ],
    },
    {
      symbol: "formatWorkerWorkUnintegratedNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "Workers committed and the coordinator has not merged.",
      senders: ["server/engine/quiescence-nudges.ts"],
      recipient: "the coordinator",
      trigger: "quiescence with worker commits newer than the coordinator's",
      branches: [
        {
          id: "B1",
          when: "worker and commit counts, each singular or plural",
          source: "#formatWorkerWorkUnintegratedNudge",
        },
      ],
      notes: [
        "Once per follow-up cycle, counting only worker commits made since the cycle began. The dedup is the SystemInput receipt; not counted by the loop breaker.",
      ],
      variants: [
        {
          label: "One worker",
          when: "a single worker has one unintegrated commit",
          covers: ["B1"],
          text: formatWorkerWorkUnintegratedNudge(1, 1, OLDER_SHA),
        },
        {
          label: "Several workers",
          when: "more than one worker, each with unintegrated commits",
          covers: ["B1"],
          text: formatWorkerWorkUnintegratedNudge(3, 8, OLDER_SHA),
        },
      ],
    },
    {
      symbol: "formatWorkersIdleUnstoppedNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "The task moved to review while workers are still alive.",
      senders: ["server/engine/quiescence-nudges.ts"],
      recipient: "the coordinator",
      trigger: "review with idle, never-stopped workers",
      branches: [
        { id: "B1", when: "one worker or several", source: "#formatWorkersIdleUnstoppedNudge" },
      ],
      notes: [
        "Names only idle non-validator workers with no shutdown request and no dream marker, read under the task row lock. A worker mid-turn is none of this message's business, which is why it never claims the whole task is idle. A worker already stopped goes idle once its memory review ends and is never named. Once per review episode; not counted by the loop breaker.",
      ],
      variants: [
        {
          label: "One worker",
          when: "a single idle worker",
          covers: ["B1"],
          text: formatWorkersIdleUnstoppedNudge(["ts"]),
        },
        {
          label: "Several workers",
          when: "more than one",
          covers: ["B1"],
          text: formatWorkersIdleUnstoppedNudge(["ts", "ts_2"]),
        },
      ],
    },
    {
      symbol: "formatResultAcceptWorkersUnstoppedNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "A member pressed Accept and the Result safety gate refused it because workers are still live. Asks the coordinator to stop the finished ones.",
      senders: ["server/engine/results/acceptance-refusal.ts"],
      recipient: "the coordinator",
      trigger:
        "a refused member acceptance (browser or Slack card, Accept or Accept and merge) with at least one worker that has no stop request",
      branches: [
        {
          id: "B1",
          when: "each worker is labelled working or idle",
          source: "#formatResultAcceptWorkersUnstoppedNudge",
        },
        {
          id: "B2",
          when: "some workers are already stopping",
          source: "#formatResultAcceptWorkersUnstoppedNudge",
        },
      ],
      notes: [
        "Names the workers read under the task locks after the accept transaction rolled back. When every blocking worker is already shutting down nothing is sent and the member is told to retry in a moment. One per press, skipped while an earlier nudge for the same attempt is still undelivered; dropped at delivery once the attempt no longer owns the review. Not counted by the loop breaker.",
      ],
      variants: [
        {
          label: "Workers still running",
          when: "every blocking worker can be stopped",
          covers: ["B1"],
          text: formatResultAcceptWorkersUnstoppedNudge({
            stoppable: [
              { wireName: "ts", working: true },
              { wireName: "ts_2", working: false },
            ],
            exiting: [],
          }),
        },
        {
          label: "Some already stopping",
          when: "one worker is still running, another is finishing its memory review",
          covers: ["B1", "B2"],
          text: formatResultAcceptWorkersUnstoppedNudge({
            stoppable: [{ wireName: "ts", working: false }],
            exiting: ["ts_2"],
          }),
        },
      ],
    },
    {
      symbol: "formatResultAcceptWorkUnintegratedNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "A member pressed Accept and the Result safety gate refused it because worker commits are newer than the coordinator's integration. Asks for integration and a new attempt.",
      senders: ["server/engine/results/acceptance-refusal.ts"],
      recipient: "the coordinator",
      trigger: "a refused member acceptance with an open worker integration gap",
      branches: [
        {
          id: "B1",
          when: "one commit or several",
          source: "#formatResultAcceptWorkUnintegratedNudge",
        },
      ],
      notes: [
        "Stopping a worker never clears this gate, so the message asks for a merge and a resubmission and warns against stopping first. Same once-per-press and delivery-guard rules as the workers nudge.",
      ],
      variants: [
        {
          label: "One commit",
          when: "a single unintegrated worker commit",
          covers: ["B1"],
          text: formatResultAcceptWorkUnintegratedNudge({ count: 1, oldestSha: OLDER_SHA }),
        },
        {
          label: "Several commits",
          when: "more than one",
          covers: ["B1"],
          text: formatResultAcceptWorkUnintegratedNudge({ count: 4, oldestSha: OLDER_SHA }),
        },
      ],
    },
    {
      symbol: "formatResultAcceptGoalChildrenNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "A member pressed Accept on a goal and acceptance was refused because direct children or untriaged backlog tasks are still open.",
      senders: ["server/engine/results/acceptance-refusal.ts"],
      recipient: "the goalie",
      trigger: "a refused member goal acceptance with goal completion blockers",
      branches: [],
      notes: [
        "Lists the blockers read under the task locks. Same once-per-press and delivery-guard rules as the workers nudge.",
      ],
      variants: [
        {
          label: "Open goal tasks",
          when: "always",
          covers: [],
          text: formatResultAcceptGoalChildrenNudge([418, 419]),
        },
      ],
    },
    {
      symbol: "formatRunDevServerNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "Asks the coordinator to boot the dev server so the user can look at the running result through the preview tunnel.",
      senders: ["server/engine/quiescence-nudges.ts"],
      recipient: "the coordinator",
      trigger: "the review-ready path on a task with `runDevServer` enabled",
      branches: [],
      notes: ["One fire per review episode; not counted by the loop breaker."],
      variants: [
        {
          label: "Run the dev server",
          when: "always",
          covers: [],
          text: formatRunDevServerNudge(),
        },
      ],
    },
    {
      symbol: "formatGoalIdleNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "A goalie idle with nothing running toward its goal: no live child, an approved plan, progress under 100.",
      senders: ["server/engine/quiescence-nudges.ts"],
      recipient: "the goalie",
      trigger: "goalie quiescence with an approved plan and no live child",
      branches: [
        { id: "B1", when: "no reported progress, or a percentage", source: "#formatGoalIdleNudge" },
        {
          id: "B2",
          when: "no untriaged backlog drops the leftovers block",
          source: "#formatGoalIdleNudge",
        },
        {
          id: "B3",
          when: "exactly one leftover reads `is 1 task`",
          source: "#formatGoalIdleNudge",
        },
        { id: "B4", when: "several leftovers read the plural", source: "#formatGoalIdleNudge" },
      ],
      variants: [
        {
          label: "Progress reported, nothing untriaged",
          when: "a percentage and an empty backlog",
          covers: ["B1", "B2"],
          text: formatGoalIdleNudge({ pct: 60, backlogLeftovers: 0 }),
        },
        {
          label: "No progress yet, one leftover",
          when: "`pct` null and a single untriaged task",
          covers: ["B1", "B3"],
          text: formatGoalIdleNudge({ pct: null, backlogLeftovers: 1 }),
        },
        {
          label: "Several leftovers",
          when: "more than one untriaged task",
          covers: ["B4"],
          text: formatGoalIdleNudge({ pct: 80, backlogLeftovers: 4 }),
        },
      ],
    },
    {
      symbol: "formatGoalPendingDecisionNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "A goalie idle while a child finding escalated to it is still undecided: the owner notice was consumed, nobody answered, and the goalie has no open `ask_user`.",
      senders: ["server/engine/quiescence-nudges.ts"],
      recipient: "the goalie",
      trigger: "goalie quiescence in execute with a delivered, still-pending child escalation",
      branches: [
        { id: "B1", when: "one finding or several", source: "#formatGoalPendingDecisionNudge" },
      ],
      notes: [
        "Throttled to once per 5 minutes per goal and not counted by the loop breaker, like the goal-idle nudge. Eligibility is rechecked under the goal row lock, so a turn or `ask_user` that starts after the quiescence snapshot suppresses it.",
      ],
      variants: [
        {
          label: "One finding",
          when: "a single child escalation",
          covers: ["B1"],
          text: formatGoalPendingDecisionNudge({
            items: [
              {
                childRef: TASK_REF,
                findingRef: FINDING_REF,
                title: "Catalogue scope goes past the approved plan",
              },
            ],
          }),
        },
        {
          label: "Several findings",
          when: "escalations from more than one child, or several on one",
          covers: ["B1"],
          text: formatGoalPendingDecisionNudge({
            items: [
              {
                childRef: TASK_REF,
                findingRef: FINDING_REF,
                title: "Catalogue scope goes past the approved plan",
              },
              {
                childRef: SIBLING_TASK_REF,
                findingRef: SIBLING_FINDING_REF,
                title: "The approved plan does not cover this change",
              },
            ],
          }),
        },
      ],
    },
    {
      symbol: "formatLongIdleWorkersNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "A worker has been idle a long time mid-execution while its coordinator is idle too.",
      senders: ["server/engine/long-idle-workers.ts"],
      recipient: "the coordinator",
      trigger: "the scheduler's `long_idle_workers` pass on an executing task",
      branches: [
        { id: "B1", when: "one worker or several", source: "#formatLongIdleWorkersNudge" },
      ],
      notes: [
        'Throttled per task and not counted by the loop breaker: "one of your workers has been idle a while" must never error a coordinator that is keeping a worker around on purpose.',
      ],
      variants: [
        {
          label: "One worker",
          when: "a single long-idle worker",
          covers: ["B1"],
          text: formatLongIdleWorkersNudge([{ wireName: "worker-api", idleMinutes: 47 }]),
        },
        {
          label: "Several workers",
          when: "more than one",
          covers: ["B1"],
          text: formatLongIdleWorkersNudge([
            { wireName: "worker-api", idleMinutes: 47 },
            { wireName: "worker-ui", idleMinutes: 112 },
          ]),
        },
      ],
    },
    {
      symbol: "formatStaleBlockerNudge",
      module: "nudges.ts",
      onBarrel: true,
      what: "A blocker addressed to the coordinator has been open more than 10 minutes and nothing is handling it.",
      senders: ["server/engine/stale-blocker-nudge.ts"],
      recipient: "the coordinator",
      trigger: "the scheduler's `stale_blocker` pass on a task in plan, execute or assess",
      branches: [
        { id: "B1", when: "one blocker or several", source: "#formatStaleBlockerNudge" },
        {
          id: "B2",
          when: "open questions to the coordinator are listed",
          source: "#formatStaleBlockerNudge",
        },
        {
          id: "B3",
          when: "a blocker longer than 160 characters is cut with an ellipsis",
          source: "#formatStaleBlockerNudge",
        },
      ],
      notes: [
        "Delivered as queued input whether the coordinator is idle or working, never with an interrupt. Throttled per task and not counted by the loop breaker: a slow blocker must never error the coordinator.",
      ],
      variants: [
        {
          label: "One blocker",
          when: "a single stale blocker, no open questions",
          covers: ["B1"],
          text: formatStaleBlockerNudge(
            [
              {
                seq: 12,
                fromWire: "worker-api",
                openMinutes: 14,
                content: "Need the staging DB credentials to run the migration.",
              },
            ],
            [],
          ),
        },
        {
          label: "Several blockers and open questions",
          when: "more than one stale blocker, with questions waiting on the coordinator",
          covers: ["B1", "B2", "B3"],
          text: formatStaleBlockerNudge(
            [
              {
                seq: 12,
                fromWire: "worker-api",
                openMinutes: 31,
                content: "Need the staging DB credentials to run the migration.",
              },
              {
                seq: 15,
                fromWire: "worker-ui",
                openMinutes: 12,
                content:
                  "Which of the two layouts in the plan is the final one? The plan names a sidebar layout in the UI changes section and a tabbed layout in the execution steps, and they conflict.",
              },
            ],
            [
              { seq: 18, fromWire: "worker-api" },
              { seq: 21, fromWire: "worker-ui" },
            ],
          ),
        },
      ],
    },
    {
      symbol: "RESUME_CONTINUE_NUDGE",
      module: "nudges.ts",
      onBarrel: true,
      what: "One word, sent to restart a turn that was interrupted. Anything longer would be read as new instructions and change what the agent was doing.",
      senders: ["server/engine/scheduled-dispatch.ts", "server/engine/spawn-repair.ts"],
      recipient: "any resumed agent",
      trigger: "an agent is resumed after an interrupted turn",
      branches: [],
      variants: [{ label: "Resume", when: "always", covers: [], text: RESUME_CONTINUE_NUDGE }],
    },
    {
      symbol: "GOALIE_RESUME_CONTINUE_NUDGE",
      module: "nudges.ts",
      onBarrel: true,
      what: "The goalie's continue after Pause/Resume: same goal branch and session, so it re-reads progress and children and re-plans against an amended target.",
      senders: ["server/engine/task-pause.ts"],
      recipient: "the goalie",
      trigger: "Pause/Resume continues a goal task's coordinator session",
      branches: [],
      variants: [
        { label: "Goal resume", when: "always", covers: [], text: GOALIE_RESUME_CONTINUE_NUDGE },
      ],
    },
  ],
};
