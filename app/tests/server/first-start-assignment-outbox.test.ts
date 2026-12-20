import { createTaskWithLifecycle } from "@/server/task-state/create";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { insertFixtureCredential } from "../helpers/fixture-authority";
import type { AppDb } from "@/server/db/client";
import { taskCodeTargetSchema } from "@/server/db/json-types";
import {
  agents,
  credentialAccounts,
  events,
  integrationInboxDeliveries,
  integrationOutbox,
  integrationReceipts,
  pendingAgentInputs,
  projectGitRemotes,
  projects,
  runtimes,
  spawnCredentialWitnesses,
  taskChannels,
  taskLabels,
  taskEffects,
  taskInputMailbox,
  taskStates,
  tasks,
  workflows,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  deliverOrQueueToAgent,
  ensurePendingInputsDrainableForTask,
} from "@/server/engine/delivery";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import * as lifecycle from "@/server/engine/lifecycle";
import { preCreateWorkflowAgents } from "@/server/engine/plan";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { RuntimeGitProvider } from "@/server/git/provider";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { seedProjectGitToken } from "../helpers/secrets";
import { prepareForgeRemoteAuthority } from "@/server/integrations/forge/remote-authority";
import { createForgeChannelKinds } from "@/server/integrations/forge/channel-kinds";
import { object } from "@/server/integrations/forge/normalize";
import { createForgeOutbound } from "@/server/integrations/forge/outbox-handlers";
import { createForgePrivateAccess } from "@/server/integrations/forge/private-access";
import { createForgeRoutingProvider } from "@/server/integrations/forge/routing-provider";
import { createIntegrationOutboxDispatchJob } from "@/server/integrations/outbound/processor";
import {
  admitInboxOccurrence,
  prepareInboxAdmissionAccount,
} from "@/server/integrations/routing/admission";
import {
  createIntegrationMailboxJob,
  createStagedForgeMailboxJob,
  insertIntegrationInput,
} from "@/server/integrations/routing/mailbox";
import { processStagedForgeDelivery } from "@/server/integrations/routing/processor";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { getIntegrationProvider } from "@/server/integrations/routing/registry";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import {
  HOST_RUNTIME_CAPABILITIES,
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
} from "@/server/runtime/protocol";
import { runtimeSpawnAttemptFromEffect } from "@/server/task-state/effects/runtime-spawn";
import * as launch from "@/server/task-state/effective-launch";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { executeCanonicalFirstStart } from "@/server/task-state/seams/first-start";
import { and, asc, eq } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTestCodeTarget } from "../helpers/code-target";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { fixtureOccurrence, registerFixtureProvider } from "../helpers/fixture-provider";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import {
  configureForgeAutomationFixture,
  fakeForgeClient,
  forgeGithubComment,
  forgeGitlabNote,
  ingestForgeFixture,
  seedForgeTaskContinuation,
} from "../helpers/forge-routing";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";
import { runSlackCoreJobPass } from "../helpers/slack-core";
import { readTaskStatus } from "../helpers/task-lifecycle";
import {
  FIXTURE_GIT_ROUTE,
  scaffoldVerifiedGitTask,
  seedVerifiedGitCoordinator,
} from "../helpers/verified-git-execution";
type DeliveryMock = (
  db: AppDb,
  opts: {
    taskId: string;
    targetAgentId: number;
    reservedNotificationId?: string;
  },
) => Promise<{ queued: boolean }>;

const hooks = vi.hoisted(() => ({
  preCreate: vi.fn(),
  publishEvent: vi.fn(),
  sweep: vi.fn(),
  publishMutation:
    vi.fn<
      typeof import("@/server/engine/user-signals").publishCommittedTaskMutationWithoutPreImage
    >(),
  deliver: vi.fn<DeliveryMock>(),
  sentPayloads: [] as string[],
}));

vi.mock("@/server/engine/events", { spy: true });
vi.mock("@/server/engine/plan", { spy: true });
vi.mock("@/server/task-state/effects/dispatcher", { spy: true });
vi.mock("@/server/engine/user-signals", { spy: true });
vi.mock("@/server/engine/delivery", { spy: true });
vi.mock("@/server/task-state/effective-launch", { spy: true });

async function firstStartRuntime(db: AppDb, input: Parameters<typeof createTestRuntime>[1]) {
  const { runtimeId } = await createTestRuntime(db, input);
  const session = await reconnectFirstStartRuntime(db, runtimeId);
  return { runtimeId, session };
}

async function reconnectFirstStartRuntime(db: AppDb, runtimeId: string) {
  const session = registerStubRuntimeSocket(runtimeId, [
    ...HOST_RUNTIME_CAPABILITIES,
    ...REPOSITORY_BOUND_PROVISION_CAPABILITIES,
  ]);
  return connectTestRuntime(db, runtimeId, { session });
}

type FailurePoint = "mutation" | "effect" | "delivery";

/** Fail the command's publication, independently of preceding transcript publications. */
function rejectFirstStartMutationOnce(taskId: string, error: Error) {
  const commandPublication = vi
    .fn<() => Promise<void>>()
    .mockResolvedValue(undefined)
    .mockRejectedValueOnce(error);
  hooks.publishMutation.mockImplementation((_db, publication) => {
    if (
      publication.taskId === taskId &&
      publication.signals.some((signal) => signal.tag === "taskListChanged") &&
      publication.signals.some((signal) => signal.tag === "agentChanged")
    )
      return commandPublication();
    return Promise.resolve();
  });
  return commandPublication;
}

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(RuntimeGitProvider.prototype, "branchRules").mockResolvedValue({
    requiresSignedCommits: false,
  });
  vi.spyOn(RuntimeGitProvider.prototype, "checkBranch").mockResolvedValue({ exists: true });
  vi.mocked(publishInsertedTaskEvent).mockImplementation(hooks.publishEvent);
  vi.mocked(preCreateWorkflowAgents).mockImplementation(hooks.preCreate);
  vi.mocked(runEffectSweep).mockImplementation(hooks.sweep);
  vi.mocked(publishCommittedTaskMutationWithoutPreImage).mockImplementation(hooks.publishMutation);
  vi.mocked(deliverOrQueueToAgent).mockImplementation(async (db, opts) => {
    const result = await hooks.deliver(db, opts);
    return { outcome: result.queued ? "queued" : "sent" };
  });
  vi.mocked(ensurePendingInputsDrainableForTask).mockResolvedValue(undefined);
  hooks.sentPayloads.length = 0;
  hooks.preCreate.mockResolvedValue(undefined);
  hooks.sweep.mockResolvedValue({ claimed: 1, succeeded: 1, failed: 0 });
  hooks.publishMutation.mockResolvedValue(undefined);
  hooks.deliver.mockImplementation(async (db, opts) => {
    const delivered = await db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          id: pendingAgentInputs.id,
          payload: pendingAgentInputs.payload,
          deliveredAt: pendingAgentInputs.dispatchClaimedAt,
        })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.notificationId, opts.reservedNotificationId ?? ""),
            eq(pendingAgentInputs.taskId, opts.taskId),
            eq(pendingAgentInputs.targetAgentId, opts.targetAgentId),
          ),
        )
        .limit(1);
      if (row?.deliveredAt !== null) return false;
      const [agent] = await tx
        .select({
          executionGeneration: agents.executionGeneration,
          turnIncarnationId: agents.turnIncarnationId,
        })
        .from(agents)
        .where(eq(agents.id, opts.targetAgentId));
      if (!agent?.turnIncarnationId) throw new Error("first-start agent lacks an incarnation");
      const deliveryAttemptId = crypto.randomUUID();
      await tx
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: new Date(),
          deliveryAttemptId,
          sentSpawnIncarnationId: agent.turnIncarnationId,
        })
        .where(eq(pendingAgentInputs.id, row.id));
      hooks.sentPayloads.push(row.payload);
      return true;
    });
    return { queued: !delivered };
  });
});

describe("canonical first-start assignment outbox", () => {
  it("does not deliver an assignment after an unproven credential reissue", async () => {
    const { db, pglite } = await createTestDatabase();
    const errors = vi.spyOn(console, "error");
    try {
      const fixture = await scaffoldVerifiedGitTask(db, {
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      const { runtimeId } = await firstStartRuntime(db, { accountId: fixture.accountId });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, fixture.coordinator.id));
      if (!task || !coordinator) throw new Error("Missing first-start fixture");
      hooks.sweep.mockImplementationOnce(async (sweepDb: AppDb) => {
        const [effect] = await sweepDb
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_spawn")));
        const payload = effect?.payload;
        if (!effect || typeof payload !== "object" || payload === null || Array.isArray(payload))
          throw new Error("Missing original spawn effect");
        const original = runtimeSpawnAttemptFromEffect(effect);
        const spawnIncarnationId = randomUUID();
        await sweepDb.transaction(async (tx) => {
          await tx
            .update(agents)
            .set({ turnIncarnationId: spawnIncarnationId })
            .where(eq(agents.id, coordinator.id));
          // A spent root does not authorize an arbitrary incarnation. The
          // exact lifecycle edge for the new incarnation must also exist.
          await tx.insert(spawnCredentialWitnesses).values({
            commandId: original.commandId,
            rootCommandId: original.commandId,
            effectId: original.effectId,
            taskId: original.taskId,
            agentId: original.agentId,
            runtimeId: original.runtimeId,
            generation: original.executionGeneration,
            incarnation: original.spawnIncarnationId,
            repoExpiries: [
              { repoUrl: "https://github.com/o/r", expiresAt: new Date(0).toISOString() },
            ],
            reissued: true,
            kind: "start",
          });
          await tx
            .update(taskEffects)
            .set({
              spawnIncarnationId,
              payload: {
                ...payload,
                credentialReissueRoot: original.commandId,
                credentialReissueRepo: "https://github.com/o/r",
                restartBudget: "charge",
              },
            })
            .where(eq(taskEffects.id, effect.id));
        });
        return { claimed: 1 };
      });
      await executeCanonicalFirstStart(db, {
        task,
        coordinatorRoleId: fixture.coordinatorRoleId,
        runtimeId,
        spawnConfig: coordinator.agentConfig,
        autoResumeOnQuota: false,
        action: { commandId: randomUUID() },
        ingress: "browser",
        existingAgent: coordinator,
      });
      await flushBackgroundWork();

      expect(
        errors.mock.calls.some(
          ([label, error]) =>
            label === "[background] first start spawn and assignment:" &&
            error instanceof Error &&
            error.message ===
              "Runtime spawn effect identity changed before ownership was established",
        ),
      ).toBe(true);
      expect(hooks.deliver).not.toHaveBeenCalled();
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, task.id));
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ kind: "task_assignment", dispatchClaimedAt: null });
    } finally {
      hooks.sweep.mockReset();
      errors.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("replays a v35 first-start receipt on reconnect without replacing its launch or assignment", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "created",
        withWorker: false,
        coordinatorState: "unknown",
      });
      const legacyRepo = {
        kind: "git",
        projectId: s.projectId,
        repoUrl: "https://github.com/o/r",
        gitProvider: "github",
        defaultBranch: "main",
        readOnly: false,
      } as const;
      const verifiedOwner = {
        provider: "github",
        forgeOrigin: "https://github.com",
        repositoryId: "123",
      } as const;
      await db
        .update(agents)
        .set({
          executionProjectId: s.projectId,
          executionRepo: { ...legacyRepo, effectiveRepoUrl: legacyRepo.repoUrl, verifiedOwner },
        })
        .where(eq(agents.id, s.coordinator.id));
      await db.insert(taskChannels).values({
        taskId: s.taskId,
        provider: "fixture",
        kind: "public",
        logicalKey: "web",
        coordinates: {},
        result: false,
      });
      const adapters = [
        {
          id: "claude" as const,
          name: "Claude",
          models: [{ id: "opus", efforts: ["low", "medium"] }],
        },
      ];
      const { runtimeId, session } = await firstStartRuntime(db, {
        accountId: s.accountId,
        availableAdapters: adapters,
      });

      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!task || !coordinator) throw new Error("missing effective launch fixture");
      const input = {
        task,
        coordinatorRoleId: s.coordinatorRoleId,
        runtimeId,
        spawnConfig: { ...coordinator.agentConfig, effort: "medium" },
        autoResumeOnQuota: false,
        action: { commandId: "effective-launch-replay", expectedRevision: 1 },
        ingress: "browser" as const,
        existingAgent: coordinator,
      };
      hooks.deliver.mockRejectedValueOnce(new Error("postcommit launch crash"));
      const realLaunch = await vi.importActual<typeof launch>(
        "@/server/task-state/effective-launch",
      );
      vi.mocked(launch.resolveEffectiveFirstStartLaunchSpec).mockImplementationOnce(
        async (input) => ({
          ...(await realLaunch.resolveEffectiveFirstStartLaunchSpec(input)),
          runtimeProtocolVersion: 35,
        }),
      );
      await expect(executeCanonicalFirstStart(db, input)).resolves.toMatchObject({
        agentId: coordinator.id,
        spawned: true,
        replayed: false,
      });
      await flushBackgroundWork();
      const [storedState] = await db
        .select({ revision: taskStates.lifecycleVersion })
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId))
        .limit(1);
      expect(storedState?.revision).toBe(2);
      // The coordinator's opening brief is prose it reads, so the reservation
      // wrote its transcript row inside the same transaction as the outbox row.
      const assignmentNotices = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
      expect(assignmentNotices).toHaveLength(1);
      const assignmentPayload = assignmentNotices[0]?.payload;
      if (assignmentPayload?.type !== "SystemInput") throw new Error("expected a SystemInput");
      expect(assignmentPayload.kind).toBe("task_assignment");
      expect(assignmentPayload.text).toContain("## Task channels");
      expect(assignmentPayload.text).toContain("fixture/public");
      expect(assignmentPayload.text).not.toContain("post_message");
      expect(assignmentNotices[0]?.agentId).toBe(s.coordinator.id);
      const [reservedRow] = await db
        .select({ payload: pendingAgentInputs.payload })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId))
        .limit(1);
      expect(assignmentPayload.text).toBe(reservedRow?.payload);

      const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      expect(effect?.payload).toMatchObject({
        effectiveLaunch: {
          version: 1,
          runtimeProtocolVersion: 35,
          runtimeId,
          handshakeConnectionId: session.connectionId,
          handshakeConnectionSeq: session.activeConnectionSeq,
          adapterType: "claude",
          model: "opus",
          effort: "medium",
        },
      });
      const getReceipt = () =>
        db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, s.taskId),
              eq(events.dedupeKey, `task-first-start:${input.action.commandId}`),
            ),
          );
      const getAssignments = () =>
        db
          .select({ id: events.id, payload: events.payload })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
      const receipt = await getReceipt();
      const assignment = await getAssignments();
      expect(receipt).toHaveLength(1);

      await reconnectFirstStartRuntime(db, runtimeId);
      const bucket = "github.com-o-r";
      const worktreePath = `/repos/worktrees/${bucket}/${coordinator.id}`;
      const [parked] = await db
        .update(agents)
        .set({
          executionRepo: legacyRepo,
          worktreePath,
          pid: null,
        })
        .where(eq(agents.id, coordinator.id))
        .returning();
      if (!parked) throw new Error("Missing parked coordinator");
      // Current forge identity is not part of the retained command receipt.
      await db
        .update(projectGitRemotes)
        .set({ forgeRepoId: "456" })
        .where(eq(projectGitRemotes.projectId, s.projectId));
      const [startedTask] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!startedTask) throw new Error("started task missing");
      await expect(
        executeCanonicalFirstStart(db, { ...input, task: startedTask }),
      ).resolves.toMatchObject({ agentId: coordinator.id, replayed: true });

      await flushBackgroundWork();
      expect(await getReceipt()).toEqual(receipt);
      expect(await getAssignments()).toEqual(assignment);
      expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).toEqual([
        effect,
      ]);
      expect(hooks.sentPayloads).toEqual([assignmentPayload.text]);

      await db
        .update(agents)
        .set({
          executionRepo: { ...legacyRepo, effectiveRepoUrl: legacyRepo.repoUrl, verifiedOwner },
        })
        .where(eq(agents.id, coordinator.id));
      await expect(
        executeCanonicalFirstStart(db, { ...input, task: startedTask }),
      ).resolves.toMatchObject({ agentId: coordinator.id, replayed: true });
      await flushBackgroundWork();
      expect(hooks.sentPayloads).toEqual([assignmentPayload.text]);

      await db
        .update(runtimes)
        .set({
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ id: "opus", efforts: ["low"] }] },
          ],
        })
        .where(eq(runtimes.id, runtimeId));
      await expect(executeCanonicalFirstStart(db, { ...input, task: startedTask })).rejects.toThrow(
        /different configuration/,
      );

      await flushBackgroundWork();
      await db
        .update(runtimes)
        .set({
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [{ id: "opus", efforts: ["low", "medium"], contextLength: 200_000 }],
            },
          ],
        })
        .where(eq(runtimes.id, runtimeId));
      await expect(executeCanonicalFirstStart(db, { ...input, task: startedTask })).rejects.toThrow(
        /different configuration/,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each<FailurePoint>(["mutation", "effect", "delivery"])(
    "recovers the exact pending assignment after a %s post-commit failure",
    async (failurePoint) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldVerifiedGitTask(db, {
          taskStatus: "created",
          withWorker: false,
          coordinatorState: "unknown",
        });
        const slack = await seedSlackIntegration(db, s);
        const channel = await seedSlackTaskChannel(db, s, {
          channel: "C_FIRST_START",
          ts: "1700000000.000001",
          bindingId: slack.binding.id,
          result: true,
        });
        await db
          .update(taskChannels)
          .set({
            statusSnapshot: {
              phase: "setup",
              outcome: null,
              activity: "queued",
              messageText: null,
              targets: [
                {
                  messageId: "1700000000.000001",
                  role: "origin",
                  answered: false,
                  state: "queued",
                },
              ],
              composer: null,
            },
          })
          .where(eq(taskChannels.id, channel.id));
        const slackClient = createFakeSlackClient();
        setSlackRoutingClientFactory(() => slackClient);
        const { runtimeId } = await firstStartRuntime(db, {
          accountId: s.accountId,
        });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
        const [coordinator] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, s.coordinator.id))
          .limit(1);
        if (!task || !coordinator) throw new Error("missing first-start fixture");
        const input = {
          task,
          coordinatorRoleId: s.coordinatorRoleId,
          runtimeId,
          spawnConfig: coordinator.agentConfig,
          autoResumeOnQuota: false,
          action: { commandId: `first-start-crash-${failurePoint}`, expectedRevision: 1 },
          ingress: "browser" as const,
          existingAgent: coordinator,
        };
        const commandPublication =
          failurePoint === "mutation"
            ? rejectFirstStartMutationOnce(task.id, new Error(`crash at ${failurePoint}`))
            : undefined;
        if (failurePoint !== "mutation") {
          const failing = { effect: hooks.sweep, delivery: hooks.deliver }[failurePoint];
          failing.mockRejectedValueOnce(new Error(`crash at ${failurePoint}`));
        }

        if (failurePoint === "mutation") {
          // Committed publication failure retains recovery demand without refusing admission.
          await expect(executeCanonicalFirstStart(db, input)).resolves.toMatchObject({
            spawned: true,
          });
          expect(commandPublication).toHaveBeenCalledTimes(1);
        } else {
          await expect(executeCanonicalFirstStart(db, input)).resolves.toMatchObject({
            spawned: true,
          });
        }
        await flushBackgroundWork();
        expect(
          await readTaskStatus(
            db,
            (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.id,
          ),
        ).toBe("planning");
        expect(
          (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]
            ?.lastLifecycleEventId,
        ).not.toBeNull();
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
        expect((await db.select().from(pendingAgentInputs))[0]?.dispatchClaimedAt !== null).toBe(
          failurePoint === "mutation",
        );
        const effectsAfterCrash = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, s.taskId));
        expect(effectsAfterCrash).toHaveLength(1);
        expect(effectsAfterCrash[0]).toMatchObject({
          effectKind: "runtime_spawn",
          agentId: String(coordinator.id),
          executionGeneration: coordinator.executionGeneration,
        });

        await db
          .update(tasks)
          .set({ content: `mutated after ${failurePoint}` })
          .where(eq(tasks.id, s.taskId));
        const [currentTask] = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
        if (!currentTask) throw new Error("started task disappeared");
        const replays = [
          await executeCanonicalFirstStart(db, { ...input, task: currentTask }),
          await executeCanonicalFirstStart(db, { ...input, task: currentTask }),
        ];
        expect(replays).toEqual([
          expect.objectContaining({ agentId: coordinator.id, replayed: true }),
          expect.objectContaining({ agentId: coordinator.id, replayed: true }),
        ]);
        await flushBackgroundWork();
        expect(hooks.sentPayloads).toHaveLength(1);
        expect(hooks.sentPayloads[0]).toContain(`read unc://${s.projectSlug}/task/1`);
        expect(hooks.sentPayloads[0]).not.toContain(`mutated after ${failurePoint}`);
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
        expect((await db.select().from(pendingAgentInputs))[0]?.dispatchClaimedAt).not.toBeNull();

        const progress = await db
          .select()
          .from(integrationOutbox)
          .where(
            and(eq(integrationOutbox.channelId, channel.id), eq(integrationOutbox.op, "status")),
          );
        expect(
          progress.some(
            (op) =>
              "op" in op.payload && op.payload.op === "status" && op.payload.state === "started",
          ),
        ).toBe(true);
        expect(
          progress.some(
            (op) =>
              "op" in op.payload &&
              op.payload.op === "status" &&
              op.payload.snapshot?.phase === "plan",
          ),
        ).toBe(true);
        expect(slackClient.callsTo("reactions.add")).toHaveLength(0);
        for (let pass = 0; pass < 3; pass++)
          await runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
        expect(slackClient.callsTo("reactions.add").map((call) => call.args)).toContainEqual(
          expect.objectContaining({
            channel: "C_FIRST_START",
            timestamp: "1700000000.000001",
            name: "hourglass_flowing_sand",
          }),
        );
        const deliveredProgress = await db
          .select()
          .from(integrationOutbox)
          .where(
            and(eq(integrationOutbox.channelId, channel.id), eq(integrationOutbox.op, "status")),
          );
        expect(deliveredProgress.some((op) => op.status === "sent")).toBe(true);
        const sends = slackClient.callsTo("reactions.add").length;
        await executeCanonicalFirstStart(db, input);
        await flushBackgroundWork();
        expect(hooks.sentPayloads).toHaveLength(1);
        const changedInputs = [
          { ...input, runtimeId: `${input.runtimeId}-changed` },
          { ...input, spawnConfig: { ...input.spawnConfig, type: "codex" as const } },
          {
            ...input,
            spawnConfig: { ...input.spawnConfig, model: `${input.spawnConfig.model}-changed` },
          },
          { ...input, spawnConfig: { ...input.spawnConfig, effort: "xhigh" } },
          { ...input, autoResumeOnQuota: true },
        ];
        for (const changedInput of changedInputs) {
          await expect(executeCanonicalFirstStart(db, changedInput)).rejects.toThrow(
            /different configuration/,
          );
        }
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId)),
        ).toHaveLength(1);
        expect(
          new Set(
            hooks.sweep.mock.calls.map(
              ([, options]) => (options as { effectIds?: string[] }).effectIds?.[0],
            ),
          ),
        ).toEqual(new Set([effectsAfterCrash[0]?.id]));
        await runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
        expect(slackClient.callsTo("reactions.add")).toHaveLength(sends);
      } finally {
        setSlackRoutingClientFactory();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

it("rolls back first-start admission when worker precreation fails", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldVerifiedGitTask(db, {
      taskStatus: "created",
      withWorker: false,
      coordinatorState: "unknown",
    });
    const { runtimeId } = await firstStartRuntime(db, {
      accountId: s.accountId,
    });
    const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    if (!task || !coordinator) throw new Error("task missing");
    hooks.preCreate.mockRejectedValueOnce(new Error("worker admission failed"));
    await expect(
      executeCanonicalFirstStart(db, {
        task,
        coordinatorRoleId: s.coordinatorRoleId,
        runtimeId,
        spawnConfig: coordinator.agentConfig,
        autoResumeOnQuota: false,
        action: { commandId: "failed-worker-admission" },
        ingress: "browser",
        existingAgent: coordinator,
      }),
    ).rejects.toThrow("worker admission failed");
    expect(await db.select().from(taskEffects)).toHaveLength(0);
    expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
    expect(await readTaskStatus(db, s.taskId)).toBe("created");
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it.each([false, true])(
  "first start arms a durable fenced mailbox behind its assignment (publication failure=%s)",
  async (crash) => {
    const { db, pglite } = await createTestDatabase();
    try {
      registerFixtureProvider();
      const s = await scaffoldVerifiedGitTask(db, {
        taskStatus: "created",
        withWorker: false,
        coordinatorState: "unknown",
      });
      const { runtimeId } = await firstStartRuntime(db, {
        accountId: s.accountId,
      });
      const keyId = randomUUID();
      await insertFixtureCredential(db, {
        id: keyId,
        projectId: s.projectId,
        label: "Mailbox",
      });
      const queuedDeliveryIds: string[] = [];
      for (const payload of ["earlier integration message", "later integration message"]) {
        await db.transaction(async (tx) => {
          await prepareInboxAdmissionAccount(tx, s.accountId);
          const admitted = await admitInboxOccurrence(tx, fixtureOccurrence(s.accountId, keyId));
          if (!admitted.deliveryId) throw new Error("missing delivery");
          queuedDeliveryIds.push(admitted.deliveryId);
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, s.taskId))
            .for("no key update");
          const [delivery] = await tx
            .update(integrationInboxDeliveries)
            .set({
              taskId: s.taskId,
              destinationProjectId: s.projectId,
              status: "settled",
              decision: "followup",
              settledAt: new Date(),
              dueAt: null,
            })
            .where(eq(integrationInboxDeliveries.id, admitted.deliveryId))
            .returning();
          if (!delivery) throw new Error("missing delivery row");
          await tx
            .update(integrationReceipts)
            .set({ taskId: s.taskId, decision: "followup" })
            .where(
              eq(
                integrationReceipts.id,
                delivery.receiptId ?? "00000000-0000-0000-0000-000000000000",
              ),
            );
          const { integrationInbox } = await import("@/server/db/schema");
          const [inbox] = await tx
            .select()
            .from(integrationInbox)
            .where(eq(integrationInbox.id, delivery.inboxId));
          const [task] = await tx.select().from(tasks).where(eq(tasks.id, s.taskId));
          if (!inbox || !task) throw new Error("missing input source");
          const { resolveRoutingSourceAuthorization } =
            await import("@/server/integrations/routing/source-channel");
          const sourceAuthorization = await resolveRoutingSourceAuthorization(
            tx,
            { inbox, delivery, witness: null },
            task,
          );
          await insertIntegrationInput(tx, {
            sourceAuthorization,
            taskId: s.taskId,
            deliveryId: delivery.id,
            payload,
            displayBody: payload,
            sender: { userId: s.userId },
            origin: { inbox, authorizedMember: false },
            coordinatorId: s.coordinator.id,
            started: false,
          });
        });
      }
      expect((await db.select().from(taskInputMailbox)).every((row) => row.dueAt === null)).toBe(
        true,
      );
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!task || !coordinator) throw new Error("missing first-start fixture");
      const input = {
        task,
        coordinatorRoleId: s.coordinatorRoleId,
        runtimeId,
        spawnConfig: coordinator.agentConfig,
        autoResumeOnQuota: false,
        action: { commandId: `first-start-mailbox-${String(crash)}` },
        ingress: "browser" as const,
        existingAgent: coordinator,
      };
      if (crash) {
        const commandPublication = rejectFirstStartMutationOnce(
          task.id,
          new Error("first-start postcommit crash"),
        );
        await expect(executeCanonicalFirstStart(db, input)).resolves.toMatchObject({
          spawned: true,
        });
        expect(commandPublication).toHaveBeenCalledTimes(1);
        await flushBackgroundWork();
      } else {
        await executeCanonicalFirstStart(db, input);
        await flushBackgroundWork();
      }
      const armed = await db
        .select()
        .from(taskInputMailbox)
        .orderBy(asc(taskInputMailbox.sequence));
      expect(armed.every((row) => row.dueAt !== null && row.drainedAt === null)).toBe(true);
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
      const job = createIntegrationMailboxJob(db);
      const claimed = await job.claim(db, { limit: 4 });
      expect(claimed).toHaveLength(1);
      for (const entry of claimed) await job.complete(entry, await job.run(entry));
      const inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId))
        .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id));
      expect(inputs[0]?.refId).toBe("initial-task-assignment");
      expect(inputs.slice(1).map((row) => row.payload)).toEqual([
        "Event fixture.fresh, outside this task's channels.\n\nearlier integration message",
        "Event fixture.fresh, outside this task's channels.\n\nlater integration message",
      ]);
      expect(inputs.slice(1).map((row) => row.integrationDeliveryId)).toEqual(queuedDeliveryIds);
      expect(
        (await db.select().from(taskInputMailbox)).every((row) => row.drainedAt !== null),
      ).toBe(true);
      expect(await job.claim(db, { limit: 4 })).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it.each([
  [false, "regular", "github"],
  [true, "regular", "github"],
  [false, "collab", "github"],
  [true, "collab", "github"],
  [false, "regular", "gitlab"],
  [true, "regular", "gitlab"],
  [false, "collab", "gitlab"],
  [true, "collab", "gitlab"],
] as const)(
  "drains forge ingress follow-ups once after the initial assignment (publication failure=%s, kind=%s, provider=%s)",
  async (crash, kind, provider) => {
    const { db, pglite } = await createTestDatabase();
    const host = provider === "github" ? "github.com" : "gitlab.com";
    ensureRoutingProviders();
    const registered = getIntegrationProvider(provider);
    const original = { ...registered };
    const client = fakeForgeClient();
    const factory = () => Promise.resolve(client);
    const { outbound, identityPrompt } = createForgeOutbound(provider, {
      clientFactory: () => client,
    });
    Object.assign(
      registered,
      createForgeRoutingProvider(provider, {
        clientFactory: factory,
        channelKinds: createForgeChannelKinds(
          provider,
          outbound,
          createForgePrivateAccess(factory),
        ),
        identityPrompt,
      }),
    );
    try {
      const repoUrl = `https://${host}/acme/api`;
      const s = await scaffoldTask(db, {
        taskStatus: "created",
        withWorker: true,
        coordinatorState: "unknown",
        repository: { repoUrl, forgeRepoId: "7" },
      });
      let continuationWorkflowId = s.workflowId;
      if (kind === "collab") {
        const [workflow] = await db.select().from(workflows).where(eq(workflows.id, s.workflowId));
        if (!workflow) throw new Error("Missing code workflow");
        continuationWorkflowId = randomUUID();
        await db.insert(workflows).values({
          ...workflow,
          id: continuationWorkflowId,
          name: "Existing conversation",
          isCollabWorkflow: true,
        });
        await updateTaskPolicy(db, s.taskId, {
          kind,
          workflowId: continuationWorkflowId,
          deliveryCode: "not_required",
          resultRequirement: "optional",
          requirePlanApproval: false,
        });
        await db
          .update(tasks)
          .set({ remoteId: null, baseBranch: null })
          .where(eq(tasks.id, s.taskId));
      } else {
        await seedVerifiedGitCoordinator(db, s, {
          repoUrl,
          verifiedOwner: { provider, forgeOrigin: `https://${host}`, repositoryId: "7" },
        });
      }
      await db
        .insert(credentialAccounts)
        .values({ id: randomUUID(), providerId: provider, accountId: "1", userId: s.userId });
      const remote = await defaultProjectRemote(db, s);
      if (!remote) throw new Error("Missing fixture attachment");
      await seedProjectGitToken(db, s);
      const frozen = await prepareForgeRemoteAuthority(db, { ...s, remoteId: remote.id });
      if (!frozen) throw new Error("Missing forge authority");
      await configureForgeAutomationFixture(db, { ...s, remoteId: remote.id });
      const { channelId } = await seedForgeTaskContinuation(db, {
        ...s,
        remoteId: remote.id,
        workflowId: continuationWorkflowId,
        number: 1,
        kind: "issue",
        frozen,
      });
      const messages = [
        "@unc " + "full context ".repeat(40) + "critical tail",
        "@dev second forge follow-up",
        "@missing third forge follow-up",
        "fourth forge follow-up without an address",
      ];
      const deliveryIds: string[] = [];
      for (const [index, text] of messages.entries()) {
        const payload = provider === "github" ? forgeGithubComment(text) : forgeGitlabNote(text);
        if (provider === "github") {
          payload.issue = { number: 1, title: "Source issue", body: "Issue context" };
          payload.comment = { ...object(payload.comment), id: 100 + index };
        } else {
          payload.project = { ...object(payload.project), web_url: `https://${host}/acme/api` };
          payload.issue = { iid: 1, title: "Source issue", description: "Issue context" };
          payload.object_attributes = {
            ...object(payload.object_attributes),
            id: 100 + index,
            noteable_type: "Issue",
          };
        }
        expect(
          await ingestForgeFixture(db, {
            project: {
              id: s.projectId,
              accountId: s.accountId,
              repoUrl,
              gitProvider: provider,
              forgeRepoId: remote.forgeRepoId,
            },
            route: "project",
            event: provider === "github" ? "issue_comment" : "Note Hook",
            payload,
            deliveryId: `held-forge-${index}`,
            payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
          }),
        ).toMatchObject({ outcome: "done" });
        const delivery = (await db.select().from(integrationInboxDeliveries)).find(
          (row) => !deliveryIds.includes(row.id),
        );
        if (!delivery) throw new Error("Missing forge routing delivery");
        deliveryIds.push(delivery.id);
        await processStagedForgeDelivery(db, delivery.id);
        expect(
          await db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, delivery.id)),
        ).toMatchObject([{ status: "settled", decision: "followup", taskId: s.taskId }]);
      }
      const held = await db.select().from(taskInputMailbox).orderBy(asc(taskInputMailbox.sequence));
      expect(held).toHaveLength(4);
      expect(held.map((row) => row.payload)).toEqual(
        messages.map((text) => `Message from user_testuser on channel ${channelId}.\n\n${text}`),
      );
      expect(
        held.map((row) => ({
          dueAt: row.dueAt,
          drainedAt: row.drainedAt,
          sourceChannelIds: row.sourceChannelIds,
        })),
      ).toEqual(
        messages.map(() => ({ dueAt: null, drainedAt: null, sourceChannelIds: [channelId] })),
      );
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      const { runtimeId } = await firstStartRuntime(db, {
        accountId: s.accountId,
      });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!task || !coordinator) throw new Error("Missing forge first-start fixture");
      const input = {
        task,
        coordinatorRoleId: s.coordinatorRoleId,
        runtimeId,
        spawnConfig: coordinator.agentConfig,
        autoResumeOnQuota: false,
        action: { commandId: `forge-first-start-${String(crash)}` },
        ingress: "browser" as const,
        existingAgent: coordinator,
      };
      if (crash) {
        const commandPublication = rejectFirstStartMutationOnce(
          task.id,
          new Error("forge first-start postcommit crash"),
        );
        await expect(executeCanonicalFirstStart(db, input)).resolves.toMatchObject({
          spawned: true,
        });
        expect(commandPublication).toHaveBeenCalledTimes(1);
        await flushBackgroundWork();
      } else {
        await executeCanonicalFirstStart(db, input);
        await flushBackgroundWork();
      }
      const job = createStagedForgeMailboxJob(db);
      for (const expected of held) {
        const [entry, ...extra] = await job.claim(db, { limit: 4 });
        expect(extra).toEqual([]);
        expect(entry?.id).toBe(expected.id);
        if (!entry) throw new Error("Missing staged mailbox entry");
        await job.complete(entry, await job.run(entry));
      }
      const inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId))
        .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id));
      expect(inputs).toHaveLength(5);
      expect(inputs[0]?.refId).toBe("initial-task-assignment");
      expect(inputs.slice(1).map((row) => row.payload)).toEqual(held.map((row) => row.payload));
      expect(inputs.slice(1).map((row) => row.targetAgentId)).toEqual([
        s.coordinator.id,
        s.worker?.id,
        s.coordinator.id,
        s.coordinator.id,
      ]);
      expect(inputs.slice(1).map((row) => row.integrationDeliveryId)).toEqual(deliveryIds);
      expect(
        inputs
          .slice(1)
          .every((row) => row.createdAt.getTime() > (inputs[0]?.createdAt.getTime() ?? Infinity)),
      ).toBe(true);
      expect(await job.claim(db, { limit: 4 })).toEqual([]);
      expect(
        (await db.select().from(taskInputMailbox)).every((row) => row.drainedAt !== null),
      ).toBe(true);
    } finally {
      Object.assign(registered, original);
      await destroyTestDatabase(pglite);
    }
  },
);

it("rechecks a code target added during prelaunch under the first-start task lock", async () => {
  const { db, pglite } = await createTestDatabase();
  const originalPrompt = lifecycle.buildCoordinatorInitialPrompt;
  const prompt = vi.spyOn(lifecycle, "buildCoordinatorInitialPrompt");
  try {
    const s = await scaffoldVerifiedGitTask(db, {
      taskStatus: "created",
      withWorker: false,
      coordinatorState: "unknown",
    });
    const { runtimeId } = await firstStartRuntime(db, {
      accountId: s.accountId,
    });
    const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    if (!task || !coordinator) throw new Error("Missing locked code-target fixture");
    const { resolveStoredAgentExecutionTarget } =
      await import("@/server/engine/agent-execution-repo");
    await resolveStoredAgentExecutionTarget(db, coordinator);
    const beforeEffects = await db.select().from(taskEffects);
    const beforeAgents = await db.select().from(agents);
    const beforeEvents = await db.select().from(events);
    prompt.mockImplementationOnce(async (...args) => {
      await db
        .update(tasks)
        .set({
          codeTarget: taskCodeTargetSchema.parse({
            kind: "trigger_pr_head",
            baseBranch: "main",
            repository: {
              provider: "github",
              repoUrl: "https://example.com/repo.git",
              forgeRepoId: null,
            },
            branch: "feature/head",
            initialHeadSha: "a".repeat(40),
          }),
        })
        .where(eq(tasks.id, s.taskId));
      return originalPrompt(...args);
    });
    await expect(
      executeCanonicalFirstStart(db, {
        task,
        coordinatorRoleId: s.coordinatorRoleId,
        runtimeId,
        spawnConfig: coordinator.agentConfig,
        autoResumeOnQuota: false,
        action: { commandId: "locked-code-target-first-start" },
        ingress: "browser",
        existingAgent: coordinator,
      }),
    ).rejects.toThrow("Code target changed before first start");
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(await db.select().from(taskEffects)).toEqual(beforeEffects);
    expect(await db.select().from(agents)).toEqual(beforeAgents);
    expect(await db.select().from(events)).toEqual(beforeEvents);
    expect(hooks.sweep).not.toHaveBeenCalled();
    expect(hooks.preCreate).not.toHaveBeenCalled();
    expect(hooks.deliver).not.toHaveBeenCalled();
  } finally {
    prompt.mockRestore();
    await destroyTestDatabase(pglite);
  }
});

it.each(["supported", "repointed", "read-only"] as const)(
  "admits only a capability-bearing writable matching trigger-head launch: %s",
  async (scenario) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldVerifiedGitTask(db, {
        taskStatus: "created",
        withWorker: false,
        coordinatorState: "unknown",
      });
      const { runtimeId } = await firstStartRuntime(db, {
        accountId: s.accountId,
      });

      const { task, target } = await installTestCodeTarget(db, s.taskId, {
        branch: "feature/existing-pr",
        remoteHeadSha: null,
      });
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!coordinator) throw new Error("Missing coordinator");
      if (scenario === "repointed")
        await db
          .update(projectGitRemotes)
          .set({ forgeRepoId: "456" })
          .where(eq(projectGitRemotes.projectId, s.projectId));
      if (scenario === "read-only") {
        const { resolveStoredAgentExecutionTarget } =
          await import("@/server/engine/agent-execution-repo");
        const execution = await resolveStoredAgentExecutionTarget(db, coordinator);
        await db
          .update(agents)
          .set({ executionRepo: { ...execution.snapshot, readOnly: true } })
          .where(eq(agents.id, coordinator.id));
      }
      const [currentAgent] = await db.select().from(agents).where(eq(agents.id, coordinator.id));
      if (!currentAgent) throw new Error("Missing current coordinator");
      const input = {
        task,
        coordinatorRoleId: s.coordinatorRoleId,
        runtimeId,
        spawnConfig: currentAgent.agentConfig,
        autoResumeOnQuota: false,
        action: { commandId: `target-start-${scenario}` },
        ingress: "browser" as const,
        existingAgent: currentAgent,
      };
      const beforeEvents = await db.select().from(events);
      if (scenario === "supported") {
        const { RuntimeGitProvider } = await import("@/server/git/provider");
        vi.spyOn(RuntimeGitProvider.prototype, "branchRules").mockResolvedValue({
          requiresSignedCommits: false,
        });
        vi.spyOn(RuntimeGitProvider.prototype, "checkBranch").mockResolvedValue({ exists: true });
      }
      if (scenario !== "supported") {
        await expect(executeCanonicalFirstStart(db, input)).rejects.toMatchObject({
          code:
            scenario === "repointed" ? "PRECONDITION_FAILED" : "code_target_repository_mismatch",
        });
        expect(await db.select().from(taskEffects)).toEqual([]);
        expect(await db.select().from(events)).toEqual(beforeEvents);
        expect(hooks.sweep).not.toHaveBeenCalled();
        return;
      }
      await expect(executeCanonicalFirstStart(db, input)).resolves.toMatchObject({ spawned: true });
      const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      expect(effects.map((effect) => effect.effectKind)).toEqual(["runtime_spawn"]);
      expect(effects[0]?.payload).toMatchObject({
        codeTargetLaunch: {
          mode: "initial",
          branch: target.branch,
          repositoryUrl: target.repository.repoUrl,
          expectedRemoteHeadSha: target.initialHeadSha,
          epoch: 3,
        },
      });
      const [started] = await db.select().from(agents).where(eq(agents.id, coordinator.id));
      expect(started?.branchName).toBe(target.branch);
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.codeTargetRemoteHeadSha,
      ).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it.each([true, false])(
  "allocates the first coordinator branch and matching prompt (labeled issue=%s)",
  async (labeled) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "created",
        coordinatorState: "unknown",
        withWorker: false,
      });
      const taskId = randomUUID();
      await createTaskWithLifecycle(db, {
        ingress: "browser",
        commandId: "create-template-task",
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId: s.projectId,
          workflowId: s.workflowId,
          number: 7,
          slug: "login",
          title: "Login",
          content: "Implement login",
          createdBy: s.userId,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        receipt: { scope: "project", scopeId: s.projectId },
      });
      await db
        .update(projects)
        .set({
          branchNameTemplate: "{label}/{number}-{channel}-{slug}",
        })
        .where(eq(projects.id, s.projectId));
      if (labeled) {
        const labelId = randomUUID();
        await db
          .insert(taskLabels)
          .values({ id: labelId, projectId: s.projectId, name: "Feature Work", description: "" });
        await db
          .update(tasks)
          .set({
            labelId,
            integrationOriginChannelKey: JSON.stringify([
              "github",
              "issue_comment",
              { targetKind: "issue", number: 45 },
            ]),
          })
          .where(eq(tasks.id, taskId));
      }
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!coordinator) throw new Error("missing fixture coordinator");
      const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
      if (!task) throw new Error("missing fixture task");
      const { runtimeId } = await firstStartRuntime(db, { accountId: s.accountId });
      await expect(
        executeCanonicalFirstStart(db, {
          task,
          coordinatorRoleId: s.coordinatorRoleId,
          runtimeId,
          spawnConfig: coordinator.agentConfig,
          autoResumeOnQuota: false,
          action: { commandId: "branch-template-first-start" },
          ingress: "browser",
        }),
      ).resolves.toMatchObject({ spawned: true });
      await flushBackgroundWork();
      const expected = labeled ? "feature-work/7-45-login" : "unc/7-login";
      const started = await db.select().from(agents).where(eq(agents.taskId, taskId));
      expect(started).toMatchObject([
        {
          wireName: "coordinator",
          branchName: expected,
          executionRepo: {
            kind: "git",
            effectiveRepoUrl: FIXTURE_GIT_ROUTE.repoUrl,
            verifiedOwner: FIXTURE_GIT_ROUTE.verifiedOwner,
          },
        },
      ]);
      expect(started[0]?.promptSnapshot).toContain("Current branch: " + expected + "\n");
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);
