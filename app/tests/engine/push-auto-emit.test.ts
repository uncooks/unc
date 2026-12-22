import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";
import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
/**
 * Guards: an auto push whose start the runtime rejects lands one
 * `SystemPushFailed` row through its `git_push` effect and restores `dirty`.
 * A benign refusal to start appends nothing.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, events, gitPushRequests, projects, runtimes, tasks } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";
import { createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", { spy: true });

import { isRuntimeConnected } from "@/server/runtime/connection";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { pushCoordinatorIfDirty } from "@/server/engine/push";

beforeEach(() => {
  checkedSpyOn(commands, "sendRuntimeCommand");
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);
  vi.mocked(connection.authorityForRuntime).mockImplementation(
    currentRuntimeConnectionMock(connection).authorityForRuntime,
  );

  process.env.VITEST = "true";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockReset().mockImplementation(acceptRuntimeCommand);
});

async function attachConnectedRuntime(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
): Promise<void> {
  const taskRow = (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
  if (!taskRow) throw new Error("no task");
  const [project] = await db.select().from(projects).where(eq(projects.id, taskRow.projectId));
  if (!project) throw new Error("no project");
  const { runtimeId } = await createTestRuntime(db, {
    accountId: project.accountId,
    name: "rt",
  });
  await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  // Pin the coordinator to that runtime.
  await db
    .update(agents)
    .set({
      runtimeId,
      turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
    })
    .where(eq(agents.taskId, taskId));
}

describe("pushCoordinatorIfDirty failure events", () => {
  it("emits SystemPushFailed when the runtime ack is rejected (non-benign)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldVerifiedGitTask(db, { coordinatorState: "idle", withWorker: false });
      await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));
      await attachConnectedRuntime(db, s.taskId);

      vi.mocked(sendRuntimeCommand).mockRejectedValue(
        new CommandAckRejectedError(
          "cmd-1",
          "git push origin b1 failed: exit status: 128: gnutls_handshake() failed",
        ),
      );

      const result = await pushCoordinatorIfDirty(db, s.taskId);
      expect(result).toEqual({ started: true });
      const [row] = await db.select().from(gitPushRequests);
      expect(row).toMatchObject({ state: "failed", origin: "auto", sendAttempts: 1 });

      if (!row?.ownerEffectId) throw new Error("Auto push owner effect missing");
      const pushFailures = async () =>
        (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
          (e) => e.eventType === "SystemPushFailed",
        );
      const failures = await pushFailures();
      expect(failures).toMatchObject([
        {
          dedupeKey: `auto-push-failed:${row.ownerEffectId}`,
          payload: {
            type: "SystemPushFailed",
            reason: `${publicFailureReason("push_refused")}. Details: Internal server error`,
          },
        },
      ]);
      await runEffectSweep(db, { effectIds: [row.ownerEffectId], kinds: ["git_push"] });
      expect(await pushFailures()).toEqual(failures);

      // dirty was restored so the next attempt can retry.
      const t = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      expect(t[0]?.dirty).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT emit when the failure reason is benign (runtime-disconnected)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldVerifiedGitTask(db, { coordinatorState: "idle", withWorker: false });
      await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));
      await attachConnectedRuntime(db, s.taskId);

      // Toggle the mock so isRuntimeConnected returns false → benign reason.
      vi.mocked(isRuntimeConnected).mockReturnValue(false);

      const result = await pushCoordinatorIfDirty(db, s.taskId);
      expect(result).toEqual({ started: false, reason: "runtime-disconnected" });

      const evs = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(evs.filter((e) => e.eventType === "SystemPushFailed")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
