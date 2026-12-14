"use client";

import { AlertTriangle } from "lucide-react";
import { trpc } from "@/components/providers";
import { ClaudeAuthBody } from "@/components/claude-auth-body";
import { CodexAuthBody } from "@/components/codex-auth-body";
import { OpencodeAuthBody, opencodeAuthPanelPhase } from "@/components/opencode-auth-body";
import { agentSupportsTerminal } from "@/lib/agent-session-action";
import type { AgentActionsAgent } from "@/components/agent-actions-menu";
import type { CodexAuthState } from "@/lib/codex-auth-events";
import type { LatestErrorSnapshot } from "@/lib/working-activity-from-ui-events";

export function isAgentAuthFailure(state: string | null, error: LatestErrorSnapshot | null) {
  return state === "errored" && error?.detail === "auth_failure";
}

export function AuthRecoverySteps({
  adapter,
  provider,
}: {
  adapter: "codex" | "opencode";
  provider: string | null;
}) {
  return (
    <>
      <p className="mt-3 text-13 font-medium text-t1">What to do next</p>
      <ol className="mt-2 list-decimal space-y-1 pl-5 text-13 text-t2">
        {adapter === "codex" ? (
          <>
            <li>Sign in with a device code, or update the API key.</li>
            <li>Finish sign-in, then restart this agent.</li>
          </>
        ) : (
          <>
            <li>Stop this agent before changing credentials.</li>
            <li>Connect {provider ?? "the provider"} with an API key or OAuth.</li>
            <li>The agent restarts automatically after sign-in.</li>
          </>
        )}
      </ol>
    </>
  );
}

/** One recovery surface for the agent described by the chat's status line. */
export function AgentAuthPanel({
  projectId,
  taskId,
  agent,
  errorDetail,
  authState,
  onOpenTerminal,
}: {
  projectId: string;
  taskId: string;
  agent: AgentActionsAgent & { agentConfig: { model: string } };
  errorDetail: LatestErrorSnapshot | null;
  authState: CodexAuthState;
  onOpenTerminal: (agentId: number) => void;
}) {
  const adapter = agent.agentConfig.type;
  const availability = trpc.runtime.agentAuthAvailability.useQuery({
    projectId,
    taskId,
    agentId: agent.id,
  });
  const provider = agent.agentConfig.model.includes("/")
    ? (agent.agentConfig.model.split("/")[0] ?? null)
    : null;
  const label = { claude: "Claude", codex: "Codex", opencode: "OpenCode" }[adapter];
  const fallback =
    adapter === "claude"
      ? "Claude Code isn’t signed in on this runtime."
      : adapter === "codex"
        ? "Codex isn’t authenticated on this runtime."
        : provider
          ? `No usable credential for ${provider}`
          : "opencode authentication required";
  const message = errorDetail?.providerMessage?.trim();
  const cause = message?.length ? message : fallback;
  const runtimeId = availability.data?.runtimeId ?? null;
  const cannotManage = runtimeId !== null && availability.data?.canManage === false;
  const canManage = runtimeId !== null && availability.data?.canManage === true;
  const assigneeName = availability.data?.assigneeName?.trim();
  const signInContact =
    availability.data?.runtimeKind === "dedicated"
      ? `an account admin or ${assigneeName ? `${assigneeName} (the runtime's assignee)` : "the runtime's assignee"}`
      : "an account admin";
  const opencodePhase = opencodeAuthPanelPhase({
    canManage,
    runtimeId,
    hasProcess: agent.hasProcess,
    supportsOpencodeAuth: availability.data?.supportsOpencodeAuth === true,
  });
  return (
    <div
      className="mt-3 max-w-[min(100%,42rem)] rounded-[var(--radius-8)] border border-[var(--tone-error)]/30 bg-[var(--tone-error)]/5 p-3"
      data-testid="agent-auth-panel"
    >
      <p className="flex items-center gap-2 text-14 font-medium text-t1">
        <AlertTriangle className="size-4 shrink-0" />
        {label} sign-in required
      </p>
      <p className="mt-1 text-13 break-words whitespace-pre-wrap text-t2">{cause}</p>
      {agent.executionPaused ? (
        <p className="mt-3 text-13 text-t2">Resume the task before restarting this agent.</p>
      ) : adapter === "claude" ? (
        <ClaudeAuthBody
          projectId={projectId}
          taskId={taskId}
          agentId={agent.id}
          hasTerminal={
            agentSupportsTerminal(adapter) && agent.hasProcess && agent.runtimeId !== null
          }
          onOpenTerminal={() => {
            onOpenTerminal(agent.id);
          }}
          runtimeId={runtimeId}
          sealingAccountId={availability.data?.sealingAccountId ?? null}
          envEditable={!availability.error && canManage && availability.data?.envEditable === true}
        />
      ) : (
        <>
          <AuthRecoverySteps adapter={adapter} provider={provider} />
          {availability.error ? (
            <p className="mt-3 text-13 text-[var(--tone-error)]">{availability.error.message}</p>
          ) : cannotManage ? (
            <p className="mt-3 text-13 font-medium text-t2">{`Ask ${signInContact} to sign in.`}</p>
          ) : canManage ? (
            adapter === "codex" ? (
              <CodexAuthBody
                projectId={projectId}
                taskId={taskId}
                agentId={agent.id}
                runtimeId={runtimeId}
                sealingAccountId={availability.data?.sealingAccountId ?? null}
                authState={authState}
                envEditable={availability.data?.envEditable === true}
              />
            ) : opencodePhase !== "hidden" ? (
              <OpencodeAuthBody
                projectId={projectId}
                taskId={taskId}
                agentId={agent.id}
                runtimeId={runtimeId}
                sealingAccountId={availability.data?.sealingAccountId ?? null}
                model={agent.agentConfig.model}
                hasProcess={agent.hasProcess}
              />
            ) : null
          ) : null}
        </>
      )}
    </div>
  );
}
