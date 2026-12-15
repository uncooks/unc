import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, projects, tasks } from "@/server/db/schema";
import type { WireframeRevisionView } from "@/server/engine/wireframes";
import {
  mintRuntimeWireframeSourcePair,
  WIREFRAME_PNG_MAX_BYTES,
  type WireframeReadScope,
} from "@/server/engine/wireframe-source";
import { formatTaskRef, parseUncRef } from "@/lib/unc-ref";
import { attachWireframeBundleCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { attachWireframeBundleResultSchema } from "@/server/runtime/protocol";

/** Runtime downloads may spend 120 seconds. Leave room for the final command acknowledgement. */
export const ATTACH_WIREFRAME_BUNDLE_ACK_TIMEOUT_MS = 150_000;

export async function materializeWireframeBundleToRuntime(
  db: AppDb,
  input: {
    readScope?: WireframeReadScope;
    accountId: string;
    hostProjectId: string;
    targetProjectId: string;
    agentId: number;
    taskId: string;
    runtimeId: string;
    executionGeneration: number;
    revision: WireframeRevisionView;
  },
): Promise<{ path: string; preview_path: string }> {
  const parsed = parseUncRef(input.revision.ref);
  if (parsed?.kind !== "wireframeRevision") {
    throw new Error("Cannot materialize a non-exact wireframe ref");
  }
  const [caller] = await db
    .select({
      spawnIncarnationId: agents.turnIncarnationId,
      taskNumber: tasks.number,
      projectSlug: projects.slug,
    })
    .from(agents)
    .innerJoin(tasks, and(eq(tasks.id, agents.taskId), eq(tasks.id, input.taskId)))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(agents.id, input.agentId),
        eq(agents.runtimeId, input.runtimeId),
        eq(agents.executionGeneration, input.executionGeneration),
        eq(tasks.projectId, input.hostProjectId),
        eq(projects.accountId, input.accountId),
      ),
    )
    .limit(1);
  if (!caller?.spawnIncarnationId) {
    throw new Error("Cannot attach wireframe: calling agent has no active runtime incarnation");
  }

  const urls = await mintRuntimeWireframeSourcePair({
    readScope: input.readScope,
    accountId: input.accountId,
    hostProjectId: input.hostProjectId,
    targetProjectId: input.targetProjectId,
    revisionId: input.revision.id,
    contentHash: input.revision.contentHash,
    taskId: input.taskId,
    agentId: input.agentId,
    runtimeId: input.runtimeId,
    executionGeneration: input.executionGeneration,
    spawnIncarnationId: caller.spawnIncarnationId,
  });
  const ack = await sendRuntimeCommand(
    input.runtimeId,
    attachWireframeBundleCommand({
      agentId: String(input.agentId),
      taskId: formatTaskRef(caller.projectSlug, caller.taskNumber),
      ref: input.revision.ref,
      jsonUrl: urls.jsonUrl,
      pngUrl: urls.pngUrl,
      jsonSha256: input.revision.contentHash,
      jsonSizeBytes: Buffer.byteLength(input.revision.canonicalJson, "utf8"),
      pngMaxBytes: WIREFRAME_PNG_MAX_BYTES,
      expectedExecutionGeneration: input.executionGeneration,
      expectedSpawnIncarnationId: caller.spawnIncarnationId,
    }),
    ATTACH_WIREFRAME_BUNDLE_ACK_TIMEOUT_MS,
  );
  const result = attachWireframeBundleResultSchema.safeParse(ack.result);
  if (!result.success || result.data.ref !== input.revision.ref) {
    throw new Error("Cannot attach wireframe: runtime returned a malformed bundle result");
  }
  const jsonSuffix = `/${String(parsed.wireframeSequence)}-${String(parsed.revision)}.wireframe.json`;
  const pngSuffix = `/${String(parsed.wireframeSequence)}-${String(parsed.revision)}.png`;
  if (!result.data.path.endsWith(jsonSuffix) || !result.data.preview_path.endsWith(pngSuffix)) {
    throw new Error("Cannot attach wireframe: runtime returned unexpected bundle paths");
  }
  return { path: result.data.path, preview_path: result.data.preview_path };
}
