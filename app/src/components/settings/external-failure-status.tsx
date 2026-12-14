"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";

/**
 * The amber Degraded chip for blocked provider work, standing in for the
 * healthy status chip it is handed: "Active" next to "Degraded" contradicts
 * itself, so one chip says which. With nothing blocked it renders `healthy`.
 *
 * A fixed public summary; provider payloads never cross the query boundary.
 * `retry` adds an admin Retry, for rows where the status is the place to act
 * (detail views, the repository row) — not list rows, which open the detail.
 */
export function ExternalFailureStatus({
  projectId,
  integrationId,
  healthy = null,
  retry = false,
}: {
  projectId?: string;
  integrationId?: string;
  healthy?: ReactNode;
  retry?: boolean;
}) {
  const project = trpc.externalFailure.listForProject.useQuery(
    { projectId: projectId ?? "" },
    { enabled: !!projectId },
  );
  const integration = trpc.externalFailure.listForIntegration.useQuery(
    { integrationId: integrationId ?? "" },
    { enabled: !!integrationId },
  );
  const utils = trpc.useUtils();
  const retryMutation = trpc.externalFailure.retry.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.externalFailure.listForProject.invalidate(),
        utils.externalFailure.listForIntegration.invalidate(),
      ]);
    },
    onError: (error) => toast.error(error.message),
  });
  const data = projectId ? project.data : integration.data;
  if (!data?.failures.length) return <>{healthy}</>;
  const title = data.failures
    .map(
      (failure) =>
        `${failure.provider} · ${failure.workLabel}: ${failure.reason}. Since ${failure.blockedAt?.toLocaleString() ?? "unknown"}. ${failure.hint ?? ""} Check logs for details.`,
    )
    .join("\n");
  return (
    <span
      className="inline-flex shrink-0 items-center gap-2"
      data-testid="external-failure-degraded"
      title={title}
    >
      <span className="chip attention">Degraded</span>
      {retry && data.canRetry && (
        <button
          type="button"
          className="btn btn-ghost"
          disabled={retryMutation.isPending}
          onKeyDown={(event) => {
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
            void (async () => {
              for (const failure of data.failures)
                await retryMutation.mutateAsync({ causeId: failure.id });
            })().catch(() => undefined);
          }}
        >
          <PendingIcon pending={retryMutation.isPending} icon={RefreshCw} />
          Retry
        </button>
      )}
    </span>
  );
}
