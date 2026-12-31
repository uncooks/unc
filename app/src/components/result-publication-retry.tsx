"use client";

import { RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PendingIcon } from "@/components/ui/pending-icon";
import { useResultPublicationRetry } from "@/hooks/use-result-publication-retry";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import type { ResultPublicationView } from "@/server/engine/results/types";

/** The same recovery affordance in the transcript and the Result drawer. */
export function PublicationRetryControl({
  publication,
  pending,
  disabled,
  readOnly = false,
  onRetry,
}: {
  publication: ResultPublicationView;
  pending: boolean;
  disabled: boolean;
  readOnly?: boolean;
  onRetry: () => void;
}) {
  if (publication.state !== "failed") return null;
  const unavailable = disabled || pending || !publication.retryable;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-13">
      <span className="text-t1">
        Pull request <span className="text-t3">failed</span>
      </span>
      <p className="w-full text-12 text-destructive" data-testid="result-publication-failure">
        {publication.failure}
      </p>
      {!readOnly && (publication.retryable || publication.retryBlockedReason) ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={unavailable}
          title={publication.retryBlockedReason}
          data-testid="result-publication-retry"
          onClick={() => {
            if (!unavailable) onRetry();
          }}
        >
          <PendingIcon pending={pending} icon={RotateCw} />
          Retry publication
        </Button>
      ) : null}
    </div>
  );
}

export function ResultPublicationRetry({
  projectId,
  taskId,
  resultId,
  attemptId,
  publication,
  readOnly = false,
}: {
  projectId: string;
  taskId: string;
  resultId: string;
  attemptId: string;
  publication: ResultPublicationView;
  readOnly?: boolean;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const retry = useResultPublicationRetry({ projectId, taskId, resultId });
  return (
    <PublicationRetryControl
      publication={publication}
      pending={retry.isPending}
      disabled={!readiness.canRetryResult}
      readOnly={readOnly}
      onRetry={() => {
        retry.mutate({ projectId, taskId, resultId, attemptId });
      }}
    />
  );
}
