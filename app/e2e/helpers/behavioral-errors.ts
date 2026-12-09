import { expect, type Page } from "@playwright/test";
import { behavioralScenario, type BehavioralRuntime } from "./behavioral-runtime";
import { behavioralState } from "./behavioral-state";
import { readAgentPrompts, readAgentSessionHistory, countPromptOccurrences } from "./agent-script";

export function errorScenario(unique: string) {
  const scenario = behavioralScenario(unique);
  scenario.roles = [
    {
      name: "Coordinator",
      description: "Coordinates error recovery",
      systemPrompt: "UNC_E2E_FAKE_AGENT_BRANCH=coordinator\nFollow the script.",
      adapter: "opencode",
      model: "fake/scripted",
    },
    {
      name: "Dev",
      description: "Does assigned work",
      systemPrompt: "UNC_E2E_FAKE_AGENT_BRANCH=dev_2\nFollow the script.",
      adapter: "opencode",
      model: "fake/scripted",
    },
  ];
  scenario.workflow.roleNames = ["Dev"];
  const task = scenario.tasks[0];
  if (!task) throw new Error("Task missing");
  task.requirePlanApproval = false;
  return scenario;
}

export function errorEvidence(fixture: BehavioralRuntime) {
  const state = behavioralState(fixture);
  const findAgent = async (handle = "coordinator") =>
    (await state.agents()).agents.find((candidate) => candidate.wireName === handle);
  const agent = async (handle = "coordinator") => {
    const row = await findAgent(handle);
    if (!row) throw new Error(`Agent ${handle} missing`);
    return row;
  };
  return {
    state,
    agent,
    findAgent,
    health: async (health: "healthy" | "degraded") => {
      await expect
        .poll(
          async () => {
            const task = await state.task();
            return {
              health: task?.taskState.health,
              recovery: task?.taskState.attention.includes("recovery"),
            };
          },
          { timeout: 40_000 },
        )
        .toEqual({ health, recovery: health === "degraded" });
    },
    idle: async (handle = "coordinator") => {
      await expect
        .poll(() => findAgent(handle), { timeout: 40_000 })
        .toMatchObject({
          state: "idle",
          lastErrorKind: null,
          lastErrorMessage: null,
          retryNotBefore: null,
        });
      return agent(handle);
    },
    error: async (kind: string, handle = "coordinator", armed = false) => {
      await expect
        .poll(
          async () => {
            const row = await findAgent(handle);
            return {
              state: row?.state,
              kind: row?.lastErrorKind,
              live: row?.pid != null,
              armed: row?.retryNotBefore != null,
            };
          },
          { timeout: 40_000 },
        )
        .toEqual({ state: "errored", kind, live: true, armed });
      return agent(handle);
    },
    promptCount: async (text: string, handle = "coordinator") =>
      countPromptOccurrences(
        await readAgentPrompts(fixture.fakeAgentDir, fixture.branch(handle)),
        text,
      ),
    resumed: async (handle = "coordinator") => {
      const history = await readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch(handle));
      expect(history.createdIds).toHaveLength(1);
      expect(history.resumedIds.length).toBeGreaterThan(0);
      expect(new Set(history.resumedIds)).toEqual(new Set(history.createdIds));
      return history;
    },
  };
}

export async function agentMenuAction(
  page: Page,
  agentId: number,
  action: "Start agent" | "Compact" | "Stop agent",
) {
  await page
    .getByTestId(`sidebar-agent-row-${String(agentId)}`)
    .getByRole("button", { name: "Agent actions" })
    .click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}
