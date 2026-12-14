"use client";
import { LogIn } from "lucide-react";
import { useState } from "react";

import { trpc } from "@/components/providers";
import { PendingIcon } from "@/components/ui/pending-icon";
import { getVerifiedSealingKey } from "@/lib/kbs-account-key";
import { computeLast4, runtimeEnvBinding, sealSecret } from "@/lib/sealed-secret";

/**
 * Seal a typed provider API key into one runtime environment variable, then
 * run the caller's follow-up (an agent restart) while still pending, so the
 * whole write → restart operation is one busy span.
 */
export function useRuntimeApiKeyRecovery({
  runtimeId,
  sealingAccountId,
  envName,
}: {
  runtimeId: string | null;
  sealingAccountId: string | null;
  envName: string;
}) {
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const utils = trpc.useUtils();
  const update = trpc.runtime.setEnvVar.useMutation();
  const pending = busy || update.isPending;

  /**
   * Returns null without acting while a write is already in flight, else the
   * follow-up's result after a successful write. Errors propagate.
   */
  async function submit<T>(afterWrite: () => Promise<T>): Promise<{ result: T } | null> {
    if (pending) return null;
    setBusy(true);
    try {
      if (!runtimeId) throw new Error("Agent has no runtime");
      if (!sealingAccountId) throw new Error("Runtime is not scoped to an account for sealing");
      const fetchedKey = await utils.runtime.envSealingKey.fetch({ runtimeId });
      const key = await getVerifiedSealingKey(fetchedKey, { accountId: sealingAccountId });
      const envelope = await sealSecret(key.publicKey, key.kid, apiKey, runtimeEnvBinding(envName));
      await update.mutateAsync({
        runtimeId,
        key: envName,
        value: { envelope, last4: computeLast4(apiKey) },
      });
      setApiKey("");
      return { result: await afterWrite() };
    } finally {
      setBusy(false);
    }
  }

  return { apiKey, setApiKey, pending, submit };
}

/** The "or use an API key" block shared by the Codex and Claude sign-in panels. */
export function RuntimeApiKeyFields({
  provider,
  value,
  onChange,
  disabled,
  submitDisabled,
  pending,
  onSubmit,
}: {
  provider: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  submitDisabled: boolean;
  pending: boolean;
  onSubmit: () => void;
}) {
  return (
    <>
      <div className="my-3 flex items-center gap-2 text-13 text-[var(--t3)]">
        <span className="h-px flex-1 bg-[var(--line)]" />
        <span>or use an API key</span>
        <span className="h-px flex-1 bg-[var(--line)]" />
      </div>
      <p className="mb-2 text-13 text-[var(--t3)]">
        {`Update this runtime’s ${provider} API key and restart the interrupted agent.`}
      </p>
      <div className="flex gap-2">
        <input
          type="password"
          className="field"
          disabled={disabled}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
          }}
          placeholder={`${provider} API key`}
          aria-label={`Replacement ${provider} API key`}
        />
        <button
          type="button"
          className="btn btn-primary shrink-0 disabled:pointer-events-none disabled:opacity-40"
          disabled={value.length === 0 || disabled || submitDisabled}
          onClick={onSubmit}
        >
          <PendingIcon pending={pending} icon={LogIn} className="size-3.5" />
          Authenticate
        </button>
      </div>
    </>
  );
}
