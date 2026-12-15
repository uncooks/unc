"use client";

import { StaleRepositoryFormError } from "@/hooks/use-remote-surfaces";

export const REMOTE_SURFACES_FAILED = "Couldn't check repository setup.";

/** The capability read failed: nothing routes until it resolves. */
export function RemoteSurfacesRetry({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 text-13 text-t2"
      data-testid="remote-surfaces-retry"
    >
      <span>{REMOTE_SURFACES_FAILED}</span>
      <button type="button" className="btn btn-ghost" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

/** Replaces a form opened under the other side of the repository cutover. */
export function StaleRepositoryForm({ onClose }: { onClose?: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-col items-start gap-3 text-13 text-t2"
      data-testid="stale-repository-form"
    >
      <p>{new StaleRepositoryFormError().message}</p>
      {onClose ? (
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          Close
        </button>
      ) : null}
    </div>
  );
}
