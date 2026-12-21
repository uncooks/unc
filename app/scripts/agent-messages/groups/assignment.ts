import { SAMPLE_ORIGIN_CHANNELS } from "./boundaries";
import { renderChannelSection } from "@/server/engine/messages/channels";
import { deriveExecutionPolicy, withTaskExecutionPolicy } from "@/lib/task-policy";
import type { TaskExecutionPolicy } from "@/server/db/json-types";
import type { TaskKind, TaskOrigin } from "@/server/db/schema";
import type { ResultPolicy } from "@/server/engine/results/types";
import {
  buildTaskAssignment,
  formatAssignmentLine,
  formatFollowupHeader,
  formatForkAssignment,
  formatMemoryConflictMessage,
  renderResultContract,
} from "@/server/engine/messages";
import {
  formatParentReplanningRequest,
  formatReplanningRequest,
} from "@/server/engine/messages/replanning";
import { BRANCH, COORDINATOR_WIRE, GOAL_TASK_REF, TARGET_BRANCH, TASK_REF } from "../fixtures";
import type { Group } from "../types";

interface TaskShape {
  ref: string;
  brief: string;
  title: string;
  content: string;
  origin: TaskOrigin;
  kind: TaskKind;
  integrationOriginChannelKey: string | null;
  channelSection?: string;
  goalTaskId: string | null;
  resultContract?: string;
  executionPolicy?: TaskExecutionPolicy;
}

const CONTENT = "Move the retry budget out of the adapter and into the scheduler.";
const BRIEF = "retry budget lives in the wrong layer";

function task(overrides: Partial<TaskShape> = {}): TaskShape {
  return {
    ref: TASK_REF,
    brief: BRIEF,
    title: "Move the retry budget",
    content: CONTENT,
    origin: "ui",
    kind: "regular",
    integrationOriginChannelKey: null,
    goalTaskId: null,
    ...overrides,
  };
}

/** A Slack loop task, with the policy `routing/materialize.ts` derives from its workflow kind. */
function slackTask(workflowKind: "regular" | "collab"): TaskShape {
  return task({
    kind: workflowKind,
    integrationOriginChannelKey: "slack:thread:1",
    channelSection: renderChannelSection(SAMPLE_ORIGIN_CHANNELS),
    executionPolicy: deriveExecutionPolicy({
      mode: "loop",
      workflowKind,
      product: "code",
      planApproval: false,
    }),
  });
}

const POLICY: ResultPolicy = {
  requirement: "required",
  deliveryCode: "required",
  primaryKind: "repository",
  autonomous: false,
  conversation: false,
  goalParent: false,
  validationRequired: false,
  validationDispatchable: true,
};

function policy(overrides: Partial<ResultPolicy> = {}): ResultPolicy {
  return { ...POLICY, ...overrides };
}

export const ASSIGNMENT_GROUP: Group = {
  slug: "task-assignment-and-session-framing",
  title: "Task assignment and session framing",
  blurb:
    "The first thing an agent reads. These set the contract for the whole session: whether there is a plan gate, whether a human can be asked anything, what counts as delivering the work, and on a conversation task, which channels carry conversation replies.",
  entries: [
    {
      symbol: "buildTaskAssignment",
      module: "assignments.ts",
      onBarrel: true,
      what: "The assignment text a coordinator receives at spawn, after the task body itself.",
      senders: [
        "server/engine/lifecycle.ts",
        "server/engine/goal-tools.ts",
        "server/task-state/seams/first-start.ts",
        "server/trpc/routers/task-orchestration.ts",
      ],
      recipient: "the task's coordinator",
      trigger: "the coordinator agent is spawned, or a task is first started",
      branches: [
        {
          id: "B1",
          when: "brief-only task requires fill_task_details",
          source: "#buildTaskAssignment",
        },
        {
          id: "B2",
          when: "persisted direct start mode adds the shared no-plan-step line and the brief-only `Before starting:` header and step 3",
          source: "#buildTaskAssignment",
        },
        {
          id: "B3",
          when: "conversation omits automatic finish instructions",
          source: "#buildTaskAssignment",
        },
        {
          id: "B4",
          when: "resultContract appends persisted policy",
          source: "#buildTaskAssignment",
        },
        {
          id: "B5",
          when: "channelSection appends inventory and channel guidance",
          source: "#buildTaskAssignment",
        },
        {
          id: "B6",
          when: "brief-only step 3 is the no-plan-step line on a direct start, else proceeds to planning",
          source: "#buildTaskAssignment",
        },
      ],
      notes: [
        "Completion and direct start follow persisted executionPolicy; transport origin alone does not select those instructions.",
      ],
      variants: [
        {
          label: "Ordinary finite task",
          when: "a task with a body, no integration, interactive origin",
          covers: ["B3"],
          text: buildTaskAssignment(withTaskExecutionPolicy(task())),
        },
        {
          label: "Ordinary finite task, brief only",
          when: "`content` empty and `brief` set, so the agent must fill the details first",
          covers: ["B1"],
          text: buildTaskAssignment(withTaskExecutionPolicy(task({ content: "" }))),
        },
        {
          label: "Collaboration task",
          when: '`kind: "collab"` — direct start; primary output follows the Result contract',
          covers: ["B2"],
          text: buildTaskAssignment(withTaskExecutionPolicy(task({ kind: "collab" }))),
        },
        {
          label: "Collaboration task, brief only",
          when: '`kind: "collab"` with an empty body: the header reads `Before starting:` and step 3 is the no-plan-step line',
          covers: ["B2", "B6"],
          text: buildTaskAssignment(withTaskExecutionPolicy(task({ kind: "collab", content: "" }))),
        },
        {
          label: "Slack conversation",
          when: "a Slack loop on a collab workflow: direct start, conversation retention, and the channel inventory",
          covers: ["B2", "B5"],
          text: buildTaskAssignment(withTaskExecutionPolicy(slackTask("collab"))),
        },
        {
          label: "Slack-routed finite task",
          when: "a Slack loop on a regular workflow: plan start and Result completion, plus the same channel inventory",
          covers: ["B5"],
          text: buildTaskAssignment(withTaskExecutionPolicy(slackTask("regular"))),
        },
      ],
      fragments: [
        {
          label: "Result contract block",
          when: "`resultContract` is set, which is whenever the task's Result policy produced one",
          covers: ["B4"],
          text: buildTaskAssignment(
            withTaskExecutionPolicy(task({ resultContract: renderResultContract(policy()) })),
          ),
        },
      ],
    },
    {
      symbol: "formatForkAssignment",
      module: "assignments.ts",
      onBarrel: true,
      what: "Handed to an agent forked off another agent's worktree. It exists to stop the fork acting on paths and edits that did not come with it.",
      senders: ["server/engine/plan.ts"],
      recipient: "the newly forked agent",
      trigger: "an agent is forked from another agent",
      branches: [
        {
          id: "B1",
          when: 'a null `sourceWorktreePath` falls back to "the source worktree"',
          source: "#formatForkAssignment",
        },
      ],
      variants: [
        {
          label: "Known source worktree",
          when: "the source agent's path is on record",
          covers: [],
          text: formatForkAssignment({
            sourceWire: "coordinator",
            sourceWorktreePath: "/home/joe/repos/worktrees/demo/101",
            forkBranch: BRANCH,
            assignmentLine: formatAssignmentLine(COORDINATOR_WIRE, "<assignment text>", 3),
          }),
        },
        {
          label: "Unknown source worktree",
          when: "`sourceWorktreePath` is null",
          covers: ["B1"],
          text: formatForkAssignment({
            sourceWire: "coordinator",
            sourceWorktreePath: null,
            forkBranch: BRANCH,
            assignmentLine: formatAssignmentLine(COORDINATOR_WIRE, "<assignment text>", 3),
          }),
        },
      ],
    },
    {
      symbol: "formatFollowupHeader",
      module: "followup.ts",
      onBarrel: true,
      what: "Prepended to a follow-up message when a finished task is reopened. It orients the agent on a branch it has never seen, then hands over to the user's own text after the divider.",
      senders: [
        "server/engine/review.ts",
        "server/engine/followup-repair.ts",
        "server/trpc/routers/task-orchestration.ts",
      ],
      recipient: "the reopened task's coordinator",
      trigger: "a completed task is reopened, usually after its PR merged",
      branches: [
        {
          id: "B8",
          when: "memory repair reopens completion without implying another merge",
          source: "#formatFollowupHeader",
        },
        {
          id: "B1",
          when: "`prRef` with a `prUrl` renders a markdown link",
          source: "#formatFollowupHeader",
        },
        {
          id: "B2",
          when: "`prRef` without a `prUrl` renders the bare ref",
          source: "#formatFollowupHeader",
        },
        {
          id: "B3",
          when: "no `prRef` drops the merged-PR heading",
          source: "#formatFollowupHeader",
        },
        {
          id: "B4",
          when: "a `defaultBranch` adds the branch sentence",
          source: "#formatFollowupHeader",
        },
        {
          id: "B5",
          when: "no `defaultBranch` omits it — the repo-less project",
          source: "#formatFollowupHeader",
        },
        {
          id: "B6",
          when: "no `prRef` but a branch line renders `## Follow-up` plus the trimmed sentence",
          source: "#formatFollowupHeader",
        },
        {
          id: "B7",
          when: "neither renders the bare `## Follow-up` divider",
          source: "#formatFollowupHeader",
        },
      ],
      variants: [
        {
          label: "Memory repair",
          when: "postmerge staged memory conflict",
          covers: ["B8"],
          text: formatFollowupHeader({
            memoryRepair: true,
            newBranch: "repair",
            userText: formatMemoryConflictMessage("postmerge", {
              seqs: [{ seq: 42, categories: ["content"], path: "$UNC_AGENT_DIR/unc/mem/42.md" }],
            }),
          }),
        },
        {
          label: "Merged PR, linked",
          when: "a PR artifact with a URL",
          covers: ["B1", "B4"],
          text: formatFollowupHeader({
            prRef: "PR #418",
            prUrl: "https://git.example.com/unc/-/merge_requests/418",
            newBranch: BRANCH,
            defaultBranch: TARGET_BRANCH,
            userText: "<user's follow-up message>",
          }),
        },
        {
          label: "Merged PR, no URL",
          when: "a PR artifact without a recorded URL",
          covers: ["B2"],
          text: formatFollowupHeader({
            prRef: "PR #418",
            newBranch: BRANCH,
            defaultBranch: TARGET_BRANCH,
            userText: "<user's follow-up message>",
          }),
        },
        {
          label: "No PR, on a branch",
          when: "a user-initiated follow-up on a task that finished without a tracked PR",
          covers: ["B3", "B6"],
          text: formatFollowupHeader({
            newBranch: BRANCH,
            defaultBranch: TARGET_BRANCH,
            userText: "<user's follow-up message>",
          }),
        },
        {
          label: "Repo-less project",
          when: "there is no branch at all; the agent resumes in its scratch workspace",
          covers: ["B5", "B7"],
          text: formatFollowupHeader({
            newBranch: BRANCH,
            defaultBranch: null,
            userText: "<user's follow-up message>",
          }),
        },
      ],
    },
    {
      symbol: "renderResultContract",
      module: "results.ts",
      onBarrel: true,
      what: "The Result rules for this specific task, generated from its persisted policy.",
      senders: [
        "server/engine/goal-tools.ts",
        "server/task-state/seams/first-start.ts",
        "server/trpc/routers/task-orchestration.ts",
        "server/mcp/tools/read.ts",
        "server/mcp/tools/coordinator.ts",
      ],
      recipient: "the coordinator",
      trigger: "task dispatch, and every task `read`",
      branches: [
        {
          id: "B8",
          when: "a lease-owned terminal memory repair cycle has no Result or merge requirement",
          source: "#renderResultContract",
        },
        {
          id: "B7",
          when: "effective memory routing stages writes, including an unsettled overlay",
          source: "#renderResultContract",
        },
        {
          id: "B1",
          when: '`primaryKind` `"repository"` or `"goal_child"` — the coordinator branch and head are frozen',
          source: "#renderResultContract",
        },
        {
          id: "B2",
          when: "any other primary kind on a conversation requires an attached document or Slack observation",
          source: "#renderResultContract",
        },
        {
          id: "B3",
          when: "any other primary kind outside a conversation requires no primary item",
          source: "#renderResultContract",
        },
        {
          id: "B4",
          when: "`validationRequired` binds validation to the exact attempt, plus the frozen head for code primaries",
          source: "#renderResultContract",
        },
        {
          id: "B5",
          when: "`goalParent` defers submission to 100% progress and explains reopening",
          source: "#renderResultContract",
        },
        {
          id: "B6",
          when: "`conversation` separates chat replies from the Result",
          source: "#renderResultContract",
        },
      ],
      notes: ["B5 and B6 are independent additions; both can appear at once."],
      variants: [
        {
          label: "Terminal memory repair only",
          when: "repair-only cycle",
          covers: ["B8"],
          text: renderResultContract(policy({ memoryRepairOnly: true })),
        },
        {
          label: "Direct memory writes",
          when: "an optional task writes directly to shared memory",
          covers: ["B7"],
          text: renderResultContract(policy({ requirement: "optional", stagesMemory: false })),
        },
        {
          label: "Optional task with staged overlay",
          when: "an optional task retains unsettled memory heads",
          covers: ["B7"],
          text: renderResultContract(policy({ requirement: "optional", stagesMemory: true })),
        },
        {
          label: "Repository primary",
          when: "an ordinary code task",
          covers: ["B1"],
          text: renderResultContract(policy()),
        },
        {
          label: "Itemless primary",
          when: "nothing is delivered through the repository",
          covers: ["B3"],
          text: renderResultContract(
            policy({ primaryKind: "itemless", deliveryCode: "not_required" }),
          ),
        },
        {
          label: "Itemless conversation",
          when: "a repo-less conversation: admission refuses a Result without an attached document or Slack observation",
          covers: ["B2", "B6"],
          text: renderResultContract(
            policy({ primaryKind: "itemless", deliveryCode: "not_required", conversation: true }),
          ),
        },
        {
          label: "Itemless with validation",
          when: "required validation on a Result with no Git head",
          covers: ["B3", "B4"],
          text: renderResultContract(
            policy({
              primaryKind: "itemless",
              deliveryCode: "not_required",
              validationRequired: true,
            }),
          ),
        },
      ],
      fragments: [
        {
          label: "Validation required",
          when: "`validationRequired` is true",
          covers: ["B4"],
          text: renderResultContract(policy({ validationRequired: true })),
        },
        {
          label: "Goal parent",
          when: "`goalParent` is true",
          covers: ["B5"],
          text: renderResultContract(policy({ goalParent: true })),
        },
        {
          label: "Conversation",
          when: "`conversation` is true",
          covers: ["B6"],
          text: renderResultContract(policy({ conversation: true })),
        },
      ],
    },
    {
      symbol: "formatReplanningRequest",
      module: "replanning.ts",
      onBarrel: false,
      what: "Sent when the user returns a finite task or goal to planning from execution, Result review or dormancy.",
      senders: ["server/engine/replanning.ts"],
      recipient: "the coordinator",
      trigger:
        'the user chooses "Return to planning" for the exact current Plan or a no-Plan successful-task follow-up, including during review or dormancy',
      branches: [
        {
          id: "B1",
          when: "a positive `cancelledTodoCount` adds the cancellation line",
          source: "#formatReplanningRequest",
        },
        {
          id: "B2",
          when: "a count of exactly 1 takes the singular wording",
          source: "#formatReplanningRequest",
        },
        {
          id: "B3",
          when: "`followup` asks for the first Plan in the current cycle instead of rejecting a Plan",
          source: "#formatReplanningRequest",
        },
        {
          id: "B4",
          when: "`followup` names cancelled todos as follow-up work rather than rejected-Plan work",
          source: "#formatReplanningRequest",
        },
        {
          id: "B5",
          when: "a positive `cancelledQuestionCount` adds the user-question cancellation line",
          source: "#formatReplanningRequest",
        },
      ],
      variants: [
        {
          label: "Replanning request",
          when: "no coordinator todos or user questions need cancellation",
          covers: [],
          text: formatReplanningRequest(
            "Drop the scheduler rewrite. Keep the adapter change and document why the budget lives there.",
            0,
          ),
        },
        {
          label: "Replanning request, todos cancelled",
          when: "the coordinator had open todos from the rejected plan",
          covers: ["B1"],
          text: formatReplanningRequest(
            "Drop the scheduler rewrite. Keep the adapter change and document why the budget lives there.",
            3,
          ),
        },
        {
          label: "Replanning request, one todo cancelled",
          when: "exactly one open todo was cancelled",
          covers: ["B1", "B2"],
          text: formatReplanningRequest(
            "Drop the scheduler rewrite. Keep the adapter change and document why the budget lives there.",
            1,
          ),
        },
        {
          label: "Replanning request, user questions cancelled",
          when: "open user questions are cancelled without any coordinator todos",
          covers: ["B5"],
          text: formatReplanningRequest(
            "Replace the review plan and ask fresh questions if needed.",
            0,
            2,
          ),
        },
        {
          label: "Follow-up first Plan",
          when: "the successful-task follow-up has no current Plan or open questions and todos",
          covers: ["B3"],
          text: formatReplanningRequest(
            "Preserve the follow-up edits and plan the remaining work.",
            0,
            0,
            true,
          ),
        },
        {
          label: "Follow-up first Plan, todos and questions cancelled",
          when: "the follow-up has open coordinator todos and user questions",
          covers: ["B1", "B3", "B4", "B5"],
          text: formatReplanningRequest(
            "Preserve the follow-up edits and plan the remaining work.",
            3,
            2,
            true,
          ),
        },
        {
          label: "Follow-up first Plan, one todo cancelled",
          when: "the follow-up has exactly one open coordinator todo",
          covers: ["B1", "B2", "B3", "B4"],
          text: formatReplanningRequest(
            "Preserve the follow-up edits and plan the remaining work.",
            1,
            0,
            true,
          ),
        },
      ],
      notes: [
        `Not re-exported by \`index.ts\`; \`server/engine/replanning.ts\` imports it directly. Delivered to ${COORDINATOR_WIRE} as a plain input, not as a todo.`,
      ],
    },
    {
      symbol: "formatParentReplanningRequest",
      module: "replanning.ts",
      onBarrel: false,
      what: "Sent when a parent coordinator returns its direct child to planning through `ask_child` with `return_to_planning`.",
      senders: ["server/engine/replanning.ts"],
      recipient: "the child task's coordinator",
      trigger:
        "`ask_child` with `return_to_planning: true` reaches a child executing its Plan, in Result review or dormancy, or in a no-Plan follow-up; the parent's question arrives in the same commit",
      branches: [
        {
          id: "B1",
          when: "a positive `cancelledTodoCount` adds the cancellation line",
          source: "#formatParentReplanningRequest",
        },
        {
          id: "B2",
          when: "`followup` asks for the first Plan in the current cycle instead of rejecting a Plan",
          source: "#formatParentReplanningRequest",
        },
        {
          id: "B3",
          when: "a positive `cancelledQuestionCount` adds the user-question cancellation line",
          source: "#formatParentReplanningRequest",
        },
      ],
      variants: [
        {
          label: "Parent replanning request",
          when: "no coordinator todos or user questions need cancellation",
          covers: [],
          text: formatParentReplanningRequest(GOAL_TASK_REF, 4, 0),
        },
        {
          label: "Parent replanning request, todos and questions cancelled",
          when: "the child had open coordinator todos and user questions",
          covers: ["B1", "B3"],
          text: formatParentReplanningRequest(GOAL_TASK_REF, 4, 2, 1),
        },
        {
          label: "Parent follow-up first Plan",
          when: "the child is a successful-task follow-up with no current Plan",
          covers: ["B2"],
          text: formatParentReplanningRequest(GOAL_TASK_REF, 4, 0, 0, true),
        },
      ],
      notes: [
        "Not re-exported by `index.ts`; `server/engine/replanning.ts` imports it directly. It shares the opening lines of `formatReplanningRequest` and replaces the user's instructions with a pointer to the parent's question, which the same commit delivers first.",
      ],
    },
  ],
};
