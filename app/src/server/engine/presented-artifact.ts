import { resolveArtifactWaiter } from "@/server/runtime/artifact-waiter";
import { and, eq } from "drizzle-orm";
import type { ArtifactType } from "@/server/db/schema";
import { agents } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { lockProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { lockTaskCardRow } from "@/server/task-state/card-publication";
import {
  findPresentedArtifact,
  insertArtifact,
  reserveArtifactInsert,
  type ArtifactInsertReservation,
} from "./artifacts";
import type { PreparedArtifactBlob } from "./artifact-file";
import { insertTaskEventRow } from "./events";
import { lockPendingBlob, publishBlob } from "@/server/storage/blobs";
import type { FrozenResultInvalidationPostcommitCollector } from "./results/invalidation";

export interface PresentedArtifactExecution {
  agentId: number;
  taskId: string;
  projectId: string;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId?: string;
}

/**
 * Publish stored bytes and their transcript event together under the task's idempotency lock.
 * The caller runs `wake` after its outermost commit, alongside event publication.
 */
export async function completePresentedArtifact(
  tx: Tx,
  input: PresentedArtifactExecution &
    PreparedArtifactBlob & {
      artifactId: string;
      presentId: string | null;
      title: string;
      filename: string;
      mimeType: string;
      type: ArtifactType;
    },
  options: {
    resultInvalidationPostcommit: FrozenResultInvalidationPostcommitCollector;
    deferCardPublication?: boolean;
    onReservation?: (reservation: ArtifactInsertReservation) => void;
  },
) {
  const wake = () => {
    if (input.presentId) resolveArtifactWaiter(input.presentId);
    return Promise.resolve();
  };
  await lockTaskCardRow(tx, input);
  const existing = input.presentId
    ? await findPresentedArtifact(tx, { ...input, presentId: input.presentId })
    : null;
  if (!existing) await lockProjectArtifactSerial(tx, input.projectId);
  const [owned] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, input.agentId),
        eq(agents.taskId, input.taskId),
        eq(agents.runtimeId, input.runtimeId),
        eq(agents.executionGeneration, input.executionGeneration),
        input.spawnIncarnationId !== undefined
          ? eq(agents.turnIncarnationId, input.spawnIncarnationId)
          : undefined,
      ),
    )
    .for("update")
    .limit(1);
  if (!owned) return null;
  if (existing) return { artifact: existing, event: null, inserted: false, wake };
  // Artifact ownership is acquired here; the card counter waits for root finalization.
  const reservation = await reserveArtifactInsert(tx, input);
  options.onReservation?.(reservation);
  await lockPendingBlob(tx, input.blobId);
  const artifact = await insertArtifact(
    tx,
    {
      id: input.artifactId,
      blobId: input.blobId,
      taskId: input.taskId,
      agentId: input.agentId,
      type: input.type,
      title: input.title,
      refData: { filename: input.filename, mimeType: input.mimeType },
      presentId: input.presentId,
    },
    {
      reservation,
      deferCardPublication: options.deferCardPublication,
      resultInvalidationPostcommit: options.resultInvalidationPostcommit,
    },
  );
  if (artifact.seq === null) throw new Error("Artifact sequence missing");
  await publishBlob(tx, input.blobId, input.stored);
  const event = await insertTaskEventRow(tx, {
    taskId: input.taskId,
    agentId: input.agentId,
    eventType: "ArtifactCreated",
    source: "system",
    payload: {
      type: "ArtifactCreated",
      artifactType: input.type,
      title: input.title,
      artifactId: artifact.id,
      artifactSeq: artifact.seq,
    },
  });
  if (!event) throw new Error("Artifact event insert failed");
  return { artifact: { id: artifact.id, seq: artifact.seq }, event, inserted: true, wake };
}
