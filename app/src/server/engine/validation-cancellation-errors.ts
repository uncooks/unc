/** The validation/review lock prefix changed and its transaction must roll back. */
export class ValidationCancellationConflictError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ValidationCancellationConflictError";
  }
}

/** Read-only review discovery no longer describes the locked review owner. */
export class ResultReviewPreparationStaleError extends ValidationCancellationConflictError {
  constructor(message: string) {
    super(message);
    this.name = "ResultReviewPreparationStaleError";
  }
}
