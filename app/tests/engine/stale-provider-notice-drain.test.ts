import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  projects,
  runtimes,
} from "@/server/db/schema";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { insertTaskEventRow } from "@/server/engine/events";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { projectRepoSelection } from "@/server/engine/repo";
import { handleMergeConflictEvent } from "../helpers/forge-state";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { and, eq, like } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { createTestRuntime } from "../helpers/runtime-fixtures";

const deliveredCommands: Parameters<typeof sendRuntimeCommand>[] = [];

let currentAuthority: ReturnType<typeof sessionAuthority> | null = null;

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  authorityForRuntime: vi.fn(() => currentAuthority),
  isRuntimeConnected: vi.fn(() => currentAuthority !== null),
}));

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

const PR_NUMBER = 42;
const FAILED_HEAD = "a".repeat(40);
const NEWER_HEAD = "b".repeat(40);

beforeEach(() => {
  currentAuthority = null;
  vi.mocked(sendRuntimeCommand).mockReset();
  deliveredCommands.length = 0;
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    await runSendBoundary(args, () => {
      deliveredCommands.push(args);
    });
    return acceptRuntimeCommand(args[0], args[1], args[2], args[3], args[4]);
  });
});

/** A task whose coordinator has no process, so provider notices queue. */
async function dormantCoordinatorTask(db: TestDb) {
  const seeded = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, seeded.projectId));
  await db.insert(artifacts).values({
    seq: 1,
    id: ulid(),
    taskId: seeded.taskId,
    agentId: seeded.coordinator.id,
    type: "pr",
    title: "Task PR",
    refData: {
      headSha: FAILED_HEAD,
      headBranch: "b1",
      repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
    },
    prNumber: PR_NUMBER,
    prUrl: `https://github.com/o/r/pull/${String(PR_NUMBER)}`,
    createdAt: new Date(Date.now() - 60_000),
  });
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, seeded.projectId));
  if (!project) throw new Error("project missing");
  return { seeded, project };
}

/** Seed a pending notice to exercise the drain independently of loop-only CI settlement. */
async function queueCiFailure(
  db: TestDb,
  seeded: Awaited<ReturnType<typeof scaffoldTask>>,
  headSha?: string,
) {
  await db.transaction(async (tx) => {
    const event = await insertTaskEventRow(tx, {
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      eventType: "WebhookCheckCompleted",
      source: "system",
      payload: {
        type: "WebhookCheckCompleted",
        prNumber: PR_NUMBER,
        succeeded: [],
        failed: ["Tests"],
        ...(headSha ? { headSha } : {}),
      },
    });
    if (!event) throw new Error("check event missing");
    await insertPendingAgentInput(
      tx,
      {
        kind: "review_notice",
        id: ulid(),
        taskId: seeded.taskId,
        targetAgentId: seeded.coordinator.id,
        payload: "CI failed: Tests",
        notificationId: `ci-failure:${event.id}`,
      },
      { emit: { kind: "review_notice" } },
    );
  });
}

async function queuedNotice(db: TestDb, taskId: string, prefix: "merge-conflict" | "ci-failure") {
  const rows = await db
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, taskId),
        like(pendingAgentInputs.notificationId, `${prefix}:%`),
      ),
    );
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (!row?.notificationId) throw new Error("notice missing");
  const eventId = row.notificationId.slice(prefix.length + 1);
  const [event] = await db.select().from(events).where(eq(events.id, eventId));
  if (!event) throw new Error("notice event missing");
  return { row, event };
}

async function recordCoordinatorPush(
  db: TestDb,
  input: { taskId: string; agentId: number; sha: string; after: Date },
) {
  await db.insert(artifacts).values({
    seq: 2,
    id: ulid(),
    taskId: input.taskId,
    agentId: input.agentId,
    type: "branch-pushed",
    title: "b1",
    refData: { sha: input.sha, branch: "b1" },
    createdAt: new Date(input.after.getTime() + 1_000),
  });
}

/** The coordinator comes back and goes idle: its queued input drains. */
async function attachCoordinator(db: TestDb, seeded: Awaited<ReturnType<typeof scaffoldTask>>) {
  const { runtimeId } = await createTestRuntime(db, {
    accountId: seeded.accountId,
  });
  await db
    .update(runtimes)
    .set({ status: "connected", activeConnectionId: "connection-1", activeConnectionSeq: 1 })
    .where(eq(runtimes.id, runtimeId));
  await db
    .update(agents)
    .set({
      runtimeId,
      state: "idle",
      pid: 42,
      turnIncarnationId: "00000000-0000-4000-8000-000000000993",
    })
    .where(eq(agents.id, seeded.coordinator.id));
  currentAuthority = sessionAuthority(runtimeId, "connection-1", 1);
}

function sentInputs() {
  return deliveredCommands.filter(([, command]) => command.type === "SendInput");
}

describe("provider notice staleness at drain", () => {
  // The conflict notice queues while the coordinator is dormant, then a
  // coordinator push lands before the queue drains.
  it("drops a queued merge-conflict notice once the coordinator pushed after it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, project } = await dormantCoordinatorTask(db);
      await handleMergeConflictEvent(project, {
        evidence: "git",
        prNumber: PR_NUMBER,
        targetBranch: "main",
      });
      const { row, event } = await queuedNotice(db, seeded.taskId, "merge-conflict");
      expect(event.eventType).toBe("WebhookMergeConflict");
      await recordCoordinatorPush(db, {
        taskId: seeded.taskId,
        agentId: seeded.coordinator.id,
        sha: NEWER_HEAD,
        after: event.createdAt,
      });
      await attachCoordinator(db, seeded);

      await expect(dispatchPendingInputsForAgent(db, seeded.coordinator.id)).resolves.toBe("empty");
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, row.id)),
      ).toEqual([]);
      expect(sentInputs()).toEqual([]);
      const suppressed = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "SystemInputSuppressed"));
      expect(suppressed).toHaveLength(1);
      expect(suppressed[0]?.payload).toMatchObject({ status: "not_delivered" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "delivers a queued merge-conflict notice with same-head publication=%s",
    async (publication) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { seeded, project } = await dormantCoordinatorTask(db);
        await handleMergeConflictEvent(project, {
          evidence: "git",
          prNumber: PR_NUMBER,
          targetBranch: "main",
        });
        const { event } = await queuedNotice(db, seeded.taskId, "merge-conflict");
        if (publication)
          await recordCoordinatorPush(db, {
            taskId: seeded.taskId,
            agentId: seeded.coordinator.id,
            sha: FAILED_HEAD.toUpperCase(),
            after: event.createdAt,
          });
        await attachCoordinator(db, seeded);

        await expect(dispatchPendingInputsForAgent(db, seeded.coordinator.id)).resolves.toBe(
          "sent",
        );
        expect(sentInputs()).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("delivers a legacy queued CI-failure notice unchanged after a different head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded } = await dormantCoordinatorTask(db);
      await queueCiFailure(db, seeded, FAILED_HEAD);
      const { row, event } = await queuedNotice(db, seeded.taskId, "ci-failure");
      expect(event.payload).toMatchObject({ type: "WebhookCheckCompleted", headSha: FAILED_HEAD });
      await recordCoordinatorPush(db, {
        taskId: seeded.taskId,
        agentId: seeded.coordinator.id,
        sha: "c".repeat(40),
        after: event.createdAt,
      });
      await recordCoordinatorPush(db, {
        taskId: seeded.taskId,
        agentId: seeded.coordinator.id,
        sha: NEWER_HEAD,
        after: new Date(event.createdAt.getTime() + 1_000),
      });
      await attachCoordinator(db, seeded);

      await expect(dispatchPendingInputsForAgent(db, seeded.coordinator.id)).resolves.toBe("sent");
      const sent = sentInputs();
      expect(sent).toHaveLength(1);
      const command = sent[0]?.[1];
      if (command?.type !== "SendInput") throw new Error("SendInput missing");
      expect(command.text).toBe(row.payload);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "delivers CI without a misleading note after returning to its SHA=%s",
    async (intermediate) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { seeded } = await dormantCoordinatorTask(db);
        await queueCiFailure(db, seeded, FAILED_HEAD);
        const { row, event } = await queuedNotice(db, seeded.taskId, "ci-failure");
        if (intermediate)
          await recordCoordinatorPush(db, {
            taskId: seeded.taskId,
            agentId: seeded.coordinator.id,
            sha: NEWER_HEAD,
            after: new Date(event.createdAt.getTime() - 500),
          });
        await recordCoordinatorPush(db, {
          taskId: seeded.taskId,
          agentId: seeded.coordinator.id,
          sha: FAILED_HEAD,
          after: event.createdAt,
        });
        await attachCoordinator(db, seeded);

        await expect(dispatchPendingInputsForAgent(db, seeded.coordinator.id)).resolves.toBe(
          "sent",
        );
        expect(sentInputs()).toHaveLength(1);
        expect(sentInputs()[0]?.[1]).toMatchObject({ type: "SendInput", text: row.payload });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("delivers a queued CI-failure notice whose event recorded no head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded } = await dormantCoordinatorTask(db);
      await queueCiFailure(db, seeded);
      const { event } = await queuedNotice(db, seeded.taskId, "ci-failure");
      expect(event.payload).not.toHaveProperty("headSha");
      await recordCoordinatorPush(db, {
        taskId: seeded.taskId,
        agentId: seeded.coordinator.id,
        sha: NEWER_HEAD,
        after: event.createdAt,
      });
      await attachCoordinator(db, seeded);

      await expect(dispatchPendingInputsForAgent(db, seeded.coordinator.id)).resolves.toBe("sent");
      expect(sentInputs()).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("drops a conflict notice superseded between preparation and the final send", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { seeded, project } = await dormantCoordinatorTask(db);
      await handleMergeConflictEvent(project, {
        evidence: "git",
        prNumber: PR_NUMBER,
        targetBranch: "main",
      });
      const { event } = await queuedNotice(db, seeded.taskId, "merge-conflict");
      await attachCoordinator(db, seeded);
      await dispatchPendingInputsForAgent(db, seeded.coordinator.id, {
        onCommandBuilt: async () => {
          await recordCoordinatorPush(db, {
            taskId: seeded.taskId,
            agentId: seeded.coordinator.id,
            sha: NEWER_HEAD,
            after: event.createdAt,
          });
        },
      });
      expect(sentInputs()).toHaveLength(0);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, seeded.taskId)),
      ).toHaveLength(0);
      const suppressed = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "SystemInputSuppressed"));
      expect(suppressed).toHaveLength(1);
      expect(suppressed[0]?.payload).toMatchObject({ status: "not_delivered" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
