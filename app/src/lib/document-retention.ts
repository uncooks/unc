export const DOCUMENT_RETENTION_REASONS = [
  "retention_state",
  "attachment",
  "result",
  "proposal",
  "provider",
] as const;

export type DocumentRetentionReason = (typeof DOCUMENT_RETENTION_REASONS)[number];

export interface DocumentRetentionDetails {
  pinned: boolean;
  reasons: DocumentRetentionReason[];
}

export function formatDocumentRetentionReason(reason: DocumentRetentionReason): string {
  switch (reason) {
    case "retention_state":
      return "explicit retention policy";
    case "attachment":
      return "task attachment";
    case "result":
      return "Result reference";
    case "proposal":
      return "document proposal";
    case "provider":
      return "provider binding";
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

export function formatDocumentRetentionReasons(
  reasons: readonly DocumentRetentionReason[],
): string {
  return reasons.map(formatDocumentRetentionReason).join(", ");
}
