import { CommandAckLostError } from "@/server/runtime/command-errors";
import { installRuntimeReplicaPort } from "@/server/replica/runtime-port";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { armAgentSpawnRepairInTransaction, recoverAgentSpawn } from "@/server/engine/spawn-repair";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { setTestDb } from "@/server/db/client";
import { testSignalContext } from "../helpers/runtime-signal";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import {
  observeShortLockTimeout,
  installAgentErrorAudit,
  contentionAccounting,
  contentionRetryTime,
} from "../helpers/postgres-task-state";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
import { RuntimeReplicaRouter } from "@/server/replica/runtime";
import { ReplicaTransport } from "@/server/replica/transport";
import { replicaTestNetwork } from "../helpers/replica";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { newWireCommandId } from "@/server/runtime/command-id";
import { stopAgentCommand } from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { effectDispatchWitness } from "@/server/task-state/effects/dispatch-policy";
import { assertSessionConnectionFree, gateBeforeCommit } from "../helpers/postgres";
import "@/server/task-state/effects/runtime-stop";
/**
 * Effect outbox concurrency proofs — S6 specs 6, 7, 8 and 9.
 *
 * `claimEffects` is built on `FOR UPDATE SKIP LOCKED`. On PGlite that clause is
 * inert decoration: with a single backend no row can ever be locked by someone
 * else, so SKIP LOCKED never skips and two "concurrent" claimers cannot overlap
 * in the first place. Lease fencing has the same problem — the losing token can
 * never actually race the winner. All of it only means something here.
 */
import { eq, sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import type { AppDb } from "@/server/db/client";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { ulid } from "ulid";
import { taskEffectKindEnum } from "@/lib/task-state/effects";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  claimEffects,
  EFFECT_LEASE_TTL_SECONDS,
  releaseUnsentEffectClaim,
} from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  completeEffect,
  markDispatched,
  renewLease,
  lockActiveEffectLeaseAtGrant,
  lockActiveEffectLeaseForCommit,
} from "@/server/task-state/effects/lease";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { agents, runtimes, taskEffects, taskStates, pendingAgentInputs } from "@/server/db/schema";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { settleRuntimeSpawnEffectsFromEvidence } from "@/server/task-state/effects/runtime-spawn-settlement";
import { taskStateDbNow } from "@/server/task-state/time";
import { cloneInertInput } from "@/server/task-state/inert-input";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  expireLease,
  makeAvailable,
  loadBaselineLifecycleEvent,
  insertPendingEffect,
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

interface EffectScope {
  taskId: string;
  lifecycleEventId: string;
}

function skewProcessClock(processNow: number) {
  const NativeDate = Date;
  const now = vi.spyOn(NativeDate, "now").mockReturnValue(processNow);
  const SkewedDate = new Proxy(NativeDate, {
    construct(target, args, newTarget): Date {
      return Reflect.construct(target, args.length === 0 ? [processNow] : args, newTarget) as Date;
    },
  });
  vi.stubGlobal("Date", SkewedDate);

  return {
    assertNativeValues() {
      const instant = new Date();
      expect(Date.now()).toBe(processNow);
      expect(instant.getTime()).toBe(processNow);
      expect(Object.getPrototypeOf(instant)).toBe(NativeDate.prototype);
      expect(instant.constructor).toBe(NativeDate);
      expect(Reflect.ownKeys(instant)).toEqual([]);
      expect(Date.prototype).toBe(NativeDate.prototype);
      expect(Date.parse).toBe(NativeDate.parse);
      expect(Date.UTC).toBe(NativeDate.UTC);
      expect(new Date("2026-08-17T12:34:56.789Z").toISOString()).toBe("2026-08-17T12:34:56.789Z");
      expect(new Date(0).getTime()).toBe(0);
      const invalid = Reflect.construct(Date, [undefined]) as Date;
      expect(Number.isNaN(invalid.getTime())).toBe(true);

      const cloned = cloneInertInput(instant, "skew clock fixture");
      if (!(cloned instanceof NativeDate)) throw new Error("Expected an inert native Date");
      expect(cloned.getTime()).toBe(processNow);
      expect(Reflect.ownKeys(cloned)).toEqual([]);
    },
    restore() {
      vi.unstubAllGlobals();
      now.mockRestore();
    },
  };
}

describePostgres("task effect outbox under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixture: ProjectFixture;
  let taskNumber = 0;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "effects", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    fixture = await seedProjectFixture(seeder);
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function freshScope(): Promise<EffectScope> {
    taskNumber += 1;
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: taskNumber });
    const lifecycleEventId = await loadBaselineLifecycleEvent(seeder, taskId);
    return { taskId, lifecycleEventId };
  }

  it.each([
    ["runtime_spawn", false],
    ["runtime_input", false],
    ["runtime_spawn", true],
    ["runtime_input", true],
  ] as const)(
    "relays %s contention with post-send=%s without inventing an unsent witness",
    async (kind, postSend) => {
      const s = await scaffoldTask(seeder.db, {
        freezeGitExecution: true,
        withWorker: true,
        workerState: kind === "runtime_input" ? "working" : "unknown",
      });
      if (!s.worker) throw new Error("missing relay worker");
      const agentId = s.worker.id;
      const { runtimeId } = await createTestRuntime(seeder.db, {
        accountId: s.accountId,
        availableAdapters: [
          {
            id: "claude",
            name: "Claude",
            models: [
              { efforts: [], id: "sonnet" },
              { efforts: [], id: "opus" },
            ],
          },
        ],
      });
      const connectionId = crypto.randomUUID();
      const incarnation = crypto.randomUUID();
      const authority = sessionAuthority(runtimeId, connectionId, 1);
      await connectTestRuntime(seeder.db, runtimeId, { session: authority, localReady: false });
      await seeder.db
        .update(agents)
        .set({
          runtimeId: kind === "runtime_input" ? runtimeId : null,
          turnIncarnationId: kind === "runtime_input" ? incarnation : null,
          pid: kind === "runtime_input" ? 123 : null,
        })
        .where(eq(agents.id, agentId));
      const caller = await env.session("contention relay caller A");
      const owner = await env.session("contention socket owner B");
      const holder = await env.session("contention relay holder");
      const observed = await observeShortLockTimeout(owner.db.$client);
      const audit = await installAgentErrorAudit(seeder, s.taskId, agentId);
      const network = replicaTestNetwork();
      const a = new ReplicaTransport(network.endpoint().io);
      const b = new ReplicaTransport(network.endpoint().io);
      const presence = {
        runtimeId,
        connectionId,
        activeConnectionSeq: 1,
        ready: true,
        capabilities: [],
      };
      let sends = 0;
      let locked = false;
      let released = false;
      const routerA = new RuntimeReplicaRouter(caller.db, a, {
        sessions: () => [],
        validate: () => Promise.resolve(false),
        send: () => Promise.reject(new Error("replica A has no socket")),
      });
      const routerB = new RuntimeReplicaRouter(owner.db, b, {
        sessions: () => [presence],
        validate: () => Promise.resolve(true),
        async send(request) {
          if (!postSend && !locked) {
            await holder.query("BEGIN");
            await holder.query(
              kind === "runtime_spawn"
                ? "SELECT id FROM runtimes WHERE id=$1 FOR UPDATE"
                : "SELECT id FROM tasks WHERE id=$1 FOR UPDATE",
              [kind === "runtime_spawn" ? runtimeId : s.taskId],
            );
            locked = true;
          }
          await request.beforeDispatch?.();
          await request.dispatchFence?.(() => {
            sends += 1;
          });
          if (postSend && !released)
            throw new CommandAckLostError({
              runtimeId,
              commandId: request.message.commandId,
              commandType: request.message.command.type,
              dispatchedAt: new Date(),
              message: "relay reply failed after the callback",
            });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: request.message.commandId,
            accepted: true,
          };
        },
      });
      const relayErrors: string[] = [];
      const relaySend = routerA.send.bind(routerA);
      const relaySpy = vi.spyOn(routerA, "send").mockImplementation(async (request) => {
        try {
          return await relaySend(request);
        } catch (error) {
          relayErrors.push(error instanceof Error ? error.name : "unknown");
          throw error;
        }
      });
      let sweep: ReturnType<typeof runEffectSweep> | undefined;
      await a.start();
      await b.start();
      await routerA.start();
      await routerB.start();
      installRuntimeReplicaPort(routerA);
      try {
        await vi.waitFor(() => {
          expect(routerA.remote(runtimeId)?.connectionId).toBe(connectionId);
        });
        let effectId: string;
        if (kind === "runtime_spawn") {
          await seeder.db.insert(pendingAgentInputs).values({
            id: ulid(),
            taskId: s.taskId,
            targetAgentId: agentId,
            payload: "recover remote worker",
            kind: "review_notice",
          });
          const armed = await seeder.db.transaction((tx) =>
            armAgentSpawnRepairInTransaction(tx, {
              taskId: s.taskId,
              agentId,
              executionGeneration: 0,
              restartBudget: "none",
            }),
          );
          if (!armed) throw new Error("relay spawn request not armed");
          const [parent] = await seeder.db
            .update(taskEffects)
            .set({
              state: "leased",
              leaseToken: ulid(),
              leaseExpiresAt: new Date(Date.now() + 60_000),
            })
            .where(eq(taskEffects.id, armed.effectId))
            .returning();
          if (!parent) throw new Error("relay request missing");
          const converted = await recoverAgentSpawn(seeder.db, {
            taskId: s.taskId,
            identity: { agentId, executionGeneration: 0 },
            effect: parent,
          });
          if (converted.outcome !== "already_settled" || !converted.childEffectId)
            throw new Error("relay spawn child missing");
          effectId = converted.childEffectId;
        } else {
          const [effect] = await seeder.db
            .insert(taskEffects)
            .values({
              id: ulid(),
              taskId: s.taskId,
              effectKind: kind,
              target: String(agentId),
              runtimeId,
              agentId: String(agentId),
              executionGeneration: 0,
              spawnIncarnationId: incarnation,
              originCycle: 1,
              payload: { input: "relay contention input" },
            })
            .returning();
          if (!effect) throw new Error("relay input missing");
          effectId = effect.id;
        }
        const baseline = await contentionAccounting(seeder, effectId, agentId);
        const ready = [{ runtimeId, connectionId, activeConnectionSeq: 1 }];
        sweep = runEffectSweep(caller.db, { effectIds: [effectId], localSessions: ready });
        const drained = Promise.allSettled([sweep]);
        if (!postSend) {
          await env.waitUntilBlocked(owner, { operation: sweep });
          await vi.waitFor(() => {
            expect(observed.timeouts().length).toBeGreaterThan(0);
          });
          expect(
            observed
              .timeouts()
              .some((query) =>
                new RegExp(kind === "runtime_spawn" ? "runtimes" : "tasks").test(query.sql),
              ),
          ).toBe(true);
          expect(sends).toBe(0);
          // Input settlement uses the task row too; the failed remote fence is already witnessed.
          await holder.query("ROLLBACK");
        }
        const firstResult = await sweep;
        if (!postSend) expect(firstResult).toMatchObject({ claimed: 1, failed: 0, ambiguous: 0 });
        await drained;
        const [pending] = await seeder.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, effectId));
        if (postSend) {
          expect(sends).toBe(1);
          expect(pending).toMatchObject({ state: "ambiguous", attemptState: "dispatched" });
          expect(relayErrors).not.toContain("UnsentDispatchContentionError");
        } else {
          expect(relayErrors).toContain("UnsentDispatchContentionError");
          expect(pending).toMatchObject({ state: "pending", dispatchedAt: null });
          expect(pending?.ambiguityDetail).toBeNull();
          expect(await contentionAccounting(seeder, effectId, agentId)).toEqual(baseline);
          await audit.assertClean(env);
          released = true;
          await runEffectSweep(caller.db, {
            effectIds: [effectId],
            localSessions: ready,
            now: await contentionRetryTime(seeder, effectId),
          });
          if (kind === "runtime_spawn") {
            const [sent] = await seeder.db
              .select()
              .from(taskEffects)
              .where(eq(taskEffects.id, effectId));
            if (!sent?.spawnIncarnationId || sent.executionGeneration === null)
              throw new Error("missing relay incarnation");
            const epoch = crypto.randomUUID();
            await setRuntimeStateStream(seeder.db, runtimeId, { epoch, sequence: 0 });
            setTestDb(seeder.db);
            await handleRuntimeSignal(
              {
                type: "AgentSpawned",
                agentId: String(agentId),
                executionGeneration: sent.executionGeneration,
                spawnIncarnationId: sent.spawnIncarnationId,
                streamEpoch: epoch,
                stateSequence: 1,
                pid: 4343,
                turnEpoch: 0,
              },
              testSignalContext({
                runtimeId,
                connectionId,
                signalId: crypto.randomUUID(),
                sessionAuthority: authority,
              }),
            );
          }
          const [done] = await seeder.db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, effectId));
          expect(done?.state).toBe("succeeded");
          expect(sends).toBe(1);
        }
        await audit.assertClean(env);
      } finally {
        await holder.query("ROLLBACK");
        await Promise.allSettled([sweep]);
        installRuntimeReplicaPort(undefined);
        setTestDb(null);
        relaySpy.mockRestore();
        await routerA.close();
        await routerB.close();
        await a.close();
        await b.close();
        await observed.restore();
        await audit.drop();
        await Promise.all([caller.end(), owner.end(), holder.end()]);
      }
    },
  );

  it.each([false, true])(
    "checks wall time after the lease wait (held effect: %s)",
    async (reuseHeld) => {
      const scope = await freshScope();
      const id = await insertPendingEffect(seeder, {
        ...scope,
        kind: "web_push",
        target: "lease-dispatch-fence",
      });
      await seeder.query(
        `UPDATE task_effects SET state='leased', lease_token='dispatch-fence', attempt_state='dispatched', lease_expires_at=clock_timestamp()+interval '1 minute' WHERE id=$1`,
        [id],
      );
      const holder = await env.session("dispatch-lease-holder");
      const verifier = await env.session("dispatch-lease-verifier");
      try {
        await expect(
          verifier.db.transaction((tx) =>
            lockActiveEffectLeaseForCommit(tx, {
              id,
              leaseToken: "dispatch-fence",
              attemptState: "acked",
            }),
          ),
        ).resolves.toMatchObject({ outcome: "lost_lease" });
        await verifier.db.transaction(async (tx) => {
          const [held] = await tx
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, id))
            .for("update");
          expect(held).toBeDefined();
          for (const ref of [
            { id: "wrong-id", leaseToken: "dispatch-fence" },
            { id, leaseToken: "wrong-token" },
            { id, leaseToken: "dispatch-fence", attemptState: "acked" as const },
          ])
            expect(await lockActiveEffectLeaseForCommit(tx, ref, held)).toEqual({
              outcome: "lost_lease",
            });
          expect(
            await lockActiveEffectLeaseForCommit(tx, { id, leaseToken: "dispatch-fence" }, held),
          ).toMatchObject({ outcome: "applied" });
        });
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM task_effects WHERE id=$1 FOR UPDATE", [id]);
        const checking = verifier.db.transaction(async (tx) => {
          const held = reuseHeld
            ? (await tx.select().from(taskEffects).where(eq(taskEffects.id, id)).for("update"))[0]
            : undefined;
          return lockActiveEffectLeaseForCommit(
            tx,
            {
              id,
              leaseToken: "dispatch-fence",
              attemptState: "dispatched",
            },
            held,
          );
        });
        expect(await env.waitUntilBlocked(verifier)).toContain(holder.pid);
        expect(await settleState(checking)).toBe("pending");
        await holder.query(
          "UPDATE task_effects SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
          [id],
        );
        await holder.query("COMMIT");
        expect(await checking).toEqual({ outcome: "lost_lease" });
      } finally {
        await holder.query("ROLLBACK");
        await Promise.all([holder.end(), verifier.end()]);
        await seeder.db.delete(taskEffects).where(eq(taskEffects.id, id));
      }
    },
  );

  it("samples the materialized lease clock after the row wait and rechecks the exact owner", async () => {
    const scope = await freshScope();
    const id = await insertPendingEffect(seeder, {
      ...scope,
      kind: "web_push",
      target: "materialized-lease-clock",
    });
    const holder = await env.session("materialized-lease-holder");
    const verifier = await env.session("materialized-lease-verifier");
    const beforeExpiry = new Date("2026-01-01T00:00:00.000Z");
    const expiresAt = new Date(beforeExpiry.getTime() + 1);
    const setClock = (at: Date) =>
      seeder.query("SELECT setval('effect_lock_clock.millis', $1::bigint)", [at.getTime()]);
    try {
      await seeder.query("CREATE SCHEMA effect_lock_clock");
      await seeder.query("CREATE SEQUENCE effect_lock_clock.millis");
      await seeder.query(`
        CREATE FUNCTION effect_lock_clock.clock_timestamp() RETURNS timestamptz LANGUAGE SQL VOLATILE AS
        $$ SELECT pg_catalog.to_timestamp(last_value / 1000.0) FROM effect_lock_clock.millis $$
      `);
      await verifier.query("SET search_path TO effect_lock_clock, public, pg_catalog");
      for (const change of ["none", "clock", "token", "attempt"] as const) {
        await seeder.query(
          "UPDATE task_effects SET state='leased', lease_token='owner', attempt_state='dispatched', lease_expires_at=$2 WHERE id=$1",
          [id, expiresAt],
        );
        await setClock(beforeExpiry);
        const sampled = await verifier.query("SELECT clock_timestamp() AS at");
        expect(sampled).toEqual([{ at: beforeExpiry }]);
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM task_effects WHERE id=$1 FOR UPDATE", [id]);
        const checking = verifier.db.transaction((tx) =>
          lockActiveEffectLeaseAtGrant(tx, { id, leaseToken: "owner", attemptState: "dispatched" }),
        );
        void checking.catch(() => undefined);
        expect(await env.waitUntilBlocked(verifier, { operation: checking })).toContain(holder.pid);
        if (change === "clock") {
          // Leave the lease tuple untouched; only wall time advances to expiry.
          await setClock(expiresAt);
        } else if (change === "token") {
          await holder.query("UPDATE task_effects SET lease_token='replacement' WHERE id=$1", [id]);
        } else if (change === "attempt") {
          await holder.query("UPDATE task_effects SET attempt_state='acked' WHERE id=$1", [id]);
        }
        await holder.query("COMMIT");
        if (change === "none") {
          expect(await checking).toMatchObject({
            outcome: "applied",
            effect: {
              id,
              leaseToken: "owner",
              attemptState: "dispatched",
              leaseExpiresAt: expiresAt,
            },
          });
        } else {
          expect(await checking, change).toEqual({ outcome: "lost_lease" });
        }
      }
    } finally {
      await holder.query("ROLLBACK");
      await Promise.all([holder.end(), verifier.end()]);
      await seeder.query("DROP SCHEMA IF EXISTS effect_lock_clock CASCADE");
      await seeder.db.delete(taskEffects).where(eq(taskEffects.id, id));
    }
  });

  it.each(["authority", "generation", "lease", "slow ACK"] as const)(
    "remote send holds %s ownership, then releases every transaction before ACK",
    async (change) => {
      const scope = await freshScope();
      const runtimeId = `relay-${String(taskNumber)}`;
      const connectionId = crypto.randomUUID();
      const incarnation = crypto.randomUUID();
      await seeder.db.insert(runtimes).values({
        id: runtimeId,
        accountId: fixture.accountId,
        name: runtimeId,
        apiKeyHash: "relay-test",
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: 1,
      });
      await seedRuntimeAuthorityGates(seeder.db);
      const [agent] = await seeder.db
        .insert(agents)
        .values({
          taskId: scope.taskId,
          roleId: fixture.roleId,
          state: "unknown",
          runtimeId,
          executionGeneration: 0,
          turnIncarnationId: incarnation,
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "",
          branchName: "",
          wireName: `relay-${String(taskNumber)}`,
        })
        .returning();
      if (!agent) throw new Error("relay agent missing");
      const effectId = await insertPendingEffect(seeder, {
        ...scope,
        kind: "runtime_stop",
        target: String(agent.id),
        runtimeId,
        agentId: String(agent.id),
      });
      const leaseToken = crypto.randomUUID();
      const [effect] = await seeder.db
        .update(taskEffects)
        .set({
          state: "leased",
          leaseToken,
          leaseExpiresAt: dbNowPlus(sql`interval '60 seconds'`),
          attemptState: "claimed",
          spawnIncarnationId: incarnation,
          payload: { reason: "relay proof" },
        })
        .where(eq(taskEffects.id, effectId))
        .returning();
      if (!effect) throw new Error("relay effect missing");
      const caller = await env.session("relay caller");
      const owner = await env.session("relay socket owner");
      const writer = await env.session("relay concurrent writer");
      const gate = gateBeforeCommit(owner);
      const ack = barrier();
      const awaitingAck = barrier();
      const network = replicaTestNetwork();
      const a = new ReplicaTransport(network.endpoint().io);
      const b = new ReplicaTransport(network.endpoint().io);
      const presence = {
        runtimeId,
        connectionId,
        activeConnectionSeq: 1,
        capabilities: [],
        ready: true,
      };
      let sends = 0;
      const routerA = new RuntimeReplicaRouter(caller.db, a, {
        sessions: () => [],
        validate: () => Promise.resolve(false),
        send: () => Promise.reject(new Error("Caller has no socket")),
      });
      const routerB = new RuntimeReplicaRouter(gate.db, b, {
        sessions: () => [presence],
        validate: () => Promise.resolve(true),
        async send(request) {
          await request.beforeDispatch?.();
          await request.dispatchFence?.(() => {
            sends++;
          });
          awaitingAck.release();
          await ack.wait;
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: request.message.commandId,
            accepted: true,
          };
        },
      });
      await a.start();
      await b.start();
      await routerA.start();
      await routerB.start();
      let pending: Promise<object> | undefined;
      let mutation: Promise<object> | undefined;
      try {
        await vi.waitFor(() => {
          expect(routerA.remote(runtimeId)?.connectionId).toBe(connectionId);
        });
        const request = {
          runtimeId,
          authority: sessionAuthority(runtimeId, connectionId, 1),
          requiredCapabilities: [],
          timeoutMs: 15_000,
          message: {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "command" as const,
            commandId: newWireCommandId(),
            command: stopAgentCommand(String(agent.id), "relay proof", true, 0, incarnation),
          },
          dispatchFence: Object.assign(
            () => Promise.reject(new Error("Caller fence must remain serializable")),
            { policy: { kind: "runtime-stop", args: effectDispatchWitness(effect) } },
          ),
        };
        let recoverAt: Date | undefined;
        if (change === "slow ACK") {
          const [clock] = await writer.query<{ recover_at: Date }>(
            `UPDATE task_effects SET lease_expires_at = clock_timestamp() + interval '10 seconds'
             WHERE id = $1 RETURNING lease_expires_at + interval '2 seconds' AS recover_at`,
            [effectId],
          );
          recoverAt = clock?.recover_at;
          expect(recoverAt).toBeInstanceOf(Date);
        }
        pending = routerA.send(request);
        await gate.entered;
        expect(sends).toBe(1);
        if (change === "slow ACK") {
          gate.release();
          await awaitingAck.wait;
          await assertSessionConnectionFree(caller);
          await assertSessionConnectionFree(owner);
          expect(await settleState(pending)).toBe("pending");
          expect(await sweepExpiredLeases(writer.db, { now: recoverAt })).toMatchObject({
            inspected: 0,
          });
          expect(await effectState(effectId)).toMatchObject({
            state: "leased",
            attempt_state: "dispatched",
            lease_token: leaseToken,
          });
          ack.release();
          await expect(pending).resolves.toMatchObject({ accepted: true });
          expect(await completeEffect(caller.db, { id: effectId, leaseToken })).toMatchObject({
            outcome: "applied",
          });
          expect(sends).toBe(1);
          return;
        }
        mutation =
          change === "authority"
            ? writer.db.transaction(async (tx) => {
                await lockRuntimeAuthorityGates(tx, [runtimeId], "update");
                return tx
                  .update(runtimes)
                  .set({ activeConnectionId: crypto.randomUUID(), activeConnectionSeq: 2 })
                  .where(eq(runtimes.id, runtimeId))
                  .execute();
              })
            : change === "generation"
              ? writer.db
                  .update(agents)
                  .set({ executionGeneration: 1 })
                  .where(eq(agents.id, agent.id))
                  .execute()
              : writer.db
                  .update(taskEffects)
                  .set({ leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
                  .where(eq(taskEffects.id, effectId))
                  .execute();
        await env.waitUntilBlocked(writer);
        await assertSessionConnectionFree(caller);
        gate.release();
        await awaitingAck.wait;
        await mutation;
        await assertSessionConnectionFree(caller);
        await assertSessionConnectionFree(owner);
        ack.release();
        await expect(pending).resolves.toMatchObject({ accepted: true });
        // The writer now wins before a second send. Every stale witness refuses bytes.
        await expect(
          routerA.send({
            ...request,
            message: { ...request.message, commandId: newWireCommandId() },
          }),
        ).rejects.toBeInstanceOf(Error);
        expect(sends).toBe(1);
      } finally {
        gate.release();
        ack.release();
        await Promise.allSettled([pending, mutation]);
        await routerA.close();
        await routerB.close();
        await a.close();
        await b.close();
        await caller.end();
        await owner.end();
        await writer.end();
        await seeder.db.delete(taskEffects).where(eq(taskEffects.id, effectId));
      }
    },
  );

  /** Is the row due right now, per the DATABASE clock? */
  async function isAvailable(id: string): Promise<boolean> {
    const rows = await env.readCommitted<{ due: boolean }>(
      "SELECT available_at <= now() AS due FROM task_effects WHERE id = $1",
      [id],
    );
    return rows[0]?.due ?? false;
  }

  async function effectState(id: string) {
    const rows = await env.readCommitted<{
      state: string;
      lease_token: string | null;
      attempt_state: string | null;
      attempts: number;
    }>("SELECT state, lease_token, attempt_state, attempts FROM task_effects WHERE id = $1", [id]);
    return rows[0];
  }

  /* ── spec 6 ─────────────────────────────────────────────────────────── */

  it("SKIP LOCKED skips a row another session holds instead of waiting for it", async () => {
    const scope = await freshScope();
    const held = await insertPendingEffect(seeder, {
      ...scope,
      kind: "worktree_cleanup",
      target: "held",
    });
    const free = await insertPendingEffect(seeder, {
      ...scope,
      kind: "worktree_cleanup",
      target: "free",
    });

    const holder = await env.session("skip-holder");
    const claimer = await env.session("skip-claimer");
    const mayCommit = barrier();
    const locked = barrier();

    const holding = holder.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM task_effects WHERE id = ${held} FOR UPDATE`);
      locked.release();
      await mayCommit.wait;
    });
    await locked.wait;

    const claimed = await claimEffects(claimer.db, { limit: 10 });
    // It SKIPPED — the decisive assertion. A plain `FOR UPDATE` would have
    // blocked here and this line would never be reached.
    await env.assertNotBlocked(claimer);
    expect(claimed.map((row) => row.id)).toEqual([free]);

    mayCommit.release();
    await holding;

    // Once released, the previously skipped row becomes claimable again.
    const second = await claimEffects(claimer.db, { limit: 10 });
    expect(second.map((row) => row.id)).toEqual([held]);

    await Promise.all([holder.end(), claimer.end()]);
  });

  it("gives two concurrent workers disjoint claim sets, never the same row twice", async () => {
    const scope = await freshScope();
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      ids.push(
        await insertPendingEffect(seeder, {
          ...scope,
          kind: "worktree_cleanup",
          target: `disjoint-${String(i)}`,
        }),
      );
    }

    const workers = await Promise.all([
      env.session("claim-w1"),
      env.session("claim-w2"),
      env.session("claim-w3"),
    ]);

    const batches = await Promise.all(
      workers.map((worker) => claimEffects(worker.db, { limit: 6 })),
    );
    const claimedIds = batches.flat().map((row) => row.id);
    const tokens = new Set(batches.flat().map((row) => row.leaseToken));

    // No row claimed twice, every row claimed exactly once, and no two workers
    // share a token. How many workers get a share is NOT asserted: with limit 6
    // and 12 rows two claimers can legitimately take everything before the
    // third's statement runs — the invariant is disjointness, not fairness.
    expect(new Set(claimedIds).size).toBe(claimedIds.length);
    expect(claimedIds.length).toBe(ids.length);
    expect(new Set(claimedIds)).toEqual(new Set(ids));
    expect(tokens.size).toBe(batches.filter((batch) => batch.length > 0).length);

    // Every batch is internally single-token: one claim statement, one fence.
    for (const batch of batches) {
      expect(new Set(batch.map((row) => row.leaseToken)).size).toBeLessThanOrEqual(1);
    }

    // Verified independently: every row leased exactly once, attempts == 1.
    const rows = await env.readCommitted<{ state: string; attempts: number }>(
      "SELECT state, attempts FROM task_effects WHERE task_id = $1",
      [scope.taskId],
    );
    expect(rows).toHaveLength(ids.length);
    expect(rows.every((row) => row.state === "leased" && row.attempts === 1)).toBe(true);

    await Promise.all(workers.map((worker) => worker.end()));
  });

  it("dispatches one web push when two database sessions replay the same effect", async () => {
    const scope = await freshScope();
    const terminalLifecycleEventId = await seeder.db.transaction(async (tx) => {
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, scope.taskId))
        .limit(1);
      if (!state?.lastLifecycleEventId) throw new Error("push fixture lifecycle is missing");
      const terminal = await appendAndProjectTaskLifecycle(tx, {
        taskId: scope.taskId,
        dedupeKey: `push-terminal:${scope.taskId}`,
        previousLifecycleEventId: state.lastLifecycleEventId,
        source: "user",
        payload: { type: "TaskCompleted", cycle: state.cycle, cause: "user" },
      });
      return terminal.event.id;
    });
    const effectId = await insertPendingEffect(seeder, {
      ...scope,
      lifecycleEventId: terminalLifecycleEventId,
      kind: "web_push",
      target: scope.taskId,
    });
    const firstWorker = await env.session("push replay one");
    const secondWorker = await env.session("push replay two");
    const handlerEntered = barrier();
    const releaseHandler = barrier();
    const calls: string[] = [];
    const handlers = {
      ...EFFECT_HANDLERS,
      web_push: async (effect: Parameters<typeof EFFECT_HANDLERS.web_push>[0]) => {
        calls.push(effect.id);
        handlerEntered.release();
        await releaseHandler.wait;
        return { outcome: "succeeded" as const };
      },
    };

    const firstSweep = runEffectSweep(firstWorker.db, {
      effectIds: [effectId],
      kinds: ["web_push"],
      handlers,
    });
    await handlerEntered.wait;
    const replaySweep = await runEffectSweep(secondWorker.db, {
      effectIds: [effectId],
      kinds: ["web_push"],
      handlers,
    });
    expect(replaySweep).toMatchObject({ claimed: 0, completed: 0 });
    releaseHandler.release();
    await expect(firstSweep).resolves.toMatchObject({ claimed: 1, completed: 1 });

    expect(calls).toEqual([effectId]);
    expect(await effectState(effectId)).toMatchObject({ state: "succeeded", attempts: 1 });
    await Promise.all([firstWorker.end(), secondWorker.end()]);
  });

  it("settles genuinely pending spawn evidence while SKIP LOCKED runs no handler", async () => {
    const scope = await freshScope();
    const runtimeId = `evidence-runtime-${String(taskNumber)}`;
    const incarnation = crypto.randomUUID();
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      name: runtimeId,
      apiKeyHash: "e".repeat(64),
      status: "connected",
    });
    await seedRuntimeAuthorityGates(seeder.db);
    const [agent] = await seeder.db
      .insert(agents)
      .values({
        taskId: scope.taskId,
        roleId: fixture.roleId,
        state: "unknown",
        runtimeId,
        executionGeneration: 0,
        turnIncarnationId: incarnation,
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "",
        branchName: "",
        wireName: `evidence-${String(taskNumber)}`,
      })
      .returning();
    if (!agent) throw new Error("evidence agent missing");
    const effectId = await insertPendingEffect(seeder, {
      ...scope,
      kind: "runtime_spawn",
      target: String(agent.id),
    });
    await seeder.db
      .update(taskEffects)
      .set({
        runtimeId,
        agentId: String(agent.id),
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        payload: { requestId: effectId },
      })
      .where(eq(taskEffects.id, effectId));

    const evidence = await env.session("pending evidence");
    const sweeper = await env.session("pending evidence sweeper");
    const settled = barrier();
    const mayCommit = barrier();
    const settlement = evidence.db.transaction(async (tx) => {
      expect(
        await settleRuntimeSpawnEffectsFromEvidence(tx, {
          runtimeId,
          agentId: agent.id,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
        }),
      ).toEqual([effectId]);
      settled.release();
      await mayCommit.wait;
    });
    await settled.wait;

    let handlerCalls = 0;
    const sweep = await runEffectSweep(sweeper.db, {
      effectIds: [effectId],
      kinds: ["runtime_spawn"],
      handlers: {
        ...EFFECT_HANDLERS,
        runtime_spawn: () => {
          handlerCalls += 1;
          return Promise.resolve({ outcome: "succeeded" as const });
        },
      },
    });
    await env.assertNotBlocked(sweeper);
    expect(sweep).toMatchObject({ claimed: 0, completed: 0 });
    expect(handlerCalls).toBe(0);
    expect(
      await env.readCommitted<{ state: string; attempts: number }>(
        "select state, attempts from task_effects where id = $1",
        [effectId],
      ),
    ).toEqual([{ state: "pending", attempts: 0 }]);

    mayCommit.release();
    await settlement;
    expect(await effectState(effectId)).toMatchObject({ state: "succeeded", attempts: 0 });
    expect(handlerCalls).toBe(0);
    await Promise.all([evidence.end(), sweeper.end()]);
  });

  /* ── spec 7 ─────────────────────────────────────────────────────────── */

  it("reclaims an expired lease and rejects the original holder's stale token", async () => {
    const scope = await freshScope();
    const effectId = await insertPendingEffect(seeder, {
      ...scope,
      kind: "worktree_cleanup",
      target: "reclaim",
    });

    const first = await env.session("lease-first");
    const second = await env.session("lease-second");
    const verifier = await env.session("lease-verifier");

    const [claimedByFirst] = await claimEffects(first.db, { limit: 1 });
    if (!claimedByFirst) throw new Error("first claim returned nothing");
    const staleToken = claimedByFirst.leaseToken;

    // Expire the lease by moving `lease_expires_at` relative to the DATABASE
    // clock. Deliberately not a sleep: the claim TTL is a fixed
    // EFFECT_LEASE_TTL_SECONDS and the sweep compares `lease_expires_at < now()`
    // in SQL, so a process-side fake timer would change nothing and waiting the
    // real TTL would put 30s of wall clock in the suite.
    expect(EFFECT_LEASE_TTL_SECONDS).toBeGreaterThan(0);
    await expireLease(seeder, effectId);

    // The recovery sweep re-arms it (no dispatch evidence → nothing was sent).
    const swept = await sweepExpiredLeases(second.db, { limit: 10 });
    expect(swept.inspected).toBe(1);
    expect(swept.rearmed).toBe(1);
    expect((await effectState(effectId))?.state).toBe("pending");
    // Re-arming applies exponential backoff anchored to now(), so the row is
    // pending but deliberately not yet claimable.
    expect(await isAvailable(effectId)).toBe(false);
    expect(await claimEffects(second.db, { limit: 1 })).toEqual([]);
    await makeAvailable(seeder, effectId);

    const [claimedBySecond] = await claimEffects(second.db, {
      limit: 1,
      now: await effectRetryClock(second.db, { effectIds: [effectId] }),
    });
    if (!claimedBySecond) throw new Error("reclaim returned nothing");
    expect(claimedBySecond.id).toBe(effectId);
    expect(claimedBySecond.leaseToken).not.toBe(staleToken);
    expect(claimedBySecond.attempts).toBe(2);

    // The original holder finishes its work and tries to complete with the
    // token it still believes it owns.
    const stale = await completeEffect(first.db, { id: effectId, leaseToken: staleToken });
    expect(stale).toEqual({ outcome: "lost_lease" });

    // Renewing with the stale token is refused for the same reason.
    expect(await renewLease(first.db, { id: effectId, leaseToken: staleToken })).toEqual({
      outcome: "lost_lease",
    });

    // Verified from a THIRD connection: the row is still leased, still the
    // second worker's, and was not silently completed by the stale caller.
    const rows = await verifier.query<{
      state: string;
      lease_token: string;
      attempt_state: string;
    }>("SELECT state, lease_token, attempt_state FROM task_effects WHERE id = $1", [effectId]);
    expect(rows[0]).toEqual({
      state: "leased",
      lease_token: claimedBySecond.leaseToken,
      attempt_state: "claimed",
    });

    // The rightful holder can still complete.
    const completed = await completeEffect(second.db, {
      id: effectId,
      leaseToken: claimedBySecond.leaseToken,
    });
    expect(completed.outcome).toBe("applied");
    expect((await effectState(effectId))?.state).toBe("succeeded");

    await Promise.all([first.end(), second.end(), verifier.end()]);
  });

  it("returns an expired unsent effect without charging an attempt when recovery overlaps", async () => {
    const id = await insertPendingEffect(seeder, {
      ...(await freshScope()),
      kind: "worktree_cleanup",
      target: "late-unsent-release",
    });
    const claimant = await env.session("unsent effect release");
    const recovery = await env.session("unsent effect recovery");
    const [claim] = await claimEffects(claimant.db, { effectIds: [id], limit: 1 });
    if (!claim) throw new Error("unsent effect was not claimed");
    await expireLease(seeder, id);

    const written = barrier();
    const mayCommit = barrier();
    const release = claimant.db.transaction(async (tx) => {
      await releaseUnsentEffectClaim(tx, claim);
      written.release();
      await mayCommit.wait;
    });
    try {
      await written.wait;
      expect(await effectState(id)).toEqual({
        state: "leased",
        lease_token: claim.leaseToken,
        attempt_state: "claimed",
        attempts: 1,
      });
      // Discovery sees the expired lease, but cannot take the row until the release commits.
      expect(await sweepExpiredLeases(recovery.db)).toMatchObject({
        inspected: 1,
        rearmed: 0,
        lostLease: 1,
      });
    } finally {
      mayCommit.release();
      await release;
    }
    expect(await effectState(id)).toMatchObject({
      state: "pending",
      lease_token: null,
      attempts: 0,
    });
    const [reclaimed] = await claimEffects(recovery.db, { effectIds: [id], limit: 1 });
    expect(reclaimed).toMatchObject({ id, attempts: 1 });
    expect(reclaimed?.leaseToken).not.toBe(claim.leaseToken);
    await recovery.db.delete(taskEffects).where(eq(taskEffects.id, id));
  });

  /* ── spec 8 ─────────────────────────────────────────────────────────── */

  it("classifies an expired dispatched lease as ambiguous and a claimed one as re-armed", async () => {
    const scope = await freshScope();
    // `runtime_spawn` is an `after_owner_reconciliation` kind: once dispatch has
    // begun, only owner truth may authorize a retry.
    const dispatched = await insertPendingEffect(seeder, {
      ...scope,
      kind: "runtime_spawn",
      target: "dispatched-agent",
      agentId: "7",
    });
    const claimedOnly = await insertPendingEffect(seeder, {
      ...scope,
      kind: "runtime_spawn",
      target: "claimed-agent",
      agentId: "8",
    });

    const worker = await env.session("evidence-worker");
    const sweeper = await env.session("evidence-sweeper");

    const claims = await claimEffects(worker.db, { limit: 10 });
    expect(claims).toHaveLength(2);
    const dispatchedClaim = claims.find((row) => row.id === dispatched);
    if (!dispatchedClaim) throw new Error("dispatched effect was not claimed");

    // Commit dispatch evidence before the (hypothetical) outbound call.
    const marked = await markDispatched(worker.db, {
      id: dispatched,
      leaseToken: dispatchedClaim.leaseToken,
    });
    expect(marked.outcome).toBe("applied");
    expect((await effectState(dispatched))?.attempt_state).toBe("dispatched");

    await expireLease(seeder, dispatched);
    await expireLease(seeder, claimedOnly);

    // Wave 1 ships only the unavailable reconciliation provider: a transport ack
    // is not owner truth, so an in-flight dispatch cannot be retried blindly.
    const swept = await sweepExpiredLeases(sweeper.db, { limit: 10 });
    expect(swept.inspected).toBe(2);
    expect(swept.ambiguous).toBe(1);
    expect(swept.rearmed).toBe(1);

    const dispatchedRow = await effectState(dispatched);
    expect(dispatchedRow?.state).toBe("ambiguous");
    expect(dispatchedRow?.lease_token).toBeNull();

    // No dispatch had begun for the claimed-only row, so re-arming is safe.
    const claimedRow = await effectState(claimedOnly);
    expect(claimedRow?.state).toBe("pending");
    expect(claimedRow?.lease_token).toBeNull();

    const detail = await env.readCommitted<{ ambiguity_detail: { kind?: string } | null }>(
      "SELECT ambiguity_detail FROM task_effects WHERE id = $1",
      [dispatched],
    );
    expect(detail[0]?.ambiguity_detail?.kind).toBe("dispatch_outcome_unresolved");

    // Offline no-send waits without a failure episode. Only the unsent row
    // becomes claimable when its non-error deferral ends.
    expect(await isAvailable(claimedOnly)).toBe(false);
    expect(
      await env.readCommitted(
        "SELECT retry_attempts, retry_first_failed_at, retry_not_before, retry_gave_up_at FROM task_effects WHERE id = $1",
        [claimedOnly],
      ),
    ).toEqual([
      {
        retry_attempts: 0,
        retry_first_failed_at: null,
        retry_not_before: null,
        retry_gave_up_at: null,
      },
    ]);
    await makeAvailable(seeder, claimedOnly);
    await makeAvailable(seeder, dispatched);
    const afterSweep = await claimEffects(worker.db, { limit: 10 });
    expect(afterSweep.map((row) => row.id)).toEqual([claimedOnly]);

    await seeder.db.delete(taskEffects).where(eq(taskEffects.taskId, scope.taskId));

    await Promise.all([worker.end(), sweeper.end()]);
  });

  /* ── spec 9 ─────────────────────────────────────────────────────────── */

  it("follows the database clock for availability and expiry under a skewed process clock", async () => {
    const scope = await freshScope();
    const dueNow = await insertPendingEffect(seeder, {
      ...scope,
      kind: "worktree_cleanup",
      target: "due-now",
    });
    const dueLater = await insertPendingEffect(seeder, {
      ...scope,
      kind: "worktree_cleanup",
      target: "due-later",
      availableInSeconds: 3600,
    });

    const worker = await env.session("clock-worker");
    const sweeper = await env.session("clock-sweeper");

    await sweeper.query("BEGIN");
    const processNow = Date.now() + 24 * 60 * 60 * 1000;
    const clock = skewProcessClock(processNow);
    try {
      clock.assertNativeValues();
      await worker.db.transaction(async (tx) => {
        const dbNow = await taskStateDbNow(tx);
        const [expected] = await tx
          .select({ now: sql`now()`.mapWith(taskStates.phaseChangedAt) })
          .from(sql`(SELECT 1) AS clock`);
        expect(dbNow).toEqual(expected?.now);
        expect(dbNow.getTime()).not.toBe(processNow);
      });

      // A process clock a day ahead would make BOTH rows look due. `available_at
      // <= now()` is evaluated by the server, so only the genuinely-due one is.
      const claimed = await claimEffects(worker.db, { limit: 10 });
      expect(claimed.map((row) => row.id)).toEqual([dueNow]);

      // Same for expiry: the fresh 30s lease looks long expired to this process,
      // but `lease_expires_at < now()` is the server's comparison.
      const swept = await sweepExpiredLeases(sweeper.db, { limit: 10 });
      expect(swept).toMatchObject({ inspected: 0, rearmed: 0, ambiguous: 0 });
      expect((await effectState(dueNow))?.state).toBe("leased");

      // And the delayed row stays unavailable no matter what the process thinks.
      expect((await effectState(dueLater))?.state).toBe("pending");
      const stillLater = await env.readCommitted<{ future: boolean }>(
        "SELECT available_at > now() AS future FROM task_effects WHERE id = $1",
        [dueLater],
      );
      expect(stillLater[0]?.future).toBe(true);
    } finally {
      clock.restore();
      await sweeper.query("ROLLBACK");
      await Promise.all([worker.end(), sweeper.end()]);
    }
  });

  it("anchors a claim's lease expiry to the database clock, not the caller's", async () => {
    const scope = await freshScope();
    const effectId = await insertPendingEffect(seeder, {
      ...scope,
      kind: "worktree_cleanup",
      target: "ttl-anchor",
    });
    const worker = await env.session("ttl-worker");

    const anchoredDb = new Proxy(worker.db, {
      get(source, property, receiver): AppDb[keyof AppDb] {
        if (property !== "transaction")
          return Reflect.get(source, property, receiver) as AppDb[keyof AppDb];
        return <T>(body: (tx: never) => Promise<T>): Promise<T> =>
          worker.db.transaction(async (tx) => {
            const result = await body(tx as never);
            const proof = await tx.execute<{ anchored: boolean }>(sql`
              SELECT updated_at = ${dbNow()}
                AND lease_expires_at = ${dbNowPlus(sql`interval '30 seconds'`)} AS anchored
              FROM task_effects WHERE id = ${effectId}`);
            expect(proof.rows).toEqual([{ anchored: true }]);
            return result;
          });
      },
    });
    const clock = skewProcessClock(Date.now() - 24 * 60 * 60 * 1000);
    try {
      clock.assertNativeValues();
      const [claimed] = await claimEffects(anchoredDb, { limit: 1 });
      if (!claimed) throw new Error("claim returned nothing");
      const [lease] = await env.readCommitted<{
        ttl_seconds: string;
        millisecond_precision: boolean;
      }>(
        `SELECT extract(epoch from (lease_expires_at - updated_at))::text AS ttl_seconds,
                lease_expires_at = date_trunc('milliseconds', lease_expires_at)
                  AND updated_at = date_trunc('milliseconds', updated_at) AS millisecond_precision
           FROM task_effects WHERE id = $1`,
        [claimed.id],
      );
      expect(Number(lease?.ttl_seconds)).toBe(30);
      expect(lease?.millisecond_precision).toBe(true);
    } finally {
      clock.restore();
    }

    // Reproducible query-plan evidence: terminal history dominates the table,
    // while each claimable set stays tiny. PostgreSQL must satisfy both claim
    // shapes and the expiry sweep from their partial ordered indexes, without
    // scanning/sorting the terminal rows.
    const planScope = await freshScope();
    await seeder.query(
      `INSERT INTO task_effect_origins(task_id,origin_key,semantic_hash,effect_count)
       VALUES($1,'lifecycle:'||$2,repeat('b',64),20020)`,
      [planScope.taskId, planScope.lifecycleEventId],
    );
    await seeder.query(
      `INSERT INTO task_effects
         (id, origin_key, task_id, effect_kind, target, state, available_at,
          origin_cycle, payload)
       SELECT 'plan-terminal-' || n, 'lifecycle:'||$1, $2, 'worktree_cleanup',
              'plan-terminal-target-' || n, 'succeeded', now() - interval '1 day',
              1, '{}'::jsonb
       FROM generate_series(1, 20000) AS n`,
      [planScope.lifecycleEventId, planScope.taskId],
    );
    await seeder.query(
      `INSERT INTO task_effects
         (id, origin_key, task_id, effect_kind, target, state, available_at,
          origin_cycle, payload)
       SELECT 'plan-pending-' || n, 'lifecycle:'||$1, $2, 'worktree_cleanup',
              'plan-pending-target-' || n, 'pending', now() - interval '1 minute',
              1, '{}'::jsonb
       FROM generate_series(1, 10) AS n`,
      [planScope.lifecycleEventId, planScope.taskId],
    );
    await seeder.query(
      `INSERT INTO task_effects
         (id, origin_key, task_id, effect_kind, target, state, available_at,
          lease_token, lease_expires_at, attempts, attempt_state,
          origin_cycle, payload)
       SELECT 'plan-leased-' || n, 'lifecycle:'||$1, $2, 'worktree_cleanup',
              'plan-leased-target-' || n, 'leased', now() - interval '2 minutes',
              'plan-token-' || n, now() - interval '1 minute', 1, 'claimed',
              1, '{}'::jsonb
       FROM generate_series(1, 10) AS n`,
      [planScope.lifecycleEventId, planScope.taskId],
    );
    await seeder.query("ANALYZE task_effects");

    const kindClaimPlan = await seeder.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
       SELECT id FROM task_effects
       WHERE state = 'pending' AND available_at <= now()
         AND effect_kind IN ('worktree_cleanup')
       ORDER BY available_at, id
       FOR UPDATE SKIP LOCKED
       LIMIT 5`,
    );
    const genericClaimPlan = await seeder.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
       SELECT id FROM task_effects
       WHERE state = 'pending' AND available_at <= now()
       ORDER BY available_at, id
       FOR UPDATE SKIP LOCKED
       LIMIT 5`,
    );
    const expiryPlan = await seeder.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
       SELECT id FROM task_effects
       WHERE state = 'leased' AND lease_expires_at < now()
       ORDER BY lease_expires_at, id
       FOR UPDATE SKIP LOCKED
       LIMIT 5`,
    );
    const planText = (rows: readonly { "QUERY PLAN": string }[]) =>
      rows.map((row) => row["QUERY PLAN"]).join("\n");
    const kindClaimText = planText(kindClaimPlan);
    const genericClaimText = planText(genericClaimPlan);
    const expiryText = planText(expiryPlan);
    expect(kindClaimText).toContain("Index Scan using task_effects_pending_kind_claim_idx");
    expect(genericClaimText).toContain("Index Scan using task_effects_pending_claim_idx");
    expect(expiryText).toContain("Index Scan using task_effects_lease_expires_at_idx");
    for (const evidence of [kindClaimText, genericClaimText, expiryText]) {
      expect(evidence).not.toContain("Seq Scan on task_effects");
      expect(evidence).not.toContain("Sort");
      expect(evidence).toContain("Buffers:");
    }

    await worker.end();
  });
});

/**
 * Every claim statement is sent unnamed and planned per call. Its planning
 * memory sets each app backend's retained malloc high-water, so these budgets
 * bound what one claim can leave behind on a pool connection.
 */
describePostgres("task effect claim planning memory", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixture: ProjectFixture;
  const session = [{ runtimeId: "runtime-1", connectionId: "c1", activeConnectionSeq: 1 }];

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "effect-plans", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    fixture = await seedProjectFixture(seeder);
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  // Independent mixed DB lease emitted by plain main 881a30de65be175a5e093d72558e9e40e2232129.
  // Freeze the SQL, not its version-sensitive allocation or the current builders.
  // EXPLAIN (without ANALYZE) never executes this reference UPDATE.
  const mainDbLeaseReference = readFileSync(
    new URL("../fixtures/task-effects-main-db-lease.sql", import.meta.url),
    "utf8",
  );

  async function planningMemoryKb(statement: string): Promise<number> {
    const [row] = await seeder.query<{ "QUERY PLAN": [{ Planning: { "Memory Used": number } }] }>(
      `EXPLAIN (GENERIC_PLAN, MEMORY, FORMAT JSON) ${statement}`,
    );
    const kb = row?.["QUERY PLAN"][0]?.Planning["Memory Used"];
    if (typeof kb !== "number" || !Number.isFinite(kb) || kb <= 0)
      throw new Error("EXPLAIN must report positive finite planning memory");
    return kb;
  }

  async function mixedDbLeasePlanningKb(statement: string) {
    // Shadow only the runtime relation for the frozen plan. Its referenced
    // columns and id index match the historical schema; EXPLAIN never performs
    // the reference UPDATE. Use the same backend/settings for both queries.
    await seeder.query("BEGIN");
    try {
      await seeder.query(`
        CREATE TEMP TABLE runtimes (
          id text PRIMARY KEY,
          owner_type text NOT NULL,
          owner_id text NOT NULL,
          scoped_account_id text,
          status text NOT NULL,
          connected_at timestamptz,
          active_connection_id text,
          active_connection_seq bigint,
          connection_lease_at timestamptz,
          CHECK (owner_type = 'account' OR scoped_account_id IS NOT NULL)
        ) ON COMMIT DROP;
        INSERT INTO pg_temp.runtimes
        SELECT id,
               CASE WHEN assignee_user_id IS NULL THEN 'account' ELSE 'user' END,
               coalesce(assignee_user_id, account_id),
               CASE WHEN assignee_user_id IS NOT NULL THEN account_id END,
               status, connected_at, active_connection_id, active_connection_seq, connection_lease_at
        FROM public.runtimes;
      `);
      await planningMemoryKb(mainDbLeaseReference);
      const referenceKb = await planningMemoryKb(mainDbLeaseReference);
      await seeder.query("DROP TABLE pg_temp.runtimes");
      return { currentKb: await planningMemoryKb(statement), referenceKb };
    } finally {
      await seeder.query("ROLLBACK");
    }
  }

  /** Planning kB of each statement `claimEffects` sends that reads `task_effects`. */
  async function claimPlanningKb(options: Parameters<typeof claimEffects>[1]) {
    const issued: string[] = [];
    const claimer = await env.session("plan-claimer", {
      onQuery: (query) => {
        if (query.includes("task_effects")) issued.push(query);
      },
    });
    try {
      await claimEffects(claimer.db, options);
    } finally {
      await claimer.end();
    }
    const planned: { statement: string; kb: number }[] = [];
    for (const statement of issued) {
      planned.push({ statement, kb: await planningMemoryKb(statement) });
    }
    return planned;
  }

  it("plans no routed statement when nothing is pending", async () => {
    for (const options of [
      { limit: 4, lane: "db" as const },
      { limit: 4, localSessions: session },
    ]) {
      const planned = await claimPlanningKb(options);
      // The probe finds nothing due, so the lease is never sent.
      expect(planned).toHaveLength(1);
      for (const { kb } of planned) expect(kb).toBeLessThanOrEqual(512);
    }
  });

  it("keeps a routed explicit-id handoff and a full mixed claim within budget", async () => {
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 1 });
    const lifecycleEventId = await loadBaselineLifecycleEvent(seeder, taskId);
    await seeder.db.insert(runtimes).values({
      id: "runtime-1",
      accountId: fixture.accountId,
      name: "runtime-1",
      apiKeyHash: "f".repeat(64),
      status: "connected",
    });
    await seedRuntimeAuthorityGates(seeder.db);
    const future = await insertPendingEffect(seeder, {
      taskId,
      lifecycleEventId,
      kind: "runtime_spawn",
      target: "7",
      runtimeId: "runtime-1",
      availableInSeconds: 3600,
    });
    const handoff = await claimPlanningKb({ limit: 4, effectIds: [future], localSessions: [] });
    // Nothing is due, so no lease is planned: probes, the foreign select and the
    // recipient read that writes the wakeup.
    expect(handoff.filter(({ statement }) => statement.includes("runtimes"))).toHaveLength(2);
    expect(handoff.some(({ statement }) => statement.includes("UPDATE task_effects"))).toBe(false);
    for (const { kb } of handoff) expect(kb).toBeLessThanOrEqual(1700);
    // The wakeup carries the deadline as a JS Date, so it matches to the millisecond.
    const [wake] = await env.readCommitted<{ due: boolean }>(
      `SELECT abs(extract(epoch FROM w.due_at - e.available_at)) < 0.001 AS due
       FROM scheduler_wakeups w, task_effects e
       WHERE w.runtime_id = 'runtime-1' AND e.id = $1`,
      [future],
    );
    expect(wake?.due).toBe(true);
    await seeder.query("DELETE FROM task_effects WHERE id = $1", [future]);

    for (const kind of taskEffectKindEnum) {
      if (kind === "result_publish") continue;
      await insertPendingEffect(seeder, {
        taskId,
        lifecycleEventId,
        kind,
        target: kind,
        agentId: kind === "runtime_wake" ? "8" : "7",
      });
    }
    await seeder.query(
      `INSERT INTO task_effects (id, origin_key, task_id, effect_kind, target, state, available_at,
         origin_cycle, payload, result_publish_stage, result_publish_call_attempts)
       VALUES ($1, 'lifecycle:'||$2, $3, 'result_publish', 'publish', 'pending', now(), 1, '{}', 'intent', 0)`,
      [ulid(), lifecycleEventId, taskId],
    );
    await seeder.query(
      `UPDATE task_effects SET retry_first_failed_at = now() - interval '1 hour', retry_attempts = 1
       WHERE task_id = $1 AND effect_kind IN ('runtime_spawn', 'agent_spawn_request', 'db_repair')`,
      [taskId],
    );
    // Every kind pending with failed spawn demand: bound each statement, not the sum.
    for (const options of [
      { limit: 4, lane: "db" as const },
      { limit: 4, localSessions: session },
    ]) {
      const planned = await claimPlanningKb(options);
      // The lease reuses the probe's rows: one probe per claim.
      expect(planned.length).toBeGreaterThanOrEqual(3);
      const dbLeases = planned.filter(({ statement }) =>
        /^update "task_effects" set /i.test(statement),
      );
      if (options.lane === "db") expect(dbLeases).toHaveLength(1);
      for (const { statement, kb } of planned) {
        if (options.lane === "db" && statement === dbLeases[0]?.statement) {
          // Warm the reference's catalogs before comparing both query shapes
          // on this same backend/schema/settings. Minor-version allocations
          // affect the independent reference too; application growth must not.
          const { currentKb, referenceKb } = await mixedDbLeasePlanningKb(statement);
          console.info("Mixed DB lease planning memory (kB)", { currentKb, referenceKb });
          expect(
            currentKb,
            `Mixed DB lease ${currentKb}kB exceeds frozen main reference ${referenceKb}kB`,
          ).toBeLessThanOrEqual(referenceKb);
        } else {
          expect(kb).toBeLessThanOrEqual(options.lane === "db" ? 6400 : 6100);
        }
      }
    }
  });
});
