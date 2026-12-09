import type http from "node:http";
import { getDb } from "@/server/db/client";
import {
  localRuntimeSessionAuthorities,
  rejectPendingCommandsForRuntime,
  closeRuntimeWss,
} from "@/server/runtime/connection";
import { closeRuntimeSession } from "@/server/runtime/signals";
import {
  configuredTelemetryFlushBudgetMs,
  exitAfterFlush,
  releaseEarlyTerminationFlush,
  telemetryFlushBudgetMs,
} from "@/server/tracing/flush";
import { closeUiWss } from "@/server/ui/connection";
import { closeUserWss } from "@/server/ui/user-connection";
import { broadcastNoticesToAllSockets } from "@/server/ui/user-hub";
import { listInstanceNoticesFor, raiseInstanceNotice } from "@/server/notices/instance";
import type { ReplicaTransport } from "@/server/replica/transport";

const SHUTDOWN_CLEANUP_RESERVE_FRACTION = 0.2;

let shuttingDown = false;

/** Reset idempotency guard — test use only. */
export function resetShutdownStateForTests(): void {
  shuttingDown = false;
}

/**
 * Tell every connected browser the server is going down. Synchronous and
 * DB-free, so it lands before `closeUserWss` whatever state the pool is in. The
 * client keeps the notice through the downtime, and the new process's connect
 * frame does not carry it, so it clears on reconnect.
 */
function announceRestart(): void {
  raiseInstanceNotice({
    id: "restart",
    kind: "serverRestarting",
    level: "info",
    message:
      "The server is restarting, we'll be back in a minute or two. Agents' progress is unaffected.",
    fingerprint: "restart",
    dismissible: false,
    progress: "indeterminate",
  });
  try {
    broadcastNoticesToAllSockets(listInstanceNoticesFor, new Date());
  } catch (err) {
    console.error("[shutdown] restart notice broadcast failed:", err);
  }
}

export interface ShutdownPhases {
  /** Drains in-process work; raced against the worker drain deadline. */
  onShutdown?: () => void | Promise<void>;
  /** Shares the remaining drain deadline; runs before pending runtime ACKs are rejected. */
  beforeRuntimeCleanup?: () => void | Promise<void>;
  /** Runs once HTTP has drained, inside the grace deadline. */
  afterHttpDrain?: () => void | Promise<void>;
}

export interface ControlPlaneShutdownDeps {
  uiMembershipInvalidations: { stop(): void };
  scheduler: { stop(): Promise<void> };
  closePreviewViewers(): void;
  previews: { close(): Promise<void> };
  runtimeReplicas: { close(): Promise<void> };
  browserPublications: { close(): Promise<void> };
  transport: ReplicaTransport;
}

/**
 * The custom server's phases. Relay handlers unregister early, but requests
 * already admitted keep running: the socket owner settles them while its
 * runtime ACK path is still open, and the transport stays up until HTTP has
 * drained, so a request this replica relayed can still receive its reply.
 */
export function controlPlaneShutdown(deps: ControlPlaneShutdownDeps): ShutdownPhases {
  return {
    async onShutdown() {
      deps.uiMembershipInvalidations.stop();
      await deps.scheduler.stop();
      deps.closePreviewViewers();
      await deps.previews.close();
      await deps.runtimeReplicas.close();
      await deps.browserPublications.close();
    },
    beforeRuntimeCleanup: () => deps.transport.settleInbound(),
    async afterHttpDrain() {
      await deps.transport.drain();
      await deps.transport.close();
    },
  };
}

/**
 * Perform a fast-flush graceful shutdown:
 * 0. Push the restart notice and drain scheduler workers within the drain deadline,
 *    then let `beforeRuntimeCleanup` settle admitted relay work within what remains.
 * 1. Reject in-flight command ACKs and close the session of every runtime
 *    socket this process holds, fenced by that session.
 * 2. Close all three WebSocketServer instances.
 * 3. Drain in-flight HTTP requests, then run `afterHttpDrain`.
 * 4. Flush telemetry and exit.
 *
 * Steps 0-3 share `SHUTDOWN_GRACE_MS` (default 10 s) minus the telemetry flush
 * slice, so the whole shutdown, flush included, ends within the grace period.
 */
export async function shutdownGracefully(
  server: http.Server,
  phases: ShutdownPhases = {},
): Promise<void> {
  if (shuttingDown) {
    console.log("[shutdown] shutdown already in progress");
    return;
  }
  shuttingDown = true;

  console.log("[shutdown] graceful shutdown initiated");

  // Start HTTP drain in the background.
  const httpDone = new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });

  const graceMs = Number(process.env.SHUTDOWN_GRACE_MS ?? 10_000);
  const flushMs = telemetryFlushBudgetMs(graceMs);
  const pipelineMs = graceMs - flushMs;
  const drainMs = pipelineMs * (1 - SHUTDOWN_CLEANUP_RESERVE_FRACTION);
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    // The final deadline covers draining, runtime cleanup, WSS close and HTTP drain.
    const graceFired = new Promise<void>((resolve) => {
      graceTimer = setTimeout(() => {
        console.log("[shutdown] grace period elapsed; proceeding with exit");
        resolve();
      }, pipelineMs);
      graceTimer.unref();
    });
    const drainDeadline = new Promise<void>((resolve) => {
      drainTimer = setTimeout(() => {
        console.log("[shutdown] worker drain deadline elapsed; starting cleanup");
        resolve();
      }, drainMs);
      drainTimer.unref();
    });

    announceRestart();
    // Reserve part of the grace period for asynchronous runtime disconnect commits.
    await Promise.race([Promise.resolve().then(() => phases.onShutdown?.()), drainDeadline]);
    await Promise.race([
      Promise.resolve().then(() => phases.beforeRuntimeCleanup?.()),
      drainDeadline,
    ]);
    clearTimeout(drainTimer);

    await Promise.race([
      (async () => {
        // Close this process's runtime sessions: reject pending ACKs and clear
        // each row under its own session, so a takeover since is left alone.
        await Promise.all(
          localRuntimeSessionAuthorities().map(async ({ runtimeId, authority }) => {
            rejectPendingCommandsForRuntime(runtimeId);
            await closeRuntimeSession(getDb(), runtimeId, authority);
          }),
        );
        // Close all WebSocket servers.
        await Promise.all([closeRuntimeWss(), closeUiWss(), closeUserWss()]);
        // Wait for HTTP drain.
        await httpDone;
        await phases.afterHttpDrain?.();
      })(),
      graceFired,
    ]);

    console.log("[shutdown] shutdown complete");
    clearTimeout(graceTimer);
    await exitAfterFlush(0, flushMs);
  } catch (err) {
    console.error("[shutdown] error during shutdown:", err);
    clearTimeout(graceTimer);
    await exitAfterFlush(1, flushMs);
  } finally {
    clearTimeout(drainTimer);
    clearTimeout(graceTimer);
  }
}

/**
 * Wire SIGTERM and SIGINT handlers on the given HTTP server.
 * Call once after `server.listen()`.
 *
 * `phases.onShutdown` drains scheduler workers before runtime sockets close.
 */
export function installShutdownHandlers(server: http.Server, phases: ShutdownPhases = {}): void {
  // The single handover point: from here these handlers own termination.
  releaseEarlyTerminationFlush();
  let requested = false;
  const handler = (signal: string) => {
    if (requested) return;
    requested = true;
    console.log(`[shutdown] received ${signal}`);
    void shutdownGracefully(server, phases).catch(async (error: Error) => {
      console.error("[shutdown] cleanup failed:", error);
      await exitAfterFlush(1, configuredTelemetryFlushBudgetMs());
    });
  };
  process.on("SIGTERM", () => {
    handler("SIGTERM");
  });
  process.on("SIGINT", () => {
    handler("SIGINT");
  });
}
