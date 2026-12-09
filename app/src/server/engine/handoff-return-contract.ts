/** Server-owned claim for one immutable target terminal Result; never an agent-supplied grant. */
export interface AuthenticatedHandoffReturn {
  handoffId: string;
  claimToken: string;
  terminalTransitionId: string;
  resultAttemptId: string | null;
}
