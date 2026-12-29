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
