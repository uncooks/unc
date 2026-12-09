import { z } from "zod";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";

export const resultDocumentPublicationRefSchema = z.strictObject({
  provider: z.string().min(1).max(64),
  requestId: z.uuid(),
});

export function sameResultDocumentPublication(
  left: ResultDocumentPublicationRef | null | undefined,
  right: ResultDocumentPublicationRef | null | undefined,
): boolean {
  return left?.provider === right?.provider && left?.requestId === right?.requestId;
}
