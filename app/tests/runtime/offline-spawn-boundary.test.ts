import { RuntimeGitProvider } from "@/server/git/provider";
import { fixtureGitProbe, seedVerifiedGitTaskAgents } from "../helpers/verified-git-execution";
import { seedAccount } from "../helpers/secrets";
import { flushBackgroundWork } from "@/server/engine/background";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { expect, it, onTestFinished, vi } from "vitest";
import { agents, runtimes, taskEffects, taskStates } from "@/server/db/schema";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { armAgentSpawnRepairInTransaction } from "@/server/engine/spawn-repair";
import { authorityForRuntime } from "@/server/runtime/connection";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { scaffoldTask } from "../helpers/fixtures";
import { withRuntimeReadiness } from "../helpers/runtime-readiness";
import { activeAgentsSignal, TEST_STREAM_EPOCH } from "../helpers/runtime-signal";
import { waitFor, must } from "../helpers/assert";

it.each([false, true])(
  "waits without charging after the durable spawn marker, pause=%s",
  async (paused) => {
    process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
    process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
    await withRuntimeReadiness(
      async ({ db, runtimeId, connectionId, ws, send, completed, disconnect }) => {
        const snapshotId = send(
          activeAgentsSignal([], connectionId, {
            streamEpoch: TEST_STREAM_EPOCH,
            stateSequenceHighWater: 0,
          }),
        );
        await waitFor(() => completed.includes(snapshotId), {
          message: "initial process snapshot reconciled",
        });
        const f = await scaffoldTask(db, { withWorker: true, workerState: "unknown" });
        await seedVerifiedGitTaskAgents(db, f);
        const probe = vi
          .spyOn(RuntimeGitProvider.prototype, "probe")
          .mockImplementation(fixtureGitProbe);
        onTestFinished(() => {
          probe.mockRestore();
        });
        const worker = must(f.worker, "worker");
        const foreign = await seedAccount(db, { slug: `foreign-${runtimeId}` });
        // Hold local transport admission until the delivery has durable socket-free demand.
        await db.update(runtimes).set({ accountId: foreign.id }).where(eq(runtimes.id, runtimeId));
        // Crash recovery's charged demand; a parked agent's lazy start would spend nothing.
        await armAgentSpawnRepairInTransaction(db, {
          taskId: f.taskId,
          agentId: worker.id,
          executionGeneration: 0,
          restartBudget: "charge",
        });
        await deliverOrQueueToAgent(db, {
          taskId: f.taskId,
          targetAgentId: worker.id,
          payload: "validate after reconnect",
          interruptAfterInput: false,
          kind: "review_notice",
        });
        // Finish the ineligible background attempt before restoring runtime admission.
        await flushBackgroundWork();
        const parent = must(
          (
            await db
              .select()
              .from(taskEffects)
              .where(
                and(
                  eq(taskEffects.taskId, f.taskId),
                  eq(taskEffects.effectKind, "agent_spawn_request"),
                ),
              )
          )[0],
          "spawn request",
        );
        await db.update(runtimes).set({ accountId: f.accountId }).where(eq(runtimes.id, runtimeId));
        await db
          .update(taskEffects)
          .set({ availableAt: new Date() })
          .where(eq(taskEffects.id, parent.id));
        const parentOptions = { effectIds: [parent.id] };
        expect(
          await runEffectSweep(db, {
            ...parentOptions,
            now: await effectRetryClock(db, parentOptions),
          }),
        ).toMatchObject({ completed: 1 });
        const child = must(
          (
            await db
              .select()
              .from(taskEffects)
              .where(
                and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
              )
          )[0],
          "child",
        );
        const command = vi.fn();
        ws.on("message", (raw: Buffer) => {
          const parsed = z.object({ kind: z.string() }).parse(JSON.parse(raw.toString()));
          if (parsed.kind === "command") command();
        });
        let marked = false;
        expect(
          await runEffectSweep(db, {
            effectIds: [child.id],
            afterRuntimeDispatchMarked: async (effect) => {
              marked = true;
              expect(effect).toMatchObject({ attemptState: "dispatched" });
              expect(effect.autoStartChargedAt).not.toBeNull();
              expect(
                (await db.select().from(agents).where(eq(agents.id, worker.id)))[0],
              ).toMatchObject({ autoStartCount: 1 });
              if (paused) {
                await db
                  .update(taskStates)
                  .set({ pausedAt: new Date(), pausedBy: f.userId })
                  .where(eq(taskStates.taskId, f.taskId));
              } else {
                await disconnect();
                expect(authorityForRuntime(runtimeId)).toBeNull();
              }
              // The actual send fence now observes the disconnected runtime session.
            },
          }),
        ).toMatchObject({ claimed: 1, failed: 0, completed: 0 });
        expect(marked).toBe(true);
        expect(command).not.toHaveBeenCalled();
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, child.id)))[0],
        ).toMatchObject({
          state: "pending",
          attemptState: "claimed",
          dispatchedAt: null,
          autoStartChargedAt: null,
          retryAttempts: 0,
          retryFirstFailedAt: null,
        });
        expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]).toMatchObject({
          state: "unknown",
          pid: null,
          autoStartCount: 0,
        });
      },
    );
  },
);
