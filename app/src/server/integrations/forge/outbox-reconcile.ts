import { z } from "zod";
import type { OutboxReceipt } from "@/server/db/json-types";
import type { ForgeRuntimeProvider } from "@/server/git/provider-types";
import type { OutboxRow, ReconcileOutcome } from "../routing/registry";
import {
  forgeSendCoordinatesSchema,
  forgeIdSchema,
  forgeMarkerSchema,
  type ForgeSendCoordinates,
} from "./contracts";
import { projectForgeCoordinates } from "./destinations";

export const FORGE_COMMAND_WINDOW_MS = 45_000;
export const forgeCheckpointSchema = z.strictObject({
  coordinates: forgeSendCoordinatesSchema,
  authorId: forgeIdSchema,
  marker: forgeMarkerSchema,
  reconcileAfter: z.number().int(),
  opId: z.string(),
  resendCount: z.number().int(),
  commentId: forgeIdSchema.optional(),
  reactionId: forgeIdSchema.optional(),
});
export type ForgeCheckpoint = z.infer<typeof forgeCheckpointSchema>;
export function forgeOutboxReceipt(
  coordinates: ForgeSendCoordinates,
  comment: { commentId: string; url: string; authorId: string },
  marker: string,
): OutboxReceipt {
  return {
    coordinates: projectForgeCoordinates(coordinates),
    providerReceipt: { ...comment, marker },
  };
}

/** Absence never authorizes a resend. The original command's admission window must elapse. */
export async function reconcileForgeComment(
  client: Pick<ForgeRuntimeProvider, "findCommentByMarker">,
  op: OutboxRow,
  checkpoint: ForgeCheckpoint,
  onProviderContact?: () => void,
): Promise<ReconcileOutcome> {
  if (checkpoint.opId !== op.id || checkpoint.resendCount !== op.resendCount)
    return { unknown: true };
  if (Date.now() < checkpoint.reconcileAfter)
    return { deferred: true, retryAt: checkpoint.reconcileAfter };
  onProviderContact?.();
  const result = await client.findCommentByMarker({
    target: { kind: checkpoint.coordinates.targetKind, number: checkpoint.coordinates.number },
    marker: checkpoint.marker,
    authorId: checkpoint.authorId,
  });
  if (result.status !== "found" || result.comment.authorId !== checkpoint.authorId)
    return { unknown: true };
  return {
    found: true,
    providerContacted: true,
    providerMessageId: result.comment.commentId,
    receipt: forgeOutboxReceipt(checkpoint.coordinates, result.comment, checkpoint.marker),
  };
}
