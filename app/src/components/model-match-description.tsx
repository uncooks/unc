"use client";

import { trpc } from "@/components/providers";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { matchingCatalogModels } from "@/lib/available-adapters";

export function ModelMatchDescription({ projectId, value }: { projectId: string; value: string }) {
  const {
    data: runtimes,
    isLoading,
    isError,
  } = trpc.runtime.listForProject.useQuery({ projectId });
  const matches = matchingCatalogModels(runtimes ?? [], value);
  const hasModels = runtimes?.some((runtime) =>
    runtime.availableAdapters.some((adapter) => adapter.models.length > 0),
  );
  const message = isLoading
    ? "Loading runtime models..."
    : isError
      ? "Could not load runtime models."
      : !hasModels
        ? "Eligible runtimes have no advertised models."
        : matches.length === 0
          ? "No currently matching models."
          : null;

  return (
    <>
      <span data-testid="model-match-help">
        Comma-separated, case-insensitive text in the model ID, e.g. sol, astra. Leave blank for
        every model.
      </span>{" "}
      <Tooltip>
        <TooltipTrigger
          type="button"
          className="cursor-help underline decoration-dotted underline-offset-2"
        >
          See currently matching models
        </TooltipTrigger>
        <TooltipContent className="block max-w-sm">
          {message ?? (
            <div className="max-h-64 overflow-y-auto" data-testid="matching-models">
              <p className="mb-1">
                Matching models from eligible runtimes, including offline catalogs:
              </p>
              <ul className="space-y-1 font-mono">
                {matches.map(({ adapterId, modelId }) => (
                  <li key={`${adapterId}:${modelId}`} className="break-all">
                    {adapterId} / {modelId}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </TooltipContent>
      </Tooltip>
    </>
  );
}
