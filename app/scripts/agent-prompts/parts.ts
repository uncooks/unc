/**
 * What each labelled prompt part is, and when the composer includes it.
 *
 * Keyed by the composers' part ids, so adding a part to a composer fails to
 * compile until it is described here.
 */
import type { AgentPromptPartId, CoordinatorPromptPartId } from "@/server/engine/lifecycle";
import type { ManagerPromptPartId } from "@/server/engine/manager";

export interface PartInfo {
  label: string;
  when: string;
}

export const COORDINATOR_PARTS: Record<CoordinatorPromptPartId, PartInfo> = {
  managerContext: {
    label: "Manager context",
    when: "the coordinator holds manager authority: a non-validator coordinator of a workflow-backed Manager task",
  },
  managerContract: {
    label: "Task coordination contract",
    when: "with the manager context",
  },
  template: {
    label: "Template",
    when: "always: `goalie.md` for a goal, `collab.md` for a collab, else `coordinator.md`; a Manager task starts directly and omits the *not a Manager task* spans",
  },
  decisionQuestions: { label: "Decision questions", when: "always" },
  agentDirectory: { label: "Agent directory and refs", when: "always" },
  collabColleagues: {
    label: "Colleagues",
    when: "a collab whose workflow has worker roles",
  },
  channels: {
    label: "Task channels",
    when: "the task has open channels, or its project is connected to a forge (forge browsing is not offered with manager authority)",
  },
  slackDocuments: {
    label: "Slack documents",
    when: "a non-goal task from Slack without manager context; the variant follows the Result requirement",
  },
  uncover: { label: "uncover", when: "uncover is `read` or `full` for the task" },
  diagrams: {
    label: "Diagrams",
    when: "not a collab, or with manager context",
  },
  projectDescription: {
    label: "Project descriptions",
    when: "a read or linked project has a description",
  },
  role: {
    label: "Your Role",
    when: "the role has a prompt; for the Manager role, its prompt additions",
  },
  projectRules: { label: "Project Rules", when: "prompt rules match this agent" },
  outputStyle: {
    label: "Output style",
    when: "the adapter is Claude or OpenCode and its harness output style is Concise or Explanatory",
  },
  readOnlyMemories: {
    label: "Read-only memories",
    when: "the read projects have read-only memories",
  },
  memory: {
    label: "Memory Kinds / Memory",
    when: "no manager context, and own memory is on or a linked project's memory is on",
  },
  systemMemories: {
    label: "System Memories",
    when: "no manager context and own memory is on",
  },
  people: { label: "People", when: "the project has curated members or a task creator" },
  userHandle: { label: "userHandle", when: "the task creator has a handle" },
  gitStatus: {
    label: "gitStatus",
    when: "a git workspace: the branch lines when writable, the advisory line when read-only (a scoped role in a scratch directory gets neither)",
  },
  systemReminder: { label: "System reminders", when: "the adapter is Claude" },
  scratchAuthority: { label: "Scratch workspace authority", when: "a scratch workspace" },
};

export const AGENT_PARTS: Record<AgentPromptPartId, PartInfo> = {
  template: {
    label: "Template",
    when: "always: `validator.md` for a validator role, else `worker.md`",
  },
  agentDirectory: { label: "Agent directory and refs", when: "always" },
  slackDocuments: {
    label: "Slack documents",
    when: "the task came from Slack; the coordinator submits the Result",
  },
  uncover: {
    label: "uncover",
    when: "uncover is `read` or `full` for the task (a validator gets `read` at most)",
  },
  projectDescription: {
    label: "Project descriptions",
    when: "a read or linked project has a description",
  },
  role: { label: "Your Role", when: "the role has a prompt" },
  projectRules: { label: "Project Rules", when: "prompt rules match this agent" },
  outputStyle: {
    label: "Output style",
    when: "the adapter is Claude or OpenCode and its harness output style is Concise or Explanatory",
  },
  readOnlyMemories: {
    label: "Read-only memories",
    when: "the read projects have read-only memories",
  },
  memory: {
    label: "Memory Kinds / Memory",
    when: "own memory is on, or a linked project's memory is on",
  },
  systemMemories: { label: "System Memories", when: "own memory is on" },
  people: { label: "People", when: "the project has curated members or a task creator" },
  advisoryCheckout: { label: "Execution mode", when: "a read-only git checkout" },
  systemReminder: { label: "System reminders", when: "the adapter is Claude" },
  scratchAuthority: { label: "Scratch workspace authority", when: "a scratch workspace" },
};

export const MANAGER_PARTS: Record<ManagerPromptPartId, PartInfo> = {
  template: {
    label: "Manager template",
    when: "always: `manager.md`",
  },
  project: { label: "[project]", when: "always" },
  linkedRepos: {
    label: "[linked repositories]",
    when: "a scratch workspace with linked repository checkouts",
  },
  roles: { label: "[roles]", when: "always; `(none)` without other roles" },
  workflows: { label: "[workflows]", when: "always; `(none)` without non-manager workflows" },
  availableModels: {
    label: "[available models]",
    when: "always; `(no runtimes)` without runtimes",
  },
  memory: {
    label: "[memory kinds] / [memory]",
    when: "own memory is on, or a linked project's memory is on",
  },
  systemMemories: { label: "[unc system memories]", when: "own memory is on" },
};
