import type { RuntimeAdapterType } from "@/lib/adapter-types";

/** Adapter-native wording for launching an isolated review child and awaiting it. */
export function subagentToolGuidance(adapter: RuntimeAdapterType): string {
  switch (adapter) {
    case "claude":
      return "Use the `Agent` tool to launch the subagent and wait for its result. That is the only waiting worth doing: a background `Bash` task, a `Monitor` and a colleague all deliver their result to you on their own, so end your turn instead of watching one — never re-read a task's output waiting for it to change, and never arm an unbounded watcher (`tail -f`, `while true`) for a single event.";
    case "codex":
      return "Use `spawn_agent` to launch the subagent, then `wait_agent` until its result arrives. `wait_agent` tracks ONLY subagents you spawned yourself — it is not a way to wait for colleagues, assignments, questions or user answers, and with no subagent of your own it just times out forever. For anything else, end your turn: the result is delivered to you when it is ready.";
    case "opencode":
      return "Use the `task` tool to launch the subagent and wait for the child task result.";
  }
}
