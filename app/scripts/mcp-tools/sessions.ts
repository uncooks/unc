// Session archetypes of the MCP tool catalogue. Each holds a real-shaped
// `ResolvedMcpSession`: the fields tool registration reads take the values
// `resolveMcpSession` / `resolvePatSession` produce for that kind of agent,
// and identity fields are placeholders, which no listing depends on. The
// parity cases in `tests/mcp/strict-tool-schemas.test.ts` compare these
// fixtures with sessions resolved from scaffolded rows.
import type { McpTaskState } from "@/lib/task-state/external";
import { formatTaskRef } from "@/lib/unc-ref";
import type { ResolvedMcpSession } from "@/server/mcp/session";

export interface SessionArchetype {
  id: string;
  /** Matrix column header. */
  code: string;
  title: string;
  /** What production session this stands for. */
  shape: string;
  session: ResolvedMcpSession;
}

export interface SessionToggle {
  id: string;
  /** Completes "Hidden when …". */
  label: string;
  apply(session: ResolvedMcpSession): ResolvedMcpSession;
}

const PROJECT_SLUG = "acme";
const TASK_ID = "task";
const GOAL_TASK_ID = "goal";
const ROLE_ID = "role-builder";
const MANAGER_ROLE_ID = "role-manager";

const RUNNING: McpTaskState = {
  cycle: 1,
  phase: "execute",
  outcome: null,
  closureCause: null,
  planGate: "none",
  assessMode: "none",
  attention: [],
  activity: [],
  mode: [],
  health: "healthy",
  phaseChangedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: null,
  pausedAt: null,
  pausedBy: null,
};

/** A runtime coordinator of a regular task; archetypes override what differs. */
const COORDINATOR: ResolvedMcpSession = {
  presentation: "text",
  agentId: 1,
  roleId: ROLE_ID,
  managerRoleId: MANAGER_ROLE_ID,
  agentWire: "coordinator",
  taskId: TASK_ID,
  taskNumber: 1,
  taskWire: formatTaskRef(PROJECT_SLUG, 1),
  projectId: "project",
  projectSlug: PROJECT_SLUG,
  projectWire: PROJECT_SLUG,
  accountId: "account",
  userId: "user",
  uncoverMode: "full",
  role: "coordinator",
  isValidator: false,
  agentState: "working",
  agentRuntimeId: "runtime",
  executionGeneration: 0,
  taskKind: "regular",
  taskOrigin: "ui",
  taskDeliveryCode: "required",
  taskState: RUNNING,
  requirePlanApproval: true,
  validationEffort: "off",
  workflowId: "workflow",
  solo: false,
  source: "runtime",
  isGoalie: false,
  childParent: null,
  scopeTaskId: null,
  scopeProjectId: null,
  goalEscalationTaskId: null,
  contentParentTaskId: null,
  isSlackTask: false,
  terminalMemoryRepairOnly: false,
  memoryEnabled: true,
  memoryLinkedProjectAvailable: false,
  invocationScope: { runtimeCallId: null, mcpSessionId: null, credentialNonce: null },
};

interface CoordinatorKind {
  id: string;
  code: string;
  title: string;
  shape: string;
  session: Partial<ResolvedMcpSession>;
}

const COORDINATOR_KINDS: CoordinatorKind[] = [
  {
    id: "coordinator",
    code: "C",
    title: "Coordinator",
    shape: "Runtime coordinator of a regular task; solo coordinators get the same tools.",
    session: {},
  },
  {
    id: "goalie",
    code: "G",
    title: "Goalie",
    shape: "Runtime coordinator of a goal task.",
    session: {
      taskKind: "goal",
      isGoalie: true,
      childParent: "goal",
      scopeTaskId: TASK_ID,
      goalEscalationTaskId: TASK_ID,
    },
  },
  {
    id: "collab",
    code: "CB",
    title: "Collab coordinator",
    shape: "Runtime coordinator of a collab task.",
    session: { taskKind: "collab", childParent: "collab", scopeTaskId: TASK_ID },
  },
  {
    id: "goal-child-parent",
    code: "GCP",
    title: "Goal child, parent-managed",
    shape: "Runtime coordinator of a task inside a goal whose content routes to the goalie.",
    session: {
      scopeTaskId: GOAL_TASK_ID,
      goalEscalationTaskId: GOAL_TASK_ID,
      contentParentTaskId: GOAL_TASK_ID,
    },
  },
  {
    id: "goal-child-member",
    code: "GCM",
    title: "Goal child, member-managed",
    shape: "Runtime coordinator of a task inside a goal whose content stays with its members.",
    session: { scopeTaskId: GOAL_TASK_ID, contentParentTaskId: GOAL_TASK_ID },
  },
];

function coordinatorArchetypes(): SessionArchetype[] {
  return COORDINATOR_KINDS.map((kind) => ({
    id: kind.id,
    code: kind.code,
    title: kind.title,
    shape: kind.shape,
    session: { ...COORDINATOR, ...kind.session },
  }));
}

export const SESSION_ARCHETYPES: readonly SessionArchetype[] = [
  ...coordinatorArchetypes(),
  {
    id: "manager",
    code: "M",
    title: "Manager",
    shape: "Runtime coordinator of the project's Manager task.",
    session: {
      ...COORDINATOR,
      roleId: MANAGER_ROLE_ID,
      taskKind: "manager",
      requirePlanApproval: false,
    },
  },
  {
    id: "worker",
    code: "W",
    title: "Worker",
    shape: "Runtime worker of a regular task.",
    session: { ...COORDINATOR, agentId: 2, agentWire: "worker", role: "worker" },
  },
  {
    id: "validator",
    code: "V",
    title: "Validator",
    shape: "Runtime worker whose role is a validator role; uncover is read-only for validators.",
    session: {
      ...COORDINATOR,
      agentId: 3,
      agentWire: "validator",
      role: "worker",
      isValidator: true,
      uncoverMode: "read",
    },
  },
  {
    id: "client-mcp",
    code: "PAT",
    title: "Client MCP",
    shape: "A user's own MCP client authenticated with a personal access token; manager authority.",
    session: {
      ...COORDINATOR,
      roleId: MANAGER_ROLE_ID,
      agentWire: "manager",
      role: "manager",
      uncoverMode: undefined,
      taskKind: "manager",
      workflowId: null,
      requirePlanApproval: false,
      source: "client_mcp",
    },
  },
];

/** Session states that hide tools; each is applied to every archetype. */
export const SESSION_TOGGLES: readonly SessionToggle[] = [
  {
    id: "uncover-off",
    label: "uncover is off for the task",
    apply: (session) => ({ ...session, uncoverMode: "off" }),
  },
  {
    id: "uncover-read",
    label: "uncover is read-only (always for validators)",
    apply: (session) =>
      session.uncoverMode === "full" ? { ...session, uncoverMode: "read" } : session,
  },
  {
    id: "memory-off",
    label: "project memory is off and no linked project has memory on",
    apply: (session) => ({ ...session, memoryEnabled: false, memoryLinkedProjectAvailable: false }),
  },
  {
    id: "terminal-memory-repair",
    label: "the task only awaits its terminal memory repair",
    apply: (session) => ({ ...session, terminalMemoryRepairOnly: true }),
  },
];
