import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";

vi.mock("@/server/engine/lifecycle", { spy: true });

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  return {
    ...actual,
    authorityForRuntime: vi
      .spyOn(actual, "authorityForRuntime")
      .mockImplementation((runtimeId: string) => ({
        runtimeId,
        connectionId: "effect-test-connection",
        activeConnectionSeq: 1,
        assertHeld: vi.fn(() => Promise.resolve()),
        runFenced: (db, mutate) => db.transaction(mutate),
      })),
  };
});

import { agents, runtimes, taskEffects, taskStates } from "@/server/db/schema";
import { authorityForRuntime } from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { respawnAgent } from "@/server/engine/lifecycle";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import {
  resolveEffectiveFirstStartLaunchSpec,
  supportsEffectiveFirstStartLaunch,
} from "@/server/task-state/effective-launch";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

describe("first-start effective launch effect routing", () => {
  beforeEach(() => {
    vi.mocked(respawnAgent).mockReset().mockResolvedValue(undefined);
  });

  it("launch retains its selection across compatible catalog changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const adapters = [
        {
          id: "codex" as const,
          name: "Codex",
          models: [{ id: "sol", efforts: ["low", "medium"] }],
        },
      ];
      const runtime = await createTestRuntime(db, {
        accountId: scaffold.accountId,
        availableAdapters: adapters,
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: "effect-connection-a",
          activeConnectionSeq: 1,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, runtime.runtimeId));
      const [runtimeRow] = await db
        .select()
        .from(runtimes)
        .where(eq(runtimes.id, runtime.runtimeId));
      if (!runtimeRow) throw new Error("runtime fixture missing");
      const effectiveLaunch = await resolveEffectiveFirstStartLaunchSpec({
        runtimeId: runtimeRow.id,
        activeConnectionId: runtimeRow.activeConnectionId,
        activeConnectionSeq: runtimeRow.activeConnectionSeq,
        availableAdapters: runtimeRow.availableAdapters,
        config: { type: "codex", model: "sol", effort: "medium" },
      });
      expect(effectiveLaunch.catalogHashVersion).toBe(2);
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({
          runtimeId: runtime.runtimeId,
          agentConfig: { type: "codex", model: "sol", effort: "medium" },
          turnIncarnationId: incarnation,
        })
        .where(eq(agents.id, scaffold.coordinator.id));
      const [state] = await db
        .select({ lastLifecycleEventId: taskStates.lastLifecycleEventId })
        .from(taskStates)
        .where(eq(taskStates.taskId, scaffold.taskId));
      if (!state) throw new Error("task state fixture missing");
      const [effect] = await db
        .insert(taskEffects)
        .values({
          id: ulid(),
          originKey: `lifecycle:${state.lastLifecycleEventId}`,
          taskId: scaffold.taskId,
          effectKind: "runtime_spawn",
          target: String(scaffold.coordinator.id),
          runtimeId: runtime.runtimeId,
          agentId: String(scaffold.coordinator.id),
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          state: "leased",
          leaseToken: "effect-lease",
          leaseExpiresAt: new Date(Date.now() + 30_000),
          originCycle: 1,
          payload: {
            requestId: ulid(),
            effectiveLaunch,
          },
        })
        .returning();
      if (!effect) throw new Error("spawn effect fixture missing");
      const handler = EFFECT_HANDLERS.runtime_spawn;
      vi.mocked(authorityForRuntime).mockReturnValue(
        sessionAuthority(runtime.runtimeId, "effect-connection-a", 1),
      );

      const firstOutcome = await handler(effect, { db });
      expect(firstOutcome, JSON.stringify(firstOutcome)).toMatchObject({
        outcome: "ambiguous",
        detail: { kind: "spawn_ack_without_evidence" },
      });
      expect(vi.mocked(respawnAgent).mock.lastCall?.[2]?.spawnAttempt?.effectiveLaunch).toEqual(
        effectiveLaunch,
      );

      await db
        .update(runtimes)
        .set({ activeConnectionId: "effect-connection-b", activeConnectionSeq: 2 })
        .where(eq(runtimes.id, runtime.runtimeId));
      vi.mocked(authorityForRuntime).mockReturnValue(
        sessionAuthority(runtime.runtimeId, "effect-connection-b", 2),
      );
      await expect(handler(effect, { db })).resolves.toMatchObject({
        outcome: "ambiguous",
        detail: { kind: "spawn_ack_without_evidence" },
      });

      await db
        .update(runtimes)
        .set({
          availableAdapters: [
            {
              id: "codex",
              name: "Codex",
              models: [
                {
                  id: "sol",
                  family: "sol",
                  resolvesTo: "gpt-6-sol",
                  label: "Sol",
                  efforts: ["low", "medium"],
                },
                { id: "gpt-6-sol", family: "sol", version: "6", efforts: ["high"] },
              ],
            },
            { id: "opencode", name: "OpenCode", models: [{ id: "another-model" }] },
          ],
        })
        .where(eq(runtimes.id, runtime.runtimeId));
      await expect(handler(effect, { db })).resolves.toMatchObject({
        outcome: "ambiguous",
        detail: { kind: "spawn_ack_without_evidence" },
      });
      expect(vi.mocked(respawnAgent).mock.lastCall?.[2]?.spawnAttempt?.effectiveLaunch).toEqual(
        effectiveLaunch,
      );
      vi.mocked(respawnAgent).mockClear();
      await db
        .update(runtimes)
        .set({
          availableAdapters: [
            {
              id: "codex",
              name: "Codex",
              models: [{ id: "sol", efforts: ["low", "medium", "high"] }],
            },
          ],
        })
        .where(eq(runtimes.id, runtime.runtimeId));
      await expect(handler(effect, { db })).resolves.toMatchObject({
        outcome: "ambiguous",
        detail: { kind: "spawn_ack_without_evidence" },
      });
      expect(vi.mocked(respawnAgent).mock.lastCall?.[2]?.spawnAttempt?.effectiveLaunch).toEqual(
        effectiveLaunch,
      );
      expect(
        supportsEffectiveFirstStartLaunch(effectiveLaunch, [
          { id: "codex", name: "Codex", models: [{ id: "sol", efforts: ["low", "high"] }] },
        ]),
      ).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
