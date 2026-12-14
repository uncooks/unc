"use client";

import { useId } from "react";
import type { ResultDocumentPublicationChoice } from "@/server/engine/results/document-publication";
import { Button } from "@/components/ui/button";
import { Radio } from "@/components/ui/radio";
import { GitMerge, Upload } from "lucide-react";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Spinner } from "@/components/ui/spinner";
import { useNow } from "@/hooks/use-now";

export type PublicationChoice = Omit<ResultDocumentPublicationChoice, "expiresAt"> & {
  expiresAt: Date | string;
};
export function publicationChoiceKey(
  choice: Pick<PublicationChoice, "documentPublication">,
): string {
  return `${choice.documentPublication.provider}:${choice.documentPublication.requestId}`;
}

export function publicationChoiceExpiresAt(choice: Pick<PublicationChoice, "expiresAt">): number {
  return typeof choice.expiresAt === "string"
    ? Date.parse(choice.expiresAt)
    : choice.expiresAt.getTime();
}

/** Only immutable server-created choices enter this form; it never constructs a destination. */
export function ResultPublicationConfirmation({
  choices,
  selectedKey,
  preparing,
  submitting,
  disabled,
  error,
  merging = false,
  onSelect,
  onRetryPreparation,
  onCancel,
  onConfirm,
}: {
  choices: readonly PublicationChoice[];
  selectedKey: string | null;
  preparing: boolean;
  submitting: boolean;
  disabled: boolean;
  error: string | null;
  merging?: boolean;
  onSelect: (key: string) => void;
  onRetryPreparation: (fresh?: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const group = useId();
  const now = useNow(1000);
  const selected = choices.find((choice) => publicationChoiceKey(choice) === selectedKey);
  const expiresAt = selected ? publicationChoiceExpiresAt(selected) : null;
  const expired = expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= now.getTime());
  const refusal =
    disabled && !submitting
      ? "This Result changed. Refresh to see it."
      : expired
        ? "This confirmation expired. Refresh to try again."
        : error;
  return (
    <div
      className="flex min-h-0 min-w-0 flex-col gap-3 break-words [overflow-wrap:anywhere]"
      data-testid="result-publication-confirmation"
    >
      {preparing ? (
        <p role="status" className="flex items-center gap-2 text-13">
          <Spinner /> Loading destinations…
        </p>
      ) : null}
      {merging ? (
        <p className="text-13 font-medium" data-testid="publication-confirmation-merge-note">
          This also merges the pull request.
        </p>
      ) : null}
      {choices.length ? (
        <fieldset className="flex flex-col gap-2" disabled={preparing || submitting || disabled}>
          <legend className="mb-2 text-13 font-medium">Destination</legend>
          {choices.map((choice) => (
            <label
              key={publicationChoiceKey(choice)}
              className="flex min-w-0 items-center gap-2 rounded-8 border border-line p-2 text-13"
            >
              <Radio
                name={group}
                value={publicationChoiceKey(choice)}
                checked={selectedKey === publicationChoiceKey(choice)}
                onChange={() => {
                  onSelect(publicationChoiceKey(choice));
                }}
                data-testid="result-publication-destination"
              />
              <span className="min-w-0">{choice.label}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      {!preparing && !error && choices.length > 1 && !selected ? (
        <p className="text-12 text-t3">Choose where to publish the Canvas.</p>
      ) : null}
      {selected ? (
        <p
          className="rounded-8 border border-line bg-content p-3 text-13 whitespace-pre-wrap"
          data-testid="result-publication-consent"
          data-copy-version={selected.confirmationCopyVersion}
        >
          <span data-testid="result-publication-documents">{selected.confirmationText}</span>
        </p>
      ) : null}
      {refusal ? (
        <div className="space-y-2">
          <p role="alert" className="text-13 text-destructive">
            {refusal}
          </p>
          <Button
            variant="outline"
            disabled={preparing || submitting}
            onClick={() => {
              if (selected && error && !disabled && !expired) onConfirm();
              else onRetryPreparation(expired);
            }}
            data-testid="result-publication-prepare-retry"
          >
            {disabled || expired ? "Refresh" : "Retry"}
          </Button>
        </div>
      ) : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button
          variant="ghost"
          disabled={submitting}
          onClick={onCancel}
          data-testid="result-publication-cancel"
        >
          Cancel
        </Button>
        <Button
          className="h-auto min-h-8 min-w-0 whitespace-normal [overflow-wrap:anywhere]"
          disabled={!selected || expired || preparing || submitting || disabled}
          onClick={onConfirm}
          data-testid="result-publication-confirm"
        >
          <PendingIcon pending={submitting} icon={merging ? GitMerge : Upload} />
          {merging ? "Merge and publish" : "Publish"}
        </Button>
      </div>
    </div>
  );
}
