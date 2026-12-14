"use client";

import { useTaskDetailReadiness } from "@/hooks/use-task-detail-readiness";

import { useState } from "react";
import { Download, MoreHorizontal, Play, Shrink, Square, TerminalSquare, Zap } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PendingIcon } from "@/components/ui/pending-icon";
import { PtyTerminalDialog } from "@/components/pty-terminal-dialog";
import { trpc } from "@/components/providers";
import { agentSupportsTerminal } from "@/lib/agent-session-action";
import type { RuntimeAdapterType } from "@/lib/adapter-types";
import type { AgentState } from "@/server/db/schema";
import type { AgentDisplayState } from "@/lib/status-tone";
import type { PtyOutputCallback } from "@/hooks/use-task-ui-events";
import { serializeUiWsMessage } from "@/lib/ui-event-wire";
import { cn } from "@/lib/utils";
import { useDiscardUnknownStart, useTaskCommand } from "@/hooks/use-task-command";

/**
 * The parts of an agent row this menu reads. Deliberately structural rather
 * than the `task.listAgents` row type: the chat views and the sidebar reach
 * their agent through different queries.
 */
export interface AgentActionsAgent {
  id: number;
  state: AgentState;
  hasProcess: boolean;
  executionPaused?: boolean;
  runtimeId: string | null;
  agentConfig: { type: RuntimeAdapterType };
}

export interface AgentActionsMenuProps {
  agent: AgentActionsAgent;
  projectId: string;
  taskId: string;
  /** Whether the agent's runtime currently holds an open socket. */
  runtimeConnected: boolean;
  /**
   * The state the CALLING SURFACE is showing, when it is fresher than the row's
   * stored `state`. The chat status line derives its label from the live UI
   * event stream, so gating Interrupt on `agent.state` would let the menu
   * contradict the word sitting next to it. Only the working/not-working
   * decision uses this — whether a process exists at all stays row truth.
   */
  displayState?: AgentDisplayState | null;
  /** Send a raw JSON string on the shared UI WebSocket (terminal + interrupt). */
  wsSend: (data: string) => void;
  setOnPtyOutput: (cb: PtyOutputCallback | null) => void;
  className?: string;
  onOpenTerminal?: (agentId: number) => void;
}

const WORKING_STATES = new Set<string>(["working", "starting", "dreaming"]);

export interface AgentMenuGateInput {
  state: string;
  displayState?: AgentDisplayState | null;
  hasProcess: boolean;
  executionPaused?: boolean;
  runtimeId: string | null;
  runtimeConnected: boolean;
}

export interface AgentMenuGates {
  /** A process exists to attach to. */
  hasLiveProcess: boolean;
  /** A process exists AND is reachable and commandable. */
  live: boolean;
  canStart: boolean;
  canStop: boolean;
  canInterrupt: boolean;
}

/**
 * Which actions the `⋯` menu offers, as a pure function of the row.
 *
 * Two different bars, deliberately. Attaching to a PTY only needs a process to
 * exist — an `errored` agent still has one to inspect, and its runtime need not
 * be in THIS org's connected list. Commanding the agent (compaction) does need
 * a reachable, non-errored one. Export sits under neither bar: it is served
 * from the DB and always yields a ZIP, so it is ungated entirely.
 *
 * Stop and Interrupt are the pair that matter for a row nothing is running
 * behind — a `working` row with no process, left by a stop whose process is
 * already gone. Interrupt needs a process (without one the runtime answers
 * `unknown agent`), so it is gated on one. Stop is the way OUT and is offered
 * for any row the control plane still believes is live, process or not,
 * disconnected runtime or not: the server writes the row down first and only
 * sends a command when there is something to send.
 */
export function agentMenuGates(input: AgentMenuGateInput): AgentMenuGates {
  const hasLiveProcess = input.hasProcess && input.runtimeId != null && input.state !== "unknown";
  const terminal = input.state === "unknown" || input.state === "errored";
  return {
    hasLiveProcess,
    live:
      !input.executionPaused &&
      hasLiveProcess &&
      input.state !== "errored" &&
      input.runtimeConnected,
    canStart: !input.executionPaused && terminal,
    canStop: !input.executionPaused && !terminal,
    canInterrupt:
      !input.executionPaused &&
      WORKING_STATES.has(input.displayState ?? input.state) &&
      hasLiveProcess,
  };
}

/**
 * Every per-agent action behind one `⋯` trigger, shared by the chat status line
 * and the right sidebar's agent rows.
 *
 * It owns confirmation dialogs and a standalone terminal, or delegates the
 * terminal to the chat’s shared controller. The dev-server and Playwright
 * chips deliberately stay OUTSIDE it: those only exist when the agent has one
 * running, so they carry a presence signal a menu item would hide.
 */
export function AgentActionsMenu({
  agent,
  projectId,
  taskId,
  runtimeConnected,
  displayState,
  wsSend,
  setOnPtyOutput,
  className,
  onOpenTerminal,
}: AgentActionsMenuProps) {
  const readiness = useTaskDetailReadiness(projectId, taskId);
  const [menuOpen, setMenuOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [interruptOpen, setInterruptOpen] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [stoppingFromDialog, setStoppingFromDialog] = useState(false);

  const compactAgent = trpc.task.compactAgent.useMutation({
    onSuccess: ({ status }) => {
      toast.success(
        status === "queued"
          ? "Compaction queued — it runs when the current turn ends"
          : "Compacting the conversation",
      );
    },
    onError: (error) => {
      toast.error(error.message || "Could not compact the conversation");
    },
  });
  const downloadSession = trpc.task.exportAgentSession.useMutation({
    onSuccess: ({ url, filename }) => {
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setMenuOpen(false);
    },
    onError: (error) => {
      toast.error(error.message || "Could not export the session");
    },
  });
  const command = useTaskCommand(projectId, taskId, "agent", `agent:${String(agent.id)}`);
  const discardUnknownStart = useDiscardUnknownStart(taskId);
  const respawnAgent = {
    isPending: command.entries.some((entry) => entry.kind === "respawnAgent"),
  };
  const stopAgent = { isPending: command.entries.some((entry) => entry.kind === "stopAgent") };

  const { hasLiveProcess, live, canStart, canStop, canInterrupt } = agentMenuGates({
    state: agent.state,
    executionPaused: agent.executionPaused,
    displayState,
    hasProcess: agent.hasProcess,
    runtimeId: agent.runtimeId,
    runtimeConnected,
  });
  const canOpenTerminal = hasLiveProcess && agentSupportsTerminal(agent.agentConfig.type);
  // Deliberately NOT `downloadSession.isPending`. Export can block for up to
  // ~2min (the runtime zips a possibly-large transcript and uploads it);
  // swapping the whole `⋯` trigger for a spinner would blank every other action
  // for that long. Export reports progress on its own row instead.

  // An agent resting on an offline runtime has nothing to start or export, so
  // it gets no menu at all.
  if (displayState === "offline") return null;

  return (
    <>
      {command.entries.some((entry) => entry.hadUnknownAttempt) ? (
        <button
          type="button"
          className="iconbtn"
          aria-label="Stop retrying agent action"
          onClick={() => {
            for (const entry of command.entries) command.discard(entry.commandId);
          }}
        >
          ×
        </button>
      ) : null}
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger
          disabled={!readiness.canControlAgents}
          className={cn("iconbtn size-5", className)}
          aria-label="Agent actions"
        >
          <MoreHorizontal className="size-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {canOpenTerminal && (
            // `closeOnClick={false}` + a deferred open: the menu's own close
            // animation would otherwise steal focus back from the dialog.
            <DropdownMenuItem
              closeOnClick={false}
              onClick={() => {
                setTimeout(() => {
                  if (onOpenTerminal) onOpenTerminal(agent.id);
                  else setTerminalOpen(true);
                }, 0);
              }}
            >
              <TerminalSquare />
              Open terminal
            </DropdownMenuItem>
          )}
          {/*
            Ungated on purpose: the server always produces a ZIP — an
            events-only one when the runtime is gone — so a finished or crashed
            agent is exactly the case worth exporting. `closeOnClick={false}`
            because the export can block for ~2min, and a closed menu has
            nowhere to report that.
          */}
          <DropdownMenuItem
            closeOnClick={false}
            disabled={downloadSession.isPending}
            onClick={() => {
              downloadSession.mutate({ projectId, taskId, agentId: agent.id });
            }}
          >
            <PendingIcon pending={downloadSession.isPending} icon={Download} />
            Download session
          </DropdownMenuItem>
          {live && (
            <DropdownMenuItem
              closeOnClick={false}
              disabled={!readiness.canControlAgents || compactAgent.isPending}
              onClick={() => {
                if (agent.executionPaused || !readiness.canControlAgents) return;
                compactAgent.mutate({ projectId, taskId, agentId: agent.id });
              }}
            >
              <PendingIcon pending={compactAgent.isPending} icon={Shrink} />
              Compact
            </DropdownMenuItem>
          )}
          {canStart && (
            <DropdownMenuItem
              disabled={!readiness.canControlAgents || respawnAgent.isPending}
              onClick={() => {
                if (agent.executionPaused || !readiness.canControlAgents || command.pending) return;
                void command.enqueue(
                  "respawnAgent",
                  { projectId, taskId, agentId: agent.id },
                  "Starting…",
                );
              }}
            >
              <PendingIcon pending={respawnAgent.isPending} icon={Play} />
              Start agent
            </DropdownMenuItem>
          )}
          {canInterrupt && (
            <DropdownMenuItem
              variant="destructive"
              closeOnClick={false}
              onClick={() => {
                setTimeout(() => {
                  setInterruptOpen(true);
                }, 0);
              }}
            >
              <Zap />
              Interrupt
            </DropdownMenuItem>
          )}
          {canStop && (
            <DropdownMenuItem
              variant="destructive"
              closeOnClick={false}
              onClick={() => {
                setTimeout(() => {
                  setStopOpen(true);
                }, 0);
              }}
            >
              <PendingIcon pending={stopAgent.isPending || stoppingFromDialog} icon={Square} />
              Stop agent
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      {canOpenTerminal && !onOpenTerminal && (
        <PtyTerminalDialog
          wsSend={wsSend}
          setOnPtyOutput={setOnPtyOutput}
          agentId={agent.id}
          open={terminalOpen}
          onOpenChange={setTerminalOpen}
        />
      )}

      <AlertDialog open={interruptOpen} onOpenChange={setInterruptOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Interrupt agent?</AlertDialogTitle>
            <AlertDialogDescription>
              This sends Ctrl-C to the agent process. The agent may lose its current progress.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={
                agent.executionPaused === true || !readiness.canControlAgents || command.pending
              }
              onClick={() => {
                if (agent.executionPaused || !readiness.canControlAgents) return;
                wsSend(serializeUiWsMessage({ type: "interruptAgent", agentId: String(agent.id) }));
                setInterruptOpen(false);
              }}
            >
              Interrupt
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={stopOpen} onOpenChange={setStopOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Stop this agent?</AlertDialogTitle>
            <AlertDialogDescription>
              The agent will be immediately terminated. The task continues, and you can restart the
              agent from this same menu.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={
                agent.executionPaused === true ||
                !readiness.canControlAgents ||
                stopAgent.isPending ||
                stoppingFromDialog
              }
              onClick={() => {
                if (agent.executionPaused || !readiness.canControlAgents || command.pending) return;
                if (stoppingFromDialog) return;
                setStoppingFromDialog(true);
                // Stopping ends a start that may never have landed; its retries
                // would otherwise hold the stop in the task's queue.
                discardUnknownStart();
                void command
                  .enqueueAndWait(
                    "stopAgent",
                    { projectId, taskId, agentId: agent.id },
                    "Stopping…",
                  )
                  .then(
                    () => {
                      setStopOpen(false);
                    },
                    () => {
                      /* The command overlay reports settlement failures. */
                    },
                  )
                  .finally(() => {
                    setStoppingFromDialog(false);
                  });
              }}
            >
              <PendingIcon pending={stopAgent.isPending || stoppingFromDialog} icon={Square} />
              Stop agent
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
