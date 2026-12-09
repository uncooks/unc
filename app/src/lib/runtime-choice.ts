import type { RuntimeKind } from "@/server/runtime/ownership";

export interface RuntimeAssignee {
  id: string;
  name: string | null;
  email: string;
}

export interface RuntimePresentation {
  kind: RuntimeKind;
  assignee: RuntimeAssignee | null;
}

export interface RuntimeChoice extends RuntimePresentation {
  id: string;
  name: string;
}

export function runtimePresentation(
  runtime: { assigneeUserId: string | null },
  assignees: ReadonlyMap<string, RuntimeAssignee>,
): RuntimePresentation {
  return runtime.assigneeUserId === null
    ? { kind: "shared", assignee: null }
    : { kind: "dedicated", assignee: assignees.get(runtime.assigneeUserId) ?? null };
}

export function runtimeChoiceLabel(runtime: { name: string; kind?: RuntimeKind }): string {
  if (!runtime.kind) return runtime.name;
  return `${runtime.name} (${runtime.kind === "shared" ? "Shared" : "Dedicated"})`;
}
