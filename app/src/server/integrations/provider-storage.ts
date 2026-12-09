export interface ProviderStorageTimestamps {
  createdAt: Date;
  updatedAt: Date;
}

export class ProviderStorageError extends Error {
  constructor(readonly code: "provider_context_stale" | "provider_storage_write_failed") {
    super(code);
    this.name = "ProviderStorageError";
  }
}
