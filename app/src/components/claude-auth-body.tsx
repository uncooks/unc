"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Play } from "lucide-react";
import { useState } from "react";

import { useEventCallback } from "@/hooks/use-event-callback";
import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { errorText } from "@/lib/error-text";
import { toast } from "sonner";
import { CommandRetryControl } from "@/components/command-retry-control";
import {
  RuntimeApiKeyFields,
  useRuntimeApiKeyRecovery,
} from "@/components/runtime-api-key-recovery";
import { CommandConfirmationEnded, useTaskCommand } from "@/hooks/use-task-command";

/**
 * How to sign Claude Code in on a runtime. The runtime seeds Claude's global
 * config so no first-run screen appears, so an unauthenticated Claude reaches
 * its prompt and answers every message with `Not logged in · Please run
 * /login`, which arrives here as `auth_failure`. The login lives in the
 * runtime's shared Claude config dir, so one `/login` covers every Claude
 * agent on that runtime.
 */
export function ClaudeAuthInstructions({ hasTerminal = true }: { hasTerminal?: boolean }) {
  return (
    <ol className="mt-2 list-decimal space-y-1 pl-5 text-13 text-[var(--t2)]">
      <li>
        {hasTerminal
          ? "Open the agent terminal (⋯ → Open terminal)"
          : "Start the agent, then open its terminal"}
      </li>
      <li>
        Type <code className="font-mono text-[var(--t1)]">/login</code>, press Enter and finish the
        sign-in there. The login is saved for every Claude agent on this runtime.
      </li>
      <li>Restart the agent.</li>
    </ol>
  );
}

/**
 * Inline task-chat recovery for a Claude agent whose runtime has no Claude
 * login: terminal `/login`, or, for runtime environment editors, an Anthropic
 * API key written to the runtime's `ANTHROPIC_API_KEY`.
 */
export function ClaudeAuthBody({
  projectId,
  taskId,
  agentId,
  hasTerminal,
  onOpenTerminal,
  runtimeId,
  sealingAccountId,
  envEditable,
}: {
  projectId: string;
  taskId: string;
  agentId: number;
  hasTerminal: boolean;
  onOpenTerminal: () => void;
  runtimeId: string | null;
  sealingAccountId: string | null;
  envEditable: boolean;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const command = useTaskCommand(projectId, taskId, "agent", `agent:${String(agentId)}`);
  const key = useRuntimeApiKeyRecovery({
    runtimeId,
    sealingAccountId,
    envName: "ANTHROPIC_API_KEY",
  });
  // A saved key until a flagged Start is accepted: a skipped or refused
  // restart leaves the next Restart as the recovery.
  const [savedKey, setSavedKey] = useState<"key_saved" | null>(null);
  const busy = key.pending || command.pending;
  const blocked = busy || !readiness.canControlAgents;

  // Reads the latest render after an awaited key write, so a lost readiness or a
  // command started meanwhile skips the restart instead of racing it. A restart
  // after a key save resumes the turn that failed signed out.
  const respawn = useEventCallback(async (apiKeyRecovery: boolean) => {
    if (!readiness.canControlAgents || command.pending) return false;
    await command.enqueueAndWait(
      "respawnAgent",
      apiKeyRecovery
        ? { projectId, taskId, agentId, apiKeyRecovery: true }
        : { projectId, taskId, agentId },
      "Starting…",
    );
    return true;
  });

  async function restartAgent() {
    if (blocked) return;
    try {
      if (await respawn(savedKey === "key_saved")) {
        setSavedKey(null);
        toast.success("Claude agent restarted");
      }
    } catch (error) {
      if (error instanceof CommandConfirmationEnded) return;
      toast.error(errorText(error, "Could not restart the Claude agent"));
    }
  }

  async function recoverWithApiKey() {
    if (blocked) return;
    try {
      const written = await key.submit(async () => {
        setSavedKey("key_saved");
        const restarted = await respawn(true);
        if (restarted) setSavedKey(null);
        return restarted;
      });
      if (!written) return;
      if (written.result) toast.success("Anthropic API key saved and agent restarted");
      else toast.info("Anthropic API key saved. Restart the agent to use it.");
    } catch (error) {
      if (error instanceof CommandConfirmationEnded) return;
      toast.error(errorText(error, "Could not update Claude authentication"));
    }
  }

  return (
    <>
      <CommandRetryControl entries={command.entries} discard={command.discard} />
      <p className="mt-3 text-13 font-medium text-t1">What to do next</p>
      <ClaudeAuthInstructions hasTerminal={hasTerminal} />
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn-ghost disabled:pointer-events-none disabled:opacity-40"
          disabled={!hasTerminal || blocked}
          onClick={() => {
            if (!blocked) onOpenTerminal();
          }}
        >
          Open terminal
        </button>
        <button
          type="button"
          className="btn btn-primary disabled:pointer-events-none disabled:opacity-40"
          disabled={blocked}
          onClick={() => void restartAgent()}
        >
          <PendingIcon pending={command.pending} icon={Play} className="size-3.5" />
          {hasTerminal ? "Restart agent" : "Start agent"}
        </button>
      </div>
      {envEditable && runtimeId ? (
        <RuntimeApiKeyFields
          provider="Anthropic"
          value={key.apiKey}
          onChange={key.setApiKey}
          disabled={busy}
          submitDisabled={!readiness.canControlAgents}
          pending={key.pending}
          onSubmit={() => void recoverWithApiKey()}
        />
      ) : null}
    </>
  );
}
