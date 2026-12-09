import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, pendingAgentInputs } from "@/server/db/schema";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";

type Db = Awaited<ReturnType<typeof createTestDatabase>>["db"];

let queryFromRuntimeWait: (() => Promise<void>) | null = null;

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  getConnectedRuntimeIds: vi.fn((): string[] => []),
}));

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof actual.sendRuntimeCommand>) => {
        await queryFromRuntimeWait?.();
        return acceptRuntimeCommand(...args);
      },
    ),
  };
});

function context(db: Db, scaffold: Awaited<ReturnType<typeof scaffoldTask>>) {
  return {
    db,
    session: {
      session: {
        id: "external-wait-session",
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "external-wait-token",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "Runtime Wait Test",
        email: "runtime-wait@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

beforeEach(() => {
  process.env.VITEST = "true";
  queryFromRuntimeWait = null;
});

describe("task orchestration external waits", () => {
  it("commits reset mutations before executeStopAgent waits on the runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "working",
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: scaffold.accountId,
      });
      await db
        .update(agents)
        .set({
          runtimeId,
          pid: 9102,
          turnIncarnationId: "00000000-0000-4000-8000-000000009102",
        })
        .where(eq(agents.id, scaffold.coordinator.id));
      await db.insert(pendingAgentInputs).values({
        id: "reset-external-wait-row",
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        payload: "purge after the stop wait",
        kind: "review_notice",
      });

      let observedState: string | null = null;
      queryFromRuntimeWait = async () => {
        const [row] = await db
          .select({ state: agents.state })
          .from(agents)
          .where(eq(agents.id, scaffold.coordinator.id));
        observedState = row?.state ?? null;
      };

      await expect(
        taskOrchestrationRouter.createCaller(context(db, scaffold)).resetConversation({
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
        }),
      ).resolves.toEqual({ ok: true });

      expect(observedState).toBe("unknown");
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    } finally {
      queryFromRuntimeWait = null;
      await destroyTestDatabase(pglite);
    }
  });
});
