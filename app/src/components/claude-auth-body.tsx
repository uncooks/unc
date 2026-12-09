"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Play } from "lucide-react";

import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";
import { errorText } from "@/lib/error-text";
import { toast } from "sonner";
import { CommandRetryControl } from "@/components/command-retry-control";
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

/** Inline task-chat recovery for a Claude agent whose runtime has no Claude login. */
export function ClaudeAuthBody({
  projectId,
  taskId,
  agentId,
  hasTerminal,
  onOpenTerminal,
}: {
  projectId: string;
  taskId: string;
  agentId: number;
  hasTerminal: boolean;
  onOpenTerminal: () => void;
}) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const command = useTaskCommand(projectId, taskId, "agent", `agent:${String(agentId)}`);

  async function restartAgent() {
    if (!readiness.canControlAgents || command.pending) return;
    try {
      await command.enqueueAndWait("respawnAgent", { projectId, taskId, agentId }, "Starting…");
      toast.success("Claude agent restarted");
    } catch (error) {
      if (error instanceof CommandConfirmationEnded) return;
      toast.error(errorText(error, "Could not restart the Claude agent"));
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
          disabled={!hasTerminal || !readiness.canControlAgents || command.pending}
          onClick={onOpenTerminal}
        >
          Open terminal
        </button>
        <button
          type="button"
          className="btn btn-primary disabled:pointer-events-none disabled:opacity-40"
          disabled={!readiness.canControlAgents || command.pending}
          onClick={() => void restartAgent()}
        >
          <PendingIcon pending={command.pending} icon={Play} className="size-3.5" />
          {hasTerminal ? "Restart agent" : "Start agent"}
        </button>
      </div>
    </>
  );
}
