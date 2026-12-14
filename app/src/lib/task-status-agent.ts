import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";

/** The wire name every task coordinator row is inserted with. */
export const COORDINATOR_WIRE_NAME = "coordinator";

/**
 * The task's coordinator row. Resolved by wire name, which is unique per task:
 * a row's `roleId` is frozen at spawn, while the workflow's `coordinatorRoleId`
 * can be repointed afterwards, so a roleId lookup misses a live coordinator.
 */
export function findTaskCoordinator<T extends { wireName: string }>(
  agents: readonly T[] | undefined,
): T | null {
  return agents?.find((agent) => agent.wireName === COORDINATOR_WIRE_NAME) ?? null;
}

/**
 * Select the agent whose state and recovery controls should be shown in task
 * chat. The coordinator remains the status target after it errors, even though
 * it is no longer considered a live agent.
 */
export function selectTaskStatusAgent<T extends { id: number; wireName: string }>(
  agents: readonly T[] | undefined,
  filterAgentId: number | null,
  liveAgent: T | null,
): T | null {
  if (!agents || agents.length === 0) return liveAgent;

  if (filterAgentId != null) {
    return agents.find((agent) => agent.id === filterAgentId) ?? liveAgent;
  }

  const coordinator = findTaskCoordinator(agents);
  if (coordinator) return coordinator;

  return liveAgent ?? (agents.length === 1 ? (agents[0] ?? null) : null);
}

export interface ChatGateAgent {
  id: number;
  wireName: string;
  roleId: string;
  state: string;
  hasProcess: boolean;
  hasSession?: boolean;
  runtimeId: string | null;
}

export interface ChatGateRuntime {
  id: string;
  name: string;
  socketConnected: boolean;
}

export interface ChatGateTaskState {
  phase: string;
  planGate: string | null;
  assessMode: string | null;
  availableActions: readonly TaskAvailableAction[];
}

export interface LiveProcessAgent {
  state: string;
  hasProcess: boolean;
  runtimeId: string | null;
}

/**
 * A running process in a usable state on a runtime the viewer has connected.
 * An agent on a runtime the viewer cannot see does not count, since the viewer
 * cannot tell whether that runtime is connected.
 */
export function isLiveAgentProcess(
  agent: LiveProcessAgent,
  connectedRuntimeIds: ReadonlySet<string>,
): boolean {
  return (
    agent.state !== "unknown" &&
    agent.state !== "errored" &&
    agent.hasProcess &&
    agent.runtimeId != null &&
    connectedRuntimeIds.has(agent.runtimeId)
  );
}

/**
 * Which preview controls an agent shows. The dev server and Playwright
 * browsers run inside the agent's process, so a row that still names them
 * after the process is gone has nothing behind it to open.
 */
export function agentPreviewControls(
  agent: LiveProcessAgent & {
    devServerUrl: string | null;
    playwrightSessions: readonly object[] | null;
  },
  connectedRuntimeIds: ReadonlySet<string>,
): { devServer: boolean; playwright: boolean } {
  const live = isLiveAgentProcess(agent, connectedRuntimeIds);
  return {
    devServer: live && agent.devServerUrl != null,
    playwright: live && (agent.playwrightSessions?.length ?? 0) > 0,
  };
}

/** The coordinator when {@link isLiveAgentProcess} holds for it. */
export function liveTaskCoordinator<T extends ChatGateAgent>(
  agents: readonly T[] | undefined,
  connectedRuntimeIds: ReadonlySet<string>,
): T | null {
  const coordinator = findTaskCoordinator(agents);
  return coordinator && isLiveAgentProcess(coordinator, connectedRuntimeIds) ? coordinator : null;
}

export type ChatSendGate =
  | { kind: "send" }
  | { kind: "start"; action: TaskAvailableAction }
  | { kind: "refused"; reason: string; detail: string };

function listOrNone(values: readonly string[]): string {
  return values.length > 0 ? values.join(", ") : "none";
}

function yesNo(value: boolean): string {
  return value ? "yes" : "no";
}

/** One line of the raw client state the gate decided on, for screenshots. */
function chatGateDetail(
  taskState: ChatGateTaskState | null,
  coordinator: ChatGateAgent | null,
  runtimes: readonly ChatGateRuntime[],
): string {
  const connected = runtimes.filter((runtime) => runtime.socketConnected);
  const state = taskState
    ? `phase=${taskState.phase} planGate=${taskState.planGate ?? "none"} assessMode=${taskState.assessMode ?? "none"}`
    : "task state: not loaded";
  const agent = coordinator
    ? `coordinator #${String(coordinator.id)} (wireName=${coordinator.wireName}, roleId=${coordinator.roleId}) state=${coordinator.state} hasProcess=${String(coordinator.hasProcess)} hasSession=${String(coordinator.hasSession ?? false)} runtime=${coordinator.runtimeId ?? "none"} (in your connected runtimes: ${yesNo(coordinator.runtimeId != null && connected.some((runtime) => runtime.id === coordinator.runtimeId))})`
    : "coordinator: none";
  const connectedIds = listOrNone(connected.map((runtime) => runtime.id));
  const actions = listOrNone(taskState?.availableActions.map((action) => action.kind) ?? []);
  return `${state} · ${agent} · connected runtimes: ${connectedIds} · actions: ${actions}`;
}

function refusalReason(
  taskState: ChatGateTaskState | null,
  coordinator: ChatGateAgent | null,
  runtimes: readonly ChatGateRuntime[],
): string {
  if (!taskState) return "Task state hasn't loaded yet";
  if (!coordinator) {
    return `This task has no coordinator, and it can only be started during setup (task is in ${taskState.phase})`;
  }
  if (coordinator.runtimeId != null) {
    const runtime = runtimes.find((row) => row.id === coordinator.runtimeId);
    if (!runtime) return "The coordinator runs on a runtime you can't see";
    if (!runtime.socketConnected) return `The coordinator's runtime ${runtime.name} is offline`;
  }
  if (coordinator.state === "errored" || coordinator.state === "unknown") {
    return `The coordinator is ${coordinator.state}`;
  }
  return "The coordinator is stopped and has no session to resume";
}

/**
 * Decide how a chat message reaches the coordinator. A live coordinator or a
 * resumable session takes the message as is; without either, the message
 * starts the task when `start_task` is offered, and is refused otherwise with
 * the reason and the raw state it was decided on.
 */
export function chatSendGate(input: {
  taskState: ChatGateTaskState | null;
  agents: readonly ChatGateAgent[] | undefined;
  runtimes: readonly ChatGateRuntime[];
}): ChatSendGate {
  const connectedIds = new Set(
    input.runtimes.filter((runtime) => runtime.socketConnected).map((runtime) => runtime.id),
  );
  const coordinator = findTaskCoordinator(input.agents);
  const alive = liveTaskCoordinator(input.agents, connectedIds) != null;
  if (alive || connectedIds.size === 0 || coordinator?.hasSession === true) {
    return { kind: "send" };
  }
  const action =
    input.taskState?.availableActions.find((candidate) => candidate.kind === "start_task") ?? null;
  if (action) return { kind: "start", action };
  return {
    kind: "refused",
    reason: refusalReason(input.taskState, coordinator, input.runtimes),
    detail: chatGateDetail(input.taskState, coordinator, input.runtimes),
  };
}
