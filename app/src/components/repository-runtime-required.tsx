"use client";

import { useSettingsModalOptional } from "@/contexts/settings-modal";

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
