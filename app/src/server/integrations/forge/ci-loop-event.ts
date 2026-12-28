import type { z } from "zod";
import { integrationDeliveryAttachments } from "@/server/db/schema";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { publishBlob } from "@/server/storage/blobs";
import type { Tx } from "@/server/task-state/tx";
import { type CiSettledOutcome, ciGenerationFingerprint } from "./ci-aggregate";
import type { prepareFailureLogs } from "./ci-settle";
import {
  type forgeCiPayloadSchema,
  forgeOccurrenceKey,
  type ForgeRemoteAuthority,
} from "./contracts";
import { occurrence } from "./normalize";
import {
  admitDerivedOccurrence,
  derivedOccurrenceAnnounced,
  discoverDestinations,
} from "./remote-ingress";

type Logs = Awaited<ReturnType<typeof prepareFailureLogs>>;
type Items = Parameters<typeof ciGenerationFingerprint>[1];

/**
 * A verdict is the commit, its outcome and the runs that decided it. The branch
 * can be learned later and a deleted head can be read again, so neither they
 * nor the head's generation are part of it.
 */
function verdict(headSha: string, outcome: CiSettledOutcome, items: Items) {
  return {
    objectId: "ci-outcome:" + headSha,
    revision: ciGenerationFingerprint(outcome, items),
  };
}

export async function ciVerdictAnnounced(
  tx: Tx,
  source: ForgeRemoteAuthority,
  headSha: string,
  outcome: CiSettledOutcome,
  items: Items,
) {
  const { objectId, revision } = verdict(headSha, outcome, items);
  return derivedOccurrenceAnnounced(
    tx,
    source,
    forgeOccurrenceKey(source.repository, objectId, outcome, revision),
  );
}

export function ciVerdictDestinations(tx: Tx, source: ForgeRemoteAuthority) {
  const { accountId, provider, repository, anchor } = source;
  return discoverDestinations(
    tx,
    {
      accountId,
      provider,
      remoteId: anchor.remoteId,
      origin: repositoryCoordinates(repository.url).origin,
      forgeRepoId: repository.id,
    },
    source,
  );
}

/** Publish the verdict of a commit no live task owns as an ordinary CI event for loops. */
export async function admitCiVerdict(
  tx: Tx,
  source: ForgeRemoteAuthority,
  discovery: Awaited<ReturnType<typeof ciVerdictDestinations>>,
  payload: z.output<typeof forgeCiPayloadSchema>,
  headSha: string,
  outcome: CiSettledOutcome,
  items: Items,
  logs: Logs | null,
): Promise<boolean> {
  const deliveryId = await admitDerivedOccurrence(
    tx,
    source,
    discovery,
    occurrence(
      { authority: source, receivedAt: await dueWorkTime(tx) },
      {
        type: "ci",
        ...verdict(headSha, outcome, items),
        actorId: "",
        machine: true,
        payload: { ...payload, repository: source.repository },
      },
    ),
  );
  if (!deliveryId) return false;
  // The summary already links these upload ids. The stored rows keep each blob
  // referenced until routing links it to the task it creates.
  for (const [index, log] of (logs?.staged ?? []).entries()) {
    await publishBlob(tx, log.blobId);
    await tx.insert(integrationDeliveryAttachments).values({
      deliveryId,
      index,
      descriptor: {
        ref: "forge-ci:" + log.uploadId,
        name: log.filename,
        size: log.sizeBytes,
        mime: log.mimeType,
      },
      status: "stored",
      storageKey: log.objectKey,
      attachmentId: log.uploadId,
    });
  }
  return true;
}
