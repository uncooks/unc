import { pinnedSocketPolicy, REMOTE_HOOK_DISPATCH_POLICY } from "@/server/runtime/dispatch-policy";
import { runWithTickWatchdog } from "@/server/lib/tick-watchdog";
import "@/server/db/unsent-dispatch-contention";
import { errorNames, errorPrototypes, registerRuntimePolicyError } from "./runtime-policy-errors";
export { registerRuntimePolicyError } from "./runtime-policy-errors";
import { SessionSupersededError } from "@/server/runtime/session-superseded-error";
import { dispatchPolicySchema } from "@/server/runtime/dispatch-policy-schema";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  commandAckSchema,
  controlPlaneToRuntimeMessageSchema,
  repositoryHookCapability,
  type CommandAckMessage,
} from "@/server/runtime/protocol";
import {
  CommandAckLostError,
  CommandAckTimeoutError,
  CommandNotDispatchedError,
  CommandPayloadTooLargeError,
  RuntimeDrainingError,
} from "@/server/runtime/command-errors";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { executeDispatchPolicy, validateDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { ReplicaLeases, REPLICA_REFRESH_WATCHDOG_MS } from "./leases";
import {
  ReplicaTransport,
  ReplicaReplyLostError,
  ReplicaRemoteError,
  ReplicaUnavailableError,
  replicaValueSchema,
  type ReplicaValue,
} from "./transport";
import type { RuntimePresence, RuntimeRelayRequest, RuntimeReplicaPort } from "./runtime-port";

const presenceSchema = z.object({
  runtimeId: z.string(),
  connectionId: z.string(),
  activeConnectionSeq: z.number().int().nonnegative(),
  capabilities: z.array(z.string()),
  ready: z.boolean(),
  maintenanceRun: z.uuid().optional(),
});
const requestSchema = z.object({
  session: presenceSchema,
  message: controlPlaneToRuntimeMessageSchema,
  deadline: z.number(),
  requiredCapabilities: z.array(z.string()),
  before: dispatchPolicySchema.optional(),
  fence: dispatchPolicySchema.optional(),
});
const errorSchema = z.object({
  name: z.string(),
  message: z.string(),
  fields: z.record(z.string(), replicaValueSchema),
});
const replySchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    ack: commandAckSchema,
    beforeEntered: z.boolean(),
    evidence: replicaValueSchema,
  }),
  z.object({
    ok: z.literal(false),
    error: errorSchema,
    beforeEntered: z.boolean(),
    evidence: replicaValueSchema,
  }),
]);
// Each module restores its caller's constructors; names cross native/webpack module copies.
const defaultErrorPrototypes = new Map<string, object>([
  ["SessionSupersededError", SessionSupersededError.prototype],
  ["CommandAckLostError", CommandAckLostError.prototype],
  ["CommandAckTimeoutError", CommandAckTimeoutError.prototype],
  ["CommandNotDispatchedError", CommandNotDispatchedError.prototype],
  ["CommandPayloadTooLargeError", CommandPayloadTooLargeError.prototype],
  ["RuntimeDrainingError", RuntimeDrainingError.prototype],
]);
for (const [name, prototype] of defaultErrorPrototypes) registerRuntimePolicyError(name, prototype);
function encodeError(error: Error): z.infer<typeof errorSchema> {
  const fields: Record<string, ReplicaValue> = {};
  for (const key of Object.keys(error)) {
    if (key === "cause" || key === "stack") continue;
    const parsed = replicaValueSchema.safeParse(Reflect.get(error, key));
    if (parsed.success) fields[key] = parsed.data;
  }
  const registeredName = errorNames.get(Object.getPrototypeOf(error) as object);
  return { name: registeredName ?? error.name, message: error.message, fields };
}
function decodeError(error: z.infer<typeof errorSchema>): Error {
  const restored = Object.assign(new Error(error.message), error.fields, { name: error.name });
  const prototype = errorPrototypes.get(error.name);
  if (prototype) Object.setPrototypeOf(restored, prototype);
  return restored;
}
/** The global router can originate errors in the custom server's native module graph. */
export function restoreRuntimeRelayError(error: Error): Error {
  return decodeError(encodeError(error));
}

export interface RuntimeReplicaLocal {
  sessions(): RuntimePresence[];
  validate(session: RuntimePresence): Promise<boolean>;
  send(request: RuntimeRelayRequest, deadline: number): Promise<CommandAckMessage>;
}

/** Presence selects a destination. The destination rechecks exact durable ownership. */
export class RuntimeReplicaRouter implements RuntimeReplicaPort {
  private readonly leases: ReplicaLeases<RuntimePresence>;
  private readonly advertised = new Map<string, RuntimePresence>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private dispose: (() => void)[] = [];
  private updating: Promise<void> | undefined;
  private dirty = false;
  private refreshGeneration = 0;
  private stopped = false;
  constructor(
    private readonly db: AppDb,
    readonly transport: ReplicaTransport,
    private readonly local: RuntimeReplicaLocal,
  ) {
    this.leases = new ReplicaLeases(transport, "runtime", (value) => presenceSchema.parse(value));
  }
  async start(): Promise<void> {
    if (!this.transport.enabled) return;
    this.dispose.push(
      this.transport.handle("runtime-command", async (value) => {
        const request = requestSchema.parse(value);
        const { session, message, deadline } = request;
        let beforeEntered = false;
        let evidence: ReplicaValue;
        try {
          if (Date.now() >= deadline)
            throw new CommandNotDispatchedError("Runtime relay deadline elapsed");
          const localSession = this.local
            .sessions()
            .find(
              (s) =>
                s.runtimeId === session.runtimeId &&
                s.connectionId === session.connectionId &&
                s.activeConnectionSeq === session.activeConnectionSeq,
            );
          if (!localSession || session.maintenanceRun !== localSession.maintenanceRun)
            throw new SessionSupersededError("Runtime relay session changed");
          const missingCapabilities = request.requiredCapabilities.filter(
            (capability) => !localSession.capabilities.includes(capability),
          );
          if (missingCapabilities.length > 0)
            throw new CommandNotDispatchedError(
              "Runtime relay session lacks a required capability",
              { missingCapabilities },
            );
          const authority = sessionAuthority(
            session.runtimeId,
            session.connectionId,
            session.activeConnectionSeq,
          );
          const context = { db: this.db, authority, command: message.command };
          const fence = request.fence;
          if (
            message.command.type === "ProviderOp" &&
            repositoryHookCapability(message.command.op) &&
            fence?.kind !== REMOTE_HOOK_DISPATCH_POLICY
          )
            throw new CommandNotDispatchedError(
              "Repository-bound hooks require a remote hook owner",
            );

          pinnedSocketPolicy(message.command, fence, !!request.before);
          const before = request.before;
          if (before) validateDispatchPolicy(before);
          if (fence) validateDispatchPolicy(fence);
          const ack = await this.local.send(
            {
              runtimeId: session.runtimeId,
              message,
              timeoutMs: Math.max(1, deadline - Date.now()),
              requiredCapabilities: request.requiredCapabilities,
              authority,
              beforeDispatch: before
                ? async () => {
                    beforeEntered = true;
                    evidence = await executeDispatchPolicy(context, before);
                  }
                : undefined,
              dispatchFence: fence
                ? Object.assign(
                    async (dispatch: () => void) => {
                      await executeDispatchPolicy(context, fence, dispatch);
                    },
                    { policy: fence },
                  )
                : async (dispatch) => {
                    const sent = await authority.runFenced(this.db, () => {
                      dispatch();
                      return Promise.resolve(true);
                    });
                    if (sent !== true) throw new SessionSupersededError();
                  },
            },
            deadline,
          );
          return replicaValueSchema.parse({ ok: true, ack, beforeEntered, evidence });
        } catch (error) {
          return {
            ok: false,
            beforeEntered,
            evidence,
            error: encodeError(
              error instanceof Error ? error : new Error("Runtime dispatch failed"),
            ),
          };
        }
      }),
    );
    this.dispose.push(
      this.transport.onState((ready) => {
        if (ready) this.changed();
      }),
    );
    await this.leases.start();
    await this.refresh();
    this.timer = setInterval(() => {
      this.changed();
    }, 5000);
    this.timer.unref();
  }
  changed(): void {
    if (this.stopped || !this.transport.enabled) return;
    this.dirty = true;
    void this.refresh().catch(() => undefined);
  }
  private refresh(): Promise<void> {
    if (this.updating) return this.updating;
    const generation = ++this.refreshGeneration;
    const thisRun = runWithTickWatchdog(
      { name: "runtime replica update", deadlineMs: REPLICA_REFRESH_WATCHDOG_MS },
      async (signal) => {
        const currentRun = () =>
          !signal.aborted && generation === this.refreshGeneration && !this.stopped;
        do {
          if (!currentRun()) return;
          this.dirty = false;
          if (!this.transport.isReady || this.stopped) return;
          const current = this.local.sessions();
          for (const session of current) {
            const valid = await this.local.validate(session);
            if (!currentRun()) return;
            if (!valid) {
              await this.leases.remove(session.runtimeId, session.connectionId);
              if (!currentRun()) return;
              this.advertised.delete(session.runtimeId);
              continue;
            }
            await this.leases.set(
              session.runtimeId,
              session.connectionId,
              session.activeConnectionSeq,
              session,
              signal,
            );
            if (!currentRun()) return;
            this.advertised.set(session.runtimeId, session);
          }
          for (const [id, previous] of this.advertised) {
            if (
              current.some(
                (s) =>
                  s.runtimeId === id &&
                  s.connectionId === previous.connectionId &&
                  s.activeConnectionSeq === previous.activeConnectionSeq,
              )
            )
              continue;
            if (!currentRun()) return;
            await this.leases.remove(id, previous.connectionId);
            if (!currentRun()) return;
            this.advertised.delete(id);
          }
        } while (this.hasPendingUpdate());
      },
    ).finally(() => {
      if (this.updating === thisRun) this.updating = undefined;
    });
    this.updating = thisRun;
    return thisRun;
  }
  private hasPendingUpdate(): boolean {
    return this.dirty;
  }
  remote(runtimeId: string): RuntimePresence | undefined {
    if (!this.transport.isReady) return undefined;
    const lease = this.leases.get(runtimeId);
    if (!lease || lease.owner === this.transport.id) return undefined;
    return lease.value;
  }
  /** False while this replica's view of remote owners may be missing a live owner. */
  presenceComplete(): boolean {
    return !this.transport.enabled || (this.transport.isReady && this.leases.synced);
  }
  remoteIds(): string[] {
    return this.leases
      .entries()
      .filter(([, lease]) => lease.owner !== this.transport.id)
      .map(([id]) => id);
  }
  async send(request: RuntimeRelayRequest): Promise<CommandAckMessage> {
    const deadline = Date.now() + request.timeoutMs;
    const route = this.leases.get(request.runtimeId);
    if (!route || route.owner === this.transport.id || !this.transport.isReady)
      throw new CommandNotDispatchedError("Runtime replica unavailable", {
        sessionUnavailable: true,
      });
    const expected = request.authority;
    if (
      expected &&
      (expected.runtimeId !== request.runtimeId ||
        expected.connectionId !== route.value.connectionId ||
        expected.activeConnectionSeq !== route.value.activeConnectionSeq)
    )
      throw new SessionSupersededError("Runtime relay owner changed");
    if (
      (request.beforeDispatch && !request.beforeDispatch.policy) ||
      (request.dispatchFence && !request.dispatchFence.policy)
    )
      throw new CommandNotDispatchedError(
        "Runtime command requires a serializable dispatch policy",
      );
    try {
      const parsed = replySchema.safeParse(
        await this.transport.request(
          route.owner,
          "runtime-command",
          replicaValueSchema.parse({
            session: route.value,
            message: request.message,
            deadline,
            requiredCapabilities: request.requiredCapabilities,
            before: request.beforeDispatch?.policy,
            fence: request.dispatchFence?.policy,
          }),
          deadline,
        ),
      );
      if (!parsed.success) throw new ReplicaReplyLostError();
      const response = parsed.data;
      if (response.ok && response.ack.commandId !== request.message.commandId)
        throw new ReplicaReplyLostError();
      if (response.beforeEntered) request.beforeDispatch?.onRemoteEntered?.();
      if (response.evidence !== undefined)
        request.beforeDispatch?.onRemoteResult?.(response.evidence);
      if (!response.ok) throw decodeError(response.error);
      return response.ack;
    } catch (error) {
      if (error instanceof ReplicaUnavailableError)
        throw new CommandNotDispatchedError("Runtime replica transport unavailable", {
          sessionUnavailable: true,
        });
      if (error instanceof ReplicaReplyLostError || error instanceof ReplicaRemoteError)
        throw new CommandAckLostError({
          runtimeId: request.runtimeId,
          commandId: request.message.commandId,
          commandType: request.message.command.type,
          dispatchedAt: new Date(),
          message: "Runtime relay reply lost; command execution is unknown",
        });
      throw error;
    }
  }
  async close(): Promise<void> {
    this.stopped = true;
    ++this.refreshGeneration;
    clearInterval(this.timer);
    for (const dispose of this.dispose) dispose();
    await this.updating?.catch(() => undefined);
    await this.leases.close();
  }
}
