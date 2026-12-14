import type { BrowserCommandKind, CommandOutcome } from "@/lib/browser-command";
import type { JsonObject } from "@/lib/json-value";

export type CommandSurface = "chat" | "question" | "plan" | "result" | "agent" | "task";
export type CommandState = "queued" | "sending" | "accepted" | "refused" | "unknown";

export type ClientCommandOutcome = CommandOutcome;

export interface CommandRow {
  commandId: string;
  userId: string;
  authGeneration: number;
  kind: BrowserCommandKind;
  taskId?: string;
  projectId?: string;
  /** Persisted ordering scope shared by commands for one task. */
  queueKey?: string;
  ownerRef: string;
  payload: JsonObject;
  preparation?: JsonObject;
  /** Browser-only source snapshot, excluded from the request hash and transport. */
  draft?: JsonObject;
  requestHash: string;
  createdAt: number;
  state: CommandState;
  attempts: number;
  nextAttemptAt?: number;
  hadUnknownAttempt?: boolean;
  outcome: ClientCommandOutcome | null;
  error: string | null;
  surface: CommandSurface;
  label: string;
}

export interface CommandOverlayEntry extends CommandRow {
  outcomeResolvedAt?: number;
}

export interface CommandFailure {
  message: string;
  refused: boolean;
  recovering?: boolean;
  /** A refusal the user retries once its cause is fixed, shown as a warning. */
  warning?: boolean;
}

export interface AgentCommandEvidence {
  attemptId: string;
  state: "pending" | "converted" | "live" | "ended" | "failed" | "dead";
  incarnationId: string | null;
  currentIncarnationId: string | null;
  agentLive: boolean;
  reason?: string;
}
