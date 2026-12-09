"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Play, LogIn } from "lucide-react";

import { getVerifiedSealingKey } from "@/lib/kbs-account-key";
import { errorText } from "@/lib/error-text";
import { runtimeEnvBinding, computeLast4, sealSecret } from "@/lib/sealed-secret";

import { CommandRetryControl } from "@/components/command-retry-control";

import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import type { CodexAuthState } from "@/lib/codex-auth-events";
import { CommandConfirmationEnded, useTaskCommand } from "@/hooks/use-task-command";

/** Inline task-chat recovery for a Codex agent whose OpenAI authentication failed. */
export function CodexAuthBody({
  projectId,
  taskId,
  agentId,
  runtimeId,
  sealingAccountId,
  authState,
  envEditable,
}: {
  projectId: string;
  taskId: string;
  agentId: number;
  runtimeId: string;
  sealingAccountId: string | null;
  authState: CodexAuthState;
  envEditable: boolean;
}) {
  const [apiKey, setApiKey] = useState("");
  const [sealing, setSealing] = useState(false);
  const utils = trpc.useUtils();
  const update = trpc.runtime.setEnvVar.useMutation();
  const startDeviceAuth = trpc.runtime.startCodexDeviceAuth.useMutation();
  const command = useTaskCommand(projectId, taskId, "agent", `agent:${String(agentId)}`);
  const pending = sealing || update.isPending || startDeviceAuth.isPending || command.pending;

  async function restartAgent() {
    await command.enqueueAndWait("respawnAgent", { projectId, taskId, agentId }, "Starting…");
  }

  async function recoverWithApiKey() {
    setSealing(true);
    try {
      if (!sealingAccountId) throw new Error("Runtime is not scoped to an account for sealing");
      const fetchedKey = await utils.runtime.envSealingKey.fetch({ runtimeId });
      const key = await getVerifiedSealingKey(fetchedKey, { accountId: sealingAccountId });
      const envelope = await sealSecret(
        key.publicKey,
        key.kid,
        apiKey,
        runtimeEnvBinding("OPENAI_API_KEY"),
      );
      await update.mutateAsync({
        runtimeId,
        key: "OPENAI_API_KEY",
        value: { envelope, last4: computeLast4(apiKey) },
      });
      setApiKey("");
      await restartAgent();
      toast.success("Codex authenticated and agent restarted");
    } catch (error) {
      if (error instanceof CommandConfirmationEnded) return;
      toast.error(errorText(error, "Could not update Codex authentication"));
    } finally {
      setSealing(false);
    }
  }

  async function beginDeviceAuth() {
    try {
      await startDeviceAuth.mutateAsync({ runtimeId });
    } catch (error) {
      if (error instanceof CommandConfirmationEnded) return;
      toast.error(errorText(error, "Could not start device authentication"));
    }
  }

  async function restartAfterDeviceAuth() {
    try {
      await restartAgent();
      toast.success("Codex agent restarted");
    } catch (error) {
      if (error instanceof CommandConfirmationEnded) return;
      toast.error(errorText(error, "Could not restart the Codex agent"));
    }
  }

  return (
    <>
      <CommandRetryControl entries={command.entries} discard={command.discard} />
      {authState?.type === "required" ? (
        <div className="mt-3 space-y-2 text-13 text-[var(--t2)]">
          <p>Open the verification page and enter this one-time code:</p>
          {authState.code ? (
            <div className="w-fit rounded-[var(--radius-8)] border border-[var(--line)] bg-[var(--content)] px-3 py-2 font-mono font-semibold tracking-widest text-[var(--t1)]">
              {authState.code}
            </div>
          ) : null}
          {authState.url ? (
            <a
              href={authState.url}
              target="_blank"
              rel="noreferrer"
              className="btn btn-primary inline-block"
            >
              Open verification page
            </a>
          ) : null}
          <p className="text-13 text-[var(--t3)]">
            This panel will update when Codex finishes signing in.
          </p>
        </div>
      ) : authState?.type === "complete" ? (
        <div className="mt-3 space-y-2">
          <p className="text-13 text-[var(--t2)]">Device authentication complete.</p>
          <button
            type="button"
            className="btn btn-primary disabled:pointer-events-none disabled:opacity-40"
            disabled={pending}
            onClick={() => void restartAfterDeviceAuth()}
          >
            <PendingIcon pending={command.pending} icon={Play} className="size-3.5" />
            Restart agent
          </button>
        </div>
      ) : (
        <div className="mt-3 space-y-2">
          {authState?.type === "failed" ? (
            <p className="text-13 text-[var(--tone-error)]">{authState.error}</p>
          ) : null}
          <button
            type="button"
            className="btn btn-primary disabled:pointer-events-none disabled:opacity-40"
            disabled={pending}
            onClick={() => void beginDeviceAuth()}
          >
            <PendingIcon pending={startDeviceAuth.isPending} icon={LogIn} className="size-3.5" />
            Sign in with device code
          </button>
        </div>
      )}

      {envEditable ? (
        <>
          <div className="my-3 flex items-center gap-2 text-13 text-[var(--t3)]">
            <span className="h-px flex-1 bg-[var(--line)]" />
            <span>or use an API key</span>
            <span className="h-px flex-1 bg-[var(--line)]" />
          </div>
          <p className="mb-2 text-13 text-[var(--t3)]">
            Update this runtime’s OpenAI API key and restart the interrupted agent.
          </p>
          <div className="flex gap-2">
            <input
              type="password"
              className="field"
              disabled={pending}
              value={apiKey}
              onChange={(event) => {
                setApiKey(event.target.value);
              }}
              placeholder="OpenAI API key"
              aria-label="Replacement OpenAI API key"
            />
            <button
              type="button"
              className="btn btn-primary shrink-0 disabled:pointer-events-none disabled:opacity-40"
              disabled={apiKey.length === 0 || pending}
              onClick={() => void recoverWithApiKey()}
            >
              <PendingIcon pending={pending} icon={LogIn} className="size-3.5" />
              Authenticate
            </button>
          </div>
        </>
      ) : null}
    </>
  );
}
