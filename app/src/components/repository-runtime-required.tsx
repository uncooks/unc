"use client";

import type { Ref } from "react";
import { useSettingsModalOptional } from "@/contexts/settings-modal";

export const REPOSITORY_RUNTIME_REQUIRED = "Connect a runtime to verify the repository.";

export function RepositoryRuntimeRequired({
  onConnect,
  buttonRef,
  error,
}: {
  onConnect?: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  error?: string | null;
}) {
  const settings = useSettingsModalOptional();
  return (
    <div role="status" className="mt-4 text-13 text-t2" data-testid="repository-runtime-required">
      <p>{REPOSITORY_RUNTIME_REQUIRED}</p>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn-ghost"
        onClick={() => {
          if (onConnect) onConnect();
          else settings?.openAccountSettings("runtimes");
        }}
      >
        Connect a runtime
      </button>
      {error ? (
        <p
          role="alert"
          className="text-destructive wrap-anywhere"
          data-testid="onboarding-connect-runtime-error"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
