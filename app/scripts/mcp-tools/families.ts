// Section titles of the MCP tool catalogue, one per registering module, in
// document order. A tool registered by several modules is catalogued under
// the first of them in this order. The generator refuses a registering module
// without a title and a title naming a module that registers nothing.

export const FAMILY_TITLES: readonly (readonly [module: string, title: string])[] = [
  ["tools/coordinator.ts", "Task coordination"],
  ["tools/goalie.ts", "Goal and collab children"],
  ["tools/todos.ts", "Todos, questions and blockers"],
  ["tools/ask-user.ts", "User questions"],
  ["channel-tools.ts", "Task channels"],
  ["composer-tools.ts", "Channel progress"],
  ["tools/document-access.ts", "Document access requests"],
  ["tools/channel-attachment.ts", "Channel attachment requests"],
  ["tools/read.ts", "Canonical reads"],
  ["tools/validator.ts", "Validation"],
  ["tools/dev-server.ts", "Dev servers and files"],
  ["tools/wireframes.ts", "Wireframes"],
  ["tools/uncover.ts", "Uncover"],
  ["tools/memory.ts", "Memory"],
  ["tools/documents.ts", "Documents"],
  ["tools/manager.ts", "Project and task management"],
  ["tools/loops.ts", "Loops"],
  ["tools/project-config.ts", "Project configuration"],
  ["tools/models.ts", "Model policy"],
];

/**
 * Registered tools no agent connection lists, with the reason. The catalogue
 * covers agent connections only; these are reached through a shell CLI whose
 * schemas never enter an agent's context.
 */
export const CLI_ONLY_TOOLS: Readonly<Record<string, string>> = {
  add_worker: "Worker creation is available through `workers add`.",
  answer_question: "Agents answer questions through `todos answer`.",
  ask_agent: "Questions between colleagues are available through `todos ask`.",
  assign: "Assignments between colleagues are available through `todos assign`.",
  complete_todo: "Agents close self-tracking todos through `todos complete`.",
  create_todo: "Self-tracking todos are created through `todos create`.",
  finish_assignment: "Assigned agents report outcomes through `todos finish`.",
  fork_agent: "Worker forking is available through `workers fork`.",
  get_agent: "Agent details are available through `workers get`.",
  get_todo: "A todo's body and resolution are available through `todos get`.",
  list_agents: "The task's agent roster is available through `workers list`.",
  list_todos: "A task's todos are listed through `todos list`.",
  raise_blocker: "Workers and validators escalate blockers through `todos raise`.",
  resolve_blocker: "Coordinators resolve blockers through `todos resolve`.",
  stop_agent: "Worker shutdown is available through `workers stop`.",
};
