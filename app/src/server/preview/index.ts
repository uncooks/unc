import { eq } from "drizzle-orm";
import { agents, tasks } from "@/server/db/schema";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { getDb } from "@/server/db/client";
import { replicaTransport } from "@/server/replica";
import {
  sendRuntimeCommand,
  startPreviewTunnelCommand,
  stopPreviewTunnelCommand,
} from "@/server/runtime/commands";
import { authorityForRuntime } from "@/server/runtime/connection";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { PreviewCoordinator } from "./coordinator";
import { previewRecordSchema, samePreview, samePreviewSocket, type PreviewRecord } from "./state";
import { tunnelRegistry } from "./tunnel-registry";
import { signTunnelToken } from "./token";

const previewDispatch = defineDispatchPolicy(
  "preview-attempt",
  previewRecordSchema,
  async ({ db, authority }, expected, dispatch) => {
    const current = await previewCoordinator().state.read(expected.agentId, expected.service);
    if (
      !current ||
      !samePreview(current, expected) ||
      current.phase !== expected.phase ||
      (expected.phase === "stopping" && !samePreviewSocket(current, expected))
    )
      throw new CommandNotDispatchedError("Preview attempt superseded");
    await db.transaction(async (tx) => {
      if (expected.phase !== "stopping") {
        const [agent] = await tx
          .select({ projectId: tasks.projectId })
          .from(agents)
          .innerJoin(tasks, eq(tasks.id, agents.taskId))
          .where(eq(agents.id, Number(expected.agentId)));
        if (!agent) throw new CommandNotDispatchedError("Preview agent unavailable");
        await lockNormalTaskCreation(tx, agent.projectId);
      }
      await authority.assertHeld(tx);
      dispatch?.();
    });
  },
);
const global = globalThis as { __previewCoordinator?: PreviewCoordinator };
async function dispatch(record: PreviewRecord, start: boolean): Promise<void> {
  const started = Date.now();
  const now = await previewCoordinator().state.now();
  const remaining =
    (start ? record.deadline : record.ownerExpiresAt) - now - (Date.now() - started);
  if (remaining <= 0) throw new CommandNotDispatchedError("Preview attempt expired");
  const authority = authorityForRuntime(record.runtimeId);
  if (!authority) throw new CommandNotDispatchedError("Preview runtime unavailable");
  const command = start
    ? startPreviewTunnelCommand(
        record.agentId,
        record.tunnelId,
        await signTunnelToken({
          tunnelId: record.tunnelId,
          agentId: record.agentId,
          service: record.service,
          attempt: record.attempt,
        }),
        record.service,
      )
    : stopPreviewTunnelCommand(record.agentId, record.tunnelId, record.service);
  await sendRuntimeCommand(
    record.runtimeId,
    command,
    Math.max(1, remaining - (Date.now() - started)),
    authority,
    undefined,
    undefined,
    previewDispatch.fence({ db: getDb(), authority }, record),
  );
}
export function previewCoordinator(): PreviewCoordinator {
  return (global.__previewCoordinator ??= new PreviewCoordinator(
    replicaTransport(),
    tunnelRegistry,
    {
      start: (record) => dispatch(record, true),
      stop: (record) => dispatch(record, false),
    },
  ));
}
export function setPreviewCoordinatorForTests(coordinator: PreviewCoordinator | undefined): void {
  if (process.env.VITEST !== "true") throw new Error("Test-only preview coordinator override");
  global.__previewCoordinator = coordinator;
}
