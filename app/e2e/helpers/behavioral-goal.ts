import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import { behavioralScenario, type BehavioralRuntime } from "./behavioral-runtime";
import type { FakeGitLabProvider } from "./fake-gitlab";
import type { BehavioralScenarioSpec } from "./scenario";

const exec = promisify(execFile);
export const GOAL_WORKFLOW = "Goal";
export const CHILD_WORKFLOW = "Standard";
export const GOAL_IDLE_NUDGE = /^Nothing is running toward this goal right now/;
export const GOAL_CHILD_ACCEPTANCE_CONFIRMED =
  /^Your acceptance of unc:\/\/\S+ \(child unc:\/\/\S+\) is confirmed\./;
export const GOAL_CHILD_ACCEPTANCE_RETURNED =
  /^Your acceptance of unc:\/\/\S+ \(child unc:\/\/\S+\) was returned for changes/;

export interface GoalScenarioOptions {
  baseBranch?: string;
  requirePlanApproval?: boolean;
  childValidators?: string[];
  goalValidators?: string[];
  extraValidatorRoles?: string[];
}

/** Goal quick-create plus a finite child workflow. Reviewer can join the goal through the sidebar. */
export function goalScenario(
  unique: string,
  provider: FakeGitLabProvider | undefined,
  options: GoalScenarioOptions = {},
): BehavioralScenarioSpec {
  if (!provider) throw new Error("Goal cases require the real-Git GitLab fixture");
  const spec = behavioralScenario(unique, provider);
  for (const name of ["Dev", "Docs", ...(options.extraValidatorRoles ?? [])].filter(
    (name) => !spec.roles.some((role) => role.name === name),
  ))
    spec.roles.push({
      name,
      description: `${name} for the goal journey`,
      systemPrompt: "Follow the scripted goal journey.",
      adapter: "opencode",
      model: "fake/scripted",
      ...(options.extraValidatorRoles?.includes(name) ? { isValidator: true } : {}),
    });
  spec.workflow = {
    name: CHILD_WORKFLOW,
    coordinatorRole: "Coordinator",
    roleNames: ["Dev", ...(options.childValidators ?? [])],
  };
  spec.extraWorkflows = [
    {
      name: GOAL_WORKFLOW,
      coordinatorRole: "Coordinator",
      roleNames: ["Dev", ...(options.goalValidators ?? [])],
      isGoalWorkflow: true,
    },
  ];
  spec.tasks = [
    {
      slug: "goal-journey",
      title: "Goal journey",
      content: "Coordinate the core dependency and its follow-up work.",
      deliverable: "code",
      workflow: GOAL_WORKFLOW,
      requirePlanApproval: options.requirePlanApproval ?? true,
      ...(options.baseBranch === undefined ? {} : { baseBranch: options.baseBranch }),
    },
  ];
  return spec;
}

/** Configure after first start, before the goalie's child-creation gate is released. */
export async function configureGoal(
  fixture: BehavioralRuntime,
  options: {
    /** Fill the runtime with the goalie while child programs are installed; false clears the override back to the default ceiling. */
    holdChildStarts?: boolean;
    childEffort?: "off" | "light" | "medium" | "full";
    childWorkflow?: string;
  } = {},
) {
  const { client, projectId, workflowIds } = fixture.seeded;
  if (options.holdChildStarts !== undefined)
    await client.e2e.setRuntimeMaxAgents.mutate({
      projectId,
      runtimeId: fixture.runtimeId,
      maxAgents: options.holdChildStarts ? 1 : null,
    });
  const workflowId = workflowIds[options.childWorkflow ?? CHILD_WORKFLOW];
  if (!workflowId) throw new Error("Child workflow missing");
  await client.task.setGoalChildValidationEffort.mutate({
    projectId,
    taskId: fixture.task.id,
    workflowId,
    effort: options.childEffort ?? "off",
  });
}

export function ageGoalIdleNudge(fixture: BehavioralRuntime, seconds = 1_801) {
  return fixture.seeded.client.e2e.ageGoalIdleNudge.mutate({
    projectId: fixture.seeded.projectId,
    taskId: fixture.task.id,
    seconds,
  });
}

/** Pass the exact submitted Result head. Branch names can move after submission. */
export function goalMergeCommand(frozenHead: string, message = "Merge goal child"): string {
  if (!/^[a-f0-9]{40}$/.test(frozenHead)) throw new Error("Expected a frozen Result commit SHA");
  const quotedMessage = `'${message.replaceAll("'", "'\\''")}'`;
  return `before=$(git rev-parse HEAD) && git merge --no-ff -m ${quotedMessage} ${frozenHead} && if [ "$(git rev-parse HEAD)" = "$before" ]; then merge=$(git commit-tree HEAD^{tree} -p "$before" -p ${frozenHead} -m ${quotedMessage}) && git reset --hard "$merge"; fi && test "$(git show -s --format=%P HEAD)" = "$before ${frozenHead}"`;
}

export async function expectMergeParents(worktree: string, sha: string, parents: [string, string]) {
  const actual = (
    await exec("git", ["-C", worktree, "show", "-s", "--format=%P", sha])
  ).stdout.trim();
  expect(actual.split(" ")).toEqual(parents);
}
