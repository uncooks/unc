import { flushBackgroundWork } from "@/server/engine/background";
import { afterEach, beforeEach, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import type { WebSocket } from "ws";
import { taskEntityLazySliceEnum, type TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import { agents, taskCardChanges, tasks } from "@/server/db/schema";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { TEST_SPAWN_INCARNATION_ID, testSignalContext } from "../helpers/runtime-signal";

class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];

  send(data: string): void {
    this.sentMessages.push(data);
  }
}

function asWs(socket: MockWebSocket): WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types
  return socket as unknown as WebSocket;
}

type VisibleFieldSignal = Extract<
  Parameters<typeof handleRuntimeSignal>[0],
  {
    type:
      | "DevServerStarted"
      | "DevServerStopped"
      | "DevServerFailed"
      | "PlaywrightSessionsChanged"
      | "BranchStatus";
  }
>;

interface VisibleAgent {
  id: number;
  devServerUrl: string | null;
  playwrightSessions: { name: string; browser: string; startedAt: number }[];
  branchStatus: { ahead: number; behind: number; base: string } | null;
}

beforeEach(() => {
  process.env.VITEST = "true";
  resetUiHubForTests();
});

afterEach(() => {
  resetUiHubForTests();
});

it("versions and publishes every snapshot-visible runtime-only agent mutation once", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const scaffold = await scaffoldTask(db, {
      coordinatorState: "idle",
    });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: scaffold.accountId,
    });
    await db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
      .where(eq(agents.id, scaffold.coordinator.id));
    const socket = new MockWebSocket();
    registerUiTaskSubscriber(scaffold.taskId, asWs(socket), "verbose", {
      membershipId: scaffold.membershipId,
      accountId: scaffold.accountId,
      userId: scaffold.userId,
      projectId: scaffold.projectId,
    });

    const [initialTask] = await db
      .select({ cardChangeSeq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, scaffold.taskId));
    const initialJournal = await db
      .select()
      .from(taskCardChanges)
      .where(eq(taskCardChanges.taskId, scaffold.taskId));
    let expectedVersion = initialTask?.cardChangeSeq ?? 0;
    let expectedFrameCount = 0;

    const apply = async (signal: VisibleFieldSignal, expectedAgent: Partial<VisibleAgent>) => {
      await handleRuntimeSignal(
        { ...signal, executionGeneration: 0, spawnIncarnationId: TEST_SPAWN_INCARNATION_ID },
        testSignalContext({ runtimeId, signalId: crypto.randomUUID() }),
      );
      expectedVersion += 1;
      await flushBackgroundWork();

      const [task] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, scaffold.taskId));
      expect(task?.cardChangeSeq).toBe(expectedVersion);
      const journal = await db
        .select({ cardChangeSeq: taskCardChanges.cardChangeSeq })
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, scaffold.taskId))
        .orderBy(asc(taskCardChanges.cardChangeSeq));
      expect(journal).toHaveLength(
        initialJournal.length + expectedVersion - (initialTask?.cardChangeSeq ?? 0),
      );
      expect(journal.at(-1)?.cardChangeSeq).toBe(expectedVersion);

      const frames = socket.sentMessages
        .map((message) => JSON.parse(message) as { type?: string })
        .flatMap((message) =>
          message.type === "TaskEntityChanged" ? [message as TaskEntityChangeFrame] : [],
        );
      expectedFrameCount += 1;
      expect(frames).toHaveLength(expectedFrameCount);
      const frame = frames.at(-1);
      expect(frame?.toVersion).toBe(expectedVersion);
      expect(frame?.entity).toBeTypeOf("object");
      expect(frame?.fromVersion).toBeNull();
      expect(frame?.lazySlices).toEqual(taskEntityLazySliceEnum);
      expect(frame?.actions).toEqual(["task.actions"]);
      expect(frame?.agentPatch).toBeUndefined();

      const [visibleAgent] = await db
        .select({
          id: agents.id,
          devServerUrl: agents.devServerUrl,
          playwrightSessions: agents.playwrightSessions,
          branchStatus: agents.branchStatus,
        })
        .from(agents)
        .where(eq(agents.id, scaffold.coordinator.id));
      expect(visibleAgent).toMatchObject(expectedAgent);
    };
    const frameCount = () =>
      socket.sentMessages.filter(
        (message) => (JSON.parse(message) as { type?: string }).type === "TaskEntityChanged",
      ).length;
    // A repeat of the stored value writes no row, allocates no card version and
    // sends no frame.
    const applyUnchanged = async (signal: VisibleFieldSignal) => {
      await handleRuntimeSignal(
        { ...signal, executionGeneration: 0, spawnIncarnationId: TEST_SPAWN_INCARNATION_ID },
        testSignalContext({ runtimeId, signalId: crypto.randomUUID() }),
      );
      await flushBackgroundWork();
      const [task] = await db
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, scaffold.taskId));
      expect(task?.cardChangeSeq).toBe(expectedVersion);
      expect(frameCount()).toBe(expectedFrameCount);
    };

    await apply(
      {
        type: "DevServerStarted",
        agentId: String(scaffold.coordinator.id),
        devServerId: "dev-1",
        url: "http://localhost:3100",
      },
      { devServerUrl: "http://localhost:3100" },
    );
    await apply(
      {
        type: "DevServerStopped",
        agentId: String(scaffold.coordinator.id),
        devServerId: "dev-1",
      },
      { devServerUrl: null },
    );
    await apply(
      {
        type: "DevServerStarted",
        agentId: String(scaffold.coordinator.id),
        devServerId: "dev-2",
        url: "http://localhost:3200",
      },
      { devServerUrl: "http://localhost:3200" },
    );
    await apply(
      {
        type: "DevServerFailed",
        agentId: String(scaffold.coordinator.id),
        devServerId: "dev-2",
        error: "startup failed",
      },
      { devServerUrl: null },
    );
    const playwright = {
      type: "PlaywrightSessionsChanged" as const,
      agentId: String(scaffold.coordinator.id),
      sessions: [{ name: "browser", browser: "chromium", startedAt: 1_700_000_000_000 }],
    };
    await apply(playwright, {
      playwrightSessions: [{ name: "browser", browser: "chromium", startedAt: 1_700_000_000_000 }],
    });
    await applyUnchanged(playwright);
    const branch = {
      type: "BranchStatus" as const,
      agentId: String(scaffold.coordinator.id),
      branch: "unc/runtime-visible-fields/coordinator",
      baseBranch: "main",
      ahead: 2,
      behind: 1,
    };
    await apply(branch, { branchStatus: { ahead: 2, behind: 1, base: "main" } });
    await applyUnchanged(branch);
    await apply({ ...branch, ahead: 3 }, { branchStatus: { ahead: 3, behind: 1, base: "main" } });

    const [agent] = await db
      .select({ taskId: agents.taskId })
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    expect(agent?.taskId).toBe(scaffold.taskId);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
