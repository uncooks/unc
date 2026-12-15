"use client";

import { RepositoryRuntimeRequired } from "@/components/repository-runtime-required";
import { StaleRepositoryFormError } from "@/hooks/use-remote-surfaces";
import type { RemoteFormFailure } from "@/hooks/use-remote-verification";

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

/** A refused project remotes verification, with the way out it names. */
export function RemoteFormFailureNotice({
  failure,
  onOpenIntegrations,
  onConnectRuntime,
  testId,
}: {
  failure: RemoteFormFailure;
  onOpenIntegrations?: () => void;
  onConnectRuntime?: () => void;
  testId: string;
}) {
  if (failure.kind === "runtime") return <RepositoryRuntimeRequired onConnect={onConnectRuntime} />;
  return (
    <div
      role="alert"
      className="mt-4 flex flex-col items-start gap-1 text-13 text-[var(--tone-error)]"
      data-testid={testId}
    >
      <p>{failure.message}</p>
      {failure.kind === "access" && onOpenIntegrations ? (
        <button
          type="button"
          className="btn btn-ghost -ml-2"
          data-testid={`${testId}-open-integrations`}
          onClick={onOpenIntegrations}
        >
          Open Integrations
        </button>
      ) : null}
    </div>
  );
}
