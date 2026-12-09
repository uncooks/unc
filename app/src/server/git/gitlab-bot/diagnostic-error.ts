/** Safe, optional forge detail for a rejected GitLab bot request. */
export class GitlabBotDiagnosticError extends Error {
  constructor(diagnostic: string) {
    super(diagnostic);
    this.name = "GitlabBotDiagnosticError";
  }
}
