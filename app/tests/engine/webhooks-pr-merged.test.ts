import * as dbRetry from "@/server/db/retry";
import {
  agents,
  artifacts,
  codeOwnershipRecords,
  events,
  providerEventReceipts,
  taskCardChanges,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { ingestProviderTerminalEvent } from "@/server/engine/results/provider-terminal";
import { readTaskRepositoryIdentity } from "@/server/git/task-repository";
import { authorizesPrArtifactRepository } from "@/server/engine/pr-artifact-repository";
import { verifyTaskLifecycleProjection } from "@/server/lifecycle/projector";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { removalPending } from "@/server/engine/agent-data-removal";
import { sendAgentDataRemovals } from "@/server/engine/agent-data-removal-dispatch";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { claimDueWakeups } from "@/server/scheduler/wakeups";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import * as terminalLease from "@/server/task-state/terminal-lease";
import { and, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { useFakeContentionClock } from "../helpers/contention-clock";

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

beforeEach(() => {
  process.env.VITEST = "true";
  vi.clearAllMocks();
});

afterEach(() => {
  resetRuntimeConnectionsForTests();
});

async function seedPrArtifact(
  db: TestDb,
  taskId: string,
  agentId: number,
  prNumber: number,
  forgeRepoId = "123",
) {
  await db.insert(artifacts).values({
    seq: 1,
    id: ulid(),
    taskId,
    agentId,
    type: "pr",
    title: `PR #${String(prNumber)}`,
    prNumber,
    prUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
    refData: {
      headBranch: "feature",
      headSha: "b".repeat(40),
      providerId: `github:${String(prNumber)}`,
      repository: { provider: "github", host: "github.com", forgeRepoId },
    },
  });
}

function terminalPayload(action: "merged" | "closed", prNumber: number, deliveryId: string) {
  return {
    action,
    prNumber,
    deliveryId,
    payloadHash: "a".repeat(64),
    providerPullRequestId: `github:${String(prNumber)}`,
    headBranch: "feature",
    terminalHeadSha: "b".repeat(40),
    mergeCommitSha: action === "merged" ? "c".repeat(40) : null,
    occurredAt: "2026-09-06T00:00:00.000Z",
  } as const;
}

async function applyTerminalPoll(
  db: TestDb,
  taskId: string,
  payload: Omit<ReturnType<typeof terminalPayload>, "providerPullRequestId" | "occurredAt"> & {
    providerPullRequestId: string;
    occurredAt: string;
  },
) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task) throw new Error("Missing terminal task");
  const repository = await readTaskRepositoryIdentity(db, task);
  const { verifiedOwner } = repository;
  const source = {
    host: new URL(verifiedOwner.forgeOrigin).host,
    forgeRepoId: verifiedOwner.repositoryId,
    provider: verifiedOwner.provider,
    repoUrl: repository.repoUrl,
  };
  const lookup = and(
    eq(artifacts.taskId, task.id),
    eq(artifacts.type, "pr"),
    eq(artifacts.prNumber, payload.prNumber),
  );
  const [artifact] = await db.select().from(artifacts).where(lookup);
  if (!artifact || !authorizesPrArtifactRepository(artifact, source)) return;
  const deliveryId = `provider-status:poll:${payload.deliveryId}`;
  if (!artifact.prUrl) throw new Error("Missing terminal request location");
  await ingestProviderTerminalEvent(
    db,
    {
      exactTaskId: task.id,
      projectId: task.projectId,
      provider: source.provider,
      repository: source,
      deliveryId,
      payloadHash: payload.payloadHash,
      eventKind: payload.action === "merged" ? "pull_request_merged" : "pull_request_closed",
      eventPayload: {
        number: payload.prNumber,
        providerPullRequestId: payload.providerPullRequestId,
        headBranch: payload.headBranch,
        terminalHeadSha: payload.terminalHeadSha,
        mergeCommitSha: payload.mergeCommitSha,
        occurredAt: payload.occurredAt,
      },
    },
    {
      pollTaskPin: {
        repository,
        request: { url: artifact.prUrl, baseBranch: repository.baseBranch, journalId: null },
        poll: { artifactId: artifact.id, designationId: null, deliveryId },
        assertRequestEvidence: async (tx) => {
          const [current] = await tx
            .select()
            .from(artifacts)
            .where(eq(artifacts.id, artifact.id))
            .for("share");
          if (
            !current ||
            current.prNumber !== payload.prNumber ||
            !authorizesPrArtifactRepository(current, source) ||
            current.refData.providerId !== payload.providerPullRequestId ||
            current.refData.headBranch !== payload.headBranch ||
            current.refData.headSha !== payload.terminalHeadSha
          )
            throw new Error("Terminal request evidence changed");
        },
      },
    },
  );
}

async function terminalEvents(db: TestDb, taskId: string) {
  return db
    .select()
    .from(events)
    .where(
      and(eq(events.taskId, taskId), inArray(events.eventType, ["TaskCompleted", "TaskCancelled"])),
    );
}

describe("provider terminal settlement against a pinned request", () => {
  it("unwinds an outer transaction on a pending-input send lease instead of retrying its savepoint", async () => {
    const { db, pglite } = await createTestDatabase();
    const source = await scaffoldTask(db, { taskStatus: "running" });
    const busy = new terminalLease.TaskTerminalLeaseBusyError(source.taskId);
    const lease = vi
      .spyOn(terminalLease, "assertNoActivePendingInputSendLease")
      .mockRejectedValue(busy);
    const backoff = vi
      .spyOn(dbRetry.contentionRetryClock, "sleep")
      .mockRejectedValue(new Error("A savepoint cannot release the outer task lock"));
    try {
      await expect(
        db.transaction((tx) =>
          claimTaskCloseTransition(tx, source.taskId, {
            status: "cancelled",
            cause: "pr_closed",
            commandId: "test:outer-terminal-lease",
            ingress: "git_webhook",
            eagerDevNotification: false,
          }),
        ),
      ).rejects.toBe(busy);
      expect(backoff).not.toHaveBeenCalled();
      expect(await readTaskStatus(db, source.taskId)).toBe("running");
    } finally {
      lease.mockRestore();
      backoff.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("bounds a root terminal command's wait on a send lease by the 12 s budget", async () => {
    const { db, pglite } = await createTestDatabase();
    const source = await scaffoldTask(db, { taskStatus: "running" });
    const busy = new terminalLease.TaskTerminalLeaseBusyError(source.taskId);
    const lease = vi
      .spyOn(terminalLease, "assertNoActivePendingInputSendLease")
      .mockRejectedValue(busy);
    const clock = useFakeContentionClock();
    const close = (commandId: string) =>
      claimTaskCloseTransition(db, source.taskId, {
        status: "cancelled",
        cause: "pr_closed",
        commandId,
        ingress: "git_webhook",
        eagerDevNotification: false,
      });
    try {
      await expect(close("test:root-terminal-lease-exhausted")).rejects.toBe(busy);
      expect(clock.elapsed()).toBe(12_000);
      expect(await readTaskStatus(db, source.taskId)).toBe("running");

      // A lease that settles within the budget lets the same command close.
      lease.mockReset();
      lease.mockRejectedValueOnce(busy).mockResolvedValue(undefined);
      clock.sleep.mockClear();
      await close("test:root-terminal-lease-settled");
      expect(clock.sleep).toHaveBeenCalledTimes(1);
      expect(await readTaskStatus(db, source.taskId)).toBe("cancelled");
    } finally {
      clock.restore();
      lease.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "commits a merge receipt and ownership only for the pinned repository (matches=%s)",
    async (matches) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "running" });
        await seedPrArtifact(db, s.taskId, s.coordinator.id, 42, matches ? "123" : "456");
        const beforeCards = await db
          .select()
          .from(taskCardChanges)
          .where(eq(taskCardChanges.taskId, s.taskId));

        await applyTerminalPoll(db, s.taskId, terminalPayload("merged", 42, "delivery-42"));

        if (!matches) {
          expect(await readTaskStatus(db, s.taskId)).toBe("running");
          expect(await terminalEvents(db, s.taskId)).toHaveLength(0);
          expect(await db.select().from(providerEventReceipts)).toHaveLength(0);
          expect(await db.select().from(codeOwnershipRecords)).toHaveLength(0);
          return;
        }

        expect(await readTaskStatus(db, s.taskId)).toBe("completed");
        expect(await terminalEvents(db, s.taskId)).toHaveLength(1);
        const receipts = await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, s.taskId));
        expect(receipts).toHaveLength(1);
        expect(receipts[0]).toMatchObject({
          eventKind: "pull_request_merged",
          providerSubjectId: "github:42",
          resolution: "unmatched",
        });
        expect(receipts[0]?.ingressLifecycleEventId).toBeTruthy();
        const ownership = await db.select().from(codeOwnershipRecords);
        expect(ownership).toHaveLength(1);
        expect(ownership[0]).toMatchObject({
          accountId: s.accountId,
          host: "github.com",
          forgeRepoId: "123",
          kind: "merge",
          refName: null,
          commitSha: "c".repeat(40),
          taskId: s.taskId,
          evidenceRef: receipts[0]?.id,
        });
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, s.taskId),
                eq(taskEffects.effectKind, "provider_merge_reconcile"),
                eq(taskEffects.target, receipts[0]?.id ?? ""),
              ),
            ),
        ).toHaveLength(1);
        const afterCards = await db
          .select()
          .from(taskCardChanges)
          .where(eq(taskCardChanges.taskId, s.taskId));
        expect(afterCards).toHaveLength(beforeCards.length + 1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("queues checkout removal at merge ingress and clears the path on confirmation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const authority = registerStubRuntimeSocket(runtimeId);
      const session = await connectTestRuntime(db, runtimeId, { session: authority });
      const spawnIncarnationId = crypto.randomUUID();
      await db
        .update(agents)
        .set({
          runtimeId,
          state: "unknown",
          pid: null,
          worktreePath: "/provider-merge-worktree",
          turnIncarnationId: spawnIncarnationId,
        })
        .where(eq(agents.id, s.coordinator.id));
      await seedPrArtifact(db, s.taskId, s.coordinator.id, 43);

      await applyTerminalPoll(db, s.taskId, terminalPayload("merged", 43, "delivery-cleanup-43"));

      expect(await removalPending(db, runtimeId, s.coordinator.id)).toMatchObject({
        scope: "checkout",
      });
      expect(
        (
          await db
            .select({ path: agents.worktreePath })
            .from(agents)
            .where(eq(agents.id, s.coordinator.id))
        )[0]?.path,
      ).toBe("/provider-merge-worktree");
      const now = new Date();
      const [lease] = await claimDueWakeups(db, {
        lane: "service",
        now,
        limit: 1,
        localSessions: [session],
      });
      if (!lease) throw new Error("Missing removal service lease");
      await vi.mocked(sendRuntimeCommand).withImplementation(
        async (...args) => {
          await runSendBoundary(args);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? "missing",
            accepted: true,
            result: { done: true },
          };
        },
        async () => {
          await sendAgentDataRemovals(
            { db, runtimeId, authority, leaseToken: lease.leaseToken, leaseNow: () => now },
            (row, result) => settleAgentDataRemoval(db, row, result),
          );
        },
      );
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenLastCalledWith(
        runtimeId,
        { type: "RemoveCheckout", agentId: s.coordinator.id },
        90_000,
        authority,
        undefined,
        undefined,
        expect.any(Function),
      );
      const [owner] = await db
        .select({ worktreePath: agents.worktreePath })
        .from(agents)
        .where(eq(agents.id, s.coordinator.id))
        .limit(1);
      expect(owner?.worktreePath).toBe("");
      expect(await removalPending(db, runtimeId, s.coordinator.id)).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("commits an authenticated close as TaskCancelled without Result mapping", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "review" });
      await seedPrArtifact(db, s.taskId, s.coordinator.id, 7);

      await applyTerminalPoll(db, s.taskId, terminalPayload("closed", 7, "delivery-close-7"));

      expect(await readTaskStatus(db, s.taskId)).toBe("cancelled");
      expect((await terminalEvents(db, s.taskId)).map((row) => row.eventType)).toEqual([
        "TaskCancelled",
      ]);
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, s.taskId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records GitLab terminal identity without GitHub-specific matching", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        repository: { repoUrl: "https://gitlab.example/o/r", forgeRepoId: "123" },
      });
      await db.insert(artifacts).values({
        seq: 2,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "GitLab MR !14",
        prNumber: 14,
        prUrl: "https://gitlab.example/o/r/-/merge_requests/14",
        refData: {
          headBranch: "feature",
          headSha: "b".repeat(40),
          providerId: "gitlab:14",
          repository: { provider: "gitlab", host: "gitlab.example", forgeRepoId: "123" },
        },
      });

      await applyTerminalPoll(db, s.taskId, {
        ...terminalPayload("merged", 14, "gitlab-delivery-14"),
        providerPullRequestId: "gitlab:14",
      });

      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, s.taskId));
      expect(receipt).toMatchObject({
        provider: "gitlab",
        providerSubjectId: "gitlab:14",
        eventKind: "pull_request_merged",
      });
      expect(await readTaskStatus(db, s.taskId)).toBe("completed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays a duplicate and rejects contradictory reuse without another mutation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      await seedPrArtifact(db, s.taskId, s.coordinator.id, 9);
      const payload = terminalPayload("merged", 9, "delivery-duplicate-9");
      await applyTerminalPoll(db, s.taskId, payload);
      const cards = await db
        .select()
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, s.taskId));
      await applyTerminalPoll(db, s.taskId, payload);
      expect(await terminalEvents(db, s.taskId)).toHaveLength(1);
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, s.taskId)),
      ).toHaveLength(1);
      expect(
        await db.select().from(taskCardChanges).where(eq(taskCardChanges.taskId, s.taskId)),
      ).toHaveLength(cards.length);
      await expect(
        applyTerminalPoll(db, s.taskId, { ...payload, payloadHash: "d".repeat(64) }),
      ).rejects.toThrow("contradictory terminal evidence");
      await expect(
        applyTerminalPoll(db, s.taskId, {
          ...terminalPayload("closed", 9, payload.deliveryId),
          payloadHash: "e".repeat(64),
        }),
      ).rejects.toThrow("contradictory terminal evidence");
      expect(await terminalEvents(db, s.taskId)).toHaveLength(1);
      expect(
        await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, s.taskId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("journals an older delayed provider merge without replacing a user close", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      await seedPrArtifact(db, s.taskId, s.coordinator.id, 10);
      await claimTaskCloseTransition(db, s.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: "user-close-before-delayed-provider-merge",
        ingress: "browser",
        eagerDevNotification: false,
      });
      const cardsAfterClose = await db
        .select()
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, s.taskId));

      await applyTerminalPoll(db, s.taskId, {
        ...terminalPayload("merged", 10, "delayed-merge-after-user-close"),
        occurredAt: "2020-01-01T00:00:00.000Z",
      });

      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      const [receipt] = await db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, s.taskId));
      expect(state).toMatchObject({ phase: "closed", outcome: "abandoned" });
      expect(receipt).toMatchObject({ resolution: "ignored" });
      expect(await terminalEvents(db, s.taskId)).toHaveLength(2);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.target, receipt?.id ?? "")),
      ).toHaveLength(0);
      expect(
        await db.select().from(taskCardChanges).where(eq(taskCardChanges.taskId, s.taskId)),
      ).toHaveLength(cardsAfterClose.length);
      await db.transaction((tx) => verifyTaskLifecycleProjection(tx, s.taskId));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("orders an older merge and newer close by provider occurrence in either arrival order", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      for (const closeFirst of [false, true]) {
        const prNumber = closeFirst ? 12 : 11;
        const s = await scaffoldTask(db, {
          taskStatus: "running",
          taskNumber: 5200 + prNumber,
          taskSlug: `provider-order-${String(prNumber)}`,
        });
        await seedPrArtifact(db, s.taskId, s.coordinator.id, prNumber);
        const merge = {
          ...terminalPayload("merged", prNumber, `ordered-merge-${String(prNumber)}`),
          occurredAt: "2026-09-06T04:00:00.000Z",
        };
        const close = {
          ...terminalPayload("closed", prNumber, `ordered-close-${String(prNumber)}`),
          payloadHash: "f".repeat(64),
          occurredAt: "2026-09-06T05:00:00.000Z",
        };
        if (closeFirst) {
          await applyTerminalPoll(db, s.taskId, close);
          await applyTerminalPoll(db, s.taskId, merge);
        } else {
          await applyTerminalPoll(db, s.taskId, merge);
          await applyTerminalPoll(db, s.taskId, close);
        }

        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        expect(state).toMatchObject({ phase: "closed", outcome: "abandoned" });
        const receipts = await db
          .select()
          .from(providerEventReceipts)
          .where(eq(providerEventReceipts.taskId, s.taskId));
        expect(receipts).toHaveLength(2);
        expect(
          receipts.find((receipt) => receipt.eventKind === "pull_request_merged")?.resolution,
        ).toBe(closeFirst ? "ignored" : "unmatched");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
