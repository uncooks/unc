import { BACKGROUND_SWEEP_WATCHDOG_MS, runWithTickWatchdog } from "@/server/lib/tick-watchdog";
import { createTunnelWaiter } from "./tunnel-waiter";
import { pollRuntimeCompletion } from "@/server/runtime/completion-hints";
import { setTimeout as delay } from "node:timers/promises";
import type { WebSocket } from "ws";
import { ReplicaTransport } from "@/server/replica/transport";
import type { PreviewService } from "./host";
import { PreviewRelay } from "./relay";
import {
  PREVIEW_START_MS,
  PreviewState,
  previewRecordSchema,
  samePreview,
  samePreviewSocket,
  type PreviewRecord,
} from "./state";
import type { TunnelHandle, TunnelRegistry } from "./tunnel-registry";
import { retryWhileBusy, type ContentionRetryOptions } from "@/server/db/retry";

/**
 * A viewer registration retries while the ready owner it found is replaced or
 * torn down before the registration lands. That teardown or restart is bounded
 * by one startup attempt, which `ensure` itself waits out.
 */
export const PREVIEW_VIEWER_CONTENTION_RETRY = {
  budgetMs: PREVIEW_START_MS,
  baseDelayMs: 25,
  maxDelayMs: 250,
} as const satisfies ContentionRetryOptions;

/** The owner `ensure` returned changed before the viewer registration landed. */
export class PreviewViewerOwnerChangedError extends Error {
  constructor() {
    super("Preview tunnel changed while opening viewer");
    this.name = "PreviewViewerOwnerChangedError";
  }
}

export interface PreviewCommands {
  start(record: PreviewRecord): Promise<void>;
  stop(record: PreviewRecord): Promise<void>;
}
export class PreviewCoordinator {
  readonly state: PreviewState;
  readonly relay: PreviewRelay;
  private readonly hints = createTunnelWaiter();
  private readonly owned = new Map<string, PreviewRecord>();
  private readonly off: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private sweeping: object | null = null;
  private lastViewerSweep = 0;
  constructor(
    readonly transport: ReplicaTransport,
    readonly registry: TunnelRegistry,
    readonly commands: PreviewCommands,
  ) {
    this.state = new PreviewState(transport);
    this.relay = new PreviewRelay(transport, this.state, registry);
    this.off = transport.handle("preview.tunnel-close", (value) => {
      const owner = previewRecordSchema.parse(value);
      const current = this.owned.get(owner.tunnelId);
      if (current && samePreviewSocket(current, owner)) registry.removeTunnel(owner.tunnelId);
      return Promise.resolve(null);
    });
  }
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.sweep().catch(() => undefined);
    }, 5000);
    this.timer.unref();
  }
  async lookup(agentId: string, service: PreviewService): Promise<TunnelHandle | null> {
    const owner = await this.state.read(agentId, service);
    if (owner?.phase !== "ready") return null;
    const handle = this.relay.handle(owner);
    return handle?.isAlive() ? handle : null;
  }
  async ensure(
    agentId: string,
    service: PreviewService,
    runtimeId: string,
  ): Promise<PreviewRecord> {
    const deadline = Date.now() + PREVIEW_START_MS;
    for (;;) {
      const { record, created } = await this.state.begin(agentId, service, runtimeId);
      if (record.phase === "ready") {
        const handle = this.relay.handle(record);
        if (handle?.isAlive()) return record;
        if (record.replica === this.transport.id) await this.state.remove(record);
        else throw new Error("Preview owner unavailable");
        continue;
      }
      if (record.phase === "stopping") {
        if (Date.now() >= deadline) throw new Error("Preview teardown did not finish in time");
        await delay(100);
        continue;
      }
      const remaining = Math.max(0, record.deadline - (await this.state.now()));
      const localDeadline = Date.now() + remaining;
      const hint = this.hints.register(record.tunnelId, remaining);
      try {
        if (created) {
          try {
            await this.commands.start(record);
          } catch (error) {
            const ready = await this.state.read(agentId, service);
            if (ready?.phase === "ready" && samePreview(ready, record)) return ready;
            await this.state.cancel(record);
            throw error;
          }
        }
        const ready = await pollRuntimeCompletion(
          async () => {
            const current = await this.state.read(agentId, service);
            if (current?.phase === "ready" && samePreview(current, record)) return current;
            if (!current || !samePreview(current, record))
              throw new Error("Preview startup superseded");
            return null;
          },
          hint.settled,
          localDeadline,
        );
        if (ready) return ready;
        await this.state.cancel(record);
        const winner = await this.state.read(agentId, service);
        if (winner?.phase === "ready" && samePreview(winner, record)) return winner;
        throw new Error("Preview tunnel did not connect in time");
      } finally {
        hint.release();
      }
    }
  }
  /** Admission precedes WS upgrade; installation remains private until the ready CAS succeeds. */
  async install(
    admission: PreviewRecord,
    ws: WebSocket,
    beforeReady?: () => Promise<void>,
  ): Promise<boolean> {
    if (
      admission.phase !== "registering" ||
      admission.replica !== this.transport.id ||
      !admission.socketToken
    )
      throw new Error("Invalid preview admission");
    this.registry.registerTunnel(admission.tunnelId, admission.agentId, admission.service, ws, {
      closed: () => {
        this.owned.delete(admission.tunnelId);
        void this.state.disconnected(admission).catch(() => undefined);
      },
    });
    this.owned.set(admission.tunnelId, admission);
    try {
      await beforeReady?.();
      if (!this.registry.getTunnelById(admission.tunnelId)?.isAlive())
        throw new Error("Preview socket closed");
      const ready = await this.state.ready(admission);
      if (!ready) throw new Error("Preview startup superseded");
      this.owned.set(admission.tunnelId, ready);
      this.hints.wake(admission.tunnelId);
      return true;
    } catch {
      this.owned.delete(admission.tunnelId);
      this.registry.removeTunnel(admission.tunnelId);
      await this.state.cancel(admission);
      return false;
    }
  }
  async createViewer(
    agentId: string,
    service: PreviewService,
    runtimeId: string,
    userId: string,
    sessionId: string,
    register?: (add: () => Promise<boolean>) => Promise<boolean>,
  ): Promise<PreviewRecord> {
    return retryWhileBusy(
      async () => {
        const owner = await this.ensure(agentId, service, runtimeId);
        const add = () => this.state.addViewer(owner, userId, sessionId);
        if (await (register ? register(add) : add())) return owner;
        throw new PreviewViewerOwnerChangedError();
      },
      {
        ...PREVIEW_VIEWER_CONTENTION_RETRY,
        isBusy: (error) => error instanceof PreviewViewerOwnerChangedError,
      },
    );
  }
  async closeViewer(
    agentId: string,
    service: PreviewService,
    sessionId: string,
    userId: string,
  ): Promise<void> {
    const teardown = await this.state.closeViewer(agentId, service, sessionId, userId);
    if (teardown) await this.teardown(teardown);
  }
  private async teardown(owner: PreviewRecord): Promise<void> {
    try {
      if (owner.replica === this.transport.id) this.registry.removeTunnel(owner.tunnelId);
      else if (owner.replica)
        await this.transport.request(
          owner.replica,
          "preview.tunnel-close",
          owner,
          Date.now() + 5000,
        );
      const current = await this.state.read(owner.agentId, owner.service);
      if (current?.phase === "stopping" && samePreviewSocket(current, owner))
        await this.commands.stop(current);
    } finally {
      await this.state.remove(owner);
    }
  }
  /** Execution teardown closes only the captured socket owner, without a dashboard stop. */
  async remove(owner: PreviewRecord): Promise<void> {
    await this.state.remove(owner);
    if (owner.replica === this.transport.id) this.registry.removeTunnel(owner.tunnelId);
    else if (owner.replica)
      await this.transport.request(owner.replica, "preview.tunnel-close", owner, Date.now() + 5000);
  }
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    const thisRun = {};
    this.sweeping = thisRun;
    try {
      await runWithTickWatchdog(
        { name: "preview sweep", deadlineMs: BACKGROUND_SWEEP_WATCHDOG_MS },
        async (signal) => {
          const isAborted = () => signal.aborted;
          for (const owner of this.owned.values()) {
            if (isAborted()) return;
            if (owner.phase !== "ready") continue;
            let refreshed = false;
            try {
              refreshed = await this.state.refresh(owner);
            } catch {
              /* Fail closed on lost ownership. */
            }
            if (isAborted()) return;
            if (!refreshed) this.registry.removeTunnel(owner.tunnelId);
          }
          if (isAborted()) return;
          await this.relay.sweep(signal);
          if (isAborted()) return;
          if (Date.now() - this.lastViewerSweep >= 30_000) {
            this.lastViewerSweep = Date.now();
            for (const record of await this.state.records()) {
              if (isAborted()) return;
              if (record.phase !== "ready") continue;
              const teardown = await this.state.closeViewer(record.agentId, record.service);
              if (isAborted()) return;
              if (teardown) await this.teardown(teardown);
            }
          }
        },
      );
    } finally {
      if (this.sweeping === thisRun) this.sweeping = null;
    }
  }
  async close(): Promise<void> {
    clearInterval(this.timer);
    this.hints.clear();
    this.off();
    this.relay.close();
    for (const owner of this.owned.values()) {
      this.registry.removeTunnel(owner.tunnelId);
      await this.state.disconnected(owner).catch(() => undefined);
    }
    this.owned.clear();
  }
}
