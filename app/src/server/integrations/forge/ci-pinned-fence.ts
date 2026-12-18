import { lockPinnedCiProjection } from "./ci-handoff";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { forgeCiHeadStates } from "@/server/db/schema";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { RetiredOwner } from "@/server/git/forge-recovery";
import type { RemoteAnchor } from "@/server/git/remote-connection";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import { isCurrentCiRead } from "./ci-aggregate";
import {
  ciReaderAuthority,
  pinnedRequests,
  lockedCiOwners,
  type PinnedOwner,
} from "./ci-pinned-owners";
import type { ForgeCiHeadState } from "./ci-settle";

export const ciReadFenceSchema = z.strictObject({
  id: z.uuid(),
  claimToken: z.string(),
  demandRevision: z.number().int(),
  observationRevision: z.number().int(),
  witnessHash: z.string(),
  sha: z.string(),
});
export type CiReadFence = z.infer<typeof ciReadFenceSchema>;

export function ciReadFence(row: ForgeCiHeadState, owners: PinnedOwner[]): CiReadFence {
  const witnessHash = hashTaskStatePayload(
    owners.map(({ pin, taskId, prs, pushId, branches, attempt }) => ({
      pin,
      taskId,
      pushId,
      attemptId: attempt?.link.attemptId,
      publication: attempt?.designation,
      artifacts: [...prs, ...branches].map((a) => [
        a.id,
        a.prNumber,
        a.refData.providerId,
        a.prUrl,
        a.refData.headBranch,
        a.refData.branch,
      ]),
    })),
  );
  return {
    id: row.id,
    claimToken: row.claimToken ?? "",
    demandRevision: row.demandRevision,
    observationRevision: row.observationRevision,
    witnessHash,
    sha: row.headSha,
  };
}

/** Require the original reader and every read-start witness, independently of
 * newer demand on the same head. Caller holds account coverage through settlement. */
export async function lockCiReadParticipants(
  tx: Tx,
  anchor: RemoteAnchor,
  fence: CiReadFence,
  phase: "reader" | "settle" | "resume" = "reader",
) {
  const [sample] = await tx
    .select()
    .from(forgeCiHeadStates)
    .where(eq(forgeCiHeadStates.id, fence.id));
  if (!sample || sample.accountId !== anchor.accountId || sample.headSha !== fence.sha)
    throw new CoverageChangedError();
  const { owners, deferred, structural, retentionIds, participatingMrs } = await lockedCiOwners(
    tx,
    sample,
    phase === "settle" ? "settle" : "reader",
  );
  // Only an eligible current owner can receive rearmed work on a resumed lease.
  if (phase === "resume" && !owners.length) throw new RetiredOwner();
  const reader = owners.find((o) => isDeepStrictEqual(o.pin, anchor));
  if (!reader || ciReadFence(sample, owners).witnessHash !== fence.witnessHash)
    throw new CoverageChangedError();
  return { sample, reader, owners, deferred, structural, retentionIds, participatingMrs };
}

/** The account coverage fence must span this check and the synchronous send or settlement. */
export async function assertCiRead(
  tx: Tx,
  anchor: RemoteAnchor,
  fence: CiReadFence,
  mr?: number,
  mrId?: string,
  settling = false,
) {
  const { sample, reader, owners, deferred, structural, retentionIds, participatingMrs } =
    await lockCiReadParticipants(tx, anchor, fence, settling ? "settle" : "reader");
  const publish = settling ? await lockPinnedCiProjection(tx, [sample]) : undefined;
  const [row] = await tx
    .select()
    .from(forgeCiHeadStates)
    .where(eq(forgeCiHeadStates.id, fence.id))
    .for("update", { noWait: true });
  if (
    !row ||
    row.headSha !== fence.sha ||
    !isDeepStrictEqual(ciReaderAuthority(reader.pin), row.authority) ||
    (mr !== undefined &&
      !owners.some((o) =>
        pinnedRequests(o).some(
          (a) =>
            a.prNumber === mr &&
            typeof a.refData.providerId === "string" &&
            !!a.refData.providerId &&
            (mrId === undefined || a.refData.providerId === mrId),
        ),
      )) ||
    !isCurrentCiRead(row, fence, await dueWorkTime(tx))
  )
    throw new CoverageChangedError();
  return { row, owners, deferred, publish, structural, retentionIds, participatingMrs };
}
