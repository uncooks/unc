import { seedTerminalPollEvidence } from "../helpers/terminal-poll-evidence";
import { and, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  codeOwnershipRecords,
  events,
  pendingAgentInputs,
  providerEventReceipts,
  taskCardChanges,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import {
  ingestInTransaction,
  ingestProviderTerminalEvent,
  publishProviderTerminalResult,
  type ProviderTerminalIngressInput,
} from "@/server/engine/results/provider-terminal";
import * as userSignals from "@/server/engine/user-signals";
import { claimEffects, type ClaimedTaskEffect } from "@/server/task-state/effects/claim";
import {
  createPostgresTestEnv,
  describePostgres,
  barrier,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { scaffoldTask } from "../helpers/fixtures";
import { must } from "../helpers/assert";
import { holdLocks } from "../helpers/postgres-lock-probes";
import { lockProjectCoverage } from "@/server/git/remote-connection";

describePostgres("provider terminal receipt ordering", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "provider-terminal-receipts",
      schema: { kind: "app" },
    });
    seed = await env.session("provider terminal seed");
    first = await env.session("provider terminal first");
    second = await env.session("provider terminal second");
  }, 180_000);

  afterAll(async () => {
    await Promise.all([seed.end(), first.end(), second.end()]);
    await env.destroy();
  });

  async function seedTerminalTask(number: number, owner?: { accountId: string; userId: string }) {
    const task = await scaffoldTask(seed.db, {
      ...owner,
      withWorker: false,
      taskStatus: "running",
      taskNumber: number,
      repository: { repoUrl: "https://github.com/o/r", forgeRepoId: "7" },
      taskSlug: `provider-terminal-pg-${String(number)}`,
    });
    const prNumber = number + 1000;
    const headBranch = `provider-terminal-pg-${String(number)}`;
    const poll = await seedTerminalPollEvidence(seed.db, task, {
      providerPullRequestId: `github:${String(prNumber)}`,
      number: prNumber,
      headBranch,
      terminalHeadSha: "c".repeat(40),
    });
    return { task, prNumber, headBranch, poll };
  }

  type TerminalFixture = Awaited<ReturnType<typeof seedTerminalTask>>;

  function terminal(
    fixture: TerminalFixture,
    action: "merged" | "closed",
    deliveryId: string,
    occurredAt: string,
  ): ProviderTerminalIngressInput {
    return {
      projectId: fixture.task.projectId,
      exactTaskId: fixture.task.taskId,
      provider: "github",
      repository: { host: "github.com", forgeRepoId: "7" },
      deliveryId: `provider-status:poll:${deliveryId}`,
      payloadHash: action === "merged" ? "a".repeat(64) : "b".repeat(64),
      eventKind: action === "merged" ? "pull_request_merged" : "pull_request_closed",
      eventPayload: {
        providerPullRequestId: `github:${String(fixture.prNumber)}`,
        number: fixture.prNumber,
        headBranch: fixture.headBranch,
        terminalHeadSha: "c".repeat(40),
        mergeCommitSha: action === "merged" ? "d".repeat(40) : null,
        occurredAt,
      },
    };
  }

  it("unwinds a locked outer terminal transaction so the send ACK can settle before a fresh retry", async () => {
    const fixture = await seedTerminalTask(6104);
    const inputId = ulid();
    await seed.db.insert(pendingAgentInputs).values({
      id: inputId,
      taskId: fixture.task.taskId,
      targetAgentId: fixture.task.coordinator.id,
      kind: "review_notice",
      payload: "leased integration follow-up",
      integrationDeliveryId: randomUUID(),
      dispatchClaimedAt: dbNow(),
      deliveryAttemptId: ulid(),
      sentSpawnIncarnationId: ulid(),
    });
    const held = barrier();
    const tryClose = barrier();
    const closing = first.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, fixture.task.taskId))
        .for("update");
      held.release();
      await tryClose.wait;
      return claimTaskCloseTransition(tx, fixture.task.taskId, {
        status: "cancelled",
        cause: "pr_closed",
        ingress: "git_webhook",
        commandId: "postgres-terminal-lease-unwind",
        eagerDevNotification: false,
      });
    });
    const rejected = expect(closing).rejects.toBeInstanceOf(TaskTerminalLeaseBusyError);
    await held.wait;
    const ack = second.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, fixture.task.taskId))
        .for("update");
      await tx.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId));
    });
    try {
      await env.waitUntilBlocked(second);
    } finally {
      tryClose.release();
    }
    await rejected;
    await ack;
    expect(
      await seed.db
        .select({ phase: taskStates.phase })
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.task.taskId)),
    ).toEqual([{ phase: "execute" }]);
    const result = await fixture.poll.ingest(
      first.db,
      terminal(fixture, "closed", "postgres-terminal-lease-retry", "2026-09-06T06:00:00.000Z"),
    );
    expect(result).toMatchObject({ applied: true, replayed: false });
    expect(
      await seed.db
        .select({ phase: taskStates.phase, outcome: taskStates.outcome })
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.task.taskId)),
    ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
    expect(
      await seed.db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, fixture.task.taskId)),
    ).toHaveLength(1);
  });

  /** The reconcile effect's committed state and attempt count. */
  async function reconcileEffects(taskId: string) {
    return seed.db
      .select({ state: taskEffects.state, attempts: taskEffects.attempts })
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "provider_merge_reconcile")),
      );
  }

  it("leases the armed reconcile effect before commit so a scheduler claim between commit and the inline run gets nothing", async () => {
    const fixture = await seedTerminalTask(6201);
    const input = terminal(
      fixture,
      "merged",
      "postgres-lease-at-creation",
      "2026-09-06T06:00:00.000Z",
    );
    const schedulerClaims: ClaimedTaskEffect[][] = [];
    const publish = userSignals.publishCommittedTaskMutationWithoutPreImage;
    // Publication runs after the ingest commit and before its inline effect run.
    const spy = vi
      .spyOn(userSignals, "publishCommittedTaskMutationWithoutPreImage")
      .mockImplementation(async (...args) => {
        schedulerClaims.push(
          await claimEffects(second.db, {
            lane: "db",
            kinds: ["provider_merge_reconcile"],
            limit: 10,
          }),
        );
        return publish(...args);
      });
    try {
      const result = await fixture.poll.ingest(first.db, input);
      expect(result.claimedEffect).toMatchObject({ id: result.effectId, state: "leased" });
    } finally {
      spy.mockRestore();
    }
    expect(schedulerClaims).toEqual([[]]);
    expect(await reconcileEffects(fixture.task.taskId)).toEqual([
      { state: "succeeded", attempts: 1 },
    ]);
  });

  it("a direct transactional ingest keeps its lease across commit until it publishes", async () => {
    const fixture = await seedTerminalTask(6202);
    const input = terminal(fixture, "merged", "postgres-direct-ingest", "2026-09-06T07:00:00.000Z");
    // The pr-reconcile and webhook shape: ingest inside the caller's own
    // transaction, publish after it commits.
    const exact = fixture.poll.forInput(input);
    const result = await first.db.transaction((tx) =>
      ingestInTransaction(tx, exact.input, exact.options),
    );
    expect(result.claimedEffect).toMatchObject({ id: result.effectId, state: "leased" });
    await expect(
      claimEffects(second.db, { lane: "db", kinds: ["provider_merge_reconcile"], limit: 10 }),
    ).resolves.toEqual([]);
    await publishProviderTerminalResult(first.db, exact.input, result);
    expect(await reconcileEffects(fixture.task.taskId)).toEqual([
      { state: "succeeded", attempts: 1 },
    ]);
  });

  it("converges concurrent duplicate delivery claims onto one receipt and terminal owner", async () => {
    const fixture = await seedTerminalTask(6101);
    const input = terminal(
      fixture,
      "merged",
      "postgres-concurrent-duplicate",
      "2026-09-06T05:00:00.000Z",
    );

    const results = await Promise.all([
      fixture.poll.ingest(first.db, input),
      fixture.poll.ingest(second.db, input),
    ]);

    expect(
      await seed.db
        .select()
        .from(codeOwnershipRecords)
        .where(eq(codeOwnershipRecords.taskId, fixture.task.taskId)),
    ).toEqual([
      expect.objectContaining({
        host: "github.com",
        forgeRepoId: "7",
        kind: "merge",
        commitSha: "d".repeat(40),
        refName: null,
      }),
    ]);
    expect(new Set(results.map((result) => result.receiptId)).size).toBe(1);
    expect(results.filter((result) => result.replayed)).toHaveLength(1);
    expect(
      await seed.db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, fixture.task.taskId)),
    ).toHaveLength(1);
    expect(
      await seed.db
        .select()
        .from(events)
        .where(
          and(
            eq(events.taskId, fixture.task.taskId),
            inArray(events.eventType, ["TaskCompleted", "TaskCancelled"]),
          ),
        ),
    ).toHaveLength(1);
  });

  it.each([
    { label: "merge first", closeFirst: false, number: 6102 },
    { label: "close first", closeFirst: true, number: 6103 },
  ])("keeps the newer provider close authoritative when $label", async ({ closeFirst, number }) => {
    const fixture = await seedTerminalTask(number);
    const merge = terminal(
      fixture,
      "merged",
      `postgres-ordered-merge-${String(number)}`,
      "2026-09-06T04:00:00.000Z",
    );
    const close = terminal(
      fixture,
      "closed",
      `postgres-ordered-close-${String(number)}`,
      "2026-09-06T05:00:00.000Z",
    );
    if (closeFirst) {
      await fixture.poll.ingest(first.db, close);
      await fixture.poll.ingest(second.db, merge);
    } else {
      await fixture.poll.ingest(first.db, merge);
      await fixture.poll.ingest(second.db, close);
    }

    const [state] = await seed.db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.task.taskId));
    expect(state).toMatchObject({ phase: "closed", outcome: "abandoned" });
    const receipts = await seed.db
      .select()
      .from(providerEventReceipts)
      .where(eq(providerEventReceipts.taskId, fixture.task.taskId));
    expect(receipts).toHaveLength(2);
    expect(
      receipts.find((receipt) => receipt.eventKind === "pull_request_merged")?.resolution,
    ).toBe(closeFirst ? "ignored" : "unmatched");
  });

  it("rejects merge-to-close drift under one exact poll delivery identity", async () => {
    const fixture = await seedTerminalTask(6104);
    const deliveryId = "postgres-contradictory-delivery";
    await fixture.poll.ingest(
      first.db,
      terminal(fixture, "merged", deliveryId, "2026-09-06T05:00:00.000Z"),
    );
    const cards = await seed.db
      .select()
      .from(taskCardChanges)
      .where(eq(taskCardChanges.taskId, fixture.task.taskId));

    await expect(
      fixture.poll.ingest(
        second.db,
        terminal(fixture, "closed", deliveryId, "2026-09-06T06:00:00.000Z"),
      ),
    ).rejects.toThrow("contradictory terminal evidence");
    expect(
      await seed.db
        .select()
        .from(providerEventReceipts)
        .where(eq(providerEventReceipts.taskId, fixture.task.taskId)),
    ).toHaveLength(1);
    expect(
      await seed.db
        .select()
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, fixture.task.taskId)),
    ).toHaveLength(cards.length);
  });
  it("independent merge deliveries retain one immutable record per competing task owner", async () => {
    const one = await seedTerminalTask(6105);
    const two = await seedTerminalTask(6106, one.task);
    const firstInput = terminal(one, "merged", "independent-one", "2026-09-06T05:00:00.000Z");
    const secondInput = terminal(two, "merged", "independent-two", "2026-09-06T05:00:00.000Z");
    await Promise.all([
      one.poll.ingest(first.db, firstInput),
      two.poll.ingest(second.db, secondInput),
    ]);
    await Promise.all([
      one.poll.ingest(first.db, {
        ...firstInput,
        deliveryId: "provider-status:poll:independent-one-copy",
      }),
      two.poll.ingest(second.db, {
        ...secondInput,
        deliveryId: "provider-status:poll:independent-two-copy",
      }),
    ]);
    const records = await seed.db
      .select()
      .from(codeOwnershipRecords)
      .where(inArray(codeOwnershipRecords.taskId, [one.task.taskId, two.task.taskId]));
    expect(records).toHaveLength(2);
    expect(new Set(records.map((row) => row.taskId))).toEqual(
      new Set([one.task.taskId, two.task.taskId]),
    );
    for (const record of records)
      expect(record).toMatchObject({
        host: "github.com",
        forgeRepoId: "7",
        commitSha: "d".repeat(40),
      });
  });

  it("closes a merged task from the browser only after other work releases its shared account lock", async () => {
    const fixture = await seedTerminalTask(6107);
    const { taskId, accountId, userId } = fixture.task;
    const polled = fixture.poll.forInput(
      terminal(fixture, "merged", "browser-close", "2026-09-06T05:00:00.000Z"),
    );
    const { repository, assertRequestEvidence } = must(polled.options.pollTaskPin, "poll evidence");
    const other = holdLocks(second, (tx) => lockProjectCoverage(tx, accountId, []));
    let closing: Promise<{ applied: boolean }> | undefined;
    let settled: Promise<PromiseSettledResult<{ applied: boolean }>[]> | undefined;
    try {
      await other.ready;
      closing = ingestProviderTerminalEvent(
        first.db,
        {
          ...polled.input,
          deliveryId: `provider-status:archive:${taskId}:browser-close`,
          participantUserId: userId,
        },
        { archiveTaskPin: { repository, assertRequestEvidence } },
      );
      settled = Promise.allSettled([closing]);
      expect(await env.waitUntilBlocked(first, { operation: closing })).toEqual([second.pid]);
    } finally {
      await other.end();
      await settled;
    }
    expect(await closing).toMatchObject({ applied: true });
  });

  it.each(["closed", "stale", "unmatched", "unknown repository"] as const)(
    "does not record merge ownership for %s evidence",
    async (mode) => {
      const fixture = await seedTerminalTask(
        6110 + ["closed", "stale", "unmatched", "unknown repository"].indexOf(mode),
      );
      const input = terminal(
        fixture,
        mode === "closed" ? "closed" : "merged",
        `negative-${mode}`,
        "2026-09-06T05:00:00.000Z",
      );
      if (mode === "stale")
        await fixture.poll.ingest(
          first.db,
          terminal(fixture, "closed", "newer-close", "2026-09-06T06:00:00.000Z"),
        );
      if (mode === "unmatched")
        input.eventPayload = { ...input.eventPayload, number: 99999, headBranch: "foreign" };
      if (mode === "unknown repository") input.repository = null;
      if (mode === "unmatched")
        await expect(fixture.poll.ingest(second.db, input)).rejects.toThrow(
          "Exact poll request changed",
        );
      else if (mode === "unknown repository")
        await expect(fixture.poll.ingest(second.db, input)).rejects.toThrow(
          "archive repository changed",
        );
      else await fixture.poll.ingest(second.db, input);
      expect(
        await seed.db
          .select()
          .from(codeOwnershipRecords)
          .where(eq(codeOwnershipRecords.taskId, fixture.task.taskId)),
      ).toEqual([]);
    },
  );

  it("conflicting merge evidence cannot replace the committed ownership witness", async () => {
    const fixture = await seedTerminalTask(6120);
    const input = terminal(fixture, "merged", "conflicting-merge-sha", "2026-09-06T05:00:00.000Z");
    await fixture.poll.ingest(first.db, input);
    const before = await seed.db
      .select()
      .from(codeOwnershipRecords)
      .where(eq(codeOwnershipRecords.taskId, fixture.task.taskId));
    await expect(
      fixture.poll.ingest(second.db, {
        ...input,
        payloadHash: "f".repeat(64),
        eventPayload: { ...input.eventPayload, mergeCommitSha: "e".repeat(40) },
      }),
    ).rejects.toThrow("contradictory terminal evidence");
    expect(
      await seed.db
        .select()
        .from(codeOwnershipRecords)
        .where(eq(codeOwnershipRecords.taskId, fixture.task.taskId)),
    ).toEqual(before);
  });
});
