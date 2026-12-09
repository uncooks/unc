export class BrowserQuestionActionConflictError extends Error {
  constructor(message = "Question action is stale or no longer targets this todo") {
    super(message);
    this.name = "BrowserQuestionActionConflictError";
  }
}
