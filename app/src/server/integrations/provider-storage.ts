export class ProviderStorageError extends Error {
  constructor(readonly code: "provider_context_stale") {
    super(code);
    this.name = "ProviderStorageError";
  }
}
