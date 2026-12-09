"use client";

import type {
  ResultDocumentPublicationControls,
  ResultDocumentPublicationRef,
} from "@/server/engine/results/document-publication";
import { RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PendingIcon } from "@/components/ui/pending-icon";
import { resultPublicationFailureLabel } from "@/lib/result-card-labels";

export interface PublicationManagementReview {
  documentPublication?: ResultDocumentPublicationRef | null;
  publicationControls?: ResultDocumentPublicationControls;
}
export type PublicationManagementAction = "retry";
export function publicationManagementReviews(
  reviews: readonly PublicationManagementReview[],
): PublicationManagementReview[] {
  const seen = new Set<string>();
  return reviews.filter((review) => {
    const ref = review.documentPublication;
    if (!ref || !review.publicationControls?.canRetry) return false;
    const key = `${ref.provider}:${ref.requestId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Flags come from registered original-request ownership, never an acceptance attribution. */
export function PublicationManagementControls({
  reviews,
  disabled,
  pending,
  onAction,
}: {
  reviews: readonly PublicationManagementReview[];
  disabled: boolean;
  pending: string | null;
  onAction: (
    action: PublicationManagementAction,
    publication: ResultDocumentPublicationRef,
  ) => void;
}) {
  const entries = publicationManagementReviews(reviews);
  if (!entries.length) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="result-publication-management">
      {entries.map((entry) => {
        const publication = entry.documentPublication;
        const controls = entry.publicationControls;
        if (!publication || !controls) return null;
        const key = `${publication.provider}:${publication.requestId}`;
        const failure = resultPublicationFailureLabel(controls.failureReason);
        return (
          <div
            key={key}
            className="flex flex-wrap items-center gap-2 rounded-8 border border-line p-3"
            data-publication-request-id={publication.requestId}
          >
            {failure ? (
              <p role="status" className="min-w-0 flex-1 text-12 text-destructive">
                {failure}
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              {controls.canRetry ? (
                <Button
                  variant="outline"
                  disabled={disabled || pending === `retry:${key}`}
                  data-testid="result-publication-retry"
                  onClick={() => {
                    onAction("retry", publication);
                  }}
                >
                  <PendingIcon pending={pending === `retry:${key}`} icon={RotateCw} />
                  Retry
                </Button>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
