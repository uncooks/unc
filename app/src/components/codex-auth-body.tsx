"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Play, LogIn } from "lucide-react";

import { errorText } from "@/lib/error-text";

import { CommandRetryControl } from "@/components/command-retry-control";
import {
  RuntimeApiKeyFields,
  useRuntimeApiKeyRecovery,
} from "@/components/runtime-api-key-recovery";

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
  const key = useRuntimeApiKeyRecovery({ runtimeId, sealingAccountId, envName: "OPENAI_API_KEY" });
  const startDeviceAuth = trpc.runtime.startCodexDeviceAuth.useMutation();
  const command = useTaskCommand(projectId, taskId, "agent", `agent:${String(agentId)}`);
  const pending = key.pending || startDeviceAuth.isPending || command.pending;

  async function restartAgent() {
    await command.enqueueAndWait("respawnAgent", { projectId, taskId, agentId }, "Starting…");
  }

  async function recoverWithApiKey() {
    if (pending) return;
    try {
      if (await key.submit(restartAgent)) toast.success("Codex authenticated and agent restarted");
    } catch (error) {
      if (error instanceof CommandConfirmationEnded) return;
      toast.error(errorText(error, "Could not update Codex authentication"));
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
        <RuntimeApiKeyFields
          provider="OpenAI"
          value={key.apiKey}
          onChange={key.setApiKey}
          disabled={pending}
          submitDisabled={false}
          pending={pending}
          onSubmit={() => void recoverWithApiKey()}
        />
      ) : null}
    </>
  );
}
