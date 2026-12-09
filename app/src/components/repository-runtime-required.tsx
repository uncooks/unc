"use client";

import { useSettingsModalOptional } from "@/contexts/settings-modal";
import { errorText } from "@/lib/error-text";

export const REPOSITORY_RUNTIME_REQUIRED = "Connect a runtime to verify the repository.";

export function RepositoryRuntimeRequired({ onConnect }: { onConnect?: () => void }) {
  const settings = useSettingsModalOptional();
  return (
    <div role="status" className="mt-4 text-13 text-t2" data-testid="repository-runtime-required">
      <p>{REPOSITORY_RUNTIME_REQUIRED}</p>
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => {
          if (onConnect) onConnect();
          else settings?.openAccountSettings("runtimes");
        }}
      >
        Connect a runtime
      </button>
    </div>
  );
}

/** tRPC setup failures share the offline instructions across both repository forms. */
export function repositorySetupError(error: object, fallback: string): string {
  if (
    "data" in error &&
    error.data &&
    typeof error.data === "object" &&
    "code" in error.data &&
    error.data.code === "PRECONDITION_FAILED"
  )
    return REPOSITORY_RUNTIME_REQUIRED;
  return errorText(error, fallback);
}
