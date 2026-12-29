import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import {
  DEFAULT_DECISION_GROUP_POLICY,
  runMailboxJobPass,
  seedLegacyPendingRoot,
} from "../helpers/routing-fixtures";
import { removalPending } from "@/server/engine/agent-data-removal";
import { FOLLOWUP_REMOVAL_WAIT_CODE } from "@/server/engine/agent-data-removal-state";
import { confirmTestAgentDataRemoval } from "../helpers/runtime-fixtures";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { attachTestRemote } from "../helpers/postgres-task-state";
import { defaultProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import { fixtureCredentials, insertFixtureCredential } from "../helpers/fixture-authority";
import { seedAccount } from "../helpers/secrets";
import { flushBackgroundWork } from "@/server/engine/background";
import { lockCanvasTaskInTransaction } from "@/server/integrations/slack/canvas-lock";
import { SHARED_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import { accountIntegrationEntities, projectWakeBots } from "@/server/db/schema";
import { setProjectWakeBots } from "@/server/integrations/wake-bot-settings";
import * as slackClientModule from "@/server/integrations/slack/client";
import { FORGE_SEED_CATALOG_VERSION } from "@/server/integrations/forge/loop-seeds";
import { LOOP_SEED_SCHEMA_VERSION } from "@/server/integrations/routing/seed-state";
import { setTestDb } from "@/server/db/client";
import {
  prepareLoopCreation,
  prepareLoopRevision,
  prepareConnectionDefault,
} from "@/server/integrations/routing/metadata-authority";
import { createLoop, seedProjectLoop } from "@/server/integrations/routing/loop-publication";
import {
  createSlackCoreHarness,
  createSlackCoreMention,
  slackCoreMessage,
  SLACK_CORE,
} from "../helpers/slack-core";
import { normalizeSlackEvent } from "@/server/integrations/slack/normalize";
import {
  asSlackAccountIntegration,
  toSlackMessage,
  type SlackMessage,
} from "@/server/integrations/slack/client";
import { dbNow } from "@/server/db/sql-clock";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { executeDueWorkItem, type DueWorkOutcome } from "@/server/scheduler/due-work";
import { integrationReceipts } from "@/server/db/schema";
import { registerFixtureIdentityProvider } from "../helpers/fixture-provider-extensions";
import {
  identityHoldKey,
  lockIdentityHoldGroup,
  resumeIdentityHolds,
} from "@/server/integrations/routing/identity-holds";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { armTaskInputMailbox } from "@/server/integrations/routing/mailbox";
import { channelLogicalKey } from "@/server/integrations/routing/channels";
import { integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@/lib/json-value";
import type { ChannelStatusSnapshot, LoopCreateRevisionConfig } from "@/server/db/json-types";
import {
  documents,
  agents,
  members,
  tasks,
  forgeCiHeadStates,
  taskSubscriptions,
  taskChannels,
  taskInputMailbox,
  taskEffects,
  pendingAgentInputs,
  integrationInboxDeliveries,
  integrationOutbox,
  integrationStatusRefreshes,
  integrationSubjects,
  projectSubscriptions,
  projectLoopRevisions,
  projectLoops,
  runtimes,
} from "@/server/db/schema";
import {
  admitAndProcessNow,
  setConnectionDefaultProject,
} from "@/server/integrations/routing/admission";
import { signCapabilityTarget } from "@/server/integrations/routing/capabilities";
import { confirmPendingRoot } from "@/server/integrations/routing/pending-root";
import {
  createIntegrationDeliveryJob,
  processIntegrationDelivery,
  planRouting,
} from "@/server/integrations/routing/processor";
import { scopedKey, type AdmissionResult } from "@/server/integrations/routing/registry";
import type { AppDb } from "@/server/db/client";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { loopRouter } from "@/server/trpc/routers/loop";
import { integrationOutboxRouter } from "@/server/trpc/routers/integration-outbox";
import {
  getAuthorityKind,
  getIntegrationProvider,
  registerAuthorityKind,
  registerCapabilityHandler,
  type CapabilityHandler,
  type CapabilityPreparation,
  registerIntegrationProvider,
} from "@/server/integrations/routing/registry";
import { z } from "zod";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import {
  fixtureOccurrence,
  admitPreparedInboxOccurrence,
  registerFixtureProvider,
  setFixtureChannelDestination,
} from "../helpers/fixture-provider";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { scaffoldTask, createValidatorTopology, updateTaskPolicy } from "../helpers/fixtures";
import { seedCiOutcomeDelivery, seedVerifiedCi } from "../helpers/task-review-state";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { wakeConversationalTaskInTransaction } from "@/server/engine/dormancy-wake";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import {
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
} from "@/server/engine/results/review-locks";
import { taskStates } from "@/server/db/schema";
import {
  deadlockCount,
  firstTransaction,
  installAttemptCounter,
  installTriggerGate,
  nowaitProbe,
} from "../helpers/postgres-lock-probes";
import {
  assertSessionConnectionFree,
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  materializeChannelStatusRefresh,
  requestChannelStatusRefresh,
} from "@/server/integrations/outbound/status-refresh";
import { refreshChannelStatusSnapshots } from "@/server/integrations/outbound/status-snapshot";
import { updateSlackBindingPolicy } from "@/server/integrations/slack/provider-storage";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { createSlackOutbound } from "@/server/integrations/slack/outbox-handlers";
import { seedSlackIntegration } from "../helpers/slack";
import { createFakeSlackClient, type FakeSlackOptions } from "../helpers/fake-slack";
import { enqueueLifecycleOutboxOp, enqueueOutboxOp } from "@/server/integrations/outbound/enqueue";
import {
  createChannelStatusRefreshJob,
  createIntegrationOutboxDispatchJob,
  createIntegrationOutboxReconcileJob,
} from "@/server/integrations/outbound/processor";
import {
  createDisclosureGrant,
  enqueueDisclosureOutbox,
  revokeDisclosureGrant,
} from "@/server/integrations/outbound/disclosure-grants";
import {
  fixtureOutboundControls,
  outboundBarrier,
  registerFixtureOutboundProvider,
} from "../helpers/fixture-provider-outbound";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/engine/user-signals", async (original) => ({
  ...(await original<typeof import("@/server/engine/user-signals")>()),
  publishPostCommitTaskMutation: vi.fn(),
}));

vi.mock("@/server/engine/delivery", async (original) => ({
  ...(await original<typeof import("@/server/engine/delivery")>()),
  ensurePendingInputsDrainableForTask: vi.fn(),
}));

const actionStates = pgTable("inbox_test_action_states", {
  id: uuid("id").primaryKey(),
  generation: integer("generation").notNull(),
  executions: integer("executions").notNull(),
});

const pressActors = pgTable("inbox_test_press_actors", {
  id: uuid("id").primaryKey(),
  accountId: text("account_id").notNull(),
  userId: text("user_id"),
});
const pressExecutions = pgTable("inbox_test_press_executions", {
  id: text("id").primaryKey(),
  targetId: uuid("target_id").notNull(),
  userId: text("user_id").notNull(),
  executions: integer("executions").notNull(),
});

// Exercise real admission, lease, materialization and holder transactions.
// The observer reads only committed state on a separate backend.
describePostgres("INB-05 integration inbox concurrency", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let keeper: PostgresSession;
  const firstQueries: string[] = [];
  let onFirstQuery: ((query: string) => void) | undefined;
  const secondQueries: string[] = [];

  beforeAll(async () => {
    registerFixtureProvider();
    const fresh = getIntegrationProvider("fixture").eventTypes.fresh;
    if (!fresh) throw new Error("Missing fresh fixture event");
    registerIntegrationProvider({
      id: "fixture-conversation",
      source: "webhook",
      eventTypes: {
        fresh: {
          ...fresh,
          triggerChannelKinds: [{ provider: "fixture-conversation", kind: "thread" }],
        },
      },
      deriveTriggerChannel: (inbox) =>
        inbox.conversationKey
          ? {
              provider: "fixture-conversation",
              kind: "thread",
              destination: {
                connectionKey: inbox.connectionKey,
                conversation: inbox.conversationKey,
              },
              triggerOrigin: true,
              result: true,
            }
          : null,
      channelKinds: {
        thread: {
          kind: "thread",
          spawnsThreads: true,
          replyEventTypes: ["fresh"],
          destinationFence: ({ projectId, channel }) => ({
            authorityKind: "fixture_api_key",
            projectId,
            lockOwner:
              typeof channel.destination.connectionKey === "string"
                ? channel.destination.connectionKey
                : "",
          }),
          checkDestination: () =>
            Promise.resolve({
              privacy: "public",
              ownerUserId: null,
              accessRevision: null,
              bindingRevision: null,
            }),
          resolveDestination: () =>
            Promise.resolve({
              privacy: "public",
              ownerUserId: null,
              accessRevision: null,
              bindingRevision: null,
            }),
          connectionKey: (coordinates) =>
            typeof coordinates.connectionKey === "string" ? coordinates.connectionKey : null,
          conversationKey: (coordinates) =>
            typeof coordinates.conversation === "string" ? coordinates.conversation : null,
        },
      },
    });
    registerIntegrationProvider({
      ...getIntegrationProvider("fixture"),
      id: "fixture-mapped-press",
      async resolveSender(tx, inbox, options) {
        const query = tx
          .select({ userId: pressActors.userId })
          .from(pressActors)
          .where(
            and(
              eq(pressActors.id, inbox.actor.providerUserId),
              eq(pressActors.accountId, inbox.accountId),
            ),
          );
        const [row] = await (options?.lock ? query.for("share") : query);
        return row?.userId ?? null;
      },
    });
    env = await createPostgresTestEnv({ label: "integration_inbox", schema: { kind: "app" } });
    [seed, first, second, keeper] = await Promise.all([
      env.session("inbox fixtures"),
      env.session("inbox first actor", {
        onQuery: (query) => {
          firstQueries.push(query);
          onFirstQuery?.(query);
        },
      }),
      env.session("inbox second actor", { onQuery: (query) => secondQueries.push(query) }),
      env.session("inbox trigger keeper"),
    ]);
    await keeper.query(
      `CREATE TABLE inbox_test_action_states (id uuid PRIMARY KEY, generation integer NOT NULL, executions integer NOT NULL);
       CREATE TABLE inbox_test_press_actors (id uuid PRIMARY KEY, account_id text NOT NULL, user_id text);
       CREATE TABLE inbox_test_press_executions (id text PRIMARY KEY, target_id uuid NOT NULL, user_id text NOT NULL, executions integer NOT NULL)`,
    );
  }, 180_000);

  afterAll(async () => {
    await flushBackgroundWork();
    await env.destroy();
  });

  async function fixture(
    dedupeKeyTemplate: string | null = null,
    provider = "fixture",
    db = seed.db,
  ) {
    const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
    const runtime = await createTestRuntime(db, {
      accountId: s.accountId,
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "sonnet" },
            { efforts: [], id: "opus" },
          ],
        },
      ],
    });
    const apiKeyId = randomUUID();
    const loopId = randomUUID();
    const revisionId = randomUUID();
    const subscriptionId = randomUUID();
    await insertFixtureCredential(db, {
      id: apiKeyId,
      projectId: s.projectId,
      label: "Inbox race authority",
    });
    const config: LoopCreateRevisionConfig = {
      action: "create",
      title: "Alert {payload.message}",
      brief: "{event.text}",
      content: "Investigate {payload.message}",
      product: "other",
      requirePlanApproval: false,
      validationEffort: "off",
      runDevServer: false,
      coordinatorAgentOverride: null,
      workerAgentOverrides: {},
      baseBranch: null,
      workOn: "new_branch",
      dedupeKeyTemplate,
      followups: {
        repeats: { enabled: dedupeKeyTemplate !== null, message: "Repeat {event.text}", max: 3 },
        replies: { enabled: true, message: "Reply {event.text}" },
      },
      afterClose: { mode: "stop", ttlDays: 0 },
      channels: [],
      trigger: {
        provider,
        connectionKey: apiKeyId,
        eventTypes: ["fresh"],
        filter: {},
        conditions: [],
        payloadSchemas: { fresh: { type: "object" } },
      },
    };
    await db.insert(projectLoops).values({
      id: loopId,
      accountId: s.accountId,
      projectId: s.projectId,
      name: "Inbox races",
      action: "create",
      createdBy: s.userId,
    });
    await db.insert(projectLoopRevisions).values({
      id: revisionId,
      loopId,
      projectId: s.projectId,
      revisionNumber: 1,
      action: "create",
      workflowId: s.workflowId,
      runtimeId: runtime.runtimeId,
      runAsUserId: s.userId,
      workflowKind: "regular",
      config,
      createdBy: s.userId,
    });
    await db
      .update(projectLoops)
      .set({ currentRevisionId: revisionId })
      .where(eq(projectLoops.id, loopId));
    await db.insert(projectSubscriptions).values({
      id: subscriptionId,
      accountId: s.accountId,
      projectId: s.projectId,
      loopId,
      provider,
      connectionKey: apiKeyId,
      authorityKind: "fixture_api_key",
      authorityConfig: { id: apiKeyId },
      eventTypes: ["fresh"],
      payloadSchemas: { fresh: { type: "object" } },
    });
    const identity = { accountId: s.accountId, provider, connectionKey: apiKeyId };
    await db.transaction(async (tx) => {
      await prepareConnectionDefault(tx, identity, s.projectId);
      await setConnectionDefaultProject(tx, identity, s.projectId);
    });
    return {
      ...s,
      loopId,
      revisionId,
      config,
      runtimeId: runtime.runtimeId,
      identity,
      occurrence: () => {
        const input = fixtureOccurrence(s.accountId, apiKeyId);
        return { ...input, provider, envelope: { ...input.envelope, provider } };
      },
    };
  }

  it.each(["delete", "ownership"] as const)(
    "routing locked runtime recheck observes concurrent %s",
    async (change) => {
      const f = await fixture();
      const foreignId = `foreign-${f.runtimeId}`;
      if (change === "ownership") await seedAccount(seed.db, { id: foreignId, slug: foreignId });
      const admitted = await seed.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, f.occurrence()),
      );
      if (!("deliveryId" in admitted) || !admitted.deliveryId) throw new Error("Missing delivery");
      const deliveryId = admitted.deliveryId;
      const held = barrier(),
        release = barrier();
      const holder = keeper.db.transaction(async (tx) => {
        await tx.select().from(runtimes).where(eq(runtimes.id, f.runtimeId)).for("update");
        held.release();
        await release.wait;
        if (change === "delete") await tx.delete(runtimes).where(eq(runtimes.id, f.runtimeId));
        else
          await tx
            .update(runtimes)
            .set({ accountId: foreignId })
            .where(eq(runtimes.id, f.runtimeId));
      });
      await held.wait;
      const processing = processIntegrationDelivery(first.db, deliveryId);
      const observed = Promise.allSettled([processing]);
      try {
        expect(await env.waitUntilBlocked(first, { operation: processing })).toContain(keeper.pid);
      } finally {
        release.release();
        await holder;
        await observed;
      }
      await seed.db
        .update(integrationInboxDeliveries)
        .set({ dueAt: new Date(0), retryNotBefore: new Date(0) })
        .where(eq(integrationInboxDeliveries.id, deliveryId));
      await processIntegrationDelivery(seed.db, deliveryId);
      const [delivery] = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, deliveryId));
      expect(delivery).toMatchObject({
        decision: "refused",
        reason: change === "delete" ? "no_runtime_bound" : "runtime_ineligible",
      });
      expect(
        await seed.db
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.inboxDeliveryId, deliveryId)),
      ).toEqual([]);
    },
  );

  async function queuedStart(f: Awaited<ReturnType<typeof fixture>>) {
    const taskId = randomUUID();
    await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: taskId,
        projectId: f.projectId,
        number: 99,
        slug: "start-race",
        workflowId: f.workflowId,
        title: "Race",
        content: "Run",
        createdBy: f.userId,
        deliveryCode: "not_required",
        resultRequirement: "required",
        requirePlanApproval: false,
        runtimeId: f.runtimeId,
        autoStartRequestedAt: new Date(),
      }),
      commandId: `start-race:${taskId}`,
      ingress: "integration",
      receipt: { scope: "project", scopeId: f.projectId },
    });
    await seed.db
      .update(runtimes)
      .set({ availableAdapters: [] })
      .where(eq(runtimes.id, f.runtimeId));
    return taskId;
  }

  // No session limit here: only the limits that a scheduled start sets itself can end these waits.
  it.each(["assesses", "closes"] as const)(
    "a scheduled start gives up a busy lock while it %s its task",
    async (step) => {
      const { startRoutedTask } = await import("@/server/engine/routed-task-start");
      const transition = await import("@/server/engine/close-transition");
      const f = await fixture();
      const taskId = await queuedStart(f);
      const close = transition.claimTaskCloseTransition;
      const closing = vi.spyOn(transition, "claimTaskCloseTransition");
      await second.query("begin");
      const trace = instrumentPostgresPool(first.db.$client);
      trace.start();
      try {
        if (step === "assesses")
          await second.query("select id from projects where id=$1 for no key update", [
            f.projectId,
          ]);
        else
          closing.mockImplementationOnce(async (...args) => {
            // The close takes this lock before any other.
            await lockCanvasTaskInTransaction(second.db as never, taskId);
            return close(...args);
          });
        expect(await startRoutedTask(first.db, taskId)).toBe("waiting");
        expect(trace.queries.filter(({ errorCode }) => errorCode === "55P03")).toHaveLength(1);
        expect(closing).toHaveBeenCalledTimes(step === "assesses" ? 0 : 1);
        const [live] = await seed.db.select().from(tasks).where(eq(tasks.id, taskId));
        const [state] = await seed.db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, taskId));
        expect(live?.autoStartRequestedAt).not.toBeNull();
        expect(state?.phase).toBe("setup");
      } finally {
        closing.mockRestore();
        trace.restore();
        await second.query("rollback");
      }
      expect(await startRoutedTask(first.db, taskId)).toBe("failed");
    },
  );

  it("routed auto-start terminal precondition cannot close a concurrently started task", async () => {
    const { startRoutedTask } = await import("@/server/engine/routed-task-start");
    const terminal = await import("@/server/engine/close-transition");
    const f = await fixture();
    const taskId = await queuedStart(f);
    const entered = barrier(),
      release = barrier();
    const close = terminal.claimTaskCloseTransition;
    const spy = vi
      .spyOn(terminal, "claimTaskCloseTransition")
      .mockImplementationOnce(async (...args) => {
        entered.release();
        await release.wait;
        return close(...args);
      });
    const failing = startRoutedTask(first.db, taskId);
    const observed = Promise.allSettled([failing]);
    try {
      await entered.wait;
      await seed.db
        .update(runtimes)
        .set({
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { efforts: [], id: "sonnet" },
                { efforts: [], id: "opus" },
              ],
            },
          ],
        })
        .where(eq(runtimes.id, f.runtimeId));
      await connectTestRuntime(seed.db, f.runtimeId);
      expect(await startRoutedTask(second.db, taskId)).toBe("started");
    } finally {
      release.release();
      await observed;
      spy.mockRestore();
    }
    expect(await failing).toBe("skipped");
    const [state] = await seed.db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
    expect(state?.phase).not.toBe("closed");
    expect(
      (await seed.db.select().from(tasks).where(eq(tasks.id, taskId)))[0]?.autoStartRequestedAt,
    ).toBeNull();
  });

  it.each(["two-members", "append-consume", "mutation-consume"] as const)(
    "serializes passive channel %s races without duplicating or losing context",
    async (mode) => {
      const provider = getIntegrationProvider("fixture-conversation");
      const original = { ...provider };
      const fresh = provider.eventTypes.fresh;
      const edit = getIntegrationProvider("fixture").eventTypes.edit;
      if (!fresh || !edit) throw new Error("Missing race event types");
      provider.isAddressedOccurrence = () => false;
      provider.passiveContextOriginalEventType = () => "fresh";
      provider.eventTypes = {
        ...provider.eventTypes,
        fresh: { ...fresh, compareSubjectRevision: (a, b) => Number(a) - Number(b) },
        edit,
      };
      const f = await fixture(null, provider.id);
      await installLegacyTaskStatusPreset(seed.db, f.taskId, "running");
      await seed.db
        .update(tasks)
        .set({ loopRevisionId: f.revisionId })
        .where(eq(tasks.id, f.taskId));
      const [channel] = await seed.db
        .insert(taskChannels)
        .values({
          taskId: f.taskId,
          provider: provider.id,
          kind: "thread",
          logicalKey: randomUUID(),
          coordinates: { connectionKey: f.identity.connectionKey, conversation: "passive-race" },
          loopRevisionId: f.revisionId,
        })
        .returning();
      if (!channel) throw new Error("Missing race channel");
      const scope = scopedKey(f.identity, "conversation", "thread");
      await seed.db.insert(taskSubscriptions).values({
        accountId: f.accountId,
        projectId: f.projectId,
        taskId: f.taskId,
        loopId: f.loopId,
        loopRevisionId: f.revisionId,
        triggerProvider: provider.id,
        triggerConnectionKey: f.identity.connectionKey,
        triggerEventTypes: ["fresh"],
        purpose: "continuation",
        followupRow: "replies",
        keyScope: scope,
        key: "passive-race",
        channelId: channel.id,
        acceptance: { eventTypes: ["fresh"] },
      });
      function occurrence(key: string, member: boolean, mutation = false) {
        const inbox = f.occurrence();
        return {
          ...inbox,
          conversationKey: "passive-race",
          subjectKey: key,
          subjectRevision: mutation ? "2" : "1",
          routingKeys: [{ scope, key: "passive-race" }],
          eventClass: mutation ? ("input_mutation" as const) : ("fresh" as const),
          envelope: {
            ...inbox.envelope,
            type: mutation ? "edit" : "fresh",
            text: member ? key : mutation ? "corrected-passive" : "unique-passive",
            actor: {
              providerUserId: member ? f.userId : "external",
              ...(member ? { uncUserId: f.userId } : {}),
              isBot: false,
              machine: false,
            },
          },
        };
      }
      async function admit(input: ReturnType<typeof occurrence>) {
        const result = await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, input));
        if (!result.deliveryId) throw new Error("Missing race delivery");
        return result.deliveryId;
      }
      const passive = await admit(occurrence("passive", false));
      if (mode !== "append-consume") await processIntegrationDelivery(seed.db, passive);
      const a = await admit(occurrence("member-a", true));
      const b =
        mode === "two-members"
          ? await admit(occurrence("member-b", true))
          : mode === "append-consume"
            ? passive
            : await admit(occurrence("passive", false, true));
      const held = barrier();
      const release = barrier();
      const holder = keeper.db.transaction(async (tx) => {
        await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("update");
        held.release();
        await release.wait;
      });
      const operations: Promise<void>[] = [holder];
      try {
        await held.wait;
        const firstDelivery = processIntegrationDelivery(first.db, a);
        operations.push(firstDelivery);
        const watchedFirst = Promise.allSettled([firstDelivery]);
        expect(await env.waitUntilBlocked(first, { operation: firstDelivery })).toContain(
          keeper.pid,
        );
        const secondDelivery = processIntegrationDelivery(second.db, b);
        operations.push(secondDelivery);
        const watchedSecond = Promise.allSettled([secondDelivery]);
        await env.waitUntilBlocked(second, { operation: secondDelivery });
        release.release();
        await Promise.all([watchedFirst, watchedSecond, holder]);
        // Retry a transient lock loser through the durable scheduler demand.
        for (const id of [a, b]) {
          await seed.db
            .update(integrationInboxDeliveries)
            .set({
              dueAt: new Date(0),
              retryNotBefore: new Date(0),
            })
            .where(eq(integrationInboxDeliveries.id, id));
          await processIntegrationDelivery(seed.db, id);
        }
        const inputs = await env.readCommitted<{ payload: string }>(
          "SELECT payload FROM pending_agent_inputs WHERE task_id = $1",
          [f.taskId],
        );
        const rows = await env.readCommitted<{ text: string }>(
          "SELECT text FROM integration_channel_context WHERE task_id = $1",
          [f.taskId],
        );
        const all = inputs.map((row) => row.payload).join("\n");
        if (mode === "two-members") {
          expect(inputs).toHaveLength(2);
          expect(all.match(/<<<previous-channel-context/g)).toHaveLength(1);
          expect(all.match(/unique-passive/g)).toHaveLength(1);
          expect(rows).toHaveLength(0);
        } else if (mode === "append-consume") {
          expect(
            (all.match(/unique-passive/g)?.length ?? 0) +
              rows.filter((row) => row.text === "unique-passive").length,
          ).toBe(1);
        } else {
          expect(all.match(/<<<previous-channel-context/g)).toHaveLength(1);
          expect(all.includes("unique-passive") || all.includes("corrected-passive")).toBe(true);
          expect(rows).toHaveLength(0);
        }
      } finally {
        release.release();
        await Promise.allSettled(operations);
        Object.assign(provider, original);
        if (!original.isAddressedOccurrence) delete provider.isAddressedOccurrence;
        if (!original.passiveContextOriginalEventType)
          delete provider.passiveContextOriginalEventType;
      }
    },
    60_000,
  );

  async function scheduleFixture(
    overlapPolicy: "skip" | "follow_up" = "skip",
    product: "code" | "other" = "other",
  ) {
    const f = await fixture();
    const scheduleInput = {
      projectId: f.projectId,
      name: "Schedule races",
      action: "create" as const,
      workflowId: f.workflowId,
      runtimeId: f.runtimeId,
      runAsUserId: f.userId,
      trigger: {
        provider: "schedule",
        eventTypes: ["tick"],
        authorityConfig: { cron: "0 9 * * 1", timezone: "UTC", overlapPolicy },
      },
      config: {
        title: "Weekly {payload.nominalFireAt}",
        product,
        ...(overlapPolicy === "follow_up"
          ? {
              dedupeKeyTemplate: "weekly",
              followups: {
                repeats: { enabled: true, message: "Next {payload.nominalFireAt}", max: 3 },
                replies: { enabled: true, message: "{event.text}" },
              },
            }
          : {}),
      },
    };
    const created = await loopRouter.createCaller(routerContext(seed.db, f)).create(scheduleInput);
    const [subscription] = await seed.db
      .select()
      .from(projectSubscriptions)
      .where(eq(projectSubscriptions.id, created.subscriptionId));
    if (!subscription) throw new Error("Missing schedule subscription");
    return { ...f, schedule: subscription, scheduleInput };
  }

  it("offline preflight counts pending schedules and the scheduled task retains its creation pair", async () => {
    const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
    const f = await scheduleFixture("follow_up", "code");
    const other = await defaultProjectRemote(seed.db, f);
    const origin = await attachTestRemote(seed, f, "scheduled");
    await seed.db.transaction((tx) => setDefaultProjectRemote(tx, origin));
    if (!other) throw new Error("Missing alternative remote");
    const tick = await tickSchedule(seed.db, f.schedule.id, {
      now: new Date("2030-01-07T09:00:00Z"),
    });
    if (!tick || "refused" in tick || !tick.deliveryId) throw new Error("No schedule tick");
    await processIntegrationDelivery(seed.db, tick.deliveryId);
    await seed.db.transaction((tx) => setDefaultProjectRemote(tx, other));
    const [row] = await seed.db
      .select()
      .from(tasks)
      .where(eq(tasks.inboxDeliveryId, tick.deliveryId));
    if (!row) throw new Error("Missing scheduled task");
    expect(row).toMatchObject({ remoteId: origin.id, baseBranch: "trunk", source: "schedule" });
  });

  it("ScheduleTick: racing ticks commit one occurrence and cursor together", async () => {
    const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
    const f = await scheduleFixture();
    const now = new Date("2030-01-21T12:00:00Z");
    const gate = await installTriggerGate(
      keeper,
      "integration_receipts",
      "INSERT",
      `NEW.provider = 'schedule' AND NEW.connection_key = '${f.schedule.connectionKey}'`,
    );
    await gate.close();
    const winner = tickSchedule(first.db, f.schedule.id, { now });
    const observed = Promise.allSettled([winner]);
    try {
      expect(await env.waitUntilBlocked(first, { operation: winner })).toContain(keeper.pid);
      // The second independent backend skips the subscription row held by the first.
      expect(await tickSchedule(second.db, f.schedule.id, { now })).toBeNull();
      expect(
        await env.readCommitted("SELECT id FROM integration_receipts WHERE connection_key = $1", [
          f.schedule.connectionKey,
        ]),
      ).toEqual([]);
      const [before] = await env.readCommitted<{ next_fire_at: Date }>(
        "SELECT next_fire_at FROM project_subscriptions WHERE id = $1",
        [f.schedule.id],
      );
      expect(before?.next_fire_at).toEqual(f.schedule.nextFireAt);
      await gate.open();
      expect((await observed)[0].status).toBe("fulfilled");
      const admitted = await winner;
      if (!admitted || "refused" in admitted) throw new Error("Missing scheduled admission");
      expect(await tickSchedule(second.db, f.schedule.id, { now })).toBeNull();
      expect(
        await env.readCommitted("SELECT id FROM integration_receipts WHERE connection_key = $1", [
          f.schedule.connectionKey,
        ]),
      ).toEqual([{ id: admitted.receiptId }]);
      const [after] = await env.readCommitted<{ next_fire_at: Date }>(
        "SELECT next_fire_at FROM project_subscriptions WHERE id = $1",
        [f.schedule.id],
      );
      expect(after?.next_fire_at).toEqual(new Date("2030-01-28T09:00:00Z"));
      expect(admitted.deliveryId).toBeTruthy();
    } finally {
      await gate.open();
      await observed;
      await gate.drop();
    }
  });

  it("SchedulePolicyEdit: publication retires claims reconstructed by a racing reopen", async () => {
    const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
    const { reactivateRoutingClaimsOnReopen } =
      await import("@/server/integrations/routing/claim-lifecycle");
    const f = await scheduleFixture("follow_up");
    const beforeDeadlocks = await deadlockCount(env, [first, second]);
    const initial = await tickSchedule(seed.db, f.schedule.id, {
      now: new Date("2030-01-07T09:00:00Z"),
    });
    if (!initial || "refused" in initial || !initial.deliveryId)
      throw new Error("Missing initial tick");
    await processIntegrationDelivery(seed.db, initial.deliveryId);
    const [delivery] = await seed.db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, initial.deliveryId));
    const taskId = delivery?.taskId;
    if (!taskId) throw new Error("Missing initial run");
    const gate = await installTriggerGate(
      keeper,
      "task_subscriptions",
      "INSERT",
      `NEW.task_id = '${taskId}' AND NEW.purpose = 'continuation'`,
    );
    await gate.close();
    const reopening = first.db.transaction(async (tx) => {
      await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update");
      await reactivateRoutingClaimsOnReopen(tx, taskId);
      // Retain coverage for historical nullable continuation bindings.
      await tx
        .update(taskSubscriptions)
        .set({ projectSubscriptionId: null })
        .where(
          sql`${taskSubscriptions.taskId} = ${taskId} AND ${taskSubscriptions.purpose} = 'continuation'`,
        );
    });
    const observed = Promise.allSettled([reopening]);
    const publisher = loopRouter.createCaller(routerContext(second.db, f));
    let publishing: ReturnType<typeof publisher.publish> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: reopening })).toContain(keeper.pid);
      const { projectId, ...input } = f.scheduleInput;
      expect(projectId).toBe(f.projectId);
      const publicationInput = {
        ...input,
        loopId: f.schedule.loopId,
        trigger: {
          ...input.trigger,
          authorityConfig: { ...input.trigger.authorityConfig, overlapPolicy: "parallel" as const },
        },
        config: { title: input.config.title },
      };
      publishing = publisher.publish(publicationInput);
      const both = Promise.allSettled([reopening, publishing]);
      await expect(publishing).rejects.toMatchObject({
        code: "CONFLICT",
        message: "busy, try again",
      });
      await assertSessionConnectionFree(second);
      expect(
        await env.readCommitted(
          "SELECT revision_number FROM project_loop_revisions WHERE loop_id = $1",
          [f.schedule.loopId],
        ),
      ).toEqual([{ revision_number: 1 }]);
      await gate.open();
      const outcomes = await both;
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "rejected"]);
      publishing = publisher.publish(publicationInput);
      await publishing;
      const claims = await env.readCommitted<{
        status: string;
        closure_reason: string;
        project_subscription_id: string | null;
      }>(
        "SELECT status, closure_reason, project_subscription_id FROM task_subscriptions WHERE task_id = $1",
        [taskId],
      );
      expect(claims).toHaveLength(2);
      expect(
        claims.every((claim) => claim.status === "closed" && claim.closure_reason === "superseded"),
      ).toBe(true);
      expect(claims.some((claim) => claim.project_subscription_id === null)).toBe(true);
      await seed.db.transaction(async (tx) => {
        await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update");
        await reactivateRoutingClaimsOnReopen(tx, taskId);
      });
      const next = await tickSchedule(seed.db, f.schedule.id, {
        now: new Date("2030-01-14T09:00:00Z"),
      });
      if (!next || "refused" in next || !next.deliveryId) throw new Error("Missing next tick");
      await processIntegrationDelivery(seed.db, next.deliveryId);
      const [created] = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, next.deliveryId));
      expect(created?.decision).toBe("created");
      expect(created?.taskId).not.toBe(taskId);
      expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
    } finally {
      await gate.open();
      await observed;
      if (publishing) await Promise.allSettled([publishing]);
      await gate.drop();
    }
  });

  it.each(["publish_commit", "publish_rollback", "tick_worker"] as const)(
    "ScheduleBusyPolicy: %s cannot leave an unarbitrated open retry owner",
    async (contender) => {
      const { LifecyclePolicyBusyError } = await import("@/server/db/lifecycle-policy-busy");
      const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
      const { publishLoopRevision } =
        await import("@/server/integrations/routing/loop-publication");
      const { runGuardedReopenCommand } = await import("@/server/task-state/terminal-writers");
      const f = await scheduleFixture("follow_up");
      const initial = await tickSchedule(seed.db, f.schedule.id, {
        now: new Date("2030-01-07T09:00:00Z"),
      });
      if (!initial || "refused" in initial || !initial.deliveryId) throw new Error("Missing tick");
      await processIntegrationDelivery(seed.db, initial.deliveryId);
      const [delivery] = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, initial.deliveryId));
      const taskId = delivery?.taskId;
      if (!taskId) throw new Error("Missing run");
      await installLegacyTaskStatusPreset(seed.db, taskId, "running");
      const closed = await runGuardedTerminalCommand(seed.db, {
        taskId,
        commandId: randomUUID(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "execute",
          closure: { outcome: "error", cause: "runtime" },
        },
      });
      const gate =
        contender === "tick_worker"
          ? await installTriggerGate(
              keeper,
              "integration_receipts",
              "INSERT",
              `NEW.provider = 'schedule' AND NEW.connection_key = '${f.schedule.connectionKey}'`,
            )
          : await installTriggerGate(
              keeper,
              "project_loops",
              "UPDATE",
              `NEW.id = '${f.schedule.loopId}'`,
              "AFTER",
            );
      const { projectId, ...input } = f.scheduleInput;
      expect(projectId).toBe(f.projectId);
      const rolledBack = new Error("publisher rollback");
      const retryInput = {
        taskId,
        terminalEventId: closed.eventId,
        commandId: randomUUID(),
        ingress: "browser" as const,
        actionOwner: { ownerKind: "task" as const, ownerId: null },
        proposal: { type: "retry_error" as const, toPhase: "execute" as const },
      };
      const beforeDeadlocks = await deadlockCount(env, [first, second]);
      await gate.close();
      const publication =
        contender === "tick_worker"
          ? tickSchedule(second.db, f.schedule.id, { now: new Date("2030-01-14T09:00:00Z") })
          : second.db.transaction(async (tx) => {
              await prepareLoopRevision(tx, f.schedule.loopId, {
                ...input,
                loopId: f.schedule.loopId,
              });
              await publishLoopRevision(tx, { ...input, loopId: f.schedule.loopId }, f.userId);
              if (contender === "publish_rollback") throw rolledBack;
            });
      const observed = Promise.allSettled([publication]);
      try {
        expect(await env.waitUntilBlocked(second, { operation: publication })).toContain(
          keeper.pid,
        );
        firstQueries.length = 0;
        const clock = useFakeContentionClock();
        try {
          await expect(runGuardedReopenCommand(first.db, retryInput)).rejects.toBeInstanceOf(
            LifecyclePolicyBusyError,
          );
        } finally {
          clock.restore();
        }
        await assertSessionConnectionFree(first);
        expect(firstQueries.filter((query) => query.toLowerCase() === "rollback")).toHaveLength(
          SHARED_POLICY_ATTEMPTS,
        );
        expect(firstQueries.some((query) => query.includes("for share skip locked"))).toBe(true);
        expect(
          await env.readCommitted("SELECT phase, cycle FROM task_states WHERE task_id = $1", [
            taskId,
          ]),
        ).toEqual([{ phase: "closed", cycle: 1 }]);
        expect(
          await env.readCommitted(
            "SELECT id FROM events WHERE task_id = $1 AND event_type = 'TaskReopened'",
            [taskId],
          ),
        ).toHaveLength(0);
        const closedClaims = await seed.db
          .select()
          .from(taskSubscriptions)
          .where(eq(taskSubscriptions.taskId, taskId));
        expect(closedClaims.length).toBeGreaterThan(0);
        expect(
          closedClaims.every(
            (claim) => claim.status === "closed" && claim.closureReason === "error",
          ),
        ).toBe(true);
        await gate.open();
        const [outcome] = await observed;
        if (contender === "publish_rollback")
          expect(outcome).toMatchObject({ status: "rejected", reason: rolledBack });
        else if (outcome.status === "rejected") throw outcome.reason;
        expect((await runGuardedReopenCommand(first.db, retryInput)).state).toMatchObject({
          phase: "execute",
          cycle: 2,
        });
        const claims = await seed.db
          .select()
          .from(taskSubscriptions)
          .where(eq(taskSubscriptions.taskId, taskId));
        expect(claims.filter((claim) => claim.status === "open")).toHaveLength(2);
        const next =
          contender === "tick_worker"
            ? await publication
            : await tickSchedule(seed.db, f.schedule.id, { now: new Date("2031-01-06T09:00:00Z") });
        if (!next || "refused" in next || !next.deliveryId) throw new Error("Missing next tick");
        await processIntegrationDelivery(seed.db, next.deliveryId);
        const [followup] = await seed.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, next.deliveryId));
        expect(followup).toMatchObject({ decision: "followup", taskId });
        expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
      } finally {
        await gate.open();
        await observed;
        await gate.drop();
      }
    },
  );

  it.each(["reconstruction", "publication"] as const)(
    "ScheduleCurrentPolicy: %s wins publication versus pruned-claim reconstruction",
    async (winner) => {
      const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
      const { pruneRoutingMetadata } = await import("@/server/integrations/routing/retention");
      const { runGuardedReopenCommand } = await import("@/server/task-state/terminal-writers");
      const f = await scheduleFixture("follow_up");
      const initial = await tickSchedule(seed.db, f.schedule.id, {
        now: new Date("2030-01-07T09:00:00Z"),
      });
      if (!initial || "refused" in initial || !initial.deliveryId)
        throw new Error("Missing initial tick");
      await processIntegrationDelivery(seed.db, initial.deliveryId);
      const [delivery] = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, initial.deliveryId));
      const taskId = delivery?.taskId;
      if (!taskId) throw new Error("Missing initial task");
      await installLegacyTaskStatusPreset(seed.db, taskId, "running");
      const closed = await runGuardedTerminalCommand(seed.db, {
        taskId,
        commandId: randomUUID(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "execute",
          closure: { outcome: "error", cause: "runtime" },
        },
      });
      await pruneRoutingMetadata(seed.db, { now: new Date("2031-01-01T00:00:00Z") });
      expect(
        await seed.db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, taskId)),
      ).toHaveLength(0);
      const gate =
        winner === "reconstruction"
          ? await installTriggerGate(
              keeper,
              "task_subscriptions",
              "INSERT",
              `NEW.task_id = '${taskId}'`,
            )
          : await installTriggerGate(
              keeper,
              "project_loops",
              "UPDATE",
              `NEW.id = '${f.schedule.loopId}'`,
              "AFTER",
            );
      const beforeDeadlocks = await deadlockCount(env, [first, second]);
      const publisher = loopRouter.createCaller(routerContext(second.db, f));
      const { projectId, ...input } = f.scheduleInput;
      expect(projectId).toBe(f.projectId);
      const publish = () =>
        publisher.publish({
          ...input,
          loopId: f.schedule.loopId,
          trigger: {
            ...input.trigger,
            authorityConfig: { ...input.trigger.authorityConfig, overlapPolicy: "parallel" },
          },
          config: { title: input.config.title },
        });
      const retry = () =>
        runGuardedReopenCommand(first.db, {
          taskId,
          terminalEventId: closed.eventId,
          commandId: randomUUID(),
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: { type: "retry_error", toPhase: "execute" },
        });
      await gate.close();
      let reopening: ReturnType<typeof retry> | undefined;
      let publishing: ReturnType<typeof publish> | undefined;
      // Observe rejection immediately; every parked operation is released in finally.
      const observed: Promise<PromiseSettledResult<object>[]>[] = [];
      try {
        if (winner === "reconstruction") {
          reopening = retry();
          observed.push(Promise.allSettled([reopening]));
          expect(await env.waitUntilBlocked(first, { operation: reopening })).toContain(keeper.pid);
          publishing = publish();
          observed.push(Promise.allSettled([publishing]));
          await expect(publishing).rejects.toMatchObject({
            code: "CONFLICT",
            message: "busy, try again",
          });
          expect(
            secondQueries.some(
              (query) => query.includes('from "project_loops"') && query.includes("nowait"),
            ),
          ).toBe(true);
          await assertSessionConnectionFree(second);
          expect(
            await env.readCommitted(
              "SELECT revision_number FROM project_loop_revisions WHERE loop_id = $1",
              [f.schedule.loopId],
            ),
          ).toEqual([{ revision_number: 1 }]);
        } else {
          publishing = publish();
          observed.push(Promise.allSettled([publishing]));
          expect(await env.waitUntilBlocked(second, { operation: publishing })).toContain(
            keeper.pid,
          );
          firstQueries.length = 0;
          reopening = retry();
          observed.push(Promise.allSettled([reopening]));
          // No parent wait while holding keys: the entire reopen aborts on busy proof.
          const { LifecyclePolicyBusyError } = await import("@/server/db/lifecycle-policy-busy");
          await expect(reopening).rejects.toBeInstanceOf(LifecyclePolicyBusyError);
          expect(
            firstQueries.some(
              (query) =>
                query.includes('from "project_loops"') && query.includes("for share skip locked"),
            ),
          ).toBe(true);
          expect(
            await env.readCommitted("SELECT id FROM task_subscriptions WHERE task_id = $1", [
              taskId,
            ]),
          ).toHaveLength(0);
        }
        await gate.open();
        if (winner === "publication") {
          await publishing;
          reopening = retry();
          observed.push(Promise.allSettled([reopening]));
        }
        const { LifecyclePolicyBusyError } = await import("@/server/db/lifecycle-policy-busy");
        const settled = (await Promise.all(observed)).flat();
        if (winner === "reconstruction") {
          expect(settled.map((outcome) => outcome.status)).toEqual(["fulfilled", "rejected"]);
          publishing = publish();
          await publishing;
        } else {
          for (const outcome of settled)
            if (
              outcome.status === "rejected" &&
              !(outcome.reason instanceof LifecyclePolicyBusyError)
            )
              throw outcome.reason;
        }
        expect((await reopening).state).toMatchObject({ phase: "execute", cycle: 2 });
        const claims = await seed.db
          .select()
          .from(taskSubscriptions)
          .where(eq(taskSubscriptions.taskId, taskId));
        expect(claims).toHaveLength(winner === "reconstruction" ? 2 : 0);
        expect(
          claims.every(
            (claim) => claim.status === "closed" && claim.closureReason === "superseded",
          ),
        ).toBe(true);
        const next = await tickSchedule(seed.db, f.schedule.id, {
          now: new Date("2031-01-06T09:00:00Z"),
        });
        if (!next || "refused" in next || !next.deliveryId) throw new Error("Missing next tick");
        await processIntegrationDelivery(seed.db, next.deliveryId);
        const [created] = await seed.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, next.deliveryId));
        expect(created?.decision).toBe("created");
        expect(created?.taskId).not.toBe(taskId);
        expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
      } finally {
        await gate.open();
        await Promise.all(observed);
        await gate.drop();
      }
    },
  );

  it("ScheduleTerminalPublication: retirement survives a waiting terminal close and guarded retry", async () => {
    const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
    const { lockRoutingKeys } = await import("@/server/integrations/routing/claims");
    const { publishLoopRevision } = await import("@/server/integrations/routing/loop-publication");
    const { runGuardedReopenCommand } = await import("@/server/task-state/terminal-writers");
    const f = await scheduleFixture("follow_up");
    const initial = await tickSchedule(seed.db, f.schedule.id, {
      now: new Date("2030-01-07T09:00:00Z"),
    });
    if (!initial || "refused" in initial || !initial.deliveryId)
      throw new Error("Missing initial tick");
    await processIntegrationDelivery(seed.db, initial.deliveryId);
    const [delivery] = await seed.db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, initial.deliveryId));
    const taskId = delivery?.taskId;
    if (!taskId) throw new Error("Missing initial run");
    await installLegacyTaskStatusPreset(seed.db, taskId, "running");
    expect(
      await seed.db.select().from(taskInputMailbox).where(eq(taskInputMailbox.taskId, taskId)),
    ).toHaveLength(0);
    expect(
      await seed.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, taskId)),
    ).toHaveLength(0);
    const { projectId, ...input } = f.scheduleInput;
    expect(projectId).toBe(f.projectId);
    const held = Promise.withResolvers<boolean>();
    const proceed = Promise.withResolvers<boolean>();
    const beforeDeadlocks = await deadlockCount(env, [first, second]);
    const publishInput = {
      ...input,
      loopId: f.schedule.loopId,
      trigger: {
        ...input.trigger,
        authorityConfig: { ...input.trigger.authorityConfig, overlapPolicy: "parallel" as const },
      },
      config: { title: input.config.title },
    };
    // Gate the terminal key acquisition with the publication transaction's own keys.
    const publication = second.db.transaction(async (tx) => {
      await prepareLoopRevision(tx, f.schedule.loopId, publishInput);
      await lockRoutingKeys(tx, [
        { scope: `loop:${f.schedule.loopId}`, key: "weekly" },
        { scope: `dedupe:loop:${f.schedule.loopId}`, key: "weekly" },
      ]);
      held.resolve(true);
      await proceed.promise;
      await publishLoopRevision(tx, publishInput, f.userId);
      const retired = await tx
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.taskId, taskId));
      expect(retired).toHaveLength(1);
      expect(
        retired.every((claim) => claim.status === "closed" && claim.closureReason === "superseded"),
      ).toBe(true);
    });
    const observed = Promise.allSettled([publication]);
    let closing: ReturnType<typeof runGuardedTerminalCommand> | undefined;
    try {
      await Promise.race([held.promise, publication]);
      firstQueries.length = 0;
      closing = runGuardedTerminalCommand(first.db, {
        taskId,
        commandId: randomUUID(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "execute",
          closure: { outcome: "error", cause: "runtime" },
        },
      });
      const both = Promise.allSettled([publication, closing]);
      expect(await env.waitUntilBlocked(first, { operation: closing })).toContain(second.pid);
      const [blocked] = await env.readCommitted<{ query: string }>(
        "SELECT query FROM pg_stat_activity WHERE pid = $1",
        [first.pid],
      );
      expect(blocked?.query).toContain("pg_advisory_xact_lock");
      proceed.resolve(true);
      for (const outcome of await both) if (outcome.status === "rejected") throw outcome.reason;
      const closed = await closing;
      expect(closed.state).toMatchObject({ phase: "closed", outcome: "error" });
      const snapshot = firstQueries.findIndex(
        (query) =>
          query.includes('from "task_subscriptions"') &&
          query.includes('"key_scope"') &&
          !query.includes("for update"),
      );
      const fence = firstQueries.findIndex(
        (query, index) => index > snapshot && query.includes("pg_advisory_xact_lock"),
      );
      const reread = firstQueries.findIndex(
        (query, index) =>
          index > fence &&
          query.includes('from "task_subscriptions"') &&
          query.includes("for update"),
      );
      expect(snapshot).toBeGreaterThanOrEqual(0);
      expect(fence).toBeGreaterThan(snapshot);
      expect(reread).toBeGreaterThan(fence);
      expect(
        firstQueries
          .slice(0, fence)
          .some(
            (query) => query.includes('from "task_subscriptions"') && query.includes("for update"),
          ),
      ).toBe(false);
      const retired = await seed.db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.taskId, taskId));
      expect(retired).toHaveLength(1);
      expect(
        retired.every((claim) => claim.status === "closed" && claim.closureReason === "superseded"),
      ).toBe(true);
      const reopened = await runGuardedReopenCommand(seed.db, {
        taskId,
        terminalEventId: closed.eventId,
        commandId: randomUUID(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "retry_error", toPhase: "execute" },
      });
      expect(reopened.state).toMatchObject({ phase: "execute", cycle: 2 });
      expect(
        await seed.db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, taskId)),
      ).toEqual(retired);
      const next = await tickSchedule(seed.db, f.schedule.id, {
        now: new Date("2030-01-14T09:00:00Z"),
      });
      if (!next || "refused" in next || !next.deliveryId) throw new Error("Missing next tick");
      await processIntegrationDelivery(seed.db, next.deliveryId);
      const [created] = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, next.deliveryId));
      expect(created?.decision).toBe("created");
      expect(created?.taskId).not.toBe(taskId);
      expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
    } finally {
      proceed.resolve(true);
      await observed;
      if (closing) await Promise.allSettled([closing]);
    }
  });

  it.each(["publish", "delete"] as const)(
    "SchedulePublicationLock: a concurrent %s refuses busy without writes, then commits current revision, policy and generation",
    async (operation) => {
      const f = await scheduleFixture();
      const publisher = loopRouter.createCaller(routerContext(first.db, f));
      const contender = loopRouter.createCaller(routerContext(second.db, f));
      const { projectId, ...input } = f.scheduleInput;
      expect(projectId).toBe(f.projectId);
      const beforeDeadlocks = await deadlockCount(env, [first, second]);
      const gate = await installTriggerGate(
        keeper,
        "project_subscriptions",
        "UPDATE",
        `NEW.id = '${f.schedule.id}' AND NEW.schedule_generation > OLD.schedule_generation`,
      );
      await gate.close();
      const publication = publisher.publish({
        ...input,
        loopId: f.schedule.loopId,
        name: "First publication",
        trigger: {
          ...input.trigger,
          authorityConfig: { ...input.trigger.authorityConfig, overlapPolicy: "parallel" },
        },
      });
      const observed = Promise.allSettled([publication]);
      let competing:
        | ReturnType<typeof contender.publish>
        | ReturnType<typeof contender.delete>
        | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: publication })).toContain(keeper.pid);
        const compete = () =>
          operation === "publish"
            ? contender.publish({
                ...input,
                loopId: f.schedule.loopId,
                name: "Second publication",
              })
            : contender.delete({ loopId: f.schedule.loopId });
        competing = compete();
        const both = Promise.allSettled([publication, competing]);
        await expect(competing).rejects.toMatchObject({
          code: "CONFLICT",
          message: "busy, try again",
        });
        expect(
          secondQueries.some(
            (query) => query.includes('from "project_loops"') && query.includes("nowait"),
          ),
        ).toBe(true);
        await assertSessionConnectionFree(second);
        const [before] = await env.readCommitted<{
          current_revision_id: string;
          deleted_at: Date | null;
        }>("SELECT current_revision_id, deleted_at FROM project_loops WHERE id = $1", [
          f.schedule.loopId,
        ]);
        const [original] = await env.readCommitted<{ id: string }>(
          "SELECT id FROM project_loop_revisions WHERE loop_id = $1 AND revision_number = 1",
          [f.schedule.loopId],
        );
        expect(before).toEqual({ current_revision_id: original?.id, deleted_at: null });
        await gate.open();
        expect((await both).map((outcome) => outcome.status)).toEqual(["fulfilled", "rejected"]);
        competing = compete();
        await competing;
        const [head] = await seed.db
          .select()
          .from(projectLoops)
          .where(eq(projectLoops.id, f.schedule.loopId));
        const [subscription] = await seed.db
          .select()
          .from(projectSubscriptions)
          .where(eq(projectSubscriptions.id, f.schedule.id));
        expect(subscription?.scheduleGeneration).toBe((f.schedule.scheduleGeneration ?? 0) + 2);
        expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
        const revisions = await seed.db
          .select()
          .from(projectLoopRevisions)
          .where(eq(projectLoopRevisions.loopId, f.schedule.loopId))
          .orderBy(projectLoopRevisions.revisionNumber);
        expect(revisions.map((revision) => revision.revisionNumber)).toEqual(
          operation === "publish" ? [1, 2, 3] : [1, 2],
        );
        expect(head?.currentRevisionId).toBe(revisions.at(-1)?.id);
        if (operation === "publish") {
          expect(head).toMatchObject({ name: "Second publication", deletedAt: null });
          expect(subscription).toMatchObject({ overlapPolicy: "skip", enabled: true });
        } else {
          expect(head?.deletedAt).toBeInstanceOf(Date);
          expect(subscription).toMatchObject({
            overlapPolicy: "parallel",
            enabled: false,
            nextFireAt: null,
          });
        }
      } finally {
        await gate.open();
        await observed;
        if (competing) await Promise.allSettled([competing]);
        await gate.drop();
      }
    },
  );

  it("ScheduleRollback: a failed cursor write rolls back admission and permits retry", async () => {
    const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
    const f = await scheduleFixture();
    const fn = `schedule_fail_${f.schedule.id.replaceAll("-", "")}`;
    await keeper.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'schedule cursor failure'; END $$;
      CREATE TRIGGER ${fn} BEFORE UPDATE ON project_subscriptions FOR EACH ROW
      WHEN (OLD.id = '${f.schedule.id}' AND NEW.next_fire_at IS DISTINCT FROM OLD.next_fire_at)
      EXECUTE FUNCTION ${fn}();`);
    const now = new Date("2030-01-21T12:00:00Z");
    try {
      await expect(tickSchedule(first.db, f.schedule.id, { now })).rejects.toThrow();
      expect(
        await env.readCommitted("SELECT id FROM integration_receipts WHERE connection_key = $1", [
          f.schedule.connectionKey,
        ]),
      ).toEqual([]);
      expect(
        await env.readCommitted("SELECT id FROM integration_inbox WHERE connection_key = $1", [
          f.schedule.connectionKey,
        ]),
      ).toEqual([]);
      const [row] = await env.readCommitted<{ next_fire_at: Date }>(
        "SELECT next_fire_at FROM project_subscriptions WHERE id = $1",
        [f.schedule.id],
      );
      expect(row?.next_fire_at).toEqual(f.schedule.nextFireAt);
    } finally {
      await keeper.query(`DROP TRIGGER ${fn} ON project_subscriptions; DROP FUNCTION ${fn}()`);
    }
    const retried = await tickSchedule(second.db, f.schedule.id, { now });
    expect(retried).toMatchObject({ duplicate: false, conflict: false });
  });

  it("ScheduleOverlap: different nominal deliveries serialize skip before materialization", async () => {
    const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
    const f = await scheduleFixture();
    const a = await tickSchedule(seed.db, f.schedule.id, { now: new Date("2030-01-07T09:00:00Z") });
    const b = await tickSchedule(seed.db, f.schedule.id, { now: new Date("2030-01-14T09:00:00Z") });
    if (!a || "refused" in a || !a.deliveryId || !b || "refused" in b || !b.deliveryId)
      throw new Error("Missing scheduled deliveries");
    const gate = await installTriggerGate(
      keeper,
      "tasks",
      "INSERT",
      `NEW.inbox_delivery_id = '${a.deliveryId}'`,
    );
    await gate.close();
    const winner = processIntegrationDelivery(first.db, a.deliveryId);
    const observed = Promise.allSettled([winner]);
    let loser: Promise<void> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: winner })).toContain(keeper.pid);
      loser = processIntegrationDelivery(second.db, b.deliveryId);
      const both = Promise.allSettled([winner, loser]);
      expect(await env.waitUntilBlocked(second, { operation: loser })).toContain(first.pid);
      const [blocked] = await env.readCommitted<{ query: string }>(
        "SELECT query FROM pg_stat_activity WHERE pid = $1",
        [second.pid],
      );
      expect(blocked?.query).toContain("project_subscriptions");
      await gate.open();
      expect((await both).map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
      const rows = await env.readCommitted<{ decision: string; reason: string | null }>(
        "SELECT decision, reason FROM integration_inbox_deliveries WHERE id IN ($1, $2)",
        [a.deliveryId, b.deliveryId],
      );
      expect(rows.map((row) => row.decision).sort()).toEqual(["created", "refused"]);
      expect(rows.find((row) => row.decision === "refused")?.reason).toBe(
        "skipped: prior run open",
      );
      expect(
        await env.readCommitted(
          "SELECT id FROM tasks WHERE loop_revision_id IN (SELECT id FROM project_loop_revisions WHERE loop_id = $1)",
          [f.schedule.loopId],
        ),
      ).toHaveLength(1);
    } finally {
      await gate.open();
      await observed;
      if (loser) await loser;
      await gate.drop();
    }
  });

  it.each(["routing", "mailbox drain"])(
    "holds private source ownership through %s input insertion",
    async (mode) => {
      const f = await fixture(null, "fixture-conversation");
      await seed.db
        .update(tasks)
        .set({ loopRevisionId: f.revisionId })
        .where(eq(tasks.id, f.taskId));
      if (mode === "routing") await installLegacyTaskStatusPreset(seed.db, f.taskId, "running");
      const key = randomUUID();
      const scope = scopedKey(f.identity, "conversation", "thread");
      const destination = { connectionKey: f.identity.connectionKey, conversation: key };
      const [channel] = await seed.db
        .insert(taskChannels)
        .values({
          taskId: f.taskId,
          provider: "fixture-conversation",
          kind: "thread",
          coordinates: destination,
          logicalKey: channelLogicalKey({
            provider: "fixture-conversation",
            kind: "thread",
            destination,
            result: true,
            triggerOrigin: true,
          }),
          privacy: "private",
          ownerUserId: f.userId,
        })
        .returning();
      if (!channel) throw new Error("Missing private source channel");
      await seed.db.insert(taskSubscriptions).values({
        accountId: f.accountId,
        projectId: f.projectId,
        taskId: f.taskId,
        loopId: f.loopId,
        loopRevisionId: f.revisionId,
        purpose: "continuation",
        followupRow: "replies",
        keyScope: scope,
        key,
        channelId: channel.id,
        acceptance: { eventTypes: ["fresh"] },
      });
      const occurrence = () => {
        const value = f.occurrence();
        return {
          ...value,
          conversationKey: key,
          routingKeys: [{ scope, key }],
          envelope: {
            ...value.envelope,
            actor: { providerUserId: "owner", uncUserId: f.userId, machine: false, isBot: false },
          },
        };
      };
      const admitted = await seed.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, occurrence()),
      );
      if (!admitted.deliveryId) throw new Error("Missing source delivery");
      if (mode === "mailbox drain") {
        await processIntegrationDelivery(seed.db, admitted.deliveryId);
        await installLegacyTaskStatusPreset(seed.db, f.taskId, "running");
        await seed.db.transaction((tx) => armTaskInputMailbox(tx, f.taskId));
      }
      const gate = await installTriggerGate(
        keeper,
        "pending_agent_inputs",
        "INSERT",
        `NEW.integration_delivery_id = '${admitted.deliveryId}'`,
      );
      await gate.close();
      const delivering =
        mode === "routing"
          ? processIntegrationDelivery(first.db, admitted.deliveryId)
          : runMailboxJobPass(f.taskId, first.db);
      const observed = Promise.allSettled([delivering]);
      let changing: Promise<void> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: delivering })).toContain(keeper.pid);
        changing = second.db
          .update(taskChannels)
          .set({ ownerUserId: null })
          .where(eq(taskChannels.id, channel.id))
          .then(() => undefined);
        const both = Promise.allSettled([delivering, changing]);
        expect(await env.waitUntilBlocked(second, { operation: changing })).toContain(first.pid);
        const [blocked] = await env.readCommitted<{ query: string }>(
          "SELECT query FROM pg_stat_activity WHERE pid = $1",
          [second.pid],
        );
        expect(blocked?.query).toContain('update "task_channels"');
        await gate.open();
        expect((await both).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(
          await env.readCommitted(
            "SELECT id FROM pending_agent_inputs WHERE integration_delivery_id = $1",
            [admitted.deliveryId],
          ),
        ).toHaveLength(1);
        const later = await seed.db.transaction((tx) =>
          admitPreparedInboxOccurrence(tx, occurrence()),
        );
        if (!later.deliveryId) throw new Error("Missing later delivery");
        await processIntegrationDelivery(first.db, later.deliveryId);
        expect(
          await env.readCommitted(
            "SELECT decision, reason FROM integration_inbox_deliveries WHERE id = $1",
            [later.deliveryId],
          ),
        ).toEqual([{ decision: "ignored", reason: "context_only" }]);
        expect(
          await env.readCommitted(
            "SELECT id FROM pending_agent_inputs WHERE integration_delivery_id = $1",
            [later.deliveryId],
          ),
        ).toHaveLength(0);
      } finally {
        await gate.open();
        await Promise.allSettled([delivering, ...(changing ? [changing] : [])]);
        await observed;
        await gate.drop();
      }
    },
  );

  async function expectQuietExpiry(
    now: Date,
    deleted: number,
    table: "integration_inbox" | "integration_receipts" = "integration_inbox",
  ) {
    const { runTasklessExpiry } = await import("@/server/scheduler/taskless-expiry");
    const { instrumentPostgresPool } = await import("../helpers/postgres");
    const recorder = instrumentPostgresPool(second.db.$client);
    try {
      recorder.start();
      await expect(runTasklessExpiry(second.db, { now, tables: [table] })).resolves.toMatchObject({
        deleted,
      });
      expect(recorder.queries.length).toBeGreaterThan(0);
      expect(recorder.queries.filter((query) => query.errorCode)).toEqual([]);
    } finally {
      recorder.restore();
    }
  }

  async function ageExpiryInbox(inboxId: string, now: Date) {
    await seed.query("UPDATE integration_inbox SET created_at = $2 WHERE id = $1", [
      inboxId,
      new Date(now.getTime() - 25 * 3600_000),
    ]);
  }

  async function withExpiryRowLock(lockSql: string, id: string, action: () => Promise<void>) {
    await first.query("BEGIN");
    try {
      expect(await first.query(lockSql, [id])).toHaveLength(1);
      await second.query("SET statement_timeout = '5s'");
      await action();
    } finally {
      await Promise.all([first.query("ROLLBACK"), second.query("RESET statement_timeout")]);
    }
  }

  it("skips a worker-locked taskless routing delivery and still expires the next inbox", async () => {
    const f = await fixture();
    const earlier = await seed.db.transaction((tx) =>
      admitPreparedInboxOccurrence(tx, f.occurrence()),
    );
    const later = await seed.db.transaction((tx) =>
      admitPreparedInboxOccurrence(tx, f.occurrence()),
    );
    const now = new Date();
    await seed.query("UPDATE integration_inbox SET created_at = $2 WHERE id = $1", [
      earlier.inboxId,
      new Date(now.getTime() - 25 * 3600_000),
    ]);
    await seed.query("UPDATE integration_inbox SET created_at = $2 WHERE id = $1", [
      later.inboxId,
      new Date(now.getTime() - 24 * 3600_000),
    ]);
    if (!earlier.deliveryId) throw new Error("Missing expiry delivery");
    await withExpiryRowLock(
      "SELECT id FROM integration_inbox_deliveries WHERE id = $1 FOR UPDATE",
      earlier.deliveryId,
      async () => {
        await expectQuietExpiry(now, 1);
        expect(
          await env.readCommitted("SELECT id FROM integration_inbox WHERE id = $1", [
            earlier.inboxId,
          ]),
        ).toEqual([{ id: earlier.inboxId }]);
        expect(
          await env.readCommitted("SELECT id FROM integration_inbox WHERE id = $1", [
            later.inboxId,
          ]),
        ).toEqual([]);
      },
    );
    await expectQuietExpiry(now, 1);
    expect(
      await env.readCommitted("SELECT decision, reason FROM integration_receipts WHERE id = $1", [
        earlier.receiptId,
      ]),
    ).toEqual([{ decision: "refused", reason: "expired" }]);
  });

  it("defers a taskless inbox while CI holds the head and rearms its delivery", async () => {
    const s = await scaffoldTask(seed.db, { withWorker: false });
    await seedVerifiedCi(seed.db, s.taskId, { headSha: "a".repeat(40), ci_build: "failure" });
    const { deliveryId, headId } = await seedCiOutcomeDelivery(seed.db, s);
    const now = new Date();
    await seed.query(
      `UPDATE integration_inbox SET created_at = $2 WHERE id =
        (SELECT inbox_id FROM integration_inbox_deliveries WHERE id = $1)`,
      [deliveryId, new Date(now.getTime() - 25 * 3600_000)],
    );
    await seed.db
      .update(integrationInboxDeliveries)
      .set({ retryLastError: "deferred:ci_inventory_pending" })
      .where(eq(integrationInboxDeliveries.id, deliveryId));
    const beforeDeadlocks = await deadlockCount(env, [first, second]);
    const headLocked = barrier();
    const rearm = barrier();
    await second.query("SET statement_timeout = '5s'");
    const settling = first.db.transaction(async (tx) => {
      await tx
        .select({ id: forgeCiHeadStates.id })
        .from(forgeCiHeadStates)
        .where(eq(forgeCiHeadStates.id, headId))
        .for("update");
      headLocked.release();
      await rearm.wait;
      // CI settlement resumes the inventory-deferred delivery under the head lock.
      const resumed = await tx
        .update(integrationInboxDeliveries)
        .set({ dueAt: dbNow(), retryLastError: null })
        .where(
          and(
            eq(integrationInboxDeliveries.id, deliveryId),
            eq(integrationInboxDeliveries.retryLastError, "deferred:ci_inventory_pending"),
          ),
        )
        .returning({ id: integrationInboxDeliveries.id });
      expect(resumed).toEqual([{ id: deliveryId }]);
    });
    try {
      await Promise.race([headLocked.wait, settling]);
      await expectQuietExpiry(now, 0);
    } finally {
      rearm.release();
      await Promise.all([settling, second.query("RESET statement_timeout")]);
    }
    expect(
      await env.readCommitted(
        "SELECT status, retry_last_error FROM integration_inbox_deliveries WHERE id = $1",
        [deliveryId],
      ),
    ).toEqual([{ status: "pending", retry_last_error: null }]);
    await expectQuietExpiry(now, 1);
    expect(
      await env.readCommitted(
        "SELECT outcome_delivery_id FROM forge_ci_head_states WHERE id = $1",
        [headId],
      ),
    ).toEqual([{ outcome_delivery_id: null }]);
    expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
  });

  it("defers taskless inbox expiry while its unmirrored task is held, then expires after deletion", async () => {
    const f = await fixture();
    const event = await seed.db.transaction((tx) =>
      admitPreparedInboxOccurrence(tx, f.occurrence()),
    );
    const now = new Date();
    if (!event.inboxId || !event.deliveryId) throw new Error("Missing expiry inbox");
    await ageExpiryInbox(event.inboxId, now);
    await seed.query("UPDATE integration_inbox_deliveries SET task_id = $1 WHERE id = $2", [
      f.taskId,
      event.deliveryId,
    ]);
    const inboxOwner = () =>
      env.readCommitted("SELECT task_id FROM integration_inbox WHERE id = $1", [event.inboxId]);
    await withExpiryRowLock("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", f.taskId, async () => {
      await expectQuietExpiry(now, 0);
      expect(await inboxOwner()).toEqual([{ task_id: null }]);
    });
    await seed.query("DELETE FROM tasks WHERE id = $1", [f.taskId]);
    await expectQuietExpiry(now, 1);
    expect(await inboxOwner()).toEqual([]);
  });

  it.each(["decision root", "decision member", "identity member"] as const)(
    "defers taskless inbox expiry when its %s is held",
    async (held) => {
      const f = await fixture();
      const root = await seed.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, f.occurrence()),
      );
      const member = await seed.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, f.occurrence()),
      );
      if (!root.deliveryId || !member.deliveryId) throw new Error("Missing expiry cohort");
      const now = new Date();
      const victim = held === "decision root" ? member : root;
      const lockedId = held === "decision root" ? root.deliveryId : member.deliveryId;
      if (!victim.inboxId) throw new Error("Missing expiry inbox");
      await ageExpiryInbox(victim.inboxId, now);

      if (held === "identity member") {
        await seed.db
          .update(integrationInboxDeliveries)
          .set({
            identityKey: root.deliveryId,
            identityGeneration: 1,
            identityExpiresAt: now,
            identityHoldActive: true,
            status: "awaiting_identity",
          })
          .where(eq(integrationInboxDeliveries.id, root.deliveryId));
        await seed.db
          .update(integrationInboxDeliveries)
          .set({
            identityKey: root.deliveryId,
            identityGroupId: root.deliveryId,
            identityGeneration: 1,
            identityExpiresAt: now,
            identityHoldActive: true,
            status: "awaiting_identity",
          })
          .where(eq(integrationInboxDeliveries.id, member.deliveryId));
      } else {
        const { initialDecisionGroup } =
          await import("@/server/integrations/routing/decision-group-state");
        const policy = DEFAULT_DECISION_GROUP_POLICY;
        await seed.db
          .update(integrationInboxDeliveries)
          .set({
            status: "awaiting_decision",
            decisionKey: root.deliveryId,
            decisionGeneration: 1,
            decisionSequence: 1,
            decisionPolicy: policy,
            decisionState: { ...initialDecisionGroup(policy), nextSequence: 3 },
          })
          .where(eq(integrationInboxDeliveries.id, root.deliveryId));
        await seed.db
          .update(integrationInboxDeliveries)
          .set({
            status: "awaiting_decision",
            decisionKey: root.deliveryId,
            decisionGroupId: root.deliveryId,
            decisionGeneration: 1,
            decisionSequence: 2,
          })
          .where(eq(integrationInboxDeliveries.id, member.deliveryId));
      }

      const cohort = () =>
        env.readCommitted(
          "SELECT * FROM integration_inbox_deliveries WHERE id IN ($1, $2) ORDER BY id",
          [root.deliveryId, member.deliveryId],
        );
      const before = await cohort();
      await withExpiryRowLock(
        "SELECT id FROM integration_inbox_deliveries WHERE id = $1 FOR UPDATE",
        lockedId,
        async () => {
          await expectQuietExpiry(now, 0);
          expect(await cohort()).toEqual(before);
        },
      );
      await expectQuietExpiry(now, 1);
      const receipts = await env.readCommitted<{
        id: string;
        decision: string | null;
        reason: string | null;
      }>("SELECT id, decision, reason FROM integration_receipts WHERE id IN ($1, $2)", [
        root.receiptId,
        member.receiptId,
      ]);
      expect(receipts).toHaveLength(2);
      expect(receipts.find((receipt) => receipt.id === victim.receiptId)).toMatchObject({
        decision: "refused",
        reason: "expired",
      });
      const sibling = victim === root ? member : root;
      expect(receipts.find((receipt) => receipt.id === sibling.receiptId)).toMatchObject(
        victim === root
          ? { decision: "refused", reason: "expired" }
          : { decision: null, reason: null },
      );
    },
  );

  it("carries receipt expiry past a full pinned poll budget, and revisits pins after wrap", async () => {
    const { createTasklessExpiryJob } = await import("@/server/scheduler/taskless-expiry");
    const { accountId } = await fixture();
    const connectionKey = randomUUID();
    // Other registry entries remain outside this clock's age range.
    const now = new Date("1970-01-02T00:00:00Z");
    const pinnedAt = new Date("1970-01-01T00:15:00Z");
    const readyAt = new Date("1970-01-01T00:30:00Z");
    await seed.query(
      `WITH ids AS (
        SELECT 'pin-' || n AS occurrence,
          md5($2 || ':receipt:' || n)::uuid AS receipt_id,
          md5($2 || ':inbox:' || n)::uuid AS inbox_id
        FROM generate_series(1, 2500) n
      ), receipts AS (
        INSERT INTO integration_receipts
          (id, account_id, provider, connection_key, occurrence_id, payload_hash, created_at)
        SELECT receipt_id, $1, 'fixture', $2, occurrence, repeat('0', 64), $3 FROM ids
      ), inboxes AS (
        INSERT INTO integration_inbox
          (id, account_id, provider, connection_key, occurrence_id, payload_hash, event_class,
           event_type, actor, envelope, payload, access_target, received_at)
        SELECT inbox_id, $1, 'fixture', $2, occurrence, repeat('0', 64), 'fresh',
          'fresh', '{}', '{}', '{}', '{}', now() FROM ids
      )
      INSERT INTO integration_inbox_deliveries (account_id, inbox_id, receipt_id)
      SELECT $1, inbox_id, receipt_id FROM ids`,
      [accountId, connectionKey, pinnedAt],
    );
    const [ready] = await seed.db
      .insert(integrationReceipts)
      .values({
        provider: "fixture",
        connectionKey,
        accountId,
        occurrenceId: "ready",
        payloadHash: "0".repeat(64),
        createdAt: readyAt,
      })
      .returning({ id: integrationReceipts.id });
    if (!ready) throw new Error("receipt fixture missing");

    const job = createTasklessExpiryJob(second.db, { includePlanCatalog: true });
    const poll = async () => {
      job.onScheduledPoll?.();
      let batches = 0;
      for (;;) {
        const [item] = await job.claim(second.db, { now, limit: 1 });
        if (!item) return batches;
        expect(++batches).toBeLessThanOrEqual(5);
        expect(item.table.table).toBe(integrationReceipts);
        await job.run(item);
      }
    };
    const exists = async (id: string) =>
      (await env.readCommitted("SELECT id FROM integration_receipts WHERE id = $1", [id])).length >
      0;
    const count = async () =>
      (
        await env.readCommitted<{ count: number }>(
          "SELECT count(*)::int AS count FROM integration_receipts WHERE account_id = $1 AND connection_key = $2",
          [accountId, connectionKey],
        )
      )[0]?.count;
    try {
      expect(await poll()).toBe(5);
      expect(await exists(ready.id)).toBe(true);
      expect(await count()).toBe(2501);
      expect(await poll()).toBe(1);
      expect(await exists(ready.id)).toBe(false);
      expect(await count()).toBe(2500);

      await seed.query(
        "DELETE FROM integration_inbox WHERE account_id = $1 AND connection_key = $2 AND occurrence_id = 'pin-1'",
        [accountId, connectionKey],
      );
      expect(await poll()).toBe(5);
      expect(await count()).toBe(2499);
    } finally {
      await seed.query(
        "DELETE FROM integration_inbox WHERE account_id = $1 AND connection_key = $2",
        [accountId, connectionKey],
      );
      await seed.query(
        "DELETE FROM integration_receipts WHERE account_id = $1 AND connection_key = $2",
        [accountId, connectionKey],
      );
    }
  });

  it("INB-05-SameOccurrence: concurrent identical admissions share one receipt, inbox and delivery", async () => {
    const f = await fixture();
    const input = f.occurrence();
    const gate = await installTriggerGate(
      keeper,
      "integration_receipts",
      "INSERT",
      `NEW.occurrence_id = '${input.occurrenceId}'`,
    );
    await gate.close();
    const winner = first.db.transaction((tx) => admitPreparedInboxOccurrence(tx, input));
    const observed = Promise.allSettled([winner]);
    let loser: Promise<AdmissionResult> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: winner })).toContain(keeper.pid);
      loser = second.db.transaction((tx) => admitPreparedInboxOccurrence(tx, input));
      const both = Promise.allSettled([winner, loser]);
      expect(await env.waitUntilBlocked(second, { operation: loser })).toContain(first.pid);
      const [blocked] = await env.readCommitted<{ query: string }>(
        "SELECT query FROM pg_stat_activity WHERE pid = $1",
        [second.pid],
      );
      expect(blocked?.query).toContain("pg_advisory_xact_lock");
      expect(
        await env.readCommitted("SELECT id FROM integration_receipts WHERE occurrence_id = $1", [
          input.occurrenceId,
        ]),
      ).toEqual([]);
      await gate.open();
      expect((await both).map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
      const [a, b] = await Promise.all([winner, loser]);
      expect(a).toMatchObject({ duplicate: false, conflict: false });
      expect(b).toMatchObject({
        duplicate: true,
        conflict: false,
        receiptId: a.receiptId,
        inboxId: a.inboxId,
        deliveryId: a.deliveryId,
      });
      expect(
        await env.readCommitted<{ receipts: number; inboxes: number; deliveries: number }>(
          `SELECT
           (SELECT count(*)::int FROM integration_receipts WHERE account_id = $1) AS receipts,
           (SELECT count(*)::int FROM integration_inbox WHERE account_id = $1) AS inboxes,
           (SELECT count(*)::int FROM integration_inbox_deliveries WHERE account_id = $1) AS deliveries`,
          [f.accountId],
        ),
      ).toEqual([{ receipts: 1, inboxes: 1, deliveries: 1 }]);
      if (!a.deliveryId) throw new Error("Admission did not create a delivery");
      await processIntegrationDelivery(first.db, a.deliveryId);
      const replay = await second.db.transaction((tx) => admitPreparedInboxOccurrence(tx, input));
      expect(replay).toMatchObject({
        duplicate: true,
        decision: "created",
        receiptId: a.receiptId,
      });
      expect(replay.taskId).toBeTruthy();
      const conflict = await second.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, { ...input, payloadHash: "different-payload-hash" }),
      );
      expect(conflict).toMatchObject({ conflict: true, duplicate: false, taskId: replay.taskId });
      expect(
        await env.readCommitted("SELECT id FROM tasks WHERE loop_revision_id = $1", [f.revisionId]),
      ).toEqual([{ id: replay.taskId }]);
    } finally {
      await gate.open();
      await Promise.allSettled([winner, ...(loser ? [loser] : [])]);
      await observed;
      await gate.drop();
    }
  });

  it.each([
    [100, false],
    [10000, false],
    [100, true],
    [10000, true],
  ] as const)("reached ordinary delivery history %i foreign=%s", async (size, foreign) => {
    const { deliveryHistory } = await import("../helpers/staged-repair-plans");
    const isolated = await createPostgresTestEnv({
      label: "delivery_history",
      schema: { kind: "app" },
    });
    try {
      const worker = await isolated.session("batch");
      const f = await fixture(null, "fixture", worker.db);
      const admitted = await worker.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, f.occurrence()),
      );
      if (!admitted.deliveryId) throw new Error("Missing admission");
      await deliveryHistory(
        worker,
        createIntegrationDeliveryJob,
        f.accountId,
        admitted.deliveryId,
        size,
        foreign,
      );
    } finally {
      await flushBackgroundWork();
      await isolated.destroy();
    }
  });

  it("INB-05-DeliveryClaim: competing delivery claims skip the leased row and create one task", async () => {
    const f = await fixture();
    const admitted = await seed.db.transaction((tx) =>
      admitPreparedInboxOccurrence(tx, f.occurrence()),
    );
    if (!admitted.deliveryId) throw new Error("Admission did not create a delivery");
    const condition = `NEW.id = '${admitted.deliveryId}' AND OLD.claim_token IS NULL AND NEW.claim_token IS NOT NULL`;
    const gate = await installTriggerGate(
      keeper,
      "integration_inbox_deliveries",
      "UPDATE",
      condition,
    );
    const attempts = await installAttemptCounter(
      keeper,
      "integration_inbox_deliveries",
      "UPDATE",
      condition,
    );
    await gate.close();
    firstQueries.length = 0;
    const winner = processIntegrationDelivery(first.db, admitted.deliveryId);
    const observed = Promise.allSettled([winner]);
    let loser: Promise<void> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: winner })).toContain(keeper.pid);
      // The timeout is a failure bound, not evidence of blocking. SKIP LOCKED
      // must complete while the winning claim is parked at the row trigger.
      await second.query("SET statement_timeout = '5s'");
      loser = processIntegrationDelivery(second.db, admitted.deliveryId);
      const both = Promise.allSettled([winner, loser]);
      await loser;
      await env.assertNotBlocked(second);
      expect(await attempts.count()).toBe(1);
      expect(
        await env.readCommitted("SELECT id FROM tasks WHERE loop_revision_id = $1", [f.revisionId]),
      ).toEqual([]);
      await gate.open();
      expect((await both).map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
      const settled = await env.readCommitted<{
        status: string;
        decision: string;
        task_id: string;
      }>("SELECT status, decision, task_id FROM integration_inbox_deliveries WHERE id = $1", [
        admitted.deliveryId,
      ]);
      expect(settled).toHaveLength(1);
      expect(settled[0]?.status).toBe("settled");
      expect(settled[0]?.decision).toBe("created");
      // Scalar creation needs no canonical Forge lookup transaction between
      // planning the loop revision and applying it.
      const planRead = firstQueries.findIndex((q) => /from "project_loop_revisions"/i.test(q));
      expect(planRead).toBeGreaterThan(0);
      expect(
        firstQueries
          .slice(planRead)
          .some((q, i, queries) => /^begin/i.test(q) && /^commit/i.test(queries[i + 1] ?? "")),
      ).toBe(false);
      expect(settled[0]?.task_id).toBeTruthy();
      expect(
        await env.readCommitted("SELECT id FROM tasks WHERE loop_revision_id = $1", [f.revisionId]),
      ).toEqual([{ id: settled[0]?.task_id }]);
      expect(await attempts.count()).toBe(1);
    } finally {
      await gate.open();
      await Promise.allSettled([winner, ...(loser ? [loser] : [])]);
      await observed;
      await second.query("SET statement_timeout = 0");
      await gate.drop();
      await attempts.drop();
    }
  });

  for (const mode of ["business dedupe", "first conversation"] as const) {
    const step = mode === "business dedupe" ? "SameDedupe" : "FirstConversation";
    it(`INB-05-${step}: concurrent ${mode} occurrences converge on one task under the key lock`, async () => {
      const f = await fixture(
        mode === "business dedupe" ? "{payload.fingerprint}" : null,
        mode === "business dedupe" ? "fixture" : "fixture-conversation",
      );
      const key = randomUUID();
      const scope =
        mode === "business dedupe"
          ? `loop:${f.loopId}`
          : scopedKey(
              { ...f.identity, provider: "fixture-conversation" },
              "conversation",
              "thread",
            );
      const inputs = [f.occurrence(), f.occurrence()].map((input) => ({
        ...input,
        ...(mode === "business dedupe"
          ? { payload: { message: "alert", fingerprint: key } }
          : { conversationKey: key, routingKeys: [{ scope, key }] }),
      }));
      const admissions = [];
      for (const input of inputs)
        admissions.push(await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, input)));
      const [a, b] = admissions;
      if (!a?.deliveryId || !b?.deliveryId) throw new Error("Admissions did not create deliveries");
      const gate = await installTriggerGate(
        keeper,
        "tasks",
        "INSERT",
        `NEW.inbox_delivery_id = '${a.deliveryId}'`,
      );
      await gate.close();
      const winner = processIntegrationDelivery(first.db, a.deliveryId);
      const observed = Promise.allSettled([winner]);
      let loser: Promise<void> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: winner })).toContain(keeper.pid);
        loser = processIntegrationDelivery(second.db, b.deliveryId);
        const both = Promise.allSettled([winner, loser]);
        expect(await env.waitUntilBlocked(second, { operation: loser })).toContain(first.pid);
        const [blocked] = await env.readCommitted<{ query: string }>(
          "SELECT query FROM pg_stat_activity WHERE pid = $1",
          [second.pid],
        );
        // The loser reaches creation without a committed holder. It must wait
        // on the key, not merely on the later project task-number allocation.
        expect(blocked?.query).toContain("pg_advisory_xact_lock");
        expect(
          await env.readCommitted("SELECT id FROM tasks WHERE loop_revision_id = $1", [
            f.revisionId,
          ]),
        ).toEqual([]);
        await gate.open();
        expect((await both).map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
        const deliveries = await env.readCommitted<{
          decision: string;
          reason: string | null;
          task_id: string;
        }>(
          "SELECT decision, reason, task_id FROM integration_inbox_deliveries WHERE id IN ($1, $2) ORDER BY id",
          [a.deliveryId, b.deliveryId],
        );
        expect(deliveries.map((row) => row.decision).sort()).toEqual(["created", "followup"]);
        expect(deliveries.find((row) => row.decision === "followup")?.reason).toBeNull();
        expect(
          await env.readCommitted("SELECT task_id FROM task_input_mailbox WHERE delivery_id = $1", [
            b.deliveryId,
          ]),
        ).toEqual([{ task_id: deliveries[0]?.task_id }]);
        expect(deliveries[0]?.task_id).toBeTruthy();
        expect(deliveries[0]?.task_id).toBe(deliveries[1]?.task_id);
        expect(
          await env.readCommitted("SELECT id FROM tasks WHERE loop_revision_id = $1", [
            f.revisionId,
          ]),
        ).toEqual([{ id: deliveries[0]?.task_id }]);
        expect(
          await env.readCommitted(
            "SELECT task_id, purpose FROM task_subscriptions WHERE key_scope = $1 AND key = $2 AND status = 'open'",
            [
              mode === "business dedupe"
                ? scope
                : scopedKey(
                    { ...f.identity, provider: "fixture-conversation" },
                    "conversation",
                    "thread",
                  ),
              key,
            ],
          ),
        ).toEqual([
          {
            task_id: deliveries[0]?.task_id,
            purpose: mode === "business dedupe" ? "dedupe" : "continuation",
          },
        ]);
        if (mode === "first conversation")
          expect(
            await env.readCommitted("SELECT task_id FROM task_channels WHERE task_id = $1", [
              deliveries[0]?.task_id ?? null,
            ]),
          ).toEqual([{ task_id: deliveries[0]?.task_id }]);
        expect(
          await env.readCommitted("SELECT task_id FROM integration_receipts WHERE id IN ($1, $2)", [
            a.receiptId,
            b.receiptId,
          ]),
        ).toEqual([{ task_id: deliveries[0]?.task_id }, { task_id: deliveries[0]?.task_id }]);
      } finally {
        await gate.open();
        await Promise.allSettled([winner, ...(loser ? [loser] : [])]);
        await observed;
        await gate.drop();
      }
    });
  }

  type Owner = Awaited<ReturnType<typeof runningOwner>>;
  async function runningOwner(afterClose: "reopen" | "stop" = "reopen") {
    const f = await fixture("race-key");
    await seedVerifiedGitCoordinator(seed.db, f);
    await installLegacyTaskStatusPreset(seed.db, f.taskId, "running");
    await connectTestRuntime(seed.db, f.runtimeId);
    await seed.db
      .update(tasks)
      .set({
        runtimeId: f.runtimeId,
        loopRevisionId: f.revisionId,
        integrationDedupeKey: "race-key",
      })
      .where(eq(tasks.id, f.taskId));
    await seed.db
      .update(agents)
      .set({ runtimeId: f.runtimeId })
      .where(eq(agents.id, f.coordinator.id));
    await seed.db
      .update(projectLoopRevisions)
      .set({
        config: {
          ...f.config,
          afterClose: { mode: afterClose, ttlDays: afterClose === "reopen" ? 7 : 0 },
        },
      })
      .where(eq(projectLoopRevisions.id, f.revisionId));
    for (const purpose of ["dedupe", "continuation"] as const)
      await seed.db.insert(taskSubscriptions).values({
        accountId: f.accountId,
        projectId: f.projectId,
        taskId: f.taskId,
        loopId: f.loopId,
        loopRevisionId: f.revisionId,
        triggerProvider: "fixture",
        triggerConnectionKey: f.identity.connectionKey,
        triggerEventTypes: ["fresh"],
        purpose,
        followupRow: "repeats",
        keyScope: purpose === "dedupe" ? `loop:${f.loopId}` : `dedupe:loop:${f.loopId}`,
        key: "race-key",
        acceptance: { eventTypes: ["fresh"] },
      });
    return f;
  }
  function closeOwner(db: AppDb, f: Owner) {
    return runGuardedTerminalCommand(db, {
      taskId: f.taskId,
      commandId: randomUUID(),
      ingress: "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: {
        type: "close",
        fromPhase: "execute",
        closure: { outcome: "success", cause: "user" },
      },
    });
  }
  async function finishDisposition(f: Owner) {
    await confirmTestAgentDataRemoval(seed.db, f.runtimeId, f.coordinator.id);
  }
  async function admitOwner(f: Owner) {
    const a = await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, f.occurrence()));
    if (!a.deliveryId) throw new Error("Missing delivery");
    return { ...a, deliveryId: a.deliveryId };
  }
  async function retryDelivery(deliveryId: string) {
    await seed.db
      .update(integrationInboxDeliveries)
      .set({ dueAt: new Date(0), retryNotBefore: new Date(0) })
      .where(eq(integrationInboxDeliveries.id, deliveryId));
    await processIntegrationDelivery(second.db, deliveryId);
  }
  async function expectSameReopenedOwner(f: Owner, deliveryId: string) {
    expect(
      await env.readCommitted("SELECT phase, cycle FROM task_states WHERE task_id = $1", [
        f.taskId,
      ]),
    ).toEqual([{ phase: "execute", cycle: 2 }]);
    expect(
      await env.readCommitted("SELECT id FROM tasks WHERE loop_revision_id = $1", [f.revisionId]),
    ).toEqual([{ id: f.taskId }]);
    expect(
      await env.readCommitted(
        "SELECT status, decision, task_id FROM integration_inbox_deliveries WHERE id = $1",
        [deliveryId],
      ),
    ).toEqual([{ status: "settled", decision: "followup", task_id: f.taskId }]);
    expect(
      await env.readCommitted(
        "SELECT task_id FROM pending_agent_inputs WHERE integration_delivery_id = $1",
        [deliveryId],
      ),
    ).toEqual([{ task_id: f.taskId }]);
    expect(
      await env.readCommitted("SELECT id FROM task_input_mailbox WHERE delivery_id = $1", [
        deliveryId,
      ]),
    ).toEqual([]);
    expect(
      await env.readCommitted(
        "SELECT id FROM events WHERE task_id = $1 AND event_type = 'TaskReopened'",
        [f.taskId],
      ),
    ).toHaveLength(1);
  }

  it("LifecyclePolicyBusy: delivery-owned reopen survives persisted backoff and a replacement worker", async () => {
    const f = await runningOwner();
    await closeOwner(seed.db, f);
    await finishDisposition(f);
    const admitted = await admitOwner(f);
    const beforeDeadlocks = await deadlockCount(env, [first, second]);
    const held = Promise.withResolvers<boolean>();
    const release = Promise.withResolvers<boolean>();
    const locking = keeper.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM project_loops WHERE id = ${f.loopId} FOR NO KEY UPDATE`);
      held.resolve(true);
      await release.promise;
    });
    const lockObserved = Promise.allSettled([locking]);
    await held.promise;
    try {
      await processIntegrationDelivery(first.db, admitted.deliveryId);
      await assertSessionConnectionFree(first);
      const [pending] = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, admitted.deliveryId));
      expect(pending).toMatchObject({
        status: "pending",
        decision: null,
        retryAttempts: 1,
        claimToken: null,
      });
      expect(pending?.retryNotBefore).toBeInstanceOf(Date);
      expect(pending?.dueAt).toBeInstanceOf(Date);
      expect(
        await env.readCommitted("SELECT phase, cycle FROM task_states WHERE task_id = $1", [
          f.taskId,
        ]),
      ).toEqual([{ phase: "closed", cycle: 1 }]);
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id = $1 AND event_type = 'TaskReopened'",
          [f.taskId],
        ),
      ).toHaveLength(0);
      const replacement = await env.session("replacement durable delivery worker");
      // A new worker starts from the stored row, and cannot bypass its backoff.
      await processIntegrationDelivery(replacement.db, admitted.deliveryId);
      expect(
        (
          await seed.db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, admitted.deliveryId))
        )[0]?.retryAttempts,
      ).toBe(1);
      release.resolve(true);
      await locking;
      await seed.db
        .update(integrationInboxDeliveries)
        .set({ dueAt: new Date(0), retryNotBefore: new Date(0) })
        .where(eq(integrationInboxDeliveries.id, admitted.deliveryId));
      await processIntegrationDelivery(replacement.db, admitted.deliveryId);
      await expectSameReopenedOwner(f, admitted.deliveryId);
      const claims = await seed.db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.taskId, f.taskId));
      expect(claims.filter((claim) => claim.status === "open")).toHaveLength(2);
      expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
    } finally {
      release.resolve(true);
      await lockObserved;
    }
  });

  for (const afterClose of ["reopen", "stop"] as const) {
    for (const order of ["input first", "close first"] as const) {
      it(`INB-05-${afterClose === "reopen" ? "CloseInput" : "CloseRepeat"}: ${order} serializes close against same-cycle input with afterClose=${afterClose}`, async () => {
        const f = await runningOwner(afterClose);
        const a = await admitOwner(f);
        const inputFirst = order === "input first";
        const gate = inputFirst
          ? await installTriggerGate(
              keeper,
              "pending_agent_inputs",
              "INSERT",
              `NEW.integration_delivery_id = '${a.deliveryId}'`,
            )
          : await installTriggerGate(
              keeper,
              "task_states",
              "UPDATE",
              `NEW.task_id = '${f.taskId}' AND NEW.phase = 'closed'`,
            );
        await gate.close();
        const lead = inputFirst
          ? processIntegrationDelivery(first.db, a.deliveryId)
          : closeOwner(first.db, f);
        const observed = Promise.allSettled([lead]);
        let trail: Promise<void> | Promise<Awaited<ReturnType<typeof closeOwner>>> | undefined;
        try {
          expect(await env.waitUntilBlocked(first, { operation: lead })).toContain(keeper.pid);
          trail = inputFirst
            ? closeOwner(second.db, f)
            : processIntegrationDelivery(second.db, a.deliveryId);
          const both = Promise.allSettled([lead, trail]);
          expect(await env.waitUntilBlocked(second, { operation: trail })).toContain(first.pid);
          await gate.open();
          expect((await both).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
          if (inputFirst) {
            expect(
              await env.readCommitted(
                "SELECT status, decision, pending_input_id FROM integration_inbox_deliveries WHERE id = $1",
                [a.deliveryId],
              ),
            ).toEqual([{ status: "pending", decision: null, pending_input_id: null }]);
            expect(
              await env.readCommitted(
                "SELECT id FROM pending_agent_inputs WHERE integration_delivery_id = $1",
                [a.deliveryId],
              ),
            ).toEqual([]);
          }
          await finishDisposition(f);
          await retryDelivery(a.deliveryId);
          if (afterClose === "reopen") {
            await expectSameReopenedOwner(f, a.deliveryId);
            await processIntegrationDelivery(first.db, a.deliveryId);
            await expectSameReopenedOwner(f, a.deliveryId);
          } else {
            const [created] = await env.readCommitted<{ decision: string; task_id: string }>(
              "SELECT decision, task_id FROM integration_inbox_deliveries WHERE id = $1",
              [a.deliveryId],
            );
            expect(created?.decision).toBe("created");
            expect(created?.task_id).toBeTruthy();
            expect(created?.task_id).not.toBe(f.taskId);
            expect(
              await env.readCommitted("SELECT id FROM tasks WHERE loop_revision_id = $1", [
                f.revisionId,
              ]),
            ).toHaveLength(2);
            expect(
              await env.readCommitted("SELECT phase, cycle FROM task_states WHERE task_id = $1", [
                f.taskId,
              ]),
            ).toEqual([{ phase: "closed", cycle: 1 }]);
            expect(
              await env.readCommitted(
                "SELECT id FROM events WHERE task_id = $1 AND event_type = 'TaskReopened'",
                [f.taskId],
              ),
            ).toEqual([]);
            expect(
              await env.readCommitted(
                "SELECT id FROM pending_agent_inputs WHERE integration_delivery_id = $1",
                [a.deliveryId],
              ),
            ).toEqual([]);
          }
        } finally {
          await gate.open();
          await Promise.allSettled([lead, ...(trail ? [trail] : [])]);
          await observed;
          await gate.drop();
        }
      });
    }
  }

  it("INB-05-ReopenRace: concurrent repeats of a closed task reopen once and cannot create a new owner", async () => {
    const f = await runningOwner();
    await closeOwner(seed.db, f);
    await finishDisposition(f);
    const a = await admitOwner(f);
    const b = await admitOwner(f);
    const gate = await installTriggerGate(
      keeper,
      "task_states",
      "UPDATE",
      `NEW.task_id = '${f.taskId}' AND NEW.cycle = 2`,
    );
    await gate.close();
    const lead = processIntegrationDelivery(first.db, a.deliveryId);
    const observed = Promise.allSettled([lead]);
    let trail: Promise<void> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: lead })).toContain(keeper.pid);
      trail = processIntegrationDelivery(second.db, b.deliveryId);
      const both = Promise.allSettled([lead, trail]);
      expect(await env.waitUntilBlocked(second, { operation: trail })).toContain(first.pid);
      await gate.open();
      expect((await both).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      await retryDelivery(a.deliveryId);
      await retryDelivery(b.deliveryId);
      expect(
        await env.readCommitted("SELECT id FROM tasks WHERE loop_revision_id = $1", [f.revisionId]),
      ).toEqual([{ id: f.taskId }]);
      expect(
        await env.readCommitted(
          "SELECT decision, task_id FROM integration_inbox_deliveries WHERE id IN ($1,$2)",
          [a.deliveryId, b.deliveryId],
        ),
      ).toEqual([
        { decision: "followup", task_id: f.taskId },
        { decision: "followup", task_id: f.taskId },
      ]);
      expect(
        await env.readCommitted(
          "SELECT integration_delivery_id FROM pending_agent_inputs WHERE integration_delivery_id IN ($1,$2) ORDER BY integration_delivery_id",
          [a.deliveryId, b.deliveryId],
        ),
      ).toEqual([a.deliveryId, b.deliveryId].sort().map((id) => ({ integration_delivery_id: id })));
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id = $1 AND event_type = 'TaskReopened'",
          [f.taskId],
        ),
      ).toHaveLength(1);
    } finally {
      await gate.open();
      await Promise.allSettled([lead, ...(trail ? [trail] : [])]);
      await observed;
      await gate.drop();
    }
  });

  it("INB-05-RepeatCapRace: two repeats contend for a closed holder's final slot and reopen once", async () => {
    const f = await runningOwner();
    await seed.db
      .update(projectLoopRevisions)
      .set({
        config: {
          ...f.config,
          afterClose: { mode: "reopen", ttlDays: 7 },
          followups: { ...f.config.followups, repeats: { ...f.config.followups.repeats, max: 1 } },
        },
      })
      .where(eq(projectLoopRevisions.id, f.revisionId));
    await closeOwner(seed.db, f);
    await finishDisposition(f);
    const a = await admitOwner(f);
    const b = await admitOwner(f);
    const gate = await installTriggerGate(
      keeper,
      "task_states",
      "UPDATE",
      `NEW.task_id = '${f.taskId}' AND NEW.cycle = 2`,
    );
    await gate.close();
    const lead = processIntegrationDelivery(first.db, a.deliveryId);
    const observed = Promise.allSettled([lead]);
    let trail: Promise<void> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: lead })).toContain(keeper.pid);
      trail = processIntegrationDelivery(second.db, b.deliveryId);
      const both = Promise.allSettled([lead, trail]);
      expect(await env.waitUntilBlocked(second, { operation: trail })).toContain(first.pid);
      await gate.open();
      expect((await both).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      await retryDelivery(a.deliveryId);
      await retryDelivery(b.deliveryId);
      const settled = await env.readCommitted<{ id: string; decision: string; reason: string }>(
        "SELECT id, decision, reason FROM integration_inbox_deliveries WHERE id IN ($1,$2)",
        [a.deliveryId, b.deliveryId],
      );
      expect(settled.map((row) => [row.decision, row.reason]).sort()).toEqual([
        ["deduped", "max_repeats"],
        ["followup", null],
      ]);
      const winner = settled.find((row) => row.decision === "followup")?.id;
      expect(
        await env.readCommitted(
          "SELECT integration_delivery_id FROM pending_agent_inputs WHERE integration_delivery_id IN ($1,$2)",
          [a.deliveryId, b.deliveryId],
        ),
      ).toEqual([{ integration_delivery_id: winner }]);
      expect(
        await env.readCommitted("SELECT loop_repeat_count FROM tasks WHERE id = $1", [f.taskId]),
      ).toEqual([{ loop_repeat_count: 1 }]);
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id = $1 AND event_type = 'TaskReopened'",
          [f.taskId],
        ),
      ).toHaveLength(1);
    } finally {
      await gate.open();
      await Promise.allSettled([lead, ...(trail ? [trail] : [])]);
      await observed;
      await gate.drop();
    }
  });

  it.each(["writer-first", "reopen-first"] as const)(
    "INB-DocReopen: %s serializes acceptance-order document writes without deadlock",
    async (order) => {
      const f = await runningOwner();
      const doc = await createDocumentAsHuman(
        seed.db,
        { projectId: f.projectId, userId: f.userId },
        {
          placement: "task",
          taskId: f.taskId,
          title: "Concurrent reopen reference",
          kind: "general",
          body: "Pinned document content",
          rationale: "Canonical reopen lock proof",
        },
      );
      await closeOwner(seed.db, f);
      await finishDisposition(f);
      const incoming = f.occurrence();
      incoming.envelope = {
        ...incoming.envelope,
        text: `Reopen and read ${doc.wire}`,
        actor: {
          providerUserId: "mapped-human",
          uncUserId: f.userId,
          isBot: false,
          machine: false,
        },
      };
      const admitted = await seed.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, incoming),
      );
      if (!admitted.deliveryId) throw new Error("Missing document reopen delivery");
      const deliveryId = admitted.deliveryId;
      const beforeDeadlocks = await deadlockCount(env, [first, second]);
      const held = barrier();
      const mayCommit = barrier();
      const entered = barrier();
      const mayPrelock = barrier();
      const participants = await import("@/server/engine/reopen-participants");
      const prelock = participants.prelockReopenParticipants;
      const spy =
        order === "writer-first"
          ? vi
              .spyOn(participants, "prelockReopenParticipants")
              .mockImplementation(async (tx, input) => {
                entered.release();
                await mayPrelock.wait;
                await prelock(tx, input);
              })
          : undefined;
      const gate =
        order === "reopen-first"
          ? await installTriggerGate(
              keeper,
              "pending_agent_inputs",
              "INSERT",
              `NEW.integration_delivery_id = '${deliveryId}'`,
            )
          : undefined;
      await gate?.close();
      const reopened = processIntegrationDelivery(first.db, deliveryId);
      const observed = Promise.allSettled([reopened]);
      let writer: Promise<void> | undefined;
      const writtenAt = new Date(Date.now() + 1000);
      try {
        if (order === "writer-first") {
          await Promise.race([
            entered.wait,
            reopened.then(() => {
              throw new Error("Reopen did not enter its canonical participant prelock");
            }),
          ]);
        } else
          expect(await env.waitUntilBlocked(first, { operation: reopened })).toContain(keeper.pid);
        writer = second.db.transaction(async (tx) => {
          // Acceptance and reopen both own task NKU before document UPDATE.
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, f.taskId))
            .for("no key update");
          await tx
            .select({ id: documents.id })
            .from(documents)
            .where(eq(documents.id, doc.id))
            .for("update");
          await tx.update(documents).set({ updatedAt: writtenAt }).where(eq(documents.id, doc.id));
          await tx.update(tasks).set({ updatedAt: writtenAt }).where(eq(tasks.id, f.taskId));
          held.release();
          if (order === "writer-first") await mayCommit.wait;
        });
        const both = Promise.allSettled([reopened, writer]);
        if (order === "writer-first") {
          await held.wait;
          const prelockStart = firstQueries.length;
          mayPrelock.release();
          expect(await env.waitUntilBlocked(first, { operation: reopened })).toContain(second.pid);
          expect(
            firstQueries
              .slice(prelockStart)
              .some(
                (query) => query.includes('from "tasks"') && query.includes("for no key update"),
              ),
          ).toBe(true);
          mayCommit.release();
        } else {
          expect(await env.waitUntilBlocked(second, { operation: writer })).toContain(first.pid);
          await gate?.open();
        }
        expect((await both).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
        await expectSameReopenedOwner(f, deliveryId);
        const [pending] = await env.readCommitted<{
          payload: string;
          document_manifest: { ref: string }[];
        }>(
          "SELECT payload, document_manifest FROM pending_agent_inputs WHERE integration_delivery_id = $1",
          [deliveryId],
        );
        expect(pending?.document_manifest.map((entry) => entry.ref)).toContain(`${doc.wire}-1`);
        expect(pending?.payload).toContain(`Read ${doc.wire}-1`);
        expect(
          await env.readCommitted("SELECT updated_at FROM documents WHERE id = $1", [doc.id]),
        ).toEqual([{ updated_at: writtenAt }]);
        expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
      } finally {
        mayPrelock.release();
        mayCommit.release();
        await gate?.open();
        await Promise.allSettled([reopened, ...(writer ? [writer] : [])]);
        await observed;
        spy?.mockRestore();
        await gate?.drop();
      }
    },
  );

  it("INB-DocReopenUnion: canonical ownership precedes a later foreign document owner", async () => {
    const f = await runningOwner();
    const sourceId = `ffffffff-${randomUUID().slice(9)}`;
    await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: sourceId,
        projectId: f.projectId,
        number: f.taskNumber + 1,
        workflowId: f.workflowId,
        slug: `document-source-${randomUUID().slice(0, 12)}`,
        title: "Foreign document owner",
        content: "Owns the document cited by the canonical task.",
        createdBy: f.userId,
        deliveryCode: "not_required",
        resultRequirement: "optional",
      }),
      commandId: `document-source:${sourceId}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: f.projectId },
    });
    const doc = await createDocumentAsHuman(
      seed.db,
      { projectId: f.projectId, userId: f.userId },
      {
        placement: "task",
        taskId: sourceId,
        title: "Foreign task reference",
        kind: "general",
        body: "Pinned foreign document content.",
        rationale: "Prove one task union at the reopen seam.",
      },
    );
    await closeOwner(seed.db, f);
    await finishDisposition(f);
    const incoming = f.occurrence();
    incoming.envelope = {
      ...incoming.envelope,
      text: `Read ${doc.wire}`,
      actor: { providerUserId: "mapped-human", uncUserId: f.userId, isBot: false, machine: false },
    };
    const admitted = await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, incoming));
    if (!admitted.deliveryId) throw new Error("Missing union-order reopen delivery");
    expect(f.taskId < sourceId).toBe(true);
    const beforeDeadlocks = await deadlockCount(env, [first, keeper]);
    const probe = await env.session("foreign document task probe");
    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM tasks WHERE id = $1 FOR SHARE", [f.taskId]);
    const reopened = processIntegrationDelivery(first.db, admitted.deliveryId);
    const observed = Promise.allSettled([reopened]);
    try {
      expect(await env.waitUntilBlocked(first, { operation: reopened })).toContain(keeper.pid);
      // The canonical task belongs in the same sorted batch, not after the
      // foreign document owner's task. Nothing owns the later source yet.
      expect(
        await nowaitProbe(probe, "SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT", [
          sourceId,
        ]),
      ).toBe("acquired");
      await keeper.query("COMMIT");
      expect((await observed).map((result) => result.status)).toEqual(["fulfilled"]);
      await expectSameReopenedOwner(f, admitted.deliveryId);
      expect(await deadlockCount(env, [first, keeper])).toBe(beforeDeadlocks);
    } finally {
      await keeper.query("ROLLBACK").catch(() => undefined);
      await observed;
    }
  });

  it("INB-DocReopenRuntime: runtime-to-agent writers precede grant prelocks without deadlock", async () => {
    const f = await runningOwner();
    const doc = await createDocumentAsHuman(
      seed.db,
      { projectId: f.projectId, userId: f.userId },
      {
        placement: "task",
        taskId: f.taskId,
        title: "Agent-attributed reopen reference",
        kind: "general",
        body: "Pinned document",
        rationale: "Runtime authority lock proof",
      },
    );
    await seed.db
      .update(documents)
      .set({ createdByAgentId: f.coordinator.id })
      .where(eq(documents.id, doc.id));
    await closeOwner(seed.db, f);
    await finishDisposition(f);
    const incoming = f.occurrence();
    incoming.envelope = {
      ...incoming.envelope,
      text: `Read ${doc.wire}`,
      actor: { providerUserId: "mapped-human", uncUserId: f.userId, isBot: false, machine: false },
    };
    const admitted = await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, incoming));
    if (!admitted.deliveryId) throw new Error("Missing runtime document reopen delivery");
    const deliveryId = admitted.deliveryId;
    const beforeDeadlocks = await deadlockCount(env, [first, second]);
    const entered = barrier();
    const mayAdmit = barrier();
    const runtimeHeld = barrier();
    const mayLockAgent = barrier();
    const ownerDelivery = await import("@/server/integrations/routing/owner-delivery");
    const fence = ownerDelivery.fenceRoutingOwner;
    const provider = getIntegrationProvider("fixture");
    const originalProvider = { ...provider };
    const extraFence = {
      identity: {
        authorityKind: "fixture_api_key",
        projectId: f.projectId,
        lockOwner: "review-preparation",
      },
      acquire: vi.fn().mockResolvedValue(undefined),
    };
    const prelock = vi
      .fn<(tx: import("@/server/task-state/tx").Tx) => Promise<void>>()
      .mockResolvedValue(undefined);
    const prepare = vi.fn().mockResolvedValue({ fences: [extraFence], prelock });
    const { requestResultChangesInTransaction } = await import("@/server/engine/results/review");
    const { ResultReviewPreparationStaleError } =
      await import("@/server/engine/validation-cancellation-errors");
    const locks = await import("@/server/engine/results/review-locks");
    const reviewPrelock = vi.spyOn(locks, "prelockResultReviewTransaction");
    const ownerInput = vi
      .fn<NonNullable<typeof provider.onOwnerInput>>()
      .mockImplementation(async (tx, input) => {
        // Reopening an execute-phase task cannot have an assessed Result. Call the
        // review body from the settlement hook to exercise its missing-witness guard.
        await expect(
          requestResultChangesInTransaction(
            tx,
            {
              taskId: f.taskId,
              resultId: "missing-review-witness",
              attemptId: "missing-review-witness",
              actor: { kind: "system", ingress: "git_webhook" },
              commandId: "reopen-review-witness",
              feedback: "Review prelock is required.",
            },
            { feedback: "none", requireHeldPrelock: input.requireHeldPrelock },
          ),
        ).rejects.toBeInstanceOf(ResultReviewPreparationStaleError);
        return [];
      });
    provider.prepareOwnerInput = prepare;
    provider.onOwnerInput = ownerInput;
    let fenced = false;
    const spy = vi.spyOn(ownerDelivery, "fenceRoutingOwner").mockImplementation(async (...args) => {
      const principal = await fence(...args);
      if (!fenced) {
        fenced = true;
        entered.release();
        await mayAdmit.wait;
      }
      return principal;
    });
    const reopened = processIntegrationDelivery(first.db, deliveryId);
    const observed = Promise.allSettled([reopened]);
    let writer: Promise<void> | undefined;
    try {
      await Promise.race([
        entered.wait,
        reopened.then(() => {
          throw new Error("Reopen did not enter its canonical principal fence");
        }),
      ]);
      writer = second.db.transaction(async (tx) => {
        const { lockRuntimeCapacity } = await import("@/server/task-state/runtime-capacity");
        await lockRuntimeCapacity(tx, f.runtimeId);
        runtimeHeld.release();
        await mayLockAgent.wait;
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, f.coordinator.id))
          .for("update");
        await tx
          .update(agents)
          .set({ resumeNudgePending: false })
          .where(eq(agents.id, f.coordinator.id));
      });
      const both = Promise.allSettled([reopened, writer]);
      await runtimeHeld.wait;
      mayAdmit.release();
      expect(await env.waitUntilBlocked(first, { operation: reopened })).toContain(second.pid);
      expect(prepare).toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), [
        extraFence,
      ]);
      expect(extraFence.acquire).toHaveBeenCalled();
      const reopenTx = spy.mock.calls[0]?.[0];
      expect(reopenTx).toBeDefined();
      expect(prelock.mock.calls.filter(([tx]) => tx === reopenTx)).toEqual([]);
      expect(
        await nowaitProbe(keeper, "SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
          f.taskId,
        ]),
      ).toBe("acquired");
      mayLockAgent.release();
      expect((await both).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      await expectSameReopenedOwner(f, deliveryId);
      expect(prelock.mock.calls.filter(([tx]) => tx === reopenTx)).toHaveLength(1);
      expect(reviewPrelock).not.toHaveBeenCalled();
      expect(ownerInput).toHaveBeenCalledWith(
        reopenTx,
        expect.objectContaining({ requireHeldPrelock: true }),
      );
      const [pending] = await env.readCommitted<{ payload: string }>(
        "SELECT payload FROM pending_agent_inputs WHERE integration_delivery_id = $1",
        [deliveryId],
      );
      expect(pending?.payload).toContain(`Read ${doc.wire}-1`);
      expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
    } finally {
      mayAdmit.release();
      mayLockAgent.release();
      await Promise.allSettled([reopened, ...(writer ? [writer] : [])]);
      await observed;
      spy.mockRestore();
      reviewPrelock.mockRestore();
      Object.assign(
        provider,
        { prepareOwnerInput: undefined, onOwnerInput: undefined },
        originalProvider,
      );
    }
  });

  it("INB-DocReopenLoser: an already-open loser settles only its pinned human document grant", async () => {
    const f = await runningOwner();
    const actor = { projectId: f.projectId, userId: f.userId };
    const docs = await Promise.all(
      ["lead", "trail"].map((title) =>
        createDocumentAsHuman(seed.db, actor, {
          placement: "library",
          title,
          kind: "general",
          body: "Pinned revision",
          rationale: "Reopen loser proof",
        }),
      ),
    );
    const leadDoc = docs[0];
    const trailDoc = docs[1];
    if (!leadDoc || !trailDoc) throw new Error("Missing loser documents");
    const { saveDocumentAsHuman } = await import("@/server/engine/documents");
    await saveDocumentAsHuman(seed.db, actor, {
      documentId: trailDoc.id,
      version: trailDoc.version,
      title: trailDoc.title,
      kind: trailDoc.kind,
      body: "Newer current revision",
      rationale: "Exact-ref fence",
    });
    await closeOwner(seed.db, f);
    await finishDisposition(f);
    const admissions = [];
    for (const doc of [leadDoc, trailDoc]) {
      const incoming = f.occurrence();
      incoming.envelope = {
        ...incoming.envelope,
        text: `Read ${doc.wire}-1`,
        actor: {
          providerUserId: "mapped-human",
          uncUserId: f.userId,
          isBot: false,
          machine: false,
        },
      };
      const admitted = await seed.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, incoming),
      );
      if (!admitted.deliveryId) throw new Error("Missing loser delivery");
      admissions.push(admitted.deliveryId);
    }
    const a = admissions[0];
    const b = admissions[1];
    if (!a || !b) throw new Error("Missing paired deliveries");
    const leadEntered = barrier();
    const trailEntered = barrier();
    const mayLead = barrier();
    const mayTrail = barrier();
    const ownerDelivery = await import("@/server/integrations/routing/owner-delivery");
    const fence = ownerDelivery.fenceRoutingOwner;
    let fences = 0;
    const spy = vi.spyOn(ownerDelivery, "fenceRoutingOwner").mockImplementation(async (...args) => {
      const principal = await fence(...args);
      fences += 1;
      if (fences === 1) {
        leadEntered.release();
        await mayLead.wait;
      } else if (fences === 2) {
        trailEntered.release();
        await mayTrail.wait;
      }
      return principal;
    });
    const beforeDeadlocks = await deadlockCount(env, [first, second]);
    const lead = processIntegrationDelivery(first.db, a);
    const observed = Promise.allSettled([lead]);
    let trail: Promise<void> | undefined;
    try {
      await Promise.race([
        leadEntered.wait,
        lead.then(() => {
          throw new Error("Missing lead canonical fence");
        }),
      ]);
      trail = processIntegrationDelivery(second.db, b);
      const both = Promise.allSettled([lead, trail]);
      await Promise.race([
        trailEntered.wait,
        trail.then(() => {
          throw new Error("Missing trail canonical fence");
        }),
      ]);
      mayLead.release();
      await lead;
      mayTrail.release();
      expect((await both).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(fences).toBeGreaterThanOrEqual(3);
      for (const [deliveryId, doc] of [
        [a, leadDoc],
        [b, trailDoc],
      ] as const) {
        await expectSameReopenedOwner(f, deliveryId);
        const [pending] = await env.readCommitted<{ document_manifest: { ref: string }[] }>(
          "SELECT document_manifest FROM pending_agent_inputs WHERE integration_delivery_id = $1",
          [deliveryId],
        );
        expect(pending?.document_manifest.map((entry) => entry.ref)).toContain(`${doc.wire}-1`);
      }
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id = $1 AND event_type = 'TaskReopened'",
          [f.taskId],
        ),
      ).toHaveLength(1);
      expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
    } finally {
      mayLead.release();
      mayTrail.release();
      await Promise.allSettled([lead, ...(trail ? [trail] : [])]);
      await observed;
      spy.mockRestore();
    }
  });

  it("INB-DocReopenForeignCreator: a human grant takes no foreign creator-agent FK lock", async () => {
    const f = await runningOwner();
    const foreign = await scaffoldTask(seed.db, {
      accountId: f.accountId,
      userId: f.userId,
      withWorker: false,
    });
    const doc = await createDocumentAsHuman(
      seed.db,
      { projectId: f.projectId, userId: f.userId },
      {
        placement: "library",
        title: "Foreign creator attribution",
        kind: "general",
        body: "Frozen foreign-creator document",
        rationale: "Grant FK isolation proof",
      },
    );
    await seed.db
      .update(documents)
      .set({ createdByAgentId: foreign.coordinator.id })
      .where(eq(documents.id, doc.id));
    await closeOwner(seed.db, f);
    await finishDisposition(f);
    const incoming = f.occurrence();
    incoming.envelope = {
      ...incoming.envelope,
      text: `Read ${doc.wire}`,
      actor: { providerUserId: "mapped-human", uncUserId: f.userId, isBot: false, machine: false },
    };
    const admitted = await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, incoming));
    if (!admitted.deliveryId) throw new Error("Missing foreign-creator grant delivery");
    const deliveryId = admitted.deliveryId;
    const gate = await installTriggerGate(
      keeper,
      "pending_agent_inputs",
      "INSERT",
      `NEW.integration_delivery_id = '${deliveryId}'`,
    );
    const held = barrier();
    const mayCommit = barrier();
    const beforeDeadlocks = await deadlockCount(env, [first, second]);
    const writer = second.db.transaction(async (tx) => {
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, foreign.coordinator.id))
        .for("update");
      held.release();
      await mayCommit.wait;
    });
    const observed = Promise.allSettled([writer]);
    let reopened: Promise<void> | undefined;
    try {
      await held.wait;
      await gate.close();
      reopened = processIntegrationDelivery(first.db, deliveryId);
      const both = Promise.allSettled([writer, reopened]);
      // Reaching the pending-input gate while the foreign agent is locked proves no implicit FK lock.
      expect(await env.waitUntilBlocked(first, { operation: reopened })).toContain(keeper.pid);
      await gate.open();
      await reopened;
      expect(
        await env.readCommitted(
          "SELECT granted_by_user_id, granted_by_agent_id FROM task_attachments WHERE task_id = $1 AND document_id = $2",
          [f.taskId, doc.id],
        ),
      ).toEqual([{ granted_by_user_id: f.userId, granted_by_agent_id: null }]);
      expect(
        await env.readCommitted(
          "SELECT agent_id FROM events WHERE task_id = $1 AND event_type = 'TaskDocumentAttachmentChanged'",
          [f.taskId],
        ),
      ).toEqual([{ agent_id: null }]);
      const pending = await env.readCommitted<{ target_agent_id: number; payload: string }>(
        "SELECT target_agent_id, payload FROM pending_agent_inputs WHERE task_id = $1",
        [f.taskId],
      );
      expect(pending.every((row) => row.target_agent_id === f.coordinator.id)).toBe(true);
      expect(pending.some((row) => row.payload.includes(`Read ${doc.wire}-1`))).toBe(true);
      mayCommit.release();
      expect((await both).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
    } finally {
      mayCommit.release();
      await gate.open();
      await Promise.allSettled([writer, ...(reopened ? [reopened] : [])]);
      await observed;
      await gate.drop();
    }
  });

  for (const mode of ["reopen", "stop"] as const) {
    it(`INB-PendingRoot: confirmation waits for close and preserves ${mode} closure`, async () => {
      const f = await runningOwner(mode);
      const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, f.taskId));
      if (!task) throw new Error("Missing root owner");
      const claim = await seed.db.transaction((tx) =>
        seedLegacyPendingRoot(tx, task, {
          connection: f.identity,
          marker: randomUUID(),
          eventTypes: ["fresh"],
        }),
      );
      const key = { scope: scopedKey(f.identity, "conversation", "thread"), key: randomUUID() };
      const gate = await installTriggerGate(
        keeper,
        "task_states",
        "UPDATE",
        `NEW.task_id = '${f.taskId}' AND NEW.phase = 'closed'`,
      );
      const deadlocks = await deadlockCount(env, [first, second]);
      await gate.close();
      const closing = closeOwner(first.db, f);
      const observed = Promise.allSettled([closing]);
      let confirming: Promise<void> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: closing })).toContain(keeper.pid);
        confirming = second.db.transaction((tx) => confirmPendingRoot(tx, claim.id, key));
        const both = Promise.allSettled([closing, confirming]);
        expect(await env.waitUntilBlocked(second, { operation: confirming })).toContain(first.pid);
        await gate.open();
        expect((await both).map((row) => row.status)).toEqual(["fulfilled", "fulfilled"]);
        const closed = await closing;
        const readClaim = () =>
          env.readCommitted<{
            status: string;
            key_scope: string;
            key: string;
            closed_event_id: string;
            closed_at: Date;
            expires_at: Date | null;
            closure_reason: string;
            generation: number;
          }>(
            "SELECT status, key_scope, key, closed_event_id, closed_at, expires_at, closure_reason, generation FROM task_subscriptions WHERE id = $1",
            [claim.id],
          );
        const [confirmed] = await readClaim();
        expect(confirmed).toMatchObject({
          status: mode === "reopen" ? "reopenable" : "closed",
          key_scope: key.scope,
          key: key.key,
          closed_event_id: closed.eventId,
          closure_reason: "success",
          generation: claim.generation + 1,
        });
        expect(confirmed?.closed_at).toBeInstanceOf(Date);
        if (mode === "reopen")
          expect(confirmed?.expires_at?.getTime()).toBe(
            (confirmed?.closed_at.getTime() ?? 0) + 7 * 86_400_000,
          );
        else expect(confirmed?.expires_at).toBeNull();
        await second.db.transaction((tx) => confirmPendingRoot(tx, claim.id, key));
        expect(await readClaim()).toEqual([confirmed]);
        expect(await deadlockCount(env, [first, second])).toBe(deadlocks);
      } finally {
        await gate.open();
        await Promise.allSettled([closing, ...(confirming ? [confirming] : [])]);
        await observed;
        await gate.drop();
      }
    });
  }

  for (const storage of ["mailbox", "unclaimed", "claimed"] as const) {
    it(`INB-05-TerminalInput: committed ${storage} input ${storage === "claimed" ? "survives without rearming" : "is rearmed and delivered to the same reopened task"}`, async () => {
      const f = await runningOwner();
      const a = await admitOwner(f);
      if (storage === "mailbox")
        await seed.db.insert(taskInputMailbox).values({
          taskId: f.taskId,
          deliveryId: a.deliveryId,
          payload: "mailbox",
          sender: { userId: f.userId },
        });
      else {
        await processIntegrationDelivery(first.db, a.deliveryId);
        if (storage === "claimed")
          await seed.db
            .update(pendingAgentInputs)
            .set({
              dispatchClaimedAt: new Date(Date.now() - 60_000),
              deliveryAttemptId: randomUUID(),
              sentSpawnIncarnationId: randomUUID(),
            })
            .where(eq(pendingAgentInputs.integrationDeliveryId, a.deliveryId));
      }
      await closeOwner(second.db, f);
      const rows = await env.readCommitted<{ status: string; decision: string | null }>(
        "SELECT status, decision FROM integration_inbox_deliveries WHERE id = $1",
        [a.deliveryId],
      );
      if (storage === "claimed") {
        expect(rows).toEqual([{ status: "settled", decision: "followup" }]);
        expect(
          await env.readCommitted(
            "SELECT id FROM pending_agent_inputs WHERE integration_delivery_id = $1 AND dispatch_claimed_at IS NOT NULL",
            [a.deliveryId],
          ),
        ).toHaveLength(1);
        expect(
          await env.readCommitted("SELECT phase, cycle FROM task_states WHERE task_id = $1", [
            f.taskId,
          ]),
        ).toEqual([{ phase: "closed", cycle: 1 }]);
      } else {
        expect(rows).toEqual([{ status: "pending", decision: null }]);
        expect(
          await env.readCommitted("SELECT id FROM task_input_mailbox WHERE delivery_id = $1", [
            a.deliveryId,
          ]),
        ).toEqual([]);
        expect(
          await env.readCommitted(
            "SELECT id FROM pending_agent_inputs WHERE integration_delivery_id = $1",
            [a.deliveryId],
          ),
        ).toEqual([]);
        await finishDisposition(f);
        await retryDelivery(a.deliveryId);
        await expectSameReopenedOwner(f, a.deliveryId);
      }
    });
  }

  it("returns an inline press past a locked receipt and recovers only the requested exhausted ID beyond a page", async () => {
    const f = await runningOwner();
    const admissions = [];
    for (let i = 0; i < 101; i++) admissions.push(await admitOwner(f));
    admissions.sort((a, b) => a.deliveryId.localeCompare(b.deliveryId));
    const busy = admissions[0];
    const target = admissions.at(-1);
    if (!busy || !target) throw new Error("Missing exhausted fixtures");
    await seed.query(
      "UPDATE integration_inbox_deliveries SET retry_gave_up_at=now(), due_at=NULL WHERE account_id=$1",
      [f.accountId],
    );
    const kind = `inline-press-${randomUUID()}`;
    registerCapabilityHandler(kind, {
      authorize: () => Promise.resolve({ ok: true }),
      execute: () => Promise.resolve({ accepted: true }),
    });
    const input = f.occurrence();
    input.eventClass = "capability_press";
    input.envelope.type = "press";
    input.envelope.actor = {
      providerUserId: "presser",
      uncUserId: f.userId,
      isBot: false,
      machine: false,
    };
    input.capabilityTarget = signCapabilityTarget({
      kind,
      targetId: randomUUID(),
      generation: 1,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    await keeper.query("BEGIN");
    try {
      await keeper.query("SELECT id FROM integration_receipts WHERE id=$1 FOR NO KEY UPDATE", [
        busy.receiptId,
      ]);
      // A blocked UPDATE must fail the test, not look like a skipped victim.
      await first.query("SET statement_timeout='5s'");
      expect(await admitAndProcessNow(input, first.db)).toMatchObject({
        decision: "action",
        actionResult: { accepted: true },
      });
      await processIntegrationDelivery(first.db, target.deliveryId);
      expect(
        await env.readCommitted(
          "SELECT id,decision,reason FROM integration_receipts WHERE account_id=$1 AND decision='refused'",
          [f.accountId],
        ),
      ).toEqual([{ id: target.receiptId, decision: "refused", reason: "dead_letter" }]);
      expect(
        await env.readCommitted(
          "SELECT count(*)::int AS pending FROM integration_inbox_deliveries WHERE account_id=$1 AND status='pending' AND id < $2",
          [f.accountId, target.deliveryId],
        ),
      ).toEqual([{ pending: 100 }]);
    } finally {
      await keeper.query("ROLLBACK");
      await first.query("RESET statement_timeout");
      await seed.query("DELETE FROM integration_inbox WHERE account_id=$1", [f.accountId]);
    }
  });

  async function mixedBatch(count: number) {
    const f = await runningOwner();
    await seed.db
      .update(projectLoopRevisions)
      .set({
        config: {
          ...f.config,
          followups: {
            ...f.config.followups,
            repeats: { ...f.config.followups.repeats, max: count },
          },
        },
      })
      .where(eq(projectLoopRevisions.id, f.revisionId));
    const suppressed = await admitOwner(f);
    const healthy = [];
    for (let i = 0; i < count; i++) healthy.push(await admitOwner(f));
    await seed.query(
      `UPDATE integration_inbox SET provider='slack',connection_key='witness'
       WHERE id=(SELECT inbox_id FROM integration_inbox_deliveries WHERE id=$1)`,
      [suppressed.deliveryId],
    );
    // Give each arm its first due row in the shared fixture database.
    const due = new Date(-1);
    await seed.query(
      `UPDATE integration_inbox_deliveries SET due_at=$3,
        prepared_occurrence=CASE WHEN id=$1 THEN NULL ELSE prepared_occurrence END
       WHERE account_id=$2`,
      [suppressed.deliveryId, f.accountId, due],
    );
    await seed.query(
      `INSERT INTO external_failure_causes
        (id,account_id,system,scope_key,credential_key,work_kind,first_failed_at)
       VALUES ($1,$2,'slack','integration:witness','slack:witness',
         'slack_inbound_enrichment:conversations.replies',now()-interval '25 hours')`,
      [randomUUID(), f.accountId],
    );
    return { suppressed, healthy, due };
  }

  it("returns and runs a healthy lease before mixed suppression settles against a busy receipt", async () => {
    const { deferredPostCommitWork } =
      await import("@/server/task-state/effects/deferred-dispatch");
    const work: import("@/server/task-state/effects/deferred-dispatch").DeferredPostCommitWork[] =
      [];
    const {
      suppressed,
      healthy: [healthy],
      due,
    } = await mixedBatch(1);
    if (!healthy) throw new Error("Missing healthy fixture");
    const job = createIntegrationDeliveryJob(first.db);
    const pager = await env.session("unlinked suppression");
    const observed = instrumentPostgresPool(pager.db.$client);
    await keeper.query("BEGIN");
    try {
      await keeper.query("SELECT id FROM integration_receipts WHERE id=$1 FOR NO KEY UPDATE", [
        suppressed.receiptId,
      ]);
      // Hold post-commit work until the healthy lease has actually run.
      const claims = await deferredPostCommitWork.run(work, () =>
        job.claim(first.db, { limit: 1 }),
      );
      expect(claims.map((row) => row.id)).toEqual([healthy.deliveryId]);
      const [row] = claims;
      if (!row) throw new Error("Missing healthy delivery");
      await job.complete(row, await job.run(row));
      expect(
        await env.readCommitted("SELECT decision FROM integration_receipts WHERE id=$1", [
          healthy.receiptId,
        ]),
      ).toEqual([{ decision: "followup" }]);

      observed.start();
      for (const effect of work) await effect.run(pager.db);
      observed.stop();
      expect(
        observed.queries.some(
          (q) => q.errorCode === "55P03" && /update "integration_receipts"/i.test(q.sql),
        ),
      ).toBe(true);
      expect(
        await env.readCommitted(
          "SELECT status, claim_token FROM integration_inbox_deliveries WHERE id=$1",
          [suppressed.deliveryId],
        ),
      ).toEqual([{ status: "pending", claim_token: null }]);
    } finally {
      await keeper.query("ROLLBACK");
      observed.restore();
    }
    expect(await job.claim(first.db, { limit: 1, now: due })).toEqual([]);
    expect(
      await env.readCommitted("SELECT decision, reason FROM integration_receipts WHERE id=$1", [
        suppressed.receiptId,
      ]),
    ).toEqual([{ decision: "refused", reason: "external_cause_blocked" }]);
  });

  it("coalesces mixed suppression across 16 claims while checkout and receipt access are blocked", async () => {
    const { deferredPostCommitWork } =
      await import("@/server/task-state/effects/deferred-dispatch");
    const work: import("@/server/task-state/effects/deferred-dispatch").DeferredPostCommitWork[] =
      [];
    const { suppressed, healthy, due } = await mixedBatch(16);
    let clock = 0;
    const job = createIntegrationDeliveryJob(first.db, { clock: () => clock });
    const pager = await env.session("suppression checkout");
    const pool = pager.db.$client;
    const observed = instrumentPostgresPool(pool);
    const claims = [];
    const checkout = await pool.connect();
    let recovery: Promise<void> | undefined;
    await keeper.query("BEGIN");
    try {
      await keeper.query("LOCK TABLE integration_receipts IN ACCESS EXCLUSIVE MODE");
      observed.start();
      try {
        for (let i = 0; i < 16; i++) {
          const [row] = await deferredPostCommitWork.run(work, () =>
            job.claim(first.db, { limit: 1 }),
          );
          if (!row) throw new Error("Missing healthy lease");
          claims.push(row);
          if (i === 0) {
            const effect = work.find((item) => item.label === "routing suppressed deliveries");
            if (!effect) throw new Error("Missing suppression recovery");
            recovery = effect.run(pager.db);
          }
          // Advancing the poll clock cannot reopen a slot waiting for checkout.
          clock += job.pollMs;
        }
        expect(new Set(claims.map((row) => row.id))).toEqual(
          new Set(healthy.map((row) => row.deliveryId)),
        );
        expect(work.map((item) => item.label)).toEqual([
          "routing suppressed deliveries",
          "routing exhausted sweep",
        ]);
        expect(pool.waitingCount).toBe(1);
      } finally {
        checkout.release();
        await recovery;
      }
      observed.stop();
      expect(observed.checkouts).toHaveLength(1);
      expect(observed.queries.filter((q) => q.errorCode === "55P03").map((q) => q.sql)).toEqual([
        expect.stringMatching(/from "integration_receipts"/i),
      ]);
      expect(
        await env.readCommitted(
          "SELECT status, claim_token FROM integration_inbox_deliveries WHERE id=$1",
          [suppressed.deliveryId],
        ),
      ).toEqual([{ status: "pending", claim_token: null }]);
    } finally {
      await keeper.query("ROLLBACK");
      observed.restore();
    }
    for (const effect of work)
      if (effect.label === "routing exhausted sweep") await effect.run(pager.db);
    for (const row of claims) await job.complete(row, await job.run(row));
    expect(
      await seed.db
        .select({ id: integrationReceipts.id })
        .from(integrationReceipts)
        .where(
          and(
            inArray(
              integrationReceipts.id,
              healthy.map((row) => row.receiptId),
            ),
            eq(integrationReceipts.decision, "followup"),
          ),
        ),
    ).toHaveLength(16);
    const restart = createIntegrationDeliveryJob(second.db);
    expect(await restart.claim(second.db, { limit: 1, now: due })).toEqual([]);
    expect(
      await env.readCommitted("SELECT decision,reason FROM integration_receipts WHERE id=$1", [
        suppressed.receiptId,
      ]),
    ).toEqual([{ decision: "refused", reason: "external_cause_blocked" }]);
  });

  async function seedFollowupMail(f: Owner, entry: Awaited<ReturnType<typeof admitOwner>>) {
    await seed.db
      .update(integrationInboxDeliveries)
      .set({
        taskId: f.taskId,
        destinationProjectId: f.projectId,
        status: "settled",
        decision: "followup",
        settledAt: new Date(),
        dueAt: null,
      })
      .where(eq(integrationInboxDeliveries.id, entry.deliveryId));
    await seed.db
      .update(integrationReceipts)
      .set({ taskId: f.taskId, decision: "followup" })
      .where(eq(integrationReceipts.id, entry.receiptId));
    await seed.db.insert(taskInputMailbox).values({
      taskId: f.taskId,
      deliveryId: entry.deliveryId,
      payload: "scalar",
      sender: { userId: f.userId },
      dueAt: new Date(0),
    });
  }

  it("skips a busy exhausted mailbox recipient and leases an unrelated ready head", async () => {
    const { createIntegrationMailboxJob } = await import("@/server/integrations/routing/mailbox");
    const held = await runningOwner();
    const available = await runningOwner();
    const busy = await admitOwner(held);
    const ready = await admitOwner(available);
    await seedFollowupMail(held, busy);
    await seedFollowupMail(available, ready);
    await seed.query(
      "update task_input_mailbox set retry_gave_up_at=now(),due_at=null where delivery_id=$1",
      [busy.deliveryId],
    );
    const poll = () => createIntegrationMailboxJob(first.db).claim(first.db, { limit: 1 });
    await keeper.query("begin");
    try {
      await keeper.query("select id from tasks where id=$1 for no key update", [held.taskId]);
      expect((await poll()).map((m) => m.deliveryId)).toEqual([ready.deliveryId]);
      expect(
        await seed.query("select drained_at from task_input_mailbox where delivery_id=$1", [
          busy.deliveryId,
        ]),
      ).toEqual([{ drained_at: null }]);
    } finally {
      await keeper.query("rollback");
    }
    expect(await poll()).toEqual([]);
    expect(
      await seed.query("select reason from integration_inbox_deliveries where id=$1", [
        busy.deliveryId,
      ]),
    ).toEqual([{ reason: "dead_letter" }]);
  });

  it("resumes the exhausted mailbox after a full page of remote and machine entries", async () => {
    const f = await runningOwner();
    const { createIntegrationMailboxJob } = await import("@/server/integrations/routing/mailbox");
    const { exerciseMailboxRecovery } = await import("../helpers/mailbox-recovery");
    const poll = () => createIntegrationMailboxJob(first.db).claim(first.db, { limit: 1 });
    firstQueries.length = 0;
    expect(await poll()).toEqual([]);
    const idle = {
      transactions: firstQueries.filter((q) => /^begin/i.test(q)).length,
      statements: firstQueries.length,
    };
    const head = await admitOwner(f);
    const next = await admitOwner(f);
    await seedFollowupMail(f, head);
    await seedFollowupMail(f, next);
    await exerciseMailboxRecovery(
      env,
      first,
      "scalar",
      head.deliveryId,
      next.deliveryId,
      f.coordinator.id,
      idle,
    );

    // Missing payload after retention remains scalar cleanup.
    const orphan = randomUUID();
    await seed.db.insert(taskInputMailbox).values({
      taskId: f.taskId,
      deliveryId: orphan,
      payload: "scalar",
      sender: { userId: f.userId },
      retryGaveUpAt: new Date(),
    });
    expect(await poll()).toEqual([]);
    expect(
      await seed.query(
        "select id from task_input_mailbox where delivery_id=$1 and drained_at is not null",
        [orphan],
      ),
    ).toHaveLength(1);
  });

  it.each(["drain", "exhaustion"] as const)(
    "resolves mailbox decision-group lock contenders in task-first order (%s wins)",
    async (winner) => {
      const f = await runningOwner();
      const { createIntegrationMailboxJob } = await import("@/server/integrations/routing/mailbox");
      const schema = await import("@/server/db/schema");
      const subjectKey = "exhausted-decision-mailbox";
      const input = { ...f.occurrence(), subjectKey, subjectRevision: "1" };
      const admitted = await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, input));
      const id = admitted.deliveryId;
      if (!id) throw new Error("mailbox delivery missing");
      await seed.db
        .update(integrationInboxDeliveries)
        .set({
          taskId: f.taskId,
          destinationProjectId: f.projectId,
          status: "settled",
          decision: "followup",
          settledAt: new Date(),
          dueAt: null,
          canonicalDeliveryId: id,
          decisionSequence: 1,
          decisionState: {
            phase: "active",
            policy: { durationMs: 60_000, expiry: "fixed", maxMessages: 10, maxBytes: 10_000 },
            nextSequence: 2,
            drainedThrough: 1,
            runtimeThrough: 0,
            fallbackThrough: 0,
            fallbackRootId: null,
            renderRevision: 0,
            outcome: null,
            actor: null,
            failure: null,
          },
        })
        .where(eq(integrationInboxDeliveries.id, id));
      await seed.db
        .update(integrationReceipts)
        .set({ taskId: f.taskId, decision: "followup" })
        .where(eq(integrationReceipts.id, admitted.receiptId));
      const [entry] = await seed.db
        .insert(taskInputMailbox)
        .values({
          taskId: f.taskId,
          deliveryId: id,
          payload: "Decision group follow-up",
          sender: { userId: f.userId },
          claimToken: randomUUID(),
          claimUntil: new Date("2100-01-01"),
        })
        .returning();
      if (!entry) throw new Error("mailbox entry missing");
      const subject = {
        accountId: f.accountId,
        provider: "fixture",
        connectionKey: f.identity.connectionKey,
        subjectKey,
      };
      const handoff = {
        taskId: f.taskId,
        canonicalDeliveryId: id,
        mailboxEntryId: entry.id,
        handoff: "routed" as const,
      };
      await seed.db
        .insert(schema.integrationSubjects)
        .values({ ...subject, ...handoff })
        .onConflictDoUpdate({
          target: [
            schema.integrationSubjects.accountId,
            schema.integrationSubjects.provider,
            schema.integrationSubjects.connectionKey,
            schema.integrationSubjects.subjectKey,
          ],
          set: handoff,
        });
      const markExhausted = () =>
        seed.db
          .update(taskInputMailbox)
          .set({ retryGaveUpAt: new Date() })
          .where(eq(taskInputMailbox.id, entry.id));
      const drainJob = createIntegrationMailboxJob(first.db);
      const sweepJob = createIntegrationMailboxJob(second.db);
      const before = await deadlockCount(env, [first, second]);
      if (winner === "drain") {
        await keeper.query("BEGIN");
        await keeper.query("SELECT id FROM integration_inbox_deliveries WHERE id = $1 FOR UPDATE", [
          id,
        ]);
        const drain = drainJob.run(entry);
        try {
          expect(await env.waitUntilBlocked(first, { operation: drain })).toContain(keeper.pid);
          await markExhausted();
          expect(await sweepJob.claim(second.db, { limit: 1 })).toEqual([]);
          expect(
            await seed.query("select drained_at from task_input_mailbox where id=$1", [entry.id]),
          ).toEqual([{ drained_at: null }]);
        } finally {
          await keeper.query("ROLLBACK");
          await drain;
        }
      } else {
        await markExhausted();
        const events = await import("@/server/integrations/routing/dead-letter-events");
        const lock = events.lockFailureRecipientCandidates;
        const held = barrier(),
          release = barrier();
        const spy = vi
          .spyOn(events, "lockFailureRecipientCandidates")
          .mockImplementationOnce(async (...args) => {
            const recipients = await lock(...args);
            held.release();
            await release.wait;
            return recipients;
          });
        const sweep = sweepJob.claim(second.db, { limit: 1 });
        let drain: ReturnType<typeof drainJob.run> | undefined;
        try {
          await Promise.race([
            held.wait,
            sweep.then(() => {
              throw Error("Missing exhausted recipient lock");
            }),
          ]);
          drain = drainJob.run(entry);
          expect(await env.waitUntilBlocked(first, { operation: drain })).toContain(second.pid);
        } finally {
          release.release();
          spy.mockRestore();
          await Promise.all([drain, sweep]);
        }
      }
      expect(await deadlockCount(env, [first, second])).toBe(before);
      await sweepJob.claim(second.db, { limit: 1 });
      expect(
        await seed.db.select().from(taskInputMailbox).where(eq(taskInputMailbox.id, entry.id)),
      ).toMatchObject([{ drainedAt: expect.any(Date) as Date }]);
      const failures = await seed.db
        .select()
        .from(schema.events)
        .where(eq(schema.events.dedupeKey, `integration-delivery-failed:${id}`));
      const inputs = await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.integrationDeliveryId, id));
      if (winner === "exhaustion") {
        expect(failures).toMatchObject([
          { taskId: f.taskId, payload: { deliveryId: id, reason: "dead_letter" } },
        ]);
        expect(inputs).toEqual([]);
        expect(
          await seed.db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, id)),
        ).toMatchObject([
          { status: "settled", decision: "refused", decisionState: { runtimeThrough: 1 } },
        ]);
      } else {
        expect(failures).toEqual([]);
        expect(inputs).toHaveLength(1);
      }
      expect(
        await seed.db
          .select()
          .from(integrationReceipts)
          .where(eq(integrationReceipts.id, admitted.receiptId)),
      ).toMatchObject([
        { taskId: f.taskId, decision: winner === "drain" ? "followup" : "refused" },
      ]);
    },
  );

  it("INB-05-ReopenDeferral: checkout removal waits without spending a retry, then delivers once", async () => {
    const f = await runningOwner();
    await closeOwner(first.db, f);
    expect(await removalPending(seed.db, f.runtimeId, f.coordinator.id)).toMatchObject({
      scope: "checkout",
    });
    const a = await admitOwner(f);
    const [started] = await env.readCommitted<{ at: Date }>(
      "SELECT date_trunc('milliseconds', clock_timestamp()) AS at",
    );
    if (!started) throw new Error("Missing database clock");
    await processIntegrationDelivery(second.db, a.deliveryId);
    const [deferred] = await env.readCommitted<{
      due_at: Date | null;
      routing_trace: { step: string; reason: string }[];
    }>(
      `SELECT status, decision, retry_attempts, retry_first_failed_at, retry_last_error,
              retry_not_before, claim_token, settled_at, due_at, routing_trace,
              due_at BETWEEN $2::timestamptz + interval '60 seconds'
                 AND date_trunc('milliseconds', clock_timestamp()) + interval '60 seconds' AS recheck_scheduled
       FROM integration_inbox_deliveries WHERE id = $1`,
      [a.deliveryId, started.at],
    );
    expect(deferred).toMatchObject({
      status: "pending",
      decision: null,
      retry_attempts: 0,
      retry_first_failed_at: null,
      retry_last_error: null,
      retry_not_before: null,
      claim_token: null,
      settled_at: null,
      recheck_scheduled: true,
    });
    expect(deferred?.routing_trace.at(-1)).toMatchObject({
      step: "deferred",
      reason: FOLLOWUP_REMOVAL_WAIT_CODE,
    });
    expect(
      await env.readCommitted(
        "SELECT id FROM pending_agent_inputs WHERE integration_delivery_id = $1",
        [a.deliveryId],
      ),
    ).toEqual([]);

    const now = new Date(started.at.getTime() + 25 * 60 * 60_000);
    const job = createIntegrationDeliveryJob(second.db);
    await withExpiryRowLock(
      "SELECT id FROM integration_inbox_deliveries WHERE id = $1 FOR UPDATE",
      a.deliveryId,
      async () => {
        const competing = await job.claim(second.db, { limit: 1, now });
        expect(competing.some(({ id }) => id === a.deliveryId)).toBe(false);
        for (const claim of competing)
          for (const release of job.release?.(claim) ?? []) await second.db.transaction(release);
        const { runTasklessExpiry } = await import("@/server/scheduler/taskless-expiry");
        await runTasklessExpiry(second.db, { now, tables: ["integration_inbox"] });
        expect(
          await env.readCommitted(
            `SELECT i.task_id AS retained_by, d.task_id, d.failure_owner_task_id
           FROM integration_inbox_deliveries d JOIN integration_inbox i ON i.id = d.inbox_id
           WHERE d.id = $1`,
            [a.deliveryId],
          ),
        ).toEqual([{ retained_by: f.taskId, task_id: null, failure_owner_task_id: f.taskId }]);
      },
    );
    await finishDisposition(f);
    expect(await removalPending(seed.db, f.runtimeId, f.coordinator.id)).toBeUndefined();
    const [scheduled] = await env.readCommitted<{ due_at: Date | null }>(
      "SELECT due_at FROM integration_inbox_deliveries WHERE id = $1",
      [a.deliveryId],
    );
    if (!scheduled?.due_at || !deferred?.due_at)
      throw new Error("Missing removal recheck deadline");
    expect(scheduled.due_at.getTime()).toBeLessThan(deferred.due_at.getTime());
    const claimed = await job.claim(second.db, { limit: 32, now: scheduled.due_at });
    const delivery = claimed.find(({ id }) => id === a.deliveryId);
    try {
      if (!delivery) throw new Error("Missing scheduled recheck");
      await executeDueWorkItem(job, delivery);
    } finally {
      const releases = claimed
        .filter(({ id }) => id !== a.deliveryId)
        .flatMap((other) => job.release?.(other) ?? []);
      if (releases.length > 0) {
        await second.db.transaction(async (tx) => {
          for (const release of releases) await release(tx);
        });
      }
    }
    await expectSameReopenedOwner(f, a.deliveryId);
    await processIntegrationDelivery(first.db, a.deliveryId);
    await expectSameReopenedOwner(f, a.deliveryId);
  });

  it("INB-05-ReopenDeferral: retained scratch awaiting an exact stop spends an ordinary retry", async () => {
    const f = await runningOwner();
    const worktreePath = `/repos/agents/${String(f.coordinator.id)}/scratch`;
    const incarnation = randomUUID();
    await seed.db
      .update(agents)
      .set({
        executionRepo: { kind: "scratch", projectId: f.projectId, readOnly: false },
        executionProjectId: f.projectId,
        worktreePath,
        branchName: "",
        state: "working",
        pid: 4321,
        turnIncarnationId: incarnation,
      })
      .where(eq(agents.id, f.coordinator.id));
    await closeOwner(first.db, f);
    expect(await removalPending(seed.db, f.runtimeId, f.coordinator.id)).toBeUndefined();
    const [stop] = await seed.db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_stop")));
    expect(stop).toMatchObject({
      state: "pending",
      spawnIncarnationId: incarnation,
      payload: { workspaceRetention: { worktreePath } },
    });
    const a = await admitOwner(f);
    await processIntegrationDelivery(second.db, a.deliveryId);
    const [retry] = await env.readCommitted(
      `SELECT status, decision, retry_attempts, retry_last_error, claim_token, settled_at,
              due_at = retry_not_before
              AND retry_not_before = retry_first_failed_at + interval '1 second' AS retry_scheduled
       FROM integration_inbox_deliveries WHERE id = $1`,
      [a.deliveryId],
    );
    expect(retry).toMatchObject({
      status: "pending",
      decision: null,
      retry_attempts: 1,
      retry_last_error: "deferred:blocked_pending_disposition",
      claim_token: null,
      settled_at: null,
      retry_scheduled: true,
    });
    expect(
      await env.readCommitted(
        "SELECT id FROM pending_agent_inputs WHERE integration_delivery_id = $1",
        [a.deliveryId],
      ),
    ).toEqual([]);
  });

  function routerContext(db: AppDb, f: Owner) {
    const now = new Date();
    return {
      db,
      session: {
        session: {
          id: "inbox-race",
          userId: f.userId,
          expiresAt: new Date(Date.now() + 86400000),
          token: "test",
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: f.accountId,
        },
        user: {
          id: f.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    };
  }
  it("serializes concurrent loop creation before allocating append priorities", async () => {
    const f = await runningOwner();
    const input = {
      projectId: f.projectId,
      name: "Append race",
      action: "create" as const,
      runAsUserId: f.userId,
      workflowId: f.workflowId,
      runtimeId: f.runtimeId,
      trigger: {
        provider: "fixture",
        eventTypes: ["fresh"],
        authorityConfig: { id: f.identity.connectionKey },
      },
      config: { title: "Appended" },
    };
    const created = barrier();
    const mayCommit = barrier();
    const lead = first.db.transaction(async (tx) => {
      await prepareLoopCreation(tx, input);
      const result = await createLoop(tx, input, f.userId);
      created.release();
      await mayCommit.wait;
      return result;
    });
    const leadObserved = Promise.allSettled([lead]);
    let follower: ReturnType<ReturnType<typeof loopRouter.createCaller>["create"]> | undefined;
    try {
      await Promise.race([created.wait, lead]);
      const createFollower = () =>
        loopRouter
          .createCaller(routerContext(second.db, f))
          .create({ ...input, name: "Second append" });
      follower = createFollower();
      await expect(follower).rejects.toMatchObject({
        code: "CONFLICT",
        message: "busy, try again",
      });
      expect(secondQueries.some((query) => query.includes("pg_try_advisory_xact_lock"))).toBe(true);
      expect(
        await env.readCommitted(
          "SELECT id FROM project_loops WHERE project_id = $1 AND deleted_at IS NULL",
          [f.projectId],
        ),
      ).toEqual([{ id: f.loopId }]);
      mayCommit.release();
      const firstCreated = await lead;
      follower = createFollower();
      const secondCreated = await follower;
      const seeded = await seed.db.transaction(async (tx) => {
        const seedInput = { ...input, name: "Seed append" };
        await prepareLoopCreation(tx, seedInput);
        return seedProjectLoop(tx, seedInput, f.userId);
      });
      const rows = await env.readCommitted<{ id: string; priority: number }>(
        "SELECT id, priority FROM project_loops WHERE project_id = $1 AND deleted_at IS NULL ORDER BY priority",
        [f.projectId],
      );
      expect(rows).toEqual([
        { id: f.loopId, priority: 0 },
        { id: firstCreated.id, priority: 1 },
        { id: secondCreated.id, priority: 2 },
        { id: seeded.id, priority: 3 },
      ]);
    } finally {
      mayCommit.release();
      await Promise.allSettled([lead, ...(follower ? [follower] : [])]);
      await leadObserved;
    }
  });

  it("INB-05-LoopDelete: project deletion fences later publication before loop owners and counters", async () => {
    const f = await fixture();
    await seed.query("UPDATE agents SET worktree_path='' WHERE task_id=$1", [f.taskId]);
    const document = await createDocumentAsHuman(
      seed.db,
      { projectId: f.projectId, userId: f.userId },
      {
        placement: "library",
        title: "Deletion lock owner",
        kind: "general",
        body: "Body",
        rationale: "Seed a document owner",
      },
    );
    const caller = loopRouter.createCaller(routerContext(second.db, f));
    const beforeDeadlocks = await deadlockCount(env, [first, second]);
    await keeper.query("BEGIN");
    await keeper.db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, document.id))
      .for("update");
    let held = true;
    firstQueries.length = 0;
    secondQueries.length = 0;
    const rolledBack = barrier();
    let triedDocument = false;
    onFirstQuery = (q) => {
      if (/from "documents".*for update nowait/i.test(q)) triedDocument = true;
      if (triedDocument && /^rollback/i.test(q)) rolledBack.release();
    };
    const deleting = createRemoteDeletion(first.db, repositoryDeletionOwner(first.db)).remove({
      target: { kind: "project", accountId: f.accountId, projectId: f.projectId },
      actorUserId: f.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });
    const deletionObserved = Promise.allSettled([deleting]);
    let publication: ReturnType<typeof caller.publish> | undefined;
    try {
      await Promise.race([
        rolledBack.wait,
        deleting.then(() => {
          throw new Error("Deletion settled before document contention");
        }),
      ]);
      publication = caller.publish({
        loopId: f.loopId,
        name: "Published before deletion",
        action: "create",
        workflowId: f.workflowId,
        runtimeId: f.runtimeId,
        runAsUserId: f.userId,
        trigger: {
          provider: "fixture",
          eventTypes: ["fresh"],
          authorityConfig: { id: f.identity.connectionKey },
        },
        config: { title: "Published before deletion" },
      });
      await expect(publication).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Project not found",
      });
      expect(
        secondQueries.some((query) => query.includes('insert into "project_loop_revisions"')),
      ).toBe(false);
      expect(
        firstQueries.some((query) => query.includes('insert into "project_task_card_counters"')),
      ).toBe(false);
      await keeper.query("COMMIT");
      held = false;
      await deleting;
      expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
      expect(
        await env.readCommitted("select id from projects where id = $1", [f.projectId]),
      ).toEqual([]);
    } finally {
      onFirstQuery = undefined;
      if (held) await keeper.query("ROLLBACK");
      await deletionObserved;
      if (publication) await Promise.allSettled([publication]);
    }
  });

  it("INB-05-RoutingKey: two projects publishing the same absent routing key have one owner and one refusal", async () => {
    const f = await runningOwner();
    const other = await scaffoldTask(seed.db, {
      accountId: f.accountId,
      userId: f.userId,
      withWorker: false,
    });
    const otherRuntime = (await createTestRuntime(seed.db, { accountId: other.accountId }))
      .runtimeId;
    const connectionId = randomUUID();
    const routingKey = randomUUID();
    const authority = getAuthorityKind("fixture_api_key");
    // Independent project-scoped authority rows expose the absent routing-key
    // race without serializing earlier on a shared installation row.
    registerAuthorityKind({
      ...authority,
      kind: "fixture_shared_key",
      async validateSubscriptionConfig(tx, input) {
        const result = await authority.validateSubscriptionConfig(tx, input);
        return "refused" in result ? result : { ...result, connectionKey: connectionId };
      },
    });
    registerIntegrationProvider({
      id: "fixture-routing-key",
      source: "webhook",
      eventTypes: {
        fresh: {
          type: "fresh",
          label: "Fixture event",
          authorityKind: "fixture_shared_key",
          filterFields: [
            { key: "subject.channel", label: "Channel", kind: "text", routingKey: true },
          ],
          eventClass: "fresh",
          filterSchema: z.json(),
          payloadSchema: () => ({ type: "object" }),
          keyPrecedence: [],
        },
      },
    });
    const otherKey = randomUUID();
    await insertFixtureCredential(seed.db, {
      id: otherKey,
      projectId: other.projectId,
      label: "Other authority",
    });
    const targets = [
      {
        projectId: f.projectId,
        workflowId: f.workflowId,
        runtimeId: f.runtimeId,
        authorityId: f.identity.connectionKey,
      },
      {
        projectId: other.projectId,
        workflowId: other.workflowId,
        runtimeId: otherRuntime,
        authorityId: otherKey,
      },
    ];
    const callers = [first, second].map((session) =>
      loopRouter.createCaller(routerContext(session.db, f)),
    );
    const definitions = targets.map(({ authorityId, ...t }) => ({
      ...t,
      name: "Key race",
      action: "create" as const,
      runAsUserId: f.userId,
      trigger: {
        provider: "fixture-routing-key",
        eventTypes: ["fresh"],
        authorityConfig: { id: authorityId },
      },
      config: { title: "Race" },
    }));
    const created: { id: string }[] = [];
    for (const d of definitions)
      created.push(await loopRouter.createCaller(routerContext(seed.db, f)).create(d));
    const inputs = definitions.map(({ projectId, ...d }, index) => {
      expect(projectId).toBe(targets[index]?.projectId);
      const head = created[index];
      if (!head) throw new Error("Missing loop");
      return { ...d, loopId: head.id, trigger: { ...d.trigger, routingKey } };
    });
    const gate = await installTriggerGate(
      keeper,
      "project_routing_keys",
      "INSERT",
      `NEW.connection_key = '${connectionId}' AND NEW.routing_key = '${routingKey}'`,
    );
    await gate.close();
    const callerA = callers[0];
    const callerB = callers[1];
    const inputA = inputs[0];
    const inputB = inputs[1];
    if (!callerA || !callerB || !inputA || !inputB) throw new Error("Missing router race fixture");
    firstQueries.length = 0;
    secondQueries.length = 0;
    const lead = callerA.publish(inputA);
    const observed = Promise.allSettled([lead]);
    let trail: ReturnType<typeof callerB.publish> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: lead })).toContain(keeper.pid);
      trail = callerB.publish(inputB);
      const both = Promise.allSettled([lead, trail]);
      expect(await env.waitUntilBlocked(second, { operation: trail })).toContain(first.pid);
      const [blocked] = await env.readCommitted<{ query: string }>(
        "SELECT query FROM pg_stat_activity WHERE pid = $1",
        [second.pid],
      );
      expect(blocked?.query).toContain("pg_advisory_xact_lock");
      await gate.open();
      const results = await both;
      for (const log of [firstQueries, secondQueries]) {
        const queries = firstTransaction(log);
        const head = queries.findIndex(
          (query) => query.includes('from "project_loops"') && query.includes("for no key update"),
        );
        const subscription = queries.findIndex(
          (query) =>
            query.includes('from "project_subscriptions"') && query.includes("for no key update"),
        );
        const project = queries.findIndex(
          (query) => query.includes('from "projects"') && query.includes("for share"),
        );
        const key = queries.findIndex((query) => query.includes("pg_advisory_xact_lock"));
        expect(head).toBeGreaterThanOrEqual(0);
        expect(subscription).toBeGreaterThan(head);
        expect(project).toBeGreaterThanOrEqual(0);
        expect(head).toBeGreaterThan(project);
        expect(key).toBeGreaterThan(subscription);
      }

      expect(results[0].status).toBe("fulfilled");
      expect(results[1]).toMatchObject({
        status: "rejected",
        reason: { code: "BAD_REQUEST", message: "Routing key belongs to another project" },
      });
      expect(
        await env.readCommitted(
          "SELECT project_id FROM project_routing_keys WHERE connection_key = $1 AND routing_key = $2",
          [connectionId, routingKey],
        ),
      ).toEqual([{ project_id: f.projectId }]);
      expect(
        await env.readCommitted(
          "SELECT project_id FROM project_subscriptions WHERE connection_key = $1 AND routing_key = $2",
          [connectionId, routingKey],
        ),
      ).toEqual([{ project_id: f.projectId }]);
      expect(
        await env.readCommitted(
          "SELECT revision_number FROM project_loop_revisions WHERE loop_id = $1 ORDER BY revision_number",
          [inputB.loopId],
        ),
      ).toEqual([{ revision_number: 1 }]);
    } finally {
      await gate.open();
      await Promise.allSettled([lead, ...(trail ? [trail] : [])]);
      await observed;
      await gate.drop();
    }
  });

  for (const { bumpGeneration, unauthorizedLoser } of [false, true].flatMap((bumpGeneration) =>
    [false, true].map((unauthorizedLoser) => ({ bumpGeneration, unauthorizedLoser })),
  )) {
    it(`INB-24-ConcurrentClicks: distinct presses execute once with generation bump=${bumpGeneration} unauthorized loser=${unauthorizedLoser}`, async () => {
      const f = await fixture();
      const targetId = randomUUID();
      const kind = `fixture-concurrent-action-${randomUUID()}`;
      await seed.db.insert(actionStates).values({ id: targetId, generation: 1, executions: 0 });
      const other = await scaffoldTask(seed.db, { withWorker: false });
      await seed.db.insert(members).values({
        id: randomUUID(),
        organizationId: f.accountId,
        userId: other.userId,
        role: "member",
        createdAt: new Date(),
      });
      const authorize = vi.fn<CapabilityHandler["authorize"]>(
        async (tx, { target, actor }, { mode }) => {
          if (actor.uncUserId !== f.userId) return { refused: "target_unauthorized" };
          if (mode === "replay") return { ok: true };
          const [state] = await tx
            .select()
            .from(actionStates)
            .where(eq(actionStates.id, target.targetId));
          return state?.generation === target.generation
            ? { ok: true }
            : { refused: "stale_generation" };
        },
      );
      const result = { accepted: true, winner: randomUUID(), generation: bumpGeneration ? 2 : 1 };
      const execute = vi.fn<CapabilityHandler["execute"]>(async (tx) => {
        await tx
          .update(actionStates)
          .set({
            generation: sql`${actionStates.generation} + ${bumpGeneration ? 1 : 0}`,
            executions: sql`${actionStates.executions} + 1`,
          })
          .where(eq(actionStates.id, targetId));
        return result;
      });
      registerCapabilityHandler(kind, { authorize, execute });
      // No task target: a common task-row lock must not hide a missing action-key lock.
      const target = signCapabilityTarget({
        kind,
        targetId,
        generation: 1,
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      const admissions = [];
      for (let index = 0; index < 2; index++) {
        const input = f.occurrence();
        input.eventClass = "capability_press";
        input.envelope.type = "press";
        input.capabilityTarget = target;
        input.envelope.actor = {
          providerUserId: "presser",
          uncUserId: index === 1 && unauthorizedLoser ? other.userId : f.userId,
          isBot: false,
          machine: false,
        };
        admissions.push(await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, input)));
      }
      const a = admissions[0];
      const b = admissions[1];
      if (!a?.deliveryId || !b?.deliveryId) throw new Error("Missing press admissions");
      expect(a.receiptId).not.toBe(b.receiptId);
      const gate = await installTriggerGate(
        keeper,
        "integration_receipts",
        "UPDATE",
        `NEW.id = '${a.receiptId}' AND NEW.action_result IS NOT NULL`,
      );
      await gate.close();
      const winner = processIntegrationDelivery(first.db, a.deliveryId);
      const observed = Promise.allSettled([winner]);
      let loser: Promise<void> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: winner })).toContain(keeper.pid);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(
          await env.readCommitted(
            "SELECT generation, executions FROM inbox_test_action_states WHERE id = $1",
            [targetId],
          ),
        ).toEqual([{ generation: 1, executions: 0 }]);
        loser = processIntegrationDelivery(second.db, b.deliveryId);
        const both = Promise.allSettled([winner, loser]);
        expect(await env.waitUntilBlocked(second, { operation: loser })).toContain(first.pid);
        const [blocked] = await env.readCommitted<{ query: string }>(
          "SELECT query FROM pg_stat_activity WHERE pid = $1",
          [second.pid],
        );
        expect(blocked?.query).toContain("pg_advisory_xact_lock");
        expect(
          await env.readCommitted(
            "SELECT action_key FROM integration_receipts WHERE id IN ($1,$2) AND action_key IS NOT NULL",
            [a.receiptId, b.receiptId],
          ),
        ).toEqual([]);
        await gate.open();
        expect((await both).map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(authorize).toHaveBeenCalledTimes(2);
        expect(authorize.mock.calls.map((call) => call[2].mode)).toEqual(["execute", "replay"]);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(
          await env.readCommitted(
            "SELECT generation, executions FROM inbox_test_action_states WHERE id = $1",
            [targetId],
          ),
        ).toEqual([{ generation: bumpGeneration ? 2 : 1, executions: 1 }]);
        expect(
          await env.readCommitted(
            "SELECT status, decision, reason FROM integration_inbox_deliveries WHERE id = $1",
            [a.deliveryId],
          ),
        ).toEqual([{ status: "settled", decision: "action", reason: null }]);
        expect(
          await env.readCommitted(
            "SELECT status, decision, reason FROM integration_inbox_deliveries WHERE id = $1",
            [b.deliveryId],
          ),
        ).toEqual([
          {
            status: "settled",
            decision: unauthorizedLoser ? "refused" : "action",
            reason: unauthorizedLoser ? "target_unauthorized" : "already_applied",
          },
        ]);
        expect(
          await env.readCommitted(
            "SELECT id, action_result FROM integration_receipts WHERE id IN ($1,$2) ORDER BY id",
            [a.receiptId, b.receiptId],
          ),
        ).toEqual(
          [
            { id: a.receiptId, action_result: result },
            { id: b.receiptId, action_result: unauthorizedLoser ? null : result },
          ].sort((left, right) => left.id.localeCompare(right.id)),
        );
        expect(
          await env.readCommitted(
            "SELECT id FROM integration_receipts WHERE id IN ($1,$2) AND action_key IS NOT NULL",
            [a.receiptId, b.receiptId],
          ),
        ).toEqual([{ id: a.receiptId }]);
        await processIntegrationDelivery(first.db, b.deliveryId);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(
          await env.readCommitted("SELECT id FROM tasks WHERE loop_revision_id = $1", [
            f.revisionId,
          ]),
        ).toEqual([]);
      } finally {
        await gate.open();
        await Promise.allSettled([winner, ...(loser ? [loser] : [])]);
        await observed;
        await gate.drop();
      }
    });
  }
  describe("prepared actor-scoped capability presses", () => {
    async function mappedOwners() {
      const f = await fixture(null, "fixture-mapped-press");
      const other = await scaffoldTask(seed.db, { withWorker: false });
      await seed.db.insert(members).values({
        id: randomUUID(),
        organizationId: f.accountId,
        userId: other.userId,
        role: "member",
        createdAt: new Date(),
      });
      const owners = [
        { id: randomUUID(), accountId: f.accountId, userId: f.userId },
        { id: randomUUID(), accountId: f.accountId, userId: other.userId },
      ] as const;
      await seed.db.insert(pressActors).values([...owners]);
      return { ...f, owners };
    }
    type Mapped = Awaited<ReturnType<typeof mappedOwners>>;
    type Target = ReturnType<typeof signCapabilityTarget>;
    type Owner = Mapped["owners"][number];

    async function admitPress(f: Mapped, owner: Owner, target: Target) {
      const input = f.occurrence();
      input.eventClass = "capability_press";
      input.envelope.type = "press";
      input.envelope.actor = {
        providerUserId: owner.id,
        uncUserId: owner.userId,
        isBot: false,
        machine: false,
      };
      input.capabilityTarget = target;
      const admitted = await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, input));
      if (!admitted.deliveryId) throw new Error("mapped press admission missing delivery");
      return { ...admitted, deliveryId: admitted.deliveryId };
    }
    function signedTarget(kind: string, taskId?: string) {
      return signCapabilityTarget({
        kind,
        targetId: randomUUID(),
        generation: 1,
        exp: Math.floor(Date.now() / 1000) + 3600,
        ...(taskId ? { taskId } : {}),
      });
    }
    const recordExecution: CapabilityHandler["execute"] = async (tx, input) => {
      const userId = input.actor.uncUserId;
      if (!userId) throw new Error("effective mapped actor missing");
      expect(input.occurrence.envelope.actor.uncUserId).toBe(userId);
      await tx
        .insert(pressExecutions)
        .values({
          id: `${input.target.targetId}:${userId}`,
          targetId: input.target.targetId,
          userId,
          executions: 1,
        })
        .onConflictDoUpdate({
          target: pressExecutions.id,
          set: { executions: sql`${pressExecutions.executions} + 1` },
        });
      return { owner: userId };
    };
    function executions(targetId: string) {
      return env.readCommitted<{ user_id: string; executions: number }>(
        "SELECT user_id, executions FROM inbox_test_press_executions WHERE target_id = $1 ORDER BY user_id",
        [targetId],
      );
    }
    function delivery(id: string) {
      return env.readCommitted<{ decision: string; reason: string | null; status: string }>(
        "SELECT decision, reason, status FROM integration_inbox_deliveries WHERE id = $1",
        [id],
      );
    }

    for (const sameOwner of [false, true]) {
      it(`maps concurrent owners to ${sameOwner ? "one authorized action replay" : "distinct actor action keys"}`, async () => {
        const f = await mappedOwners();
        const kind = `actor-race:${randomUUID()}`;
        const execute = vi.fn<CapabilityHandler["execute"]>(recordExecution);
        const authorize = vi.fn<CapabilityHandler["authorize"]>((_tx, context) => {
          expect(context.actor.uncUserId).toBe(context.occurrence.envelope.actor.uncUserId);
          return Promise.resolve({ ok: true });
        });
        registerCapabilityHandler(kind, { actorScoped: true, authorize, execute });
        // No common task-row lock: only the actor-scoped action lock may deduplicate these presses.
        const target = signedTarget(kind);
        const a = await admitPress(f, f.owners[0], target);
        const b = await admitPress(f, sameOwner ? f.owners[0] : f.owners[1], target);
        expect(a.receiptId).not.toBe(b.receiptId);
        const gate = await installTriggerGate(
          keeper,
          "integration_receipts",
          "UPDATE",
          `NEW.id IN ('${a.receiptId}', '${b.receiptId}') AND NEW.action_result IS NOT NULL`,
        );
        await gate.close();
        const leading = processIntegrationDelivery(first.db, a.deliveryId);
        const observed = Promise.allSettled([leading]);
        let trailing: Promise<void> | undefined;
        try {
          expect(await env.waitUntilBlocked(first, { operation: leading })).toContain(keeper.pid);
          trailing = processIntegrationDelivery(second.db, b.deliveryId);
          const both = Promise.allSettled([leading, trailing]);
          const blockers = await env.waitUntilBlocked(second, { operation: trailing });
          if (sameOwner) {
            expect(blockers).toContain(first.pid);
            const [waiting] = await env.readCommitted<{ query: string }>(
              "SELECT query FROM pg_stat_activity WHERE pid = $1",
              [second.pid],
            );
            expect(waiting?.query).toContain("pg_advisory_xact_lock");
          } else {
            expect(blockers).toContain(keeper.pid);
          }
          expect(execute).toHaveBeenCalledTimes(sameOwner ? 1 : 2);
          expect(await executions(target.targetId)).toEqual([]);
          await gate.open();
          expect((await both).map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
          expect(authorize.mock.calls.map((call) => call[2].mode)).toEqual(
            sameOwner ? ["execute", "replay"] : ["execute", "execute"],
          );
          const expectedOwners = sameOwner
            ? [f.owners[0].userId]
            : f.owners.map((owner) => owner.userId);
          expect(await executions(target.targetId)).toEqual(
            expectedOwners.sort().map((user_id) => ({ user_id, executions: 1 })),
          );
          const receipts = await env.readCommitted<{
            action_key: string | null;
            action_result: { owner: string };
          }>(
            "SELECT action_key, action_result FROM integration_receipts WHERE id IN ($1,$2) ORDER BY id",
            [a.receiptId, b.receiptId],
          );
          const keys = receipts.flatMap((row) => (row.action_key ? [row.action_key] : []));
          expect(keys).toHaveLength(sameOwner ? 1 : 2);
          expect(new Set(keys).size).toBe(sameOwner ? 1 : 2);
          expect(receipts.map((row) => row.action_result.owner).sort()).toEqual(
            (sameOwner ? [f.owners[0].userId, f.owners[0].userId] : expectedOwners).sort(),
          );
          expect(await delivery(b.deliveryId)).toEqual([
            {
              status: "settled",
              decision: "action",
              reason: sameOwner ? "already_applied" : null,
            },
          ]);
        } finally {
          await gate.open();
          await Promise.allSettled([leading, ...(trailing ? [trailing] : [])]);
          await observed;
          await gate.drop();
        }
      });
    }

    for (const change of ["remap", "revoke"] as const) {
      it(`refuses an actor ${change} committed while the press waits in prelock`, async () => {
        const f = await mappedOwners();
        const kind = `mapped-${change}:${randomUUID()}`;
        const target = signedTarget(kind);
        await seed.db
          .insert(actionStates)
          .values({ id: target.targetId, generation: 1, executions: 0 });
        const execute = vi.fn<CapabilityHandler["execute"]>(recordExecution);
        const authorize = vi.fn<CapabilityHandler["authorize"]>(() =>
          Promise.resolve({ ok: true }),
        );
        const prepare = vi.fn<NonNullable<CapabilityHandler["prepare"]>>((_tx, context) => {
          expect(context.actor.uncUserId).toBe(f.owners[0].userId);
          return Promise.resolve<CapabilityPreparation>({
            prelock: async (tx) => {
              await tx
                .select()
                .from(actionStates)
                .where(eq(actionStates.id, target.targetId))
                .for("update");
            },
          });
        });
        registerCapabilityHandler(kind, { actorScoped: true, prepare, authorize, execute });
        const a = await admitPress(f, f.owners[0], target);
        await keeper.query("BEGIN");
        await keeper.query("SELECT id FROM inbox_test_action_states WHERE id = $1 FOR UPDATE", [
          target.targetId,
        ]);
        const pressing = processIntegrationDelivery(first.db, a.deliveryId);
        const observed = Promise.allSettled([pressing]);
        let held = true;
        try {
          expect(await env.waitUntilBlocked(first, { operation: pressing })).toContain(keeper.pid);
          expect(prepare).toHaveBeenCalledTimes(1);
          // Mapping locks must follow the handler's prefix; this writer can commit while it waits.
          await second.db
            .update(pressActors)
            .set({ userId: change === "remap" ? f.owners[1].userId : null })
            .where(eq(pressActors.id, f.owners[0].id));
          await keeper.query("COMMIT");
          held = false;
          expect((await observed)[0].status).toBe("fulfilled");
          expect(await delivery(a.deliveryId)).toEqual([
            {
              status: "settled",
              decision: "ignored",
              reason: "context_only",
            },
          ]);
          expect(await executions(target.targetId)).toEqual([]);
          expect(execute).not.toHaveBeenCalled();
          expect(authorize).not.toHaveBeenCalled();
          expect(
            await env.readCommitted(
              "SELECT action_key, action_result FROM integration_receipts WHERE id = $1",
              [a.receiptId],
            ),
          ).toEqual([{ action_key: null, action_result: null }]);
        } finally {
          if (held) await keeper.query("ROLLBACK");
          await observed;
        }
      });
    }

    it("takes cancellation owner rows before the target task, without a deadlock", async () => {
      const f = await mappedOwners();
      await updateTaskPolicy(seed.db, f.taskId, {
        deliveryCode: "not_required",
        validationEffort: "off",
      });
      await installLegacyTaskStatusPreset(seed.db, f.taskId, "running");
      const result = await seedSubmittedResultV2(seed.db, f.taskId);
      const ownerTaskId = randomUUID();
      await createTaskWithLifecycle(seed.db, {
        task: withTaskExecutionPolicy({
          id: ownerTaskId,
          projectId: f.projectId,
          number: f.taskNumber + 1,
          workflowId: f.workflowId,
          slug: `reviewer-${ownerTaskId.slice(0, 12)}`,
          title: "External reviewer owner",
          content: "Owns the live validator.",
          createdBy: f.userId,
          deliveryCode: "not_required",
          resultRequirement: "optional",
        }),
        commandId: `reviewer-owner:${ownerTaskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: f.projectId },
      });
      const topology = await createValidatorTopology(
        seed.db,
        { ...f, taskId: ownerTaskId },
        { count: 1 },
      );
      const reviewer = topology.validators[0];
      if (!reviewer) throw new Error("external reviewer missing");
      const round = await seedValidationRound(seed.db, f, {
        target: { targetKind: "result", ...result },
        passes: [
          {
            kind: "result",
            requestedRoleId: reviewer.roleId,
            requestedRoleSlug: reviewer.roleName,
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
            validatorAgentId: reviewer.agent.id,
          },
        ],
      });
      const kind = `prepared-cancel:${randomUUID()}`;
      const target = signedTarget(kind, f.taskId);
      const execute = vi.fn<CapabilityHandler["execute"]>(recordExecution);
      const prepare = vi.fn<NonNullable<CapabilityHandler["prepare"]>>(async (tx) => {
        const prepared = await prepareResultReviewTransaction(tx, {
          taskId: f.taskId,
          ...result,
          decision: "accept",
        });
        expect(prepared.ownerTaskIds).toContain(ownerTaskId);
        return { prelock: (ownerTx) => prelockResultReviewTransaction(ownerTx, prepared) };
      });
      registerCapabilityHandler(kind, {
        prepare,
        execute,
        authorize: async (tx) => {
          const [state] = await tx
            .select({ phase: taskStates.phase })
            .from(taskStates)
            .where(eq(taskStates.taskId, f.taskId));
          return state?.phase === "closed" ? { refused: "task_closed" } : { ok: true };
        },
      });
      const a = await admitPress(f, f.owners[0], target);
      const beforeDeadlocks = await deadlockCount(env, [first, second]);
      await keeper.query("BEGIN");
      await keeper.query("SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE", [
        ownerTaskId,
      ]);
      const cancelling = claimTaskCloseTransition(first.db, f.taskId, {
        commandId: `prefix-cancel:${f.taskId}`,
        ingress: "mcp_agent",
        status: "cancelled",
        cause: "agent",
      });
      const observed = Promise.allSettled([cancelling]);
      let pressing: Promise<void> | undefined;
      let held = true;
      try {
        // Cancellation owns the reviewer task and waits at its task-state row.
        expect(await env.waitUntilBlocked(first, { operation: cancelling })).toContain(keeper.pid);
        pressing = processIntegrationDelivery(second.db, a.deliveryId);
        const both = Promise.allSettled([cancelling, pressing]);
        expect(await env.waitUntilBlocked(second, { operation: pressing })).toContain(first.pid);
        // An inverted dispatcher task-before-prelock order would already own the child here.
        expect(
          await nowaitProbe(seed, "SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
            f.taskId,
          ]),
        ).toBe("acquired");
        expect(await executions(target.targetId)).toEqual([]);
        await keeper.query("COMMIT");
        held = false;
        expect((await both).map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(await delivery(a.deliveryId)).toEqual([
          {
            status: "settled",
            decision: "refused",
            reason: "task_closed",
          },
        ]);
        expect(execute).not.toHaveBeenCalled();
        expect(
          await env.readCommitted("SELECT phase, outcome FROM task_states WHERE task_id = $1", [
            f.taskId,
          ]),
        ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
        expect(
          await env.readCommitted("SELECT state FROM result_attempts WHERE id = $1", [
            result.attemptId,
          ]),
        ).toEqual([{ state: "cancelled" }]);
        expect(
          await env.readCommitted("SELECT status FROM validation_rounds WHERE id = $1", [
            round.roundId,
          ]),
        ).toEqual([{ status: "cancelled" }]);
        expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
      } finally {
        if (held) await keeper.query("ROLLBACK");
        await Promise.allSettled([cancelling, ...(pressing ? [pressing] : [])]);
        await observed;
      }
    });

    it("supersedes only the pressing owner's prior offer through the real channel capabilities", async () => {
      const f = await mappedOwners();
      const kind = `breakout-capabilities:${randomUUID()}`;
      const offer1 = signedTarget(kind, f.taskId);
      const offer2 = signedTarget(kind, f.taskId);
      const conversation = (offer: string, owner: string) => `offer:${offer}:owner:${owner}`;
      for (const offer of [offer1, offer2])
        for (const owner of f.owners) {
          setFixtureChannelDestination(
            f.identity.connectionKey,
            conversation(offer.targetId, owner.userId),
            {
              privacy: "private",
              ownerUserId: owner.userId,
              accessRevision: null,
              bindingRevision: null,
            },
          );
        }
      const execute = vi.fn<CapabilityHandler["execute"]>(async (tx, input) => {
        const prior = await tx
          .select({ id: taskChannels.id, coordinates: taskChannels.coordinates })
          .from(taskChannels)
          .where(
            and(
              eq(taskChannels.taskId, f.taskId),
              eq(taskChannels.side, true),
              eq(taskChannels.ownerUserId, input.actor.uncUserId ?? ""),
              eq(taskChannels.status, "active"),
            ),
          );
        for (const channel of prior) {
          if (
            channel.coordinates.conversation !==
            conversation(input.target.targetId, input.actor.uncUserId ?? "")
          )
            await input.channels.close(channel.id, "superseded_offer");
        }
        const attached = await input.channels.attach(0);
        await recordExecution(tx, input);
        return { channelId: attached.channelId, owner: input.actor.uncUserId ?? "" };
      });
      registerCapabilityHandler(kind, {
        actorScoped: true,
        authorize: () => Promise.resolve({ ok: true }),
        execute,
        prepare: async (tx, input) => {
          const owner = input.actor.uncUserId ?? "";
          const next = conversation(input.target.targetId, owner);
          const prior = await tx
            .select({ id: taskChannels.id, coordinates: taskChannels.coordinates })
            .from(taskChannels)
            .where(
              and(
                eq(taskChannels.taskId, f.taskId),
                eq(taskChannels.side, true),
                eq(taskChannels.ownerUserId, owner),
                eq(taskChannels.status, "active"),
              ),
            );
          return {
            attachments: [
              {
                loopRevisionId: f.revisionId,
                channel: {
                  provider: "fixture-channel",
                  kind: "dm",
                  destination: { connectionKey: f.identity.connectionKey, conversation: next },
                  result: false,
                  triggerOrigin: false,
                },
              },
            ],
            closeChannelIds: prior
              .filter((channel) => channel.coordinates.conversation !== next)
              .map((channel) => channel.id),
          };
        },
      });
      const original = await admitPress(f, f.owners[0], offer1);
      await processIntegrationDelivery(seed.db, original.deliveryId);
      const [old] = await env.readCommitted<{ id: string }>(
        "SELECT id FROM task_channels WHERE task_id = $1 AND owner_user_id = $2",
        [f.taskId, f.owners[0].userId],
      );
      if (!old) throw new Error("original side channel missing");
      const a = await admitPress(f, f.owners[0], offer2);
      const b = await admitPress(f, f.owners[1], offer2);
      const closeCounter = await installAttemptCounter(
        keeper,
        "task_channels",
        "UPDATE",
        `OLD.id = '${old.id}' AND OLD.status <> 'closed' AND NEW.status = 'closed'`,
      );
      const gate = await installTriggerGate(
        keeper,
        "integration_receipts",
        "UPDATE",
        `NEW.id = '${a.receiptId}' AND NEW.action_result IS NOT NULL`,
      );
      await gate.close();
      const firstOwner = processIntegrationDelivery(first.db, a.deliveryId);
      const observed = Promise.allSettled([firstOwner]);
      let secondOwner: Promise<void> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: firstOwner })).toContain(keeper.pid);
        secondOwner = processIntegrationDelivery(second.db, b.deliveryId);
        const both = Promise.allSettled([firstOwner, secondOwner]);
        expect(await env.waitUntilBlocked(second, { operation: secondOwner })).toContain(first.pid);
        expect(
          await env.readCommitted("SELECT status FROM task_channels WHERE id = $1", [old.id]),
        ).toEqual([{ status: "active" }]);
        await gate.open();
        expect((await both).map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
        const channels = await env.readCommitted<{
          id: string;
          owner_user_id: string;
          status: string;
          side: boolean;
          privacy: string;
          coordinates: { conversation: string };
        }>(
          "SELECT id, owner_user_id, status, side, privacy, coordinates FROM task_channels WHERE task_id = $1 ORDER BY id",
          [f.taskId],
        );
        expect(channels).toHaveLength(3);
        expect(channels.find((channel) => channel.id === old.id)).toMatchObject({
          owner_user_id: f.owners[0].userId,
          status: "closed",
          side: true,
          privacy: "private",
        });
        for (const owner of f.owners) {
          expect(
            channels.filter(
              (channel) => channel.owner_user_id === owner.userId && channel.status === "active",
            ),
          ).toEqual([
            expect.objectContaining({
              side: true,
              privacy: "private",
              coordinates: {
                connectionKey: f.identity.connectionKey,
                conversation: conversation(offer2.targetId, owner.userId),
              },
            }),
          ]);
        }
        expect(await closeCounter.count()).toBe(1);
        expect(await executions(offer2.targetId)).toEqual(
          f.owners
            .map((owner) => owner.userId)
            .sort()
            .map((user_id) => ({ user_id, executions: 1 })),
        );
        const repeated = await admitPress(f, f.owners[0], offer2);
        await processIntegrationDelivery(second.db, repeated.deliveryId);
        expect(await delivery(repeated.deliveryId)).toEqual([
          {
            status: "settled",
            decision: "action",
            reason: "already_applied",
          },
        ]);
        expect(execute).toHaveBeenCalledTimes(3); // offer 1 for X, then offer 2 for X and Y
        expect(await closeCounter.count()).toBe(1);
        const currentX = channels.find(
          (channel) => channel.owner_user_id === f.owners[0].userId && channel.status === "active",
        );
        if (!currentX) throw new Error("owner X current channel missing");
        const forbiddenKind = `foreign-channel-close:${randomUUID()}`;
        const forbiddenExecute = vi.fn<CapabilityHandler["execute"]>(async (_tx, input) => {
          await input.channels.close(currentX.id, "forbidden_close");
          return null;
        });
        registerCapabilityHandler(forbiddenKind, {
          prepare: () => Promise.resolve({ closeChannelIds: [currentX.id] }),
          authorize: () => Promise.resolve({ ok: true }),
          execute: forbiddenExecute,
        });
        const forbidden = await admitPress(f, f.owners[1], signedTarget(forbiddenKind, f.taskId));
        await processIntegrationDelivery(second.db, forbidden.deliveryId);
        expect(await delivery(forbidden.deliveryId)).toEqual([
          {
            status: "settled",
            decision: "refused",
            reason: "target_unauthorized",
          },
        ]);
        expect(forbiddenExecute).not.toHaveBeenCalled();
        expect(
          await env.readCommitted("SELECT status FROM task_channels WHERE id = $1", [currentX.id]),
        ).toEqual([{ status: "active" }]);
        expect(await closeCounter.count()).toBe(1);
      } finally {
        await gate.open();
        await Promise.allSettled([firstOwner, ...(secondOwner ? [secondOwner] : [])]);
        await observed;
        await gate.drop();
        await closeCounter.drop();
      }
    });
  });
  for (const storage of ["input", "mailbox"] as const) {
    it(`INB-05-EditedTerminalInput: ${storage} close waits for the accepted edit and reopens with one winning input`, async () => {
      const f = await runningOwner();
      const subjectKey = randomUUID();
      const input = { ...f.occurrence(), subjectKey, subjectRevision: "1" };
      const original = await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, input));
      if (!original.deliveryId) throw new Error("Missing original");
      await processIntegrationDelivery(first.db, original.deliveryId);
      if (storage === "mailbox") {
        // Model an undrained accepted follow-up without consuming the subject obligation.
        const { terminallyRemovePendingInput } =
          await import("@/server/engine/pending-input-outbox");
        const [pending] = await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.integrationDeliveryId, original.deliveryId));
        if (!pending) throw new Error("Missing original input");
        await seed.db.transaction(async (tx) => {
          await terminallyRemovePendingInput(tx, {
            identity: { id: pending.id, deliveryAttemptId: null, sentSpawnIncarnationId: null },
            reason: "dropped",
          });
          const [mailbox] = await tx
            .insert(taskInputMailbox)
            .values({
              taskId: f.taskId,
              deliveryId: original.deliveryId ?? "",
              payload: "original",
              sender: { userId: f.userId },
            })
            .returning();
          await tx
            .update(integrationSubjects)
            .set({ pendingInputId: null, mailboxEntryId: mailbox?.id })
            .where(eq(integrationSubjects.canonicalDeliveryId, original.deliveryId ?? ""));
        });
      }
      const editEvent = {
        ...f.occurrence(),
        subjectKey,
        subjectRevision: "2",
        eventClass: "input_mutation" as const,
      };
      editEvent.envelope = { ...editEvent.envelope, type: "edit", text: "edited before close" };
      const edited = await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, editEvent));
      if (!edited.deliveryId) throw new Error("Missing edit");
      const gate = await installTriggerGate(
        keeper,
        "integration_inbox_deliveries",
        "UPDATE",
        `NEW.id = '${edited.deliveryId}' AND NEW.status = 'settled'`,
      );
      await gate.close();
      const editing = processIntegrationDelivery(first.db, edited.deliveryId);
      const observed = Promise.allSettled([editing]);
      let closing: ReturnType<typeof closeOwner> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: editing })).toContain(keeper.pid);
        closing = closeOwner(second.db, f);
        const both = Promise.allSettled([editing, closing]);
        expect(await env.waitUntilBlocked(second, { operation: closing })).toContain(first.pid);
        await gate.open();
        expect((await both).map((row) => row.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(
          await env.readCommitted(
            "SELECT pending_input_id, mailbox_entry_id FROM integration_subjects WHERE canonical_delivery_id = $1",
            [original.deliveryId],
          ),
        ).toEqual([{ pending_input_id: null, mailbox_entry_id: null }]);
        expect(
          await env.readCommitted(
            "SELECT status, input_rearmed_at IS NOT NULL AS rearmed FROM integration_inbox_deliveries WHERE id = $1",
            [edited.deliveryId],
          ),
        ).toEqual([{ status: "pending", rearmed: true }]);
        await finishDisposition(f);
        await retryDelivery(edited.deliveryId);
        await expectSameReopenedOwner(f, edited.deliveryId);
        const [pending] = await env.readCommitted<{ payload: string }>(
          "SELECT payload FROM pending_agent_inputs WHERE integration_delivery_id = $1",
          [edited.deliveryId],
        );
        expect(pending?.payload).toContain("edited before close");
        expect(pending?.payload).toContain("UNTRUSTED");
      } finally {
        await gate.open();
        await Promise.allSettled([editing, ...(closing ? [closing] : [])]);
        await observed;
        await gate.drop();
      }
    });
  }
  it("INB-05-EditedTerminalInput: close first rejects a waiting fresh edit and preserves the accepted original", async () => {
    const f = await runningOwner();
    const subjectKey = randomUUID();
    const original = await seed.db.transaction((tx) =>
      admitPreparedInboxOccurrence(tx, { ...f.occurrence(), subjectKey, subjectRevision: "1" }),
    );
    if (!original.deliveryId) throw new Error("Missing original");
    await processIntegrationDelivery(first.db, original.deliveryId);
    const editEvent = {
      ...f.occurrence(),
      subjectKey,
      subjectRevision: "2",
      eventClass: "input_mutation" as const,
    };
    editEvent.envelope = { ...editEvent.envelope, type: "edit", text: "edit after close" };
    const edited = await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, editEvent));
    if (!edited.deliveryId) throw new Error("Missing edit");
    const gate = await installTriggerGate(
      keeper,
      "task_states",
      "UPDATE",
      `NEW.task_id = '${f.taskId}' AND NEW.phase = 'closed'`,
    );
    await gate.close();
    const closing = closeOwner(first.db, f);
    const observed = Promise.allSettled([closing]);
    let editing: Promise<void> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: closing })).toContain(keeper.pid);
      editing = processIntegrationDelivery(second.db, edited.deliveryId);
      const both = Promise.allSettled([closing, editing]);
      expect(await env.waitUntilBlocked(second, { operation: editing })).toContain(first.pid);
      await gate.open();
      expect((await both).map((row) => row.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(
        await env.readCommitted(
          "SELECT decision, reason FROM integration_inbox_deliveries WHERE id = $1",
          [edited.deliveryId],
        ),
      ).toEqual([{ decision: "ignored", reason: "task_terminal" }]);
      await finishDisposition(f);
      await retryDelivery(original.deliveryId);
      await expectSameReopenedOwner(f, original.deliveryId);
      const [pending] = await env.readCommitted<{ payload: string }>(
        "SELECT payload FROM pending_agent_inputs WHERE integration_delivery_id = $1",
        [original.deliveryId],
      );
      expect(pending?.payload).not.toContain("edit after close");
    } finally {
      await gate.open();
      await Promise.allSettled([closing, ...(editing ? [editing] : [])]);
      await observed;
      await gate.drop();
    }
  });

  describe("outbound claim and settlement races", () => {
    beforeEach(async () => {
      registerFixtureOutboundProvider();
      fixtureOutboundControls.reset();
      await seed.db.delete(integrationOutbox);
    });

    async function outboundChannel(f: Owner, kind: "plain" | "root" | "in_place" = "plain") {
      const coordinates = {
        connectionKey: f.identity.connectionKey,
        ...(kind === "root" ? {} : { conversation: randomUUID() }),
      };
      const [channel] = await seed.db
        .insert(taskChannels)
        .values({
          taskId: f.taskId,
          loopRevisionId: f.revisionId,
          provider: "fixture-outbound",
          kind,
          coordinates,
          logicalKey: channelLogicalKey({
            provider: "fixture-outbound",
            kind,
            destination: coordinates,
            result: kind === "in_place",
            triggerOrigin: false,
          }),
          result: kind === "in_place",
          status: kind === "root" ? "pending" : "active",
        })
        .returning();
      if (!channel) throw new Error("Missing outbound channel");
      return channel;
    }
    function enqueuePost(db: AppDb, f: Owner, channelId: string, text = "explicit post") {
      return db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject: { taskId: f.taskId, channelId },
          op: "post",
          payload: { op: "post", text },
          actor: { kind: "system" },
          idempotencyKey: randomUUID(),
        }),
      );
    }
    async function outboxRow(id: string) {
      const [row] = await seed.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, id));
      if (!row) throw new Error("Missing outbound row");
      return row;
    }
    async function rootFixture(mode: "reopen" | "stop" = "reopen") {
      const f = await runningOwner(mode);
      const channel = await outboundChannel(f, "root");
      const root = await enqueuePost(seed.db, f, channel.id, "initial root post");
      expect(root.op).toBe("create_root");
      return { f, channel, root };
    }
    async function claimOne(db: AppDb) {
      const job = createIntegrationOutboxDispatchJob(db);
      const [claimed] = await job.claim(db, { limit: 1 });
      if (!claimed) throw new Error("Missing dispatch claim");
      return { job, claimed };
    }
    async function drainOutbound(db: AppDb) {
      const job = createIntegrationOutboxDispatchJob(db);
      // Advance only the admission clock; token settlement still uses the DB clock.
      const [clock] = await seed.query<{ now: Date }>("SELECT clock_timestamp() AS now");
      if (!clock) throw new Error("Missing database clock");
      for (let batch = 0; batch < 10; batch++) {
        const claims = await job.claim(db, {
          limit: 32,
          now: new Date(clock.now.getTime() + 2000),
        });
        if (!claims.length) return;
        for (const row of claims) await job.run(row);
      }
      throw new Error("Outbound fixture did not drain");
    }

    async function statusFixture() {
      const f = await runningOwner();
      const slack = await seedSlackIntegration(seed.db, f);
      const logicalKey = randomUUID();
      const [channel] = await seed.db
        .insert(taskChannels)
        .values({
          taskId: f.taskId,
          provider: "slack",
          kind: "thread",
          logicalKey,
          coordinates: {
            installationId: slack.integration.id,
            channel: "CSTATUS",
            thread_ts: "1.0",
          },
          accessRevision: slack.integration.accessRevision,
          bindingRevision: slack.binding.bindingRevision,
          result: true,
        })
        .returning();
      if (!channel) throw new Error("Slack status channel missing");
      await seed.db
        .update(tasks)
        .set({ integrationOriginChannelKey: logicalKey })
        .where(eq(tasks.id, f.taskId));
      await seed.db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, f.taskId))
          .for(TASK_ROW_LOCK);
        await refreshChannelStatusSnapshots(tx, f.taskId);
      });
      await seed.db.transaction((tx) => requestChannelStatusRefresh(tx, f.taskId));
      const [agent] = await seed.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
      if (!agent?.lastLifecycleEventId) throw new Error("projector agent head missing");
      expect(agent.state).toBe("working");
      return { ...f, channel, agent };
    }
    type StatusFixture = Awaited<ReturnType<typeof statusFixture>>;
    function projectIdle(db: AppDb, f: StatusFixture, state: "idle" | "working" = "idle") {
      return db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: f.taskId,
          agentId: f.agent.id,
          previousLifecycleEventId: f.agent.lastLifecycleEventId,
          dedupeKey: `status-projector:${randomUUID()}`,
          source: "runtime",
          payload: {
            type: "AgentLifecycleStateChanged",
            agentId: f.agent.id,
            runtimeId: f.agent.runtimeId,
            executionGeneration: f.agent.executionGeneration,
            spawnIncarnationId: f.agent.turnIncarnationId,
            turnEpoch: f.agent.turnEpoch,
            state,
            stateSource: "control_plane",
          },
        }),
      );
    }
    function statusDemand(taskId: string) {
      return env.readCommitted(
        "SELECT task_id FROM integration_status_refreshes WHERE task_id = $1",
        [taskId],
      );
    }
    function statusSnapshot(channelId: string) {
      return env.readCommitted<{ status_snapshot: ChannelStatusSnapshot }>(
        "SELECT status_snapshot FROM task_channels WHERE id = $1",
        [channelId],
      );
    }
    function latestStatus(channelId: string) {
      return env.readCommitted<{ payload: { snapshot: ChannelStatusSnapshot } }>(
        "SELECT payload FROM integration_outbox WHERE channel_id = $1 AND op = 'status' ORDER BY lifecycle_seq DESC LIMIT 1",
        [channelId],
      );
    }

    async function pollWithoutDriverErrors(poll: () => Promise<void>) {
      const { instrumentPostgresPool } = await import("../helpers/postgres");
      const trace = instrumentPostgresPool(second.db.$client);
      trace.start();
      try {
        await poll();
        expect(trace.queries.length).toBeGreaterThan(0);
        expect(trace.queries.filter(({ errorCode }) => errorCode !== undefined)).toEqual([]);
      } finally {
        trace.restore();
      }
    }

    it("a status poll skips a task-first append while the terminal owner still serializes", async () => {
      const f = await statusFixture();
      const closeSession = await env.session("terminal close owner");
      firstQueries.length = 0;
      secondQueries.length = 0;
      const gate = await installTriggerGate(
        keeper,
        "integration_status_refreshes",
        "UPDATE",
        `NEW.task_id = '${f.taskId}'`,
        "AFTER",
      );
      const deadlocks = await deadlockCount(env, [closeSession, first, second]);
      await gate.close();
      const projecting = projectIdle(first.db, f);
      const observed = Promise.allSettled([projecting]);
      let closing: ReturnType<typeof closeOwner> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: projecting })).toContain(keeper.pid);
        // Real append must acquire task → task_states before its agent and status leaf.
        expect(
          await nowaitProbe(seed, "SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
            f.taskId,
          ]),
        ).toBe("locked");
        expect(
          await nowaitProbe(seed, "SELECT id FROM task_channels WHERE id = $1 FOR UPDATE NOWAIT", [
            f.channel.id,
          ]),
        ).toBe("acquired");
        expect(
          await nowaitProbe(
            seed,
            "SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE NOWAIT",
            [f.taskId],
          ),
        ).toBe("locked");
        const taskLock = firstQueries.findIndex(
          (query) => query.includes('from "tasks"') && query.includes("for no key update"),
        );
        const stateLock = firstQueries.findIndex(
          (query) => query.includes('from "task_states"') && query.includes("for update"),
        );
        const agentLock = firstQueries.findIndex(
          (query) => query.includes('from "agents"') && query.includes("for update"),
        );
        const leafWrite = firstQueries.findIndex((query) =>
          query.includes('insert into "integration_status_refreshes"'),
        );
        expect(taskLock).toBeGreaterThanOrEqual(0);
        expect(stateLock).toBeGreaterThan(taskLock);
        expect(agentLock).toBeGreaterThan(stateLock);
        expect(leafWrite).toBeGreaterThan(agentLock);
        await second.query("SET lock_timeout = '1s'");
        await pollWithoutDriverErrors(() => materializeChannelStatusRefresh(second.db, f.taskId));
        expect(
          secondQueries.some((q) => /from "tasks".*for no key update skip locked/.test(q)),
        ).toBe(true);
        expect(await statusDemand(f.taskId)).toEqual([{ task_id: f.taskId }]);
        closing = closeOwner(closeSession.db, f);
        const all = Promise.allSettled([projecting, closing]);
        expect(await env.waitUntilBlocked(closeSession, { operation: closing })).toContain(
          first.pid,
        );
        expect(await statusSnapshot(f.channel.id)).toMatchObject([
          { status_snapshot: { phase: "execute", activity: "working" } },
        ]);
        await gate.open();
        const completed = await all;
        expect(await deadlockCount(env, [closeSession, first, second])).toBe(deadlocks);
        for (const result of completed) if (result.status === "rejected") throw result.reason;
        expect((await projecting).applied).toBe(true);
        await materializeChannelStatusRefresh(second.db, f.taskId);
        expect(await statusDemand(f.taskId)).toEqual([]);
        expect(
          await env.readCommitted("SELECT phase, outcome FROM task_states WHERE task_id = $1", [
            f.taskId,
          ]),
        ).toEqual([{ phase: "closed", outcome: "success" }]);
        expect(await statusSnapshot(f.channel.id)).toMatchObject([
          { status_snapshot: { phase: "closed", outcome: "success", activity: "rest" } },
        ]);
        expect(await latestStatus(f.channel.id)).toMatchObject([
          { payload: { snapshot: { phase: "closed", outcome: "success", activity: "rest" } } },
        ]);
      } finally {
        await gate.open();
        await Promise.allSettled([projecting, ...(closing ? [closing] : [])]);
        await second.query("RESET lock_timeout");
        await observed;
        await gate.drop();
        await closeSession.end();
      }
    });

    it("rotates the locked oldest status demand so the next poll processes the unlocked task", async () => {
      const busy = await statusFixture();
      const ready = await statusFixture();
      await seed.db.update(agents).set({ state: "idle" }).where(eq(agents.id, busy.agent.id));
      for (const [taskId, updatedAt] of [
        [busy.taskId, new Date(0)],
        [ready.taskId, new Date(1000)],
      ] as const) {
        await seed.db
          .update(integrationStatusRefreshes)
          .set({ updatedAt })
          .where(eq(integrationStatusRefreshes.taskId, taskId));
      }
      const job = createChannelStatusRefreshJob(second.db);
      const pollOne = async (taskId: string) => {
        const [claim] = await job.claim(second.db, { limit: 1 });
        expect(claim).toEqual({ taskId });
        await job.run({ taskId });
      };
      await keeper.query("BEGIN");
      try {
        await keeper.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [busy.taskId]);
        await second.query("SET lock_timeout = '1s'");
        await pollWithoutDriverErrors(() => pollOne(busy.taskId));
        expect(await statusDemand(busy.taskId)).toEqual([{ task_id: busy.taskId }]);
        expect(await statusSnapshot(busy.channel.id)).toMatchObject([
          { status_snapshot: { activity: "working" } },
        ]);
        await pollOne(ready.taskId);
        expect(await statusDemand(ready.taskId)).toEqual([]);
        expect(await statusDemand(busy.taskId)).toEqual([{ task_id: busy.taskId }]);
      } finally {
        await keeper.query("ROLLBACK");
        await second.query("RESET lock_timeout");
      }
      await materializeChannelStatusRefresh(second.db, busy.taskId);
      expect(await statusDemand(busy.taskId)).toEqual([]);
      expect(await statusSnapshot(busy.channel.id)).toMatchObject([
        { status_snapshot: { activity: "rest" } },
      ]);
    });

    it("retires orphaned status demand after the task is deleted", async () => {
      const { taskId } = await scaffoldTask(seed.db, { withWorker: false });
      await requestChannelStatusRefresh(seed.db, taskId);
      expect(
        await seed.db.delete(tasks).where(eq(tasks.id, taskId)).returning({ id: tasks.id }),
      ).toEqual([{ id: taskId }]);
      expect(await statusDemand(taskId)).toEqual([{ task_id: taskId }]);
      await materializeChannelStatusRefresh(second.db, taskId);
      expect(await statusDemand(taskId)).toEqual([]);
    });

    it("does not try the task lock for an already consumed status demand", async () => {
      const f = await statusFixture();
      await materializeChannelStatusRefresh(seed.db, f.taskId);
      await keeper.query("BEGIN");
      try {
        await keeper.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [f.taskId]);
        secondQueries.length = 0;
        await pollWithoutDriverErrors(() => materializeChannelStatusRefresh(second.db, f.taskId));
        // An absent demand stops at the candidate query, without taking a leaf lock or rotating.
        expect(secondQueries.map((query) => query.trim().toLowerCase())).toMatchObject([
          "begin",
          expect.stringContaining('from "integration_status_refreshes"'),
          "commit",
        ]);
        expect(await statusDemand(f.taskId)).toEqual([]);
      } finally {
        await keeper.query("ROLLBACK");
      }
    });

    it("a leaf upsert waiting behind the sweep delete leaves fresh demand for the newest activity", async () => {
      const f = await statusFixture();
      firstQueries.length = 0;
      secondQueries.length = 0;
      const deadlocks = await deadlockCount(env, [first, second]);
      await keeper.query("BEGIN");
      await keeper.query("SELECT id FROM task_channels WHERE id = $1 FOR UPDATE", [f.channel.id]);
      const materializing = materializeChannelStatusRefresh(second.db, f.taskId);
      const observed = Promise.allSettled([materializing]);
      let projecting: Promise<void> | undefined;
      let held = true;
      try {
        expect(await env.waitUntilBlocked(second, { operation: materializing })).toContain(
          keeper.pid,
        );
        expect(secondQueries.at(-1)).toContain('from "task_channels"');
        expect(secondQueries.at(-1)).toContain("for update");
        expect(
          secondQueries.some(
            (query) =>
              query.includes('from "integration_status_refreshes"') && query.includes("for update"),
          ),
        ).toBe(true);
        // Exercise the shared leaf API itself: full append owns task first and cannot reach
        // its leaf while the sweep owns that task. This fixture change models a late producer.
        projecting = first.db.transaction(async (tx) => {
          await tx.update(agents).set({ state: "idle" }).where(eq(agents.id, f.agent.id));
          await requestChannelStatusRefresh(tx, f.taskId);
        });
        const both = Promise.allSettled([materializing, projecting]);
        expect(await env.waitUntilBlocked(first, { operation: projecting })).toContain(second.pid);
        expect(firstQueries.at(-1)).toContain('insert into "integration_status_refreshes"');
        expect(
          await env.readCommitted("SELECT state FROM agents WHERE id = $1", [f.agent.id]),
        ).toEqual([{ state: "working" }]);
        expect(await statusSnapshot(f.channel.id)).toMatchObject([
          { status_snapshot: { phase: "execute", activity: "working" } },
        ]);
        await keeper.query("COMMIT");
        held = false;
        for (const result of await both) if (result.status === "rejected") throw result.reason;
        expect(
          await env.readCommitted("SELECT state FROM agents WHERE id = $1", [f.agent.id]),
        ).toEqual([{ state: "idle" }]);
        // The sweep read committed working state, but cannot consume the blocked producer's write.
        expect(await statusSnapshot(f.channel.id)).toMatchObject([
          { status_snapshot: { phase: "execute", activity: "working" } },
        ]);
        expect(await statusDemand(f.taskId)).toEqual([{ task_id: f.taskId }]);
        await materializeChannelStatusRefresh(second.db, f.taskId);
        expect(await statusDemand(f.taskId)).toEqual([]);
        expect(await statusSnapshot(f.channel.id)).toMatchObject([
          { status_snapshot: { phase: "execute", activity: "rest" } },
        ]);
        expect(await latestStatus(f.channel.id)).toMatchObject([
          { payload: { snapshot: { phase: "execute", activity: "rest" } } },
        ]);
        expect(await deadlockCount(env, [first, second])).toBe(deadlocks);
      } finally {
        if (held) await keeper.query("ROLLBACK");
        await Promise.allSettled([materializing, ...(projecting ? [projecting] : [])]);
        await observed;
      }
    });

    it("real agent append and dormancy wake share the task-state prefix and both commit", async () => {
      const f = await statusFixture();
      await projectIdle(seed.db, f);
      const now = new Date();
      await updateTaskPolicy(seed.db, f.taskId, {
        kind: "collab",
        origin: "channel",
        deliveryCode: "not_required",
        dormancyStartedAt: now,
        dormantReleasedAt: null,
      });
      const owners = await seed.db.select().from(agents).where(eq(agents.taskId, f.taskId));
      expect(
        (await applyDormancyPark(seed.db, { taskId: f.taskId, now, anchor: now, agents: owners }))
          .parked,
      ).toBe(true);
      const [agent] = await seed.db.select().from(agents).where(eq(agents.id, f.agent.id));
      if (!agent) throw new Error("dormant agent missing");
      const dormant = { ...f, agent };
      expect(
        await env.readCommitted("SELECT phase, assess_mode FROM task_states WHERE task_id = $1", [
          f.taskId,
        ]),
      ).toEqual([{ phase: "assess", assess_mode: "dormant" }]);
      const gate = await installTriggerGate(
        keeper,
        "integration_status_refreshes",
        "UPDATE",
        `NEW.task_id = '${f.taskId}'`,
        "AFTER",
      );
      const deadlocks = await deadlockCount(env, [first, second]);
      firstQueries.length = 0;
      secondQueries.length = 0;
      await gate.close();
      const projecting = projectIdle(first.db, dormant, "working");
      const observed = Promise.allSettled([projecting]);
      let waking: ReturnType<typeof wakeConversationalTaskInTransaction> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: projecting })).toContain(keeper.pid);
        expect(
          await nowaitProbe(seed, "SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
            f.taskId,
          ]),
        ).toBe("locked");
        expect(
          await nowaitProbe(
            seed,
            "SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE NOWAIT",
            [f.taskId],
          ),
        ).toBe("locked");
        waking = second.db.transaction((tx) =>
          wakeConversationalTaskInTransaction(tx, f.taskId, now, { recordCard: false }),
        );
        const both = Promise.allSettled([projecting, waking]);
        expect(await env.waitUntilBlocked(second, { operation: waking })).toContain(first.pid);
        expect(secondQueries.at(-1)).toContain('from "tasks"');
        expect(secondQueries.at(-1)).toContain("for no key update");
        expect(
          await env.readCommitted("SELECT phase, assess_mode FROM task_states WHERE task_id = $1", [
            f.taskId,
          ]),
        ).toEqual([{ phase: "assess", assess_mode: "dormant" }]);
        await gate.open();
        for (const result of await both) if (result.status === "rejected") throw result.reason;
        expect((await projecting).applied).toBe(true);
        expect((await waking).resumed).toBe(true);
        expect(
          await env.readCommitted("SELECT phase, assess_mode FROM task_states WHERE task_id = $1", [
            f.taskId,
          ]),
        ).toEqual([{ phase: "execute", assess_mode: "none" }]);
        expect(
          await env.readCommitted(
            "SELECT event_type FROM events WHERE task_id = $1 AND event_type = 'TaskResumed'",
            [f.taskId],
          ),
        ).toEqual([{ event_type: "TaskResumed" }]);
        await materializeChannelStatusRefresh(second.db, f.taskId);
        expect(await statusDemand(f.taskId)).toEqual([]);
        expect(await statusSnapshot(f.channel.id)).toMatchObject([
          { status_snapshot: { phase: "execute", activity: "working" } },
        ]);
        expect(await latestStatus(f.channel.id)).toMatchObject([
          { payload: { snapshot: { phase: "execute", activity: "working" } } },
        ]);
        expect(await deadlockCount(env, [first, second])).toBe(deadlocks);
      } finally {
        await gate.open();
        await Promise.allSettled([projecting, ...(waking ? [waking] : [])]);
        await observed;
        await gate.drop();
      }
    });

    it("settings-only policy commit does not invalidate an already claimed status send", async () => {
      const f = await scaffoldTask(seed.db, { taskStatus: "running", withWorker: false });
      const slack = await seedSlackIntegration(seed.db, f);
      const fake = createFakeSlackClient({
        authTest: {
          user_id: slack.integration.botUserId,
          team_id: slack.integration.externalWorkspaceId,
        },
      });
      setSlackRoutingClientFactory(() => fake);
      const [channel] = await seed.db
        .insert(taskChannels)
        .values({
          taskId: f.taskId,
          provider: "slack",
          kind: "thread",
          result: true,
          logicalKey: randomUUID(),
          coordinates: {
            installationId: slack.integration.id,
            channel: "CSTATUS",
            thread_ts: "1.0",
          },
          accessRevision: slack.integration.accessRevision,
          bindingRevision: slack.binding.bindingRevision,
          statusSnapshot: {
            phase: "execute",
            outcome: null,
            activity: "working",
            messageText: null,
            targets: [{ messageId: "1.1", role: "origin", answered: false, state: "working" }],
            composer: null,
          },
        })
        .returning();
      if (!channel) throw new Error("Slack status channel missing");
      await seed.db
        .update(tasks)
        .set({ integrationOriginChannelKey: channel.logicalKey })
        .where(eq(tasks.id, f.taskId));
      fake.reactions.set("CSTATUS:1.1", new Set(["eyes"]));
      await seed.db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, f.taskId))
          .for(TASK_ROW_LOCK);
        await refreshChannelStatusSnapshots(tx, f.taskId);
      });
      await seed.query("DELETE FROM integration_status_refreshes WHERE task_id = $1", [f.taskId]);
      expect(await statusDemand(f.taskId)).toEqual([]);
      const { job, claimed } = await claimOne(first.db);
      expect(claimed.channelId).toBe(channel.id);
      expect(claimed.bindingRevision).toBe(slack.binding.bindingRevision);
      const gate = await installTriggerGate(
        keeper,
        "project_integrations",
        "UPDATE",
        `NEW.id = '${slack.binding.id}' AND NEW.settings_revision <> OLD.settings_revision`,
      );
      const deadlocks = await deadlockCount(env, [first, second]);
      await gate.close();
      const policy = updateSlackBindingPolicy(
        second.db,
        {
          accountIntegrationId: slack.integration.id,
          accountId: f.accountId,
          lifecycleRevision: slack.integration.lifecycleRevision,
          accessRevision: slack.integration.accessRevision,
          bindingId: slack.binding.id,
          bindingRevision: slack.binding.bindingRevision,
          projectId: f.projectId,
        },
        { taskNotificationsEnabled: false },
      );
      const observed = Promise.allSettled([policy]);
      let sending: ReturnType<typeof job.run> | undefined;
      try {
        expect(await env.waitUntilBlocked(second, { operation: policy })).toContain(keeper.pid);
        sending = job.run(claimed);
        const both = Promise.allSettled([policy, sending]);
        expect(await env.waitUntilBlocked(first, { operation: sending })).toContain(second.pid);
        expect(
          await env.readCommitted(
            "SELECT settings_revision, binding_revision FROM project_integrations WHERE id = $1",
            [slack.binding.id],
          ),
        ).toEqual([
          {
            settings_revision: slack.binding.settingsRevision,
            binding_revision: slack.binding.bindingRevision,
          },
        ]);
        expect(fake.callsTo("reactions.remove")).toEqual([]);
        await gate.open();
        for (const result of await both) if (result.status === "rejected") throw result.reason;
        expect(await policy).toEqual({
          changed: true,
          settingsRevision: slack.binding.settingsRevision + 1,
          bindingRevision: slack.binding.bindingRevision,
        });
        expect(
          await env.readCommitted(
            "SELECT status, last_error_code, binding_revision, attempts FROM integration_outbox WHERE id = $1",
            [claimed.id],
          ),
        ).toEqual([
          {
            status: "sent",
            last_error_code: null,
            binding_revision: claimed.bindingRevision,
            attempts: 1,
          },
        ]);
        expect(
          await env.readCommitted("SELECT binding_revision FROM task_channels WHERE id = $1", [
            channel.id,
          ]),
        ).toEqual([{ binding_revision: slack.binding.bindingRevision }]);
        expect(fake.callsTo("reactions.remove").length).toBeGreaterThan(0);
        expect(fake.callsTo("reactions.add")).toEqual([]);
        expect([...(fake.reactions.get("CSTATUS:1.1") ?? [])]).toEqual([]);
        expect(await statusDemand(f.taskId)).toEqual([{ task_id: f.taskId }]);
        await materializeChannelStatusRefresh(second.db, f.taskId);
        await drainOutbound(first.db);
        expect(await statusDemand(f.taskId)).toEqual([]);
        expect(
          await env.readCommitted(
            "SELECT id FROM integration_outbox WHERE channel_id = $1 AND last_error_code IS NOT NULL",
            [channel.id],
          ),
        ).toEqual([]);
        expect(await deadlockCount(env, [first, second])).toBe(deadlocks);
      } finally {
        await gate.open();
        await Promise.allSettled([policy, ...(sending ? [sending] : [])]);
        await observed;
        await gate.drop();
        setSlackRoutingClientFactory();
      }
    });

    async function presentationFixture(options: FakeSlackOptions = {}) {
      const f = await scaffoldTask(seed.db, { taskStatus: "running", withWorker: false });
      const slack = await seedSlackIntegration(seed.db, f);
      const fake = createFakeSlackClient(options);
      const [channel] = await seed.db
        .insert(taskChannels)
        .values({
          taskId: f.taskId,
          provider: "slack",
          kind: "thread",
          result: true,
          logicalKey: randomUUID(),
          coordinates: {
            installationId: slack.integration.id,
            channel: "CPAINT",
            thread_ts: "1.0",
          },
          accessRevision: slack.integration.accessRevision,
          bindingRevision: slack.binding.bindingRevision,
          statusSnapshot: {
            phase: "execute",
            outcome: null,
            activity: "working",
            messageText: null,
            targets: [{ messageId: "1.1", role: "origin", answered: false, state: "working" }],
            composer: null,
          },
        })
        .returning();
      if (!channel) throw new Error("Slack status channel missing");
      await seed.db
        .update(tasks)
        .set({ integrationOriginChannelKey: channel.logicalKey })
        .where(eq(tasks.id, f.taskId));
      await seed.db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, f.taskId))
          .for(TASK_ROW_LOCK);
        await refreshChannelStatusSnapshots(tx, f.taskId);
      });
      const [status] = await seed.db
        .update(integrationOutbox)
        .set({
          status: "sending",
          claimToken: randomUUID(),
          claimExpiresAt: sql`clock_timestamp() + interval '60 seconds'`,
        })
        .where(and(eq(integrationOutbox.channelId, channel.id), eq(integrationOutbox.op, "status")))
        .returning();
      if (!status) throw new Error("Slack status op missing");
      const paint = () =>
        createSlackOutbound(() => fake).handlers.status.dispatch(
          status,
          {
            subject: "task_channel",
            accountId: f.accountId,
            projectId: f.projectId,
            channelRow: channel,
            outboxRow: status,
          },
          {
            db: first.db,
            signal: new AbortController().signal,
            checkpoint: () => Promise.resolve(),
          },
        );
      const presentation = async () =>
        (
          await env.readCommitted<{ status_presentation: JsonObject | null }>(
            "SELECT status_presentation FROM task_channels WHERE id = $1",
            [channel.id],
          )
        )[0]?.status_presentation;
      return { slack, fake, channel, status, paint, presentation };
    }

    it("a presentation write queued behind settlement that cleared its claim writes nothing", async () => {
      const settle = async () => {
        await keeper.query("BEGIN");
        await keeper.query("SELECT id FROM task_channels WHERE id = $1 FOR UPDATE", [
          fixture.channel.id,
        ]);
        await keeper.query(
          "UPDATE integration_outbox SET status = 'unconfirmed', claim_token = NULL, claim_expires_at = NULL WHERE id = $1",
          [fixture.status.id],
        );
      };
      const fixture = await presentationFixture({
        afterReaction: (call) => (call.method === "add" ? settle() : Promise.resolve()),
      });
      const painting = fixture.paint();
      const observed = Promise.allSettled([painting]);
      try {
        expect(await env.waitUntilBlocked(first, { operation: painting })).toContain(keeper.pid);
        await keeper.query("COMMIT");
        await painting;
        expect([...(fixture.fake.reactions.get("CPAINT:1.1") ?? [])]).toEqual(["eyes"]);
        expect(await fixture.presentation()).toEqual({
          scope: `${fixture.slack.integration.id}:CPAINT`,
          reactions: {},
        });
      } finally {
        // Outside a transaction ROLLBACK only warns, so this is safe after COMMIT.
        await keeper.query("ROLLBACK");
        await observed;
      }
    });

    it("a presentation write whose lease expires while it waits for the channel writes nothing", async () => {
      const fixture = await presentationFixture();
      await keeper.query("BEGIN");
      let held = true;
      await keeper.query("SELECT id FROM task_channels WHERE id = $1 FOR UPDATE", [
        fixture.channel.id,
      ]);
      const painting = fixture.paint();
      const observed = Promise.allSettled([painting]);
      try {
        expect(await env.waitUntilBlocked(first, { operation: painting })).toContain(keeper.pid);
        // Live at the writer's transaction start, already past on the wall clock.
        const [lease] = await seed.query<{ live_at_start: boolean; expired: boolean }>(
          `UPDATE integration_outbox
              SET claim_expires_at = activity.xact_start + interval '1 millisecond'
             FROM pg_stat_activity activity
            WHERE integration_outbox.id = $1 AND activity.pid = $2
        RETURNING claim_expires_at > activity.xact_start AS live_at_start,
                  claim_expires_at < clock_timestamp() AS expired`,
          [fixture.status.id, first.pid],
        );
        expect(lease).toEqual({ live_at_start: true, expired: true });
        await keeper.query("ROLLBACK");
        held = false;
        await painting;
        expect(fixture.fake.callsTo("reactions.add")).toEqual([]);
        expect(fixture.fake.callsTo("reactions.remove")).toEqual([]);
        expect(await fixture.presentation()).toBeNull();
        expect(
          await env.readCommitted(
            "SELECT status, claim_token FROM integration_outbox WHERE id = $1",
            [fixture.status.id],
          ),
        ).toEqual([{ status: "sending", claim_token: fixture.status.claimToken }]);
      } finally {
        if (held) await keeper.query("ROLLBACK");
        await observed;
      }
    });

    async function disclosureFixture() {
      const f = await runningOwner();
      const destination = await outboundChannel(f);
      await seed.db
        .update(taskChannels)
        .set({ result: true })
        .where(eq(taskChannels.id, destination.id));
      const [source] = await seed.db
        .insert(taskChannels)
        .values({
          taskId: f.taskId,
          provider: "fixture-outbound",
          kind: "plain",
          logicalKey: randomUUID(),
          coordinates: { connectionKey: f.identity.connectionKey, conversation: randomUUID() },
          privacy: "private",
          ownerUserId: f.userId,
          side: true,
          result: false,
        })
        .returning();
      if (!source) throw new Error("private disclosure source missing");
      const grant = await seed.db.transaction((tx) =>
        createDisclosureGrant(tx, {
          taskId: f.taskId,
          ownerUserId: f.userId,
          sourceChannelId: source.id,
          generation: 1,
          purpose: "result",
          target: { kind: "result_attempt", id: randomUUID(), revision: "1" },
          coveredEntities: [{ kind: "document", id: randomUUID(), revision: "7" }],
          destinationChannelIds: [destination.id],
          idempotencyKey: randomUUID(),
        }),
      );
      const op = await seed.db.transaction((tx) =>
        enqueueDisclosureOutbox(tx, {
          disclosure: { grantId: grant.id, generation: grant.generation },
          subject: { taskId: f.taskId, channelId: destination.id },
          op: "post",
          payload: { op: "post", text: "Explicitly disclosed private content" },
          actor: { kind: "user", userId: f.userId },
          idempotencyKey: randomUUID(),
        }),
      );
      return {
        f,
        grant,
        op,
        revoke: (db: AppDb, ownerUserId = f.userId) =>
          db.transaction((tx) =>
            revokeDisclosureGrant(tx, {
              grantId: grant.id,
              generation: grant.generation,
              ownerUserId,
            }),
          ),
      };
    }
    function disclosureState(id: string) {
      return env.readCommitted<{
        revoked_at: Date | null;
        generation: number;
        posted_messages: { providerMessageId: string; deleteOpId: string | null }[];
      }>(
        "SELECT revoked_at, generation, posted_messages FROM integration_disclosure_grants WHERE id = $1",
        [id],
      );
    }
    function cleanupRows(grantId: string) {
      return env.readCommitted<{ id: string; status: string; payload: JsonObject }>(
        "SELECT id, status, payload FROM integration_outbox WHERE disclosure_grant_id = $1 AND op = 'delete'",
        [grantId],
      );
    }

    it("a pending disclosure claimed during revoke cannot post after revocation commits", async () => {
      const f = await disclosureFixture();
      const gate = await installTriggerGate(
        keeper,
        "integration_disclosure_grants",
        "UPDATE",
        `NEW.id = '${f.grant.id}' AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL`,
      );
      await gate.close();
      const revoking = f.revoke(first.db);
      const observed = Promise.allSettled([revoking]);
      let sending: Promise<DueWorkOutcome> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: revoking })).toContain(keeper.pid);
        const { job, claimed } = await claimOne(second.db);
        expect(claimed.id).toBe(f.op.id);
        expect(claimed.claimToken).not.toBeNull();
        expect(await disclosureState(f.grant.id)).toMatchObject([{ revoked_at: null }]);
        sending = job.run(claimed);
        const both = Promise.allSettled([revoking, sending]);
        expect(await env.waitUntilBlocked(second, { operation: sending })).toContain(first.pid);
        expect(fixtureOutboundControls.calls).toEqual([]);
        expect(
          await env.readCommitted(
            "SELECT status, claim_token FROM integration_outbox WHERE id = $1",
            [f.op.id],
          ),
        ).toEqual([{ status: "pending", claim_token: claimed.claimToken }]);
        await gate.open();
        expect((await both).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(
          await env.readCommitted(
            "SELECT status, claim_token, last_error_code FROM integration_outbox WHERE id = $1",
            [f.op.id],
          ),
        ).toEqual([
          { status: "superseded", claim_token: null, last_error_code: "disclosure_revoked" },
        ]);
        expect((await disclosureState(f.grant.id))[0]?.revoked_at).not.toBeNull();
        await drainOutbound(second.db);
        expect(fixtureOutboundControls.calls).toEqual([]);
        expect(await cleanupRows(f.grant.id)).toEqual([]);
      } finally {
        await gate.open();
        await Promise.allSettled([revoking, ...(sending ? [sending] : [])]);
        await observed;
        await gate.drop();
      }
    });

    for (const lost of [false, true]) {
      it(`revokes a held provider disclosure and deletes it exactly once, lost response=${lost}`, async () => {
        const f = await disclosureFixture();
        const held = outboundBarrier();
        const messageId = randomUUID();
        fixtureOutboundControls.dispatch = async (op) => {
          if (op.op === "delete") return { sent: true };
          await held.wait();
          fixtureOutboundControls.receipts.set(op.marker ?? op.id, {
            providerMessageId: messageId,
            coordinates: op.destination.coordinates,
          });
          return lost
            ? { ambiguous: true }
            : {
                sent: true,
                providerMessageId: messageId,
                receipt: { coordinates: op.destination.coordinates },
              };
        };
        const { job, claimed } = await claimOne(first.db);
        expect(claimed.id).toBe(f.op.id);
        const gate = await installTriggerGate(
          keeper,
          "integration_disclosure_grants",
          "UPDATE",
          `NEW.id = '${f.grant.id}' AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL`,
        );
        const sending = job.run(claimed);
        const observed = Promise.allSettled([sending]);
        let revoking: ReturnType<typeof f.revoke> | undefined;
        try {
          await Promise.race([
            held.reached,
            sending.then(() => {
              throw new Error("provider call not reached");
            }),
          ]);
          await assertSessionConnectionFree(first);
          const inFlight = await env.readCommitted<{
            status: string;
            claim_token: string | null;
            marker: string | null;
          }>("SELECT status, claim_token, marker FROM integration_outbox WHERE id = $1", [f.op.id]);
          expect(inFlight).toMatchObject([{ status: "sending", claim_token: claimed.claimToken }]);
          await gate.close();
          revoking = f.revoke(second.db);
          void Promise.allSettled([revoking]);
          expect(await env.waitUntilBlocked(second, { operation: revoking })).toContain(keeper.pid);
          expect(await disclosureState(f.grant.id)).toMatchObject([
            { revoked_at: null, posted_messages: [] },
          ]);
          await gate.open();
          await revoking;
          expect((await disclosureState(f.grant.id))[0]?.revoked_at).not.toBeNull();
          expect(
            await env.readCommitted(
              "SELECT status, claim_token, marker FROM integration_outbox WHERE id = $1",
              [f.op.id],
            ),
          ).toEqual(inFlight);
          expect(await cleanupRows(f.grant.id)).toEqual([]);
          held.release();
          expect((await observed)[0].status).toBe("fulfilled");
          if (lost) {
            expect(
              await env.readCommitted(
                "SELECT status, marker FROM integration_outbox WHERE id = $1",
                [f.op.id],
              ),
            ).toEqual([{ status: "unconfirmed", marker: inFlight[0]?.marker }]);
            expect(await cleanupRows(f.grant.id)).toEqual([]);
            const reconcile = createIntegrationOutboxReconcileJob(second.db);
            const claims = await reconcile.claim(second.db, { limit: 32 });
            expect(claims.map((row) => row.id)).toEqual([f.op.id]);
            for (const claim of claims) await reconcile.run(claim);
            expect(await reconcile.claim(second.db, { limit: 32 })).toEqual([]);
          }
          expect(
            await env.readCommitted(
              "SELECT status, provider_message_id FROM integration_outbox WHERE id = $1",
              [f.op.id],
            ),
          ).toEqual([{ status: "sent", provider_message_id: messageId }]);
          const deletes = await cleanupRows(f.grant.id);
          expect(deletes).toHaveLength(1);
          expect(typeof deletes[0]?.id).toBe("string");
          expect(deletes.map(({ status, payload }) => ({ status, payload }))).toEqual([
            { status: "pending", payload: { op: "delete", providerMessageId: messageId } },
          ]);
          await f.revoke(second.db);
          expect(await cleanupRows(f.grant.id)).toEqual(deletes);
          await drainOutbound(second.db);
          await drainOutbound(first.db);
          expect(fixtureOutboundControls.calls.map((row) => row.op)).toEqual(["post", "delete"]);
          expect(await cleanupRows(f.grant.id)).toEqual([{ ...deletes[0], status: "sent" }]);
          expect(await disclosureState(f.grant.id)).toMatchObject([
            {
              posted_messages: [{ providerMessageId: messageId, deleteOpId: deletes[0]?.id }],
            },
          ]);
        } finally {
          held.release();
          await gate.open();
          await Promise.allSettled([sending, ...(revoking ? [revoking] : [])]);
          await observed;
          await gate.drop();
        }
      });
    }

    it("concurrent duplicate revokes commit one grant transition and one message cleanup", async () => {
      const f = await disclosureFixture();
      await drainOutbound(seed.db);
      const transitionCount = await installAttemptCounter(
        keeper,
        "integration_disclosure_grants",
        "UPDATE",
        `NEW.id = '${f.grant.id}' AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL`,
      );
      const gate = await installTriggerGate(
        keeper,
        "integration_disclosure_grants",
        "UPDATE",
        `NEW.id = '${f.grant.id}' AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL`,
      );
      await gate.close();
      const leading = f.revoke(first.db);
      const observed = Promise.allSettled([leading]);
      let trailing: ReturnType<typeof f.revoke> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: leading })).toContain(keeper.pid);
        trailing = f.revoke(second.db);
        const both = Promise.allSettled([leading, trailing]);
        expect(await env.waitUntilBlocked(second, { operation: trailing })).toContain(first.pid);
        expect(await disclosureState(f.grant.id)).toMatchObject([{ revoked_at: null }]);
        expect(await cleanupRows(f.grant.id)).toEqual([]);
        await gate.open();
        expect((await both).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
        const one = await leading;
        const two = await trailing;
        expect(two.revokedAt).toEqual(one.revokedAt);
        expect(two.generation).toBe(f.grant.generation);
        expect(two.postedMessages).toEqual(one.postedMessages);
        expect(await transitionCount.count()).toBe(1);
        expect(await cleanupRows(f.grant.id)).toHaveLength(1);
        const state = await disclosureState(f.grant.id);
        await expect(f.revoke(second.db, randomUUID())).rejects.toMatchObject({
          code: "destination_unauthorized",
        });
        expect(await disclosureState(f.grant.id)).toEqual(state);
        await drainOutbound(first.db);
        expect(fixtureOutboundControls.calls.map((row) => row.op)).toEqual(["post", "delete"]);
        expect((await cleanupRows(f.grant.id))[0]?.status).toBe("sent");
        expect(await transitionCount.count()).toBe(1);
      } finally {
        await gate.open();
        await Promise.allSettled([leading, ...(trailing ? [trailing] : [])]);
        await observed;
        await gate.drop();
        await transitionCount.drop();
      }
    });

    it.each(["existing thread", "confirmed root"] as const)(
      "OUT-AttachIdentity: concurrent resolver attachments preserve one %s channel and claim",
      async (mode) => {
        const f = await runningOwner();
        const base = getIntegrationProvider("fixture");
        const outbound = getIntegrationProvider("fixture-outbound");
        const provider = `attachment-race-${randomUUID()}`;
        const fresh = base.eventTypes.fresh;
        const reply = outbound.eventTypes.reply;
        if (!fresh || !reply) throw new Error("Missing attachment events");
        registerIntegrationProvider({
          ...base,
          id: provider,
          channelKinds: outbound.channelKinds,
          deriveTriggerChannel: (inbox) => ({
            provider,
            kind: "root",
            result: true,
            triggerOrigin: true,
            destination: {
              connectionKey: inbox.connectionKey,
              ...(inbox.conversationKey ? { conversation: inbox.conversationKey } : {}),
            },
          }),
          eventTypes: {
            fresh: { ...fresh, triggerChannelKinds: [{ provider, kind: "root" }] },
            reply: { ...reply, triggerChannelKinds: [{ provider, kind: "root" }] },
          },
        });
        await loopRouter.createCaller(routerContext(seed.db, f)).create({
          projectId: f.projectId,
          name: "Attachment race",
          action: "follow_up",
          runAsUserId: f.userId,
          trigger: {
            provider,
            eventTypes: ["fresh"],
            authorityConfig: { id: f.identity.connectionKey },
          },
          config: {
            ownerResolver: "fixture",
            messages: { fresh: "Attach {event.text}" },
            channelReplies: "Attach {event.text}",
            attachAsChannel: true,
            afterClose: { mode: "reopen", ttlDays: 1 },
          },
        });
        let original: typeof taskChannels.$inferSelect | undefined;
        const conversation = randomUUID();
        if (mode === "confirmed root") {
          const destination = { connectionKey: f.identity.connectionKey };
          [original] = await seed.db
            .insert(taskChannels)
            .values({
              taskId: f.taskId,
              loopRevisionId: f.revisionId,
              provider,
              kind: "root",
              coordinates: destination,
              result: true,
              status: "pending",
              logicalKey: channelLogicalKey({
                provider,
                kind: "root",
                destination,
                result: true,
                triggerOrigin: true,
              }),
            })
            .returning();
          if (!original) throw new Error("Missing root channel");
          await enqueuePost(seed.db, f, original.id);
          fixtureOutboundControls.dispatch = () =>
            Promise.resolve({
              sent: true,
              providerMessageId: conversation,
              receipt: { coordinates: { conversation } },
            });
          await drainOutbound(seed.db);
        }
        async function admission() {
          const occurrence = fixtureOccurrence(f.accountId, f.identity.connectionKey, {
            provider,
            conversationKey: conversation,
            payload: { taskId: f.taskId },
          });
          occurrence.envelope.provider = provider;
          const admitted = await seed.db.transaction((tx) =>
            admitPreparedInboxOccurrence(tx, occurrence),
          );
          if (!admitted.deliveryId) throw new Error("Missing attachment delivery");
          return admitted.deliveryId;
        }
        const a = await admission(),
          b = await admission();
        const [admitted] = await seed.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, a));
        if (!admitted) throw new Error("Missing attachment delivery");
        expect(
          await seed.db.transaction((tx) => planRouting(tx, admitted, { dryRun: true })),
        ).toMatchObject({ decision: "followup", targetTaskId: f.taskId });
        const gate = await installTriggerGate(
          keeper,
          "pending_agent_inputs",
          "INSERT",
          `NEW.integration_delivery_id = '${a}'`,
        );
        const deadlocks = await deadlockCount(env, [first, second]);
        await gate.close();
        const leading = processIntegrationDelivery(first.db, a);
        const observed = Promise.allSettled([leading]);
        let trailing: Promise<void> | undefined;
        try {
          expect(await env.waitUntilBlocked(first, { operation: leading })).toContain(keeper.pid);
          trailing = processIntegrationDelivery(second.db, b);
          const both = Promise.allSettled([leading, trailing]);
          expect(await env.waitUntilBlocked(second, { operation: trailing })).toContain(first.pid);
          await gate.open();
          expect((await both).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
          const channels = await env.readCommitted<{
            id: string;
            logical_key: string;
            coordinates: JsonObject;
          }>(
            "SELECT id, logical_key, coordinates FROM task_channels WHERE task_id = $1 AND provider = $2",
            [f.taskId, provider],
          );
          expect(channels).toHaveLength(1);
          if (original)
            expect(channels[0]).toMatchObject({
              id: original.id,
              logical_key: original.logicalKey,
            });
          expect(channels[0]?.coordinates).toEqual({
            connectionKey: f.identity.connectionKey,
            conversation,
          });
          expect(
            await env.readCommitted(
              "SELECT channel_id, status FROM task_subscriptions WHERE task_id = $1 AND channel_id = $2",
              [f.taskId, channels[0]?.id ?? null],
            ),
          ).toEqual([{ channel_id: channels[0]?.id, status: "open" }]);
          expect(
            await env.readCommitted(
              "SELECT decision, task_id FROM integration_inbox_deliveries WHERE id IN ($1, $2)",
              [a, b],
            ),
          ).toEqual([
            { decision: "followup", task_id: f.taskId },
            { decision: "followup", task_id: f.taskId },
          ]);
          expect(await deadlockCount(env, [first, second])).toBe(deadlocks);
        } finally {
          await gate.open();
          await Promise.allSettled([leading, ...(trailing ? [trailing] : [])]);
          await observed;
          await gate.drop();
        }
      },
    );

    it("OUT-FirstPosts: concurrent first posts share one root and send each text once", async () => {
      const f = await runningOwner();
      const channel = await outboundChannel(f, "root");
      const gate = await installTriggerGate(
        keeper,
        "integration_outbox",
        "INSERT",
        `NEW.channel_id = '${channel.id}' AND NEW.op = 'create_root'`,
      );
      await gate.close();
      const leading = enqueuePost(first.db, f, channel.id, "First message");
      const observed = Promise.allSettled([leading]);
      let trailing: ReturnType<typeof enqueuePost> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: leading })).toContain(keeper.pid);
        trailing = enqueuePost(second.db, f, channel.id, "Second message");
        void Promise.allSettled([trailing]);
        expect(await env.waitUntilBlocked(second, { operation: trailing })).toContain(first.pid);
        await gate.open();
        const root = await leading;
        const dependent = await trailing;
        expect(root.op).toBe("create_root");
        expect(dependent).toMatchObject({ op: "post", dependsOnOpId: root.id });
        expect(
          await env.readCommitted(
            "SELECT op FROM integration_outbox WHERE channel_id = $1 ORDER BY op",
            [channel.id],
          ),
        ).toEqual([{ op: "create_root" }, { op: "post" }]);
        await drainOutbound(second.db);
        expect(fixtureOutboundControls.calls.map((op) => op.payload)).toEqual([
          { op: "create_root", text: "First message" },
          { op: "post", text: "Second message" },
        ]);
      } finally {
        await gate.open();
        await Promise.allSettled([leading, ...(trailing ? [trailing] : [])]);
        await observed;
        await gate.drop();
      }
    });

    it("OUT-Claim: a competing worker skips the locked claim and dispatches no duplicate", async () => {
      const f = await runningOwner();
      const channel = await outboundChannel(f);
      const op = await enqueuePost(seed.db, f, channel.id);
      const gate = await installTriggerGate(
        keeper,
        "integration_outbox",
        "UPDATE",
        `NEW.id = '${op.id}' AND NEW.claim_token IS NOT NULL AND OLD.claim_token IS NULL`,
      );
      const firstJob = createIntegrationOutboxDispatchJob(first.db);
      const secondJob = createIntegrationOutboxDispatchJob(second.db);
      await gate.close();
      const claiming = firstJob.claim(first.db, { limit: 1 });
      const observed = Promise.allSettled([claiming]);
      try {
        expect(await env.waitUntilBlocked(first, { operation: claiming })).toContain(keeper.pid);
        expect(await secondJob.claim(second.db, { limit: 1 })).toEqual([]);
        expect(
          await env.readCommitted("SELECT claim_token FROM integration_outbox WHERE id = $1", [
            op.id,
          ]),
        ).toEqual([{ claim_token: null }]);
        await gate.open();
        const claims = await claiming;
        expect(claims.map((row) => row.id)).toEqual([op.id]);
        const [claim] = claims;
        if (!claim) throw new Error("Missing winning claim");
        await firstJob.run(claim);
        expect(await secondJob.claim(second.db, { limit: 1 })).toEqual([]);
        expect(fixtureOutboundControls.calls.map((row) => row.id)).toEqual([op.id]);
        expect((await outboxRow(op.id)).status).toBe("sent");
      } finally {
        await gate.open();
        await observed;
        await gate.drop();
      }
    });

    it("OUT-Lease: expiry wins over late completion without reposting or accepting its receipt", async () => {
      const f = await runningOwner();
      const channel = await outboundChannel(f);
      const op = await enqueuePost(seed.db, f, channel.id);
      const barrier = outboundBarrier();
      fixtureOutboundControls.dispatch = async () => {
        await barrier.wait();
        return { sent: true, providerMessageId: "late-provider-message" };
      };
      const { job, claimed } = await claimOne(first.db);
      const running = job.run(claimed);
      const observed = Promise.allSettled([running]);
      try {
        await barrier.reached;
        await assertSessionConnectionFree(first);
        expect((await outboxRow(op.id)).status).toBe("sending");
        await second.query(
          "UPDATE integration_outbox SET claim_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
          [op.id],
        );
        const recovery = createIntegrationOutboxDispatchJob(second.db);
        expect(await recovery.claim(second.db, { limit: 1 })).toEqual([]);
        const recovered = await outboxRow(op.id);
        expect(recovered).toMatchObject({
          status: "unconfirmed",
          claimToken: null,
          claimExpiresAt: null,
          lastErrorCode: "lease_expired",
          providerMessageId: null,
          receipt: null,
        });
        barrier.release();
        await running;
        expect(await outboxRow(op.id)).toEqual(recovered);
        expect(await recovery.claim(second.db, { limit: 1 })).toEqual([]);
        expect(fixtureOutboundControls.calls.map((row) => row.id)).toEqual([op.id]);
      } finally {
        barrier.release();
        await observed;
      }
    });

    it.each(["settlement first", "recovery first"] as const)(
      "OUT-RecoverySettlement: %s preserves the winning lease outcome and atomic convergence",
      async (order) => {
        const f = await runningOwner();
        const channel = await outboundChannel(f, "in_place");
        await seed.db
          .update(tasks)
          .set({ integrationOriginChannelKey: channel.logicalKey })
          .where(eq(tasks.id, f.taskId));
        const older = await seed.db.transaction((tx) =>
          enqueueLifecycleOutboxOp(tx, {
            subject: { taskId: f.taskId, channelId: channel.id },
            op: "status",
            payload: { op: "status", state: "started", text: "" },
            actor: { kind: "system" },
            idempotencyKey: randomUUID(),
            laneRole: "transition",
          }),
        );
        const io = outboundBarrier();
        fixtureOutboundControls.dispatch = async () => {
          await io.wait();
          return { sent: true, providerMessageId: "known-send" };
        };
        const { job, claimed } = await claimOne(first.db);
        if (!claimed.claimExpiresAt) throw new Error("Missing lease expiry");
        const now = new Date(claimed.claimExpiresAt.getTime() + 1);
        const gate = await installTriggerGate(
          keeper,
          "integration_outbox",
          "UPDATE",
          `NEW.id = '${older.id}' AND NEW.status = '${order === "settlement first" ? "sent" : "unconfirmed"}'`,
        );
        await gate.close();
        const running = job.run(claimed);
        const observed = Promise.allSettled([running]);
        let recovering: ReturnType<typeof job.claim> | undefined;
        try {
          await io.reached;
          await assertSessionConnectionFree(first);
          const recovery = createIntegrationOutboxDispatchJob(second.db);
          if (order === "settlement first") {
            io.release();
            expect(await env.waitUntilBlocked(first, { operation: running })).toContain(keeper.pid);
            recovering = recovery.claim(second.db, { limit: 1, now });
            void Promise.allSettled([recovering]);
            expect(await env.waitUntilBlocked(second, { operation: recovering })).toContain(
              first.pid,
            );
          } else {
            recovering = recovery.claim(second.db, { limit: 1, now });
            void Promise.allSettled([recovering]);
            expect(await env.waitUntilBlocked(second, { operation: recovering })).toContain(
              keeper.pid,
            );
            io.release();
            expect(await env.waitUntilBlocked(first, { operation: running })).toContain(second.pid);
          }
          const waiterQueries = order === "settlement first" ? secondQueries : firstQueries;
          expect(waiterQueries.at(-1)).toContain('from "tasks"');
          expect(
            await env.readCommitted("SELECT status FROM integration_outbox WHERE id = $1", [
              older.id,
            ]),
          ).toEqual([{ status: "sending" }]);
          expect(
            await env.readCommitted(
              "SELECT id FROM integration_outbox WHERE channel_id = $1 AND lane_role = 'converge'",
              [channel.id],
            ),
          ).toEqual([]);
          await gate.open();
          await running;
          expect(await recovering).toEqual([]);
          const final = await outboxRow(older.id);
          expect(final).toMatchObject(
            order === "settlement first"
              ? {
                  status: "sent",
                  providerMessageId: "known-send",
                  claimToken: null,
                  lastErrorCode: null,
                }
              : {
                  status: "unconfirmed",
                  providerMessageId: null,
                  claimToken: null,
                  lastErrorCode: "lease_expired",
                },
          );
          const convergence = await env.readCommitted<{ status: string }>(
            "SELECT status FROM integration_outbox WHERE channel_id = $1 AND lane_role = 'converge'",
            [channel.id],
          );
          expect(convergence).toEqual(order === "settlement first" ? [] : [{ status: "pending" }]);
          expect(fixtureOutboundControls.calls.map((op) => op.id)).toEqual([older.id]);
        } finally {
          io.release();
          await gate.open();
          await Promise.allSettled([running, ...(recovering ? [recovering] : [])]);
          await observed;
          await gate.drop();
        }
      },
    );

    it.each(["confirm", "dismiss"] as const)(
      "retains an ambiguous root without inbox work until %s",
      async (action) => {
        const { f, root } = await rootFixture("stop");
        fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true as const });
        const { job, claimed } = await claimOne(first.db);
        expect(claimed.id).toBe(root.id);
        await job.run(claimed);
        const live = await outboxRow(root.id);
        expect(live.status).toBe("unconfirmed");
        expect(live.rootClaimId).toBeTruthy();
        expect(
          await seed.query("SELECT id FROM integration_inbox WHERE account_id=$1", [f.accountId]),
        ).toEqual([]);
        if (action === "confirm") {
          const conversation = randomUUID();
          fixtureOutboundControls.receipts.set(live.marker ?? live.id, {
            providerMessageId: conversation,
            coordinates: { connectionKey: f.identity.connectionKey, conversation },
          });
          const reconcile = createIntegrationOutboxReconcileJob(second.db);
          const claims = await reconcile.claim(second.db, { limit: 1 });
          expect(claims.map((row) => row.id)).toEqual([root.id]);
          for (const claim of claims) await reconcile.run(claim);
          expect((await outboxRow(root.id)).status).toBe("sent");
        } else {
          await closeOwner(first.db, f);
          await expect(
            integrationOutboxRouter
              .createCaller(routerContext(second.db, f))
              .dismiss({ opId: root.id }),
          ).resolves.toMatchObject({ resolution: "dismissed" });
        }
      },
    );

    it("OUT-RootDismiss: abandonment wins against a stale worker before claim installation", async () => {
      const { f, channel, root } = await rootFixture();
      const { job, claimed } = await claimOne(second.db);
      await seed.db
        .update(integrationOutbox)
        .set({ status: "failed", claimToken: null, claimExpiresAt: null })
        .where(eq(integrationOutbox.id, root.id));
      const gate = await installTriggerGate(
        keeper,
        "integration_outbox",
        "UPDATE",
        `NEW.id = '${root.id}' AND NEW.resolution = 'dismissed'`,
      );
      await gate.close();
      const dismissing = integrationOutboxRouter
        .createCaller(routerContext(first.db, f))
        .dismiss({ opId: root.id });
      const observed = Promise.allSettled([dismissing]);
      let preparing: ReturnType<typeof job.run> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: dismissing })).toContain(keeper.pid);
        preparing = job.run(claimed);
        void Promise.allSettled([preparing]);
        expect(await env.waitUntilBlocked(second, { operation: preparing })).toContain(first.pid);
        await gate.open();
        await expect(dismissing).resolves.toMatchObject({ resolution: "dismissed" });
        await preparing;
        expect(
          await env.readCommitted("SELECT root_generation FROM task_channels WHERE id = $1", [
            channel.id,
          ]),
        ).toEqual([{ root_generation: 1 }]);
        expect(
          await env.readCommitted("SELECT id FROM task_subscriptions WHERE channel_id = $1", [
            channel.id,
          ]),
        ).toEqual([]);
        expect((await outboxRow(root.id)).rootClaimId).toBeNull();
        expect(fixtureOutboundControls.calls).toHaveLength(0);
      } finally {
        await gate.open();
        await Promise.allSettled([dismissing, ...(preparing ? [preparing] : [])]);
        await observed;
        await gate.drop();
      }
    });

    it("OUT-RootDismiss: claim installation holds task ownership and makes a concurrent dismissal stale", async () => {
      const { f, channel, root } = await rootFixture();
      const { job, claimed } = await claimOne(first.db);
      const gate = await installTriggerGate(
        keeper,
        "task_subscriptions",
        "INSERT",
        `NEW.channel_id = '${channel.id}'`,
      );
      await gate.close();
      const io = outboundBarrier();
      fixtureOutboundControls.dispatch = async () => {
        await io.wait();
        return { ambiguous: true };
      };
      const preparing = job.run(claimed);
      const observed = Promise.allSettled([preparing]);
      let dismissing:
        | Promise<{ id: string; status: "stale" } | { id: string; resolution: "dismissed" }>
        | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: preparing })).toContain(keeper.pid);
        dismissing = integrationOutboxRouter
          .createCaller(routerContext(second.db, f))
          .dismiss({ opId: root.id });
        void Promise.allSettled([dismissing]);
        expect(await env.waitUntilBlocked(second, { operation: dismissing })).toContain(first.pid);
        expect(secondQueries.at(-1)).toContain('from "tasks"');
        await gate.open();
        await io.reached;
        await expect(dismissing).resolves.toEqual({ id: root.id, status: "stale" });
        expect(
          await env.readCommitted("SELECT root_generation FROM task_channels WHERE id = $1", [
            channel.id,
          ]),
        ).toEqual([{ root_generation: 0 }]);
        expect(
          await env.readCommitted("SELECT status FROM task_subscriptions WHERE channel_id = $1", [
            channel.id,
          ]),
        ).toEqual([{ status: "pending_root" }]);
        io.release();
        await preparing;
        await integrationOutboxRouter
          .createCaller(routerContext(second.db, f))
          .dismiss({ opId: root.id });
        expect(
          await env.readCommitted(
            "SELECT status, closure_reason FROM task_subscriptions WHERE channel_id = $1",
            [channel.id],
          ),
        ).toEqual([{ status: "closed", closure_reason: "root_dismissed" }]);
      } finally {
        io.release();
        await gate.open();
        await Promise.allSettled([preparing, ...(dismissing ? [dismissing] : [])]);
        await observed;
        await gate.drop();
      }
    });

    it.each(["settlement first", "enqueue first"] as const)(
      "OUT-RootDependent: %s preserves one root and sends the dependent once to live coordinates",
      async (order) => {
        const { f, channel, root } = await rootFixture();
        const dispatch = outboundBarrier();
        const conversation = randomUUID();
        const destinations: { id: string; conversation: string | undefined }[] = [];
        fixtureOutboundControls.dispatch = async (op, input) => {
          if (input.subject !== "task_channel") throw new Error("Missing task channel input");
          if (op.op === "create_root") {
            await dispatch.wait();
            return {
              sent: true,
              providerMessageId: conversation,
              receipt: { coordinates: { connectionKey: f.identity.connectionKey, conversation } },
            };
          }
          destinations.push({
            id: op.id,
            conversation: input.channelRow.coordinates.conversation as string | undefined,
          });
          return { sent: true };
        };
        const gate = await installTriggerGate(
          keeper,
          order === "settlement first" ? "task_channels" : "integration_outbox",
          order === "settlement first" ? "UPDATE" : "INSERT",
          order === "settlement first"
            ? `NEW.id = '${channel.id}' AND NEW.status = 'active'`
            : `NEW.channel_id = '${channel.id}' AND NEW.payload->>'text' = 'dependent race'`,
        );
        const { job, claimed } = await claimOne(first.db);
        expect(claimed.id).toBe(root.id);
        const settling = job.run(claimed);
        const observed = Promise.allSettled([settling]);
        let enqueueing: ReturnType<typeof enqueuePost> | undefined;
        try {
          await dispatch.reached;
          await gate.close();
          if (order === "settlement first") {
            dispatch.release();
            expect(await env.waitUntilBlocked(first, { operation: settling })).toContain(
              keeper.pid,
            );
            enqueueing = enqueuePost(second.db, f, channel.id, "dependent race");
            void Promise.allSettled([enqueueing]);
            expect(await env.waitUntilBlocked(second, { operation: enqueueing })).toContain(
              first.pid,
            );
          } else {
            enqueueing = enqueuePost(second.db, f, channel.id, "dependent race");
            void Promise.allSettled([enqueueing]);
            expect(await env.waitUntilBlocked(second, { operation: enqueueing })).toContain(
              keeper.pid,
            );
            dispatch.release();
            expect(await env.waitUntilBlocked(first, { operation: settling })).toContain(
              second.pid,
            );
          }
          await gate.open();
          const dependent = await enqueueing;
          await settling;
          expect(dependent.dependsOnOpId).toBe(order === "enqueue first" ? root.id : null);
          await drainOutbound(second.db);
          expect(destinations.filter((row) => row.id === dependent.id)).toEqual([
            { id: dependent.id, conversation },
          ]);
          expect((await outboxRow(dependent.id)).status).toBe("sent");
          expect(
            fixtureOutboundControls.calls.filter((row) => row.op === "create_root"),
          ).toHaveLength(1);
          const [live] = await env.readCommitted(
            "SELECT id, logical_key, status, coordinates FROM task_channels WHERE id = $1",
            [channel.id],
          );
          expect(live).toMatchObject({
            id: channel.id,
            logical_key: channel.logicalKey,
            status: "active",
            coordinates: { connectionKey: f.identity.connectionKey, conversation },
          });
        } finally {
          dispatch.release();
          await gate.open();
          await Promise.allSettled([settling, ...(enqueueing ? [enqueueing] : [])]);
          await observed;
          await gate.drop();
        }
      },
    );

    it.each(["send", "reconcile"] as const)(
      "OUT-RootAccount: %s settlement waits for an exclusive account holder without the task lock",
      async (lane) => {
        const { f, root } = await rootFixture();
        const provider = outboundBarrier();
        const conversation = randomUUID();
        const receipt = { coordinates: { connectionKey: f.identity.connectionKey, conversation } };
        // The account's first provider-health row makes the settlement recheck the account key.
        if (lane === "send") {
          fixtureOutboundControls.dispatch = async () => {
            await provider.wait();
            return {
              sent: true,
              providerContacted: true,
              providerMessageId: conversation,
              receipt,
            };
          };
        } else {
          fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
          const sent = await claimOne(first.db);
          await sent.job.run(sent.claimed);
          expect((await outboxRow(root.id)).status).toBe("unconfirmed");
          await seed.db
            .update(integrationOutbox)
            .set({ reconcileDueAt: new Date(0), reconcileRetryAfter: null })
            .where(eq(integrationOutbox.id, root.id));
          fixtureOutboundControls.reconcile = async () => {
            await provider.wait();
            return {
              found: true,
              providerContacted: true,
              providerMessageId: conversation,
              receipt,
            };
          };
        }
        const job =
          lane === "send"
            ? createIntegrationOutboxDispatchJob(first.db)
            : createIntegrationOutboxReconcileJob(first.db);
        const [claimed] = await job.claim(first.db, { limit: 1 });
        if (!claimed) throw new Error("Missing root claim");
        const settling = job.run(claimed);
        const observed = Promise.allSettled([settling]);
        const entered = barrier(),
          proceed = barrier();
        let holder: Promise<void> | undefined;
        try {
          await provider.reached;
          // Forge sends hold the account exclusively, then take the same task.
          holder = second.db.transaction(async (tx) => {
            await lockAccountDeletionAuthority(tx, f.accountId, "update");
            entered.release();
            await proceed.wait;
            await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.id, f.taskId))
              .for(TASK_ROW_LOCK, { noWait: true });
          });
          void Promise.allSettled([holder]);
          await entered.wait;
          provider.release();
          expect(await env.waitUntilBlocked(first, { operation: settling })).toContain(second.pid);
          proceed.release();
          await holder;
          await settling;
          expect(await outboxRow(root.id)).toMatchObject({
            status: "sent",
            providerMessageId: conversation,
          });
        } finally {
          provider.release();
          proceed.release();
          await Promise.allSettled([...(holder ? [holder] : []), settling]);
          await observed;
        }
      },
    );

    for (const mode of ["reopen", "stop"] as const) {
      it.each(["close first", "settlement first"] as const)(
        `OUT-RootClose: %s preserves ${mode} closure through outbox settlement`,
        async (order) => {
          const { f, channel, root } = await rootFixture(mode);
          const dispatch = outboundBarrier();
          const conversation = randomUUID();
          fixtureOutboundControls.dispatch = async () => {
            await dispatch.wait();
            return {
              sent: true,
              providerMessageId: conversation,
              receipt: { coordinates: { connectionKey: f.identity.connectionKey, conversation } },
            };
          };
          const { job, claimed } = await claimOne(first.db);
          expect(claimed.id).toBe(root.id);
          const settling = job.run(claimed);
          const observed = Promise.allSettled([settling]);
          const gate = await installTriggerGate(
            keeper,
            order === "close first" ? "task_states" : "task_channels",
            "UPDATE",
            order === "close first"
              ? `NEW.task_id = '${f.taskId}' AND NEW.phase = 'closed'`
              : `NEW.id = '${channel.id}' AND NEW.status = 'active'`,
          );
          const deadlocks = await deadlockCount(env, [first, second]);
          let closing: ReturnType<typeof closeOwner> | undefined;
          try {
            await dispatch.reached;
            const prepared = await outboxRow(root.id);
            expect(prepared.rootClaimId).toBeTruthy();
            await gate.close();
            if (order === "close first") {
              closing = closeOwner(second.db, f);
              void Promise.allSettled([closing]);
              expect(await env.waitUntilBlocked(second, { operation: closing })).toContain(
                keeper.pid,
              );
              dispatch.release();
              expect(await env.waitUntilBlocked(first, { operation: settling })).toContain(
                second.pid,
              );
            } else {
              dispatch.release();
              expect(await env.waitUntilBlocked(first, { operation: settling })).toContain(
                keeper.pid,
              );
              closing = closeOwner(second.db, f);
              void Promise.allSettled([closing]);
              expect(await env.waitUntilBlocked(second, { operation: closing })).toContain(
                first.pid,
              );
            }
            await gate.open();
            const closed = await closing;
            await settling;
            const [claim] = await env.readCommitted<{
              status: string;
              key_scope: string;
              key: string;
              closed_event_id: string;
              closed_at: Date;
              expires_at: Date | null;
              closure_reason: string;
            }>(
              "SELECT status, key_scope, key, closed_event_id, closed_at, expires_at, closure_reason FROM task_subscriptions WHERE id = $1",
              [prepared.rootClaimId],
            );
            expect(claim).toMatchObject({
              status: mode === "reopen" ? "reopenable" : "closed",
              key_scope: scopedKey(
                { ...f.identity, provider: "fixture-outbound" },
                "conversation",
                "root",
              ),
              key: conversation,
              closed_event_id: closed.eventId,
              closure_reason: "success",
            });
            expect(claim?.closed_at).toBeInstanceOf(Date);
            expect(claim?.expires_at?.getTime() ?? null).toBe(
              mode === "reopen" ? (claim?.closed_at.getTime() ?? 0) + 7 * 86_400_000 : null,
            );
            expect(await outboxRow(root.id)).toMatchObject({
              status: "sent",
              providerMessageId: conversation,
            });
            expect(await deadlockCount(env, [first, second])).toBe(deadlocks);
          } finally {
            dispatch.release();
            await gate.open();
            await Promise.allSettled([settling, ...(closing ? [closing] : [])]);
            await observed;
            await gate.drop();
          }
        },
      );
    }

    it("OUT-Lane: competing workers serialize sends under the channel lock", async () => {
      const f = await runningOwner();
      const channel = await outboundChannel(f);
      await seed.db
        .update(tasks)
        .set({ integrationOriginChannelKey: channel.logicalKey })
        .where(eq(tasks.id, f.taskId));
      function notice(state: "closed" | "reopened") {
        return seed.db.transaction((tx) =>
          enqueueLifecycleOutboxOp(tx, {
            subject: { taskId: f.taskId, channelId: channel.id },
            op: "status",
            payload: {
              op: "status",
              state,
              text: "",
              ...(state === "closed" ? { outcome: "success" as const } : {}),
            },
            actor: { kind: "system" },
            idempotencyKey: randomUUID(),
            laneRole: state === "closed" ? "terminal" : "transition",
          }),
        );
      }
      const older = await notice("closed");
      const { job: firstJob, claimed: firstClaim } = await claimOne(first.db);
      const gate = await installTriggerGate(
        keeper,
        "integration_outbox",
        "UPDATE",
        `NEW.id = '${older.id}' AND NEW.status = 'sending'`,
      );
      const dispatch = outboundBarrier();
      fixtureOutboundControls.dispatch = async (op) => {
        if (op.id === older.id) await dispatch.wait();
        return { sent: true };
      };
      // Terminal notices precede transitions even when both are pending.
      const newer = await notice("reopened");
      const { job: secondJob, claimed: secondClaim } = await claimOne(second.db);
      expect(secondClaim.id).toBe(newer.id);
      await gate.close();
      const leading = firstJob.run(firstClaim);
      const observed = Promise.allSettled([leading]);
      let trailing: ReturnType<typeof secondJob.run> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: leading })).toContain(keeper.pid);
        trailing = secondJob.run(secondClaim);
        void Promise.allSettled([trailing]);
        expect(await env.waitUntilBlocked(second, { operation: trailing })).toContain(first.pid);
        await gate.open();
        await dispatch.reached;
        await trailing;
        expect(
          await env.readCommitted(
            "SELECT id, status FROM integration_outbox WHERE channel_id = $1 AND status = 'sending'",
            [channel.id],
          ),
        ).toEqual([{ id: older.id, status: "sending" }]);
        expect(fixtureOutboundControls.calls.map((row) => row.id)).toEqual([older.id]);
        dispatch.release();
        await leading;
        await drainOutbound(second.db);
        expect(fixtureOutboundControls.calls.map((row) => row.id)).toEqual([older.id, newer.id]);
        expect((await outboxRow(newer.id)).status).toBe("sent");
      } finally {
        dispatch.release();
        await gate.open();
        await Promise.allSettled([leading, ...(trailing ? [trailing] : [])]);
        await observed;
        await gate.drop();
      }
    });
  });
  describe("prepared occurrence twin arbitration", () => {
    it("does not hold a connection across enrichment and serializes the hydrated twins", async () => {
      registerFixturePreparationProvider();
      fixturePreparation.reset();
      const f = await fixture(null, "fixture-preparation");
      const barrier = outboundBarrier();
      const left = fixtureOccurrence(f.accountId, f.identity.connectionKey, {
        provider: "fixture-preparation",
        subjectKey: "prepared-overlap",
        subjectRevision: "1",
      });
      left.envelope = {
        ...left.envelope,
        provider: "fixture-preparation",
        type: "fresh",
        text: "",
      };
      const right = fixtureOccurrence(f.accountId, f.identity.connectionKey, {
        provider: "fixture-preparation",
        subjectKey: "prepared-overlap",
        subjectRevision: "1",
      });
      right.envelope = {
        ...right.envelope,
        provider: "fixture-preparation",
        type: "fresh",
        text: "full",
      };
      fixturePreparation.enrich = async (_db, { inbox }) => {
        if (inbox.occurrenceId === left.occurrenceId) await barrier.wait();
        return {
          envelope: { ...inbox.envelope, text: "full authenticated twin" },
          payload: { message: "full twin" },
        };
      };
      const a = await first.db.transaction((tx) => admitPreparedInboxOccurrence(tx, left));
      const b = await second.db.transaction((tx) => admitPreparedInboxOccurrence(tx, right));
      if (!a.deliveryId || !b.deliveryId) throw new Error("Missing twin delivery");
      const running = processIntegrationDelivery(first.db, a.deliveryId);
      const observed = Promise.allSettled([running]);
      try {
        await barrier.reached;
        await assertSessionConnectionFree(first);
        await processIntegrationDelivery(second.db, b.deliveryId);
        await assertSessionConnectionFree(second);
      } finally {
        barrier.release();
      }
      expect(await observed).toMatchObject([{ status: "fulfilled" }]);
      const rows = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.accountId, f.accountId));
      expect(rows.filter((row) => row.decision === "created")).toHaveLength(1);
      expect(
        rows.every((row) => row.preparedOccurrence?.envelope.text === "full authenticated twin"),
      ).toBe(true);
      const created = await seed.db.select().from(tasks).where(eq(tasks.projectId, f.projectId));
      expect(created).toHaveLength(2);
      expect(created.find((task) => task.id !== f.taskId)?.content).toBe("Investigate full twin");
    });
  });
});

import {
  fixturePreparation,
  registerFixturePreparationProvider,
} from "../helpers/fixture-provider-extensions";

// S0-A: real backend interleavings for the provider-neutral hold protocol.
describePostgres("S0-A identity hold concurrency", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let left: PostgresSession;
  let right: PostgresSession;
  let gate: PostgresSession;
  beforeAll(async () => {
    registerFixtureIdentityProvider();
    env = await createPostgresTestEnv({ label: "identity_holds", schema: { kind: "app" } });
    [seed, left, right, gate] = await Promise.all([
      env.session("identity seed"),
      env.session("identity left"),
      env.session("identity right"),
      env.session("identity gate"),
    ]);
  }, 180_000);
  afterAll(async () => {
    await flushBackgroundWork();
    await env.destroy();
  });
  async function fixture() {
    const s = await scaffoldTask(seed.db, { withWorker: false, taskStatus: "created" });
    const key = randomUUID();
    const runtimeId = (await createTestRuntime(seed.db, { accountId: s.accountId })).runtimeId;
    await insertFixtureCredential(seed.db, {
      id: key,
      projectId: s.projectId,
      label: "identity:pending",
      createdBy: s.userId,
    });
    const connection = { accountId: s.accountId, provider: "fixture-identity", connectionKey: key };
    await seed.db.transaction(async (tx) => {
      const loopInput: Parameters<typeof createLoop>[1] = {
        projectId: s.projectId,
        name: "Identity",
        action: "create",
        workflowId: s.workflowId,
        runtimeId,
        runAsUserId: s.userId,
        trigger: {
          provider: connection.provider,
          eventTypes: ["fresh"],
          authorityConfig: { id: key },
        },
        config: { title: "Identity work" },
      };
      await prepareLoopCreation(tx, loopInput);
      await seedProjectLoop(tx, loopInput, s.userId, {
        systemKey: "fixture:identity",
        enabled: true,
      });
    });
    await seed.db.transaction(async (tx) => {
      await prepareConnectionDefault(tx, connection, s.projectId);
      await setConnectionDefaultProject(tx, connection, s.projectId);
    });
    const occurrence = (mutation = false) => {
      const input = fixtureOccurrence(s.accountId, key, {
        provider: connection.provider,
        conversationKey: key,
        subjectKey: randomUUID(),
        subjectRevision: "1",
        ...(mutation ? { eventClass: "input_mutation" as const } : {}),
      });
      input.envelope = {
        ...input.envelope,
        provider: connection.provider,
        type: mutation ? "edit" : "fresh",
        actor: { providerUserId: "sender", isBot: false, machine: false },
      };
      return input;
    };
    const admit = async (input = occurrence()) => {
      const result = await seed.db.transaction((tx) => admitPreparedInboxOccurrence(tx, input));
      if (!result.deliveryId) throw new Error("Missing identity delivery");
      return { id: result.deliveryId, input };
    };
    return {
      connection,
      occurrence,
      admit,
      map: () =>
        seed.db
          .update(fixtureCredentials)
          .set({ name: "identity:mapped" })
          .where(eq(fixtureCredentials.id, key)),
    };
  }
  it("concurrent joins serialize through the group gate and create one prompt", async () => {
    const f = await fixture();
    const a = await f.admit();
    const b = await f.admit();
    const held = outboundBarrier();
    const holding = gate.db.transaction(async (tx) => {
      await lockIdentityHoldGroup(
        tx,
        identityHoldKey({ ...a.input, actor: a.input.envelope.actor }),
      );
      await held.wait();
    });
    const holdingObserved = Promise.allSettled([holding]);
    await held.reached;
    const one = processIntegrationDelivery(left.db, a.id);
    const two = processIntegrationDelivery(right.db, b.id);
    const observed = Promise.allSettled([one, two]);
    try {
      await env.waitUntilBlocked(left, { operation: one });
      await env.waitUntilBlocked(right, { operation: two });
    } finally {
      held.release();
    }
    expect((await observed).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    await holdingObserved;
    const rows = await seed.db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.accountId, f.connection.accountId));
    expect(rows.every((row) => row.status === "awaiting_identity" && row.identityHoldActive)).toBe(
      true,
    );
    expect(rows.filter((row) => row.identityGroupId === null)).toHaveLength(1);
    expect(
      await seed.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.accountId, f.connection.accountId)),
    ).toHaveLength(1);
  });
  it("serializes leader deletion with a joining request and preserves the queued prompt", async () => {
    const f = await fixture();
    const a = await f.admit();
    const b = await f.admit();
    await processIntegrationDelivery(left.db, a.id);
    await processIntegrationDelivery(left.db, b.id);
    const mutation = f.occurrence(true);
    mutation.subjectKey = a.input.subjectKey;
    mutation.subjectRevision = "2";
    mutation.isDelete = true;
    const deletion = await f.admit(mutation);
    const c = await f.admit();
    const held = outboundBarrier();
    const holding = gate.db.transaction(async (tx) => {
      await lockIdentityHoldGroup(
        tx,
        identityHoldKey({ ...a.input, actor: a.input.envelope.actor }),
      );
      await held.wait();
    });
    const observedHolding = Promise.allSettled([holding]);
    await held.reached;
    const deleting = processIntegrationDelivery(left.db, deletion.id);
    const joining = processIntegrationDelivery(right.db, c.id);
    const observed = Promise.allSettled([deleting, joining]);
    try {
      await env.waitUntilBlocked(left, { operation: deleting });
      await env.waitUntilBlocked(right, { operation: joining });
    } finally {
      held.release();
    }
    expect((await observed).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    await observedHolding;
    const rows = await seed.db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.accountId, f.connection.accountId));
    const active = rows.filter((row) => row.status === "awaiting_identity");
    expect(active).toHaveLength(2);
    expect(active.filter((row) => row.identityGroupId === null)).toHaveLength(1);
    expect(active.every((row) => row.identityGeneration === 1)).toBe(true);
    const { loadIdentityHoldOrigin } = await import("@/server/integrations/routing/identity-holds");
    expect((await loadIdentityHoldOrigin(seed.db, a.id))?.status).toBe("awaiting_identity");
    expect(
      await seed.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.accountId, f.connection.accountId)),
    ).toHaveLength(1);
  });
  it.each(["mapping first", "hold first"])("does not lose a mapping wake: %s", async (order) => {
    const f = await fixture();
    const a = await f.admit();
    if (order === "mapping first") {
      const held = outboundBarrier();
      const holding = gate.db.transaction(async (tx) => {
        await lockIdentityHoldGroup(
          tx,
          identityHoldKey({ ...a.input, actor: a.input.envelope.actor }),
        );
        await held.wait();
      });
      const observedHolding = Promise.allSettled([holding]);
      await held.reached;
      const work = processIntegrationDelivery(left.db, a.id);
      const observed = Promise.allSettled([work]);
      try {
        await env.waitUntilBlocked(left, { operation: work });
        await f.map();
        await resumeIdentityHolds(right.db, f.connection, "sender");
      } finally {
        held.release();
      }
      expect((await observed)[0].status).toBe("fulfilled");
      await observedHolding;
    } else {
      await processIntegrationDelivery(left.db, a.id);
      await f.map();
      await resumeIdentityHolds(right.db, f.connection, "sender");
    }
    expect(
      (
        await seed.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, a.id))
      )[0],
    ).toMatchObject({ status: "settled", identityHoldActive: false });
  });
  it.each(["resume", "delete"])(
    "expiry racing %s cannot reactivate or orphan a receipt",
    async (operation) => {
      const f = await fixture();
      const a = await f.admit();
      await processIntegrationDelivery(left.db, a.id);
      const mutation = f.occurrence(true);
      mutation.subjectKey = a.input.subjectKey;
      mutation.subjectRevision = "2";
      mutation.isDelete = true;
      if (operation === "resume") await f.map();
      await seed.db
        .update(integrationInboxDeliveries)
        .set({ dueAt: dbNow() })
        .where(eq(integrationInboxDeliveries.id, a.id));
      const expiryJob = createIntegrationDeliveryJob(right.db);
      const expiryClaim = (await expiryJob.claim(right.db, { limit: 32 })).find(
        (row) => row.id === a.id,
      );
      if (!expiryClaim) throw new Error("Missing expiry claim");
      const deletion = await f.admit(mutation);
      const held = outboundBarrier();
      const holding = gate.db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, a.id));
        if (!row?.identityKey) throw new Error("Missing hold key");
        await lockIdentityHoldGroup(tx, row.identityKey);
        await tx
          .update(integrationInboxDeliveries)
          .set({ identityExpiresAt: sql`${dbNow()} - interval '1 second'`, dueAt: dbNow() })
          .where(eq(integrationInboxDeliveries.id, a.id));
        await held.wait();
      });
      const observedHolding = Promise.allSettled([holding]);
      await held.reached;
      const work =
        operation === "resume"
          ? resumeIdentityHolds(left.db, f.connection, "sender")
          : processIntegrationDelivery(left.db, deletion.id);
      const expiry = expiryJob.run(expiryClaim);
      const observed = Promise.allSettled([work, expiry]);
      try {
        await env.waitUntilBlocked(left, { operation: work });
        await env.waitUntilBlocked(right, { operation: expiry });
      } finally {
        held.release();
      }
      await observedHolding;
      expect((await observed).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      const [row] = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, a.id));
      expect(row).toMatchObject({ status: "settled", identityHoldActive: false });
      expect(["identity_expired", "deleted_before_identity"]).toContain(row?.reason);
      const [receipt] = await seed.db
        .select()
        .from(integrationReceipts)
        .where(eq(integrationReceipts.id, row?.receiptId ?? ""));
      expect(receipt).toMatchObject({ decision: row?.decision, reason: row?.reason });
    },
  );
});

describePostgres("SLK core Slack transport races", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let third: PostgresSession;
  let keeper: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "slack-core-transport", schema: { kind: "app" } });
    seed = await env.session("slack-seed");
    first = await env.session("slack-first");
    second = await env.session("slack-second");
    third = await env.session("slack-third");
    keeper = await env.session("slack-keeper");
  });
  afterAll(async () => {
    await flushBackgroundWork();
    await env.destroy();
  });
  beforeEach(async () => {
    await seed.db.delete(integrationOutbox);
  });
  function normalized(
    f: Awaited<ReturnType<typeof createSlackCoreHarness>>,
    event: JsonObject,
    eventId: string,
  ) {
    const occurrence = normalizeSlackEvent({
      integration: asSlackAccountIntegration(f.installation),
      payload: {
        type: "event_callback",
        team_id: SLACK_CORE.workspaceId,
        api_app_id: SLACK_CORE.appId,
        event_id: eventId,
        event,
      },
      receivedAt: new Date(),
    });
    if (!occurrence) throw new Error("Slack normalization unexpectedly ignored event");
    return occurrence;
  }
  async function deliveryId(eventId: string) {
    const [row] = await env.readCommitted<{ id: string }>(
      "SELECT d.id FROM integration_inbox_deliveries d JOIN integration_inbox i ON i.id=d.inbox_id WHERE i.occurrence_id=$1",
      [eventId],
    );
    if (!row) throw new Error("Slack delivery missing");
    return row.id;
  }
  it.each(["delivery", "decision"])(
    "external admission fences %s takeover before final apply",
    async (kind) => {
      const {
        wrapSlackInbound,
        withInboundDelivery,
        withInboundDecisionGroup,
        ensureInboundFailureRegistry,
      } = await import("@/server/integrations/routing/external-failure");
      const { lockRoutingDelivery, settleRoutingDelivery } =
        await import("@/server/integrations/routing/settlement");
      const { lockRoutingAccountPrefix } =
        await import("@/server/integrations/routing/access-fence");
      const { lockDecisionGroup } = await import("@/server/integrations/routing/decision-lock");
      const { lockDecisionMembers, assertDecisionGroupLease } =
        await import("@/server/integrations/routing/decision-group-state");
      const { externalFailureCauses } = await import("@/server/db/schema");
      const f = await createSlackCoreHarness(seed.db);
      const observed = barrier();
      const resume = barrier();
      let work: Promise<void> | undefined;
      try {
        ensureInboundFailureRegistry();
        const eventId = `EXT_LEASE_${kind}`;
        await f.receive(slackCoreMessage(), eventId);
        const id = await deliveryId(eventId);
        const [row] = await seed.db
          .update(integrationInboxDeliveries)
          .set({
            claimToken: `lease-${kind}`,
            claimUntil: new Date(Date.now() + 60000),
            decisionKey: `group-${id}`,
            decisionGeneration: 2,
            decisionClaimToken: `decision-${kind}`,
            decisionClaimUntil: new Date(Date.now() + 60000),
          })
          .where(eq(integrationInboxDeliveries.id, id))
          .returning();
        if (!row) throw new Error("missing owner");
        const raw = {
          async usersInfo() {
            observed.release();
            await resume.wait;
            return { id: "human" };
          },
        };
        const client = wrapSlackInbound(first.db, raw, f.installation, "slack_inbound_permission");
        const attempt = async () => {
          await client.usersInfo();
          await first.db.transaction(async (tx) => {
            if (kind === "decision") {
              await lockRoutingAccountPrefix(tx, [row.accountId]);
              await lockDecisionGroup(tx, row.decisionKey ?? "");
              const members = await lockDecisionMembers(tx, row);
              const root = members.find((member) => member.id === row.id);
              if (!root) throw new Error("missing decision anchor");
              assertDecisionGroupLease(root, row.decisionClaimToken ?? "", new Date());
            }
            const live = await lockRoutingDelivery(tx, row);
            await settleRoutingDelivery(tx, live, "ignored", "must_not_apply");
          });
        };
        work =
          kind === "decision"
            ? withInboundDecisionGroup(row, attempt)
            : withInboundDelivery(row, attempt);
        const drained = Promise.allSettled([work]);
        await observed.wait;
        await assertSessionConnectionFree(first);
        await second.db
          .update(integrationInboxDeliveries)
          .set(
            kind === "decision"
              ? { decisionGeneration: row.decisionGeneration + 1 }
              : { claimToken: "replacement-token" },
          )
          .where(eq(integrationInboxDeliveries.id, id));
        resume.release();
        const [result] = await drained;
        expect(result).toMatchObject({
          status: "rejected",
          reason: { message: kind === "decision" ? "decision_group_changed" : "lost_lease" },
        });
        const [live] = await env.readCommitted<{ reason: string | null }>(
          "SELECT reason FROM integration_inbox_deliveries WHERE id=$1",
          [id],
        );
        expect(live?.reason).not.toBe("must_not_apply");
        expect(
          await seed.db
            .select()
            .from(externalFailureCauses)
            .where(eq(externalFailureCauses.accountId, row.accountId)),
        ).toEqual([]);
      } finally {
        resume.release();
        await work?.catch(() => undefined);
        f.dispose();
      }
    },
  );
  it("SLK-T02 concurrent duplicate mention and its full twin converge through actual normalization", async () => {
    const root = slackCoreMessage(),
      twin = slackCoreMessage({ type: "message", channel_type: "channel" });
    const reply = slackCoreMessage({
      type: "message",
      ts: "1800000001.000100",
      thread_ts: SLACK_CORE.rootTs,
      text: "one concurrent follow-up",
    });
    const f = await createSlackCoreHarness(seed.db, {
      fake: { replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [root, reply] } },
    });
    const gate = await installTriggerGate(
      keeper,
      "integration_receipts",
      "INSERT",
      "NEW.occurrence_id = 'EVPGDUP'",
      "AFTER",
    );
    let operations: Promise<PromiseSettledResult<AdmissionResult>[]> | undefined;
    try {
      await gate.close();
      const leading = first.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, normalized(f, root, "EVPGDUP")),
      );
      const observed = Promise.allSettled([leading]);
      expect(await env.waitUntilBlocked(first, { operation: leading })).toContain(keeper.pid);
      const duplicate = second.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, normalized(f, root, "EVPGDUP")),
      );
      const twinAdmission = third.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, normalized(f, twin, "EVPGTWIN")),
      );
      operations = Promise.allSettled([leading, duplicate, twinAdmission]);
      expect(await env.waitUntilBlocked(second, { operation: duplicate })).toContain(first.pid);
      await gate.open();
      const results = await operations;
      expect(results.map((result) => result.status)).toEqual([
        "fulfilled",
        "fulfilled",
        "fulfilled",
      ]);
      await observed;
      const a = await deliveryId("EVPGDUP"),
        b = await deliveryId("EVPGTWIN");
      const routed = await Promise.allSettled([
        processIntegrationDelivery(first.db, a),
        processIntegrationDelivery(second.db, a),
        processIntegrationDelivery(third.db, b),
      ]);
      expect(routed.map((result) => result.status)).toEqual([
        "fulfilled",
        "fulfilled",
        "fulfilled",
      ]);
      await f.inboxPass(new Date(Date.now() + 60_000));
      const [task] = await env.readCommitted<{ id: string }>(
        "SELECT id FROM tasks WHERE project_id=$1 AND source='slack'",
        [f.scaffold.projectId],
      );
      if (!task) throw new Error("Slack task missing");
      expect(
        await env.readCommitted("SELECT id FROM tasks WHERE project_id=$1 AND source='slack'", [
          f.scaffold.projectId,
        ]),
      ).toHaveLength(1);
      expect(
        await env.readCommitted("SELECT id FROM task_channels WHERE task_id=$1", [task.id]),
      ).toHaveLength(1);
      expect(
        await env.readCommitted(
          "SELECT id FROM task_subscriptions WHERE task_id=$1 AND purpose='continuation'",
          [task.id],
        ),
      ).toHaveLength(1);
      expect(
        await env.readCommitted("SELECT id FROM integration_inbox WHERE connection_key=$1", [
          f.installation.id,
        ]),
      ).toHaveLength(2);
      const fa = await first.db.transaction((tx) =>
        admitPreparedInboxOccurrence(tx, normalized(f, reply, "EVPGREPLY1")),
      );
      const fb = await second.db.transaction((tx) =>
        admitPreparedInboxOccurrence(
          tx,
          normalized(f, { ...reply, type: "app_mention" }, "EVPGREPLY2"),
        ),
      );
      if (!fa.deliveryId || !fb.deliveryId) throw new Error("Follow-up delivery missing");
      expect(
        (
          await Promise.allSettled([
            processIntegrationDelivery(first.db, fa.deliveryId),
            processIntegrationDelivery(second.db, fb.deliveryId),
          ])
        ).every((result) => result.status === "fulfilled"),
      ).toBe(true);
      await f.inboxPass(new Date(Date.now() + 60_000));
      expect(
        await env.readCommitted(
          "SELECT id::text FROM task_input_mailbox WHERE task_id=$1 UNION ALL SELECT id::text FROM pending_agent_inputs WHERE task_id=$1 AND integration_delivery_id IS NOT NULL",
          [task.id],
        ),
      ).toHaveLength(1);
    } finally {
      await gate.open();
      if (operations) await operations;
      await gate.drop();
      f.dispose();
    }
  });

  it("serializes distinct wake-bot deliveries on the same task into one active wake and one passive input", async () => {
    const f = await createSlackCoreMention(seed.db);
    await flushBackgroundWork();
    const entityId = randomUUID();
    await seed.db.insert(accountIntegrationEntities).values({
      id: entityId,
      accountIntegrationId: f.installation.id,
      kind: "user",
      externalId: "UPGWAKE",
      name: "builder",
    });
    await seed.db.insert(projectWakeBots).values({ projectId: f.scaffold.projectId, entityId });
    const eventIds = [randomUUID(), randomUUID()];
    for (const [index, eventId] of eventIds.entries()) {
      const event = slackCoreMessage({
        type: "message",
        ts: `180000000${index + 1}.000700`,
        thread_ts: SLACK_CORE.rootTs,
        text: `wake race ${index}`,
        user: "UPGWAKE",
        bot_id: "BPGWAKE",
        subtype: "bot_message",
      });
      f.seedRemoteMessage(event);
      expect((await f.receive(event, eventId)).status).toBe(200);
    }
    const ids = await Promise.all(eventIds.map(deliveryId));
    const a = ids[0],
      b = ids[1];
    if (!a || !b) throw new Error("Missing wake race deliveries");
    const gate = await installTriggerGate(
      keeper,
      "task_bot_wakes",
      "INSERT",
      `NEW.task_id = '${f.task.id}'`,
      "AFTER",
    );
    const operations: Promise<void>[] = [];
    try {
      await gate.close();
      const leading = processIntegrationDelivery(first.db, a);
      operations.push(leading);
      const observedFirst = Promise.allSettled([leading]);
      expect(await env.waitUntilBlocked(first, { operation: leading })).toContain(keeper.pid);
      const contender = processIntegrationDelivery(second.db, b);
      operations.push(contender);
      const observedSecond = Promise.allSettled([contender]);
      expect(await env.waitUntilBlocked(second, { operation: contender })).toContain(first.pid);
      expect(
        await env.readCommitted("SELECT * FROM task_bot_wakes WHERE task_id=$1", [f.task.id]),
      ).toHaveLength(0);
      await gate.open();
      const results = await Promise.all([observedFirst, observedSecond]);
      expect(results.flat().map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      const rows = await env.readCommitted<{ id: string; decision: string; reason: string | null }>(
        "SELECT id, decision, reason FROM integration_inbox_deliveries WHERE id IN ($1::uuid, $2::uuid)",
        [a, b],
      );
      expect(rows.map((row) => row.decision).sort()).toEqual(["followup", "ignored"]);
      expect(rows.find((row) => row.decision === "ignored")?.reason).toBe("context_only");
      const active = rows.find((row) => row.decision === "followup");
      expect(
        await env.readCommitted(
          "SELECT entity_id, delivery_id FROM task_bot_wakes WHERE task_id=$1",
          [f.task.id],
        ),
      ).toEqual([{ entity_id: entityId, delivery_id: active?.id }]);
      expect(
        await env.readCommitted(
          `SELECT delivery_id FROM task_input_mailbox
           WHERE delivery_id IN ($1::uuid,$2::uuid) AND drained_at IS NULL
           UNION ALL SELECT integration_delivery_id AS delivery_id FROM pending_agent_inputs
           WHERE integration_delivery_id IN ($1::uuid,$2::uuid)`,
          [a, b],
        ),
      ).toEqual([{ delivery_id: active?.id }]);
      const passive = rows.find((row) => row.decision === "ignored");
      expect(
        await env.readCommitted(
          `SELECT d.id AS delivery_id FROM integration_channel_context c
           JOIN integration_inbox_deliveries d ON d.inbox_id = c.source_inbox_id
           WHERE c.task_id=$1`,
          [f.task.id],
        ),
      ).toEqual([{ delivery_id: passive?.id }]);
    } finally {
      await gate.open();
      await Promise.allSettled(operations);
      await gate.drop();
      await flushBackgroundWork();
      f.dispose();
    }
  });

  it("serializes wake-bot approvals on different integrations under the project-wide fifty cap", async () => {
    const f = await createSlackCoreHarness(seed.db);
    const other = await seedSlackIntegration(seed.db, f.scaffold, {
      integration: {
        externalWorkspaceId: "TPGCAPOTHER",
        botUserId: "UPGCAPOTHER",
        botId: "BPGCAPOTHER",
      },
    });
    const groups = [f.installation.id, other.integration.id].map((integrationId, group) => ({
      integrationId,
      entities: Array.from({ length: group === 0 ? 25 : 24 }, (_, index) => ({
        id: randomUUID(),
        accountIntegrationId: integrationId,
        kind: "user" as const,
        externalId: `UPGCAP${group}_${index}`,
        name: `bot${group}_${index}`,
      })),
    }));
    for (const group of groups) {
      await seed.db.insert(accountIntegrationEntities).values(group.entities);
      await seed.db.insert(projectWakeBots).values(
        group.entities.map((entity) => ({
          projectId: f.scaffold.projectId,
          entityId: entity.id,
        })),
      );
    }
    const clients = new Map(
      [f.installation, other.integration].map((installation, index) => [
        installation.id,
        createFakeSlackClient({
          authTest: {
            team_id: installation.externalWorkspaceId,
            user_id: installation.botUserId,
            bot_id: installation.botId ?? `BPGCAP${index}`,
          },
          listPages: [
            [
              index === 0
                ? { id: "UADD_A", name: "add-a", is_bot: true }
                : { id: "UADD_B", name: "add-b", is_bot: true },
            ],
          ],
        }),
      ]),
    );
    const factory = vi
      .spyOn(slackClientModule, "defaultAccountSlackClientFactory")
      .mockImplementation((installation) => {
        const client = clients.get(installation.id);
        if (!client) throw new Error("Unexpected Slack installation");
        return client;
      });
    const gate = await installTriggerGate(
      keeper,
      "project_wake_bots",
      "INSERT",
      `NEW.project_id = '${f.scaffold.projectId}'`,
      "AFTER",
    );
    const operations: ReturnType<typeof setProjectWakeBots>[] = [];
    try {
      const [a, b] = groups;
      if (!a || !b) throw new Error("Missing cap test groups");
      await gate.close();
      const leading = setProjectWakeBots(first.db, {
        projectId: f.scaffold.projectId,
        accountIntegrationId: a.integrationId,
        keep: a.entities.map((entity) => entity.id),
        add: ["add-a"],
      });
      operations.push(leading);
      const observedFirst = Promise.allSettled([leading]);
      expect(await env.waitUntilBlocked(first, { operation: leading })).toContain(keeper.pid);
      const contender = setProjectWakeBots(second.db, {
        projectId: f.scaffold.projectId,
        accountIntegrationId: b.integrationId,
        keep: b.entities.map((entity) => entity.id),
        add: ["add-b"],
      });
      operations.push(contender);
      const observedSecond = Promise.allSettled([contender]);
      expect(await env.waitUntilBlocked(second, { operation: contender })).toContain(first.pid);
      expect(
        await env.readCommitted("SELECT * FROM project_wake_bots WHERE project_id=$1", [
          f.scaffold.projectId,
        ]),
      ).toHaveLength(49);
      await gate.open();
      expect((await observedFirst)[0].status).toBe("fulfilled");
      const loser = (await observedSecond)[0];
      expect(loser.status).toBe("rejected");
      if (loser.status === "rejected") expect(loser.reason).toMatchObject({ code: "BAD_REQUEST" });
      expect(
        await env.readCommitted("SELECT * FROM project_wake_bots WHERE project_id=$1", [
          f.scaffold.projectId,
        ]),
      ).toHaveLength(50);
      const counts = await env.readCommitted<{ account_integration_id: string; count: number }>(
        "SELECT e.account_integration_id, count(*)::int AS count FROM project_wake_bots w JOIN account_integration_entities e ON e.id=w.entity_id WHERE w.project_id=$1 GROUP BY e.account_integration_id",
        [f.scaffold.projectId],
      );
      expect(counts).toEqual(
        expect.arrayContaining([
          { account_integration_id: a.integrationId, count: 26 },
          { account_integration_id: b.integrationId, count: 24 },
        ]),
      );
      expect(
        await env.readCommitted(
          "SELECT id FROM account_integration_entities WHERE account_integration_id=$1 AND external_id='UADD_B'",
          [b.integrationId],
        ),
      ).toHaveLength(0);
    } finally {
      await gate.open();
      await Promise.allSettled(operations);
      await gate.drop();
      factory.mockRestore();
      f.dispose();
    }
  });

  async function pendingReportsRoot() {
    const posted = outboundBarrier();
    const receipt: { ts: string | null } = { ts: null };
    const replies: Record<string, SlackMessage[]> = {};
    const f = await createSlackCoreHarness(seed.db, {
      fake: {
        replies,
        members: { CREPORTS: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId] },
        afterPostMessage: async (result) => {
          receipt.ts = result.ts;
          await posted.wait();
        },
      },
    });
    replies[`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`] = [toSlackMessage(slackCoreMessage())];
    await f.publishSeed("mention", {
      channels: [
        { triggerOrigin: true, result: false },
        {
          provider: "slack",
          kind: "channel",
          destination: { installationId: f.installation.id, channel: "CREPORTS" },
          result: true,
          triggerOrigin: false,
        },
      ],
      afterClose: { mode: "reopen", ttlDays: 1 },
    });
    await f.receive(slackCoreMessage());
    await f.inboxPass();
    const [task] = await f.createdTasks();
    if (!task) throw new Error("Reports task missing");
    const [channel] = await seed.db
      .select()
      .from(taskChannels)
      .where(
        and(
          eq(taskChannels.taskId, task.id),
          sql`${taskChannels.coordinates}->>'channel' = 'CREPORTS'`,
        ),
      );
    if (!channel) throw new Error("Reports channel missing");
    const root = await seed.db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: task.id, channelId: channel.id },
        op: "post",
        payload: { op: "post", text: "Reports root" },
        actor: { kind: "system" },
        idempotencyKey: "slack-reports-root",
      }),
    );
    expect(root.op).toBe("create_root");
    const job = createIntegrationOutboxDispatchJob(first.db);
    const claims = await job.claim(first.db, { limit: 32 });
    const claimed = claims.find((op) => op.id === root.id);
    if (!claimed) throw new Error("Reports root not claimable");
    const statusOps = claims.filter((op) => op.id !== root.id);
    // Admission owns one queued origin receipt; it must not create a public Result status.
    expect(statusOps).toHaveLength(1);
    expect(new Set(statusOps.map((op) => op.channelId)).size).toBe(statusOps.length);
    const [origin] = await seed.db
      .select()
      .from(taskChannels)
      .where(
        and(
          eq(taskChannels.taskId, task.id),
          sql`${taskChannels.coordinates}->>'channel' = ${SLACK_CORE.channelId}`,
        ),
      );
    if (!origin) throw new Error("origin receipt channel missing");
    for (const op of statusOps) {
      expect(op).toMatchObject({
        op: "status",
        subjectKind: "task_channel",
        taskId: task.id,
        channelId: origin.id,
        laneRole: "transition",
      });
      expect(op.channelId).not.toBe(channel.id);
      // Effective setup phase must queue the origin glyph even before its projection exists.
      expect(op.payload).toMatchObject({
        op: "status",
        snapshot: {
          phase: "setup",
          activity: "queued",
          targets: [
            { messageId: SLACK_CORE.rootTs, role: "origin", answered: false, state: "queued" },
          ],
        },
      });
    }
    // Finish routed startup before the controlled root-confirmation/archive race begins.
    await flushBackgroundWork();
    return { ...f, task, channel, root, job, claimed, posted, receipt, replies };
  }
  async function rootReply(f: Awaited<ReturnType<typeof pendingReportsRoot>>, suffix: string) {
    const threadTs = f.receipt.ts;
    if (!threadTs) throw new Error("Slack has not accepted the root");
    const messages = await f.client.conversationsReplies({
      channel: "CREPORTS",
      ts: threadTs,
      include_all_metadata: true,
    });
    const parent = messages.messages[0];
    if (!parent) throw new Error("Slack root missing");
    const event = slackCoreMessage({
      type: "message",
      channel: "CREPORTS",
      ts: `180000001${suffix}.000100`,
      thread_ts: threadTs,
      text: `Reports follow-up ${suffix}`,
    });
    f.replies[`CREPORTS:${threadTs}`] = [parent, toSlackMessage(event)];
    await f.receive(event, `EVPGREPORTS${suffix}`);
    return deliveryId(`EVPGREPORTS${suffix}`);
  }
  it("SLK-T06 actual bot metadata holds an early reply, then confirmation releases it and closure blocks wake", async () => {
    const f = await pendingReportsRoot();
    const sending = f.job.run(f.claimed),
      observed = Promise.allSettled([sending]);
    try {
      await Promise.race([
        f.posted.reached,
        sending.then(() => {
          throw new Error("root dispatch completed without reaching provider gate");
        }),
      ]);
      await assertSessionConnectionFree(first);
      expect(f.receipt.ts).not.toBe(f.root.marker);
      const id = await rootReply(f, "1");
      await processIntegrationDelivery(second.db, id);
      expect(
        await env.readCommitted(
          "SELECT status, prepared_occurrence->>'parentRootMarker' AS marker FROM integration_inbox_deliveries WHERE id=$1",
          [id],
        ),
      ).toEqual([{ status: "held", marker: f.root.marker }]);
      expect(
        await env.readCommitted("SELECT id FROM task_input_mailbox WHERE task_id=$1", [f.task.id]),
      ).toHaveLength(0);
      f.posted.release();
      await sending;
      await processIntegrationDelivery(second.db, id);
      expect(
        await env.readCommitted(
          "SELECT status, decision, task_id FROM integration_inbox_deliveries WHERE id=$1",
          [id],
        ),
      ).toEqual([{ status: "settled", decision: "followup", task_id: f.task.id }]);
      const late = await rootReply(f, "2");
      await processIntegrationDelivery(second.db, late);
      expect(
        await env.readCommitted("SELECT decision FROM integration_inbox_deliveries WHERE id=$1", [
          late,
        ]),
      ).toEqual([{ decision: "followup" }]);
      expect(
        await env.readCommitted(
          "SELECT id FROM task_subscriptions WHERE task_id=$1 AND channel_id=$2 AND status='open'",
          [f.task.id, f.channel.id],
        ),
      ).toHaveLength(1);
      await f.receive({ type: "channel_archive", channel: "CREPORTS" }, "EVPGARCHIVE");
      await processIntegrationDelivery(second.db, await deliveryId("EVPGARCHIVE"));
      const before = await env.readCommitted("SELECT id FROM task_input_mailbox WHERE task_id=$1", [
        f.task.id,
      ]);
      const after = await rootReply(f, "3");
      await processIntegrationDelivery(second.db, after);
      expect(
        await env.readCommitted("SELECT id FROM task_input_mailbox WHERE task_id=$1", [f.task.id]),
      ).toHaveLength(before.length);
      expect(
        await env.readCommitted("SELECT decision FROM integration_inbox_deliveries WHERE id=$1", [
          after,
        ]),
      ).not.toEqual([{ decision: "followup" }]);
    } finally {
      f.posted.release();
      await observed;
      await flushBackgroundWork();
      f.dispose();
    }
  });
  it.each(["archive-first", "confirmation-first"] as const)(
    "SLK-T06 archive vs root confirmation: %s cannot leave an active claim",
    async (order) => {
      const f = await pendingReportsRoot();
      const sending = f.job.run(f.claimed),
        observed = Promise.allSettled([sending]);
      let gate: Awaited<ReturnType<typeof installTriggerGate>> | undefined;
      let archive: Promise<void> | undefined;
      try {
        await Promise.race([
          f.posted.reached,
          sending.then(() => {
            throw new Error("root dispatch completed without reaching provider gate");
          }),
        ]);
        await assertSessionConnectionFree(first);
        const before = await env.readCommitted(
          "SELECT phase, outcome, cycle FROM task_states WHERE task_id=$1",
          [f.task.id],
        );
        await f.receive(
          { type: "channel_archive", channel: "CREPORTS" },
          `EVPGARCHIVERACE${order}`,
        );
        const id = await deliveryId(`EVPGARCHIVERACE${order}`);
        if (order === "confirmation-first") {
          gate = await installTriggerGate(
            keeper,
            "task_channels",
            "UPDATE",
            `NEW.id = '${f.channel.id}' AND NEW.status = 'active'`,
          );
          await gate.close();
          f.posted.release();
          expect(await env.waitUntilBlocked(first, { operation: sending })).toContain(keeper.pid);
          archive = processIntegrationDelivery(second.db, id);
          const both = Promise.allSettled([sending, archive]);
          expect(await env.waitUntilBlocked(second, { operation: archive })).toContain(first.pid);
          await gate.open();
          expect((await both).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
        } else {
          await processIntegrationDelivery(second.db, id);
          expect(
            await env.readCommitted("SELECT status FROM task_channels WHERE id=$1", [f.channel.id]),
          ).toEqual([{ status: "closed" }]);
          f.posted.release();
          await sending;
        }
        expect(
          await env.readCommitted("SELECT status FROM task_channels WHERE id=$1", [f.channel.id]),
        ).toEqual([{ status: "closed" }]);
        expect(
          await env.readCommitted(
            "SELECT status, closure_reason FROM task_subscriptions WHERE task_id=$1 AND channel_id=$2",
            [f.task.id, f.channel.id],
          ),
        ).toEqual([{ status: "closed", closure_reason: "channel_archive" }]);
        expect(
          await env.readCommitted("SELECT status FROM integration_outbox WHERE id=$1", [f.root.id]),
        ).toEqual([{ status: "sent" }]);
        expect(
          await env.readCommitted(
            "SELECT phase, outcome, cycle FROM task_states WHERE task_id=$1",
            [f.task.id],
          ),
        ).toEqual(before);
        expect(
          await env.readCommitted(
            "SELECT id FROM events WHERE task_id=$1 AND event_type='TaskResultChannelLost'",
            [f.task.id],
          ),
        ).toHaveLength(1);
      } finally {
        f.posted.release();
        if (gate) await gate.open();
        await observed;
        if (archive) await Promise.allSettled([archive]);
        if (gate) await gate.drop();
        await flushBackgroundWork();
        f.dispose();
      }
    },
  );
});

describePostgres("Forge publication versus push discovery", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let publication: PostgresSession;
  let discovery: PostgresSession;
  let keeper: PostgresSession;
  const publicationQueries: string[] = [];
  const discoveryQueries: string[] = [];

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "forge_publication", schema: { kind: "app" } });
    [seed, publication, discovery, keeper] = await Promise.all([
      env.session("forge seed"),
      env.session("forge publication", { onQuery: (query) => publicationQueries.push(query) }),
      env.session("forge discovery", { onQuery: (query) => discoveryQueries.push(query) }),
      env.session("forge gate"),
    ]);
    const { setTestDb } = await import("@/server/db/client");
    setTestDb(seed.db);
    const { RuntimeGitProvider } = await import("@/server/git/provider");
    const { FORGE_SHA } = await import("../helpers/forge-routing");
    vi.spyOn(RuntimeGitProvider.prototype, "listOpenPullRequestsByHead").mockResolvedValue({
      pullRequests: [
        { number: 99, headSha: FORGE_SHA, headRepository: { id: "123", fullPath: "o/r" } },
      ],
      truncated: false,
    });
    vi.spyOn(RuntimeGitProvider.prototype, "getPullRequestTarget").mockResolvedValue({
      id: "501",
      number: 99,
      state: "open",
      webUrl: "https://github.com/o/r/pull/99",
      mergeable: true,
      targetBranch: "main",
      headBranch: "b1",
      headSha: FORGE_SHA,
      headRepository: { id: "123", fullPath: "o/r" },
      mergedAt: null,
      mergeCommitSha: null,
    });
  }, 180_000);

  afterAll(async () => {
    const { setTestDb } = await import("@/server/db/client");
    setTestDb(null);
    vi.restoreAllMocks();
    await env.destroy();
  });

  it.each(["publication", "discovery", "publication rollback"] as const)(
    "%s leads: artifact ownership serializes without attaching a conversation",
    async (leader) => {
      const { gitPushRequests, integrationInbox } = await import("@/server/db/schema");
      const { FORGE_SHA, ingestForgeFixture } = await import("../helpers/forge-routing");
      const { FORGE_OWNER_RESOLVER } = await import("@/server/integrations/forge/routing-types");
      const { processStagedForgeDelivery } =
        await import("@/server/integrations/routing/processor");
      const { recordSuccessfulPush } = await import("@/server/engine/push");
      const { rollbackBeforeCommit } = await import("../helpers/rollback-before-commit");
      const { s, authority, pushId } = await ownedForgeHead(seed.db, FORGE_SHA);
      const project = {
        id: s.projectId,
        accountId: s.accountId,
        gitProvider: authority.provider,
        repoUrl: authority.repository.url,
        forgeRepoId: authority.repository.id,
      };
      const loop: Parameters<typeof createLoop>[1] = {
        projectId: s.projectId,
        name: "Push discovery",
        action: "follow_up",
        runAsUserId: s.userId,
        trigger: {
          provider: authority.provider,
          eventTypes: ["github.push"],
          authorityConfig: {
            ...authority.config,
            repository: { host: authority.repository.host, id: authority.repository.id },
          },
        },
        config: {
          ownerResolver: FORGE_OWNER_RESOLVER,
          messages: { "github.push": "{event.text}" },
          channelReplies: "{event.text}",
          attachAsChannel: true,
          afterClose: { mode: "stop", ttlDays: 0 },
        },
      };
      await seed.db.transaction(async (tx) => {
        await prepareLoopCreation(tx, loop);
        await createLoop(tx, loop, s.userId);
      });
      await ingestForgeFixture(seed.db, {
        project,
        route: "project",
        event: "push",
        deliveryId: randomUUID(),
        payloadHash: "push-fixture",
        payload: {
          ref: "refs/heads/b1",
          before: "b".repeat(40),
          after: FORGE_SHA,
          deleted: false,
          sender: { id: 42, login: "ci[bot]", type: "Bot" },
          commits: [{ id: FORGE_SHA }],
        },
      });
      const [delivery] = await seed.db
        .select({ id: integrationInboxDeliveries.id })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(
          and(
            eq(integrationInbox.eventType, "github.push"),
            eq(integrationInbox.accountId, s.accountId),
          ),
        );
      if (!delivery) throw new Error("Missing signed push discovery delivery");
      const deliveryId = delivery.id;
      const gate = await installTriggerGate(
        keeper,
        leader === "discovery" ? "integration_inbox_deliveries" : "artifacts",
        leader === "discovery" ? "UPDATE" : "INSERT",
        leader === "discovery"
          ? `NEW.id = '${deliveryId}' AND NEW.status = 'settled'`
          : `NEW.task_id = '${s.taskId}' AND NEW.type = 'branch-pushed'`,
        "AFTER",
      );
      const winner = leader === "discovery" ? discovery : publication;
      const loser = leader === "discovery" ? publication : discovery;
      const publish = () =>
        recordSuccessfulPush(
          leader === "publication rollback"
            ? rollbackBeforeCommit(publication.db, async (tx) => {
                const { artifacts } = await import("@/server/db/schema");
                const rows = await tx
                  .select()
                  .from(artifacts)
                  .where(and(eq(artifacts.taskId, s.taskId), eq(artifacts.type, "branch-pushed")));
                return rows.length > 0;
              })
            : publication.db,
          s.taskId,
          project,
          { id: s.coordinator.id, branchName: "b1" },
          FORGE_SHA,
          {
            publicationRepository: {
              repoUrl: authority.repository.url,
              provider: authority.provider,
              forgeRepoId: authority.repository.id,
            },
            stillOwned: async (tx) =>
              !!(
                await tx
                  .select({ id: gitPushRequests.id })
                  .from(gitPushRequests)
                  .where(
                    and(
                      eq(gitPushRequests.id, pushId),
                      eq(gitPushRequests.taskId, s.taskId),
                      eq(gitPushRequests.state, "succeeded"),
                      eq(gitPushRequests.headSha, FORGE_SHA),
                    ),
                  )
              )[0],
          },
        );
      const discover = () => processStagedForgeDelivery(discovery.db, deliveryId);
      type Operation = ReturnType<typeof publish> | ReturnType<typeof discover>;
      let leading: Operation | undefined;
      let trailing: Operation | undefined;
      const beforeDeadlocks = await deadlockCount(env, [publication, discovery]);
      await gate.close();
      try {
        leading = leader === "discovery" ? discover() : publish();
        const observedLeading = Promise.allSettled([leading]);
        expect(await env.waitUntilBlocked(winner, { operation: leading })).toContain(keeper.pid);
        expect(
          await nowaitProbe(seed, "SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
            s.taskId,
          ]),
        ).toBe("locked");
        trailing = leader === "discovery" ? publish() : discover();
        const observedBoth = Promise.allSettled([leading, trailing]);
        expect(await env.waitUntilBlocked(loser, { operation: trailing })).toContain(winner.pid);
        const waitingQueries = leader === "discovery" ? publicationQueries : discoveryQueries;
        expect(waitingQueries.at(-1)).toContain('from "tasks"');
        expect(waitingQueries.at(-1)).toContain("for no key update");
        expect(
          await env.readCommitted("SELECT id FROM task_channels WHERE task_id=$1", [s.taskId]),
        ).toEqual([]);
        expect(
          await env.readCommitted("SELECT id FROM task_subscriptions WHERE task_id=$1", [s.taskId]),
        ).toEqual([]);
        expect(
          await env.readCommitted(
            "SELECT id FROM artifacts WHERE task_id=$1 AND type='branch-pushed'",
            [s.taskId],
          ),
        ).toEqual([]);
        await gate.open();
        const results = await observedBoth;
        expect(results.map((result) => result.status)).toEqual(
          leader === "publication rollback"
            ? ["rejected", "fulfilled"]
            : ["fulfilled", "fulfilled"],
        );
        if (leader === "publication rollback") {
          const failed = results[0];
          expect(failed.status === "rejected" ? failed.reason : null).toMatchObject({
            message: "producer rollback",
          });
          expect(
            await env.readCommitted(
              "SELECT id FROM artifacts WHERE task_id=$1 AND type='branch-pushed'",
              [s.taskId],
            ),
          ).toEqual([]);
        }
        expect(
          await env.readCommitted("SELECT id FROM task_channels WHERE task_id=$1", [s.taskId]),
        ).toEqual([]);
        expect(
          await env.readCommitted("SELECT id FROM task_subscriptions WHERE task_id=$1", [s.taskId]),
        ).toEqual([]);
        const artifacts = await env.readCommitted<{ ref_data: JsonObject }>(
          "SELECT ref_data FROM artifacts WHERE task_id=$1 AND type='branch-pushed'",
          [s.taskId],
        );
        expect(artifacts).toMatchObject(
          leader === "publication rollback"
            ? []
            : [
                {
                  ref_data: { branch: "b1", sha: FORGE_SHA },
                },
              ],
        );
        expect(artifacts).toHaveLength(leader === "publication rollback" ? 0 : 1);
        const [settled] = await seed.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, deliveryId));
        expect(settled).toMatchObject({
          status: "settled",
          taskId: s.taskId,
          decision: "followup",
        });
        expect(await deadlockCount(env, [publication, discovery])).toBe(beforeDeadlocks);
        await observedLeading;
      } finally {
        await gate.open();
        await Promise.allSettled([leading, trailing]);
        await gate.drop();
      }
    },
  );
});

async function ownedForgeHead(
  db: AppDb,
  headSha: string,
  provider: "github" | "gitlab" = "github",
) {
  const { gitPushRequests } = await import("@/server/db/schema");
  const { configureForgeAutomationFixture } = await import("../helpers/forge-routing");
  const s = await scaffoldTask(db, {
    withWorker: false,
    ...(provider === "gitlab" && {
      repository: { repoUrl: "https://gitlab.com/o/r", forgeRepoId: "123" },
    }),
  });
  if (provider === "gitlab") {
    const { seedProjectGitToken } = await import("../helpers/secrets");
    await seedProjectGitToken(db, s);
  }
  const authority = await configureForgeAutomationFixture(db, s);
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await connectTestRuntime(db, runtimeId);
  const pushId = randomUUID();
  await db.insert(gitPushRequests).values({
    id: pushId,
    taskId: s.taskId,
    projectId: s.projectId,
    runtimeId,
    coordinatorAgentId: s.coordinator.id,
    repoUrl: authority.repository.url,
    gitProvider: authority.provider,
    forgeRepoId: authority.repository.id,
    defaultBranch: "main",
    branch: "b1",
    origin: "manual",
    state: "succeeded",
    headSha,
    timeoutSeconds: 60,
    deadlineAt: new Date(),
    completedAt: new Date(),
  });
  return { s, authority, pushId };
}

describePostgres("Forge state application once-only after admission", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "forge_state_once", schema: { kind: "app" } });
    [seed, first, second] = await Promise.all([
      env.session("state seed"),
      env.session("state first"),
      env.session("state copy"),
    ]);
    const { setTestDb } = await import("@/server/db/client");
    setTestDb(seed.db);
    const { ensureRoutingProviders } = await import("@/server/integrations/routing/providers");
    ensureRoutingProviders();
  }, 180_000);
  afterAll(async () => {
    const { setTestDb } = await import("@/server/db/client");
    setTestDb(null);
    vi.restoreAllMocks();
    await env.destroy();
  });
  it.each([false, true])(
    "distinct signed GitLab copies hand off one owned pipeline; rollback=%s",
    async (rollback) => {
      const { integrationInbox, webhookDeliveries } = await import("@/server/db/schema");
      const { ingestForgeFixture } = await import("../helpers/forge-routing");
      const { rollbackBeforeCommit } = await import("../helpers/rollback-before-commit");
      const { recoverMachineFacts } =
        await import("@/server/integrations/forge/staged-repository-facts");
      const head = "c".repeat(40);
      const { s, authority } = await ownedForgeHead(seed.db, head, "gitlab");
      const scope = eq(forgeCiHeadStates.accountId, s.accountId);
      const semantic = eq(integrationInbox.accountId, s.accountId);
      const project = {
        id: s.projectId,
        accountId: s.accountId,
        gitProvider: authority.provider,
        repoUrl: authority.repository.url,
        forgeRepoId: authority.repository.id,
      };
      for (const deliveryId of ["pipeline-a", "pipeline-b"]) {
        await ingestForgeFixture(seed.db, {
          project,
          route: "project",
          event: "Pipeline Hook",
          deliveryId,
          payloadHash: deliveryId,
          payload: { object_attributes: { id: 21, status: "success", ref: "b1", sha: head } },
        });
      }
      const staged = await seed.db.select().from(integrationInbox).where(semantic);
      expect(staged).toHaveLength(1);
      const [fact] = staged;
      if (!fact) throw new Error("Missing signed pipeline fact");
      expect(fact.accessTarget.frozen).toMatchObject({
        machine: { state: "admitted", recipients: [{ taskId: s.taskId, sha: head }] },
        completion: null,
      });
      const copies = await seed.db
        .select()
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.projectId, s.projectId));
      expect(copies).toHaveLength(2);
      expect(copies.every((row) => row.status === "done")).toBe(true);
      const db = rollback
        ? rollbackBeforeCommit(first.db, async (tx) => {
            const [row] = await tx
              .select({ frozen: integrationInbox.accessTarget })
              .from(integrationInbox)
              .where(eq(integrationInbox.id, fact.id));
            const value = row?.frozen.frozen;
            return !!(
              value &&
              typeof value === "object" &&
              !Array.isArray(value) &&
              value.completion
            );
          })
        : first.db;
      if (rollback) {
        await expect(recoverMachineFacts(db, fact.id)).rejects.toThrow("producer rollback");
        expect(await seed.db.select().from(forgeCiHeadStates).where(scope)).toEqual([]);
        expect(
          (await seed.db.select().from(integrationInbox).where(semantic))[0]?.accessTarget.frozen,
        ).toMatchObject({ completion: null });
      }
      await Promise.all([
        recoverMachineFacts(first.db, fact.id),
        recoverMachineFacts(second.db, fact.id),
      ]);
      await recoverMachineFacts(seed.db, fact.id);
      const [done] = await seed.db.select().from(integrationInbox).where(semantic);
      expect(done?.accessTarget.frozen).toMatchObject({ completion: { kind: "handed_off" } });
      expect(await seed.db.select().from(forgeCiHeadStates).where(scope)).toMatchObject([
        { headSha: head, demandRevision: 2, generation: 0 },
      ]);
    },
  );
});

describePostgres("Forge review routing lock order and dead-letter recipients", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let keeper: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "forge_review_routing", schema: { kind: "app" } });
    [seed, first, second, keeper] = await Promise.all([
      env.session("CI seed"),
      env.session("CI first fact"),
      env.session("CI second fact"),
      env.session("CI gate"),
    ]);
    const { setTestDb } = await import("@/server/db/client");
    setTestDb(seed.db);
    const { ensureRoutingProviders } = await import("@/server/integrations/routing/providers");
    ensureRoutingProviders();
  }, 180_000);
  afterAll(async () => {
    const { setTestDb } = await import("@/server/db/client");
    setTestDb(null);
    vi.restoreAllMocks();
    await env.destroy();
  });
  const reviewHead = "d".repeat(40);

  async function reviewFixture(kind: "collab" | "bound" | "installation") {
    const schema = await import("@/server/db/schema");
    const { scaffoldCollabChildAdmission, updateTaskPolicy, buildMcpSession } =
      await import("../helpers/fixtures");
    const { mcpCreateDocument } = await import("@/server/engine/documents");
    const { bindProviderDocument, upsertProviderEntity } =
      await import("@/server/integrations/provider-entities");
    const { lockProviderBindingContext } = await import("@/server/integrations/access");
    const { fullGitShaSchema } = await import("@/server/db/json-types");
    const { lockAccountNotDeleting } = await import("@/server/db/account-deletion-authority");
    const { commitResultSubmission } = await import("@/server/engine/results/submission");
    const { ulid } = await import("ulid");
    const { configureForgeAutomationFixture } = await import("../helpers/forge-routing");
    const { ciOutcomeOccurrenceId } =
      await import("@/server/integrations/forge/ci-outcome-occurrence");
    const { lockedCiTask } = await import("@/server/integrations/forge/ci-pinned-owners");
    const { writeMachineCi } = await import("@/server/integrations/forge/machine-receipts");
    const { FORGE_OWNER_RESOLVER } = await import("@/server/integrations/forge/routing-types");
    const family = kind === "collab" ? await scaffoldCollabChildAdmission(seed.db, true) : null;
    const s = family?.child ?? (await scaffoldTask(seed.db, { withWorker: false }));
    await updateTaskPolicy(seed.db, s.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    await seed.db
      .update(agents)
      .set({ branchName: "ci-review" })
      .where(eq(agents.id, s.coordinator.id));
    const forgeInstallationId = "00000000000000000000000000";
    if (kind === "installation") {
      await seed.db.insert(schema.accountIntegrations).values({
        id: forgeInstallationId,
        accountId: s.accountId,
        provider: "github_app",
        externalId: "2180",
        displayName: "CI App",
        accessMode: "all_projects",
        config: {
          targetLogin: "o",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          boundByUserId: null,
          coverageSyncedAt: new Date().toISOString(),
          capabilities: {
            checkedAt: new Date().toISOString(),
            events: [
              "issues",
              "issue_comment",
              "pull_request",
              "deployment",
              "check_run",
              "check_suite",
            ],
            permissions: {
              contents: "write",
              workflows: "write",
              metadata: "read",
              issues: "read",
              pull_requests: "read",
              deployments: "read",
              checks: "read",
              statuses: "read",
              actions: "read",
            },
            appPermissions: null,
          },
        },
        coverage: [{ repoId: "123", fullName: "o/r", key: "o/r" }],
      });
    }
    const authority = await configureForgeAutomationFixture(seed.db, s);
    expect(authority.config.via).toBe(kind === "installation" ? "installation" : "account_pat");
    await seed.db
      .update(schema.projectLoops)
      .set({ enabled: false })
      .where(eq(schema.projectLoops.projectId, s.projectId));
    const include: string[] = [];
    let bindingInstallationId: string | null = null;
    if (!family) {
      const slack = await seedSlackIntegration(seed.db, s);
      bindingInstallationId = slack.integration.id;
      const document = await mcpCreateDocument(seed.db, buildMcpSession(s, "coordinator"), {
        title: "Bound review context",
        body: "The review includes a Slack Canvas.",
        rationale: "Seed the authority race.",
      });
      include.push(document.resultRef);
      await seed.db.transaction(async (tx) => {
        await lockAccountNotDeleting(tx, s.accountId);
        const context = await lockProviderBindingContext(tx, {
          accountIntegrationId: slack.integration.id,
          bindingId: slack.binding.id,
          projectId: s.projectId,
          provider: "slack",
          lifecycleRevision: slack.integration.lifecycleRevision,
          accessRevision: slack.integration.accessRevision,
          bindingRevision: slack.binding.bindingRevision,
          actorUserId: s.userId,
        });
        if (!context) throw new Error("Slack binding authority missing");
        const entity = await upsertProviderEntity(tx, context, {
          entityKind: "document",
          externalId: "F_CI_REVIEW",
          cachedDisplayName: "Bound review context",
        });
        await bindProviderDocument(tx, context, {
          bindingId: ulid(),
          documentId: document.id,
          entityId: entity.id,
          creationProvenance: "canvas_mirror_conversion",
          createdByUserId: s.userId,
        });
      });
    }
    const commitId = ulid();
    await seed.db.insert(schema.artifacts).values({
      id: commitId,
      taskId: s.taskId,
      ...(await allocateProjectArtifactSerial(seed.db, s.taskId)),
      agentId: s.coordinator.id,
      type: "commit",
      title: "Reviewed commit",
      refData: { sha: reviewHead, branch: "ci-review", message: "Reviewed commit" },
    });
    // Submission can arm CI from the exact head already recorded on the remote.
    await seed.db.insert(schema.artifacts).values({
      id: ulid(),
      taskId: s.taskId,
      ...(await allocateProjectArtifactSerial(seed.db, s.taskId)),
      agentId: s.coordinator.id,
      type: "branch-pushed",
      title: "ci-review",
      refData: {
        sha: reviewHead,
        branch: "ci-review",
        repository: {
          provider: authority.provider,
          host: authority.repository.host,
          forgeRepoId: authority.repository.id,
        },
      },
    });
    await seedVerifiedGitCoordinator(seed.db, s);
    const attempt = await commitResultSubmission(seed.db, {
      taskId: s.taskId,
      projectId: s.projectId,
      coordinatorAgentId: s.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: ulid(), summary: "CI lock fixture", include },
      repository: {
        kind: "repository_snapshot",
        branch: "ci-review",
        headSha: reviewHead,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { state: "open" },
        sourceArtifactId: commitId,
      },
    });
    const [primary] = await seed.db
      .select()
      .from(schema.resultItems)
      .where(
        and(
          eq(schema.resultItems.attemptId, attempt.attemptId),
          eq(schema.resultItems.role, "primary"),
        ),
      );
    if (!primary) throw new Error("primary Result item missing");
    const publication = {
      id: ulid(),
      projectId: s.projectId,
      taskId: s.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      primaryItemId: primary.id,
      provider: "github" as const,
      providerPullRequestId: "42",
      providerPullRequestNumber: 42,
      providerPullRequestUrl: "https://github.com/o/r/pull/42",
      baseBranch: "main",
      headBranch: "ci-review",
      submittedHeadSha: reviewHead,
      publicationCommandId: ulid(),
    };
    await seed.db.insert(schema.resultAttemptPublications).values(publication);
    const artifactId = ulid();
    await seed.db.insert(schema.artifacts).values({
      id: artifactId,
      ...(await allocateProjectArtifactSerial(seed.db, s.taskId)),
      taskId: s.taskId,
      agentId: s.coordinator.id,
      type: "pr",
      title: "CI review pull request",
      prNumber: publication.providerPullRequestNumber,
      prUrl: publication.providerPullRequestUrl,
      refData: {
        providerId: publication.providerPullRequestId,
        headSha: reviewHead,
        headBranch: publication.headBranch,
        providerTargetBranch: publication.baseBranch,
        repository: {
          provider: authority.provider,
          host: authority.repository.host,
          forgeRepoId: authority.repository.id,
        },
      },
    });
    const { EFFECT_INTENT_SPECS } = await import("@/server/task-state/effects/intents");
    const effectId = ulid();
    await seed.db.insert(schema.taskEffects).values({
      id: effectId,
      taskId: s.taskId,
      effectKind: "result_publish",
      originCycle: 1,
      target: attempt.attemptId,
      state: "succeeded",
      resultPublishStage: "finalize",
      resultPublishCallAttempts: 1,
      payload: EFFECT_INTENT_SPECS.result_publish.payloadSchema.parse({
        taskId: s.taskId,
        projectId: s.projectId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        primaryItemId: primary.id,
        provider: authority.provider,
        repoUrl: authority.repository.url,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
        spawnIncarnationId: null,
        runtimeCommandId: ulid(),
        headBranch: publication.headBranch,
        baseBranch: publication.baseBranch,
        submittedHeadSha: reviewHead,
        publicationCommandId: publication.publicationCommandId,
      }),
      resultPublishProviderPullRequestId: publication.providerPullRequestId,
      resultPublishProviderPullRequestNumber: publication.providerPullRequestNumber,
      resultPublishProviderPullRequestUrl: publication.providerPullRequestUrl,
    });
    const { runtimeId } = await createTestRuntime(seed.db, { accountId: s.accountId });
    await seed.db.insert(schema.gitPushRequests).values({
      id: ulid(),
      taskId: s.taskId,
      projectId: s.projectId,
      runtimeId,
      coordinatorAgentId: s.coordinator.id,
      repoUrl: authority.repository.url,
      forgeRepoId: authority.repository.id,
      gitProvider: authority.provider,
      defaultBranch: publication.baseBranch,
      branch: publication.headBranch,
      origin: "publication",
      ownerEffectId: effectId,
      state: "succeeded",
      headSha: reviewHead,
      timeoutSeconds: 60,
      deadlineAt: new Date(),
      completedAt: new Date(),
    });

    const [state] = await seed.db
      .select()
      .from(schema.taskStates)
      .where(eq(schema.taskStates.taskId, s.taskId));
    expect(state).toMatchObject({ phase: "assess", assessMode: "deliverable" });
    await seed.db.insert(schema.codeOwnershipRecords).values({
      accountId: s.accountId,
      host: "github.com",
      forgeRepoId: authority.repository.id,
      commitSha: reviewHead,
      kind: "merge",
      taskId: s.taskId,
      evidenceRef: "confirmed-merge",
    });
    await seed.db.transaction(async (tx) => {
      const loopInput: Parameters<typeof createLoop>[1] = {
        projectId: s.projectId,
        name: "Failed CI review",
        action: "follow_up",
        runAsUserId: s.userId,
        trigger: {
          provider: "github",
          eventTypes: ["github.ci"],
          authorityConfig: {
            ...authority.config,
            repository: { host: "github.com", id: authority.repository.id },
          },
          conditions: [{ path: "payload.outcome", op: "eq", value: "failed" }],
        },
        config: {
          ownerResolver: FORGE_OWNER_RESOLVER,
          messages: { "github.ci": "{event.text}" },
          channelReplies: "{event.text}",
          attachAsChannel: false,
          afterClose: { mode: "stop", ttlDays: 0 },
        },
      };
      await prepareLoopCreation(tx, loopInput);
      return createLoop(tx, loopInput, s.userId);
    });
    const [head] = await seed.db
      .select()
      .from(schema.forgeCiHeadStates)
      .where(
        and(
          eq(schema.forgeCiHeadStates.accountId, s.accountId),
          eq(schema.forgeCiHeadStates.headSha, reviewHead),
        ),
      );
    if (!head) throw new Error("Submitted Result did not arm CI");
    const headId = head.id;

    const deliveryId = await seed.db.transaction(async (tx) => {
      const owner = await lockedCiTask(tx, s.taskId, reviewHead);
      if (!owner) throw new Error("Missing exact CI review owner");
      await tx
        .update(schema.forgeCiHeadStates)
        .set({
          generation: 1,
          lastOutcome: "failed",
          inventoryStatus: "failed",
          coveredDemandRevision: head.demandRevision,
          dueAt: null,
          pendingAttempts: [],
        })
        .where(eq(schema.forgeCiHeadStates.id, headId));
      expect(
        await writeMachineCi(tx, {
          accountId: s.accountId,
          provider: "github",
          occurrenceId: ciOutcomeOccurrenceId(head, 1),
          logOwnerTaskId: null,
          owners: [owner],
          payload: {
            kind: "ci",
            repository: authority.repository,
            action: "failed",
            headSha: fullGitShaSchema.parse(reviewHead),
            branch: "ci-review",
            runId: null,
            jobId: null,
            name: "CI",
            state: "failed",
            url: null,
            outcome: "failed",
            settlement: {
              headStateId: headId,
              generation: 1,
              attempts: [{ taskId: s.taskId, attemptId: attempt.attemptId }],
            },
          },
        }),
      ).toBe(true);
      const [row] = await tx
        .select({ id: schema.forgeCiHeadStates.outcomeDeliveryId })
        .from(schema.forgeCiHeadStates)
        .where(eq(schema.forgeCiHeadStates.id, headId));
      if (!row?.id) throw new Error("Missing pinned review delivery");
      return row.id;
    });
    const { resolveProviderSignalAttempt } =
      await import("@/server/engine/results/provider-signal-review");
    const signal = {
      taskId: s.taskId,
      prNumber: 42,
      headSha: reviewHead,
      repository: {
        provider: "github" as const,
        host: "github.com",
        forgeRepoId: authority.repository.id,
        repoUrl: authority.repository.url,
      },
      feedback: "Resolve the merge conflict.",
      commandId: ulid(),
    };
    expect(await resolveProviderSignalAttempt(seed.db, signal)).toEqual({
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
    });
    return {
      ...s,
      attempt,
      publication,
      artifactId,
      authority,
      headId,
      deliveryId,
      parent: family?.parent,
      bindingInstallationId,
      forgeInstallationId,
      signal,
    };
  }

  async function expectCiReview(f: Awaited<ReturnType<typeof reviewFixture>>) {
    const { resultAttempts } = await import("@/server/db/schema");
    const { integrationInbox } = await import("@/server/db/schema");
    expect(
      await seed.db
        .select({ access: integrationInbox.accessTarget })
        .from(integrationInbox)
        .innerJoin(
          integrationInboxDeliveries,
          eq(integrationInbox.id, integrationInboxDeliveries.inboxId),
        )
        .where(eq(integrationInboxDeliveries.id, f.deliveryId)),
    ).toMatchObject([
      {
        access: {
          frozen: { recipients: [{ taskId: f.taskId, inputId: expect.any(String) as string }] },
        },
      },
    ]);
    expect(
      await seed.db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attempt.attemptId)),
    ).toMatchObject([{ state: "changes_requested" }]);
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.integrationDeliveryId, f.deliveryId)),
    ).toMatchObject([{ targetAgentId: f.coordinator.id, taskId: f.taskId }]);
  }

  async function deliverRecordedCi(db: AppDb, id: string) {
    const { deliverMachineCi } = await import("@/server/integrations/forge/machine-receipts");
    return deliverMachineCi(db, id);
  }

  it("pinned CI retries a busy collab parent without holding the child task", async () => {
    const f = await reviewFixture("collab");
    if (!f.parent) throw new Error("collab parent missing");
    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [f.parent.taskId]);
    try {
      expect(await deliverRecordedCi(first.db, f.deliveryId)).toBe(0);
      expect(
        await second.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
          f.taskId,
        ]),
      ).toEqual([{ id: f.taskId }]);
      expect(await failureEvents(f.deliveryId)).toEqual([]);
    } finally {
      await keeper.query("ROLLBACK");
    }
    expect(await deliverRecordedCi(first.db, f.deliveryId)).toBe(1);
    await expectCiReview(f);
  });

  async function registeredCiJob(db: AppDb) {
    const { getScheduledForgeJobs } = await import("@/server/scheduler/repository-jobs");
    const job = getScheduledForgeJobs(db).jobs.find((j) => j.name === "forge-pinned-delivery");
    if (!job) throw new Error("Missing registered pinned CI receipt worker");
    return job;
  }

  async function runRegisteredCiReceipt(db: AppDb, id: string) {
    const job = await registeredCiJob(db);
    const item = (await job.claim(db, { limit: 4 })).find((row) => row.id === id);
    if (!item) throw new Error("Missing due pinned CI receipt");
    await job.complete(item, await job.run(item));
  }

  async function expectCiDeferral(id: string, seconds: number) {
    const [before] = await seed.query<{ stamp: string }>("SELECT clock_timestamp()::text AS stamp");
    if (!before) throw new Error("Missing database time");
    await runRegisteredCiReceipt(first.db, id);
    expect(
      await seed.query(
        `SELECT status, claim_token, due_at - $2 * interval '1 second'
          BETWEEN $3::timestamptz AND clock_timestamp() AS scheduled
        FROM integration_inbox_deliveries WHERE id=$1`,
        [id, seconds, before.stamp],
      ),
    ).toEqual([{ status: "pending", claim_token: null, scheduled: true }]);
  }

  it.each(["binding", "project", "installation", "task"] as const)(
    "registered pinned CI defers without a partial review while the %s fence is busy",
    async (gate) => {
      const f = await reviewFixture(gate === "installation" ? "installation" : "bound");
      if (!f.bindingInstallationId) throw new Error("binding fixture missing");
      await keeper.query("BEGIN");
      await keeper.query(
        gate === "task"
          ? "SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE"
          : gate === "project"
            ? "SELECT id FROM projects WHERE id = $1 FOR UPDATE"
            : "SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE",
        [
          gate === "task"
            ? f.taskId
            : gate === "project"
              ? f.projectId
              : gate === "installation"
                ? f.forgeInstallationId
                : f.bindingInstallationId,
        ],
      );
      try {
        await expectCiDeferral(f.deliveryId, 1);
        expect(
          await seed.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.integrationDeliveryId, f.deliveryId)),
        ).toEqual([]);
        const { resultAttempts } = await import("@/server/db/schema");
        expect(
          await seed.db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, f.attempt.attemptId)),
        ).toMatchObject([{ state: "submitted" }]);
        expect(await failureEvents(f.deliveryId)).toEqual([]);
      } finally {
        await keeper.query("ROLLBACK");
      }
      const match = eq(integrationInboxDeliveries.id, f.deliveryId);
      await seed.db
        .update(integrationInboxDeliveries)
        .set({ dueAt: new Date(0), retryNotBefore: sql`clock_timestamp() + interval '1 hour'` })
        .where(match);
      const job = await registeredCiJob(first.db);
      const [floor] = await seed.db.select().from(integrationInboxDeliveries).where(match);
      expect(floor?.retryNotBefore).toBeInstanceOf(Date);
      expect((await job.claim(first.db, { limit: 4 })).some((row) => row.id === f.deliveryId)).toBe(
        false,
      );
      expect(await seed.db.select().from(integrationInboxDeliveries).where(match)).toEqual([floor]);
      await seed.db.update(integrationInboxDeliveries).set({ retryNotBefore: null }).where(match);
      await runRegisteredCiReceipt(first.db, f.deliveryId);
      expect(await deliverRecordedCi(first.db, f.deliveryId)).toBe(0);
      await expectCiReview(f);
    },
  );

  it.each([false, true])(
    "registered pinned CI preserves FIFO backoff with busy sibling=%s",
    async (mixed) => {
      const f = await reviewFixture("bound");
      const sibling = mixed
        ? await scaffoldTask(seed.db, {
            accountId: f.accountId,
            userId: f.userId,
            withWorker: false,
          })
        : null;
      if (sibling) {
        // A frozen sibling without a current PR still needs its own project
        // fence for retirement, but is not a reader of the shared projection.
        await seed.query(
          `UPDATE integration_inbox i SET access_target=jsonb_insert(
        i.access_target,'{frozen,recipients,0}',i.access_target#>'{frozen,recipients,0}' ||
          jsonb_build_object('taskId',$2::text,'projectId',$3::text,'attemptId',null),true)
        FROM integration_inbox_deliveries d WHERE d.id=$1 AND d.inbox_id=i.id`,
          [f.deliveryId, sibling.taskId, sibling.projectId],
        );
      }
      const deliveryId = randomUUID();
      await seed.db.insert(taskInputMailbox).values({
        taskId: f.taskId,
        deliveryId,
        payload: "Earlier input",
        sender: { userId: f.userId },
      });
      await keeper.query("BEGIN");
      try {
        if (sibling)
          await keeper.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [sibling.projectId]);
        await expectCiDeferral(f.deliveryId, 30);
        expect(
          await seed.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.integrationDeliveryId, f.deliveryId)),
        ).toEqual([]);
        await seed.db
          .update(taskInputMailbox)
          .set({ drainedAt: dbNow() })
          .where(eq(taskInputMailbox.deliveryId, deliveryId));
        await seed.db
          .update(integrationInboxDeliveries)
          .set({ dueAt: new Date(0) })
          .where(eq(integrationInboxDeliveries.id, f.deliveryId));
        if (sibling) await expectCiDeferral(f.deliveryId, 1);
        else await runRegisteredCiReceipt(first.db, f.deliveryId);
        expect(
          await seed.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.integrationDeliveryId, f.deliveryId)),
        ).toMatchObject([{ taskId: f.taskId }]);
      } finally {
        await keeper.query("ROLLBACK");
      }
      if (sibling) await deliverRecordedCi(first.db, f.deliveryId);
      expect(await deliverRecordedCi(first.db, f.deliveryId)).toBe(0);
    },
  );

  it("direct pinned CI and merge-conflict review serialize through the same binding", async () => {
    const f = await reviewFixture("bound");
    const { requestChangesForProviderSignal } =
      await import("@/server/engine/results/provider-signal-review");
    const { resultAttempts, resultReviews } = await import("@/server/db/schema");
    const before = await deadlockCount(env, [first, second]);
    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
      f.bindingInstallationId,
    ]);
    const ci = deliverRecordedCi(first.db, f.deliveryId);
    const conflict = requestChangesForProviderSignal(second.db, f.signal);
    const observed = Promise.allSettled([ci, conflict]);
    try {
      await env.waitUntilBlocked(first, { operation: ci });
      await env.waitUntilBlocked(second, { operation: conflict });
      await env.waitUntilBlockedBy([first, second], keeper);
      await expect(
        seed.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE NOWAIT", [f.projectId]),
      ).rejects.toMatchObject({ code: "55P03" });
    } finally {
      await keeper.query("ROLLBACK");
      expect((await observed).map((row) => row.status)).toEqual(["fulfilled", "fulfilled"]);
    }
    await deliverRecordedCi(first.db, f.deliveryId);
    expect(await deadlockCount(env, [first, second])).toBe(before);
    expect(
      await seed.db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attempt.attemptId)),
    ).toMatchObject([{ state: "changes_requested" }]);
    expect(
      await seed.db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
    ).toHaveLength(1);
  });

  it("pinned CI refuses account deletion before a held binding installation", async () => {
    const f = await reviewFixture("bound");
    const { accounts, resultAttempts } = await import("@/server/db/schema");
    await seed.db
      .update(accounts)
      .set({ deletionStartedAt: new Date() })
      .where(eq(accounts.id, f.accountId));
    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
      f.bindingInstallationId,
    ]);
    try {
      expect(await deliverRecordedCi(first.db, f.deliveryId)).toBe(0);
      expect(
        await seed.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, f.deliveryId)),
      ).toMatchObject([{ status: "pending" }]);
      expect(
        await seed.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.attempt.attemptId)),
      ).toMatchObject([{ state: "submitted" }]);
      expect(await failureEvents(f.deliveryId)).toEqual([]);
    } finally {
      await keeper.query("ROLLBACK");
    }
  });

  it("merge-conflict review rechecks repository authority after releasing a busy repository attachment", async () => {
    const f = await reviewFixture("collab");
    const { requestChangesForProviderSignal } =
      await import("@/server/engine/results/provider-signal-review");
    const { resultAttempts, resultReviews } = await import("@/server/db/schema");
    await keeper.query("BEGIN");
    await keeper.query("UPDATE project_git_remotes SET forge_repo_id = $1 WHERE id = $2", [
      "8",
      f.authority.anchor.remoteId,
    ]);
    try {
      await expect(requestChangesForProviderSignal(first.db, f.signal)).rejects.toMatchObject({
        cause: { code: "55P03" },
      });
      await keeper.query("COMMIT");
      await expect(requestChangesForProviderSignal(first.db, f.signal)).resolves.toBe(false);
    } finally {
      await keeper.query("ROLLBACK");
    }
    expect(
      await seed.db.select().from(resultAttempts).where(eq(resultAttempts.id, f.attempt.attemptId)),
    ).toMatchObject([{ state: "submitted" }]);
    expect(
      await seed.db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.attemptId, f.attempt.attemptId)),
    ).toEqual([]);
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.taskId)),
    ).toEqual([]);
  });

  it.each(["review", "fallback"] as const)(
    "reviews a late publication committed before the task lock in the %s transaction",
    async (window) => {
      const f = await reviewFixture("collab");
      const schema = await import("@/server/db/schema");
      const review = await import("@/server/engine/results/provider-signal-review");
      const { publishMergeConflictNotice } =
        await import("@/server/integrations/forge/artifact-state");
      const { mintTaskEventId } = await import("@/server/engine/events");
      await seed.db
        .delete(schema.resultAttemptPublications)
        .where(eq(schema.resultAttemptPublications.id, f.publication.id));
      const [artifact] = await seed.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.id, f.artifactId));
      const [event] = await seed.db
        .insert(schema.events)
        .values({
          id: mintTaskEventId(),
          taskId: f.taskId,
          source: "system",
          eventType: "WebhookMergeConflict",
          payload: {
            type: "WebhookMergeConflict",
            prNumber: 42,
            targetBranch: "main",
            headSha: reviewHead,
          },
        })
        .returning();
      const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, f.taskId));
      const [coordinator] = await seed.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.coordinator.id));
      const [project] = await seed.db
        .select({
          id: schema.projects.id,
          accountId: schema.projects.accountId,
          nudgeOnMergeConflict: schema.projects.nudgeOnMergeConflict,
        })
        .from(schema.projects)
        .where(eq(schema.projects.id, f.projectId));
      if (!task || !coordinator || !project || !artifact || !event)
        throw new Error("Merge notice fixture missing");
      const publicationHeld = barrier();
      const release = barrier();
      let publication: Promise<void> | undefined;
      const startPublication = () => {
        publication = keeper.db.transaction(async (tx) => {
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, f.taskId))
            .for("no key update");
          await tx.insert(schema.resultAttemptPublications).values(f.publication);
          publicationHeld.release();
          await release.wait;
        });
        void publication.catch(() => undefined);
        return Promise.race([
          publicationHeld.wait,
          publication.then(() => {
            throw new Error("publication committed before the lock witness");
          }),
        ]);
      };
      let operation: Promise<void> | undefined;
      const request = review.requestChangesForProviderSignal;
      const reviewSpy = vi.spyOn(review, "requestChangesForProviderSignal");
      const checkpoint = vi.fn(async (tx: import("@/server/task-state/tx").Tx) => {
        // The fallback would enqueue merge_conflict_notice before invoking this checkpoint.
        expect(
          await tx
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.taskId, f.taskId),
                eq(pendingAgentInputs.kind, "merge_conflict_notice"),
              ),
            ),
        ).toEqual([]);
      });
      try {
        if (window === "review") await startPublication();
        else
          reviewSpy.mockImplementationOnce(async (...args) => {
            const decided = await request(...args);
            expect(decided).toBe(false);
            await startPublication();
            return decided;
          });
        operation = publishMergeConflictNotice(
          first.db,
          project,
          {
            prNumber: 42,
            targetBranch: "main",
            repository: f.signal.repository,
          },
          { task, coordinator, artifact, event },
          { retryErrors: true, checkpoint },
        );
        void operation.catch(() => undefined);
        expect(await env.waitUntilBlocked(first, { operation })).toContain(keeper.pid);
        release.release();
        await publication;
        await operation;
        expect(
          await seed.db
            .select()
            .from(schema.resultAttempts)
            .where(eq(schema.resultAttempts.id, f.attempt.attemptId)),
        ).toMatchObject([{ state: "changes_requested" }]);
        expect(
          await seed.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, f.taskId)),
        ).toMatchObject([
          { notificationId: expect.stringMatching(/^provider-result-feedback:/) as string },
        ]);
        expect(checkpoint).toHaveBeenCalled();
      } finally {
        release.release();
        await Promise.allSettled([operation, publication]);
        reviewSpy.mockRestore();
      }
    },
  );
  async function exhaustionFixture() {
    registerFixtureProvider();
    const s = await scaffoldTask(seed.db, { withWorker: false });
    const key = randomUUID();
    await insertFixtureCredential(seed.db, {
      id: key,
      projectId: s.projectId,
      label: "Exhaustion fixture",
    });
    const admitted = await seed.db.transaction((tx) =>
      admitPreparedInboxOccurrence(tx, fixtureOccurrence(s.accountId, key)),
    );
    if (!admitted.deliveryId) throw new Error("Missing generic delivery");
    return { ...s, deliveryId: admitted.deliveryId };
  }

  async function exhaust(f: { deliveryId: string; taskId: string }, error = "lease_expired") {
    await seed.db
      .update(integrationInboxDeliveries)
      .set({
        failureOwnerTaskId: f.taskId,
        retryGaveUpAt: new Date(),
        retryLastError: error,
        retryAttempts: 100,
      })
      .where(eq(integrationInboxDeliveries.id, f.deliveryId));
  }

  function exhaustedSweepPass(db: AppDb) {
    let clock = 0;
    const job = createIntegrationDeliveryJob(db, { clock: () => clock });
    return async () => {
      clock += job.pollMs + 1;
      // The sweep uses database time. Keep unrelated ordinary claims outside this poll.
      const claimed = await job.claim(db, { limit: 1, now: new Date("2000-01-01") });
      expect(claimed).toEqual([]);
    };
  }

  async function addExhaustionWitnesses(accountId: string, count: number) {
    const cause = randomUUID();
    await seed.query(
      `INSERT INTO external_failure_causes
        (id,account_id,system,scope_key,credential_key,work_kind,blocked_at)
        VALUES ($1,$2,'slack','integration:witness','slack:witness',
          'slack_inbound_enrichment:conversations.replies',now())`,
      [cause, accountId],
    );
    await seed.query(
      `INSERT INTO external_failure_blocked_work(cause_id,work_kind,work_id,blocked_at)
        SELECT $1,'integration_inbox_deliveries',
          '00000000-0000-0000-0000-' || lpad(i::text, 12, '0'),now()
        FROM generate_series(1,$2::integer) AS i`,
      [cause, count],
    );
    return cause;
  }

  async function failureEvents(deliveryId: string) {
    const { events } = await import("@/server/db/schema");
    return seed.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.eventType, "IntegrationDeliveryFailed"),
          eq(events.dedupeKey, `integration-delivery-failed:${deliveryId}`),
        ),
      );
  }

  it("an exhausted delivery with a busy recipient does not strand another sweep candidate", async () => {
    const held = await exhaustionFixture();
    const available = await exhaustionFixture();
    await exhaust(held);
    await exhaust(available);
    const recipient = await import("@/server/integrations/routing/dead-letter-events");
    const { RowLockBusyError } = await import("@/server/db/row-lock-busy");
    const lock = vi.spyOn(recipient, "lockFailureRecipientCandidates");
    const isTaskClaim = (sql: string) => sql.includes('from "tasks"') && /skip locked/i.test(sql);
    const observed = instrumentPostgresPool(first.db.$client, {
      captureParameters: isTaskClaim,
    });
    const poll = exhaustedSweepPass(first.db);
    await keeper.query("BEGIN");
    let operation: Promise<void> | undefined;
    try {
      await keeper.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [held.taskId]);
      observed.start();
      operation = poll();
      await expect(env.waitUntilBlocked(first, { operation })).rejects.toThrow(
        "operation completed before blocking",
      );
      await operation;
      const refusals = lock.mock.settledResults.filter((result) => result.type === "rejected");
      expect(refusals).toHaveLength(1);
      expect(refusals[0]?.value).toBeInstanceOf(RowLockBusyError);
      expect(refusals[0]?.value).toMatchObject({ code: "55P03", site: "task batch" });
      const probe = observed.queries.find(
        (q) => isTaskClaim(q.sql) && q.parameters?.includes(held.taskId),
      );
      expect(probe?.rowCount).toBe(0);
      expect(
        observed.queries.some(
          (q) =>
            q.kind === "rollback" &&
            q.transaction === probe?.transaction &&
            q.completedAt !== undefined,
        ),
      ).toBe(true);
      expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      expect(
        await env.readCommitted(
          "SELECT status, reason FROM integration_inbox_deliveries WHERE id = $1",
          [held.deliveryId],
        ),
      ).toEqual([{ status: "pending", reason: null }]);
      expect(await failureEvents(held.deliveryId)).toEqual([]);
      expect(await failureEvents(available.deliveryId)).toMatchObject([
        { taskId: available.taskId },
      ]);
    } finally {
      await keeper.query("ROLLBACK");
      if (operation) await Promise.allSettled([operation]);
      lock.mockRestore();
      observed.restore();
    }
    await poll();
    await poll();
    expect(await failureEvents(held.deliveryId)).toMatchObject([{ taskId: held.taskId }]);
    expect(await failureEvents(available.deliveryId)).toMatchObject([{ taskId: available.taskId }]);
  });

  it("advances past missing and sequenced suppression witnesses before settling a later delivery", async () => {
    const f = await exhaustionFixture();
    await exhaust(f);
    const pager = await env.session("suppression witness pager");
    const cause = await addExhaustionWitnesses(f.accountId, 100);
    const prefix = "00000000-0000-0000-0000-000000000001";
    const poll = exhaustedSweepPass(pager.db);
    try {
      await seed.query(
        `WITH copied AS (
          INSERT INTO integration_inbox(id,account_id,provider,connection_key,occurrence_id,
            payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
          SELECT $1,account_id,'slack','witness','decision-root','hash','fresh','test',
            '{}','{}','{}','{}',now() FROM integration_inbox_deliveries WHERE id=$2
          RETURNING id,account_id
        ) INSERT INTO integration_inbox_deliveries(id,inbox_id,account_id,decision_sequence)
          SELECT id,id,account_id,1 FROM copied`,
        [prefix, f.deliveryId],
      );
      await poll();
      expect(await failureEvents(f.deliveryId)).toEqual([]);
      await poll();
      expect(await failureEvents(f.deliveryId)).toMatchObject([{ taskId: f.taskId }]);
      expect(
        await seed.query("SELECT status FROM integration_inbox_deliveries WHERE id=$1", [prefix]),
      ).toEqual([{ status: "pending" }]);
    } finally {
      await seed.query("DELETE FROM external_failure_causes WHERE id=$1", [cause]);
      await seed.query("DELETE FROM integration_inbox WHERE id=$1", [prefix]);
      await pager.end();
    }
  });

  it("a busy exhausted delivery does not hide a later one from the next bounded pass", async () => {
    const fixtures = [await exhaustionFixture(), await exhaustionFixture()].sort((a, b) =>
      a.deliveryId < b.deliveryId ? -1 : 1,
    );
    const [held, available] = fixtures as [(typeof fixtures)[0], (typeof fixtures)[0]];
    await exhaust(held);
    await exhaust(available);
    await seed.query(
      `UPDATE integration_inbox_deliveries
      SET claim_token = 'expired-sweep-claim', claim_until = '2020-01-01'
      WHERE id = $1`,
      [available.deliveryId],
    );
    // Give an unrelated open row a lower ID than either observed candidate.
    // It must not consume either bounded sweep page.
    const unrelated = "00000000-0000-0000-0000-000000000000";
    await seed.query(
      `WITH copied AS (
      INSERT INTO integration_inbox(id, account_id, provider, connection_key, occurrence_id,
        payload_hash, event_class, event_type, actor, envelope, payload, access_target, received_at)
      SELECT $1, i.account_id, i.provider, i.connection_key, 'unrelated-sweep-candidate',
        i.payload_hash, i.event_class, i.event_type, i.actor, i.envelope, i.payload,
        i.access_target, i.received_at
      FROM integration_inbox_deliveries d JOIN integration_inbox i ON i.id = d.inbox_id
      WHERE d.id = $2 RETURNING id, account_id
    )
    INSERT INTO integration_inbox_deliveries(id, inbox_id, account_id)
    SELECT id, id, account_id FROM copied`,
      [unrelated, held.deliveryId],
    );
    const cause = await addExhaustionWitnesses(held.accountId, 99);
    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [held.taskId]);
    // A dedicated session keeps this pass's resume cursor apart from other specs.
    const pager = await env.session("exhaustion pager");
    const poll = exhaustedSweepPass(pager.db);
    try {
      // The witnesses and busy row fill one page; the next poll resumes after it.
      await poll();
      expect(await failureEvents(available.deliveryId)).toEqual([]);
      await poll();
      expect(
        await env.readCommitted(
          "SELECT status, reason FROM integration_inbox_deliveries WHERE id = $1",
          [held.deliveryId],
        ),
      ).toEqual([{ status: "pending", reason: null }]);
      expect(await failureEvents(available.deliveryId)).toMatchObject([
        { taskId: available.taskId },
      ]);
    } finally {
      await keeper.query("ROLLBACK");
      await seed.query("DELETE FROM external_failure_causes WHERE id=$1", [cause]);
      await pager.end();
      await seed.query("DELETE FROM integration_inbox WHERE id = $1", [unrelated]);
    }
  });

  it("the exhausted sweep rechecks a delivery rearmed after candidate discovery", async () => {
    const f = await exhaustionFixture();
    const recipient = await import("@/server/integrations/routing/dead-letter-events");
    await exhaust(f, "deferred:ci_inventory_pending");
    const discovered = barrier();
    const release = barrier();
    const lock = recipient.lockFailureRecipientCandidates;
    const lockSpy = vi
      .spyOn(recipient, "lockFailureRecipientCandidates")
      .mockImplementation(async (...args) => {
        if (args[1].includes(f.taskId) && args[2]?.noWait) {
          discovered.release();
          await release.wait;
        }
        return lock(...args);
      });
    const sweep = exhaustedSweepPass(first.db)();
    void sweep.catch(() => undefined);
    try {
      await Promise.race([
        discovered.wait,
        sweep.then(() => {
          throw new Error("Sweep skipped discovery");
        }),
      ]);
      await second.db
        .update(integrationInboxDeliveries)
        .set({ decision: null, retryAttempts: 0, retryGaveUpAt: null, retryLastError: null })
        .where(eq(integrationInboxDeliveries.id, f.deliveryId));
      expect(
        await seed.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, f.deliveryId)),
      ).toMatchObject([
        { status: "pending", decision: null, retryAttempts: 0, retryGaveUpAt: null },
      ]);
      release.release();
      await sweep;
      expect(
        await seed.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, f.deliveryId)),
      ).toMatchObject([
        { status: "pending", decision: null, retryAttempts: 0, retryGaveUpAt: null },
      ]);
      expect(await failureEvents(f.deliveryId)).toEqual([]);
    } finally {
      release.release();
      await Promise.allSettled([sweep]);
      lockSpy.mockRestore();
    }
  });

  it("project deletion removes a stale deferral recipient without an FK failure or a chat event", async () => {
    const f = await exhaustionFixture();
    const s = await scaffoldTask(seed.db, {
      accountId: f.accountId,
      userId: f.userId,
      withWorker: false,
      repository: false,
      taskStatus: "created",
      coordinatorState: "idle",
    });
    // The test recipient has never placed a runtime workspace.
    await seed.db.update(agents).set({ worktreePath: "" }).where(eq(agents.id, s.coordinator.id));
    const schema = await import("@/server/db/schema");
    // The durable proof points across projects without making the ordinary delivery
    // part of the recipient project's routing data.
    await seed.db
      .update(integrationInboxDeliveries)
      .set({ failureOwnerTaskId: s.taskId })
      .where(eq(integrationInboxDeliveries.id, f.deliveryId));
    const router = await import("@/server/integrations/routing/registry");
    const provider = router.getIntegrationProvider("fixture");
    const originalAvailability = Object.getOwnPropertyDescriptor(provider, "routingAvailability");
    const { RoutingDeferred } = await import("@/server/integrations/routing/settlement");
    Object.defineProperty(provider, "routingAvailability", {
      configurable: true,
      value: () => Promise.reject(new RoutingDeferred("ci_inventory_pending")),
    });
    const recipient = await import("@/server/integrations/routing/dead-letter-events");
    const discovered = barrier();
    const release = barrier();
    const lock = recipient.lockFailureRecipientCandidates;
    const lockSpy = vi
      .spyOn(recipient, "lockFailureRecipientCandidates")
      .mockImplementation(async (...args) => {
        if (args[1].includes(s.taskId)) {
          discovered.release();
          await release.wait;
        }
        return lock(...args);
      });
    const before = await deadlockCount(env, [first, second]);
    const process = processIntegrationDelivery(first.db, f.deliveryId);
    void process.catch(() => undefined);
    try {
      await Promise.race([
        discovered.wait,
        process.then(() => {
          throw new Error("Deferral did not discover its durable recipient");
        }),
      ]);
      const owner = createRemoteDeletion(second.db, repositoryDeletionOwner(second.db));
      const target = { kind: "project" as const, accountId: s.accountId, projectId: s.projectId };
      const deletion = await owner.remove({
        target,
        actorUserId: s.userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });
      expect(["deleted", "deleting"]).toContain(deletion.status);
      release.release();
      await process;
      for (let attempt = 0; deletion.status === "deleting" && attempt < 4; attempt++) {
        const [request] = await second.db
          .select()
          .from(schema.hardDeletionRequests)
          .where(eq(schema.hardDeletionRequests.id, s.projectId));
        if (!request) break;
        expect(request.blockedReason, request.retryLastError ?? "deletion blocked").toBeNull();
        const now = new Date(
          Math.max(
            Date.now(),
            request.dueAt?.getTime() ?? 0,
            request.retryNotBefore?.getTime() ?? 0,
            request.claimUntil?.getTime() ?? 0,
          ) + 1,
        );
        const [claim] = await owner.job.claim(second.db, { target, limit: 1, now });
        if (!claim) throw new Error("Accepted deletion not claimable");
        await owner.job.run(claim);
      }
      const [incomplete] = await second.db
        .select()
        .from(schema.hardDeletionRequests)
        .where(eq(schema.hardDeletionRequests.id, s.projectId));
      expect(
        incomplete,
        incomplete?.retryLastError ?? "project deletion must finish",
      ).toBeUndefined();
      expect(await deadlockCount(env, [first, second])).toBe(before);
      expect(await seed.db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual([]);
      expect(
        await seed.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, f.deliveryId)),
      ).toMatchObject([
        {
          status: "pending",
          retryLastError: "deferred:ci_inventory_pending",
          failureOwnerTaskId: null,
        },
      ]);
      await seed.db
        .update(integrationInboxDeliveries)
        .set({ retryGaveUpAt: new Date() })
        .where(eq(integrationInboxDeliveries.id, f.deliveryId));
      await exhaustedSweepPass(seed.db)();
      expect(await failureEvents(f.deliveryId)).toEqual([]);
      expect(
        await seed.db.select().from(schema.projects).where(eq(schema.projects.id, s.projectId)),
      ).toEqual([]);
    } finally {
      release.release();
      await Promise.allSettled([process]);
      if (originalAvailability) {
        Object.defineProperty(provider, "routingAvailability", originalAvailability);
      } else {
        Reflect.deleteProperty(provider, "routingAvailability");
      }
      lockSpy.mockRestore();
    }
  });
});

// Admission and provider-fact settlement race across independent real PostgreSQL sessions.
describePostgres("Forge concurrent CI facts settle one head generation", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let keeper: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "forge_ci_head", schema: { kind: "app" } });
    [seed, first, second, keeper] = await Promise.all([
      env.session("CI seed"),
      env.session("CI first fact"),
      env.session("CI second fact"),
      env.session("CI gate"),
    ]);
    const { setTestDb } = await import("@/server/db/client");
    setTestDb(seed.db);
    const { ensureRoutingProviders } = await import("@/server/integrations/routing/providers");
    ensureRoutingProviders();
  }, 180_000);
  afterAll(async () => {
    const { setTestDb } = await import("@/server/db/client");
    setTestDb(null);
    vi.restoreAllMocks();
    await env.destroy();
  });
  it("two committed demands serialize and only one pinned worker publishes and routes a generation", async () => {
    const { integrationInbox } = await import("@/server/db/schema");
    const { RuntimeGitProvider } = await import("@/server/git/provider");
    const { demandPinnedCi } = await import("@/server/integrations/forge/ci-demand");
    const { CI_KEY } = await import("@/server/integrations/forge/machine-inbox");
    const { deliverMachineCi } = await import("@/server/integrations/forge/machine-receipts");
    const { getRepositoryRoot } = await import("@/server/trpc/repository-root");
    const { FORGE_OWNER_RESOLVER } = await import("@/server/integrations/forge/routing-types");
    const head = "a".repeat(40);
    const { s, authority } = await ownedForgeHead(seed.db, head);
    await seed.db
      .update(projectLoops)
      .set({ enabled: false })
      .where(eq(projectLoops.projectId, s.projectId));
    await seed.db.transaction(async (tx) => {
      const loopInput: Parameters<typeof createLoop>[1] = {
        projectId: s.projectId,
        name: "CI failed",
        action: "follow_up",
        runAsUserId: s.userId,
        trigger: {
          provider: "github",
          eventTypes: ["github.ci"],
          authorityConfig: {
            ...authority.config,
            repository: { host: authority.repository.host, id: authority.repository.id },
          },
          conditions: [{ path: "payload.outcome", op: "eq", value: "failed" }],
        },
        config: {
          ownerResolver: FORGE_OWNER_RESOLVER,
          messages: { "github.ci": "{event.text}" },
          channelReplies: "{event.text}",
          attachAsChannel: false,
          afterClose: { mode: "stop", ttlDays: 0 },
        },
      };
      await prepareLoopCreation(tx, loopInput);
      return createLoop(tx, loopInput, s.userId);
    });
    const admit = (db: AppDb) =>
      db.transaction((tx) => demandPinnedCi(tx, { taskId: s.taskId, sha: head }));
    const gate = await installTriggerGate(
      keeper,
      "forge_ci_head_states",
      "INSERT",
      `NEW.account_id = '${s.accountId}'`,
      "AFTER",
    );
    await gate.close();
    const leading = admit(first.db),
      observedLeading = Promise.allSettled([leading]);
    let trailing: Promise<boolean> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: leading })).toContain(keeper.pid);
      trailing = admit(second.db);
      const competing = await Promise.allSettled([trailing]);
      expect(competing[0]).toMatchObject({
        status: "rejected",
        reason: { cause: { code: "55P03" } },
      });
      expect(
        await env.readCommitted("SELECT id FROM forge_ci_head_states WHERE account_id=$1", [
          s.accountId,
        ]),
      ).toEqual([]);
      await gate.open();
      expect((await observedLeading)[0]).toEqual({ status: "fulfilled", value: true });
      expect(await admit(second.db)).toBe(true);
      const heads = forgeCiHeadStates;
      const scope = eq(heads.accountId, s.accountId);
      const [pending] = await seed.db.select().from(heads).where(scope);
      expect(pending).toMatchObject({ headSha: head, demandRevision: 3, generation: 0 });
      if (!pending) throw new Error("Missing pinned CI projection");
      const read = vi.spyOn(RuntimeGitProvider.prototype, "readCommitChecks").mockResolvedValue({
        status: "ok",
        items: [
          {
            kind: "run",
            id: "201",
            attempt: 1,
            name: "tests",
            status: "completed",
            conclusion: "failure",
          },
        ],
        settlements: [],
        failedJobs: [],
      });
      await seed.db
        .update(heads)
        .set({ dueAt: new Date(0) })
        .where(scope);
      const a = getRepositoryRoot(first.db).machine.ci;
      const b = getRepositoryRoot(second.db).machine.ci;
      const claims = await Promise.allSettled([a.claim(pending.id), b.claim(pending.id)]);
      for (const claim of claims) {
        if (claim.status === "rejected")
          expect(claim.reason).toMatchObject({ cause: { code: "55P03" } });
      }
      const claimA = claims[0].status === "fulfilled" ? claims[0].value : null;
      const claimB = claims[1].status === "fulfilled" ? claims[1].value : null;
      expect([claimA, claimB].filter(Boolean)).toHaveLength(1);
      const row = claimA ?? claimB;
      const job = claimA ? a : b;
      if (!row) throw new Error("CI worker claim missing");
      const result = await job.run(row);
      expect(result).toMatchObject({ next: null });
      expect(result.externalSuccesses?.map((admission) => admission.key.workKind)).toEqual([
        "forge_ci_read:readCommitChecks",
      ]);
      await job.complete(row, result);
      expect(read).toHaveBeenCalledTimes(1);
      expect(await seed.db.select().from(heads).where(scope)).toMatchObject([
        { generation: 1, lastOutcome: "failed", claimToken: null },
      ]);
      const fresh = await seed.db
        .select()
        .from(integrationInbox)
        .where(
          and(eq(integrationInbox.eventType, CI_KEY), eq(integrationInbox.connectionKey, CI_KEY)),
        );
      expect(fresh).toMatchObject([
        { payload: { kind: "ci", outcome: "failed", settlement: { generation: 1 } } },
      ]);
      const event = fresh[0];
      if (!event) throw new Error("Settled CI occurrence missing");
      const deliveries = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.inboxId, event.id));
      expect(deliveries).toHaveLength(1);
      const delivery = deliveries[0];
      if (!delivery) throw new Error("Settled CI delivery missing");
      const copies = await Promise.allSettled([
        deliverMachineCi(first.db, delivery.id),
        deliverMachineCi(second.db, delivery.id),
      ]);
      for (const copy of copies) {
        if (copy.status === "rejected")
          expect(copy.reason).toMatchObject({ cause: { code: "55P03" } });
      }
      await deliverMachineCi(seed.db, delivery.id);
      expect(
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.integrationDeliveryId, delivery.id)),
      ).toHaveLength(1);
    } finally {
      await gate.open();
      await Promise.allSettled([leading, trailing]);
    }
  });
  it("terminal demand arriving during a pending read survives completion and provider lag", async () => {
    const { demandPinnedCi, mergeCiHeadDemand } =
      await import("@/server/integrations/forge/ci-demand");
    const { ciReaderAuthority, lockedCiTask } =
      await import("@/server/integrations/forge/ci-pinned-owners");
    const { RuntimeGitProvider } = await import("@/server/git/provider");
    const { getRepositoryRoot } = await import("@/server/trpc/repository-root");
    const head = "b".repeat(40);
    const { s } = await ownedForgeHead(seed.db, head);
    expect(
      await seed.db.transaction((tx) => demandPinnedCi(tx, { taskId: s.taskId, sha: head })),
    ).toBe(true);
    const scope = eq(forgeCiHeadStates.accountId, s.accountId);
    const [projection] = await seed.db
      .update(forgeCiHeadStates)
      .set({ dueAt: new Date(0) })
      .where(scope)
      .returning({ id: forgeCiHeadStates.id });
    if (!projection) throw new Error("Missing pinned CI projection");
    const entered = barrier(),
      release = barrier();
    const pending = {
      status: "ok" as const,
      items: [
        {
          kind: "run" as const,
          id: "10",
          attempt: 1,
          name: "tests",
          status: "in_progress" as const,
          conclusion: null,
        },
      ],
      settlements: [],
      failedJobs: [],
    };
    const spy = vi
      .spyOn(RuntimeGitProvider.prototype, "readCommitChecks")
      .mockImplementationOnce(async () => {
        entered.release();
        await release.wait;
        return pending;
      })
      .mockResolvedValue(pending);
    const job = getRepositoryRoot(first.db).machine.ci;
    const row = await job.claim(projection.id);
    if (!row) throw new Error("CI claim missing");
    const running = job.run(row);
    const observed = Promise.allSettled([running]);
    try {
      await entered.wait;
      await second.db.transaction(async (tx) => {
        const owner = await lockedCiTask(tx, s.taskId, head);
        if (!owner) throw new Error("Missing exact terminal owner");
        await mergeCiHeadDemand(tx, {
          authority: ciReaderAuthority(owner.pin),
          projectIds: [s.projectId],
          sha: head,
          terminal: true,
        });
      });
      const [before] = await seed.db
        .select()
        .from(forgeCiHeadStates)
        .where(eq(forgeCiHeadStates.id, projection.id));
      release.release();
      const [staleRead] = await observed;
      // A stale read is void: it re-arms, and completion prefers the fresh demand.
      if (staleRead.status !== "fulfilled") throw staleRead.reason as Error;
      expect(staleRead.value).toMatchObject({ preserveRetry: true });
      await job.complete(row, staleRead.value);
      const [after] = await seed.db
        .select()
        .from(forgeCiHeadStates)
        .where(eq(forgeCiHeadStates.id, projection.id));
      expect(after).toMatchObject({
        terminalDemand: true,
        retryAttempts: 0,
        dueAt: before?.dueAt,
        demandRevision: before?.demandRevision,
        claimToken: null,
      });
      const lagging = await job.claim(projection.id, new Date((after?.dueAt?.getTime() ?? 0) + 1));
      if (!lagging) throw new Error("Lag retry missing");
      const { dueWorkTime } = await import("@/server/scheduler/due-work-time");
      const start = (await dueWorkTime(seed.db)).getTime();
      const outcome = await job.run(lagging);
      await job.complete(lagging, outcome);
      const [lag] = await seed.db
        .select()
        .from(forgeCiHeadStates)
        .where(eq(forgeCiHeadStates.id, projection.id));
      expect(lag).toMatchObject({ terminalDemand: true, retryAttempts: 0 });
      expect(lag?.dueAt?.getTime()).toBeGreaterThanOrEqual(start + 30_000);
      expect(lag?.dueAt?.getTime()).toBeLessThanOrEqual(
        (await dueWorkTime(seed.db)).getTime() + 30_000,
      );
      spy.mockResolvedValue({
        ...pending,
        items: [
          {
            ...pending.items[0],
            kind: "run",
            id: "10",
            attempt: 1,
            name: "tests",
            status: "completed",
            conclusion: "success",
          },
        ],
      });
      const terminal = await job.claim(projection.id, new Date((lag?.dueAt?.getTime() ?? 0) + 1));
      if (!terminal) throw new Error("Terminal retry missing");
      const settled = await job.run(terminal);
      await job.complete(terminal, settled);
      expect(settled).toMatchObject({ next: null });
      expect(settled.externalSuccesses?.map((admission) => admission.key.workKind)).toEqual([
        "forge_ci_read:readCommitChecks",
      ]);
      expect(
        (
          await seed.db
            .select()
            .from(forgeCiHeadStates)
            .where(eq(forgeCiHeadStates.id, projection.id))
        )[0],
      ).toMatchObject({ lastOutcome: "passed", terminalDemand: false, retryAttempts: 0 });
    } finally {
      release.release();
      await observed;
      spy.mockRestore();
    }
  });
});

describePostgres("loop seed settlement and demand fences", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let worker: PostgresSession;
  let other: PostgresSession;
  let writer: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "loop_seed_settlement",
      schema: { kind: "app" },
    });
    [seed, worker, other, writer] = await Promise.all([
      env.session("seed fixtures"),
      env.session("seed worker"),
      env.session("seed replica"),
      env.session("seed input writer"),
    ]);
    setTestDb(seed.db);
  });
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function fixture() {
    const s = await scaffoldTask(seed.db, { withWorker: false });
    const { seedSlackIntegration } = await import("../helpers/slack");
    const slack = await seedSlackIntegration(seed.db, s);
    const recovery = await import("@/server/integrations/routing/loop-seeds");
    return { s, slack, ...recovery };
  }

  it("checks a settled 100-project / 2000-loop inventory in three real PostgreSQL statements", async () => {
    const f = await fixture();
    await f.reconcileIntegrationLoopSeeds(seed.db, { maxMs: 60_000 });
    // Synthetic settlement markers isolate discovery cost from publication-authority tests.
    await seed.db.execute(sql`INSERT INTO projects (id, slug, account_id)
      SELECT 'capacity-' || n, 'capacity-' || n, ${f.s.accountId}
      FROM generate_series(1, 100) n`);
    await seed.db.execute(sql`INSERT INTO project_git_remotes
      (id, project_id, account_id, name, default_branch, git_provider, origin, repo_url, repo_url_key,
        forge_repo_id, state, forge_automation)
      SELECT 'capacity-remote-' || n, 'capacity-' || n, ${f.s.accountId}, 'origin', 'main',
        'github', 'https://github.com', 'https://github.com/capacity/repo-' || n,
        'https://github.com/capacity/repo-' || n, n::text, 'attached',
        jsonb_build_object('provider', 'github', 'host', 'github.com', 'repositoryId', n::text,
          'connectionKey', 'git_pat:capacity-' || n, 'runtimeId', ${f.slack.binding.runtimeId}::text,
          'implementWorkflowId', ${f.s.workflowId}::text, 'converseWorkflowId', ${f.s.workflowId}::text,
          'runAsUserId', ${f.s.userId}::text)
      FROM generate_series(1, 100) n`);
    await seed.db
      .execute(sql`INSERT INTO project_loops (project_id, account_id, name, action, created_by)
      SELECT 'capacity-' || n, ${f.s.accountId}, 'Loop ' || t, 'create', ${f.s.userId}
      FROM generate_series(1, 100) n CROSS JOIN generate_series(1, 20) t`);
    await seed.db
      .execute(sql`INSERT INTO integration_loop_seed_states (project_id, provider, connection_key, schema_version, catalog_version)
      SELECT 'capacity-' || n, 'github', unc_forge_seed_storage_key('git_pat:capacity-' || n, 'capacity-remote-' || n),
        ${LOOP_SEED_SCHEMA_VERSION}, ${FORGE_SEED_CATALOG_VERSION} FROM generate_series(1, 100) n`);
    await seed.db.execute(
      sql`DELETE FROM integration_loop_seed_demands WHERE project_id LIKE 'capacity-%'`,
    );
    let recording = false;
    const queries: string[] = [];
    const measured = await env.session("unchanged statement counter", {
      onQuery: (query) => {
        if (recording) queries.push(query);
      },
    });
    recording = true;
    try {
      expect(await f.reconcileIntegrationLoopSeeds(measured.db)).toEqual({
        attempted: 0,
        failed: 0,
      });
      expect(queries).toHaveLength(3);
      expect(queries.every((query) => query.startsWith("select"))).toBe(true);
    } finally {
      recording = false;
    }
  });

  it("excludes a concurrent replica without waiting and skips the winner's committed settlement", async () => {
    const f = await fixture();
    const { getIntegrationProvider } = await import("@/server/integrations/routing/registry");
    const { ensureRoutingProviders } = await import("@/server/integrations/routing/providers");
    ensureRoutingProviders();
    const provider = getIntegrationProvider("slack");
    const actual = provider.seedLoops?.bind(provider);
    const entered = barrier(),
      release = barrier();
    const hook = vi.spyOn(provider, "seedLoops").mockImplementation(async (tx, target) => {
      if (!actual) throw new Error("missing seed hook");
      const outcome = await actual(tx, target);
      entered.release();
      await release.wait;
      return outcome;
    });
    const leader = f.reconcileIntegrationLoopSeeds(worker.db, { maxMs: 60_000 });
    const observed = Promise.allSettled([leader]);
    try {
      await entered.wait;
      expect(await f.reconcileIntegrationLoopSeeds(other.db, { maxMs: 60_000 })).toEqual({
        attempted: 0,
        failed: 0,
      });
      await env.assertNotBlocked(other);
      release.release();
      expect(await leader).toEqual({ attempted: 1, failed: 0 });
      expect(await f.reconcileIntegrationLoopSeeds(other.db)).toEqual({
        attempted: 0,
        failed: 0,
      });
      expect(hook).toHaveBeenCalledTimes(1);
    } finally {
      release.release();
      await observed;
      hook.mockRestore();
    }
  });

  it("acknowledges visible demand ids, not an allocation watermark across reversed commits", async () => {
    const f = await fixture();
    await f.reconcileIntegrationLoopSeeds(seed.db, { maxMs: 60_000 });
    const entered = barrier(),
      release = barrier();
    const lateCommit = writer.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT unc_dirty_slack_loop_seeds(jsonb_build_object('projectId', ${f.s.projectId}::text))`,
      );
      entered.release();
      await release.wait;
    });
    const observed = Promise.allSettled([lateCommit]);
    const { integrationLoopSeedDemands } = await import("@/server/db/schema");
    try {
      await entered.wait;
      await other.db.execute(
        sql`SELECT unc_dirty_slack_loop_seeds(jsonb_build_object('projectId', ${f.s.projectId}::text))`,
      );
      expect(await f.reconcileIntegrationLoopSeeds(worker.db, { maxMs: 60_000 })).toEqual({
        attempted: 1,
        failed: 0,
      });
      expect(
        await seed.db
          .select()
          .from(integrationLoopSeedDemands)
          .where(eq(integrationLoopSeedDemands.projectId, f.s.projectId)),
      ).toEqual([]);
      release.release();
      await lateCommit;
      expect(
        await seed.db
          .select()
          .from(integrationLoopSeedDemands)
          .where(eq(integrationLoopSeedDemands.projectId, f.s.projectId)),
      ).toHaveLength(1);
      expect(await f.reconcileIntegrationLoopSeeds(worker.db, { maxMs: 60_000 })).toEqual({
        attempted: 1,
        failed: 0,
      });
      expect(await f.reconcileIntegrationLoopSeeds(worker.db)).toEqual({
        attempted: 0,
        failed: 0,
      });
    } finally {
      release.release();
      await observed;
    }
  });

  it.each(["thrown", "deferred"] as const)(
    "rolls %s publication back without acknowledging input or advancing the catalog",
    async (failure) => {
      const f = await fixture();
      await f.reconcileIntegrationLoopSeeds(seed.db, { maxMs: 60_000 });
      const { integrationLoopSeedStates, integrationLoopSeedDemands, projectLoops, workflows } =
        await import("@/server/db/schema");
      await seed.db
        .update(workflows)
        .set({ description: "dirty" })
        .where(eq(workflows.id, f.s.workflowId));
      await seed.db
        .update(integrationLoopSeedStates)
        .set({ catalogVersion: 0 })
        .where(eq(integrationLoopSeedStates.projectId, f.s.projectId));
      const before = await seed.db
        .select()
        .from(projectLoops)
        .where(eq(projectLoops.projectId, f.s.projectId));
      const { getIntegrationProvider } = await import("@/server/integrations/routing/registry");
      const provider = getIntegrationProvider("slack");
      const actual = provider.seedLoops?.bind(provider);
      const hook = vi.spyOn(provider, "seedLoops").mockImplementationOnce(async (tx, target) => {
        await actual?.(tx, target);
        if (failure === "deferred") return "deferred";
        throw new Error("rollback after publication");
      });
      try {
        expect(await f.reconcileIntegrationLoopSeeds(worker.db, { maxMs: 60_000 })).toEqual({
          attempted: 1,
          failed: 1,
        });
        expect(
          await seed.db
            .select()
            .from(projectLoops)
            .where(eq(projectLoops.projectId, f.s.projectId)),
        ).toEqual(before);
        expect(
          await seed.db
            .select()
            .from(integrationLoopSeedStates)
            .where(eq(integrationLoopSeedStates.projectId, f.s.projectId)),
        ).toMatchObject([{ catalogVersion: 0 }]);
        expect(
          await seed.db
            .select()
            .from(integrationLoopSeedDemands)
            .where(eq(integrationLoopSeedDemands.projectId, f.s.projectId)),
        ).toHaveLength(1);
        if (failure === "thrown")
          await seed.db
            .update(integrationLoopSeedStates)
            .set({ retryAfter: new Date(0) })
            .where(eq(integrationLoopSeedStates.projectId, f.s.projectId));
        expect(await f.reconcileIntegrationLoopSeeds(worker.db, { maxMs: 60_000 })).toEqual({
          attempted: 1,
          failed: 0,
        });
      } finally {
        hook.mockRestore();
      }
    },
  );

  it("does not wait on a busy loop owner while retaining seed authority", async () => {
    const f = await fixture();
    await f.reconcileIntegrationLoopSeeds(seed.db, { maxMs: 60_000 });
    const { projectLoops, integrationLoopSeedStates, workflows } =
      await import("@/server/db/schema");
    const heads = await seed.db
      .select()
      .from(projectLoops)
      .where(eq(projectLoops.projectId, f.s.projectId));
    const first = heads[0];
    if (!first) throw new Error("missing seed head");
    await seed.db
      .update(workflows)
      .set({ description: "dirty" })
      .where(eq(workflows.id, f.s.workflowId));
    const entered = barrier(),
      release = barrier();
    const holder = writer.db.transaction(async (tx) => {
      await tx.select().from(projectLoops).where(eq(projectLoops.id, first.id)).for("update");
      entered.release();
      await release.wait;
    });
    const observed = Promise.allSettled([holder]);
    try {
      await entered.wait;
      expect(await f.reconcileIntegrationLoopSeeds(worker.db, { maxMs: 60_000 })).toEqual({
        attempted: 1,
        failed: 1,
      });
      await env.assertNotBlocked(worker);
      release.release();
      await holder;
      await seed.db
        .update(integrationLoopSeedStates)
        .set({ retryAfter: new Date(0) })
        .where(eq(integrationLoopSeedStates.projectId, f.s.projectId));
      expect(await f.reconcileIntegrationLoopSeeds(worker.db, { maxMs: 60_000 })).toEqual({
        attempted: 1,
        failed: 0,
      });
      expect(
        await seed.db.select().from(projectLoops).where(eq(projectLoops.projectId, f.s.projectId)),
      ).toEqual(heads);
    } finally {
      release.release();
      await observed;
    }
  });
});

describePostgres("provider delivery health and failure commit ordering", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "provider_delivery_health",
      schema: { kind: "app" },
    });
    [seed, first, second] = await Promise.all([
      env.session("health fixtures"),
      env.session("first settlement"),
      env.session("second settlement"),
    ]);
    setTestDb(seed.db);
  });
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function fixture() {
    const s = await scaffoldTask(seed.db, { taskStatus: "running", withWorker: false });
    const [channel] = await seed.db
      .insert(taskChannels)
      .values({
        taskId: s.taskId,
        provider: "github",
        kind: "pr_comment",
        coordinates: {},
        logicalKey: randomUUID(),
        status: "active",
        result: true,
      })
      .returning();
    if (!channel) throw new Error("missing channel");
    const [op] = await seed.db
      .insert(integrationOutbox)
      .values({
        taskId: s.taskId,
        projectId: s.projectId,
        accountId: s.accountId,
        taskCycle: 1,
        subjectKind: "task_channel",
        channelId: channel.id,
        destination: {
          provider: "github",
          kind: "pr_comment",
          coordinates: {},
          logicalKey: channel.logicalKey,
          connection: { accountId: s.accountId, provider: "github", connectionKey: "health-test" },
        },
        op: "post",
        payload: { op: "post", text: "Private delivery" },
        actor: { kind: "agent", agentId: s.coordinator.id },
        idempotencyKey: randomUUID(),
      })
      .returning();
    if (!op) throw new Error("missing outbox operation");
    return { s, op };
  }

  it.each(["first_insert", "failure_then_success", "success_then_failure"] as const)(
    "serializes %s without losing increments or resurrecting a resolved episode",
    async (order) => {
      const { s, op } = await fixture();
      const { integrationProviderHealth } = await import("@/server/db/schema");
      const { recordProviderHealth } =
        await import("@/server/integrations/outbound/provider-health");
      if (order !== "first_insert")
        await seed.db.transaction((tx) => recordProviderHealth(tx, op, "failure"));
      const entered = barrier(),
        release = barrier();
      const leading = first.db.transaction(async (tx) => {
        await recordProviderHealth(
          tx,
          op,
          order === "success_then_failure" ? "success" : "failure",
        );
        entered.release();
        await release.wait;
      });
      const observed: Promise<void>[] = [leading];
      let trailing: Promise<void> | undefined;
      try {
        await entered.wait;
        trailing = second.db.transaction((tx) =>
          recordProviderHealth(tx, op, order === "failure_then_success" ? "success" : "failure"),
        );
        observed.push(trailing);
        const settled = Promise.allSettled(observed);
        expect(await env.waitUntilBlocked(second, { operation: trailing })).toContain(first.pid);
        release.release();
        await leading;
        await trailing;
        await settled;
        const [health] = await seed.db
          .select()
          .from(integrationProviderHealth)
          .where(eq(integrationProviderHealth.accountId, s.accountId));
        expect(health?.consecutiveFailures).toBe(
          order === "first_insert" ? 2 : order === "failure_then_success" ? 0 : 1,
        );
        expect(health?.episodeStartedAt === null).toBe(order === "failure_then_success");
        if (order !== "first_insert") expect(health?.lastSuccessAt).toBeInstanceOf(Date);
      } finally {
        release.release();
        await Promise.allSettled(observed);
      }
    },
  );

  it("does not replace a concurrent winning completion with a delivery failure", async () => {
    const { s, op } = await fixture();
    const { integrationDeliveryFailures, events } = await import("@/server/db/schema");
    const { recordDeliveryFailure } =
      await import("@/server/integrations/outbound/delivery-failure-record");
    const { processDeliveryFailure } =
      await import("@/server/integrations/outbound/delivery-failures");
    await seed.db.transaction((tx) => recordDeliveryFailure(tx, op, "provider_rejected"));
    const [failure] = await seed.db
      .select()
      .from(integrationDeliveryFailures)
      .where(eq(integrationDeliveryFailures.outboxId, op.id));
    if (!failure) throw new Error("missing failure demand");
    const entered = barrier(),
      release = barrier();
    const completion = first.db.transaction(async (tx) => {
      await tx.select().from(tasks).where(eq(tasks.id, s.taskId)).for("update");
      entered.release();
      await release.wait;
      await claimTaskCloseTransition(tx, s.taskId, {
        status: "completed",
        cause: "pr_merged",
        commandId: randomUUID(),
        ingress: "git_webhook",
      });
    });
    const observed: Promise<void>[] = [completion];
    try {
      await entered.wait;
      const failing = processDeliveryFailure(second.db, failure);
      observed.push(failing);
      const settled = Promise.allSettled(observed);
      expect(await env.waitUntilBlocked(second, { operation: failing })).toContain(first.pid);
      release.release();
      await completion;
      await failing;
      await settled;
      await processDeliveryFailure(second.db, failure);
      const [state] = await seed.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      expect(state).toMatchObject({ phase: "closed", outcome: "success", cycle: 1 });
      const transcript = await seed.db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(
        transcript.filter((event) => event.eventType === "TaskChannelDeliveryFailed"),
      ).toHaveLength(1);
      expect(transcript.filter((event) => event.eventType === "TaskCompleted")).toHaveLength(1);
      expect(transcript.filter((event) => event.eventType === "TaskFailed")).toHaveLength(0);
      expect(
        (
          await seed.db
            .select()
            .from(integrationDeliveryFailures)
            .where(eq(integrationDeliveryFailures.outboxId, op.id))
        )[0]?.processedAt,
      ).toBeInstanceOf(Date);
    } finally {
      release.release();
      await Promise.allSettled(observed);
    }
  });

  it("replica failure processors produce one chat event and one terminal fact", async () => {
    const { s, op } = await fixture();
    const { integrationDeliveryFailures, events } = await import("@/server/db/schema");
    const { recordDeliveryFailure } =
      await import("@/server/integrations/outbound/delivery-failure-record");
    const { processDeliveryFailure } =
      await import("@/server/integrations/outbound/delivery-failures");
    await seed.db.transaction((tx) => recordDeliveryFailure(tx, op, "provider_rejected"));
    const [failure] = await seed.db
      .select()
      .from(integrationDeliveryFailures)
      .where(eq(integrationDeliveryFailures.outboxId, op.id));
    if (!failure) throw new Error("missing failure demand");
    const entered = barrier(),
      release = barrier();
    const holder = seed.db.transaction(async (tx) => {
      await tx.select().from(tasks).where(eq(tasks.id, s.taskId)).for("update");
      entered.release();
      await release.wait;
    });
    const observed: Promise<void>[] = [holder];
    try {
      await entered.wait;
      const leading = processDeliveryFailure(first.db, failure);
      observed.push(leading);
      expect(await env.waitUntilBlocked(first, { operation: leading })).toContain(seed.pid);
      const trailing = processDeliveryFailure(second.db, failure);
      observed.push(trailing);
      const settled = Promise.allSettled(observed);
      expect((await env.waitUntilBlocked(second, { operation: trailing })).length).toBeGreaterThan(
        0,
      );
      release.release();
      await holder;
      await leading;
      await trailing;
      await settled;
      const transcript = await seed.db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(
        transcript.filter((event) => event.eventType === "TaskChannelDeliveryFailed"),
      ).toHaveLength(1);
      expect(transcript.filter((event) => event.eventType === "TaskFailed")).toHaveLength(1);
      expect(
        (await seed.db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0],
      ).toMatchObject({ phase: "closed", outcome: "error", cycle: 1 });
    } finally {
      release.release();
      await Promise.allSettled(observed);
    }
  });
});
