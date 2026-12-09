export class LifecycleDuplicateError extends Error {
  constructor(
    readonly taskId: string,
    readonly dedupeKey: string,
  ) {
    super(`Lifecycle duplicate ${dedupeKey} for task ${taskId}; roll back before loading winner`);
    this.name = "LifecycleDuplicateError";
  }
}
