import type { BehavioralScenarioSpec } from "./scenario";
import { test } from "@playwright/test";
import { createE2eMcpClient } from "./mcp";
import type { BehavioralRuntime, BehavioralTask } from "./behavioral-runtime";

/** Use the same task/agent execution scope as the live runtime's MCP credential. */
export async function memoryClient(
  fixture: BehavioralRuntime,
  task: BehavioralTask = fixture.task,
  wireName = "coordinator",
) {
  const { client, projectId } = fixture.seeded;
  const { agents } = await client.e2e.agentRows.query({ projectId, taskId: task.id });
  const agent = agents.find((row) => row.wireName === wireName);
  if (!agent) throw new Error(`Memory reader ${wireName} missing`);
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL missing");
  return createE2eMcpClient(baseURL, {
    projectId,
    task: `task_${String(task.number)}`,
    sub: wireName,
    role: wireName === "coordinator" ? "coordinator" : "worker",
    executionGeneration: agent.executionGeneration,
  });
}

export function memoryChanges(fixture: BehavioralRuntime, task: BehavioralTask = fixture.task) {
  return fixture.seeded.client.memory.taskChanges.query({
    projectId: fixture.seeded.projectId,
    taskId: task.id,
  });
}

export const SHARED_MEMORY = "Use bounded retries with one attempt.";
export const STAGED_MEMORY = "Use bounded retries with three attempts.";
export const MEMORY_DESCRIPTION = "Reusable retry guidance";

export function withCaseMemory(spec: BehavioralScenarioSpec): BehavioralScenarioSpec {
  return {
    ...spec,
    memoryKinds: [
      ...(spec.memoryKinds ?? []),
      { name: "runtime-note", description: "Reusable runtime guidance" },
    ],
    memories: [
      ...(spec.memories ?? []),
      { kind: "runtime-note", description: MEMORY_DESCRIPTION, content: SHARED_MEMORY },
    ],
  };
}

export async function caseMemory(fixture: BehavioralRuntime) {
  const id = fixture.seeded.memoryIds[0];
  if (!id) throw new Error("Seeded editable memory missing");
  const memory = await fixture.seeded.client.memory.get.query({
    projectId: fixture.seeded.projectId,
    id,
  });
  if (!memory) throw new Error("Seeded memory not found");
  return memory;
}
