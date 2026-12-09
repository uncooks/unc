import type { resultItems } from "@/server/db/schema";

export const RESULT_SOURCE_UNAVAILABLE = "source unavailable" as const;

type DocumentResultSource = Pick<
  typeof resultItems.$inferSelect,
  | "registeredType"
  | "documentId"
  | "documentRevisionId"
  | "documentProposalId"
  | "providerObservationId"
>;

export function hasUnavailableDocumentResultSource(item: DocumentResultSource): boolean {
  switch (item.registeredType) {
    case "document_revision":
      return item.documentId === null || item.documentRevisionId === null;
    case "document_proposal":
      return item.documentId === null || item.documentProposalId === null;
    case "provider_observation":
      return item.documentId === null || item.providerObservationId === null;
    default:
      return false;
  }
}
