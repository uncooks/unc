import { expect, type Page } from "@playwright/test";
import { readAgentSession, readAgentTurns } from "./agent-script";
import { approvePlan } from "./behavioral-review";
import { behavioralState, worktreeHead } from "./behavioral-state";
import type { BehavioralRuntime } from "./behavioral-runtime";

export async function startResultCase(
  fixture: BehavioralRuntime,
  page: Page,
  effort: "light" | "medium" | "full",
) {
  page.setDefaultTimeout(20_000);
  await fixture.boot();
  await fixture.go();
  await behavioralState(fixture).waitForPlan();
  await approvePlan(page);
  await fixture.seeded.client.task.setValidationEffort.mutate({
    ...behavioralState(fixture).owner,
    effort,
  });
}
export async function releaseObservedCommit(fixture: BehavioralRuntime, gate: string) {
  await fixture.waitForGate(gate);
  const state = behavioralState(fixture);
  const agent = (await state.agents()).agents.find(
    (row) => row.roleId === fixture.seeded.roleIds.Coordinator,
  );
  if (!agent?.worktreePath) throw new Error("Coordinator worktree missing");
  const sha = await worktreeHead(agent.worktreePath);
  await state.waitForCommit({
    agentId: agent.id,
    branch: fixture.branch("coordinator", fixture.task),
    sha,
  });
  await fixture.release(gate);
  return { agentId: agent.id, sha, worktree: agent.worktreePath };
}
export async function scriptBag(fixture: BehavioralRuntime, handle = "coordinator") {
  const session = await readAgentSession(fixture.fakeAgentDir, fixture.branch(handle));
  return session.bag;
}
export async function assertResultCaseTurns(
  fixture: BehavioralRuntime,
  validators: string[] = ["reviewer"],
) {
  for (const handle of ["coordinator", ...validators]) {
    const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle));
    expect(turns.length).toBeGreaterThan(0);
    for (const turn of turns) {
      expect(turn.matcher, turn.input).not.toBe("fallback");
      expect(turn.error, turn.input).toBeNull();
      for (const call of turn.toolCalls) {
        if (call.error) expect(call.error).toContain(call.expectedError);
        else expect(call.expectedError).toBeUndefined();
      }
    }
  }
}
export function required<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`${label} is missing`);
  return value;
}
