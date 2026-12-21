import { expect, type Page } from "@playwright/test";
import { readAgentSession, readAgentTurns } from "./agent-script";
import { approvePlan } from "./behavioral-review";
import { behavioralState, worktreeHead } from "./behavioral-state";
import type { BehavioralRuntime } from "./behavioral-runtime";

/** Retry after real provider I/O but before the next locked Result write. */
export function validationDuringPublication(
  fixture: BehavioralRuntime,
  state: ReturnType<typeof behavioralState>,
  landing: "push" | "linkedRead",
) {
  const { client } = fixture.seeded;
  const reviewer = fixture.gate(`validation-during-${landing}`);
  const hold = async (value: boolean) => {
    const result = await client.e2e.setResultPublishHold.mutate({
      ...state.owner,
      landing,
      hold: value,
    });
    return "pushId" in result ? (result.pushId ?? null) : null;
  };
  const publications = () =>
    client.e2e.dispatchTaskEffects.mutate({
      ...state.owner,
      kinds: ["result_publish"],
      observe: true,
    });
  return {
    reviewer,
    hold,
    async retry() {
      const result = await state.waitForAttempts(1);
      const attemptId = required(result?.currentAttemptId, "Submitted attempt");
      await expect.poll(() => hold(true), { timeout: 40_000 }).not.toBeNull();
      const original = required((await publications())[0], "Publication effect");
      expect(original).toMatchObject({ state: "leased", target: attemptId });
      const retry = await client.task.retryResultValidation.mutate({
        ...state.owner,
        resultId: required(result, "Result").id,
        attemptId,
        commandId: crypto.randomUUID(),
      });
      expect(retry.status).toBe("started");
      const pushId = required(await hold(false), "Held publication landing");
      await expect.poll(publications, { timeout: 40_000 }).toMatchObject([
        {
          id: original.id,
          state: "pending",
          lastError: null,
          retryAttempts: original.retryAttempts,
        },
      ]);
      await fixture.waitForGate(reviewer);
      await state.waitForValidation({ kind: "result", status: "running", attemptId });
      expect((await state.results()).currentResult?.attempts.at(-1)?.publication).toMatchObject({
        state: "pending",
        retryable: false,
        failure: null,
        designation: null,
      });
      expect(
        (await client.e2e.inspectForge.query({ projectId: state.owner.projectId })).events.filter(
          (event) =>
            event.taskId === state.owner.taskId && event.eventType === "ResultPublicationFailed",
        ),
      ).toEqual([]);
      await fixture.release(reviewer);
      await state.waitForValidation({
        kind: "result",
        status: "completed",
        roundStatus: "settled",
        attemptId,
      });
      return { pushId, effectId: original.id };
    },
  };
}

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
