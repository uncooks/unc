import * as runtimeHandshake from "@/server/runtime/signals/handshake";
import * as runtimeConnection from "@/server/runtime/connection";
import { seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, events, runtimes, runtimeSignalReceipts } from "@/server/db/schema";
import { authorityForRuntime, invalidateRuntimeSocketAuthority } from "@/server/runtime/connection";
import {
  isEphemeralRuntimeTelemetrySignal,
  runtimeSignalSchema,
  RUNTIME_SIGNAL_EXECUTION_IDENTITY,
  RUNTIME_SIGNAL_PROJECTION_STREAM,
} from "@/server/runtime/protocol";
import { RUNTIME_SIGNAL_AUTHORITY_CLASSIFICATION } from "@/server/runtime/signals";
import { withRuntimeReadiness } from "../helpers/runtime-readiness";
import {
  activeAgentsSignal,
  identifiedRuntimeSignal,
  signalEnvelope,
} from "../helpers/runtime-signal";
import { makeGate } from "../helpers/db-gate";
import { waitFor } from "../helpers/assert";

function catalog(model: string) {
  return {
    type: "AdapterCatalogUpdated" as const,
    adapters: [{ id: "codex" as const, name: "Codex", models: [{ efforts: [], id: model }] }],
  };
}
function telemetry(tokensUsed: number) {
  return identifiedRuntimeSignal({
    type: "ContextLength",
    agentId: "999",
    tokensUsed,
    tokensMax: 200_000,
  });
}

describe("runtime catalog snapshots", () => {
  it.each(["before-write", "before-commit"] as const)(
    "retries snapshot readiness in place after %s contention",
    async (failure) => {
      await withRuntimeReadiness(async (rig) => {
        const transaction = rig.db.transaction.bind(rig.db);
        const ready = vi.spyOn(runtimeConnection, "markRuntimeReady");
        const unready = vi.spyOn(runtimeConnection, "markRuntimeUnready");
        let transactions = 0;
        let readinessPhase = false;
        const finishReadiness = runtimeHandshake.markReconciledRuntimeReady;
        const boundary = vi
          .spyOn(runtimeHandshake, "markReconciledRuntimeReady")
          .mockImplementationOnce(async (...args) => {
            readinessPhase = true;
            try {
              return await finishReadiness(...args);
            } finally {
              readinessPhase = false;
            }
          });
        const spy = vi.spyOn(rig.db, "transaction").mockImplementation((run, config) => {
          if (!readinessPhase) return transaction(run, config);
          const attempt = ++transactions;
          // The snapshot commits first; only its following readiness transaction is retried.
          if (attempt === 2) {
            expect(runtimeConnection.localReadySessions()).toEqual([]);
            expect(unready).toHaveBeenCalledTimes(failure === "before-commit" ? 1 : 0);
          }
          // Reconnect jobs run only after the readiness transaction commits.
          return transaction(async (tx) => {
            if (attempt === 1 && failure === "before-write")
              throw Object.assign(new Error("readiness lock timeout"), { code: "55P03" });
            const value = await run(tx);
            if (attempt === 1) {
              expect(runtimeConnection.localReadySessions()).toHaveLength(1);
              throw Object.assign(new Error("readiness commit lock timeout"), { code: "55P03" });
            }
            return value;
          }, config).then((value) => {
            readinessPhase = false;
            return value;
          });
        });
        try {
          const id = rig.send(activeAgentsSignal([], rig.connectionId));
          await rig.ws.waitForReady();
          await waitFor(() => rig.completed.includes(id), {
            message: "readiness retried on the live socket",
          });
          expect(boundary).toHaveBeenCalledOnce();
          expect(transactions).toBe(2);
          expect(ready).toHaveBeenCalledTimes(failure === "before-commit" ? 2 : 1);
          expect(unready).toHaveBeenCalledTimes(failure === "before-commit" ? 1 : 0);
          expect(runtimeConnection.localReadySessions()).toEqual([
            {
              runtimeId: rig.runtimeId,
              connectionId: rig.connectionId,
              activeConnectionSeq: rig.activeConnectionSeq,
            },
          ]);
          expect(rig.ws.readyState).toBe(1);
          expect(
            await rig.db.select().from(events).where(eq(events.eventType, "RuntimeDisconnected")),
          ).toEqual([]);
        } finally {
          spy.mockRestore();
          boundary.mockRestore();
          ready.mockRestore();
          unready.mockRestore();
        }
      });
    },
  );

  it("retries a fenced catalog write in place without closing or overtaking its lane", async () => {
    await withRuntimeReadiness(async (rig) => {
      const authority = authorityForRuntime(rig.runtimeId);
      if (!authority) throw new Error("runtime authority missing");
      const gate = makeGate();
      const spy = vi.spyOn(authority, "assertHeld").mockImplementationOnce((): Promise<never> => {
        gate.arrive();
        return gate.released.then<never>(() => {
          throw Object.assign(new Error("lock timeout"), { code: "55P03" });
        });
      });
      try {
        const first = rig.send(catalog("first"));
        await waitFor(() => gate.wasReached(), { message: "catalog lock attempt" });
        const latest = rig.send(catalog("latest"));
        expect(rig.completed).not.toContain(first);
        expect(rig.completed).not.toContain(latest);
        gate.release();
        await waitFor(() => rig.completed.includes(latest), { message: "catalog retry committed" });
        expect(rig.completed.indexOf(first)).toBeLessThan(rig.completed.indexOf(latest));
        const [runtime] = await rig.db
          .select()
          .from(runtimes)
          .where(eq(runtimes.id, rig.runtimeId));
        expect(runtime?.availableAdapters).toEqual(catalog("latest").adapters);
        expect(rig.acks).not.toContain(first);
        expect(rig.acks).not.toContain(latest);
        expect(await rig.db.select().from(runtimeSignalReceipts)).toEqual([]);
      } finally {
        gate.release();
        spy.mockRestore();
      }
    });
  });

  it("commits RuntimeDraining after an in-place lock retry without an ACK", async () => {
    await withRuntimeReadiness(async (rig) => {
      const authority = authorityForRuntime(rig.runtimeId);
      if (!authority) throw new Error("runtime authority missing");
      const spy = vi
        .spyOn(authority, "assertHeld")
        .mockRejectedValueOnce(Object.assign(new Error("lock timeout"), { code: "55P03" }));
      try {
        const id = rig.send({ type: "RuntimeDraining" });
        await waitFor(() => rig.completed.includes(id), { message: "draining retry committed" });
        const [runtime] = await rig.db
          .select()
          .from(runtimes)
          .where(eq(runtimes.id, rig.runtimeId));
        expect(runtime?.drainingInstanceId).toBe(runtime?.activeInstanceId);
        expect(runtime?.drainingInstanceId).toBeTruthy();
        expect(rig.acks).not.toContain(id);
      } finally {
        spy.mockRestore();
      }
    });
  });

  it("registers a session-fenced ephemeral signal and rejects agent identity", () => {
    const snapshot = catalog("sol");
    expect(runtimeSignalSchema.parse(snapshot)).toEqual(snapshot);
    expect(isEphemeralRuntimeTelemetrySignal(snapshot)).toBe(true);
    expect(RUNTIME_SIGNAL_EXECUTION_IDENTITY.AdapterCatalogUpdated).toBe("none");
    expect(RUNTIME_SIGNAL_PROJECTION_STREAM.AdapterCatalogUpdated).toBe("signal_id_only");
    expect(RUNTIME_SIGNAL_AUTHORITY_CLASSIFICATION.AdapterCatalogUpdated).toBe("fenced");
    expect(runtimeSignalSchema.safeParse({ ...snapshot, executionGeneration: 1 }).success).toBe(
      false,
    );
  });

  it.each(["family", "version", "label", "resolvesTo"] as const)(
    "bounds optional %s model metadata on catalog snapshots",
    (field) => {
      for (const value of ["x", "x".repeat(256)]) {
        const snapshot = {
          type: "AdapterCatalogUpdated",
          adapters: [
            { id: "codex", name: "Codex", models: [{ efforts: [], id: "sol", [field]: value }] },
          ],
        };
        expect(runtimeSignalSchema.parse(snapshot)).toEqual(snapshot);
      }
      for (const value of ["", "x".repeat(257), null, 123]) {
        expect(
          runtimeSignalSchema.safeParse({
            type: "AdapterCatalogUpdated",
            adapters: [
              { id: "codex", name: "Codex", models: [{ efforts: [], id: "sol", [field]: value }] },
            ],
          }).success,
        ).toBe(false);
      }
    },
  );

  it("replaces the current session catalog with family metadata without events, receipts or ACKs", async () => {
    await withRuntimeReadiness(async (rig) => {
      const snapshot = {
        type: "AdapterCatalogUpdated" as const,
        adapters: [
          {
            id: "codex",
            name: "Codex",
            models: [
              {
                efforts: [],
                id: "sol",
                family: "sol",
                version: "6",
                label: "Sol",
                resolvesTo: "gpt-6-sol",
              },
              { efforts: [], id: "gpt-6-sol", family: "sol", version: "6", label: "Sol 6" },
            ],
          },
        ],
      };
      const id = rig.send(snapshot);
      await waitFor(() => rig.completed.includes(id), { message: "catalog snapshot applied" });
      const [row] = await rig.db.select().from(runtimes).where(eq(runtimes.id, rig.runtimeId));
      expect(row?.availableAdapters).toEqual(snapshot.adapters);
      expect(await rig.db.select().from(runtimeSignalReceipts)).toEqual([]);
      expect(await rig.db.select().from(events)).toEqual([]);
      await rig.flushFrames();
      expect(rig.acks).not.toContain(id);
      const emptyId = rig.send({ type: "AdapterCatalogUpdated", adapters: [] });
      await waitFor(() => rig.completed.includes(emptyId), { message: "empty snapshot applied" });
      const [empty] = await rig.db.select().from(runtimes).where(eq(runtimes.id, rig.runtimeId));
      expect(empty?.availableAdapters).toEqual([]);
    });
  });

  it.each(["connection id", "connection sequence"])(
    "rejects a stale %s catalog against the durable session",
    async (field) => {
      await withRuntimeReadiness(async (rig) => {
        const current = catalog("current/other-session").adapters;
        await rig.db
          .update(runtimes)
          .set({
            availableAdapters: current,
            ...(field === "connection id"
              ? { activeConnectionId: crypto.randomUUID() }
              : { activeConnectionSeq: rig.activeConnectionSeq + 1 }),
          })
          .where(eq(runtimes.id, rig.runtimeId));
        const id = rig.send(catalog("stale/model"));
        await waitFor(() => rig.completed.includes(id), {
          message: "stale catalog handler returned",
        });
        const [row] = await rig.db.select().from(runtimes).where(eq(runtimes.id, rig.runtimeId));
        expect(row?.availableAdapters).toEqual(current);
        expect(await rig.db.select().from(runtimeSignalReceipts)).toEqual([]);
        expect(rig.acks).not.toContain(id);
      });
    },
  );

  it.each(["frame", "byte"] as const)(
    "retains the latest catalog with the telemetry %s budget saturated",
    async (budget) => {
      const gate = makeGate();
      const seen: string[] = [];
      await withRuntimeReadiness(
        async (rig) => {
          try {
            rig.send(telemetry(1));
            await waitFor(() => gate.wasReached(), { message: "telemetry occupies the only slot" });
            const dropped = rig.send(telemetry(2));
            const replaced = rig.send(catalog("pending/first"));
            const latest = rig.send(catalog("pending/latest"));
            await rig.flushFrames();
            expect(rig.completed).not.toContain(latest);
            gate.release();
            await waitFor(() => rig.completed.includes(latest), {
              message: "dedicated catalog slot drained",
            });
            const [row] = await rig.db
              .select()
              .from(runtimes)
              .where(eq(runtimes.id, rig.runtimeId));
            expect(row?.availableAdapters).toEqual(catalog("pending/latest").adapters);
            expect(seen).not.toContain(dropped);
            expect(seen).not.toContain(replaced);
            expect(seen).toContain(latest);
          } finally {
            gate.release();
          }
        },
        {
          admission: {
            limits:
              budget === "frame"
                ? { maxPendingTelemetryFrames: 1 }
                : {
                    maxPendingTelemetryBytes: Buffer.byteLength(
                      JSON.stringify(signalEnvelope(telemetry(1))),
                    ),
                  },
          },
          observeSignal: async (signal, ctx) => {
            seen.push(ctx.signalId);
            if (signal.type === "ContextLength" && signal.tokensUsed === 1) {
              gate.arrive();
              await gate.released;
            }
          },
        },
      );
    },
  );

  it("keeps a replacement arriving while catalog application is awaiting", async () => {
    const gate = makeGate();
    const observed: string[] = [];
    await withRuntimeReadiness(
      async (rig) => {
        try {
          const first = rig.send(catalog("applying/first"));
          await waitFor(() => gate.wasReached(), { message: "first catalog apply entered" });
          const replaced = rig.send(catalog("applying/intermediate"));
          const latest = rig.send(catalog("applying/latest"));
          await rig.flushFrames();
          gate.release();
          await waitFor(() => rig.completed.includes(latest), {
            message: "replacement applied after awaited snapshot",
          });
          expect(observed).toEqual([first, latest]);
          expect(rig.completed).not.toContain(replaced);
          const [row] = await rig.db.select().from(runtimes).where(eq(runtimes.id, rig.runtimeId));
          expect(row?.availableAdapters).toEqual(catalog("applying/latest").adapters);
        } finally {
          gate.release();
        }
      },
      {
        observeSignal: async (signal, ctx) => {
          if (signal.type !== "AdapterCatalogUpdated") return;
          observed.push(ctx.signalId);
          if (signal.adapters[0]?.models[0]?.id === "applying/first") {
            gate.arrive();
            await gate.released;
          }
        },
      },
    );
  });

  it("discards the queued catalog when its socket is invalidated before drain", async () => {
    const gate = makeGate();
    const observed: string[] = [];
    await withRuntimeReadiness(
      async (rig) => {
        try {
          const busy = rig.send(telemetry(1));
          await waitFor(() => gate.wasReached(), {
            message: "serialized lane parked before catalog drain",
          });
          const pending = rig.send(catalog("obsolete/pending"));
          await rig.flushFrames();
          const replacement = catalog("replacement/current").adapters;
          await rig.db
            .update(runtimes)
            .set({
              availableAdapters: replacement,
              activeConnectionId: crypto.randomUUID(),
              activeConnectionSeq: rig.activeConnectionSeq + 1,
            })
            .where(eq(runtimes.id, rig.runtimeId));
          const closed = new Promise<void>((resolve) =>
            rig.ws.once("close", () => {
              resolve();
            }),
          );
          invalidateRuntimeSocketAuthority(
            rig.runtimeId,
            rig.connectionId,
            rig.activeConnectionSeq,
            "readiness test takeover",
          );
          gate.release();
          await closed;
          await waitFor(() => rig.completed.includes(busy), {
            message: "parked handler finished after takeover",
          });
          expect(observed).not.toContain(pending);
          const [row] = await rig.db.select().from(runtimes).where(eq(runtimes.id, rig.runtimeId));
          expect(row?.availableAdapters).toEqual(replacement);
        } finally {
          gate.release();
        }
      },
      {
        observeSignal: async (signal, ctx) => {
          observed.push(ctx.signalId);
          if (signal.type === "ContextLength") {
            gate.arrive();
            await gate.released;
          }
        },
      },
    );
  });
});

describe("spawn progress telemetry", () => {
  it("validates bounded progress and requires exact spawn identity", () => {
    const signal = {
      type: "SpawnProgress",
      agentId: "1",
      executionGeneration: 0,
      spawnIncarnationId: crypto.randomUUID(),
      phase: "cloning",
      percent: 42,
    } as const;
    expect(runtimeSignalSchema.parse(signal)).toEqual(signal);
    expect(isEphemeralRuntimeTelemetrySignal(signal)).toBe(true);
    expect(RUNTIME_SIGNAL_PROJECTION_STREAM.SpawnProgress).toBe("signal_id_only");
    expect(RUNTIME_SIGNAL_EXECUTION_IDENTITY.SpawnProgress).toBe("process");
    expect(RUNTIME_SIGNAL_AUTHORITY_CLASSIFICATION.SpawnProgress).toBe("fenced");
    for (const percent of [-1, 101, 0.5])
      expect(runtimeSignalSchema.safeParse({ ...signal, percent }).success).toBe(false);
    expect(
      runtimeSignalSchema.safeParse({ ...signal, spawnIncarnationId: undefined }).success,
    ).toBe(false);
  });

  it("relays only current process-less nonterminal incarnations without events, receipts or ACKs", async () => {
    const hub = await import("@/server/ui/hub");
    const publish = vi.spyOn(hub, "publishUiTaskRaw").mockResolvedValue(undefined);
    try {
      await withRuntimeReadiness(async (rig) => {
        const incarnation = crypto.randomUUID();
        const seeded = await seedWorkflowWithTwoAgents(rig.db, {
          workerRuntimeId: rig.runtimeId,
          coordinatorRuntimeId: rig.runtimeId,
          executionIdentity: {
            executionGeneration: 0,
            spawnIncarnationId: incarnation,
            turnEpoch: 0,
          },
        });
        await rig.db
          .update(agents)
          .set({ state: "errored", pid: null })
          .where(eq(agents.id, seeded.workerAgentId));
        publish.mockClear();
        const before = await rig.db.select().from(events);
        const progress = {
          type: "SpawnProgress" as const,
          agentId: String(seeded.workerAgentId),
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          phase: "cloning" as const,
          percent: 42,
        };
        const send = async (signal: typeof progress) => {
          const id = rig.send(signal);
          await waitFor(() => rig.completed.includes(id), { message: "spawn telemetry handled" });
          expect(rig.acks).not.toContain(id);
        };
        await send(progress);
        expect(publish).toHaveBeenCalledTimes(1);
        expect(publish.mock.calls[0]?.slice(1)).toEqual([
          seeded.taskId,
          JSON.stringify({ ...progress, type: "spawnProgress" }),
        ]);
        await send({ ...progress, spawnIncarnationId: crypto.randomUUID() });
        await send({ ...progress, executionGeneration: 1 });
        await rig.db.update(agents).set({ pid: 123 }).where(eq(agents.id, seeded.workerAgentId));
        await send(progress);
        await rig.db
          .update(agents)
          .set({ pid: null, runtimeSpawnTerminalIncarnationId: incarnation })
          .where(eq(agents.id, seeded.workerAgentId));
        await send(progress);
        await rig.db
          .update(agents)
          .set({ runtimeSpawnTerminalIncarnationId: null })
          .where(eq(agents.id, seeded.workerAgentId));
        await rig.db
          .update(runtimes)
          .set({ activeConnectionId: crypto.randomUUID() })
          .where(eq(runtimes.id, rig.runtimeId));
        await send(progress);
        expect(publish).toHaveBeenCalledTimes(1);
        expect(await rig.db.select().from(events)).toEqual(before);
        expect(await rig.db.select().from(runtimeSignalReceipts)).toEqual([]);
      });
    } finally {
      publish.mockRestore();
    }
  });
});
