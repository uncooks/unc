import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { readAgentTurns } from "./agent-script";
import type { BehavioralRuntime, BehavioralTask } from "./behavioral-runtime";
import { behavioralState, worktreeHead } from "./behavioral-state";

export async function observeAgentCommit(
  fixture: BehavioralRuntime,
  handle = "coordinator",
  task: BehavioralTask = fixture.task,
) {
  const state = behavioralState({ seeded: fixture.seeded, task });
  const agent = (await state.agents()).agents.find((row) => row.wireName === handle);
  if (!agent?.worktreePath) throw new Error(`${handle} worktree missing`);
  const sha = await worktreeHead(agent.worktreePath);
  expect(sha).toMatch(/^[0-9a-f]{40}$/);
  await state.waitForCommit({ agentId: agent.id, branch: fixture.branch(handle, task), sha });
  return { agent, sha };
}
/**
 * The contents of the attachment `filename` that `input` links: delivered
 * uploads are rewritten to paths in the agent's own directory.
 */
export async function linkedAttachmentText(input: string, filename: string): Promise<string> {
  const path = input
    .match(/file:\/\/[^\s)]+/g)
    ?.map((link) => decodeURI(link.slice("file://".length)))
    .find((candidate) => candidate.endsWith(`/${filename}`));
  if (!path) throw new Error(`${filename} is not linked from the agent input`);
  return readFile(path, "utf8");
}
export async function assertScriptedTurns(
  fixture: BehavioralRuntime,
  handles: string[],
  task: BehavioralTask = fixture.task,
) {
  for (const handle of handles) {
    await expect
      .poll(
        async () =>
          (await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle, task))).length,
        { timeout: 40000, message: `${handle} recorded turns` },
      )
      .toBeGreaterThan(0);
    const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle, task));
    expect(turns.filter((turn) => turn.matcher === "fallback" || turn.error !== null)).toEqual([]);
    expect(
      turns.flatMap((turn) => turn.toolCalls).filter((call) => call.error && !call.expectedError),
    ).toEqual([]);
  }
}
export async function waitForAcceptedResult(
  fixture: BehavioralRuntime,
  task: BehavioralTask = fixture.task,
) {
  const state = behavioralState({ seeded: fixture.seeded, task });
  await state.waitForPhase("closed");
  // Repository merge closes the task before its document application effect settles.
  await expect
    .poll(async () => (await state.results()).winningAcceptedResult?.attempts.at(-1)?.state, {
      timeout: 40_000,
    })
    .toBe("accepted");
  const result = (await state.results()).winningAcceptedResult;
  expect(result?.attempts.at(-1)?.state).toBe("accepted");
  return result;
}

export async function holdPeriodicMergeRequestPoll(
  client: BehavioralRuntime["seeded"]["client"],
  request: { projectId: string; taskId: string; sha: string; requestId: string },
) {
  const held: { id: string | null } = { id: null };
  await expect
    .poll(
      async () => {
        held.id = await client.e2e.gatePinnedRequest.mutate(request);
        return held.id;
      },
      { timeout: 120_000, message: "Hold the periodic merge request poll" },
    )
    .not.toBeNull();
  if (!held.id) throw new Error("Periodic merge request poll is missing");
  return held.id;
}
