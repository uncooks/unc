import type {
  AgentCommandEvidence,
  ClientCommandOutcome,
  CommandOverlayEntry,
  CommandSurface,
} from "@/lib/command-contract";
import { onClientCacheReset } from "@/lib/client-cache/generation";

export interface SliceCommandEvidence {
  taskId: string;
  surface: "question" | "plan" | "result" | "task";
  viewVersion: number;
  /** Time the network read started, captured before calling refetch. */
  refetchStartedAt?: number;
}

export interface ChatCommandEvidence {
  taskId: string;
  eventIds: readonly string[];
  commandIds: readonly string[];
  eventsVisibleAfterId?: string | null;
}

export function chatCommandHasEvidence(
  entry: CommandOverlayEntry,
  evidence: ChatCommandEvidence,
): boolean {
  if (entry.surface !== "chat" && entry.outcome && entry.outcome.settleBy !== "event") return false;
  if (evidence.commandIds.includes(entry.commandId)) return true;
  if (entry.outcome?.settleBy === "event") return false;
  if (entry.surface !== "chat") return false;
  const eventId = entry.outcome?.eventId;
  return (
    eventId !== undefined &&
    (evidence.eventIds.includes(eventId) ||
      (evidence.eventsVisibleAfterId != null && eventId <= evidence.eventsVisibleAfterId))
  );
}

/** Retains surface evidence across outcome/frame ordering and ignores older slices. */
export class CommandOverlayStore {
  private entries = new Map<string, CommandOverlayEntry>();
  private listeners = new Set<() => void>();
  private snapshot: readonly CommandOverlayEntry[] = [];
  private slices = new Map<string, SliceCommandEvidence>();
  private chats = new Map<string, ChatCommandEvidence>();
  private attempts = new Map<string, AgentCommandEvidence>();
  private settlementListeners = new Set<(entry: CommandOverlayEntry, failure?: string) => void>();

  constructor(
    private readonly settled: (entry: CommandOverlayEntry, failure?: string) => void = () => {
      /* Optional settlement callback. */
    },
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  onSettled(listener: (entry: CommandOverlayEntry, failure?: string) => void): () => void {
    this.settlementListeners.add(listener);
    return () => this.settlementListeners.delete(listener);
  }

  getSnapshot = (): readonly CommandOverlayEntry[] => this.snapshot;

  get(commandId: string): CommandOverlayEntry | undefined {
    return this.entries.get(commandId);
  }

  forSurface(surface: CommandSurface, ownerRef: string): readonly CommandOverlayEntry[] {
    return this.snapshot.filter(
      (entry) => entry.surface === surface && entry.ownerRef === ownerRef,
    );
  }

  put(entry: CommandOverlayEntry): void {
    this.entries.set(entry.commandId, entry);
    this.publish();
    this.reconcile(entry.commandId);
  }

  accept(commandId: string, outcome: ClientCommandOutcome, resolvedAt: number): void {
    const entry = this.entries.get(commandId);
    if (!entry) return;
    this.put({ ...entry, state: "accepted", outcome, outcomeResolvedAt: resolvedAt, error: null });
  }

  remove(commandId: string): void {
    if (this.entries.delete(commandId)) this.publish();
  }

  reset(): void {
    this.entries.clear();
    this.slices.clear();
    this.chats.clear();
    this.attempts.clear();
    this.publish();
  }

  observeSlice(evidence: SliceCommandEvidence): void {
    const key = `${evidence.taskId}:${evidence.surface}`;
    const current = this.slices.get(key);
    if (current && current.viewVersion > evidence.viewVersion) return;
    this.slices.set(key, {
      ...evidence,
      refetchStartedAt: Math.max(current?.refetchStartedAt ?? 0, evidence.refetchStartedAt ?? 0),
    });
    this.reconcileAll();
  }

  observeChat(evidence: ChatCommandEvidence): void {
    const current = this.chats.get(evidence.taskId);
    this.chats.set(evidence.taskId, {
      ...evidence,
      eventIds: [...new Set([...(current?.eventIds ?? []), ...evidence.eventIds])],
      commandIds: [...new Set([...(current?.commandIds ?? []), ...evidence.commandIds])],
      eventsVisibleAfterId: [current?.eventsVisibleAfterId, evidence.eventsVisibleAfterId]
        .filter((id): id is string => typeof id === "string")
        .sort()
        .at(-1),
    });
    this.reconcileAll();
  }

  observeAttempt(evidence: AgentCommandEvidence): void {
    this.attempts.set(evidence.attemptId, evidence);
    this.reconcileAll();
  }

  private reconcileAll(): void {
    for (const id of this.entries.keys()) this.reconcile(id);
  }

  private reconcile(commandId: string): void {
    const entry = this.entries.get(commandId);
    if (!entry) return;
    const chat = entry.taskId ? this.chats.get(entry.taskId) : undefined;
    const slice = entry.taskId ? this.slices.get(`${entry.taskId}:${entry.surface}`) : undefined;
    const sliceAfterOutcome =
      slice?.refetchStartedAt !== undefined &&
      entry.outcomeResolvedAt !== undefined &&
      slice.refetchStartedAt > entry.outcomeResolvedAt;
    // A Result decision's event lands before the Result slice shows what it
    // started (`mergePending`, the accepted attempt). The decision stays in
    // flight until a slice read after the outcome, so its controls never fall
    // back to idle in between.
    if (entry.surface === "result" && chat?.commandIds.includes(commandId)) {
      const committed = entry.outcome?.committedVersion ?? null;
      if (
        entry.outcome &&
        (committed !== null ? (slice?.viewVersion ?? -1) >= committed : sliceAfterOutcome)
      )
        this.finish(entry);
      return;
    }
    // A command-tagged event proves admission even before the RPC returns.
    if (
      (entry.surface === "chat" ||
        entry.outcome?.settleBy === "event" ||
        (entry.outcome === null && entry.surface !== "agent")) &&
      chat?.commandIds.includes(commandId)
    ) {
      this.finish(entry);
      return;
    }
    if (entry.state !== "accepted" || !entry.outcome) return;
    const outcome = entry.outcome;
    if (entry.outcome.settleBy === "event") {
      if (chat?.commandIds.includes(commandId)) this.finish(entry);
      return;
    }
    if (entry.surface === "chat") {
      if (
        outcome.eventId &&
        chat &&
        (chat.eventIds.includes(outcome.eventId) ||
          (chat.eventsVisibleAfterId != null && outcome.eventId <= chat.eventsVisibleAfterId))
      )
        this.finish(entry);
      return;
    }
    if (entry.surface === "agent") {
      const attempt = outcome.attemptId ? this.attempts.get(outcome.attemptId) : undefined;
      if (!attempt) return;
      const stop = entry.kind === "stopAgent";
      if (attempt.state === "failed" || (!stop && attempt.state === "dead")) {
        this.finish(entry, attempt.reason ?? "Agent command failed");
      } else if (
        // The started process ran; a later idle park or replacement is not a failure.
        (!stop && attempt.state === "ended") ||
        (stop &&
          attempt.state === "dead" &&
          (!attempt.agentLive || attempt.currentIncarnationId !== attempt.incarnationId)) ||
        (!stop &&
          attempt.state === "live" &&
          attempt.agentLive &&
          attempt.incarnationId !== null &&
          attempt.incarnationId === attempt.currentIncarnationId)
      )
        this.finish(entry);
      return;
    }
    if (!slice) return;
    if (
      outcome.committedVersion !== null
        ? slice.viewVersion >= outcome.committedVersion
        : sliceAfterOutcome
    )
      this.finish(entry);
  }

  private finish(entry: CommandOverlayEntry, failure?: string): void {
    this.remove(entry.commandId);
    this.settled(entry, failure);
    for (const listener of this.settlementListeners) listener(entry, failure);
  }

  private publish(): void {
    this.snapshot = [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const listener of this.listeners) listener();
  }
}

export const commandOverlay = new CommandOverlayStore();
onClientCacheReset(() => {
  commandOverlay.reset();
});
