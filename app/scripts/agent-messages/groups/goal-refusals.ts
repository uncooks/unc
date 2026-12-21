import {
  formatGoalMemberCompletionBlocked,
  GOAL_CHILD_PLAN_APPROVAL_REFUSAL,
  ASK_CHILD_CLOSED_REFUSAL,
  ASK_CHILD_NO_COORDINATOR_REFUSAL,
  ASK_CHILD_REPLAN_NO_PLAN_REFUSAL,
  ASK_CHILD_REPLAN_PLANLESS_REFUSAL,
  formatAskChildReplanPhaseRefusal,
} from "@/server/engine/messages";
import type { Group } from "../types";

export const GOAL_REFUSALS_GROUP: Group = {
  slug: "goal-review-tool-refusals",
  title: "Goal review tool refusals",
  blurb:
    "Refusals the goal review tools return as tool errors. Task numbers in the rendered completion example identify the current blockers.",
  entries: [
    {
      symbol: "formatGoalMemberCompletionBlocked",
      module: "results.ts",
      onBarrel: true,
      what: "A member's acceptance or accept-and-merge request cannot complete a goal while its direct children remain active or its descendant backlog contains untriaged setup tasks.",
      senders: ["server/engine/results/goal-member-acceptance.ts"],
      recipient: "the member invoking Result acceptance or accept-and-merge",
      trigger:
        "`assertGoalMemberCompletionAllowed`, called by `server/engine/results/review.ts` and `server/engine/results/member-merge.ts` under the goal's task authority lock, finds completion blockers",
      branches: [],
      notes: [
        "`loadGoalCompletionBlockers` returns the blockers ordered by task number, ascending. The numbers are joined with `, ` and the message ends with a period.",
      ],
      variants: [
        {
          label: "Rendered completion refusal",
          when: "tasks #418 and #419 block completion",
          covers: [],
          text: formatGoalMemberCompletionBlocked([418, 419]),
        },
      ],
    },
    {
      symbol: "GOAL_CHILD_PLAN_APPROVAL_REFUSAL",
      module: "notices.ts",
      onBarrel: true,
      what: "A goal that requires Plan approval can create children only when the exact Plan authorizing execution is approved.",
      senders: ["server/engine/goal-tools.ts"],
      recipient: "the goalie invoking `create_child`, as a tool error",
      trigger:
        "`mcpCreateGoalChild` sees `requirePlanApproval` true and the resolved Plan approval missing, pending or rejected, including the locked recheck before child insertion",
      branches: [],
      variants: [
        {
          label: "Plan approval refusal",
          when: "always",
          covers: [],
          text: GOAL_CHILD_PLAN_APPROVAL_REFUSAL,
        },
      ],
    },
    {
      symbol: "ASK_CHILD_CLOSED_REFUSAL",
      module: "notices.ts",
      onBarrel: true,
      what: "`ask_child` reaches only a live direct child.",
      senders: ["server/engine/ask-child.ts"],
      recipient: "the goalie or collab coordinator invoking `ask_child`, as a tool error",
      trigger: "`mcpAskChild` finds the direct child's lifecycle closed under the child's locks",
      branches: [],
      variants: [
        {
          label: "Closed child",
          when: "always",
          covers: [],
          text: ASK_CHILD_CLOSED_REFUSAL,
        },
      ],
    },
    {
      symbol: "ASK_CHILD_NO_COORDINATOR_REFUSAL",
      module: "notices.ts",
      onBarrel: true,
      what: "`ask_child` needs the child's coordinator agent to exist.",
      senders: ["server/engine/ask-child.ts"],
      recipient: "the goalie or collab coordinator invoking `ask_child`, as a tool error",
      trigger: "`mcpAskChild` finds no coordinator on the live direct child",
      branches: [],
      variants: [
        {
          label: "No coordinator",
          when: "always",
          covers: [],
          text: ASK_CHILD_NO_COORDINATOR_REFUSAL,
        },
      ],
    },
    {
      symbol: "ASK_CHILD_REPLAN_PLANLESS_REFUSAL",
      module: "notices.ts",
      onBarrel: true,
      what: "`ask_child` with `return_to_planning` needs a child whose workflow has a planning phase; nothing is written.",
      senders: ["server/engine/replanning.ts"],
      recipient: "the goalie or collab coordinator invoking `ask_child`, as a tool error",
      trigger: "`replanChildForParentInTransaction` finds the child's workflow starts directly",
      branches: [],
      variants: [
        {
          label: "Planless child",
          when: "always",
          covers: [],
          text: ASK_CHILD_REPLAN_PLANLESS_REFUSAL,
        },
      ],
    },
    {
      symbol: "ASK_CHILD_REPLAN_NO_PLAN_REFUSAL",
      module: "notices.ts",
      onBarrel: true,
      what: "`ask_child` with `return_to_planning` needs an executing Plan or a reopened follow-up to replace; nothing is written.",
      senders: ["server/engine/replanning.ts"],
      recipient: "the goalie or collab coordinator invoking `ask_child`, as a tool error",
      trigger:
        "`replanChildForParentInTransaction` finds no current Plan and no follow-up owner for the child's cycle",
      branches: [],
      variants: [
        {
          label: "No Plan to replace",
          when: "always",
          covers: [],
          text: ASK_CHILD_REPLAN_NO_PLAN_REFUSAL,
        },
      ],
    },
    {
      symbol: "formatAskChildReplanPhaseRefusal",
      module: "notices.ts",
      onBarrel: true,
      what: "`ask_child` with `return_to_planning` reaches only a child that is executing or in Result review; nothing is written.",
      senders: ["server/engine/replanning.ts"],
      recipient: "the goalie or collab coordinator invoking `ask_child`, as a tool error",
      trigger:
        "`replanChildForParentInTransaction` finds the child in a phase other than execute or assess, under the child's locks",
      branches: [],
      variants: [
        {
          label: "Child already planning",
          when: "the child is authoring a Plan",
          covers: [],
          text: formatAskChildReplanPhaseRefusal("plan"),
        },
      ],
    },
  ],
};
