"use client";

import { useCallback, useState } from "react";
import { trpc } from "@/components/providers";
import { isMissingProcedure } from "@/hooks/use-remote-surfaces";
import { verificationFailure } from "@/lib/write-outcome";

/** What a refused verification shows beside the form's actions. */
export type RemoteFormFailure =
  | { kind: "runtime" }
  | { kind: "access"; message: string }
  | { kind: "message"; message: string };

export const UNVERIFIED_REPOSITORY_MESSAGE = "Couldn't verify the repository. Try again.";

/**
 * Failure handling shared by the project remotes forms (New project, Attach,
 * Add). A refused verification keeps the draft, records when it was refused so
 * only a coverage answer fetched afterwards can enable submit again, and
 * refetches the exact URL's coverage and the integrations behind it.
 */
export function useRemoteVerification(accountId: string) {
  const utils = trpc.useUtils();
  const [deniedAt, setDeniedAt] = useState(0);
  const [failure, setFailure] = useState<RemoteFormFailure | null>(null);

  /**
   * Applies an explicit refusal of a probe, create or add for `repoUrl` in
   * `projectId`'s scope. Returns false for an uncertain outcome, which the
   * caller reconciles itself.
   */
  const refuse = useCallback(
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- classifies caught values.
    (error: unknown, scope: { repoUrl: string | null; projectId?: string }): boolean => {
      if (isMissingProcedure(error)) void utils.remoteCutover.surfaces.invalidate();
      const verdict = verificationFailure(error);
      if (verdict.kind === "uncertain") return false;
      setFailure(
        verdict.kind === "runtime"
          ? { kind: "runtime" }
          : verdict.kind === "access"
            ? { kind: "access", message: verdict.message }
            : { kind: "message", message: verdict.message },
      );
      if (verdict.kind === "runtime") void utils.runtime.repositoryStatus.invalidate();
      if (verdict.kind === "access" || verdict.kind === "conflict" || verdict.kind === "runtime") {
        // Any answer cached before this refusal may be the Ready it contradicts.
        setDeniedAt(Date.now());
        if (scope.repoUrl)
          void utils.projectRemotes.coverage.invalidate({
            accountId,
            repoUrl: scope.repoUrl,
            ...(scope.projectId ? { projectId: scope.projectId } : {}),
          });
        void utils.directory.listAccountIntegrations.invalidate({ accountId });
      }
      return true;
    },
    [utils, accountId],
  );

  const clear = useCallback(() => {
    setFailure(null);
  }, []);

  return { deniedAt, failure, setFailure, refuse, clear };
}
