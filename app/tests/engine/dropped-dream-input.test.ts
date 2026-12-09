import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  documentProposals,
  pendingAgentInputs,
  resultAttempts,
  resultItems,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { reserveDreamInput } from "@/server/engine/dream-input";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";
import {
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { RESULT_DOCUMENT_BASE_CONFLICT_MESSAGE } from "@/server/engine/results/document-repair";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { seedDreamReview } from "../helpers/dream-review";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { TEST_SPAWN_INCARNATION_ID } from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", async (original) => ({
  ...(await original<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
}));
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(
      (await import("../helpers/runtime-command-mocks")).acceptRuntimeCommand,
    ),
  };
});

beforeEach(() => {
  vi.mocked(sendRuntimeCommand).mockClear();
});

type Db = Awaited<ReturnType<typeof createTestDatabase>>["db"];

async function queueDream(db: Db, agentId: number) {
  const requestedAt = new Date();
  await db.transaction(async (tx) => {
    const [agent] = await tx
      .update(agents)
      .set({ dreamingRequestedAt: requestedAt })
      .where(eq(agents.id, agentId))
      .returning();
    if (!agent) throw new Error("Coordinator missing");
    const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, agent.taskId));
    if (!state) throw new Error("Task state missing");
    await reserveDreamInput(
      tx,
      agent,
      "Review memories before resting.",
      new EmittedSystemInputs(),
      {
        phaseChangedAt: state.phaseChangedAt.toISOString(),
      },
    );
  });
  const [row] = await db
    .select()
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, agentId),
        eq(pendingAgentInputs.kind, "memory_review"),
      ),
    );
  if (!row) throw new Error("Queued dream missing");
  return row;
}

async function agentDream(db: Parameters<typeof terminallyRemovePendingInput>[0], agentId: number) {
  const [agent] = await db
    .select({
      dreamingRequestedAt: agents.dreamingRequestedAt,
      lastDreamCompletedAt: agents.lastDreamCompletedAt,
    })
    .from(agents)
    .where(eq(agents.id, agentId));
  return agent;
}

describe("terminally removed dream inputs", () => {
  it("delivers stale-base repair feedback after the phase change drops a queued coordinator dream", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      const runtime = await createTestRuntime(db, {
        accountId: fixture.accountId,
      });
      await connectTestRuntime(db, runtime.runtimeId);
      await db
        .update(tasks)
        .set({ runtimeId: runtime.runtimeId })
        .where(eq(tasks.id, fixture.taskId));
      await db
        .update(agents)
        .set({
          runtimeId: runtime.runtimeId,
          pid: 4400,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .where(eq(agents.id, fixture.coordinator.id));
      const human = { projectId: fixture.projectId, userId: fixture.userId };
      const base = await createDocumentAsHuman(db, human, {
        placement: "task",
        taskId: fixture.taskId,
        title: "Contract",
        kind: "general",
        body: "Base contract.",
        rationale: "Create a base.",
      });
      const session = buildMcpSession(fixture, "coordinator");
      await updateDocumentProposal(
        db,
        session,
        {
          ref: base.resultRef,
          body: "Proposed contract.",
          rationale: "Propose an update.",
        },
        documentProposalMutationCommand(session, "update_document", 1),
      );
      const [proposal] = await db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.documentId, base.id));
      if (!proposal) throw new Error("Proposal missing");
      const result = await seedSubmittedResult(db, fixture.taskId, "Update the contract.");
      await db.insert(resultItems).values({
        id: ulid(),
        projectId: fixture.projectId,
        attemptId: result.attemptId,
        position: 0,
        registeredType: "document_proposal",
        role: "primary",
        title: proposal.title,
        displayMetadata: {},
        documentId: base.id,
        documentProposalId: proposal.id,
      });
      await saveDocumentAsHuman(db, human, {
        documentId: base.id,
        version: base.version,
        title: base.title,
        kind: base.kind,
        body: "The owner's updated contract.",
        rationale: "Advance the base before acceptance.",
      });
      const dream = await queueDream(db, fixture.coordinator.id);
      expect(dream.dispatchClaimedAt).toBeNull();
      await expect(
        acceptResultAttempt(db, {
          taskId: fixture.taskId,
          ...result,
          actor: { kind: "user", id: fixture.userId },
          decision: "accept",
          commandId: "accept-stale-base-with-queued-dream",
        }),
      ).rejects.toThrow("document proposal base is no longer current");
      await flushBackgroundWork();
      await dispatchPendingInputsForAgent(db, fixture.coordinator.id, {
        permitSocketAuthorityFallback: true,
      });

      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, fixture.taskId)))[0]?.phase,
      ).toBe("execute");
      expect(
        (await db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attemptId)))[0]
          ?.state,
      ).toBe("changes_requested");
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, dream.id)),
      ).toEqual([]);
      expect(await agentDream(db, fixture.coordinator.id)).toEqual({
        dreamingRequestedAt: null,
        lastDreamCompletedAt: null,
      });
      const inputs = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.flatMap(([, command]) => (command.type === "SendInput" ? [command.text] : []));
      expect(inputs).toEqual([RESULT_DOCUMENT_BASE_CONFLICT_MESSAGE(base.wire)]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["dropped", "task_terminal", "deliberate_stop"] as const)(
    "releases an unclaimed dream on %s without spending the review",
    async (reason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDreamReview(db);
        const dream = await queueDream(db, fixture.coordinator.id);
        await terminallyRemovePendingInput(db, {
          identity: pendingInputTerminalRemovalIdentity(dream),
          reason,
        });
        expect(await agentDream(db, fixture.coordinator.id)).toEqual({
          dreamingRequestedAt: null,
          lastDreamCompletedAt: null,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps a recorded completion when releasing an undelivered dream", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      const completedAt = new Date(Date.now() - 60_000);
      await db
        .update(agents)
        .set({ lastDreamCompletedAt: completedAt })
        .where(eq(agents.id, fixture.coordinator.id));
      const dream = await queueDream(db, fixture.coordinator.id);
      await terminallyRemovePendingInput(db, {
        identity: pendingInputTerminalRemovalIdentity(dream),
        reason: "dropped",
      });
      expect(await agentDream(db, fixture.coordinator.id)).toEqual({
        dreamingRequestedAt: null,
        lastDreamCompletedAt: completedAt,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls the dream marker back with its row and ignores a losing removal identity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      const dream = await queueDream(db, fixture.coordinator.id);
      const before = await agentDream(db, fixture.coordinator.id);
      await expect(
        db.transaction(async (tx) => {
          await terminallyRemovePendingInput(tx, {
            identity: pendingInputTerminalRemovalIdentity(dream),
            reason: "dropped",
          });
          expect(await agentDream(tx, fixture.coordinator.id)).toEqual({
            dreamingRequestedAt: null,
            lastDreamCompletedAt: null,
          });
          throw new Error("Roll back dream removal");
        }),
      ).rejects.toThrow("Roll back dream removal");
      expect(await agentDream(db, fixture.coordinator.id)).toEqual(before);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, dream.id)),
      ).toHaveLength(1);
      expect(
        await terminallyRemovePendingInput(db, {
          identity: {
            id: dream.id,
            deliveryAttemptId: crypto.randomUUID(),
            sentSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          },
          reason: "dropped",
          runtimeCopySettled: true,
        }),
      ).toEqual({ removed: false });
      expect(await agentDream(db, fixture.coordinator.id)).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["generation", "incarnation", "request"] as const)(
    "preserves a newer dream %s when an older row is dropped",
    async (changed) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDreamReview(db);
        const dream = await queueDream(db, fixture.coordinator.id);
        await db
          .update(agents)
          .set({
            ...(changed === "generation"
              ? { executionGeneration: fixture.coordinator.executionGeneration + 1 }
              : {}),
            ...(changed === "incarnation" ? { turnIncarnationId: crypto.randomUUID() } : {}),
            ...(changed === "request"
              ? { dreamingRequestedAt: new Date(Date.now() + 60_000) }
              : {}),
          })
          .where(eq(agents.id, fixture.coordinator.id));
        const before = await agentDream(db, fixture.coordinator.id);
        await terminallyRemovePendingInput(db, {
          identity: pendingInputTerminalRemovalIdentity(dream),
          reason: "dropped",
        });
        expect(await agentDream(db, fixture.coordinator.id)).toEqual(before);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    { reason: "dropped", settled: true, cleared: true },
    { reason: "dropped", settled: false, cleared: false },
    { reason: "consumed", settled: true, cleared: false },
  ] as const)(
    "handles claimed dream $reason with runtime settlement $settled",
    async ({ reason, settled, cleared }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDreamReview(db);
        const dream = await queueDream(db, fixture.coordinator.id);
        const [claimed] = await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(),
            deliveryAttemptId: crypto.randomUUID(),
            sentSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          })
          .where(eq(pendingAgentInputs.id, dream.id))
          .returning();
        if (!claimed) throw new Error("Claim missing");
        const before = await agentDream(db, fixture.coordinator.id);
        await terminallyRemovePendingInput(db, {
          identity: pendingInputTerminalRemovalIdentity(claimed),
          reason,
          runtimeCopySettled: settled,
        });
        expect(await agentDream(db, fixture.coordinator.id)).toEqual(
          cleared ? { dreamingRequestedAt: null, lastDreamCompletedAt: null } : before,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
