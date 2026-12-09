"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { X } from "lucide-react";

import { errorText } from "@/lib/error-text";
import { CommandRetryControl } from "@/components/command-retry-control";

import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import {
  BlockedNotice,
  ConnectForm,
  LoginInFlightNotice,
  type Blocked,
} from "@/components/opencode-auth-view";
import { Spinner } from "@/components/ui/spinner";
import { CommandConfirmationEnded, useTaskCommand } from "@/hooks/use-task-command";

/**
 * Inline task-chat recovery for an opencode agent that has no usable
 * credential for its provider.
 *
 * The agent has to stop before anything is written. Two reasons, both
 * load-bearing: the runtime refuses a credential write while a live opencode
 * process reads the same `auth.json` and might rewrite it to rotate an OAuth
 * token, and `Provider.list()` is cached per process, so the agent that is
 * already running could not use the new credential even if the write
 * succeeded. Stop, write, respawn.
 */

/**
 * What the panel is allowed to show.
 *
 * `hidden` gates credential controls, not the shared recovery instructions.
 * A viewer who cannot manage the runtime, or a runtime that cannot serve
 * the flow, must never see the stop control that begins recovery.
 * `stop` and `form` are ordered by the agent's process: the credential form
 * does not exist while the agent is still running, so the sequence can only
 * be stop, then change, then respawn.
 */
export function opencodeAuthPanelPhase(input: {
  canManage: boolean;
  supportsOpencodeAuth: boolean;
  runtimeId: string | null;
  /** True while the agent still has a process on the runtime. */
  hasProcess: boolean;
}): "hidden" | "stop" | "form" {
  if (!input.canManage || !input.supportsOpencodeAuth || input.runtimeId === null) return "hidden";
  return input.hasProcess ? "stop" : "form";
}

export function OpencodeAuthBody({
  projectId,
  taskId,
  agentId,
  model,
  hasProcess,
  runtimeId,
  sealingAccountId,
}: {
  projectId: string;
  taskId: string;
  agentId: number;
  /** The agent's configured model, `<provider>/<model>`. */
  model: string;
  /** True while the agent still has a process on the runtime. */
  hasProcess: boolean;
  runtimeId: string;
  sealingAccountId: string | null;
}) {
  const command = useTaskCommand(projectId, taskId, "agent", `agent:${String(agentId)}`);
  const [awaitingStop, setAwaitingStop] = useState(false);
  const phase = hasProcess || awaitingStop ? "stop" : "form";
  const [blocked, setBlocked] = useState<Blocked | null>(null);
  // See `activeOauthSession`: a Cancel in the notice below cannot reach the
  // form's own state, and a form still showing a cancelled session polls
  // `NoSession` every three seconds.
  const [cancelGeneration, setCancelGeneration] = useState(0);
  const providers = trpc.runtime.opencodeProviders.useQuery(
    { runtimeId },
    { enabled: phase === "form", staleTime: 0 },
  );

  const provider = model.includes("/") ? model.slice(0, model.indexOf("/")) : null;
  const row = providers.data?.providers.find((candidate) => candidate.id === provider) ?? null;
  // The runtime allows one login at a time across both surfaces, so the panel
  // has to show the one it reports whether or not this panel started it.
  // Without this a login started here and then remounted is invisible: Sign in
  // answers `blockedByLogin` and nothing on screen finishes it or lets it go.
  const login = providers.data?.login ?? null;

  async function stopThenEdit() {
    setAwaitingStop(true);
    try {
      await command.enqueueAndWait("stopAgent", { projectId, taskId, agentId }, "Stopping…");
    } catch (error) {
      if (error instanceof CommandConfirmationEnded) return;
      toast.error(errorText(error, "Could not stop the agent"));
    } finally {
      setAwaitingStop(false);
    }
  }

  async function respawnAfterChange() {
    try {
      await command.enqueueAndWait("respawnAgent", { projectId, taskId, agentId }, "Starting…");
      toast.success("Credential stored and agent restarted");
    } catch (error) {
      if (error instanceof CommandConfirmationEnded) return;
      toast.error(errorText(error, "Could not restart the agent"));
    }
  }

  return (
    <div data-testid="opencode-auth-panel">
      <CommandRetryControl entries={command.entries} discard={command.discard} />
      {provider === null ? (
        <p className="mt-2 text-13 text-[var(--t2)]">
          This agent&rsquo;s model ({model}) does not name a provider. Manage credentials from
          Settings → Runtimes → OpenCode Auth.
        </p>
      ) : phase === "stop" ? (
        <div className="mt-2 space-y-2 text-13 text-[var(--t2)]">
          <p>
            This agent&rsquo;s opencode process has to stop before a credential can be written: a
            running process shares the credential store, and it could not use a new credential
            anyway without being restarted.
          </p>
          <button
            type="button"
            className="btn btn-primary disabled:pointer-events-none disabled:opacity-40"
            data-testid="opencode-auth-panel-stop"
            disabled={command.pending || awaitingStop}
            onClick={() => void stopThenEdit()}
          >
            <PendingIcon pending={command.pending || awaitingStop} icon={X} className="size-3.5" />
            Stop the agent and sign in
          </button>
        </div>
      ) : command.pending ? (
        <p className="text-13 text-t3">Waiting for the agent…</p>
      ) : providers.isPending ? (
        <div className="mt-2 flex items-center gap-2 text-13 text-[var(--t3)]">
          <Spinner className="size-4" />
          Reading the runtime&rsquo;s providers&hellip;
        </div>
      ) : providers.error ? (
        <p className="mt-2 text-13 text-[var(--tone-error)]">{providers.error.message}</p>
      ) : providers.data.authContent ? (
        <p className="mt-2 text-13 text-[var(--t2)]" data-testid="opencode-auth-panel-read-only">
          OPENCODE_AUTH_CONTENT is set on this runtime, so credentials come from that variable and
          cannot be changed here. Edit it in Settings → Runtimes → Env.
        </p>
      ) : row === null ? (
        <p className="mt-2 text-13 text-[var(--t2)]">
          The runtime does not list a provider called {provider}. Check the model id, or manage
          credentials from Settings → Runtimes → OpenCode Auth.
        </p>
      ) : (
        <div className="mt-2 space-y-2">
          {blocked ? <BlockedNotice blocked={blocked} /> : null}
          {login ? (
            <LoginInFlightNotice
              login={login}
              runtimeId={runtimeId}
              onCancelled={async () => {
                setCancelGeneration((current) => current + 1);
                await providers.refetch();
              }}
            />
          ) : null}
          <ConnectForm
            row={row}
            runtimeId={runtimeId}
            sealingAccountId={sealingAccountId}
            resume={login?.provider === row.id ? login : null}
            cancelGeneration={cancelGeneration}
            onBlocked={setBlocked}
            onChanged={() => {
              setBlocked(null);
              void respawnAfterChange();
            }}
          />
        </div>
      )}
    </div>
  );
}
