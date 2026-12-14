import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import type { createTrpcClient } from "./trpc-client";

type Client = ReturnType<typeof createTrpcClient>;

export interface RenderedTaskActionCredentials {
  action: TaskAvailableAction;
  commandId: string;
}

export async function renderedTaskActionCredentials(
  client: Client,
  projectId: string,
  taskId: string,
  kind: TaskAvailableAction["kind"],
): Promise<RenderedTaskActionCredentials> {
  const entity = await client.task.entity.query({ projectId, id: taskId });
  const version = entity?.version;
  if (version === null || version === undefined) {
    throw new Error("Rendered task entity has no view version");
  }
  const envelope = await client.task.actions.query({
    projectId,
    taskId,
  });
  const action = envelope?.availableActions.find((candidate) => candidate.kind === kind);
  if (!action) throw new Error(`Rendered task action ${kind} is not available`);
  return { action, commandId: crypto.randomUUID() };
}

export async function renderedAbandonActionCredentials(
  client: Client,
  projectId: string,
  taskId: string,
): Promise<{
  action: { kind: "abandon"; ownerKind: "task"; ownerId: null };
  commandId: string;
}> {
  const { action, commandId } = await renderedTaskActionCredentials(
    client,
    projectId,
    taskId,
    "abandon",
  );
  if (action.ownerKind !== "task" || action.ownerId !== null) {
    throw new Error("Rendered abandon action has an invalid owner");
  }
  return { action: { kind: "abandon", ownerKind: "task", ownerId: null }, commandId };
}
