export interface DocumentProviderDetails {
  bindingId: string;
  observationId: string | null;
  documentRevisionId: string | null;
  provider: "slack" | "mcp";
  integrationName: string;
  entityKind: string;
  entityExternalId: string;
  entityDisplayName: string | null;
  creationProvenance: string;
  availability: "available" | "unavailable" | "removed" | null;
  observedAt: Date | null;
  verifiedCurrentAt: Date | null;
  providerRevisionToken: string | null;
}

export interface DocumentAccessDetails {
  read: true;
  edit: boolean;
  reason: "source_task" | "attachment" | "read_only";
}
