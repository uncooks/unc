import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { seedTerminalPollEvidence } from "../helpers/terminal-poll-evidence";
import { seedCompletedResultPublication } from "../helpers/completed-result-publication";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { RuntimeGitProvider } from "@/server/git/provider";
import { fixtureGitProbe, seedVerifiedGitTaskAgents } from "../helpers/verified-git-execution";
import { CommandAckLostError, CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { seedProjectGitToken } from "../helpers/secrets";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import {
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { ensurePendingInputsDrainable } from "@/server/engine/delivery";
import { flushBackgroundWork } from "@/server/engine/background";
import { resumeRetryParkedAgent } from "@/server/engine/scheduled-dispatch";
import {
  confirmManualAgentReplacementStop,
  recoverManualAgentReplacement,
} from "@/server/engine/manual-agent-replacement";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { recoverAgentSpawn } from "@/server/engine/spawn-repair";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import {
  handleRuntimeSpawnEffect,
  handleRuntimeWakeEffect,
} from "@/server/task-state/effects/runtime-spawn";
import { conversationBranchRolloverPayloadSchema } from "@/server/engine/results/conversation-branch-rollover-contract";
import { activeConversationBranchRollover } from "@/server/engine/results/conversation-branch-rollover-query";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { must } from "../helpers/assert";
import {
  appendAndProjectTaskLifecycle,
  appendAndProjectAgentLifecycle,
} from "@/server/lifecycle/projector";
import {
  armConversationBranchRollover,
  handleConversationBranchRollover,
  CONVERSATION_REPLACEMENT_TIMEOUT_MS,
} from "@/server/engine/results/conversation-branch-rollover";
import { updateTaskPolicy } from "../helpers/fixtures";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  events,
  providerEventReceipts,
  pendingAgentInputs,
  runtimes,
  secrets,
  accountIntegrationProjects,
  resultItems,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { type ProviderTerminalIngressInput } from "@/server/engine/results/provider-terminal";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { sendRuntimeCommand, CommandAckRejectedError } from "@/server/runtime/commands";
import { hostExecutionTarget, scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  connectTestRuntime,
  createTestRuntime,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
}));
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

/** Two delivery ids for one merge retain one closing fact and the exact winning Result. */
describePostgres("duplicate provider merge receipts keep the winning Result", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let poll: PostgresSession;
  let webhook: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "provider-merge-duplicate-receipt",
      schema: { kind: "app" },
    });
    [seed, poll, webhook] = await Promise.all([
      env.session("duplicate merge seeder"),
      env.session("duplicate merge status poll"),
      env.session("duplicate merge webhook"),
    ]);
    setTestDb(seed.db);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockResolvedValue({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: "provider-merge-duplicate-receipt",
      accepted: true,
    });
  });

  async function publishedResult(n: number) {
    const seeded = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber: n,
      taskSlug: `duplicate-merge-${String(n)}`,
      coordinatorState: "working",
    });
    await seedVerifiedGitCoordinator(seed.db, seeded);
    await updateTaskPolicy(seed.db, seeded.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const runtime = await createTestRuntime(seed.db, {
      accountId: seeded.accountId,
    });
    const branch = `duplicate-merge-${String(n)}`;
    const headSha = n.toString(16).padStart(40, "1");
    await seed.db
      .update(agents)
      .set({ runtimeId: runtime.runtimeId, branchName: branch })
      .where(eq(agents.id, seeded.coordinator.id));
    await seed.db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(seed.db, seeded.taskId)),
      id: ulid(),
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      type: "commit",
      title: "Result head",
      refData: { sha: headSha, branch, message: "Result head" },
    });
    const attempt = await commitResultSubmission(seed.db, {
      taskId: seeded.taskId,
      projectId: seeded.projectId,
      coordinatorAgentId: seeded.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: `submit-${String(n)}`, summary: "Merged Result", include: [] },
      repository: {
        kind: "repository_snapshot",
        branch,
        headSha,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { state: "open" },
      },
    });
    const [item] = await seed.db
      .select()
      .from(resultItems)
      .where(
        and(
          eq(resultItems.attemptId, attempt.attemptId),
          eq(resultItems.registeredType, "repository_snapshot"),
        ),
      );
    if (!item) throw new Error("primary item missing");
    const providerPullRequestId = `duplicate-merge-pr-${String(n)}`;
    const publicationId = ulid();
    await seedCompletedResultPublication(seed.db, {
      id: publicationId,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      primaryItemId: item.id,
      provider: "github",
      providerPullRequestId,
      providerPullRequestNumber: n,
      providerPullRequestUrl: `https://github.com/o/r/pull/${String(n)}`,
      baseBranch: "main",
      headBranch: branch,
      submittedHeadSha: headSha,
      createdAt: new Date("2026-09-06T05:00:00.000Z"),
    });
    const merge = (
      deliveryId: string,
      payloadHash: string,
      occurredAt: string,
    ): ProviderTerminalIngressInput => ({
      projectId: seeded.projectId,
      provider: "github",
      deliveryId,
      payloadHash,
      eventKind: "pull_request_merged",
      eventPayload: {
        providerPullRequestId,
        number: n,
        headBranch: branch,
        terminalHeadSha: headSha,
        mergeCommitSha: "c".repeat(40),
        occurredAt,
      },
    });
    const olderMerge = merge(
      `provider-status:poll:older-${String(n)}`,
      "b".repeat(64),
      "2026-09-06T06:00:00.000Z",
    );
    const ingress = await seedTerminalPollEvidence(
      seed.db,
      seeded,
      olderMerge.eventPayload,
      publicationId,
    );
    return {
      seeded,
      attempt,
      ingress,
      pollMerge: merge(
        `provider-status:poll:${seeded.taskId}`,
        "a".repeat(64),
        "2026-09-06T06:00:00.400Z",
      ),
      olderMerge,
    };
  }

  it("ignores the older concurrent receipt without appending another closing fact", async () => {
    const fixture = await publishedResult(61_300);
    const gate = gateBeforeCommit(poll);
    const polled = fixture.ingress.ingest(gate.db, fixture.pollMerge);
    void polled.catch(() => undefined);
    let delivered: ReturnType<typeof fixture.ingress.ingest> | undefined;
    try {
      await gate.entered;
      delivered = fixture.ingress.ingest(webhook.db, fixture.olderMerge);
      void delivered.catch(() => undefined);
      expect(await env.waitUntilBlocked(webhook, { operation: delivered })).toContain(poll.pid);
    } finally {
      gate.release();
      await Promise.allSettled([polled, delivered]);
    }
    await expect(polled).resolves.toMatchObject({ applied: true });
    await expect(delivered).resolves.toMatchObject({ applied: false, resolution: "ignored" });

    const receipts = await seed.db
      .select()
      .from(providerEventReceipts)
      .where(eq(providerEventReceipts.taskId, fixture.seeded.taskId))
      .orderBy(asc(providerEventReceipts.receivedAt));
    expect(receipts.map((receipt) => [receipt.deliveryId, receipt.resolution])).toEqual([
      [fixture.pollMerge.deliveryId, "matched"],
      [fixture.olderMerge.deliveryId, "ignored"],
    ]);
    const [pollReceipt, webhookReceipt] = receipts;
    if (!pollReceipt?.ingressLifecycleEventId) throw new Error("poll merge fact missing");
    expect(webhookReceipt?.ingressLifecycleEventId).toBeNull();
    const completions = await seed.db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.taskId, fixture.seeded.taskId), eq(events.eventType, "TaskCompleted")));
    expect(completions.map((event) => event.id).sort()).toEqual([
      pollReceipt.ingressLifecycleEventId,
    ]);
    const [state] = await seed.db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.seeded.taskId));
    expect(state).toMatchObject({
      phase: "closed",
      outcome: "success",
      closureCause: "pr_merged",
      lastLifecycleEventId: pollReceipt.ingressLifecycleEventId,
    });

    expect(
      (
        await seed.db.select().from(taskResults).where(eq(taskResults.id, fixture.attempt.resultId))
      )[0],
    ).toMatchObject({ state: "accepted", acceptanceCause: "provider_merge" });
    const view = await loadTaskResultViews(seed.db, fixture.seeded.taskId);
    expect(view.currentResult).toBeNull();
    expect(view.winningAcceptedResult).toMatchObject({
      id: fixture.attempt.resultId,
      currentAttemptId: fixture.attempt.attemptId,
    });
  });
  it("serializes conversational receipt replay on one nonterminal observation and checkpoint", async () => {
    const f = await publishedResult(61_301);
    const agent = must(
      (await seed.db.select().from(agents).where(eq(agents.id, f.seeded.coordinator.id)))[0],
      "coordinator missing",
    );
    const checkout = await hostExecutionTarget(seed.db, f.seeded.projectId);
    await updateTaskPolicy(seed.db, f.seeded.taskId, {
      kind: "collab",
      deliveryCode: "required",
      resultRequirement: "optional",
      runtimeId: agent.runtimeId,
    });
    await seed.db
      .update(agents)
      .set({
        sessionId: "concurrent-provider-session",
        executionProjectId: f.seeded.projectId,
        executionRepo: checkout.snapshot,
      })
      .where(eq(agents.id, agent.id));
    await seed.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: f.seeded.taskId,
        agentId: agent.id,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        dedupeKey: `conversation-duplicate-live:${agent.id}`,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId: agent.id,
          runtimeId: must(agent.runtimeId, "runtime missing"),
          executionGeneration: 0,
          spawnIncarnationId: crypto.randomUUID(),
        },
      }),
    );
    const gate = gateBeforeCommit(poll);
    const first = f.ingress.ingest(gate.db, f.pollMerge);
    void first.catch(() => undefined);
    let second: ReturnType<typeof f.ingress.ingest> | undefined;
    try {
      await gate.entered;
      second = f.ingress.ingest(webhook.db, f.olderMerge);
      void second.catch(() => undefined);
      expect(await env.waitUntilBlocked(webhook, { operation: second })).toContain(poll.pid);
    } finally {
      gate.release();
      await Promise.allSettled([first, second]);
    }
    await expect(first).resolves.toMatchObject({ applied: true });
    await expect(second).resolves.toMatchObject({ applied: false, resolution: "ignored" });
    const receipts = await seed.db
      .select()
      .from(providerEventReceipts)
      .where(eq(providerEventReceipts.taskId, f.seeded.taskId));
    expect(new Set(receipts.map((row) => row.ingressLifecycleEventId)).size).toBe(1);
    await runEffectSweep(seed.db);
    await flushBackgroundWork();
    const facts = await seed.db.select().from(events).where(eq(events.taskId, f.seeded.taskId));
    expect(facts.filter((row) => row.eventType === "TaskRepositoryMergeObserved")).toHaveLength(1);
    expect(facts.filter((row) => row.eventType === "ResultAccepted")).toHaveLength(1);
    expect(facts.filter((row) => row.eventType === "TaskCompleted")).toHaveLength(0);
    expect(
      (await seed.db.select().from(taskStates).where(eq(taskStates.taskId, f.seeded.taskId)))[0]
        ?.phase,
    ).toBe("execute");
    expect(
      await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.seeded.taskId),
            eq(taskEffects.effectKind, "conversation_branch_rollover"),
          ),
        ),
    ).toHaveLength(1);
  });

  async function unstartedRollover(n: number, live = false, withWorker = false) {
    const s = await scaffoldTask(seed.db, {
      taskNumber: n,
      taskStatus: "running",
      coordinatorState: "unknown",
      workerState: "unknown",
      withWorker,
    });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });

    await connectTestRuntime(seed.db, runtimeId);
    await updateTaskPolicy(seed.db, s.taskId, {
      kind: "collab",
      deliveryCode: "required",
      resultRequirement: "optional",
      runtimeId,
    });
    await seedVerifiedGitTaskAgents(seed.db, s);
    const probe = vi
      .spyOn(RuntimeGitProvider.prototype, "probe")
      .mockImplementation(fixtureGitProbe);
    onTestFinished(() => {
      probe.mockRestore();
    });
    if (live) {
      await seed.db.transaction(async (tx) => {
        const current = must(
          (await tx.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
          "writer missing",
        );
        const requested = await appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          previousLifecycleEventId: current.lastLifecycleEventId,
          dedupeKey: `start-captured:${s.taskId}`,
          source: "system",
          payload: {
            type: "AgentLifecycleSpawnRequested",
            agentId: s.coordinator.id,
            runtimeId,
            executionGeneration: 0,
            spawnIncarnationId: crypto.randomUUID(),
          },
        });
        const payload = requested.event.payload;
        if (payload.type !== "AgentLifecycleSpawnRequested") throw new Error("wrong lifecycle");
        await appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          previousLifecycleEventId: requested.event.id,
          dedupeKey: `spawn-captured:${s.taskId}`,
          source: "runtime",
          payload: { ...payload, type: "AgentLifecycleSpawned", pid: 1234, turnEpoch: 0 },
        });
      });
    }
    await seed.db
      .update(agents)
      .set({ sessionId: "retained-start-session" })
      .where(eq(agents.id, s.coordinator.id));
    const resultId = ulid(),
      attemptId = ulid(),
      reviewId = ulid();
    await seed.db.transaction(async (tx) => {
      const state = must(
        (await tx.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
        "state missing",
      );
      const submitted = await appendAndProjectTaskLifecycle(tx, {
        taskId: s.taskId,
        previousLifecycleEventId: state.lastLifecycleEventId,
        dedupeKey: `race-submitted:${attemptId}`,
        source: "system",
        payload: { type: "ResultSubmitted", cycle: 1, resultId, attemptId },
      });
      const accepted = await appendAndProjectTaskLifecycle(tx, {
        taskId: s.taskId,
        previousLifecycleEventId: submitted.event.id,
        dedupeKey: `race-accepted:${attemptId}`,
        source: "system",
        payload: { type: "ResultAccepted", cycle: 1, resultId, attemptId, reviewId },
      });
      const task = must(
        (await tx.select().from(tasks).where(eq(tasks.id, s.taskId)))[0],
        "task missing",
      );
      await armConversationBranchRollover(tx, {
        task,
        cycle: 1,
        resultId,
        attemptId,
        reviewId,
        acceptanceEventId: accepted.event.id,
        mergeSha: "c".repeat(40),
        acceptedHeadSha: "a".repeat(40),
      });
    });
    const parent = must(
      (
        await seed.db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "conversation_branch_rollover"),
            ),
          )
      )[0],
      "rollover missing",
    );
    const leaseToken = ulid();
    await seed.db
      .update(taskEffects)
      .set({ state: "leased", leaseToken, leaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(taskEffects.id, parent.id));
    const original = must(
      (await seed.db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
      "agent missing",
    );
    return { s, runtimeId, parent, leaseToken, original };
  }

  it("serializes duplicate rollover claims without advancing the replacement twice", async () => {
    const { s, parent, leaseToken, original } = await unstartedRollover(61_303);
    const gate = gateBeforeCommit(poll);
    const first = handleConversationBranchRollover(gate.db, {
      ...parent,
      state: "leased",
      leaseToken,
    });
    void first.catch(() => undefined);
    let second: ReturnType<typeof handleConversationBranchRollover> | undefined;
    try {
      await gate.entered;
      second = handleConversationBranchRollover(webhook.db, {
        ...parent,
        state: "leased",
        leaseToken,
      });
      void second.catch(() => undefined);
      expect(await env.waitUntilBlocked(webhook, { operation: second })).toContain(poll.pid);
    } finally {
      gate.release();
      await Promise.allSettled([first, second]);
    }
    await expect(first).resolves.toMatchObject({ outcome: "waiting" });
    await expect(second).resolves.toMatchObject({ outcome: "waiting" });
    const current = must(
      (await seed.db.select().from(agents).where(eq(agents.id, original.id)))[0],
      "agent missing",
    );
    expect(current.executionGeneration).toBe(1);
    expect(current.branchName).not.toBe(original.branchName);
    expect(
      await seed.db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake"))),
    ).toHaveLength(1);
  });

  it.each([false, true])(
    "manual Start during rollover joins the fresh replacement (exact exited writer: %s)",
    async (live) => {
      const { s, runtimeId, parent, leaseToken, original } = await unstartedRollover(
        live ? 61_305 : 61_304,
        live,
      );
      await connectTestRuntime(seed.db, runtimeId);
      const leasedParent = { ...parent, state: "leased" as const, leaseToken };
      const participant = must(
        conversationBranchRolloverPayloadSchema.parse(parent.payload).participants[0],
        "participant missing",
      );
      if (live) {
        expect((await handleConversationBranchRollover(poll.db, leasedParent)).outcome).toBe(
          "waiting",
        );
        const stopped = must(
          (await seed.db.select().from(agents).where(eq(agents.id, original.id)))[0],
          "writer missing",
        );
        await seed.db.transaction((tx) =>
          appendAndProjectAgentLifecycle(tx, {
            taskId: s.taskId,
            agentId: original.id,
            previousLifecycleEventId: stopped.lastLifecycleEventId,
            dedupeKey: `manual-start-exit:${s.taskId}`,
            source: "runtime",
            payload: {
              type: "AgentLifecycleExited",
              agentId: original.id,
              runtimeId,
              executionGeneration: participant.generation,
              spawnIncarnationId: participant.incarnation,
              exitCode: 0,
              signal: null,
              reason: "stopped",
            },
          }),
        );
      }
      const start = {
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: original.id,
        commandId: crypto.randomUUID(),
        userId: s.userId,
      };
      // Retain durable browser admission; drive its post-commit conversion explicitly.
      await deferredPostCommitWork.run([], () => requestBrowserAgentRespawn(webhook.db, start));
      const request = must(
        (
          await seed.db
            .update(taskEffects)
            .set({
              state: "leased",
              attemptState: "claimed",
              leaseToken: ulid(),
              leaseExpiresAt: new Date(Date.now() + 60_000),
            })
            .where(
              and(
                eq(taskEffects.taskId, s.taskId),
                eq(taskEffects.effectKind, "agent_spawn_request"),
              ),
            )
            .returning()
        )[0],
        "Start request missing",
      );
      const gate = gateBeforeCommit(poll);
      const holder = gate.db.transaction(async (tx) => {
        await tx.select().from(tasks).where(eq(tasks.id, s.taskId)).for("update");
      });
      void holder.catch(() => undefined);
      let conversion: ReturnType<typeof recoverAgentSpawn> | undefined;
      try {
        await gate.entered;
        conversion = recoverAgentSpawn(webhook.db, {
          taskId: s.taskId,
          identity: { agentId: original.id, executionGeneration: original.executionGeneration },
          effect: request,
        });
        void conversion.catch(() => undefined);
        expect(await env.waitUntilBlocked(webhook, { operation: conversion })).toContain(poll.pid);
      } finally {
        gate.release();
        await Promise.allSettled([holder, conversion]);
      }
      await expect(conversion).resolves.toMatchObject({
        outcome: "waiting",
        reason: "conversation branch rollover owns replacement",
      });
      const waiting = must(
        (await seed.db.select().from(agents).where(eq(agents.id, original.id)))[0],
        "writer missing",
      );
      expect(waiting.executionGeneration).toBe(original.executionGeneration);
      expect(waiting.turnIncarnationId).toBe(original.turnIncarnationId);
      expect(waiting.branchName).toBe(original.branchName);
      expect(
        await seed.db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
          ),
      ).toHaveLength(0);

      expect((await handleConversationBranchRollover(poll.db, leasedParent)).outcome).toBe(
        "waiting",
      );
      await expect(
        recoverAgentSpawn(webhook.db, {
          taskId: s.taskId,
          identity: { agentId: original.id, executionGeneration: original.executionGeneration },
          effect: request,
        }),
      ).resolves.toMatchObject({ outcome: "already_settled" });
      const wake = must(
        (
          await seed.db
            .update(taskEffects)
            .set({
              state: "leased",
              attemptState: "claimed",
              leaseToken: ulid(),
              leaseExpiresAt: new Date(Date.now() + 60_000),
            })
            .where(eq(taskEffects.id, participant.wakeEffectId))
            .returning()
        )[0],
        "fresh wake missing",
      );
      expect(wake.payload).toMatchObject({ freshBranch: true, firstStartParentBranch: "main" });
      vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      expect((await handleRuntimeWakeEffect(poll.db, wake)).outcome).toBe("ambiguous");
      const fresh = must(
        (await seed.db.select().from(agents).where(eq(agents.id, original.id)))[0],
        "fresh writer missing",
      );
      expect(fresh).toMatchObject({
        branchName: participant.branch,
        executionGeneration: participant.generation + 1,
        turnIncarnationId: participant.nextIncarnation,
        sessionId: "retained-start-session",
      });
      expect(fresh.branchName).not.toBe(original.branchName);
      const sent = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map((call) => call[1])
        .find(
          (command) => command.type === "SpawnAgent" && command.agentId === String(original.id),
        );
      expect(sent).toMatchObject({
        gitConfig: {
          worktree: {
            branch: participant.branch,
            parentBranch: "main",
            type: "Branch",
            localStartPoint: false,
            preserveExistingBranch: false,
          },
        },
      });
      await seed.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: original.id,
          previousLifecycleEventId: fresh.lastLifecycleEventId,
          dedupeKey: `manual-start-fresh:${s.taskId}`,
          source: "runtime",
          payload: {
            type: "AgentLifecycleSpawned",
            agentId: original.id,
            runtimeId,
            executionGeneration: fresh.executionGeneration,
            spawnIncarnationId: fresh.turnIncarnationId,
            pid: 5678,
            turnEpoch: 0,
          },
        }),
      );
      expect((await handleRuntimeWakeEffect(poll.db, wake)).outcome).toBe("already_settled");
      expect((await handleConversationBranchRollover(poll.db, leasedParent)).outcome).toBe(
        "settled",
      );
      expect(await activeConversationBranchRollover(seed.db, s.taskId)).toBeNull();
      await expect(requestBrowserAgentRespawn(webhook.db, start)).resolves.toEqual({ ok: true });
      expect(
        await seed.db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserRespawnAgent"))),
      ).toHaveLength(1);
      expect(
        await seed.db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
          ),
      ).toHaveLength(0);
    },
  );

  it("manual Start with a captured PID cannot convert its stop continuation ahead of rollover", async () => {
    const { s, runtimeId, parent, leaseToken, original } = await unstartedRollover(61_306, true);
    await connectTestRuntime(seed.db, runtimeId);
    const leasedParent = { ...parent, state: "leased" as const, leaseToken };
    expect((await handleConversationBranchRollover(poll.db, leasedParent)).outcome).toBe("waiting");
    // A disconnected process can be unknown while retaining its exact PID.
    await seed.db.update(agents).set({ state: "unknown" }).where(eq(agents.id, original.id));
    await deferredPostCommitWork.run([], () =>
      requestBrowserAgentRespawn(webhook.db, {
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: original.id,
        commandId: crypto.randomUUID(),
        userId: s.userId,
      }),
    );
    const stop = must(
      (
        await seed.db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_stop")))
      ).find(
        (row) =>
          row.payload && typeof row.payload === "object" && "manualReplacement" in row.payload,
      ),
      "manual stop missing",
    );
    const stopping = must(
      (await seed.db.select().from(agents).where(eq(agents.id, original.id)))[0],
      "writer missing",
    );
    const exited = await seed.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: s.taskId,
        agentId: original.id,
        previousLifecycleEventId: stopping.lastLifecycleEventId,
        dedupeKey: `manual-pid-exit:${s.taskId}`,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: original.id,
          runtimeId,
          executionGeneration: original.executionGeneration,
          spawnIncarnationId: original.turnIncarnationId,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
    const repairId = must(
      await confirmManualAgentReplacementStop(webhook.db, stop, { exitEventId: exited.event.id }),
      "manual repair missing",
    );
    const repair = must(
      (
        await seed.db
          .update(taskEffects)
          .set({
            state: "leased",
            attemptState: "claimed",
            leaseToken: ulid(),
            leaseExpiresAt: new Date(Date.now() + 60_000),
          })
          .where(eq(taskEffects.id, repairId))
          .returning()
      )[0],
      "manual repair missing",
    );
    await expect(recoverManualAgentReplacement(webhook.db, repair)).resolves.toMatchObject({
      outcome: "waiting",
      reason: "conversation branch rollover owns replacement",
    });
    const waiting = must(
      (await seed.db.select().from(agents).where(eq(agents.id, original.id)))[0],
      "writer missing",
    );
    expect(waiting.turnIncarnationId).toBe(original.turnIncarnationId);
    expect(waiting.branchName).toBe(original.branchName);
    expect((await handleConversationBranchRollover(poll.db, leasedParent)).outcome).toBe("waiting");
    const participant = must(
      conversationBranchRolloverPayloadSchema.parse(parent.payload).participants[0],
      "participant missing",
    );
    const fresh = must(
      (await seed.db.select().from(agents).where(eq(agents.id, original.id)))[0],
      "writer missing",
    );
    expect(fresh).toMatchObject({
      branchName: participant.branch,
      turnIncarnationId: participant.nextIncarnation,
      executionGeneration: 1,
    });
    await expect(recoverManualAgentReplacement(webhook.db, repair)).resolves.toMatchObject({
      outcome: "succeeded",
    });
    expect(
      await seed.db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn"))),
    ).toHaveLength(0);
    expect(await activeConversationBranchRollover(seed.db, s.taskId)).toMatchObject({
      id: parent.id,
    });
  });

  const failureModes = [
    "worker_start",
    "worker_retry",
    "coordinator",
    "coordinator_prepare",
    "adapter",
    "model",
    "credentials",
    "compensation",
    "dead_reservation",
    "disconnect_before",
    "disconnect_after",
    "timeout_no_send",
    "timeout_preparing",
    "timeout_ack_loss",
    "timeout_acked",
    "runtime_timeout",
  ] as const;
  it.each(failureModes)("converges replacement failure %s onto its fresh branch", async (mode) => {
    const { s, runtimeId, parent, leaseToken } = await unstartedRollover(
      61_320 + failureModes.indexOf(mode),
      false,
      !mode.startsWith("coordinator"),
    );
    const connection = await connectTestRuntime(seed.db, runtimeId);
    await setRuntimeStateStream(seed.db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    const leasedParent = { ...parent, state: "leased" as const, leaseToken };
    const payload = conversationBranchRolloverPayloadSchema.parse(parent.payload);
    const failedId = mode.startsWith("coordinator")
      ? s.coordinator.id
      : must(s.worker, "worker missing").id;
    const participant = must(
      payload.participants.find((p) => p.agentId === failedId),
      "participant missing",
    );
    const queuedInputId = ulid();
    await seed.db.insert(pendingAgentInputs).values({
      id: queuedInputId,
      taskId: s.taskId,
      targetAgentId: failedId,
      kind: "review_notice",
      payload: "Continue after failed replacement is repaired",
    });
    expect(await ensurePendingInputsDrainable(seed.db, failedId)).toBe("queue");
    expect((await handleConversationBranchRollover(poll.db, leasedParent)).outcome).toBe("waiting");
    async function lease(id: string) {
      return must(
        (
          await seed.db
            .update(taskEffects)
            .set({
              state: "leased",
              attemptState: "claimed",
              leaseToken: ulid(),
              leaseExpiresAt: new Date(Date.now() + 60_000),
            })
            .where(eq(taskEffects.id, id))
            .returning()
        )[0],
        "effect missing",
      );
    }
    async function spawned(agentId: number, dedupeKey: string) {
      const agent = must(
        (await seed.db.select().from(agents).where(eq(agents.id, agentId)))[0],
        "writer missing",
      );
      await seed.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          dedupeKey,
          source: "runtime",
          payload: {
            type: "AgentLifecycleSpawned",
            agentId,
            runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            turnEpoch: 0,
            pid: 9876,
          },
        }),
      );
      // The started process reports its first Idle, as the runtime does after Spawned.
      const live = must(
        (await seed.db.select().from(agents).where(eq(agents.id, agentId)))[0],
        "spawned writer missing",
      );
      await seed.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId,
          previousLifecycleEventId: live.lastLifecycleEventId,
          dedupeKey: `${dedupeKey}:idle`,
          source: "runtime",
          payload: {
            type: "AgentLifecycleStateChanged",
            agentId,
            runtimeId,
            executionGeneration: live.executionGeneration,
            spawnIncarnationId: live.turnIncarnationId ?? "",
            turnEpoch: 0,
            state: "idle",
            runtimeObservedAt: new Date().toISOString(),
          },
        }),
      );
    }
    for (const p of payload.participants) {
      if (
        p.agentId === failedId &&
        !["worker_start", "worker_retry", "coordinator", "runtime_timeout"].includes(mode)
      )
        continue;
      const wake = await lease(p.wakeEffectId);
      expect(await handleRuntimeWakeEffect(poll.db, wake)).toMatchObject({ outcome: "ambiguous" });
      if (p.agentId !== failedId) {
        await spawned(p.agentId, `failure-sibling-ready:${parent.id}`);
        expect((await handleRuntimeWakeEffect(poll.db, wake)).outcome).toBe("already_settled");
      }
    }
    const fresh = must(
      (await seed.db.select().from(agents).where(eq(agents.id, failedId)))[0],
      "replacement missing",
    );
    expect(fresh.branchName).toBe(participant.branch);
    const fixedModel = fresh.agentConfig.model === "opus" ? "sonnet" : "opus";
    const signalFailure = [
      "worker_start",
      "worker_retry",
      "coordinator",
      "runtime_timeout",
    ].includes(mode);
    const stopRecovery = [
      "disconnect_after",
      "timeout_ack_loss",
      "timeout_acked",
      "dead_reservation",
    ].includes(mode);
    let staleWake: typeof parent | null = null;
    if (signalFailure) {
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "SpawnFailed",
          agentId: String(failedId),
          executionGeneration: fresh.executionGeneration,
          spawnIncarnationId: fresh.turnIncarnationId,
          error:
            mode === "runtime_timeout" ? "spawn timed out after 300s" : "adapter startup failed",
          errorClass: mode === "worker_retry" ? "transient" : "permanent",
        }),
        testSignalContext({
          runtimeId,
          connectionId: connection.connectionId,
          signalId: crypto.randomUUID(),
          sessionAuthority: sessionAuthority(
            runtimeId,
            connection.connectionId,
            connection.activeConnectionSeq,
          ),
        }),
      );
    } else {
      // Capabilities may change after admission but before preparation.
      const admitted =
        mode === "adapter" || mode === "model" || mode === "coordinator_prepare"
          ? await lease(participant.wakeEffectId)
          : null;
      if (mode === "adapter" || mode === "model" || mode === "coordinator_prepare")
        await seed.db
          .update(runtimes)
          .set({
            availableAdapters:
              mode === "adapter"
                ? []
                : [{ id: "claude", name: "Claude", models: [{ efforts: [], id: fixedModel }] }],
          })
          .where(eq(runtimes.id, runtimeId));
      if (mode === "credentials") {
        const [grant] = await seed.db
          .select()
          .from(accountIntegrationProjects)
          .where(eq(accountIntegrationProjects.projectId, s.projectId));
        if (!grant) throw new Error("Missing rollover PAT grant");
        expect(
          await seed.db
            .delete(secrets)
            .where(eq(secrets.scopeId, grant.accountIntegrationId))
            .returning({ id: secrets.id }),
        ).toHaveLength(1);
      }
      if (mode === "disconnect_before") {
        await seed.db
          .update(runtimes)
          .set({ status: "disconnected" })
          .where(eq(runtimes.id, runtimeId));
        staleWake = await lease(participant.wakeEffectId);
        expect((await handleRuntimeWakeEffect(poll.db, staleWake)).outcome).toBe("waiting");
      } else if (mode === "timeout_preparing") {
        staleWake = await lease(participant.wakeEffectId);
        // Placement can reserve working before the preparer reaches its final send fence.
        await seed.db.update(agents).set({ state: "working" }).where(eq(agents.id, failedId));
      } else {
        if (mode === "compensation")
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
            await runSendBoundary(args);
            throw new CommandAckRejectedError(String(args[4]), "adapter reservation rejected");
          });
        if (mode === "timeout_no_send")
          vi.mocked(sendRuntimeCommand).mockImplementation(() => {
            throw new CommandNotDispatchedError("preparation transport unavailable");
          });
        if (stopRecovery && mode !== "timeout_acked" && mode !== "dead_reservation")
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
            await runSendBoundary(args);
            throw new CommandAckLostError({
              runtimeId,
              commandId: String(args[4]),
              commandType: "SpawnAgent",
              dispatchedAt: new Date(),
              message: "SpawnAgent ACK timed out",
            });
          });
        await runEffectSweep(
          poll.db,
          admitted
            ? {
                claimedEffects: [
                  {
                    ...admitted,
                    state: "leased",
                    attemptState: "claimed",
                    leaseToken: must(admitted.leaseToken, "lease missing"),
                    leaseExpiresAt: must(admitted.leaseExpiresAt, "lease expiry missing"),
                  },
                ],
              }
            : { effectIds: [participant.wakeEffectId], limit: 1 },
        );
        if (mode === "disconnect_after")
          await seed.db
            .update(runtimes)
            .set({ status: "disconnected" })
            .where(eq(runtimes.id, runtimeId));
      }
      if (mode === "dead_reservation") {
        // A terminal child can outlive a placement reservation without a failure projection.
        await seed.db.update(agents).set({ state: "working" }).where(eq(agents.id, failedId));
        await seed.db
          .update(taskEffects)
          .set({ state: "dead", leaseToken: null, leaseExpiresAt: null })
          .where(eq(taskEffects.id, participant.wakeEffectId));
      }
      if (
        (stopRecovery && mode !== "dead_reservation") ||
        mode === "timeout_no_send" ||
        mode === "timeout_preparing"
      ) {
        expect((await handleConversationBranchRollover(poll.db, leasedParent)).outcome).toBe(
          "waiting",
        );
        expect(await activeConversationBranchRollover(seed.db, s.taskId)).toMatchObject({
          id: parent.id,
        });
        // Rewind the fixture clock, not wall-clock sleeps. The deadline is immutable per child.
        await seed.db
          .update(taskEffects)
          .set({ createdAt: new Date(Date.now() - CONVERSATION_REPLACEMENT_TIMEOUT_MS - 1_000) })
          .where(eq(taskEffects.id, participant.wakeEffectId));
      }
    }
    await flushBackgroundWork();
    const errored = must(
      (await seed.db.select().from(agents).where(eq(agents.id, failedId)))[0],
      "failed writer missing",
    );
    expect(errored).toMatchObject({ pid: null, branchName: participant.branch });
    if (signalFailure || ["credentials", "compensation"].includes(mode))
      expect(errored.state).toBe("errored");
    if (mode === "worker_retry") {
      const now = must(errored.retryNotBefore, "automatic retry marker missing");
      await resumeRetryParkedAgent(webhook.db, { agentId: failedId, now });
      expect(
        (await seed.db.select().from(agents).where(eq(agents.id, failedId)))[0]?.turnIncarnationId,
      ).toBe(fresh.turnIncarnationId);
    }
    expect((await handleConversationBranchRollover(poll.db, leasedParent)).outcome).toBe("settled");
    if (mode === "credentials") {
      expect(await activeConversationBranchRollover(seed.db, s.taskId)).toMatchObject({
        state: "dead",
        id: parent.id,
      });
      const { pauseTaskExecution, resumeTaskExecution } =
        await import("@/server/engine/task-pause");
      await pauseTaskExecution(seed.db, { taskId: s.taskId, userId: s.userId, commandId: ulid() });
      await seedProjectGitToken(seed.db, s);
      await deferredPostCommitWork.run([], () =>
        resumeTaskExecution(seed.db, { taskId: s.taskId, userId: s.userId, commandId: ulid() }),
      );
      expect(await activeConversationBranchRollover(seed.db, s.taskId)).toMatchObject({
        state: "pending",
        id: parent.id,
      });
      expect(
        (await handleConversationBranchRollover(poll.db, await lease(parent.id))).outcome,
      ).toBe("settled");
    }
    expect(await activeConversationBranchRollover(seed.db, s.taskId)).toBeNull();
    const dead = must(
      (
        await seed.db.select().from(taskEffects).where(eq(taskEffects.id, participant.wakeEffectId))
      )[0],
      "failed wake missing",
    );
    expect(dead.state).toBe("dead");
    if (
      [
        "adapter",
        "model",
        "coordinator_prepare",
        "credentials",
        "disconnect_before",
        "timeout_no_send",
        "timeout_preparing",
      ].includes(mode)
    )
      expect(dead.dispatchedAt).toBeNull();
    else expect(dead.dispatchedAt).not.toBeNull();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    if (mode === "adapter" || mode === "model" || mode === "coordinator_prepare") {
      await seed.db
        .update(runtimes)
        .set({
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: fixedModel }] },
          ],
        })
        .where(eq(runtimes.id, runtimeId));
      await seed.db
        .update(agents)
        .set({ agentConfig: { type: "claude", model: fixedModel } })
        .where(eq(agents.id, failedId));
    }

    if (mode === "disconnect_before" || mode === "disconnect_after")
      await connectTestRuntime(seed.db, runtimeId);

    if (staleWake) {
      let sent = false;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, () => {
          sent = true;
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: ulid(),
          accepted: true,
        };
      });
      // A preparer holding the cancelled lease cannot send after reconnection.
      expect((await handleRuntimeWakeEffect(poll.db, staleWake)).outcome).not.toBe("ambiguous");
      expect(sent).toBe(false);
      vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    }
    const state = must(
      (await seed.db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
      "task state missing",
    );
    if (mode === "coordinator") {
      expect(state).toMatchObject({ phase: "closed", outcome: "error" });
      expect(
        await seed.db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskFailed"))),
      ).toHaveLength(1);
      expect(
        (
          await seed.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, queuedInputId))
        )[0]?.dispatchClaimedAt ?? null,
      ).toBeNull();
      return;
    }
    expect(state.phase).not.toBe("closed");
    expect(
      (
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, queuedInputId))
      )[0]?.dispatchClaimedAt,
    ).toBeNull();
    if (stopRecovery) {
      const stopped = must(
        (await seed.db.select().from(agents).where(eq(agents.id, failedId)))[0],
        "stop owner missing",
      );
      const stopId = must(stopped.stopReason, "timeout retirement marker missing").slice(
        "manual_replacement:".length,
      );
      expect(stopped.stopReason).toBe(`manual_replacement:${stopId}`);
      expect(await ensurePendingInputsDrainable(seed.db, failedId)).toBe("queue");
      const exactStop = must(
        (await seed.db.select().from(taskEffects).where(eq(taskEffects.id, stopId)))[0],
        "exact stop missing",
      );
      expect(exactStop).toMatchObject({
        runtimeId,
        executionGeneration: fresh.executionGeneration,
        spawnIncarnationId: fresh.turnIncarnationId,
      });
      await runEffectSweep(poll.db, { effectIds: [stopId], limit: 1 });
      const stop = must(
        (await seed.db.select().from(taskEffects).where(eq(taskEffects.id, stopId)))[0],
        "stop missing",
      );
      const childId =
        stop.result && "childEffectId" in stop.result ? stop.result.childEffectId : null;
      const child = must(
        (
          await seed.db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, must(childId, "stop recovery child missing")))
        )[0],
        "recovery child missing",
      );
      await spawned(failedId, `timeout-recovered:${parent.id}`);
      expect((await handleRuntimeSpawnEffect(poll.db, child)).outcome).toBe("already_settled");
    } else if (mode !== "worker_retry") {
      await deferredPostCommitWork.run([], () =>
        requestBrowserAgentRespawn(webhook.db, {
          projectId: s.projectId,
          taskId: s.taskId,
          agentId: failedId,
          commandId: crypto.randomUUID(),
          userId: s.userId,
        }),
      );
      const request = must(
        (
          await seed.db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, s.taskId),
                eq(taskEffects.effectKind, "agent_spawn_request"),
              ),
            )
        )[0],
        "manual request missing",
      );
      const recovery = await recoverAgentSpawn(webhook.db, {
        taskId: s.taskId,
        identity: { agentId: failedId, executionGeneration: fresh.executionGeneration },
        effect: await lease(request.id),
      });
      if (recovery.outcome !== "already_settled") throw new Error("Start did not convert");
      const child = await lease(must(recovery.childEffectId, "Start child missing"));
      expect((await handleRuntimeSpawnEffect(poll.db, child)).outcome).toBe("ambiguous");
      await spawned(failedId, `failure-recovered:${parent.id}`);
      expect((await handleRuntimeSpawnEffect(poll.db, child)).outcome).toBe("already_settled");
    } else {
      await resumeRetryParkedAgent(webhook.db, {
        agentId: failedId,
        now: must(errored.retryNotBefore, "retry marker missing"),
      });
      const child = must(
        (
          await seed.db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake")),
            )
        ).find((row) => row.id !== participant.wakeEffectId && row.agentId === String(failedId)),
        "retry wake missing",
      );
      await spawned(failedId, `retry-recovered:${parent.id}`);
      expect((await handleRuntimeWakeEffect(poll.db, child)).outcome).toBe("already_settled");
    }
    const recovered = must(
      (await seed.db.select().from(agents).where(eq(agents.id, failedId)))[0],
      "recovered writer missing",
    );
    expect(recovered.branchName).toBe(participant.branch);
    expect(recovered.turnIncarnationId).not.toBe(fresh.turnIncarnationId);
    const command = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map((call) => call[1])
      .filter((c) => c.type === "SpawnAgent" && c.agentId === String(failedId))
      .at(-1);
    expect(command).toMatchObject({
      gitConfig: { worktree: { type: "Branch", branch: participant.branch } },
    });
    await ensurePendingInputsDrainable(seed.db, failedId);
    await flushBackgroundWork();
    const delivered = must(
      (
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, queuedInputId))
      )[0],
      "queued continuation missing",
    );
    expect(delivered.dispatchClaimedAt).not.toBeNull();
    const input = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map((call) => call[1])
      .filter(
        (c) =>
          c.type === "SendInput" &&
          c.agentId === String(failedId) &&
          c.text.includes("Continue after failed replacement is repaired"),
      )
      .at(-1);
    expect(input).toMatchObject({ expectedSpawnIncarnationId: recovered.turnIncarnationId });
    await flushBackgroundWork();
  });

  it.each(["ambiguous", "wrong_incarnation"] as const)(
    "does not count a %s failed child as a transitioned participant",
    async (mode) => {
      const { s, parent, leaseToken } = await unstartedRollover(
        61_310 + ["ambiguous", "wrong_incarnation"].indexOf(mode),
      );
      const leasedParent = { ...parent, state: "leased" as const, leaseToken };
      await handleConversationBranchRollover(poll.db, leasedParent);
      const participant = must(
        conversationBranchRolloverPayloadSchema.parse(parent.payload).participants[0],
        "participant missing",
      );
      await seed.db
        .update(taskEffects)
        .set({
          state: mode === "ambiguous" ? "ambiguous" : "dead",
          dispatchedAt: new Date(),
          ...(mode === "wrong_incarnation" ? { spawnIncarnationId: crypto.randomUUID() } : {}),
        })
        .where(eq(taskEffects.id, participant.wakeEffectId));
      expect((await handleConversationBranchRollover(poll.db, leasedParent)).outcome).toBe(
        "waiting",
      );
      expect(await activeConversationBranchRollover(seed.db, s.taskId)).toMatchObject({
        id: parent.id,
      });
    },
  );

  it("does not overwrite a newer incarnation that wins the task lock before rollover", async () => {
    const { s, runtimeId, parent, leaseToken, original } = await unstartedRollover(61_302);
    const incarnation = crypto.randomUUID();
    const gate = gateBeforeCommit(webhook);
    const newer = gate.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: s.taskId,
        agentId: original.id,
        previousLifecycleEventId: original.lastLifecycleEventId,
        dedupeKey: `newer-turn:${original.id}`,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId: original.id,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
        },
      }),
    );
    void newer.catch(() => undefined);
    let rollover: ReturnType<typeof handleConversationBranchRollover> | undefined;
    try {
      await gate.entered;
      rollover = handleConversationBranchRollover(poll.db, {
        ...parent,
        state: "leased",
        leaseToken,
      });
      void rollover.catch(() => undefined);
      expect(await env.waitUntilBlocked(poll, { operation: rollover })).toContain(webhook.pid);
    } finally {
      gate.release();
      await Promise.allSettled([newer, rollover]);
    }
    await expect(rollover).resolves.toMatchObject({ outcome: "waiting" });
    expect(await activeConversationBranchRollover(seed.db, s.taskId)).toMatchObject({
      id: parent.id,
    });
    const current = must(
      (await seed.db.select().from(agents).where(eq(agents.id, original.id)))[0],
      "agent missing",
    );
    expect(current.executionGeneration).toBe(1);
    expect(current.turnIncarnationId).toBe(incarnation);
    expect(current.branchName).toBe(original.branchName);
    expect(
      await seed.db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake"))),
    ).toHaveLength(0);
  });
});
