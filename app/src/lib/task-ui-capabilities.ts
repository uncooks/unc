import { connectionProblemText, type ProjectConnectionView } from "@/lib/connection-label";

export type TaskDeliveryCode = "required" | "not_required";

/** Client-side repository capability check for project projections that only
 * expose the canonical repo URL. Repo configuration is written atomically, so
 * this mirrors the server's `hasRepo` narrowing without shipping credentials. */
export function hasRepositoryCapability(input: { repoUrl: string | null }): boolean {
  return input.repoUrl !== null;
}

/** Git controls are meaningful only for code work backed by a repository. */
export function showGitControls(input: {
  deliveryCode: TaskDeliveryCode;
  repoUrl: string | null;
}): boolean {
  return input.deliveryCode === "required" && hasRepositoryCapability(input);
}

/** A Code deliverable needs a repository AND a ready connection to clone and push with. */
export function canCreateCodeDeliverable(input: {
  repoUrl: string | null;
  connection: ProjectConnectionView | null;
}): boolean {
  return input.repoUrl !== null && input.connection?.ready === true;
}

/**
 * The copy that explains why a repository project cannot take Code work, or null
 * when it can (or has no repository, which the metadata gates already cover).
 */
export function codeDeliverableBlockedReason(input: {
  repoUrl: string | null;
  connection: ProjectConnectionView | null;
}): string | null {
  if (input.repoUrl === null || canCreateCodeDeliverable(input)) return null;
  return connectionProblemText(input.connection?.problems ?? []);
}

/** A base-branch lookup must never be mounted as an active query without an origin. */
export function shouldCheckGoalBaseBranch(input: { hasRepo: boolean; branch: string }): boolean {
  return input.hasRepo && input.branch.length > 0;
}

/** Validation belongs to the exact debounced input that produced the response. */
export function baseBranchValidation(input: {
  branch: string;
  checkedBranch: string;
  exists?: boolean;
  error?: { message: string; data?: { code?: string } | null } | null;
  allowMissing?: boolean;
  /** The remote the branch was checked on; a project without remotes checks origin. */
  remoteName?: string;
  /** Error codes that hold Go back; any other error is shown as advice. */
  blockingCodes?: readonly string[];
}): { message: string | null; blocking: boolean } {
  if (!input.branch || input.branch !== input.checkedBranch)
    return { message: null, blocking: false };
  if (input.error)
    return {
      message: input.error.message,
      blocking: (input.blockingCodes ?? ["BAD_REQUEST"]).includes(input.error.data?.code ?? ""),
    };
  if (input.exists === false && !input.allowMissing)
    return {
      message: `Branch "${input.branch}" does not exist on ${input.remoteName ?? "origin"}.`,
      blocking: true,
    };
  return { message: null, blocking: false };
}

/** Deliverable is setup-time task intent, not mutable after dispatch. */
export function canEditDeliverable(input: { phase: string; kind: string }): boolean {
  return input.phase === "setup" && input.kind === "regular";
}
