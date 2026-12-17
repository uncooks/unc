import { registerDueWorkJob, idleDueWorkPollForTests } from "@/server/scheduler/due-work";
import * as dueWorkPoke from "@/server/scheduler/due-work-poke";
import { fixtureCredentials, insertFixtureCredential } from "../helpers/fixture-authority";
import { detachTaskChannel } from "@/server/integrations/routing/manual-attachment";
import { attachManualForgeChannel } from "../helpers/forge-routing";
import { outboxExternalSuppressedSql } from "@/server/integrations/outbound/external-predicates";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import {
  admitExternalOutbox,
  outboxEnqueueObservationSql,
  outboxOperationAdmission,
  startExternalOutboxAttempt,
  carryExternalOutboxAttempt,
  externalOutboxClient,
  prepareExternalOutboxClient,
  outboxExternalKey,
  confirmExternalOutboxDispatch,
} from "@/server/integrations/outbound/external-failure";
import {
  externalOutboxRetryError,
  externalOutboxRetryOperation,
} from "@/server/integrations/outbound/external-retry";
import { externalFailureCauses, externalFailureBlockedWork } from "@/server/db/schema";
import {
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
  clearExternalFailureCauses,
  clearExternalFailureCause,
} from "@/server/external-failure";
import * as taskEventHub from "@/server/ui/hub";
import { answerQuestionAsUser } from "@/server/engine/todos";
import { integrationProviderHealth, integrationDeliveryFailures } from "@/server/db/schema";
import { executeCanonicalFirstStart } from "@/server/task-state/seams/first-start";
import { mcpSubmitPlan } from "@/server/engine/plan";
import { mcpAskUser } from "@/server/engine/todo-create";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import { buildMcpSession } from "../helpers/fixtures";
import { retireOutboxOperation } from "@/server/integrations/outbound/retired-operations";
import { listLoopOperations } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import * as lifecycleArming from "@/server/integrations/outbound/lifecycle";
import {
  registerOutboundNoticeKind,
  armChannelTerminalResult,
} from "@/server/integrations/outbound/lifecycle";
import { withResultNoticeBatch } from "@/server/integrations/outbound/result-notices";
import {
  prepareOutboxSendEvidence,
  acquireOutboxSendAuthority,
  prepareOutboxAccountAuthority,
  createIntegrationOutboxDispatchJob,
  createStagedForgeOutboxDispatchJob,
  createIntegrationOutboxReconcileJob,
  readOutboundDestination,
} from "@/server/integrations/outbound/processor";
import type {
  PrepareSendResult,
  ChannelOutboundSpec,
  OutboundDestinationInput,
  OutboxRow,
} from "@/server/integrations/routing/registry";
import {
  assertSendAuthorityProof,
  scopedKey,
  getAuthorityKind,
  getIntegrationProvider,
  mintSendAuthorityProof,
  registerAuthorityKind,
  registerIntegrationProvider,
} from "@/server/integrations/routing/registry";
import { object as forgeObject } from "@/server/integrations/forge/normalize";
import { normalizeGithub } from "@/server/integrations/forge/github/normalize";
import { normalizeGitlab } from "@/server/integrations/forge/gitlab/normalize";
import {
  forgeIdentityPrompts,
  integrationReceipts,
  forgeChannelComments,
  forgePostingIdentities,
  accounts,
  accountIntegrations,
  projects,
  projectGitRemotes,
  secrets,
  users,
  integrationInbox,
  integrationInboxDeliveries,
  pendingAgentInputs,
  taskInputMailbox,
  integrationOutbox,
  integrationDisclosureGrants,
  members,
  projectSubscriptions,
  projectWebhookDestinations,
  projectLoopRevisions,
  projectLoops,
  taskChannels,
  taskStates,
  taskSubscriptions,
  tasks,
  agents,
  events,
  taskEffects,
  runtimes,
} from "@/server/db/schema";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import type { ForgeCoordinates, ForgeFrozenAuthority } from "@/server/integrations/forge/contracts";
import { forgeConnectionKey, forgeCoordinatesSchema } from "@/server/integrations/forge/contracts";
import { prepareForgeRemoteAuthority } from "@/server/integrations/forge/remote-authority";
import { insertProjectRemote } from "@/server/git/project-remotes";
import {
  fakeForgeClient,
  FORGE_TIME,
  forgeAuthority,
  forgeGithubComment,
  forgeGitlabNote,
  insertForgeInbox,
} from "../helpers/forge-routing";
import { seedProjectGitToken } from "../helpers/secrets";
import {
  createForgeOutbound,
  classifyForgeWriteFailure,
} from "@/server/integrations/forge/outbox-handlers";
import {
  freezeForgeConnection,
  createForgeRepositoryAuthority,
} from "@/server/integrations/forge/authority";
import {
  forgeCheckpointSchema,
  reconcileForgeComment,
} from "@/server/integrations/forge/outbox-reconcile";
import {
  createForgeSendPreparer,
  verifyForgeSendEvidence,
} from "@/server/integrations/forge/send-evidence";
import { resolveForgePostingIdentity } from "@/server/integrations/forge/posting-identity";
import {
  GitProviderError,
  GitProviderRateLimitedError,
  RepositoryIdentityPreparationError,
} from "@/server/git/errors";
import { RuntimeGitProvider, RuntimeRequiredError } from "@/server/git/provider";
import { CommandNotDispatchedError } from "@/server/runtime/connection";
import type { OutboxOpPayload, LoopCreateRevisionConfig } from "@/server/db/json-types";
import type { JsonValue, JsonObject } from "@/lib/json-value";
import {
  bumpResultCards,
  requestResultCardDeletion,
  bumpPublishedResultCardsForDocument,
} from "@/server/db/result-card-bumps";
import { registerFixtureIdentityProvider } from "../helpers/fixture-provider-extensions";
import { runTasklessExpiry } from "@/server/scheduler/taskless-expiry";
import { planRouting, processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import {
  admitInboxOccurrence as admitOccurrence,
  prepareInboxAdmissionAccount,
  setConnectionDefaultProject as setDefaultProject,
} from "@/server/integrations/routing/admission";
import { fixtureOccurrence, registerFixtureProvider } from "../helpers/fixture-provider";
import { closeTaskChannel } from "@/server/integrations/outbound/channels";
import { pruneIntegrationOutbox } from "@/server/integrations/outbound/retention";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { resolveTaskState } from "@/server/task-state/resolve";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { withDbRetry } from "@/server/db/retry";
import { ulid } from "ulid";
import { z } from "zod";
import { withSpan } from "@/server/tracing";
import { inspect } from "node:util";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { trace } from "@opentelemetry/api";
import { reopenCompletedTaskForAgent } from "@/server/engine/review";
import { randomUUID } from "node:crypto";
import { and, eq, ne, asc, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, beforeAll, afterAll, vi } from "vitest";
import {
  enqueueLifecycleOutboxOp,
  enqueueOutboxOp as enqueueRawOutboxOp,
} from "@/server/integrations/outbound/enqueue";
import {
  OutboxError,
  outboxCallerBoundary,
  withOutboxRetryBoundary,
  markOutboxBearingTx,
} from "@/server/integrations/outbound/errors";
import { dismissOutboxRoot } from "@/server/integrations/outbound/roots";
import { channelLogicalKey } from "@/server/integrations/routing/channels";
import {
  fixtureOutboundControls,
  outboundBarrier,
  registerFixtureOutboundProvider,
} from "../helpers/fixture-provider-outbound";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import {
  outgoingWebhookHandler,
  httpWebhookKind,
} from "@/server/integrations/outgoing-webhook/provider";
import * as webhookTransport from "@/server/network/webhook-transport";
import { outgoingWebhooksRouter } from "@/server/trpc/routers/outgoing-webhooks";
import { integrationOutboxRouter } from "@/server/trpc/routers/integration-outbox";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import {
  writeProviderCheckpoint,
  MAX_PROVIDER_CHECKPOINT_BYTES,
} from "@/server/integrations/outbound/checkpoints";
import type { Tx } from "@/server/task-state/tx";

vi.mock("@/server/scheduler/due-work-poke", { spy: true });

const webhookLookup = vi.hoisted(() =>
  vi.fn<(host: string, options: { all: true }) => Promise<{ address: string; family: number }[]>>(),
);
const webhookFetch = vi.hoisted(() =>
  vi.fn<
    (
      url: URL,
      init: RequestInit,
    ) => Promise<{ status: number; headers: Headers; body: ReadableStream<Uint8Array> | null }>
  >(),
);
vi.mock("node:dns/promises", () => ({ lookup: webhookLookup }));
vi.mock("@/server/ui/user-hub", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/ui/user-hub")>();
  return { ...actual, publishUserSignal: vi.fn(actual.publishUserSignal) };
});
vi.mock("undici", async () => ({
  ...(await vi.importActual<typeof import("undici")>("undici")),
  fetch: webhookFetch,
}));

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("missing_fixture");
  return value;
}
function caller(userId = s.userId) {
  const now = new Date();
  return integrationOutboxRouter.createCaller({
    db,
    session: {
      session: {
        id: "test",
        userId,
        expiresAt: new Date(Date.now() + 86400000),
        token: "test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: s.accountId,
      },
      user: {
        id: userId,
        name: "test",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  });
}
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let s: ScaffoldResult;
let key: string;
let channelId: string;

async function channel(kind: "plain" | "root" | "in_place" = "plain") {
  const [owner] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
  const coordinates = {
    connectionKey: key,
    ...(kind === "root" ? {} : { conversation: randomUUID() }),
  };
  const [row] = await db
    .insert(taskChannels)
    .values({
      taskId: s.taskId,
      loopRevisionId: owner?.loopRevisionId ?? null,
      provider: "fixture-outbound",
      kind,
      coordinates,
      logicalKey: channelLogicalKey({
        provider: "fixture-outbound",
        kind,
        destination: coordinates,
        result: true,
        triggerOrigin: false,
      }),
      result: true,
      status: kind === "root" ? "pending" : "active",
      privacy: "public",
    })
    .returning();
  const current = required(row);
  if (
    !owner?.integrationOriginChannelKey ||
    !(
      await db
        .select()
        .from(taskChannels)
        .where(
          and(
            eq(taskChannels.taskId, s.taskId),
            eq(taskChannels.logicalKey, owner.integrationOriginChannelKey),
            eq(taskChannels.status, "active"),
            eq(taskChannels.result, true),
          ),
        )
    ).length
  )
    await db
      .update(tasks)
      .set({ integrationOriginChannelKey: current.logicalKey })
      .where(eq(tasks.id, s.taskId));
  return current.id;
}
async function post(text = "hello", idempotencyKey: string = randomUUID(), id = channelId) {
  return db.transaction((tx) =>
    enqueueOutboxOp(tx, {
      subject: { taskId: s.taskId, channelId: id },
      op: "post",
      payload: { op: "post", text },
      actor: { kind: "system" },
      idempotencyKey,
    }),
  );
}
async function lifecycle(
  state: "started" | "reopened" | "closed",
  idempotencyKey: string = randomUUID(),
  id = channelId,
) {
  return db.transaction(async (tx) => {
    const [route] = await tx.select().from(taskChannels).where(eq(taskChannels.id, id));
    if (route?.provider === "fixture-outbound")
      await tx
        .update(tasks)
        .set({ integrationOriginChannelKey: route.logicalKey })
        .where(eq(tasks.id, s.taskId));
    return enqueueLifecycleOutboxOp(tx, {
      subject: { taskId: s.taskId, channelId: id },
      op: "status",
      laneRole: state === "closed" ? "terminal" : "transition",
      payload: {
        op: "status",
        state,
        text: "",
        ...(state === "closed" ? { outcome: "success" as const } : {}),
      },
      actor: { kind: "system" },
      idempotencyKey,
    });
  });
}
async function row(id: string) {
  return required(
    (await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, id)))[0],
  );
}
async function dispatch(now?: Date) {
  const job = createIntegrationOutboxDispatchJob(db);
  const claims = await job.claim(db, { limit: 32, now });
  for (const claim of claims) await job.run(claim);
  return claims;
}
async function profile(
  afterClose: LoopCreateRevisionConfig["afterClose"] = { mode: "stop", ttlDays: 0 },
  replies = true,
  provider = "fixture",
) {
  const id = randomUUID(),
    revision = randomUUID();
  const config: LoopCreateRevisionConfig = {
    action: "create",
    title: "Task",
    brief: "",
    content: "",
    product: "other",
    requirePlanApproval: false,
    validationEffort: "off",
    runDevServer: false,
    coordinatorAgentOverride: null,
    workerAgentOverrides: {},
    baseBranch: null,
    workOn: "new_branch",
    dedupeKeyTemplate: null,
    followups: {
      repeats: { enabled: false, message: "", max: 3 },
      replies: { enabled: replies, message: "Reply {event.text}" },
    },
    afterClose,
    channels: [],
    trigger: {
      provider,
      eventTypes: ["fresh"],
      connectionKey: key,
      filter: {},
      conditions: [],
      payloadSchemas: { fresh: { type: "object" } },
    },
  };
  await db.insert(projectLoops).values({
    id,
    accountId: s.accountId,
    projectId: s.projectId,
    name: "Root loop",
    action: "create",
    createdBy: s.userId,
  });
  await db.insert(projectLoopRevisions).values({
    id: revision,
    loopId: id,
    projectId: s.projectId,
    revisionNumber: 1,
    action: "create",
    workflowId: s.workflowId,

    runAsUserId: s.userId,
    workflowKind: "regular",
    config,
    createdBy: s.userId,
  });
  await db.update(tasks).set({ loopRevisionId: revision }).where(eq(tasks.id, s.taskId));
  return { id, revision, config };
}
async function inboxDelivery(id: string) {
  return required(
    (
      await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, id))
    )[0],
  );
}
async function previewReply(id: string) {
  const delivery = await inboxDelivery(id);
  return db.transaction((tx) => planRouting(tx, delivery, { dryRun: true }));
}
async function expectReplyOutcome(id: string, accepted: boolean) {
  const preview = await previewReply(id);
  await processIntegrationDelivery(db, id);
  const delivery = await inboxDelivery(id);
  expect(delivery).toMatchObject({ decision: preview.decision, reason: preview.reason });
  if (accepted) {
    expect(delivery).toMatchObject({ decision: "followup", taskId: s.taskId });
    expect(preview.targetTaskId).toBe(s.taskId);
    const inputs = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.integrationDeliveryId, id));
    const mailbox = await db
      .select()
      .from(taskInputMailbox)
      .where(eq(taskInputMailbox.deliveryId, id));
    expect([...inputs, ...mailbox]).toHaveLength(1);
    expect([...inputs, ...mailbox][0]?.payload).toContain("Followup ");
    expect([...inputs, ...mailbox][0]?.payload).toContain("Human reply");
    expect([...inputs, ...mailbox][0]?.payload).not.toContain("Reply ");
    expect([...inputs, ...mailbox][0]?.payload).not.toContain("Changed ");
  } else {
    expect(delivery.decision).not.toBe("followup");
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.integrationDeliveryId, id)),
    ).toHaveLength(0);
  }
}
async function closeReplyOwner() {
  const runtime = await createTestRuntime(db, { accountId: s.accountId });
  await connectTestRuntime(db, runtime.runtimeId);
  await db.update(tasks).set({ runtimeId: runtime.runtimeId }).where(eq(tasks.id, s.taskId));
  await db.update(agents).set({ runtimeId: runtime.runtimeId }).where(eq(agents.taskId, s.taskId));
  await runGuardedTerminalCommand(db, {
    taskId: s.taskId,
    commandId: randomUUID(),
    ingress: "browser",
    actionOwner: { ownerKind: "task", ownerId: null },
    proposal: {
      type: "close",
      fromPhase: "execute",
      closure: { outcome: "success", cause: "user" },
    },
  });
  await db.update(taskEffects).set({ state: "succeeded" }).where(eq(taskEffects.taskId, s.taskId));
}
function humanReply(parentSubjectKey?: string) {
  const reply = fixtureOccurrence(s.accountId, key, {
    provider: "fixture-outbound",
    ...(parentSubjectKey ? { parentSubjectKey } : {}),
  });
  reply.envelope = {
    ...reply.envelope,
    provider: "fixture-outbound",
    type: "reply",
    text: "Human reply",
    actor: { providerUserId: "human", uncUserId: s.userId, isBot: false, machine: false },
  };
  return reply;
}
function replyingChannel(provider: string, kind: string, conversation?: string, parent?: string) {
  const reply = humanReply(parent);
  reply.provider = provider;
  reply.envelope.provider = provider;
  if (conversation) {
    reply.conversationKey = conversation;
    reply.routingKeys = [
      {
        scope: scopedKey(
          { accountId: s.accountId, provider, connectionKey: key },
          "conversation",
          kind,
        ),
        key: conversation,
      },
    ];
  }
  return reply;
}
function registerFollowupChannelProvider(kind: "root" | "plain", result: boolean) {
  const base = getIntegrationProvider("fixture");
  const outbound = getIntegrationProvider("fixture-outbound");
  const provider = `follow-up-${kind}-${randomUUID()}`;
  registerIntegrationProvider({
    ...base,
    id: provider,
    channelKinds: outbound.channelKinds,
    deriveTriggerChannel: (inbox) => ({
      provider,
      kind,
      destination: {
        connectionKey: inbox.connectionKey,
        ...(inbox.conversationKey ? { conversation: inbox.conversationKey } : {}),
      },
      result,
      triggerOrigin: true,
    }),
    eventTypes: {
      fresh: { ...required(base.eventTypes.fresh), triggerChannelKinds: [{ provider, kind }] },
      reply: { ...required(outbound.eventTypes.reply), triggerChannelKinds: [{ provider, kind }] },
    },
  });
  return provider;
}
async function setupOutboundFixture() {
  ({ db, pglite } = await createTestDatabase());
  registerFixtureOutboundProvider();
  fixtureOutboundControls.reset();
  s = await scaffoldTask(db, { taskStatus: "created" });
  key = randomUUID();

  await insertFixtureCredential(db, {
    id: key,
    projectId: s.projectId,
    label: "Outbound",
  });
  channelId = await channel();
}
async function cleanupOutboundFixture() {
  await destroyTestDatabase(pglite);
}

async function enqueueOutboxOp(...args: Parameters<typeof enqueueRawOutboxOp>) {
  const [tx, input] = args;
  if ("deliveryId" in input.subject) {
    const [delivery] = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, input.subject.deliveryId));
    if (delivery) await lockAccountNotDeleting(tx, delivery.accountId);
    if (input.subject.projectId) await lockNormalWorkProjects(tx, [input.subject.projectId]);
  }
  return enqueueRawOutboxOp(...args);
}

async function admitInboxOccurrence(...args: Parameters<typeof admitOccurrence>) {
  await prepareInboxAdmissionAccount(args[0], args[1].accountId);
  return admitOccurrence(...args);
}
async function setConnectionDefaultProject(...args: Parameters<typeof setDefaultProject>) {
  await lockAccountNotDeleting(args[0], args[1].accountId);
  if (args[2]) await lockNormalWorkProjects(args[0], [args[2]]);
  return setDefaultProject(...args);
}

describe("transactional integration outbox", () => {
  it("claims reconciliation for one explicit operation without leasing another due operation", async () => {
    const first = await post("first scoped post");
    const otherChannel = await channel();
    const second = await post("independent scoped post", randomUUID(), otherChannel);
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    const dispatch = createIntegrationOutboxDispatchJob(db);
    for (const item of await dispatch.claim(db, { limit: 32 })) await dispatch.run(item);
    expect((await row(first.id)).status).toBe("unconfirmed");
    const untouched = await row(second.id);
    expect(untouched.status).toBe("unconfirmed");
    const reconcile = createIntegrationOutboxReconcileJob(db, first.id);
    const claimed = await reconcile.claim(db, { limit: 32, now: new Date(Date.now() + 60000) });
    expect(claimed.map((item) => item.id)).toEqual([first.id]);
    expect(await row(second.id)).toEqual(untouched);
    expect(await reconcile.claim(db, { limit: 32, now: new Date(Date.now() + 60000) })).toEqual([]);
  });

  beforeEach(setupOutboundFixture);
  afterEach(cleanupOutboundFixture);
  it("enqueues without I/O, idempotently, and rolls back with its caller", async () => {
    const first = await post("first", "same");
    expect((await post("second", "same")).id).toBe(first.id);
    expect(fixtureOutboundControls.calls).toHaveLength(0);
    await expect(
      outboxCallerBoundary(() =>
        db.transaction(async (tx) => {
          await enqueueOutboxOp(tx, {
            subject: { taskId: s.taskId, channelId },
            op: "post",
            payload: { op: "post", text: "rollback" },
            actor: { kind: "system" },
            idempotencyKey: "rollback",
          });
          throw new Error("private SQL params");
        }),
      ),
    ).rejects.toMatchObject({ message: "outbox_failed" });
    expect(await db.select().from(integrationOutbox)).toHaveLength(1);
    await dispatch();
    expect((await row(first.id)).status).toBe("sent");
    expect(fixtureOutboundControls.calls).toHaveLength(1);
  });
  it.each(["NUL\0secret", "bad\ud800secret", "bad\udc00secret"])(
    "rejects JSONB-unsafe text without echoing it",
    async (value) => {
      await expect(post(value)).rejects.toMatchObject({
        code: "invalid_text",
        message: "invalid_text",
      });
      expect(await db.select().from(integrationOutbox)).toHaveLength(0);
    },
  );
  it("does not repost ambiguous sends or expired sending leases", async () => {
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    const op = await post();
    await dispatch();
    expect((await row(op.id)).status).toBe("unconfirmed");
    await dispatch();
    expect(fixtureOutboundControls.calls).toHaveLength(1);
    const second = await post();
    await db
      .update(integrationOutbox)
      .set({
        status: "sending",
        claimToken: randomUUID(),
        claimExpiresAt: new Date(0),
        dueAt: null,
      })
      .where(eq(integrationOutbox.id, second.id));
    const job = createIntegrationOutboxDispatchJob(db);
    const stop = registerDueWorkJob(job);
    try {
      expect(await idleDueWorkPollForTests(db, job.name, new Date())).toBe(false);
    } finally {
      stop();
    }
    expect((await row(second.id)).status).toBe("unconfirmed");
    expect(fixtureOutboundControls.calls).toHaveLength(1);
  });
  it("commits lease recovery and convergence before a later claim transaction fails", async () => {
    channelId = await channel("in_place");
    const older = await lifecycle("started");
    await db
      .update(integrationOutbox)
      .set({
        status: "sending",
        claimToken: randomUUID(),
        claimExpiresAt: new Date(0),
        dueAt: null,
      })
      .where(eq(integrationOutbox.id, older.id));
    const newer = await lifecycle("reopened");
    const original = db.transaction.bind(db);
    let transactions = 0;
    const transaction = vi.spyOn(db, "transaction").mockImplementation((...args) => {
      if (++transactions === 2) return Promise.reject(new Error("claim interrupted"));
      return original(...args);
    });
    try {
      await expect(
        createIntegrationOutboxDispatchJob(db).claim(db, { limit: 32 }),
      ).rejects.toThrow();
    } finally {
      transaction.mockRestore();
    }
    expect(await row(older.id)).toMatchObject({ status: "unconfirmed", claimToken: null });
    const convergence = required(
      (await db.select().from(integrationOutbox)).find(
        (op) => op.channelId === channelId && op.laneRole === "converge",
      ),
    );
    expect(convergence.status).toBe("pending");
    expect(convergence.payload).toEqual({ converge: true });
    expect(required(convergence.dueAt).getTime()).toBeGreaterThan(Date.now());
    await dispatch();
    expect((await row(newer.id)).status).toBe("sent");
  });
  it("rolls back lease recovery when convergence cannot be persisted and retries on a later poll", async () => {
    channelId = await channel("in_place");
    const older = await lifecycle("started");
    const token = randomUUID();
    await db
      .update(integrationOutbox)
      .set({ status: "sending", claimToken: token, claimExpiresAt: new Date(0), dueAt: null })
      .where(eq(integrationOutbox.id, older.id));
    await db.execute(sql`
      CREATE FUNCTION reject_outbox_convergence() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.lane_role = 'converge' THEN RAISE EXCEPTION 'convergence unavailable'; END IF;
        RETURN NEW;
      END $$;
    `);
    await db.execute(sql`
      CREATE TRIGGER reject_outbox_convergence BEFORE INSERT ON integration_outbox
        FOR EACH ROW EXECUTE FUNCTION reject_outbox_convergence();
    `);
    try {
      await expect(
        createIntegrationOutboxDispatchJob(db).claim(db, { limit: 32 }),
      ).rejects.toThrow();
      expect(await row(older.id)).toMatchObject({ status: "sending", claimToken: token });
      expect(
        (await db.select().from(integrationOutbox)).filter((op) => op.laneRole === "converge"),
      ).toHaveLength(0);
    } finally {
      await db.execute(sql`
        DROP TRIGGER reject_outbox_convergence ON integration_outbox;
      `);
      await db.execute(sql`
        DROP FUNCTION reject_outbox_convergence();
      `);
    }
    await dispatch();
    expect((await row(older.id)).status).toBe("unconfirmed");
    expect(
      (await db.select().from(integrationOutbox)).filter((op) => op.laneRole === "converge"),
    ).toHaveLength(1);
  });
  it("retries proven no-send but not provider rejection", async () => {
    fixtureOutboundControls.dispatch = () => Promise.resolve({ not_sent: true, retryable: true });
    const op = await post();
    await dispatch();
    expect((await row(op.id)).status).toBe("pending");
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0), retryAfter: null })
      .where(eq(integrationOutbox.id, op.id));
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({ rejected: true, code: "SECRET PROVIDER REASON" });
    await dispatch();
    expect(await row(op.id)).toMatchObject({
      status: "failed",
      lastErrorCode: "provider_rejected",
    });
  });
  it.each(["before", "after"] as const)(
    "records a %s-physical-send refusal with exact no-start provenance",
    async (phase) => {
      const spec = required(
        getIntegrationProvider("fixture-outbound").channelKinds?.plain?.outbound,
      );
      const recheck = vi.spyOn(spec, "recheckDestination");
      let sends = 0;
      fixtureOutboundControls.dispatch = async (_op, _input, ctx) => {
        if (phase === "before")
          recheck.mockResolvedValue({ refused: "destination_access_revoked" });
        try {
          await required(ctx.dispatch)(() => {
            sends++;
            return Promise.reject(new Error("response lost after initiation"));
          });
        } catch {
          // An adapter's broad classification cannot erase the physical no-start witness.
          return { ambiguous: true };
        }
        return { sent: true };
      };
      try {
        const op = await post();
        await dispatch();
        expect(sends).toBe(phase === "before" ? 0 : 1);
        expect(await row(op.id)).toMatchObject(
          phase === "before"
            ? { status: "pending", lastErrorCode: "not_sent" }
            : { status: "unconfirmed" },
        );
      } finally {
        recheck.mockRestore();
      }
    },
  );

  it("checks destination outbound authority immediately before send", async () => {
    const op = await post();
    fixtureOutboundControls.revoked = true;
    await dispatch();
    expect(fixtureOutboundControls.calls).toHaveLength(0);
    expect(await row(op.id)).toMatchObject({
      status: "failed",
      lastErrorCode: "destination_unauthorized",
    });
  });
  it("allocates lifecycle sequence once, prioritizes every close, and supersedes old statuses", async () => {
    const started = await lifecycle("started", "started");
    expect((await lifecycle("started", "started")).id).toBe(started.id);
    const close1 = await lifecycle("closed");
    const reopen = await lifecycle("reopened");
    const close2 = await lifecycle("closed");
    expect([
      started.lifecycleSeq,
      close1.lifecycleSeq,
      reopen.lifecycleSeq,
      close2.lifecycleSeq,
    ]).toEqual([1, 2, 3, 4]);
    await dispatch();
    await dispatch();
    await dispatch();
    expect(fixtureOutboundControls.calls.map((op) => op.id)).toEqual([close1.id, close2.id]);
    expect((await row(started.id)).status).toBe("superseded");
    expect((await row(reopen.id)).status).toBe("superseded");
  });
  it("reconciles without reposting", async () => {
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    const op = await post();
    await dispatch();
    fixtureOutboundControls.reconcile = () =>
      Promise.resolve({
        found: true,
        providerMessageId: "found",
        receipt: { coordinates: { conversation: "plain" } },
      });
    const job = createIntegrationOutboxReconcileJob(db);
    for (const claim of await job.claim(db, { limit: 32 })) await job.run(claim);
    expect(await row(op.id)).toMatchObject({ status: "sent", providerMessageId: "found" });
    expect(fixtureOutboundControls.calls).toHaveLength(1);
  });
  it("preserves retry metadata inside a retry loop, sanitizes only the final failure", async () => {
    const raw = new Error("sensitive db error");
    let observed: Error | undefined;
    await expect(
      withOutboxRetryBoundary(async () => {
        try {
          await outboxCallerBoundary(() =>
            db.transaction(async (tx) => {
              await enqueueOutboxOp(tx, {
                subject: { taskId: s.taskId, channelId },
                op: "post",
                payload: { op: "post", text: "secret" },
                actor: { kind: "system" },
                idempotencyKey: "retry",
              });
              throw raw;
            }),
          );
        } catch (error) {
          observed = error instanceof Error ? error : undefined;
          throw error;
        }
      }),
    ).rejects.toBeInstanceOf(OutboxError);
    expect(observed).toBe(raw);
  });
  it.each(["plain", "root"] as const)(
    "refuses machine follow-up %s attachment without a Run-as user",
    async (kind) => {
      await db.delete(taskChannels).where(eq(taskChannels.id, channelId));
      const { loopRouter } = await import("@/server/trpc/routers/loop");
      const providerId = registerFollowupChannelProvider(kind, kind === "root");
      const api = loopRouter.createCaller(webhookContext());
      await api.create({
        projectId: s.projectId,
        name: "Machine followup without Run-as",
        action: "follow_up",
        trigger: { provider: providerId, eventTypes: ["fresh"], authorityConfig: { id: key } },
        config: {
          ownerResolver: "fixture",
          messages: { fresh: "Followup {event.text}" },
          channelReplies: "Followup {event.text}",
          attachAsChannel: true,
          afterClose: { mode: "reopen", ttlDays: 1 },
        },
      });
      const incoming = fixtureOccurrence(s.accountId, key, {
        provider: providerId,
        payload: { taskId: s.taskId },
      });
      expect(incoming.envelope.actor.machine).toBe(true);
      vi.mocked(dueWorkPoke.wakeDueWorkJobs).mockClear();
      const admission = await db.transaction((tx) => admitInboxOccurrence(tx, incoming));
      expect(dueWorkPoke.wakeDueWorkJobs).toHaveBeenCalledWith(["integration-inbox-delivery"]);
      const deliveryId = required(admission.deliveryId);
      await processIntegrationDelivery(db, deliveryId);
      expect(await inboxDelivery(deliveryId)).toMatchObject({
        decision: "refused",
        reason: "principal_ineligible",
        taskId: null,
      });
      expect(await db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId))).toEqual(
        [],
      );
      expect(
        await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, s.taskId)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.integrationDeliveryId, deliveryId)),
      ).toEqual([]);
      expect(
        await db.select().from(taskInputMailbox).where(eq(taskInputMailbox.deliveryId, deliveryId)),
      ).toEqual([]);
    },
  );
  it.each(["manual", "loop-created", "terminal-manual", "terminal-stop"] as const)(
    "routes early and confirmed replies through a follow-up attached root on a %s task",
    async (origin) => {
      await seedVerifiedGitCoordinator(db, s);
      await db.delete(taskChannels).where(eq(taskChannels.id, channelId));
      const { loopRouter } = await import("@/server/trpc/routers/loop");
      const { signMcpJwt, getMcpJwtSecret } = await import("@/server/mcp/auth");
      const { handleMcpRequest } = await import("@/server/mcp/handler");
      if (origin === "loop-created") await profile({ mode: "stop", ttlDays: 0 }, false);
      await installLegacyTaskStatusPreset(db, s.taskId, "running");
      const providerId = registerFollowupChannelProvider("root", true);
      const api = loopRouter.createCaller(webhookContext());
      await api.create({
        projectId: s.projectId,
        name: "Root followup",
        action: "follow_up",
        runAsUserId: s.userId,
        trigger: { provider: providerId, eventTypes: ["fresh"], authorityConfig: { id: key } },
        config: {
          ownerResolver: "fixture",
          messages: { fresh: "Followup {event.text}" },
          channelReplies: "Followup {event.text}",
          attachAsChannel: true,
          afterClose:
            origin === "terminal-stop"
              ? { mode: "stop", ttlDays: 0 }
              : { mode: "reopen", ttlDays: 1 },
        },
      });
      const incoming = fixtureOccurrence(s.accountId, key, {
        provider: providerId,
        payload: { taskId: s.taskId },
      });
      incoming.envelope = {
        ...incoming.envelope,
        provider: providerId,
        type: "fresh",
        text: "A root channel for the existing task",
      };
      const admission = await db.transaction((tx) => admitInboxOccurrence(tx, incoming));
      await processIntegrationDelivery(db, required(admission.deliveryId));
      const [delivery] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, required(admission.deliveryId)));
      expect(delivery).toMatchObject({ decision: "followup", taskId: s.taskId });
      const [attached] = await db
        .select()
        .from(taskChannels)
        .where(and(eq(taskChannels.taskId, s.taskId), eq(taskChannels.kind, "root")));
      channelId = required(attached).id;
      const stableLogicalKey = required(attached).logicalKey;
      expect(attached).toMatchObject({
        status: "pending",
        loopRevisionId: required(delivery).selectedRevisionId,
      });
      const [owner] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (origin === "loop-created") {
        expect(owner?.loopRevisionId).not.toBe(attached?.loopRevisionId);
        // The channel retains the revision that supplied its reply and closure policy.
        await profile();
      } else expect(owner?.loopRevisionId).toBeNull();
      let token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: `task_${String(s.taskNumber)}`,
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      async function mcp(name: string, args: JsonObject) {
        const response = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Authorization: `Bearer ${token}`,
              "mcp-protocol-version": "2024-11-05",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: name,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          }),
        );
        const body = z
          .object({
            result: z.object({
              isError: z.boolean().optional(),
              content: z.array(z.object({ text: z.string() })),
            }),
          })
          .parse(await response.json());
        expect(body.result.isError).not.toBe(true);
        return required(body.result.content[0]).text;
      }
      const inventory = await mcp("list_channels", {});
      expect(inventory.split("\n")).toHaveLength(1);
      expect(inventory.split("\t")[0]).toBe(channelId);
      expect(inventory).not.toContain("read-only");
      const text = "Reply on the newly attached channel";
      expect(await mcp("post_to_channel", { channel: channelId, text })).toBe("posted");
      const postedRoots = (
        await db
          .select()
          .from(integrationOutbox)
          .where(
            and(eq(integrationOutbox.taskId, s.taskId), eq(integrationOutbox.channelId, channelId)),
          )
      ).filter((row) => "text" in row.payload && row.payload.text === text);
      expect(postedRoots).toHaveLength(1);
      const root = required(postedRoots[0]);
      expect(root.op).toBe("create_root");
      expect(fixtureOutboundControls.calls).toHaveLength(0);
      const terminal = origin === "terminal-manual" || origin === "terminal-stop";
      if (terminal) await closeReplyOwner();
      const barrier = outboundBarrier();
      fixtureOutboundControls.dispatch = async () => {
        await barrier.wait();
        return {
          sent: true,
          providerMessageId: "confirmed-root",
          receipt: { coordinates: { conversation: "confirmed-root" } },
        };
      };
      const sending = dispatch();
      const observed = Promise.allSettled([sending]);
      await barrier.reached;
      const early = await db.transaction((tx) =>
        admitInboxOccurrence(
          tx,
          replyingChannel(providerId, "root", undefined, required(root.marker)),
        ),
      );
      const earlyId = required(early.deliveryId);
      try {
        expect(await previewReply(earlyId)).toMatchObject({ decision: "held" });
        await processIntegrationDelivery(db, earlyId);
        expect(await inboxDelivery(earlyId)).toMatchObject({ status: "held" });
      } finally {
        barrier.release();
        await observed;
      }
      await sending;
      await expectReplyOutcome(earlyId, origin !== "terminal-stop");
      if (origin === "terminal-manual") {
        expect((await resolveTaskState(db, s.taskId))?.cycle).toBe(2);
      }
      const outcome = await row(root.id);
      expect(outcome).toMatchObject({ status: "sent", lastErrorCode: null });
      expect(
        fixtureOutboundControls.calls.filter((op) => op.op === "create_root").map((op) => op.id),
      ).toEqual([root.id]);
      const [claim] = await db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.id, required(outcome.rootClaimId)));
      expect(claim).toMatchObject({
        taskId: s.taskId,
        channelId,
        loopRevisionId: required(delivery).selectedRevisionId,
        triggerProvider: providerId,
        triggerConnectionKey: key,
        followupRow: "replies",
        status: origin === "terminal-stop" ? "closed" : "open",
        acceptance: { pendingRootMarker: root.marker },
      });
      expect(claim?.key).toBe(outcome.providerMessageId);
      const [active] = await db.select().from(taskChannels).where(eq(taskChannels.id, channelId));
      expect(active).toMatchObject({
        status: "active",
        loopRevisionId: attached?.loopRevisionId,
      });
      const attachment = vi.spyOn(
        required(getIntegrationProvider(providerId).channelKinds?.root),
        "resolveDestination",
      );
      const confirmedReply = replyingChannel(
        providerId,
        "root",
        required(outcome.providerMessageId),
      );
      const confirmedAdmission = await db.transaction((tx) =>
        admitInboxOccurrence(tx, confirmedReply),
      );
      await expectReplyOutcome(required(confirmedAdmission.deliveryId), origin !== "terminal-stop");
      expect(attachment).not.toHaveBeenCalled();
      attachment.mockRestore();
      // Resolver occurrences also recognize the confirmed coordinates under the creation identity.
      const repeat = fixtureOccurrence(s.accountId, key, {
        provider: providerId,
        conversationKey: "confirmed-root",
        payload: { taskId: s.taskId },
      });
      repeat.envelope.provider = providerId;
      const repeated = await db.transaction((tx) => admitInboxOccurrence(tx, repeat));
      await processIntegrationDelivery(db, required(repeated.deliveryId));
      const roots = await db
        .select()
        .from(taskChannels)
        .where(and(eq(taskChannels.taskId, s.taskId), eq(taskChannels.provider, providerId)));
      expect(roots).toHaveLength(1);
      expect(roots[0]).toMatchObject({ id: channelId, logicalKey: stableLogicalKey });
      const [currentCoordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id));
      token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: `task_${String(s.taskNumber)}`,
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: required(currentCoordinator).executionGeneration,
        },
        getMcpJwtSecret(),
      );
      const listed = await mcp("list_channels", {});
      expect(listed.split("\n").map((line) => line.split("\t")[0])).toEqual([channelId]);
      expect(
        await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.channelId, channelId)),
      ).toHaveLength(1);
      await dispatch();
      expect(
        fixtureOutboundControls.calls.filter(
          (op) =>
            op.op === "status" &&
            "op" in op.payload &&
            op.payload.op === "status" &&
            op.payload.state === "needs_input" &&
            op.destination.coordinates.conversation === "confirmed-root",
        ),
      ).toHaveLength(0);
      const bot = replyingChannel(providerId, "root", required(outcome.providerMessageId));
      bot.envelope.actor = { ...bot.envelope.actor, isBot: true };
      const botAdmission = await db.transaction((tx) => admitInboxOccurrence(tx, bot));
      await expectReplyOutcome(required(botAdmission.deliveryId), false);
    },
  );
  it.each([
    "manual",
    "loop-created",
    "closed-manual",
    "closed-loop-created",
    "terminal-reopen",
    "terminal-stop",
    "terminal-expired",
  ] as const)(
    "routes existing-thread attachment replies with the frozen follow-up profile on a %s task",
    async (origin) => {
      await seedVerifiedGitCoordinator(db, s);
      const { loopRouter } = await import("@/server/trpc/routers/loop");
      if (origin === "loop-created" || origin === "closed-loop-created")
        await profile({ mode: "stop", ttlDays: 0 }, false);
      await installLegacyTaskStatusPreset(db, s.taskId, "running");
      const providerId = registerFollowupChannelProvider("plain", false);
      const api = loopRouter.createCaller(webhookContext());
      const loop = await api.create({
        projectId: s.projectId,
        name: "Existing thread followup",
        action: "follow_up",
        runAsUserId: s.userId,
        trigger: { provider: providerId, eventTypes: ["fresh"], authorityConfig: { id: key } },
        config: {
          ownerResolver: "fixture",
          messages: { fresh: "Followup {event.text}" },
          channelReplies: "Followup {event.text}",
          attachAsChannel: true,
          afterClose:
            origin === "terminal-stop"
              ? { mode: "stop", ttlDays: 0 }
              : { mode: "reopen", ttlDays: 1 },
        },
      });
      const incoming = fixtureOccurrence(s.accountId, key, {
        provider: providerId,
        conversationKey: "attached-thread",
        payload: { taskId: s.taskId },
      });
      incoming.envelope = { ...incoming.envelope, provider: providerId };
      const admission = await db.transaction((tx) => admitInboxOccurrence(tx, incoming));
      await processIntegrationDelivery(db, required(admission.deliveryId));
      const attachedDelivery = await inboxDelivery(required(admission.deliveryId));
      expect(attachedDelivery).toMatchObject({ decision: "followup", taskId: s.taskId });
      const [attached] = await db
        .select()
        .from(taskChannels)
        .where(
          and(
            eq(taskChannels.taskId, s.taskId),
            eq(taskChannels.kind, "plain"),
            eq(taskChannels.loopRevisionId, required(attachedDelivery.selectedRevisionId)),
          ),
        );
      expect(attached).toMatchObject({
        status: "active",
        loopRevisionId: attachedDelivery.selectedRevisionId,
      });
      const [claim] = await db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.channelId, required(attached).id));
      expect(claim).toMatchObject({
        loopRevisionId: attachedDelivery.selectedRevisionId,
        triggerProvider: providerId,
        triggerConnectionKey: key,
        acceptance: { eventTypes: ["reply"] },
      });
      if (origin === "manual") {
        const [owner] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        expect(owner?.loopRevisionId).toBeNull();
      }
      const closed = origin === "closed-manual" || origin === "closed-loop-created";
      if (closed)
        await db.transaction((tx) => closeTaskChannel(tx, required(attached).id, "human_closed"));
      const repeat = fixtureOccurrence(s.accountId, key, {
        provider: providerId,
        conversationKey: "attached-thread",
        payload: { taskId: s.taskId },
      });
      repeat.envelope = { ...repeat.envelope, provider: providerId, text: "Repeated attachment" };
      const reattachment = await db.transaction((tx) => admitInboxOccurrence(tx, repeat));
      const repeatId = required(reattachment.deliveryId);
      const repeatPreview = await previewReply(repeatId);
      await processIntegrationDelivery(db, repeatId);
      expect(await inboxDelivery(repeatId)).toMatchObject({
        decision: "followup",
        taskId: s.taskId,
        reason: repeatPreview.reason,
      });
      expect(repeatPreview.decision).toBe("followup");
      const repeatInputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.integrationDeliveryId, repeatId));
      const repeatMailbox = await db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.deliveryId, repeatId));
      expect([...repeatInputs, ...repeatMailbox]).toHaveLength(1);
      expect([...repeatInputs, ...repeatMailbox][0]?.payload).toContain("Repeated attachment");
      const channels = await db
        .select()
        .from(taskChannels)
        .where(and(eq(taskChannels.taskId, s.taskId), eq(taskChannels.provider, providerId)));
      expect(channels).toHaveLength(1);
      expect(channels[0]).toMatchObject({
        id: required(attached).id,
        logicalKey: required(attached).logicalKey,
        status: closed ? "closed" : "active",
      });
      const claims = await db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.channelId, required(attached).id));
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatchObject({
        id: required(claim).id,
        status: closed ? "closed" : "open",
      });
      await api.publish({
        name: "Updated existing thread followup",
        loopId: loop.id,
        action: "follow_up",
        runAsUserId: s.userId,
        trigger: { provider: providerId, eventTypes: ["fresh"], authorityConfig: { id: key } },
        config: {
          ownerResolver: "fixture",
          attachAsChannel: true,
          messages: { fresh: "Changed {event.text}" },
          channelReplies: "Changed {event.text}",
          afterClose: { mode: "stop", ttlDays: 0 },
        },
      });
      if (
        origin === "terminal-reopen" ||
        origin === "terminal-stop" ||
        origin === "terminal-expired"
      )
        await closeReplyOwner();
      const reply = replyingChannel(providerId, "plain", "attached-thread");
      const replyAdmission = await db.transaction((tx) => admitInboxOccurrence(tx, reply));
      if (origin === "terminal-expired") {
        const state = required(await resolveTaskState(db, s.taskId));
        await db
          .update(integrationInboxDeliveries)
          .set({ admittedAt: new Date(state.phaseChangedAt.getTime() + 2 * 86_400_000) })
          .where(eq(integrationInboxDeliveries.id, required(replyAdmission.deliveryId)));
      }
      await expectReplyOutcome(
        required(replyAdmission.deliveryId),
        !closed && origin !== "terminal-stop" && origin !== "terminal-expired",
      );
      if (closed) {
        await closeReplyOwner();
        const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        await reopenCompletedTaskForAgent(db, s.taskId, required(coordinator), {
          source: "user",
          userId: s.userId,
        });
        expect((await resolveTaskState(db, s.taskId))?.phase).not.toBe("closed");
        expect(
          await db
            .select()
            .from(taskSubscriptions)
            .where(eq(taskSubscriptions.channelId, required(attached).id)),
        ).toEqual(claims);
        expect(
          await db
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.id, required(attached).id)),
        ).toEqual(channels);
      }
      if (origin === "terminal-reopen")
        expect((await resolveTaskState(db, s.taskId))?.cycle).toBe(2);
      if (origin === "terminal-stop")
        expect((await resolveTaskState(db, s.taskId))?.phase).toBe("closed");
    },
  );
  it("installs a destination-connection claim and activates the same root channel", async () => {
    await profile();
    // The outbound destination connection is independent from the revision's trigger connection.
    key = randomUUID();
    await insertFixtureCredential(db, {
      id: key,
      projectId: s.projectId,
      label: "Other destination",
    });
    channelId = await channel("root");
    const op = await post();
    const [root] = await db
      .select()
      .from(integrationOutbox)
      .where(
        and(eq(integrationOutbox.channelId, channelId), eq(integrationOutbox.op, "create_root")),
      );
    expect(root).toBeDefined();
    expect(op.id).toBe(required(root).id);
    expect(op.dependsOnOpId).toBeNull();
    await dispatch();
    expect((await row(required(root).id)).status).toBe("sent");
    const [attached] = await db.select().from(taskChannels).where(eq(taskChannels.id, channelId));
    expect(attached).toMatchObject({ status: "active", id: channelId });
    const [claim] = await db
      .select()
      .from(taskSubscriptions)
      .where(eq(taskSubscriptions.channelId, channelId));
    expect(claim).toMatchObject({
      triggerProvider: "fixture-outbound",
      triggerConnectionKey: key,
      status: "open",
    });
    expect(required(claim).acceptance.pendingRootMarker).toBe(required(root).marker);
  });

  it("uses the first post as the sole root and retains caller-key replays across confirmation", async () => {
    await profile();
    channelId = await channel("root");
    const first = await post("first message", "first-root");
    expect(first).toMatchObject({
      op: "create_root",
      idempotencyKey: "first-root",
      payload: { op: "create_root", text: "first message" },
      rootGeneration: 0,
      dependsOnOpId: null,
    });
    expect(
      await db.select().from(integrationOutbox).where(eq(integrationOutbox.channelId, channelId)),
    ).toHaveLength(1);
    expect((await post("replayed message", "first-root")).id).toBe(first.id);
    const second = await post("second message", "second-root");
    expect(second).toMatchObject({ op: "post", dependsOnOpId: first.id, rootGeneration: 0 });
    const rootClaims = await createIntegrationOutboxDispatchJob(db).claim(db, { limit: 32 });
    const job = createIntegrationOutboxDispatchJob(db);
    await job.run(required(rootClaims.find((op) => op.id === first.id)));
    await job.run(required(rootClaims.find((op) => op.id === second.id)));
    expect(fixtureOutboundControls.calls.map((op) => op.payload)).toEqual([
      { op: "create_root", text: "first message" },
      { op: "post", text: "second message" },
    ]);
    expect((await post("replay after activation", "first-root")).id).toBe(first.id);
    expect(
      await db.select().from(integrationOutbox).where(eq(integrationOutbox.channelId, channelId)),
    ).toHaveLength(2);
  });
  it.each(["update", "callback"] as const)(
    "carries an initial non-lifecycle %s text operation in the root",
    async (op) => {
      channelId = await channel("root");
      const input = {
        subject: { taskId: s.taskId, channelId },
        op,
        payload:
          op === "update"
            ? { op, providerMessageId: "provider-message", text: "initial text" }
            : { op, text: "initial text" },
        actor: { kind: "system" as const },
        idempotencyKey: `first-${op}`,
      };
      vi.mocked(dueWorkPoke.wakeDueWorkJobs).mockClear();
      const first = await db.transaction((tx) => enqueueOutboxOp(tx, input));
      expect(dueWorkPoke.wakeDueWorkJobs).toHaveBeenCalledWith(["integration-outbox-dispatch"]);
      expect(first).toMatchObject({
        op: "create_root",
        payload: { op: "create_root", text: "initial text" },
      });
      expect((await db.transaction((tx) => enqueueOutboxOp(tx, input))).id).toBe(first.id);
      expect(
        await db.select().from(integrationOutbox).where(eq(integrationOutbox.channelId, channelId)),
      ).toHaveLength(1);
    },
  );
  it("retains lifecycle state and sequencing behind a generation's root", async () => {
    channelId = await channel("root");
    const notice = await lifecycle("started", "root-lifecycle");
    const lifecycleRoot = required(
      (
        await db
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.channelId, channelId),
              eq(integrationOutbox.op, "create_root"),
            ),
          )
      )[0],
    );
    expect(lifecycleRoot.idempotencyKey).toBe(`root:${channelId}:0`);
    expect(notice).toMatchObject({
      op: "status",
      dependsOnOpId: lifecycleRoot.id,
      lifecycleSeq: 1,
    });
    expect((await lifecycle("started", "root-lifecycle")).id).toBe(notice.id);
    expect((await post("after bootstrap", "root-post-after-lifecycle")).dependsOnOpId).toBe(
      lifecycleRoot.id,
    );
  });
  it("retains the first upload's artifact behind its root", async () => {
    const uploadChannel = await channel("root");
    const upload = await db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: s.taskId, channelId: uploadChannel },
        op: "upload",
        payload: { op: "upload", ref: "unc://unc/artifact/example", text: "file caption" },
        actor: { kind: "system" },
        idempotencyKey: "root-upload",
      }),
    );
    const uploadRoot = required(
      (
        await db
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.channelId, uploadChannel),
              eq(integrationOutbox.op, "create_root"),
            ),
          )
      )[0],
    );
    expect(upload).toMatchObject({
      op: "upload",
      dependsOnOpId: uploadRoot.id,
      payload: { op: "upload", ref: "unc://unc/artifact/example", text: "file caption" },
    });
  });
  it("keeps a dismissed first-post key mapped to its old root and creates a fresh generation for a fresh post", async () => {
    await profile();
    channelId = await channel("root");
    const first = await post("abandoned first", "dismissed-first-root");
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    await db.transaction(async (tx) => {
      await dismissOutboxRoot(tx, first);
    });
    expect((await post("old retry", "dismissed-first-root")).id).toBe(first.id);
    const fresh = await post("fresh root", "fresh-first-root");
    expect(fresh).toMatchObject({
      op: "create_root",
      rootGeneration: 1,
      idempotencyKey: "fresh-first-root",
      payload: { op: "create_root", text: "fresh root" },
    });
    expect(fresh.id).not.toBe(first.id);
    const next = await post("fresh reply", "fresh-reply");
    expect(next.dependsOnOpId).toBe(fresh.id);
  });
  it("applies terminal closure to a root claim installed after close", async () => {
    await profile({ mode: "reopen", ttlDays: 2 });
    channelId = await channel("root");
    await db
      .update(taskStates)
      .set({
        outcome: "success",
        phase: "closed",
        closureCause: "user",
        finishedAt: new Date(),
      })
      .where(eq(taskStates.taskId, s.taskId));
    await post();
    await dispatch();
    const [claim] = await db
      .select()
      .from(taskSubscriptions)
      .where(eq(taskSubscriptions.channelId, channelId));
    expect(claim).toMatchObject({ status: "reopenable", closureReason: "success" });
    expect(required(claim).closedAt).not.toBeNull();
  });
  it("dismisses a root generation atomically and rejects stale dismissal", async () => {
    await profile();
    channelId = await channel("root");
    await post();
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    const [root] = await db
      .select()
      .from(integrationOutbox)
      .where(
        and(eq(integrationOutbox.channelId, channelId), eq(integrationOutbox.op, "create_root")),
      );
    const dismiss = () =>
      db.transaction(async (tx) => {
        await dismissOutboxRoot(tx, required(root));
      });
    await dismiss();
    await expect(dismiss()).resolves.toBeUndefined();
    expect(
      required((await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0])
        .rootGeneration,
    ).toBe(1);
    expect((await row(required(root).id)).resolution).toBe("dismissed");
  });
  it("settles known sends after destination revocation and preserves fixed refusal codes", async () => {
    const op = await post();
    fixtureOutboundControls.dispatch = () => {
      fixtureOutboundControls.revoked = true;
      return Promise.resolve({ sent: true, providerMessageId: "delivered" });
    };
    await dispatch();
    expect(await row(op.id)).toMatchObject({ status: "sent", providerMessageId: "delivered" });
    fixtureOutboundControls.revoked = false;
    const refused = await post();
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({ rejected: true, code: "ssrf_refused" });
    await dispatch();
    expect(await row(refused.id)).toMatchObject({
      status: "failed",
      lastErrorCode: "ssrf_refused",
    });
  });
  it("keeps an in-flight root channel closed while recording and confirming its receipt", async () => {
    await profile();
    channelId = await channel("root");
    await post();
    const root = required(
      (
        await db
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.channelId, channelId),
              eq(integrationOutbox.op, "create_root"),
            ),
          )
      )[0],
    );
    const barrier = outboundBarrier();
    fixtureOutboundControls.dispatch = async () => {
      await barrier.wait();
      return {
        sent: true,
        providerMessageId: "root",
        receipt: { coordinates: { connectionKey: key, conversation: "root" } },
      };
    };
    const job = createIntegrationOutboxDispatchJob(db);
    const claims = await job.claim(db, { limit: 32 });
    const running = job.run(required(claims.find((op) => op.id === root.id)));
    await barrier.reached;
    await db.transaction((tx) => closeTaskChannel(tx, channelId, "human_closed"));
    barrier.release();
    await running;
    expect((await row(root.id)).status).toBe("sent");
    expect(
      required((await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0])
        .status,
    ).toBe("closed");
    expect(
      required(
        (
          await db
            .select()
            .from(taskSubscriptions)
            .where(eq(taskSubscriptions.channelId, channelId))
        )[0],
      ),
    ).toMatchObject({ status: "closed", closureReason: "human_closed" });
    const { installPendingRootClaim } = await import("@/server/integrations/routing/pending-root");
    const [owner] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    await expect(
      db.transaction((tx) =>
        installPendingRootClaim(tx, required(owner), {
          connection: { accountId: s.accountId, provider: "fixture-outbound", connectionKey: key },
          marker: randomUUID(),
          channelId,
          eventTypes: ["reply"],
        }),
      ),
    ).rejects.toThrow("channel_closed");
  });
  it("settles a supersession notice as not applicable when the provider has no renderer", async () => {
    await profile();
    const old = channelId;
    const successor = await channel("root");
    await db
      .update(taskChannels)
      .set({ privacy: "private", ownerUserId: s.userId })
      .where(inArray(taskChannels.id, [old, successor]));
    const root = await post("successor root", randomUUID(), successor);
    await dispatch();
    expect((await row(root.id)).status).toBe("sent");
    await db.transaction((tx) => closeTaskChannel(tx, old, "superseded", successor));
    const notice = required(
      (await db.select().from(integrationOutbox)).find((op) => op.op === "closure_notice"),
    );
    await dispatch();
    expect(await row(notice.id)).toMatchObject({
      status: "sent",
      receipt: { providerReceipt: { notApplicable: true } },
    });
    expect(fixtureOutboundControls.calls.some((op) => op.op === "closure_notice")).toBe(false);
  });
  it("ignores a late result whose dispatch token expired", async () => {
    const op = await post();
    const barrier = outboundBarrier();
    fixtureOutboundControls.dispatch = async () => {
      await barrier.wait();
      return { sent: true, providerMessageId: "late" };
    };
    const job = createIntegrationOutboxDispatchJob(db);
    const claim = required((await job.claim(db, { limit: 1 }))[0]);
    const running = job.run(claim);
    await barrier.reached;
    await db
      .update(integrationOutbox)
      .set({ claimExpiresAt: new Date(0) })
      .where(eq(integrationOutbox.id, op.id));
    await job.claim(db, { limit: 1 });
    barrier.release();
    await running;
    expect(await row(op.id)).toMatchObject({ status: "unconfirmed", providerMessageId: null });
  });
  it("sends only the newest pending status and converges from the latest lane state", async () => {
    channelId = await channel("in_place");
    const first = await lifecycle("started");
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    const convergence = required(
      (
        await db
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.channelId, channelId),
              eq(integrationOutbox.laneRole, "converge"),
              eq(integrationOutbox.status, "pending"),
            ),
          )
      )[0],
    );
    expect(convergence.lifecycleSeq).toBeNull();
    expect(convergence.payload).toEqual({ converge: true });
    const old = await lifecycle("started");
    const newest = await lifecycle("reopened");
    delete fixtureOutboundControls.dispatch;
    await dispatch();
    expect((await row(old.id)).status).toBe("superseded");
    expect((await row(newest.id)).status).toBe("sent");
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0) })
      .where(eq(integrationOutbox.id, convergence.id));
    await db
      .update(taskChannels)
      .set({ statusPresentation: { scope: "stale", reactions: { "1.1": "eyes" } } })
      .where(eq(taskChannels.id, channelId));
    await dispatch();
    expect(fixtureOutboundControls.applications).toEqual([
      { payload: newest.payload, seq: newest.lifecycleSeq },
    ]);
    expect((await row(first.id)).status).toBe("unconfirmed");
    // The repair consumed itself with the confirmed presentation, once.
    expect(await row(convergence.id)).toMatchObject({
      status: "sent",
      payload: { converge: true, trustPresentation: true },
    });
    const [repaired] = await db.select().from(taskChannels).where(eq(taskChannels.id, channelId));
    expect(repaired?.statusPresentation).toBeNull();
  });
  it("releases a claimed keepalive whose not-before a coalesced repair moved", async () => {
    channelId = await channel("in_place");
    const status = await lifecycle("started");
    const [keepalive] = await db
      .insert(integrationOutbox)
      .values({
        accountId: status.accountId,
        projectId: status.projectId,
        taskId: status.taskId,
        channelId,
        destination: status.destination,
        accessRevision: status.accessRevision,
        bindingRevision: status.bindingRevision,
        op: "status",
        payload: { converge: true, trustPresentation: true },
        actor: { kind: "system" },
        idempotencyKey: `converge:${channelId}:${randomUUID()}`,
        laneRole: "converge",
        dueAt: new Date(0),
      })
      .returning();
    if (!keepalive) throw new Error("keepalive missing");
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    const job = createIntegrationOutboxDispatchJob(db);
    const claims = await job.claim(db, { limit: 32 });
    const claimedStatus = required(claims.find((claim) => claim.id === status.id));
    const claimedKeepalive = required(claims.find((claim) => claim.id === keepalive.id));
    await job.run(claimedStatus);
    expect((await row(status.id)).status).toBe("unconfirmed");
    const moved = await row(keepalive.id);
    expect(moved.payload).toEqual({ converge: true });
    const notBefore = required(moved.dueAt).getTime();
    expect(notBefore).toBeGreaterThan(Date.now());
    await job.run(claimedKeepalive);
    expect(await row(keepalive.id)).toMatchObject({
      status: "pending",
      claimToken: null,
      payload: { converge: true },
    });
    expect(required((await row(keepalive.id)).dueAt).getTime()).toBe(notBefore);
    expect(fixtureOutboundControls.applications).toEqual([]);
  });
  it("keeps lifecycle departure ahead of composer keepalive and does not rearm", async () => {
    channelId = await channel("in_place");
    const origin = required(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0],
    );
    await db
      .update(tasks)
      .set({ integrationOriginChannelKey: origin.logicalKey })
      .where(eq(tasks.id, s.taskId));
    await db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, s.taskId));
    await db.update(agents).set({ state: "working" }).where(eq(agents.taskId, s.taskId));
    await db
      .update(taskChannels)
      .set({ privacy: "private", ownerUserId: s.userId })
      .where(eq(taskChannels.id, channelId));
    await db.transaction((tx) =>
      enqueueLifecycleOutboxOp(tx, {
        subject: { taskId: s.taskId, channelId },
        op: "status",
        actor: { kind: "system" },
        idempotencyKey: "composer-demand",
        payload: {
          op: "status",
          state: "started",
          text: "",
          snapshot: {
            phase: "execute",
            outcome: null,
            activity: "working",
            messageText: null,
            targets: [],
            composer: {
              text: "is checking the result",
              ownerUserId: s.userId,
              rootGeneration: 0,
              expiresAt: new Date(Date.now() + 120000).toISOString(),
            },
          },
        },
      }),
    );
    await dispatch();
    const convergence = required(
      (await db.select().from(integrationOutbox)).find(
        (op) => op.channelId === channelId && op.laneRole === "converge",
      ),
    );
    expect(convergence.payload).toEqual({ converge: true, trustPresentation: true });
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0) })
      .where(eq(integrationOutbox.id, convergence.id));
    await db.update(taskStates).set({ phase: "assess" }).where(eq(taskStates.taskId, s.taskId));
    const latest = await lifecycle("reopened");
    await dispatch();
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0), retryAfter: null })
      .where(eq(integrationOutbox.id, convergence.id));
    await dispatch();
    expect((await row(latest.id)).status).toBe("sent");
    expect(fixtureOutboundControls.applications.at(-1)).toMatchObject({
      payload: { snapshot: { phase: "assess", composer: null } },
      seq: latest.lifecycleSeq,
    });
    expect(
      (await db.select().from(integrationOutbox)).filter(
        (op) => op.channelId === channelId && op.laneRole === "converge" && op.status === "pending",
      ),
    ).toEqual([]);
  });
  it("keeps a pending repair unmarked when a composer keepalive coalesces into it", async () => {
    channelId = await channel("in_place");
    await db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, s.taskId));
    await db.update(agents).set({ state: "working" }).where(eq(agents.taskId, s.taskId));
    await db
      .update(taskChannels)
      .set({ privacy: "private", ownerUserId: s.userId })
      .where(eq(taskChannels.id, channelId));
    const composerStatus = (idempotencyKey: string) =>
      db.transaction((tx) =>
        enqueueLifecycleOutboxOp(tx, {
          subject: { taskId: s.taskId, channelId },
          op: "status",
          actor: { kind: "system" },
          idempotencyKey,
          payload: {
            op: "status",
            state: "started",
            text: "",
            snapshot: {
              phase: "execute",
              outcome: null,
              activity: "working",
              messageText: null,
              targets: [],
              composer: {
                text: "is checking the result",
                ownerUserId: s.userId,
                rootGeneration: 0,
                expiresAt: new Date(Date.now() + 120000).toISOString(),
              },
            },
          },
        }),
      );
    await composerStatus("composer-ambiguous");
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    delete fixtureOutboundControls.dispatch;
    const sent = await composerStatus("composer-sent");
    await dispatch();
    expect((await row(sent.id)).status).toBe("sent");
    const pending = (await db.select().from(integrationOutbox)).filter(
      (op) => op.channelId === channelId && op.laneRole === "converge" && op.status === "pending",
    );
    expect(pending.map((op) => op.payload)).toEqual([{ converge: true }]);
  });
  it("settles a legacy exhausted retry before preparation or send", async () => {
    const op = await post();
    await db
      .update(integrationOutbox)
      .set({ attempts: 1, retryFirstFailedAt: new Date(Date.now() - 2 * 86400000) })
      .where(eq(integrationOutbox.id, op.id));
    await dispatch();
    expect(fixtureOutboundControls.calls).toHaveLength(0);
    expect(await row(op.id)).toMatchObject({
      status: "failed",
      dueAt: null,
      lastErrorCode: "retry_exhausted",
      attempts: 1,
    });
  });
  it("leaves typed runtime waits uncharged on the episode clock without adapter-specific flags", async () => {
    const op = await post();
    const admission = await externalCauseGate(db, {
      accountId: s.accountId,
      system: "slack",
      scopeKey: "integration:fixture",
      workKind: "slack_outbox:chat.postMessage",
      credentialKey: "integration:fixture",
    });
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({
        not_sent: true,
        retryable: true,
        external: externalFailureReport(admission, new RuntimeRequiredError()),
      });
    await dispatch();
    const waiting = await row(op.id);
    expect(waiting).toMatchObject({ status: "pending", attempts: 0, retryAfter: waiting.dueAt });
    expect(waiting.dueAt).toEqual(new Date(required(waiting.retryFirstFailedAt).getTime() + 5000));
    expect(await dispatch()).toEqual([]);
  });
  it("consumes typed external failure outcomes without replaying a blocked send", async () => {
    const op = await post();
    const admission = await externalCauseGate(db, {
      accountId: s.accountId,
      system: "slack",
      scopeKey: "integration:fixture",
      workKind: "slack_outbox:chat.postMessage",
      credentialKey: "integration:fixture",
    });
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({
        not_sent: true,
        retryable: true,
        external: externalFailureReport(admission, new GitProviderError("", 403, "forbidden")),
      });
    await dispatch();
    expect(await row(op.id)).toMatchObject({
      status: "failed",
      dueAt: null,
      lastErrorCode: "external_cause_blocked",
    });
    expect(await dispatch()).toEqual([]);
  });
  it("caps proven retries and honors rate-limit not-before", async () => {
    const op = await post();
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({ rate_limited: true, retryAfterMs: 60000 });
    await dispatch();
    const limited = await row(op.id);
    expect(limited.retryAfter).not.toBeNull();
    expect(limited.retryAfter?.getTime()).toBeGreaterThan(Date.now() + 50000);
    expect(await dispatch()).toHaveLength(0);
    fixtureOutboundControls.dispatch = () => Promise.resolve({ not_sent: true, retryable: true });
    for (let attempt = 1; attempt < 8; attempt++) {
      await db
        .update(integrationOutbox)
        .set({ dueAt: new Date(0), retryAfter: null })
        .where(eq(integrationOutbox.id, op.id));
      await dispatch();
    }
    expect(await row(op.id)).toMatchObject({
      status: "failed",
      lastErrorCode: "retry_exhausted",
      attempts: 8,
    });
  });
  it.each([false, true])(
    "honors provider-neutral reconciliation not-before for an ambiguous send, expired lease=%s",
    async (expired) => {
      const op = await post();
      const handler = required(
        getIntegrationProvider("fixture-outbound").channelKinds?.plain?.outbound?.reconcile,
      );
      const boundary = new Date(Date.now() + 50_000);
      const original = handler.notBefore?.bind(handler);
      handler.notBefore = () => boundary;
      try {
        if (expired)
          await db
            .update(integrationOutbox)
            .set({
              status: "sending",
              claimToken: randomUUID(),
              claimExpiresAt: new Date(0),
            })
            .where(eq(integrationOutbox.id, op.id));
        fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
        await dispatch();
        expect(await row(op.id)).toMatchObject({ status: "unconfirmed", reconcileDueAt: boundary });
        expect(await createIntegrationOutboxReconcileJob(db).claim(db, { limit: 1 })).toEqual([]);
        expect(fixtureOutboundControls.calls).toHaveLength(expired ? 0 : 1);
      } finally {
        if (original) handler.notBefore = original;
        else delete handler.notBefore;
      }
    },
  );
  it.each(["provider_rejected", "secret-provider-detail"])(
    "terminally settles a rejected reconcile with a safe visible code: %s",
    async (code) => {
      const op = await post();
      fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
      await dispatch();
      fixtureOutboundControls.reconcile = () => Promise.resolve({ rejected: true, code });
      const job = createIntegrationOutboxReconcileJob(db);
      await job.run(required((await job.claim(db, { limit: 1 }))[0]));
      expect(await row(op.id)).toMatchObject({
        status: "failed",
        lastErrorCode: "provider_rejected",
        reconcileLastErrorCode: "provider_rejected",
        reconcileDueAt: null,
        reconcileRetryAfter: null,
        reconcileClaimToken: null,
        reconcileClaimExpiresAt: null,
      });
      expect(await job.claim(db, { limit: 1 })).toEqual([]);
      await dispatch();
      expect(fixtureOutboundControls.calls).toHaveLength(1);
    },
  );
  it("retains the adapter's rejected reconcile code separately from a unit disposition", async () => {
    const op = await post();
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    const admission = await externalCauseGate(db, {
      accountId: s.accountId,
      system: "slack",
      scopeKey: "integration:fixture",
      credentialKey: "slack:fixture",
      workKind: "slack_outbox:conversations.replies",
    });
    fixtureOutboundControls.reconcile = () =>
      Promise.resolve({
        rejected: true,
        code: "provider_rejected",
        external: externalFailureReport(admission, new GitProviderError("private", 422, "invalid")),
      });
    const job = createIntegrationOutboxReconcileJob(db);
    await job.run(required((await job.claim(db, { limit: 1 }))[0]));
    expect(await row(op.id)).toMatchObject({
      status: "unconfirmed",
      reconcileLastErrorCode: "provider_rejected",
      reconcileDueAt: null,
    });
    expect(await job.claim(db, { limit: 1 })).toEqual([]);
  });

  it("keeps deferred reconciliation scheduled beyond the attempt budget without spending a provider read", async () => {
    const op = await post();
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    const boundary = Date.now() + 50_000;
    fixtureOutboundControls.reconcile = () =>
      Promise.resolve({ deferred: true, retryAt: boundary });
    await db
      .update(integrationOutbox)
      .set({ reconcileAttempts: 7 })
      .where(eq(integrationOutbox.id, op.id));
    const job = createIntegrationOutboxReconcileJob(db);
    for (let attempt = 0; attempt < 9; attempt++) {
      await db
        .update(integrationOutbox)
        .set({ reconcileDueAt: new Date(0), reconcileRetryAfter: null })
        .where(eq(integrationOutbox.id, op.id));
      const claim = required((await job.claim(db, { limit: 1 }))[0]);
      await job.run(claim);
      expect(await row(op.id)).toMatchObject({
        status: "unconfirmed",
        reconcileAttempts: 7,
        reconcileDueAt: new Date(boundary),
        reconcileRetryAfter: new Date(boundary),
        reconcileClaimToken: null,
        reconcileClaimExpiresAt: null,
      });
    }
    expect(fixtureOutboundControls.calls).toHaveLength(1);
  });
  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 1e100])(
    "clamps a malformed deferred reconciliation timestamp %s to a finite future due time",
    async (retryAt) => {
      const op = await post();
      fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
      await dispatch();
      fixtureOutboundControls.reconcile = () => Promise.resolve({ deferred: true, retryAt });
      const job = createIntegrationOutboxReconcileJob(db);
      const before = Date.now();
      await job.run(required((await job.claim(db, { limit: 1 }))[0]));
      const result = await row(op.id);
      expect(result.reconcileDueAt?.getTime()).toBeGreaterThan(before);
      expect(result.reconcileDueAt?.getTime()).toBeLessThanOrEqual(Date.now() + 86_400_000);
      expect(result).toMatchObject({ status: "unconfirmed", reconcileAttempts: 0 });
      expect(await job.claim(db, { limit: 1 })).toEqual([]);
    },
  );
  it("uses independent reconcile retries and never automatically reposts not-found outcomes", async () => {
    const op = await post();
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    const job = createIntegrationOutboxReconcileJob(db);
    for (const claim of await job.claim(db, { limit: 1 })) await job.run(claim);
    const result = await row(op.id);
    expect(result).toMatchObject({
      status: "unconfirmed",
      attempts: 1,
      reconcileAttempts: 1,
      reconcileLastErrorCode: "not_found",
      reconcileDueAt: null,
    });
    expect(fixtureOutboundControls.calls).toHaveLength(1);
  });
  it("enqueues delivery-subject sends only with a project in the inbox account", async () => {
    const admission = await db.transaction((tx) =>
      admitInboxOccurrence(tx, fixtureOccurrence(s.accountId, key)),
    );
    const deliveryId = admission.deliveryId;
    expect(deliveryId).toBeTruthy();
    const destination = {
      provider: "fixture-outbound",
      kind: "plain",
      connection: { accountId: s.accountId, provider: "fixture-outbound", connectionKey: key },
      coordinates: { connectionKey: key, conversation: "plain" },
      logicalKey: "pre-task",
    };
    const enqueue = (projectId?: string) =>
      db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject: { deliveryId: required(deliveryId), projectId, destination },
          op: "post",
          payload: { op: "post", text: "chooser" },
          actor: { kind: "system" },
          idempotencyKey: "pretask",
        }),
      );
    await expect(enqueue()).rejects.toMatchObject({ code: "destination_unauthorized" });
    const op = await enqueue(s.projectId);
    expect(op.taskId).toBeNull();
    expect(op.channelId).toBeNull();
    await dispatch();
    expect((await row(op.id)).status).toBe("sent");
  });
  it("resolves pre-task destinations and freezes both revision fences for dispatch", async () => {
    const admission = await db.transaction((tx) =>
      admitInboxOccurrence(tx, fixtureOccurrence(s.accountId, key)),
    );
    const kind = required(getIntegrationProvider("fixture-outbound").channelKinds?.plain);
    const resolver = vi.spyOn(kind, "resolveDestination").mockResolvedValue({
      privacy: "public",
      ownerUserId: null,
      accessRevision: 42,
      bindingRevision: 17,
    });
    const recheck = vi
      .spyOn(required(kind.outbound), "recheckDestination")
      .mockImplementation((_tx, input) =>
        Promise.resolve(
          input.subject === "pre_task" &&
            input.accessRevision === 42 &&
            input.bindingRevision === 17
            ? { ok: true }
            : { refused: "destination_revoked" },
        ),
      );
    try {
      const destination = {
        provider: "fixture-outbound",
        kind: "plain",
        connection: { accountId: s.accountId, provider: "fixture-outbound", connectionKey: key },
        coordinates: { connectionKey: key, conversation: "plain" },
        logicalKey: "pre-task-revisions",
      };
      const enqueue = () =>
        db.transaction((tx) =>
          enqueueOutboxOp(tx, {
            subject: {
              deliveryId: required(admission.deliveryId),
              projectId: s.projectId,
              destination,
            },
            op: "post",
            payload: { op: "post", text: "chooser" },
            actor: { kind: "system" },
            idempotencyKey: "pretask-revisions",
          }),
        );
      const op = await enqueue();
      expect(op).toMatchObject({ accessRevision: 42, bindingRevision: 17 });
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(resolver.mock.calls[0]?.[1]).toMatchObject({
        accountId: s.accountId,
        projectId: s.projectId,
        channel: {
          provider: destination.provider,
          kind: destination.kind,
          destination: destination.coordinates,
        },
      });
      resolver.mockResolvedValue({ refused: "destination_access_revoked" });
      expect((await enqueue()).id).toBe(op.id);
      expect(resolver).toHaveBeenCalledTimes(1);
      await dispatch();
      expect((await row(op.id)).status).toBe("sent");
    } finally {
      resolver.mockRestore();
      recheck.mockRestore();
    }
  });
  it.each(["refused", "invalid_revision", "connection_mismatch"])(
    "rejects an unauthorized pre-task destination (%s)",
    async (reason) => {
      const admission = await db.transaction((tx) =>
        admitInboxOccurrence(tx, fixtureOccurrence(s.accountId, key)),
      );
      const kind = required(getIntegrationProvider("fixture-outbound").channelKinds?.plain);
      const resolver = vi
        .spyOn(kind, "resolveDestination")
        .mockResolvedValue(
          reason === "refused"
            ? { refused: "destination_access_revoked" }
            : { privacy: "public", ownerUserId: null, accessRevision: 1.5, bindingRevision: 17 },
        );
      try {
        await expect(
          db.transaction((tx) =>
            enqueueOutboxOp(tx, {
              subject: {
                deliveryId: required(admission.deliveryId),
                projectId: s.projectId,
                destination: {
                  provider: "fixture-outbound",
                  kind: "plain",
                  connection: {
                    accountId: s.accountId,
                    provider: "fixture-outbound",
                    connectionKey: key,
                  },
                  coordinates: {
                    connectionKey: reason === "connection_mismatch" ? randomUUID() : key,
                    conversation: "plain",
                  },
                  logicalKey: "pre-task-refused",
                },
              },
              op: "post",
              payload: { op: "post", text: "chooser" },
              actor: { kind: "system" },
              idempotencyKey: "pretask-refused",
            }),
          ),
        ).rejects.toMatchObject({ code: "destination_unauthorized" });
        expect(await db.select().from(integrationOutbox)).toHaveLength(0);
        expect(fixtureOutboundControls.calls).toHaveLength(0);
        expect(resolver).toHaveBeenCalledTimes(reason === "connection_mismatch" ? 0 : 1);
      } finally {
        resolver.mockRestore();
      }
    },
  );
  it.each(["failed", "unconfirmed"] as const)(
    "lets members read %s operations but forbids every repair without mutation",
    async (status) => {
      await profile();
      const revision = required((await db.select().from(projectLoopRevisions))[0]);
      const op = await post("member-visible summary only");
      fixtureOutboundControls.dispatch = () =>
        Promise.resolve(
          status === "failed" ? { rejected: true, code: "provider_rejected" } : { ambiguous: true },
        );
      await dispatch();
      const before = await row(op.id);
      expect(before.status).toBe(status);
      const api = caller();
      const adminTaskList = await listLoopOperations(db, api, { taskId: s.taskId });
      const adminLoopList = await api.listForLoop({ loopId: revision.loopId });
      expect(adminTaskList).toEqual([
        expect.objectContaining({
          id: op.id,
          actions: {
            retry: status === "failed",
            checkIfSent: status === "unconfirmed",
            resend: status === "unconfirmed",
            dismiss: true,
          },
        }),
      ]);
      expect(adminLoopList).toEqual(adminTaskList);
      await db.update(members).set({ role: "member" }).where(eq(members.id, s.membershipId));
      expect(await api.listForLoop({ loopId: revision.loopId })).toEqual(adminLoopList);
      expect(adminTaskList[0]).not.toHaveProperty("payload");
      expect(JSON.stringify(adminTaskList)).not.toContain("member-visible summary only");
      const dispatchCalls = fixtureOutboundControls.calls.length;
      for (const repair of ["retry", "checkIfSent", "resend", "dismiss"] as const) {
        await expect(api[repair]({ opId: op.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await row(op.id)).toEqual(before);
      }
      expect(fixtureOutboundControls.calls).toHaveLength(dispatchCalls);
    },
  );
  it("repairs failed and unconfirmed operations without exposing payloads", async () => {
    const op = await post("private payload", "repair");
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({ rejected: true, code: "provider_rejected" });
    await dispatch();
    const api = caller();
    const listed = await listLoopOperations(db, api, { taskId: s.taskId });
    expect(JSON.stringify(listed)).not.toContain("private payload");
    expect(listed[0]).not.toHaveProperty("payload");
    await api.retry({ opId: op.id });
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    await api.checkIfSent({ opId: op.id });
    expect((await row(op.id)).reconcileDueAt).not.toBeNull();
    await api.resend({ opId: op.id });
    expect(await row(op.id)).toMatchObject({
      id: op.id,
      idempotencyKey: "repair",
      resendCount: 1,
      status: "pending",
      resolution: "resent",
    });
    await dispatch();
    expect((await row(op.id)).status).toBe("unconfirmed");
    await api.dismiss({ opId: op.id });
    expect((await row(op.id)).resolution).toBe("dismissed");
  });
  it.each(["plain", "root"] as const)(
    "dismisses an unconfirmed %s operation after destination revocation while send repairs stay gated",
    async (kind) => {
      if (kind === "root") {
        await profile();
        channelId = await channel("root");
      }
      const op = await post();
      fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
      await dispatch();
      await db
        .update(fixtureCredentials)
        .set({ deletedAt: new Date() })
        .where(eq(fixtureCredentials.id, key));
      await expect(caller().checkIfSent({ opId: op.id })).rejects.toThrow();
      await expect(caller().resend({ opId: op.id })).rejects.toThrow();
      await caller().dismiss({ opId: op.id });
      expect(await row(op.id)).toMatchObject({ resolution: "dismissed", reconcileDueAt: null });
      if (kind === "root")
        expect(
          (
            await db
              .select()
              .from(taskSubscriptions)
              .where(eq(taskSubscriptions.channelId, channelId))
          ).map((claim) => claim.closureReason),
        ).toEqual(["root_dismissed"]);
    },
  );
  it("compacts durable receipts and prunes only resolved old payloads", async () => {
    const old = await post("old payload");
    await dispatch();
    const status = await lifecycle("started");
    await dispatch();
    const unresolved = await post("repair me");
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    const cutoff = new Date(Date.now() - 31 * 86400000);
    await db.update(integrationOutbox).set({ updatedAt: cutoff, sentAt: cutoff });
    await pruneIntegrationOutbox(db);
    expect(
      await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, old.id)),
    ).toHaveLength(0);
    expect(await row(status.id)).toMatchObject({ payload: { compacted: true }, actor: null });
    expect((await row(unresolved.id)).payload).toEqual({ op: "post", text: "repair me" });
  });
  it("does not install a root claim when the claimed channel closes before prepare", async () => {
    await profile();
    channelId = await channel("root");
    await post();
    const job = createIntegrationOutboxDispatchJob(db);
    const claims = await job.claim(db, { limit: 32 });
    await db.transaction((tx) => closeTaskChannel(tx, channelId, "closed"));
    for (const claim of claims) await job.run(claim);
    expect(
      await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.channelId, channelId)),
    ).toHaveLength(0);
    expect(fixtureOutboundControls.calls).toHaveLength(0);
  });
  it("wakes the next lane transition immediately after the in-flight send settles", async () => {
    const first = await lifecycle("started");
    const barrier = outboundBarrier();
    fixtureOutboundControls.dispatch = async (op) => {
      if (op.id === first.id) await barrier.wait();
      return { sent: true };
    };
    const job = createIntegrationOutboxDispatchJob(db);
    const older = required((await job.claim(db, { limit: 1 }))[0]);
    const running = job.run(older);
    await barrier.reached;
    const next = await lifecycle("reopened");
    const newer = required((await job.claim(db, { limit: 1 }))[0]);
    await job.run(newer);
    expect((await row(next.id)).status).toBe("pending");
    barrier.release();
    await running;
    const ready = await job.claim(db, { limit: 1 });
    expect(ready.map((op) => op.id)).toEqual([next.id]);
    await job.run(required(ready[0]));
    expect((await row(next.id)).status).toBe("sent");
  });
  it.each(["sent", "pending"] as const)(
    "detaches a younger child when a %s taskless parent expires",
    async (status) => {
      const admission = await db.transaction((tx) =>
        admitInboxOccurrence(tx, fixtureOccurrence(s.accountId, key)),
      );
      const deliveryId = required(admission.deliveryId);
      const destination = {
        provider: "fixture-outbound",
        kind: "plain",
        connection: { accountId: s.accountId, provider: "fixture-outbound", connectionKey: key },
        coordinates: { connectionKey: key, conversation: "plain" },
        logicalKey: "expiry",
      };
      const enqueue = (idempotencyKey: string, dependsOnOpId?: string) =>
        db.transaction((tx) =>
          enqueueOutboxOp(tx, {
            subject: { deliveryId, projectId: s.projectId, destination },
            op: "post",
            payload: { op: "post", text: idempotencyKey },
            actor: { kind: "system" },
            idempotencyKey,
            ...(dependsOnOpId ? { dependsOnOpId } : {}),
          }),
        );
      const parent = await enqueue("expiry-parent");
      const child = await enqueue("expiry-child", parent.id);
      const now = new Date();
      const old = new Date(now.getTime() - 24 * 3600_000);
      await db
        .update(integrationOutbox)
        .set({ status, createdAt: old })
        .where(eq(integrationOutbox.id, parent.id));
      expect(await runTasklessExpiry(db, { tables: ["integration_outbox"], now })).toMatchObject({
        deleted: 1,
      });
      expect(
        await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, parent.id)),
      ).toEqual([]);
      expect(await row(child.id)).toMatchObject({
        dependsOnOpId: null,
        status: status === "sent" ? "pending" : "failed",
        lastErrorCode: status === "sent" ? null : "root_failed",
      });
    },
  );

  it("defers inbox expiry for a live cascaded outbox lease and detaches a sent dependency", async () => {
    const admission = await db.transaction((tx) =>
      admitInboxOccurrence(tx, fixtureOccurrence(s.accountId, key)),
    );
    const deliveryId = required(admission.deliveryId);
    const destination = {
      provider: "fixture-outbound",
      kind: "plain",
      connection: { accountId: s.accountId, provider: "fixture-outbound", connectionKey: key },
      coordinates: { connectionKey: key, conversation: "plain" },
      logicalKey: "retention",
    };
    const send = (
      idempotencyKey: string,
      subject: Parameters<typeof enqueueOutboxOp>[1]["subject"],
      dependsOnOpId?: string,
    ) =>
      db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject,
          op: "post",
          payload: { op: "post", text: "retained" },
          actor: { kind: "system" },
          idempotencyKey,
          dependsOnOpId,
        }),
      );
    const parent = await send("expiring-root", { deliveryId, projectId: s.projectId, destination });
    const other = await db.transaction((tx) =>
      admitInboxOccurrence(tx, fixtureOccurrence(s.accountId, key)),
    );
    const child = await send(
      "keep-child",
      { deliveryId: required(other.deliveryId), projectId: s.projectId, destination },
      parent.id,
    );
    const now = new Date();
    await db
      .update(integrationInbox)
      .set({ createdAt: new Date(now.getTime() - 24 * 3600_000) })
      .where(eq(integrationInbox.id, required(admission.inboxId)));
    const expiry = () => runTasklessExpiry(db, { now, tables: ["integration_inbox"] });
    await db
      .update(integrationOutbox)
      .set({
        status: "sending",
        claimToken: "dispatch-fence",
        claimExpiresAt: new Date(now.getTime() + 60_000),
      })
      .where(eq(integrationOutbox.id, parent.id));
    await expiry();
    expect(await row(parent.id)).toMatchObject({ status: "sending" });
    await db
      .update(integrationOutbox)
      .set({
        status: "sent",
        sentAt: now,
        dueAt: null,
        claimToken: null,
        claimExpiresAt: null,
        providerMessageId: "123",
      })
      .where(eq(integrationOutbox.id, parent.id));
    await expiry();
    expect(
      await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, parent.id)),
    ).toEqual([]);
    expect(await row(child.id)).toMatchObject({ status: "pending", dependsOnOpId: null });
  });
  it("sanitizes an actual payload-bearing database refusal without retaining its cause", async () => {
    const secret = "PRIVATE_SQL_PAYLOAD_239124";
    let failure: Error | undefined;
    try {
      await db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject: { taskId: s.taskId, channelId },
          op: "post",
          payload: { op: "post", text: secret },
          actor: { kind: "system" },
          idempotencyKey: "bad-lane",
          laneRole: "transition",
          lifecycleSeq: 0,
        }),
      );
    } catch (error) {
      if (error instanceof Error) failure = error;
    }
    expect(failure).toBeInstanceOf(OutboxError);
    expect(failure?.message).toBe("outbox_failed");
    expect(failure?.cause).toBeUndefined();
    expect(JSON.stringify(failure)).not.toContain(secret);
    expect(failure?.stack).not.toContain(secret);
  });
  it("lists task and pre-task loop operations with a stable cursor and project authorization", async () => {
    await profile();
    const revision = required((await db.select().from(projectLoopRevisions))[0]);
    const taskOp = await post("task secret");
    const admission = await db.transaction((tx) =>
      admitInboxOccurrence(tx, fixtureOccurrence(s.accountId, key)),
    );
    const deliveryId = required(admission.deliveryId);
    await db
      .update(integrationInboxDeliveries)
      .set({ selectedRevisionId: revision.id, selectedLoopId: revision.loopId })
      .where(eq(integrationInboxDeliveries.id, deliveryId));
    const destination = {
      provider: "fixture-outbound",
      kind: "plain",
      connection: { accountId: s.accountId, provider: "fixture-outbound", connectionKey: key },
      coordinates: { connectionKey: key, conversation: "plain" },
      logicalKey: "loop",
    };
    const preTaskOp = await db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { deliveryId, projectId: s.projectId, destination },
        op: "post",
        payload: { op: "post", text: "pre-task secret" },
        actor: { kind: "system" },
        idempotencyKey: "loop",
      }),
    );
    const api = caller();
    const all = await api.listForLoop({
      loopId: revision.loopId,
      direction: "forward",
    });
    expect(await api.listForLoop({ loopId: revision.loopId })).toEqual(all);
    await expect(
      api.listForLoop({ loopId: revision.loopId, ...{ unknownKey: true } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(new Set(all.map((op) => op.id))).toEqual(new Set([taskOp.id, preTaskOp.id]));
    expect(JSON.stringify(all)).not.toContain("secret");
    const first = required((await api.listForLoop({ loopId: revision.loopId, limit: 1 }))[0]);
    const after = await api.listForLoop({
      loopId: revision.loopId,
      limit: 1,
      cursor: { id: first.id, createdAt: first.createdAt },
    });
    expect(after).toHaveLength(1);
    expect(after[0]?.id).not.toBe(first.id);
    const foreign = await scaffoldTask(db, { taskStatus: "created" });
    await expect(
      listLoopOperations(db, caller(foreign.userId), { taskId: s.taskId }),
    ).rejects.toThrow();
  });
});

function webhookContext() {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "webhook-session",
        userId: s.userId,
        token: "test",
        expiresAt: new Date(Date.now() + 86_400_000),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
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
describe("loop and webhook E2E fixture boundaries", () => {
  beforeEach(async () => {
    await setupOutboundFixture();
    vi.stubEnv("E2E_DB", "pglite");
    webhookTransport.setWebhookTransportFakeForE2e(false);
    webhookLookup.mockReset().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    webhookFetch.mockReset().mockResolvedValue({ status: 204, headers: new Headers(), body: null });
  });
  afterEach(async () => {
    vi.stubEnv("E2E_DB", "pglite");
    webhookTransport.setWebhookTransportFakeForE2e(false);
    vi.unstubAllEnvs();
    await cleanupOutboundFixture();
  });
  function fixtureCaller(userId = s.userId) {
    const ctx = webhookContext();
    ctx.session.session.userId = userId;
    ctx.session.user.id = userId;
    return e2eRouter.createCaller(ctx);
  }
  function loopDefinition() {
    return {
      projectId: s.projectId,
      name: "E2E built-in loop",
      action: "create" as const,
      runAsUserId: s.userId,
      workflowId: s.workflowId,

      trigger: { provider: "fixture", eventTypes: ["fresh"], authorityConfig: { id: key } },
      config: { title: "Fixture task" },
    };
  }
  async function snapshot() {
    return {
      loops: await db.select().from(projectLoops),
      revisions: await db.select().from(projectLoopRevisions),
      outbox: await db.select().from(integrationOutbox),
    };
  }
  it.each([undefined, "vitest"])("refuses every seam when E2E_DB is %j", async (mode) => {
    const op = await post();
    const before = await snapshot();
    vi.stubEnv("E2E_DB", mode);
    const api = fixtureCaller();
    for (const operation of [
      () => api.seedLoop({ projectId: s.projectId, definition: loopDefinition() }),
      () => api.setOutboxOpState({ opId: op.id, status: "failed" }),
      () => api.listTaskChannels({ taskId: s.taskId }),
      () => api.seedOutboxOp({ taskId: s.taskId, channelId, status: "unconfirmed" }),
      () => api.setWebhookTransportFake({ projectId: s.projectId, enabled: true }),
      () => api.setWebhookTransportFake({ projectId: s.projectId, enabled: false }),
    ])
      await expect(operation()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await snapshot()).toEqual(before);
    expect(() => {
      webhookTransport.setWebhookTransportFakeForE2e(true);
    }).toThrow("E2E-only webhook transport");
  });
  it.each(["member", "outsider"] as const)(
    "refuses all fixture writes for role %s",
    async (role) => {
      const op = await post();
      let userId = s.userId;
      if (role === "member")
        await db.update(members).set({ role: "member" }).where(eq(members.id, s.membershipId));
      else userId = (await scaffoldTask(db, { taskStatus: "created" })).userId;
      const api = fixtureCaller(userId);
      const before = await snapshot();
      for (const operation of [
        () => api.seedLoop({ projectId: s.projectId, definition: loopDefinition() }),
        () => api.setOutboxOpState({ opId: op.id, status: "failed" }),
        () => api.listTaskChannels({ taskId: s.taskId }),
        () => api.seedOutboxOp({ taskId: s.taskId, channelId, status: "unconfirmed" }),
        () => api.setWebhookTransportFake({ projectId: s.projectId, enabled: true }),
        () => api.setWebhookTransportFake({ projectId: s.projectId, enabled: false }),
      ])
        await expect(operation()).rejects.toMatchObject({
          code: role === "member" ? "FORBIDDEN" : "NOT_FOUND",
        });
      expect(await snapshot()).toEqual(before);
      const probe = new URL("https://receiver.webhook.e2e.test/hook");
      await webhookTransport.resolveWebhookAddress(probe);
      expect(webhookLookup).toHaveBeenCalledWith(probe.hostname, { all: true });
      webhookTransport.setWebhookTransportFakeForE2e(true);
      webhookLookup.mockClear();
      await expect(
        api.setWebhookTransportFake({ projectId: s.projectId, enabled: false }),
      ).rejects.toMatchObject({ code: role === "member" ? "FORBIDDEN" : "NOT_FOUND" });
      expect(await webhookTransport.resolveWebhookAddress(probe)).toEqual({
        address: "93.184.216.34",
        family: 4,
      });
      expect(webhookLookup).not.toHaveBeenCalled();
    },
  );
  it("rejects cross-project definitions and mismatched task channels without writes", async () => {
    const other = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      taskStatus: "created",
    });
    const api = fixtureCaller();
    const before = await snapshot();
    await expect(
      api.seedLoop({
        projectId: other.projectId,
        definition: loopDefinition(),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      api.seedOutboxOp({ taskId: other.taskId, channelId, status: "failed" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await snapshot()).toEqual(before);
  });
  it("reads only channel identities and coordinates for an authorized task", async () => {
    const [channel] = await db.select().from(taskChannels).where(eq(taskChannels.id, channelId));
    if (!channel) throw new Error("Missing channel fixture");
    const channels = await fixtureCaller().listTaskChannels({ taskId: s.taskId });
    expect(channels).toEqual([
      {
        id: channelId,
        provider: channel.provider,
        kind: channel.kind,
        coordinates: channel.coordinates,
      },
    ]);
    const foreign = await scaffoldTask(db, { taskStatus: "created" });
    await expect(
      fixtureCaller().listTaskChannels({ taskId: foreign.taskId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("seeds a built-in loop and deterministic op, and clears all dispatch/reconcile gates", async () => {
    const api = fixtureCaller();
    const seeded = await api.seedLoop({
      projectId: s.projectId,
      definition: loopDefinition(),
    });
    expect(
      (await db.select().from(projectLoops).where(eq(projectLoops.id, seeded.id)))[0],
    ).toMatchObject({ projectId: s.projectId, deletable: false });
    const op = await api.seedOutboxOp({ taskId: s.taskId, channelId, status: "failed" });
    expect(await row(op.id)).toMatchObject({
      taskId: s.taskId,
      channelId,
      status: "failed",
      dueAt: null,
    });
    expect(await api.seedOutboxOp({ taskId: s.taskId, channelId, status: "unconfirmed" })).toEqual(
      op,
    );
    const later = new Date(Date.now() + 60_000);
    await db
      .update(integrationOutbox)
      .set({
        claimToken: randomUUID(),
        claimExpiresAt: later,
        dueAt: later,
        retryAfter: later,
        reconcileClaimToken: randomUUID(),
        reconcileClaimExpiresAt: later,
        reconcileDueAt: later,
        reconcileRetryAfter: later,
      })
      .where(eq(integrationOutbox.id, op.id));
    await api.setOutboxOpState({
      opId: op.id,
      status: "failed",
      lastErrorCode: "provider_rejected",
    });
    expect(await row(op.id)).toMatchObject({
      status: "failed",
      lastErrorCode: "provider_rejected",
      claimToken: null,
      claimExpiresAt: null,
      dueAt: null,
      retryAfter: null,
      reconcileClaimToken: null,
      reconcileClaimExpiresAt: null,
      reconcileDueAt: null,
      reconcileRetryAfter: null,
    });
    expect(await dispatch()).toEqual([]);
    expect(fixtureOutboundControls.calls).toHaveLength(0);
  });
  it("records exact scoped webhook transport bytes, loses one Result ACK and refuses foreign receiver access", async () => {
    const api = fixtureCaller();
    await api.setWebhookTransportFake({ projectId: s.projectId, enabled: true });
    const id = randomUUID();
    const url = new URL(`https://${s.projectId}.webhook.e2e.test/${id}`);
    await db.insert(projectWebhookDestinations).values({
      id,
      projectId: s.projectId,
      accountId: s.accountId,
      name: "Scoped receiver",
      url: url.href,
    });
    const input = { projectId: s.projectId, destinationId: id };
    expect(await api.webhookReceiver({ ...input, loseNextResult: true })).toEqual({
      lost: 0,
      armed: true,
      calls: [],
    });
    let dispatched = 0;
    const send = (event: string) =>
      webhookTransport.postPinnedWebhook({
        url,
        address: { address: "93.184.216.34", family: 4 },
        headers: { "Idempotency-Key": "durable-op", Authorization: "secret-not-evidence" },
        body: JSON.stringify({ event, idempotencyKey: "durable-op", task: { id: s.taskId } }),
        signal: AbortSignal.timeout(10000),
        dispatch: async (run) => {
          dispatched++;
          return run();
        },
      });
    expect(await send("message")).toEqual({ status: 200, retryAfter: null });
    await expect(send("result")).rejects.toMatchObject({ code: "ambiguous" });
    const evidence = await api.webhookReceiver(input);
    expect(evidence).toMatchObject({ lost: 1, armed: false });
    expect(evidence.calls.map((call) => call.body.event)).toEqual(["message", "result"]);
    expect(evidence.calls.every((call) => call.idempotencyKey === "durable-op")).toBe(true);
    expect(dispatched).toBe(2);
    expect(webhookFetch).not.toHaveBeenCalled();
    expect(JSON.stringify(evidence)).not.toContain("secret-not-evidence");
    expect((await api.webhookReceiver(input)).calls).toEqual(evidence.calls);
    const foreign = await scaffoldTask(db);
    await expect(fixtureCaller(foreign.userId).webhookReceiver(input)).rejects.toThrow();
    await db.update(members).set({ role: "member" }).where(eq(members.id, s.membershipId));
    await expect(api.webhookReceiver(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.update(members).set({ role: "owner" }).where(eq(members.id, s.membershipId));
    await db
      .update(projectWebhookDestinations)
      .set({ url: `https://${foreign.projectId}.webhook.e2e.test/${id}` })
      .where(eq(projectWebhookDestinations.id, id));
    await expect(api.webhookReceiver(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
    for (const gate of [undefined, "vitest"]) {
      vi.stubEnv("E2E_DB", gate);
      await expect(api.webhookReceiver(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(() => webhookTransport.webhookReceiverForE2e(url)).toThrow(
        "E2E-only webhook receiver",
      );
    }
  });
  it("limits fake DNS and sends to the exact E2E host suffix and rechecks the gate", async () => {
    const api = fixtureCaller();
    await api.setWebhookTransportFake({ projectId: s.projectId, enabled: true });
    const send = async (hostname: string) => {
      const url = new URL(`https://${hostname}/hook`);
      const address = await webhookTransport.resolveWebhookAddress(url);
      return webhookTransport.postPinnedWebhook({
        url,
        address,
        headers: {},
        body: "{}",
        signal: AbortSignal.timeout(10_000),
      });
    };
    expect(await send("receiver.webhook.e2e.test")).toEqual({ status: 200, retryAfter: null });
    expect(webhookLookup).not.toHaveBeenCalled();
    expect(webhookFetch).not.toHaveBeenCalled();
    for (const host of [
      "webhook.e2e.test",
      "receiver.webhook.e2e.test.attacker.example",
      "badwebhook.e2e.test",
      "receiver.example",
    ]) {
      expect(await send(host)).toEqual({ status: 204, retryAfter: null });
      expect(webhookLookup).toHaveBeenLastCalledWith(host, { all: true });
    }
    expect(webhookFetch).toHaveBeenCalledTimes(4);
    webhookLookup.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    await expect(send("private.example")).rejects.toMatchObject({ code: "ssrf_refused" });
    expect(webhookFetch).toHaveBeenCalledTimes(4);
    vi.stubEnv("E2E_DB", "vitest");
    expect(await send("receiver.webhook.e2e.test")).toEqual({ status: 204, retryAfter: null });
    expect(webhookFetch).toHaveBeenCalledTimes(5);
    // The Postgres-backed e2e server is an e2e server too: the fake keeps serving.
    vi.stubEnv("E2E_DB", "postgres");
    expect(await send("receiver.webhook.e2e.test")).toEqual({ status: 200, retryAfter: null });
    expect(webhookFetch).toHaveBeenCalledTimes(5);
    vi.stubEnv("E2E_DB", "pglite");
    await api.setWebhookTransportFake({ projectId: s.projectId, enabled: false });
    expect(await send("receiver.webhook.e2e.test")).toEqual({ status: 204, retryAfter: null });
    expect(webhookFetch).toHaveBeenCalledTimes(6);
  });
});

function webhookRequests() {
  return webhookFetch.mock.calls.map(([url, init]) => {
    if (typeof init.body !== "string") throw new Error("expected_json_body");
    return {
      url: String(url),
      headers: new Headers(init.headers),
      body: JSON.parse(init.body) as JsonObject,
    };
  });
}
async function ready(id: string) {
  await db
    .update(integrationOutbox)
    .set({ dueAt: new Date(0), retryAfter: null })
    .where(eq(integrationOutbox.id, id));
}
async function webhookResult() {
  return db.transaction((tx) =>
    enqueueLifecycleOutboxOp(tx, {
      subject: { taskId: s.taskId, channelId },
      op: "result_card",
      laneRole: "terminal",
      payload: {
        op: "result_card",
        text: "Result summary",
        result: { status: "completed", summary: "Result summary" },
      },
      actor: { kind: "system" },
      idempotencyKey: randomUUID(),
    }),
  );
}

describe("outgoing webhook outbox dispatch", () => {
  beforeEach(setupOutboundFixture);
  afterEach(cleanupOutboundFixture);
  let destinationId: string;
  let caller: ReturnType<typeof outgoingWebhooksRouter.createCaller>;
  beforeEach(async () => {
    ensureRoutingProviders();
    webhookLookup.mockReset().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    webhookFetch.mockReset().mockResolvedValue({ status: 204, headers: new Headers(), body: null });
    caller = outgoingWebhooksRouter.createCaller(webhookContext());
    const destination = await caller.create({
      projectId: s.projectId,
      name: "Webhook",
      url: "https://receiver.example/old",
      enabled: true,
      authHeader: { name: "X-Receiver-Auth", value: "old-auth-sentinel" },
    });
    destinationId = destination.id;
    const coordinates = { destinationId };
    const { revision } = await profile();
    const [attached] = await db
      .insert(taskChannels)
      .values({
        taskId: s.taskId,
        provider: "outgoing_webhook",
        loopRevisionId: revision,
        kind: "http_webhook",
        coordinates,
        logicalKey: channelLogicalKey({
          provider: "outgoing_webhook",
          kind: "http_webhook",
          destination: coordinates,
          result: true,
          triggerOrigin: false,
        }),
        status: "active",
        privacy: "public",
        result: true,
      })
      .returning();
    channelId = required(attached).id;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("folds the enqueue ledger observation into its existing INSERT", async () => {
    const destination = {
      provider: "outgoing_webhook",
      kind: "http_webhook",
      connection: {
        accountId: s.accountId,
        provider: "outgoing_webhook",
        connectionKey: `destination:${destinationId}`,
      },
      coordinates: { destinationId },
      logicalKey: destinationId,
    };
    const counter = createSqlStatementCounter();
    const stop = instrumentPgliteStatements(pglite, counter);
    try {
      const result = await db.execute(sql`INSERT INTO integration_outbox
      (account_id, project_id, task_id, channel_id, destination, op, payload, idempotency_key)
      VALUES (${s.accountId}, ${s.projectId}, ${s.taskId}, ${channelId}, ${JSON.stringify(destination)}::jsonb,
        'post', '{"op":"post","text":"healthy"}'::jsonb, ${randomUUID()})
      RETURNING ${outboxEnqueueObservationSql()} AS observation`);
      expect(result.rows[0]).toMatchObject({ observation: { causes: [], pending: false } });
      expect(counter.counts()).toMatchObject({
        statements: 1,
        transactions: 0,
        writes: 1,
        locks: 0,
      });
    } finally {
      stop();
    }
  });

  it("adds no enqueue statements on insert or idempotency return", async () => {
    const counter = createSqlStatementCounter();
    const stop = instrumentPgliteStatements(pglite, counter);
    try {
      const idempotencyKey = randomUUID();
      const first = await post("same", idempotencyKey);
      const replay = await post("same", idempotencyKey);
      expect(replay.id).toBe(first.id);
      expect(
        counter.queries.filter((query) =>
          /WITH external_key AS|(?:INSERT INTO|UPDATE) [" ]*external_failure_/i.test(query.sql),
        ),
      ).toEqual([]);
      expect(
        counter.queries.filter(
          (query) =>
            /(?:INSERT INTO|FROM) "integration_outbox"/i.test(query.sql) &&
            /jsonb_build_object\('causes'/i.test(query.sql),
        ).length,
      ).toBeGreaterThanOrEqual(3);
    } finally {
      stop();
    }
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
  });

  it("admits the reached webhook POST once across processor and provider with no healthy ledger writes", async () => {
    const counter = createSqlStatementCounter();
    const stop = instrumentPgliteStatements(pglite, counter);
    let op: Awaited<ReturnType<typeof post>> | undefined;
    try {
      op = await post();
      const enqueue = counter.counts();
      // Paired pre-1813 main: enqueue8/1tx, delivery66/6tx. The sole reached
      // POST adds one read; business writes, locks and all controls stay exact.
      expect(enqueue).toEqual({
        statements: 8,
        transactions: 1,
        commits: 1,
        rollbacks: 0,
        savepoints: 0,
        releases: 0,
        reads: 5,
        writes: 1,
        locks: 2,
      });
      expect(
        counter.queries.filter((query) =>
          /(?:INSERT INTO|UPDATE|DELETE FROM) [" ]*external_failure_/i.test(query.sql),
        ),
      ).toEqual([]);
      expect(
        counter.queries.filter((query) => /WITH external_key AS/i.test(query.sql)),
      ).toHaveLength(0);
      counter.reset();
      await dispatch();
      const delivery = counter.counts();
      expect(delivery).toEqual({
        statements: 67,
        transactions: 6,
        commits: 6,
        rollbacks: 0,
        savepoints: 0,
        releases: 0,
        reads: 49,
        writes: 6,
        locks: 22,
      });
      console.log("WEBHOOK_OUTBOX_SQL", JSON.stringify({ enqueue, delivery }));
      expect(webhookFetch).toHaveBeenCalledOnce();
      expect(
        counter.queries.filter((query) => /WITH external_key AS/i.test(query.sql)),
      ).toHaveLength(1);
      expect(
        counter.queries.filter((query) =>
          /(?:INSERT INTO|UPDATE|DELETE FROM) [" ]*external_failure_/i.test(query.sql),
        ),
      ).toEqual([]);
    } finally {
      stop();
    }
    expect(await row(required(op).id)).toMatchObject({ status: "sent", attempts: 1 });
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
  });

  it("blocks sibling webhook rows on access failure and re-arms the shared episode on row Retry", async () => {
    const first = await post("first", "access-first");
    const sibling = await post("second", "access-second");
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(Date.now() + 600000) })
      .where(eq(integrationOutbox.id, sibling.id));
    webhookFetch.mockResolvedValue({ status: 403, headers: new Headers(), body: null });
    await dispatch();
    expect(await row(first.id)).toMatchObject({
      status: "failed",
      lastErrorCode: "http_rejected",
    });
    expect(await row(sibling.id)).toMatchObject({
      status: "failed",
      dueAt: null,
      lastErrorCode: "external_cause_blocked",
    });
    const causes = await db.select().from(externalFailureCauses);
    const cause = required(causes.find((item) => item.workKind === "outgoing_webhook:POST"));
    expect(cause).toMatchObject({ disposition: "access", failureCount: 1 });
    expect(cause.blockedAt).not.toBeNull();
    const fresh = await post("new key", "access-new-key");
    expect(fresh).toMatchObject({
      status: "failed",
      dueAt: null,
      lastErrorCode: "external_cause_blocked",
    });
    expect(webhookFetch).toHaveBeenCalledTimes(1);
    const repairs = integrationOutboxRouter.createCaller(webhookContext());
    await repairs.retry({ opId: sibling.id });
    expect(await row(first.id)).toMatchObject({ status: "pending", retryFirstFailedAt: null });
    expect(await row(sibling.id)).toMatchObject({ status: "pending", retryFirstFailedAt: null });
    expect(await row(fresh.id)).toMatchObject({ status: "pending", retryFirstFailedAt: null });
    expect((await db.select().from(externalFailureCauses))[0]).toMatchObject({
      id: cause.id,
      episode: cause.episode + 1,
      blockedAt: null,
      firstFailedAt: null,
    });
    expect(await db.select().from(externalFailureBlockedWork)).toHaveLength(0);
  });

  it("inherits a cause clock across fresh webhook keys and clamps Retry-After", async () => {
    await post("first", "clock-first");
    webhookFetch.mockResolvedValue({
      status: 429,
      headers: new Headers({ "retry-after": "86400" }),
      body: null,
    });
    await dispatch();
    const [cause] = await db
      .select()
      .from(externalFailureCauses)
      .where(eq(externalFailureCauses.workKind, "outgoing_webhook:POST"));
    const started = new Date(Date.now() - 86400000 + 60000);
    await db
      .update(externalFailureCauses)
      .set({ firstFailedAt: started })
      .where(eq(externalFailureCauses.id, required(cause).id));
    const second = await post("second", "clock-second");
    await dispatch();
    const settled = await row(second.id);
    expect(settled.retryFirstFailedAt?.getTime()).toBe(started.getTime());
    expect(required(settled.retryAfter).getTime()).toBeLessThanOrEqual(
      started.getTime() + 86400000,
    );
  });

  it("does not block a destination for a unit rejection or ambiguous send", async () => {
    const unit = await post("invalid", "unit-rejection");
    webhookFetch.mockResolvedValue({ status: 422, headers: new Headers(), body: null });
    await dispatch();
    expect(await row(unit.id)).toMatchObject({ status: "failed" });
    expect(
      (await db.select().from(externalFailureCauses)).every(
        (cause) => cause.firstFailedAt === null && cause.blockedAt === null,
      ),
    ).toBe(true);
    const uncertain = await post("unknown", "ambiguous-send");
    webhookFetch.mockResolvedValue({ status: 503, headers: new Headers(), body: null });
    await dispatch();
    expect(await row(uncertain.id)).toMatchObject({ status: "unconfirmed" });
    expect(
      (await db.select().from(externalFailureCauses)).every((cause) => cause.blockedAt === null),
    ).toBe(true);
  });

  it("forwards a registered notice's Result without persisting its rendered content", async () => {
    const kind = `fixture_result_notice_${randomUUID()}`;
    registerOutboundNoticeKind({
      kind,
      payloadSchema: z.strictObject({}),
      disclosure: "result",
      authorize: () => Promise.resolve(true),
      render: () =>
        Promise.resolve({
          text: "Notice Result",
          result: {
            status: "completed",
            summary: "Rendered handoff",
          },
        }),
    });
    const op = await db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: s.taskId, channelId },
        op: "post",
        payload: { op: "post", text: "Static notice", notice: { kind, data: {} } },
        actor: { kind: "system" },
        idempotencyKey: randomUUID(),
      }),
    );
    await dispatch();
    expect((await row(op.id)).status).toBe("sent");
    expect(webhookRequests()[0]?.body).toMatchObject({
      event: "result",
      text: "Notice Result",
      result: { status: "completed", summary: "Rendered handoff" },
    });
    expect(JSON.stringify((await row(op.id)).payload)).not.toContain("Rendered handoff");
  });

  it("uses a readable webhook destination name for delivery failures", async () => {
    const op = await post();
    await db
      .update(integrationOutbox)
      .set({ status: "failed", lastErrorCode: "http_rejected" })
      .where(eq(integrationOutbox.id, op.id));
    await db
      .update(projectWebhookDestinations)
      .set({ name: "Deploy hook" })
      .where(eq(projectWebhookDestinations.id, destinationId));
    const repairs = integrationOutboxRouter.createCaller(webhookContext());
    const listed = await listLoopOperations(db, repairs, {
      taskId: s.taskId,
      failuresOnly: true,
    });
    expect(listed.find((row) => row.id === op.id)?.channelLabel).toBe("Deploy hook");
    expect(JSON.stringify(listed)).not.toContain(`Webhook ${destinationId}`);
  });

  it("lists the latest operation per exact destination with deterministic created-at ties", async () => {
    expect(
      (await caller.list({ projectId: s.projectId })).destinations[0]?.lastDelivery,
    ).toBeNull();
    const second = await caller.create({
      projectId: s.projectId,
      name: "Other",
      url: "https://other.example/hook",
      enabled: true,
    });
    const first = await post("first", "latest-first");
    const latest = await post("second", "latest-second");
    const at = new Date("2026-01-02T03:04:05.000Z");
    await db
      .update(integrationOutbox)
      .set({ createdAt: at, updatedAt: at, status: "failed" })
      .where(eq(integrationOutbox.id, first.id));
    await db
      .update(integrationOutbox)
      .set({ createdAt: at, sentAt: at, status: "sent" })
      .where(eq(integrationOutbox.id, latest.id));
    let listed = (await caller.list({ projectId: s.projectId })).destinations;
    expect(listed.find((item) => item.id === destinationId)?.lastDelivery).toEqual({
      status: first.id > latest.id ? "failed" : "sent",
      at,
    });
    expect(listed.find((item) => item.id === second.id)?.lastDelivery).toBeNull();
    const newer = new Date(at.getTime() + 1000);
    await db
      .update(integrationOutbox)
      .set({ createdAt: newer, updatedAt: newer })
      .where(eq(integrationOutbox.id, first.id));
    listed = (await caller.list({ projectId: s.projectId })).destinations;
    expect(listed.find((item) => item.id === destinationId)?.lastDelivery).toEqual({
      status: "failed",
      at: newer,
    });
    const foreign = await scaffoldTask(db, { taskNumber: 22, taskSlug: "last-delivery-foreign" });
    await db
      .update(integrationOutbox)
      .set({ projectId: foreign.projectId, accountId: foreign.accountId })
      .where(eq(integrationOutbox.id, first.id));
    expect(
      (await caller.list({ projectId: s.projectId })).destinations.find(
        (item) => item.id === destinationId,
      )?.lastDelivery,
    ).toEqual({ status: "sent", at });
  });

  it("dates the latest delivery by its sent or failed outcome instead of enqueue time", async () => {
    const older = await post("older", "outcome-older");
    const latest = await post("latest", "outcome-latest");
    const createdAt = new Date("2026-01-02T09:00:00.000Z");
    const sentAt = new Date("2026-01-02T11:00:00.000Z");
    const failedAt = new Date("2026-01-02T12:00:00.000Z");
    await db
      .update(integrationOutbox)
      .set({
        createdAt: new Date(createdAt.getTime() - 1000),
        updatedAt: failedAt,
        status: "failed",
      })
      .where(eq(integrationOutbox.id, older.id));
    await db
      .update(integrationOutbox)
      .set({
        createdAt,
        sentAt,
        updatedAt: sentAt,
        status: "sent",
      })
      .where(eq(integrationOutbox.id, latest.id));
    const lastDelivery = async () =>
      (await caller.list({ projectId: s.projectId })).destinations.find(
        (item) => item.id === destinationId,
      )?.lastDelivery;
    expect(await lastDelivery()).toEqual({ status: "sent", at: sentAt });
    await db
      .update(integrationOutbox)
      .set({
        status: "failed",
        sentAt: null,
        updatedAt: failedAt,
      })
      .where(eq(integrationOutbox.id, latest.id));
    expect(await lastDelivery()).toEqual({ status: "failed", at: failedAt });
    for (const status of ["pending", "unconfirmed"] as const) {
      await db.update(integrationOutbox).set({ status }).where(eq(integrationOutbox.id, latest.id));
      expect(await lastDelivery()).toEqual({ status, at: createdAt });
    }
  });

  it("draft and saved test sends use validated DNS and leave destinations and last delivery unchanged", async () => {
    const before = await caller.list({ projectId: s.projectId });
    expect(
      await caller.testSend({
        projectId: s.projectId,
        url: "https://draft.example/hook",
        authHeader: { name: "X-Draft-Auth", value: "draft-auth-sentinel" },
      }),
    ).toEqual({ ok: true, status: 204 });
    expect(required(webhookRequests()[0]).headers.get("X-Draft-Auth")).toBe("draft-auth-sentinel");
    expect(required(webhookRequests()[0]).body.test).toBe(true);
    expect(await caller.testSend({ id: destinationId })).toEqual({ ok: true, status: 204 });
    expect(await caller.list({ projectId: s.projectId })).toEqual(before);
    expect(await db.select().from(integrationOutbox)).toEqual([]);
    webhookFetch.mockClear();
    webhookLookup.mockResolvedValue([
      { address: "8.8.8.8", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);
    expect(
      await caller.testSend({ projectId: s.projectId, url: "https://draft.example/hook" }),
    ).toMatchObject({ ok: false, errorCode: "ssrf_refused" });
    expect(await caller.testSend({ id: destinationId })).toMatchObject({
      ok: false,
      errorCode: "ssrf_refused",
    });
    expect(webhookFetch).not.toHaveBeenCalled();
  });

  it("draft tests refuse literal SSRF, invalid auth and unsafe DNS without persisting anything", async () => {
    for (const url of [
      "http://127.0.0.1/hook",
      "http://169.254.169.254/hook",
      "https://user:password@receiver.example/hook",
    ]) {
      expect(await caller.testSend({ projectId: s.projectId, url })).toMatchObject({
        ok: false,
        errorCode: "ssrf_refused",
      });
    }
    expect(
      await caller.testSend({
        projectId: s.projectId,
        url: "https://draft.example/hook",
        authHeader: { name: "Content-Type", value: "secret" },
      }),
    ).toMatchObject({ ok: false, errorCode: "invalid_configuration" });
    webhookLookup.mockRejectedValue(new Error("private-dns-sentinel"));
    expect(
      await caller.testSend({ projectId: s.projectId, url: "https://draft.example/hook" }),
    ).toMatchObject({ ok: false, errorCode: "not_sent" });
    expect(webhookFetch).not.toHaveBeenCalled();
    expect(await db.select().from(integrationOutbox)).toEqual([]);
  });

  it("arms exactly one terminal Result callback without in-place status, including replay", async () => {
    await db.update(taskChannels).set({ result: false }).where(ne(taskChannels.id, channelId));
    await db.update(tasks).set({ integrationOriginChannelKey: null }).where(eq(tasks.id, s.taskId));
    const task = await taskForLifecycle(db, s.taskId);
    for (let replay = 0; replay < 2; replay++)
      await db.transaction((tx) =>
        armChannelTerminalResult(tx, task, "webhook-close", {
          status: "completed",
          summary: "Frozen webhook Result",
        }),
      );
    const ops = await lifecycleOps(db, s.taskId);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      op: "result_card",
      lifecycleSeq: 1,
      laneRole: "terminal",
      idempotencyKey: `result:${s.taskId}:webhook-close:${channelId}`,
      payload: { result: { summary: "Frozen webhook Result" } },
    });
    await dispatch();
    expect(webhookRequests()).toHaveLength(1);
    expect(webhookRequests()[0]?.body).toMatchObject({ event: "result", seq: 1 });
  });

  it("uses the current edited destination and revision, never cached URL or auth", async () => {
    const op = await post("hello receiver", "webhook-edit");
    expect(webhookFetch).not.toHaveBeenCalled();
    await caller.update({
      id: destinationId,
      name: "Webhook",
      url: "https://receiver.example/new",
      enabled: true,
      authHeader: { name: "X-New-Auth", value: "new-auth-sentinel" },
    });
    await dispatch();
    expect(await row(op.id)).toMatchObject({ status: "sent", receipt: { destinationRevision: 2 } });
    const request = required(webhookRequests()[0]);
    expect(request.url).toBe("https://receiver.example/new");
    expect(request.headers.get("X-New-Auth")).toBe("new-auth-sentinel");
    expect(request.headers.has("X-Receiver-Auth")).toBe(false);
    expect(request.headers.get("Idempotency-Key")).toBe(op.idempotencyKey);
    expect(request.body).toMatchObject({
      event: "message",
      idempotencyKey: op.idempotencyKey,
      text: "hello receiver",
      task: { id: s.taskId },
    });
    expect(JSON.stringify((await row(op.id)).destination)).not.toContain("auth-sentinel");
  });

  it.each([
    { form: "tenant", subdomains: "true", publicUrl: "https://unc.example.com" },
    { form: "apex", subdomains: "false", publicUrl: "https://unc.example.com" },
    { form: "null", subdomains: "true", publicUrl: "http://localhost:3000" },
  ])(
    "serializes the $form task URL in webhook delivery",
    async ({ form, subdomains, publicUrl }) => {
      await db.update(accounts).set({ slug: "acme" }).where(eq(accounts.id, s.accountId));
      const op = await post();
      vi.stubEnv("UNC_PUBLIC_URL", publicUrl);
      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", subdomains);
      try {
        await dispatch();
        expect(await row(op.id)).toMatchObject({ status: "sent" });
        expect(webhookRequests()).toHaveLength(1);
        const path = `/${s.projectSlug}/${String(s.taskNumber)}`;
        const expected =
          form === "tenant"
            ? `https://acme.unc.example.com${path}`
            : form === "apex"
              ? `https://unc.example.com/acme${path}`
              : null;
        expect(required(webhookRequests()[0]).body).toMatchObject({
          event: "message",
          task: { id: s.taskId, url: expected },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    { state: "disabled", code: "destination_disabled" },
    { state: "deleted", code: "destination_deleted" },
    { state: "foreign", code: "destination_project_mismatch" },
  ])(
    "refuses a $state destination before prepare with its fixed reason",
    async ({ state, code }) => {
      const op = await post();
      if (state === "deleted") await caller.delete({ id: destinationId });
      else if (state === "disabled")
        await caller.update({
          id: destinationId,
          name: "Webhook",
          url: "https://receiver.example/old",
          enabled: false,
        });
      else {
        const other = await scaffoldTask(db, { taskNumber: 2, taskSlug: "foreign-destination" });
        await db
          .update(projectWebhookDestinations)
          .set({ projectId: other.projectId, accountId: other.accountId })
          .where(eq(projectWebhookDestinations.id, destinationId));
      }
      await dispatch();
      expect(await row(op.id)).toMatchObject({ status: "failed", lastErrorCode: code });
      expect(webhookFetch).not.toHaveBeenCalled();
      const repairs = integrationOutboxRouter.createCaller(webhookContext());
      expect(
        (await listLoopOperations(db, repairs, { taskId: s.taskId })).find(
          (item) => item.id === op.id,
        )?.actions.dismiss,
      ).toBe(true);
      if (state === "disabled") await expect(repairs.retry({ opId: op.id })).rejects.toThrow();
      await expect(repairs.dismiss({ opId: op.id })).resolves.toMatchObject({
        resolution: "dismissed",
      });
      expect(await row(op.id)).toMatchObject({ resolution: "dismissed", dueAt: null });
    },
  );

  it("refuses undecryptable auth without sending or preserving the secret envelope", async () => {
    const op = await post();
    await db
      .update(projectWebhookDestinations)
      .set({ authHeaderValueEncrypted: "invalid-secret-envelope" })
      .where(eq(projectWebhookDestinations.id, destinationId));
    await dispatch();
    expect(await row(op.id)).toMatchObject({
      status: "failed",
      lastErrorCode: "invalid_configuration",
    });
    expect(webhookFetch).not.toHaveBeenCalled();
  });

  it("revalidates all DNS answers immediately before sending", async () => {
    const op = await post();
    webhookLookup.mockResolvedValue([
      { address: "8.8.8.8", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ]);
    await dispatch();
    expect(await row(op.id)).toMatchObject({ status: "failed", lastErrorCode: "ssrf_refused" });
    expect(webhookFetch).not.toHaveBeenCalled();
  });

  it.each([
    { status: 302, expectedStatus: "failed", code: "redirect_refused", retryAfter: null },
    { status: 401, expectedStatus: "failed", code: "http_rejected", retryAfter: null },
    { status: 503, expectedStatus: "unconfirmed", code: "ambiguous", retryAfter: null },
    {
      status: 429,
      expectedStatus: "pending",
      code: /^external_operation:outgoing_webhook:POST@\d+$/,
      retryAfter: "2",
    },
    ...[null, "soon"].map((retryAfter) => ({
      status: 429,
      expectedStatus: "pending",
      code: /^external_operation:outgoing_webhook:POST@\d+$/,
      retryAfter,
    })),
  ])(
    "classifies HTTP $status (Retry-After $retryAfter) without response bodies",
    async ({ status, expectedStatus, code, retryAfter }) => {
      const op = await post();
      webhookFetch.mockResolvedValue({
        status,
        headers: new Headers(retryAfter ? { "retry-after": retryAfter } : {}),
        body: null,
      });
      const dispatchedAt = Date.now();
      await dispatch();
      const settled = await row(op.id);
      expect(settled).toMatchObject({ status: expectedStatus, lastErrorCode: code });
      if (expectedStatus === "pending") {
        expect(settled.retryAfter).not.toBeNull();
        // Dispatch claims by `dueAt`: a pending row without one is never retried.
        expect(settled.dueAt?.getTime()).toBeGreaterThan(dispatchedAt);
      }
    },
  );

  it("retries proven DNS/connect failures but leaves a possibly sent reset unconfirmed", async () => {
    const dns = await post("dns");
    webhookLookup.mockRejectedValue(new Error("private DNS diagnostic"));
    await dispatch();
    expect(await row(dns.id)).toMatchObject({ status: "pending", lastErrorCode: "not_sent" });
    webhookLookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    await ready(dns.id);
    webhookFetch.mockRejectedValue(
      new TypeError("private transport diagnostic", {
        cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
      }),
    );
    await dispatch();
    expect(await row(dns.id)).toMatchObject({
      status: "pending",
      lastErrorCode: expect.stringMatching(
        /^external_operation:outgoing_webhook:POST@\d+$/,
      ) as string,
    });
    await ready(dns.id);
    webhookFetch.mockRejectedValue(
      new TypeError("private transport diagnostic", {
        cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      }),
    );
    await dispatch();
    expect(await row(dns.id)).toMatchObject({ status: "unconfirmed", lastErrorCode: "ambiguous" });
  });

  it("resends an unconfirmed op only on explicit repair and preserves its Idempotency-Key", async () => {
    const op = await post("ambiguous message", "stable-webhook-key");
    webhookFetch.mockResolvedValueOnce({ status: 500, headers: new Headers(), body: null });
    await dispatch();
    expect((await row(op.id)).status).toBe("unconfirmed");
    const repairs = integrationOutboxRouter.createCaller(webhookContext());
    const listed = (await listLoopOperations(db, repairs, { taskId: s.taskId })).find(
      (item) => item.id === op.id,
    );
    expect(listed?.actions).toMatchObject({ resend: true, checkIfSent: false });
    await expect(repairs.checkIfSent({ opId: op.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await dispatch();
    expect(webhookFetch).toHaveBeenCalledTimes(1);
    await repairs.resend({ opId: op.id });
    await dispatch();
    expect(await row(op.id)).toMatchObject({ status: "sent", resendCount: 1 });
    expect(webhookRequests().map((request) => request.headers.get("Idempotency-Key"))).toEqual([
      op.idempotencyKey,
      op.idempotencyKey,
    ]);
    expect(webhookRequests().map((request) => request.body.idempotencyKey)).toEqual([
      op.idempotencyKey,
      op.idempotencyKey,
    ]);
  });

  it.each(["edit", "disable", "delete"] as const)(
    "an %s committed after prepare but before the authoritative read applies to this send",
    async (change) => {
      const op = await post();
      const barrier = outboundBarrier();
      const original = outgoingWebhookHandler.dispatch.bind(outgoingWebhookHandler);
      vi.spyOn(outgoingWebhookHandler, "dispatch").mockImplementation(async (...args) => {
        await barrier.wait();
        return original(...args);
      });
      const work = dispatch();
      await barrier.reached;
      try {
        if (change === "delete") await caller.delete({ id: destinationId });
        else
          await caller.update({
            id: destinationId,
            name: "Webhook",
            url: "https://receiver.example/new",
            enabled: change !== "disable",
            authHeader: { name: "X-New-Auth", value: "new-auth-sentinel" },
          });
      } finally {
        barrier.release();
      }
      await work;
      if (change === "edit") {
        expect(await row(op.id)).toMatchObject({
          status: "sent",
          receipt: { destinationRevision: 2 },
        });
        expect(required(webhookRequests()[0]).url).toBe("https://receiver.example/new");
      } else {
        expect(await row(op.id)).toMatchObject({
          status: "failed",
          lastErrorCode: change === "disable" ? "destination_disabled" : "destination_deleted",
        });
        expect(webhookFetch).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["edit", "disable", "delete"] as const)(
    "an %s before physical dispatch is rechecked; an allowed edit retains the frozen request",
    async (change) => {
      const op = await post();
      const barrier = outboundBarrier();
      const original = webhookTransport.postPinnedWebhook;
      vi.spyOn(webhookTransport, "postPinnedWebhook").mockImplementation(async (input) => {
        await barrier.wait();
        return original(input);
      });
      const work = dispatch();
      await barrier.reached;
      try {
        if (change === "delete") await caller.delete({ id: destinationId });
        else
          await caller.update({
            id: destinationId,
            name: "Webhook",
            url: "https://receiver.example/new",
            enabled: change !== "disable",
            authHeader: { name: "X-New-Auth", value: "new-auth-sentinel" },
          });
      } finally {
        barrier.release();
      }
      await work;
      if (change === "edit") {
        expect(await row(op.id)).toMatchObject({
          status: "sent",
          receipt: { destinationRevision: 1 },
        });
        const request = required(webhookRequests()[0]);
        expect(request.url).toBe("https://receiver.example/old");
        expect(request.headers.get("X-Receiver-Auth")).toBe("old-auth-sentinel");
        expect(request.headers.has("X-New-Auth")).toBe(false);
      } else {
        expect(await row(op.id)).toMatchObject({
          status: "pending",
          lastErrorCode: "not_sent",
        });
        expect(webhookFetch).not.toHaveBeenCalled();
      }
    },
  );

  it("serializes in-flight lifecycle notices and includes strictly increasing seq in lifecycle and Result bodies", async () => {
    const started = await lifecycle("started");
    const barrier = outboundBarrier();
    webhookFetch.mockImplementationOnce(async () => {
      await barrier.wait();
      return { status: 204, headers: new Headers(), body: null };
    });
    const work = dispatch();
    await barrier.reached;
    const needsInput = await db.transaction((tx) =>
      enqueueLifecycleOutboxOp(tx, {
        subject: { taskId: s.taskId, channelId },
        op: "status",
        payload: { op: "status", state: "needs_input", text: "Waiting for user" },
        actor: { kind: "system" },
        idempotencyKey: randomUUID(),
      }),
    );
    try {
      await dispatch();
      expect(webhookFetch).toHaveBeenCalledTimes(1);
    } finally {
      barrier.release();
    }
    await work;
    expect((await row(started.id)).status).toBe("sent");
    await ready(needsInput.id);
    await dispatch();
    const result = await webhookResult();
    const reopened = await lifecycle("reopened");
    await dispatch();
    await dispatch();
    expect((await row(result.id)).status).toBe("sent");
    expect((await row(reopened.id)).status).toBe("sent");
    expect(webhookRequests().map((request) => request.body.seq)).toEqual([1, 2, 3, 4]);
    expect(webhookRequests().map((request) => request.body.event)).toEqual([
      "lifecycle",
      "lifecycle",
      "result",
      "lifecycle",
    ]);
    expect(required(webhookRequests()[2]).body.result).toEqual({
      status: "completed",
      summary: "Result summary",
    });
  });

  it("sends a stored Result payload that still carries structured output byte for byte", async () => {
    const result = await webhookResult();
    const stored = { status: "completed", summary: "Result summary", structured: { answer: 42 } };
    await db
      .update(integrationOutbox)
      .set({
        payload: sql`jsonb_set(${integrationOutbox.payload}, '{result}', ${JSON.stringify(stored)}::jsonb)`,
      })
      .where(eq(integrationOutbox.id, result.id));
    await dispatch();
    expect((await row(result.id)).status).toBe("sent");
    expect(required(webhookRequests()[0]).body.result).toEqual(stored);
  });

  it("never automatically resends an unconfirmed webhook Result or arms convergence", async () => {
    const result = await webhookResult();
    webhookFetch.mockResolvedValue({ status: 503, headers: new Headers(), body: null });
    await dispatch();
    expect(await row(result.id)).toMatchObject({
      status: "unconfirmed",
      dueAt: null,
      reconcileDueAt: null,
    });
    const future = new Date(Date.now() + 86_400_000);
    await dispatch(future);
    const reconcile = createIntegrationOutboxReconcileJob(db);
    expect(await reconcile.claim(db, { limit: 32, now: future })).toEqual([]);
    expect(
      (
        await db.select().from(integrationOutbox).where(eq(integrationOutbox.channelId, channelId))
      ).map((op) => op.laneRole),
    ).toEqual(["terminal"]);
    expect(httpWebhookKind.outbound?.inPlaceStatus).toBeUndefined();
    expect(httpWebhookKind.outbound?.reconcile).toBeUndefined();
    expect(webhookFetch).toHaveBeenCalledTimes(1);
    expect(required(webhookRequests()[0]).body.seq).toBe(1);
  });
});

let lifecycleProviderRegistered = false;
function registerLifecycleProvider() {
  if (lifecycleProviderRegistered) return;
  registerFixtureProvider();
  registerAuthorityKind({
    ...getAuthorityKind("fixture_api_key"),
    kind: "lifecycle-fixture",
    acquireSendAuthority: (tx, destination) =>
      Promise.resolve(mintSendAuthorityProof(tx, destination)),
  });
  const kind = getIntegrationProvider("fixture-channel").channelKinds?.thread;
  if (!kind) throw new Error("missing lifecycle fixture kind");
  const outbound = {
    supportedOps: ["post", "status", "result_card"] as const,
    postable: true,
    handlers: {
      post: { dispatch: () => Promise.resolve({ sent: true as const, receipt: {} }) },
      status: { dispatch: () => Promise.resolve({ sent: true as const, receipt: {} }) },
      result_card: { dispatch: () => Promise.resolve({ sent: true as const, receipt: {} }) },
    },
    rootRequired: () => false,
    sendAuthorityKind: "lifecycle-fixture",
    sendFence: ({ projectId }: { projectId: string | null }) => ({
      authorityKind: "lifecycle-fixture",
      ...(projectId === null
        ? { projectId: null, subject: "connection_user" as const }
        : { projectId }),
      lockOwner: "lifecycle",
    }),
    recheckDestination: () => Promise.resolve({ ok: true as const }),
    label: () => "Lifecycle fixture",
  };
  registerIntegrationProvider({
    id: "lifecycle-fixture",
    source: "webhook",
    eventTypes: {},
    channelKinds: {
      thread: {
        ...kind,
        coordinateSchema: z.object({ connectionKey: z.string(), conversation: z.string() }),
        outbound,
      },
      status: {
        ...kind,
        coordinateSchema: z.object({ connectionKey: z.string(), conversation: z.string() }),
        kind: "status",
        outbound: { ...outbound, supportedOps: ["status"] },
      },
      card: {
        ...kind,
        coordinateSchema: z.object({ connectionKey: z.string(), conversation: z.string() }),
        kind: "card",
        outbound: { ...outbound, supportedOps: ["result_card"] },
      },
      silent: { ...kind, kind: "silent" },
    },
  });
  lifecycleProviderRegistered = true;
}
async function addLifecycleChannel(
  db: TestDb,
  taskId: string,
  values: Partial<typeof taskChannels.$inferInsert> = {},
) {
  registerLifecycleProvider();
  const id = randomUUID();
  await db.insert(taskChannels).values({
    id,
    taskId,
    provider: "lifecycle-fixture",
    kind: "thread",
    logicalKey: id,
    coordinates: { connectionKey: "lifecycle", conversation: id },
    result: true,
    side: false,
    privacy: "public",
    status: "active",
    ...values,
  });
  return id;
}
async function lifecycleOps(db: TestDb, taskId: string) {
  return db
    .select()
    .from(integrationOutbox)
    .where(eq(integrationOutbox.taskId, taskId))
    .orderBy(asc(integrationOutbox.lifecycleSeq));
}
async function taskForLifecycle(db: TestDb, taskId: string) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task) throw new Error("missing lifecycle task");
  return task;
}

async function seedProgressStatus(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  state: "started" | "needs_input" | "awaiting_review" | "reopened",
  transitionId: string,
) {
  const channels = await tx
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, task.id),
        eq(taskChannels.status, "active"),
        eq(taskChannels.result, true),
      ),
    );
  for (const channel of channels)
    await enqueueLifecycleOutboxOp(tx, {
      subject: { taskId: task.id, channelId: channel.id },
      op: "status",
      payload: { op: "status", state, text: "" },
      actor: { kind: "system" },
      idempotencyKey: `lifecycle:${task.id}:${state}:${transitionId}:${channel.id}`,
    });
}

describe("automatic terminal Result audience", () => {
  it("delivers one frozen Result to the origin and each checked channel, without closed-status prose", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const origin = await addLifecycleChannel(db, scaffold.taskId, { result: false });
      const checked = await addLifecycleChannel(db, scaffold.taskId);
      await addLifecycleChannel(db, scaffold.taskId, { result: false });
      await db
        .update(tasks)
        .set({ integrationOriginChannelKey: origin })
        .where(eq(tasks.id, scaffold.taskId));
      const task = await taskForLifecycle(db, scaffold.taskId);
      for (let replay = 0; replay < 2; replay++)
        await db.transaction((tx) =>
          armChannelTerminalResult(tx, task, "terminal", {
            status: "completed",
            summary: "Frozen Result",
          }),
        );
      const operations = await lifecycleOps(db, scaffold.taskId);
      expect(operations).toHaveLength(2);
      expect(operations.map((op) => op.channelId).sort()).toEqual([origin, checked].sort());
      for (const operation of operations)
        expect(operation).toMatchObject({
          op: "result_card",
          payload: { result: { status: "completed", summary: "Frozen Result" } },
        });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("keeps checked private recipients automatic after a private origin closes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const origin = await addLifecycleChannel(db, scaffold.taskId, {
        privacy: "private",
        ownerUserId: scaffold.userId,
        result: false,
      });
      const privateRecipient = await addLifecycleChannel(db, scaffold.taskId, {
        privacy: "private",
        ownerUserId: scaffold.userId,
      });
      await addLifecycleChannel(db, scaffold.taskId);
      await db
        .update(tasks)
        .set({ integrationOriginChannelKey: origin })
        .where(eq(tasks.id, scaffold.taskId));
      const task = await taskForLifecycle(db, scaffold.taskId);
      await db.transaction((tx) =>
        armChannelTerminalResult(tx, task, "private-close", {
          status: "completed",
          summary: "Private Result",
        }),
      );
      const initial = await lifecycleOps(db, scaffold.taskId);
      expect(initial.map((op) => op.channelId).sort()).toEqual([origin, privateRecipient].sort());
      await db
        .update(taskChannels)
        .set({ status: "closed", closedAt: new Date(), closedReason: "channel_archived" })
        .where(eq(taskChannels.id, origin));
      await db.transaction((tx) =>
        armChannelTerminalResult(tx, task, "private-after-close", {
          status: "completed",
          summary: "Next private Result",
        }),
      );
      const after = await lifecycleOps(db, scaffold.taskId);
      expect(after).toHaveLength(3);
      expect(
        after.filter(
          (op) =>
            "op" in op.payload &&
            op.payload.op === "result_card" &&
            op.payload.text === "Next private Result",
        ),
      ).toMatchObject([{ channelId: privateRecipient }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not deliver to unchecked conversational channels without an origin", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await addLifecycleChannel(db, scaffold.taskId, { result: false });
      const task = await taskForLifecycle(db, scaffold.taskId);
      await db.transaction((tx) =>
        armChannelTerminalResult(tx, task, "terminal", { status: "completed", summary: "Result" }),
      );
      expect(await lifecycleOps(db, scaffold.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("terminal Result status and card owner arming", () => {
  beforeEach(setupOutboundFixture);
  beforeEach(async () => {
    await db.update(taskChannels).set({ result: false }).where(eq(taskChannels.id, channelId));
    channelId = await channel("in_place");
  });
  afterEach(cleanupOutboundFixture);

  async function armTerminal(transitionId: string, summary = "Frozen Result") {
    const task = await taskForLifecycle(db, s.taskId);
    await db.transaction(async (tx) => {
      await enqueueLifecycleOutboxOp(tx, {
        subject: { taskId: task.id, channelId },
        op: "status",
        laneRole: "terminal",
        payload: { op: "status", state: "closed", text: "", outcome: "success" },
        actor: { kind: "system" },
        idempotencyKey: `result:${s.taskId}:${transitionId}:${channelId}:status`,
      });
      await enqueueLifecycleOutboxOp(tx, {
        subject: { taskId: task.id, channelId },
        op: "result_card",
        laneRole: "terminal",
        payload: { op: "result_card", text: summary, result: { status: "completed", summary } },
        actor: { kind: "system" },
        idempotencyKey: `result:${s.taskId}:${transitionId}:${channelId}`,
      });
    });
  }

  it("shares registered provider Result projection hooks across terminal and lifecycle arming", async () => {
    const provider = getIntegrationProvider("fixture-outbound");
    const kind = required(provider.channelKinds?.in_place);
    const spec = required(kind.outbound);
    const original = spec.armResultNotice;
    const originalDocumentRefresh = spec.refreshPublishedResultForDocument;
    const armResultNotice = vi.fn(() => Promise.resolve());
    const documentRefresh = vi.fn(() => Promise.resolve());
    spec.armResultNotice = armResultNotice;
    spec.refreshPublishedResultForDocument = documentRefresh;
    try {
      await channel("in_place");
      const task = await taskForLifecycle(db, s.taskId);
      const attemptId = ulid();
      await db.transaction((tx) =>
        armChannelTerminalResult(
          tx,
          task,
          "hook-close",
          { status: "completed", summary: "Frozen Result" },
          { hasResult: true, attemptId },
        ),
      );
      expect(armResultNotice).toHaveBeenCalledTimes(1);
      expect(armResultNotice).toHaveBeenLastCalledWith(expect.anything(), { attemptId });
      const ops = await lifecycleOps(db, s.taskId);
      expect(ops).toEqual([]);
      await bumpResultCards(db, attemptId);
      expect(armResultNotice).toHaveBeenCalledTimes(2);
      expect(armResultNotice).toHaveBeenLastCalledWith(db, { attemptId });
      await requestResultCardDeletion(db, attemptId);
      expect(armResultNotice).toHaveBeenCalledTimes(3);
      expect(armResultNotice).toHaveBeenLastCalledWith(db, { attemptId, deleted: true });
      const documentId = ulid();
      await bumpPublishedResultCardsForDocument(db, documentId);
      expect(documentRefresh).toHaveBeenCalledExactlyOnceWith(db, documentId);
    } finally {
      if (original) spec.armResultNotice = original;
      else delete spec.armResultNotice;
      if (originalDocumentRefresh) spec.refreshPublishedResultForDocument = originalDocumentRefresh;
      else delete spec.refreshPublishedResultForDocument;
    }
  });

  it("batches Result notices by transaction and discards a failed nested savepoint", async () => {
    const spec = required(
      required(getIntegrationProvider("fixture-outbound").channelKinds?.in_place).outbound,
    );
    const original = spec.armResultNotice;
    const hook = vi.fn<NonNullable<ChannelOutboundSpec["armResultNotice"]>>(() =>
      Promise.resolve(),
    );
    spec.armResultNotice = hook;
    const outerAttempt = ulid();
    const discardedAttempt = ulid();
    const committedAttempt = ulid();
    try {
      await db.transaction((tx) =>
        withResultNoticeBatch(tx, async () => {
          await bumpResultCards(tx, outerAttempt);
          await expect(
            tx.transaction((inner) =>
              withResultNoticeBatch(inner, async () => {
                await requestResultCardDeletion(inner, outerAttempt);
                await bumpResultCards(inner, discardedAttempt);
                throw new Error("rollback nested notice scope");
              }),
            ),
          ).rejects.toThrow("rollback nested notice scope");
          await tx.transaction((inner) =>
            withResultNoticeBatch(inner, async () => {
              await bumpResultCards(inner, outerAttempt);
              await bumpResultCards(inner, committedAttempt);
            }),
          );
          expect(hook).not.toHaveBeenCalled();
        }),
      );
      expect(hook).toHaveBeenCalledTimes(2);
      expect(hook).toHaveBeenNthCalledWith(1, expect.anything(), { attemptId: outerAttempt });
      expect(hook).toHaveBeenNthCalledWith(2, expect.anything(), { attemptId: committedAttempt });
      await bumpResultCards(db, discardedAttempt);
      expect(hook).toHaveBeenCalledTimes(3);
      expect(hook).toHaveBeenLastCalledWith(db, { attemptId: discardedAttempt });
    } finally {
      if (original) spec.armResultNotice = original;
      else delete spec.armResultNotice;
    }
  });

  it("arms and sends closed status before the Result card exactly once per terminal event", async () => {
    await armTerminal("close");
    await armTerminal("close");
    // The terminal sequence must beat the opposite UUID order at equal due times.
    await db
      .update(integrationOutbox)
      .set({ id: "ffffffff-ffff-4fff-8fff-ffffffffffff" })
      .where(and(eq(integrationOutbox.channelId, channelId), eq(integrationOutbox.op, "status")));
    await db
      .update(integrationOutbox)
      .set({ id: "00000000-0000-4000-8000-000000000000" })
      .where(
        and(eq(integrationOutbox.channelId, channelId), eq(integrationOutbox.op, "result_card")),
      );
    const ops = await lifecycleOps(db, s.taskId);
    expect(ops.map((op) => ({ op: op.op, seq: op.lifecycleSeq, lane: op.laneRole }))).toEqual([
      { op: "status", seq: 1, lane: "terminal" },
      { op: "result_card", seq: 2, lane: "terminal" },
    ]);
    expect(ops[0]?.payload).toMatchObject({
      op: "status",
      state: "closed",
      text: "",
      outcome: "success",
      snapshot: { phase: "setup" },
    });
    expect(ops[1]?.payload).toMatchObject({
      op: "result_card",
      text: "Frozen Result",
      result: { status: "completed", summary: "Frozen Result" },
    });
    expect(ops.map((op) => op.idempotencyKey)).toEqual([
      `result:${s.taskId}:close:${channelId}:status`,
      `result:${s.taskId}:close:${channelId}`,
    ]);
    expect(ops[0]?.dueAt).toEqual(ops[1]?.dueAt);
    await dispatch();
    expect(fixtureOutboundControls.calls.map((op) => op.id)).toEqual(ops.map((op) => op.id));
    expect((await lifecycleOps(db, s.taskId)).every((op) => op.status === "sent")).toBe(true);
    await armTerminal("close");
    await dispatch();
    expect(await lifecycleOps(db, s.taskId)).toHaveLength(2);
    expect(fixtureOutboundControls.calls).toHaveLength(2);
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0]?.lifecycleSeq,
    ).toBe(2);
  });

  it("keeps due-time priority and enforces terminal order even when the card is claimed first", async () => {
    await armTerminal("close");
    const [closed, card] = await lifecycleOps(db, s.taskId);
    const statusId = required(closed).id;
    const cardId = required(card).id;
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(2) })
      .where(eq(integrationOutbox.id, statusId));
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(1) })
      .where(eq(integrationOutbox.id, cardId));
    const job = createIntegrationOutboxDispatchJob(db);
    const claims = await job.claim(db, { limit: 32 });
    expect(claims.map((op) => op.id)).toEqual([cardId, statusId]);
    for (const claim of claims) await job.run(claim);
    expect((await row(cardId)).status).toBe("pending");
    expect((await row(statusId)).status).toBe("sent");
    await dispatch();
    expect(fixtureOutboundControls.calls.map((op) => op.id)).toEqual([statusId, cardId]);
  });

  it("does not emit prose for a status-only conversational origin", async () => {
    await db.update(taskChannels).set({ result: false }).where(eq(taskChannels.taskId, s.taskId));
    const statusId = await addLifecycleChannel(db, s.taskId, { kind: "status", result: false });
    await db
      .update(tasks)
      .set({ integrationOriginChannelKey: statusId })
      .where(eq(tasks.id, s.taskId));
    const task = await taskForLifecycle(db, s.taskId);
    await db.transaction((tx) =>
      armChannelTerminalResult(tx, task, "status-close", {
        status: "completed",
        summary: "Result",
      }),
    );
    expect(await lifecycleOps(db, s.taskId)).toEqual([]);
  });

  it.each([
    { status: "completed", hasResult: false, outcome: "success" },
    { status: "cancelled", hasResult: true, outcome: "abandoned" },
    { status: "failed", hasResult: true, outcome: "error" },
  ] as const)(
    "does not emit closed prose for $status with hasResult=$hasResult",
    async (result) => {
      const task = await taskForLifecycle(db, s.taskId);
      await db.transaction((tx) =>
        armChannelTerminalResult(
          tx,
          task,
          "fallback",
          { status: result.status, summary: "Terminal outcome" },
          { hasResult: result.hasResult },
        ),
      );
      const ops = await lifecycleOps(db, s.taskId);
      expect(ops).toMatchObject(
        result.status === "failed"
          ? [{ op: "post", payload: { text: "Task failed: Terminal outcome" } }]
          : [],
      );
    },
  );

  it("preserves ordered terminal pairs and supersedes obsolete notices across close/reopen/close", async () => {
    const task = await taskForLifecycle(db, s.taskId);
    await db.transaction((tx) => seedProgressStatus(tx, task, "needs_input", "question"));
    await armTerminal("close-one", "First Result");
    await db.transaction((tx) => seedProgressStatus(tx, task, "reopened", "reopen"));
    await armTerminal("close-two", "Second Result");
    await armTerminal("close-one", "First Result");
    await armTerminal("close-two", "Second Result");
    await dispatch();
    const ops = await lifecycleOps(db, s.taskId);
    expect(ops.map((op) => op.lifecycleSeq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(ops.map((op) => op.status)).toEqual([
      "superseded",
      "sent",
      "sent",
      "superseded",
      "sent",
      "sent",
    ]);
    expect(fixtureOutboundControls.calls.map((op) => op.lifecycleSeq)).toEqual([2, 3, 5, 6]);
    expect(fixtureOutboundControls.calls.map((op) => op.payload)).toMatchObject([
      { state: "closed", outcome: "success" },
      { op: "result_card", result: { summary: "First Result" } },
      { state: "closed", outcome: "success" },
      { op: "result_card", result: { summary: "Second Result" } },
    ]);
  });

  it.each([false, true])(
    "converges the latest status rather than the card (reopened=%s)",
    async (reopened) => {
      await db.update(taskChannels).set({ result: false }).where(eq(taskChannels.id, channelId));
      channelId = await channel("in_place");
      const task = await taskForLifecycle(db, s.taskId);
      await db.transaction((tx) => seedProgressStatus(tx, task, "needs_input", "question"));
      const older = required((await lifecycleOps(db, s.taskId))[0]);
      let remote = older.payload;
      fixtureOutboundControls.dispatch = (op) => {
        if (op.id === older.id) return Promise.resolve({ ambiguous: true });
        if (op.op === "status") remote = op.payload;
        return Promise.resolve({ sent: true });
      };
      fixtureOutboundControls.applyLatest = (payload) => {
        expect(payload).toMatchObject({ op: "status" });
        remote = payload;
        return Promise.resolve({ sent: true });
      };
      await dispatch();
      expect((await row(older.id)).status).toBe("unconfirmed");
      await armTerminal("close");
      await dispatch();
      if (reopened) {
        await db.transaction((tx) => seedProgressStatus(tx, task, "reopened", "reopen"));
        await dispatch();
      }
      expect(remote).toMatchObject({ state: reopened ? "reopened" : "closed" });
      remote = older.payload;
      const convergence = required(
        (await lifecycleOps(db, s.taskId)).find((op) => op.laneRole === "converge"),
      );
      await dispatch(required(convergence.dueAt));
      expect((await row(convergence.id)).status).toBe("sent");
      expect(remote).toMatchObject({ op: "status", state: reopened ? "reopened" : "closed" });
      expect(fixtureOutboundControls.applications).toMatchObject([
        { seq: reopened ? 4 : 2, payload: { state: reopened ? "reopened" : "closed" } },
      ]);
      expect(fixtureOutboundControls.calls.filter((op) => op.id === older.id)).toHaveLength(1);
    },
  );
});

describe("outbound-bearing caller retry boundaries (S3)", () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  beforeAll(() => {
    trace.setGlobalTracerProvider(provider);
  });
  afterAll(async () => {
    await provider.shutdown();
    trace.disable();
  });
  it("contains an injected DB failure after terminal enqueue in errors, logs and exception spans", async () => {
    const { db, pglite } = await createTestDatabase();
    const sentinel = "plain-private-terminal-payload";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let raw: Error | undefined;
    const original = lifecycleArming.armChannelTerminalResult;
    const hook = vi
      .spyOn(lifecycleArming, "armChannelTerminalResult")
      .mockImplementation(async (...args) => {
        await original(args[0], args[1], args[2], { status: "completed", summary: sentinel });
        try {
          await args[0].execute(sql`select ${sentinel}::integer`);
        } catch (error) {
          if (error instanceof Error) raw = error;
          throw error;
        }
      });
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const origin = await addLifecycleChannel(db, s.taskId);
      await db
        .update(tasks)
        .set({ integrationOriginChannelKey: origin })
        .where(eq(tasks.id, s.taskId));
      exporter.reset();
      const close = withSpan("test.outbox.terminal", {}, () =>
        claimTaskCloseTransition(db, s.taskId, {
          status: "failed",
          cause: "runtime",
          commandId: "safe-terminal-failure",
          ingress: "scheduler",
          failureReason: sentinel,
        }),
      );
      let surfaced: Error | undefined;
      try {
        await close;
      } catch (error) {
        if (error instanceof Error) surfaced = error;
      }
      expect(inspect(raw, { depth: null })).toContain(sentinel);
      expect(surfaced?.message).toBe("outbox_failed");
      expect(surfaced?.cause).toBeUndefined();
      expect(inspect(surfaced, { depth: null })).not.toContain(sentinel);
      expect(inspect([warn.mock.calls, errorLog.mock.calls], { depth: null })).not.toContain(
        sentinel,
      );
      const terminalSpan = exporter
        .getFinishedSpans()
        .find((span) => span.name === "test.outbox.terminal");
      expect(terminalSpan).toBeDefined();
      expect(terminalSpan?.events.some((event) => event.name === "exception")).toBe(true);
      expect(
        JSON.stringify(
          exporter.getFinishedSpans().map((span) => ({
            attributes: span.attributes,
            events: span.events,
            status: span.status,
          })),
        ),
      ).not.toContain(sentinel);
      expect(await lifecycleOps(db, s.taskId)).toHaveLength(0);
    } finally {
      hook.mockRestore();
      warn.mockRestore();
      errorLog.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps serialization retries intact and sanitizes exhausted payload-bearing errors", async () => {
    const { db, pglite } = await createTestDatabase();
    const sentinel = "plain-private-outbound-sentinel";
    try {
      let attempts = 0;
      const retry = () =>
        withNotificationPublicationTransaction(db, (tx) => {
          markOutboxBearingTx(tx);
          attempts++;
          if (attempts < 2)
            return Promise.reject(Object.assign(new Error(sentinel), { code: "40001" }));
          return Promise.resolve("committed");
        });
      await expect(
        withDbRetry(retry, { sleep: () => Promise.resolve(), random: () => 0 }),
      ).resolves.toBe("committed");
      expect(attempts).toBe(2);
      const exhausted = withDbRetry(
        () =>
          withNotificationPublicationTransaction(db, async (tx) => {
            markOutboxBearingTx(tx);
            await tx.execute(sql`select 1`);
            throw Object.assign(new Error(sentinel), { code: "40001" });
          }),
        { maxRetries: 1, sleep: () => Promise.resolve(), random: () => 0 },
      );
      await expect(exhausted).rejects.toMatchObject({ message: "outbox_failed" });
      try {
        await exhausted;
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        expect(error.cause).toBeUndefined();
      }
      const original = Object.assign(new Error("unmarked"), { code: "40001" });
      await expect(withDbRetry(() => Promise.reject(original), { maxRetries: 0 })).rejects.toBe(
        original,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("contains errors after successful marked work without contaminating sibling or later requests", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const sentinel = "private-nondb-after-commit";
      const unmarked = new Error("original sibling");
      const marked = withOutboxRetryBoundary(async () => {
        await withNotificationPublicationTransaction(db, async (tx) => {
          markOutboxBearingTx(tx);
          await tx.execute(sql`select 1`);
        });
        throw new Error(sentinel);
      });
      const sibling = withOutboxRetryBoundary(() => Promise.reject(unmarked));
      const results = await Promise.allSettled([marked, sibling]);
      expect(results[0]).toMatchObject({
        status: "rejected",
        reason: { message: "outbox_failed" },
      });
      expect(results[1]).toMatchObject({ status: "rejected", reason: unmarked });
      await expect(withOutboxRetryBoundary(() => Promise.reject(unmarked))).rejects.toBe(unmarked);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("lifecycle dispatch lane (S3)", () => {
  beforeEach(setupOutboundFixture);
  afterEach(cleanupOutboundFixture);

  async function armState(
    event: "started" | "needs_input" | "awaiting_review" | "reopened",
    transitionId = randomUUID(),
  ) {
    const task = await taskForLifecycle(db, s.taskId);
    await db.transaction((tx) => seedProgressStatus(tx, task, event, transitionId));
    return required(
      (await lifecycleOps(db, s.taskId)).find(
        (op) => op.idempotencyKey === `lifecycle:${s.taskId}:${event}:${transitionId}:${channelId}`,
      ),
    );
  }
  async function enqueueSingleTerminalCard(summary = "Frozen Result", transitionId = randomUUID()) {
    const task = await taskForLifecycle(db, s.taskId);
    await db.transaction((tx) =>
      enqueueLifecycleOutboxOp(tx, {
        subject: { taskId: task.id, channelId },
        op: "result_card",
        laneRole: "terminal",
        payload: { op: "result_card", text: summary, result: { status: "completed", summary } },
        actor: { kind: "system" },
        idempotencyKey: `result:${s.taskId}:${transitionId}:${channelId}`,
      }),
    );
    return required(
      (await lifecycleOps(db, s.taskId)).find(
        (op) => op.idempotencyKey === `result:${s.taskId}:${transitionId}:${channelId}`,
      ),
    );
  }
  async function makeDue(id: string) {
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0), retryAfter: null })
      .where(eq(integrationOutbox.id, id));
  }
  async function converge() {
    const item = required(
      (await lifecycleOps(db, s.taskId)).find(
        (op) => op.channelId === channelId && op.laneRole === "converge" && op.status === "pending",
      ),
    );
    const dueAt = required(item.dueAt);
    const job = createIntegrationOutboxDispatchJob(db);
    const claims = await job.claim(db, { limit: 32, now: dueAt });
    expect(claims.map((claim) => claim.id)).toContain(item.id);
    for (const claim of claims) await job.run(claim);
    expect((await row(item.id)).status).toBe("sent");
  }

  it("holds a newer owner notice behind an in-flight predecessor and sends it last", async () => {
    const first = await armState("started");
    const barrier = outboundBarrier();
    fixtureOutboundControls.dispatch = async (op) => {
      if (op.id === first.id) await barrier.wait();
      return { sent: true };
    };
    const job = createIntegrationOutboxDispatchJob(db);
    const running = job.run(required((await job.claim(db, { limit: 1 }))[0]));
    try {
      await barrier.reached;
      const newer = await armState("needs_input");
      const explicit = await post("Explicit agent reply");
      await dispatch();
      expect((await row(newer.id)).status).toBe("pending");
      expect((await row(newer.id)).attempts).toBe(0);
      expect((await row(explicit.id)).status).toBe("sent");
      expect((await row(explicit.id)).lifecycleSeq).toBeNull();
      expect(fixtureOutboundControls.calls.map((op) => op.id)).toEqual([first.id, explicit.id]);
      barrier.release();
      await running;
      await makeDue(newer.id);
      await dispatch();
      expect(fixtureOutboundControls.calls.filter((op) => op.laneRole).map((op) => op.id)).toEqual([
        first.id,
        newer.id,
      ]);
      expect((await row(newer.id)).status).toBe("sent");
    } finally {
      barrier.release();
      await running;
    }
  });

  it("supersedes pending needs_input at successful close without suppressing the terminal Result", async () => {
    const waiting = await armState("needs_input");
    const result = await enqueueSingleTerminalCard();
    await dispatch();
    expect((await row(waiting.id)).status).toBe("superseded");
    expect((await row(result.id)).status).toBe("sent");
    expect(fixtureOutboundControls.calls.map((op) => op.id)).toEqual([result.id]);
    expect(fixtureOutboundControls.calls[0]?.payload).toMatchObject({
      op: "result_card",
      text: "Frozen Result",
    });
  });

  it.each(["sent", "unconfirmed", "sending"] as const)(
    "supersedes a retried older status below the lane's %s high-water",
    async (newerStatus) => {
      const older = await armState("started");
      fixtureOutboundControls.dispatch = () =>
        Promise.resolve({ rejected: true, code: "provider_rejected" });
      await dispatch();
      expect((await row(older.id)).status).toBe("failed");
      const terminal = await enqueueSingleTerminalCard();
      fixtureOutboundControls.dispatch = () => Promise.resolve({ sent: true });
      await dispatch();
      expect((await row(terminal.id)).status).toBe("sent");
      if (newerStatus !== "sent")
        await db
          .update(integrationOutbox)
          .set({ status: newerStatus })
          .where(eq(integrationOutbox.id, terminal.id));
      await caller().retry({ opId: older.id });
      await dispatch();
      expect((await row(older.id)).status).toBe("superseded");
      expect(fixtureOutboundControls.calls.map((op) => op.id)).toEqual([older.id, terminal.id]);
    },
  );
  it("supersedes an explicitly resent older status after a newer terminal send", async () => {
    const older = await armState("started");
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    const terminal = await enqueueSingleTerminalCard();
    fixtureOutboundControls.dispatch = () => Promise.resolve({ sent: true });
    await dispatch();
    await caller().resend({ opId: older.id });
    await dispatch();
    expect((await row(older.id)).status).toBe("superseded");
    expect(fixtureOutboundControls.calls.map((op) => op.id)).toEqual([older.id, terminal.id]);
  });
  it("delivers a repaired terminal Result even below a newer sent lifecycle sequence", async () => {
    const terminal = await enqueueSingleTerminalCard();
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({ rejected: true, code: "provider_rejected" });
    await dispatch();
    const newer = await armState("reopened");
    fixtureOutboundControls.dispatch = () => Promise.resolve({ sent: true });
    await dispatch();
    expect((await row(newer.id)).status).toBe("sent");
    await caller().retry({ opId: terminal.id });
    await dispatch();
    expect((await row(terminal.id)).status).toBe("sent");
    expect(fixtureOutboundControls.calls.map((op) => op.id)).toEqual([
      terminal.id,
      newer.id,
      terminal.id,
    ]);
  });
  it("delivers a close before a queued reopen and keeps reopened as the final state", async () => {
    const result = await enqueueSingleTerminalCard();
    const reopened = await armState("reopened");
    for (let attempt = 0; attempt < 3 && (await row(reopened.id)).status === "pending"; attempt++) {
      await makeDue(reopened.id);
      await dispatch();
    }
    expect(fixtureOutboundControls.calls.map((op) => op.id)).toEqual([result.id, reopened.id]);
    expect(fixtureOutboundControls.calls.at(-1)?.payload).toMatchObject({ state: "reopened" });
    expect((await row(reopened.id)).lifecycleSeq).toBe(2);
  });

  it("preserves both terminal Results through two close/reopen cycles in the same lane", async () => {
    const started = await armState("started");
    const close1 = await enqueueSingleTerminalCard("First Result");
    const reopen1 = await armState("reopened");
    const close2 = await enqueueSingleTerminalCard("Second Result");
    const reopen2 = await armState("reopened");
    for (let attempt = 0; attempt < 5 && (await row(reopen2.id)).status === "pending"; attempt++) {
      for (const op of [close1, reopen1, close2, reopen2])
        if ((await row(op.id)).status === "pending") await makeDue(op.id);
      await dispatch();
    }
    expect(fixtureOutboundControls.calls.map((op) => op.id)).toEqual([
      close1.id,
      close2.id,
      reopen2.id,
    ]);
    expect((await row(started.id)).status).toBe("superseded");
    expect((await row(reopen1.id)).status).toBe("superseded");
    expect(
      fixtureOutboundControls.calls
        .filter((op) => op.laneRole === "terminal")
        .map((op) => op.lifecycleSeq),
    ).toEqual([2, 4]);
    expect((await row(reopen2.id)).lifecycleSeq).toBe(5);
  });

  it("lets the successor proceed after lease expiry and repairs the older late remote write", async () => {
    await db.update(taskChannels).set({ status: "closed" }).where(eq(taskChannels.id, channelId));
    channelId = await channel("in_place");
    const older = await armState("started");
    const barrier = outboundBarrier();
    let remote: { payload: typeof older.payload; seq: number } | undefined;
    fixtureOutboundControls.dispatch = async (op) => {
      if (op.id === older.id) await barrier.wait();
      remote = { payload: op.payload, seq: required(op.lifecycleSeq) };
      return { sent: true };
    };
    fixtureOutboundControls.applyLatest = (payload, seq) => {
      remote = { payload, seq };
      return Promise.resolve({ sent: true });
    };
    const job = createIntegrationOutboxDispatchJob(db);
    const running = job.run(required((await job.claim(db, { limit: 1 }))[0]));
    try {
      await barrier.reached;
      const newer = await armState("needs_input");
      await db
        .update(integrationOutbox)
        .set({ claimExpiresAt: new Date(0) })
        .where(eq(integrationOutbox.id, older.id));
      await dispatch();
      expect((await row(older.id)).status).toBe("unconfirmed");
      expect(["pending", "sent"]).toContain((await row(newer.id)).status);
      // Recovery can wake the successor after this poll's sampled database cutoff.
      await dispatch();
      expect((await row(newer.id)).status).toBe("sent");
      expect(fixtureOutboundControls.calls.filter((op) => op.id === newer.id)).toHaveLength(1);
      expect(remote).toMatchObject({ seq: 2, payload: { state: "needs_input" } });
      barrier.release();
      await running;
      expect(remote).toMatchObject({ seq: 1, payload: { state: "started" } });
      expect((await row(older.id)).status).toBe("unconfirmed");
      await converge();
      expect(remote).toMatchObject({ seq: 2, payload: { state: "needs_input" } });
      expect(fixtureOutboundControls.calls.filter((op) => op.id === older.id)).toHaveLength(1);
    } finally {
      barrier.release();
      await running;
    }
  });

  it("repairs the newest state after an ambiguous predecessor lands during its grace window", async () => {
    await db.update(taskChannels).set({ status: "closed" }).where(eq(taskChannels.id, channelId));
    channelId = await channel("in_place");
    const older = await armState("started");
    let remote: { payload: typeof older.payload; seq: number } | undefined;
    fixtureOutboundControls.dispatch = (op) => {
      if (op.id === older.id) return Promise.resolve({ ambiguous: true });
      remote = { payload: op.payload, seq: required(op.lifecycleSeq) };
      return Promise.resolve({ sent: true });
    };
    fixtureOutboundControls.applyLatest = (payload, seq) => {
      remote = { payload, seq };
      return Promise.resolve({ sent: true });
    };
    await dispatch();
    expect((await row(older.id)).status).toBe("unconfirmed");
    const convergence = required(
      (await lifecycleOps(db, s.taskId)).find(
        (op) => op.channelId === channelId && op.laneRole === "converge",
      ),
    );
    const newer = await armState("needs_input");
    await dispatch();
    expect((await row(newer.id)).status).toBe("sent");
    expect(required((await row(newer.id)).sentAt).getTime()).toBeLessThan(
      required(convergence.dueAt).getTime(),
    );
    remote = { payload: older.payload, seq: required(older.lifecycleSeq) };
    expect(remote.payload).toMatchObject({ state: "started" });
    await converge();
    expect(remote).toMatchObject({ seq: 2, payload: { state: "needs_input" } });
    expect(fixtureOutboundControls.applications).toMatchObject([
      { seq: 2, payload: { state: "needs_input" } },
    ]);
  });
});

describe("last Result channel closure notice", () => {
  beforeEach(setupOutboundFixture);
  afterEach(cleanupOutboundFixture);
  it("records one notice only for the last active Result channel and preserves uncertain sends", async () => {
    const other = await channel();
    const pending = await post("pending");
    const sending = await post("sending");
    const uncertain = await post("uncertain");
    await db
      .update(integrationOutbox)
      .set({ status: "sending", claimToken: "live", claimExpiresAt: new Date(Date.now() + 60000) })
      .where(eq(integrationOutbox.id, sending.id));
    await db
      .update(integrationOutbox)
      .set({ status: "unconfirmed", dueAt: null })
      .where(eq(integrationOutbox.id, uncertain.id));
    const before = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    await db.transaction((tx) => closeTaskChannel(tx, channelId, "archived"));
    expect(
      await db.select().from(events).where(eq(events.eventType, "TaskResultChannelLost")),
    ).toHaveLength(0);
    expect(await row(pending.id)).toMatchObject({ status: "failed", lastErrorCode: "archived" });
    expect(await row(sending.id)).toMatchObject({ status: "sending", claimToken: "live" });
    expect(await row(uncertain.id)).toMatchObject({ status: "unconfirmed" });
    await db.transaction((tx) => closeTaskChannel(tx, other, "bot_removed"));
    await db.transaction((tx) => closeTaskChannel(tx, other, "bot_removed"));
    const notices = await db
      .select()
      .from(events)
      .where(eq(events.eventType, "TaskResultChannelLost"));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.payload).toEqual({
      type: "TaskResultChannelLost",
      channelId: other,
      reason: "bot_removed",
    });
    expect(notices[0]?.dedupeKey).toBe("result-channel-lost:" + other);
    expect(await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId))).toEqual(
      before,
    );
  });
  it("rolls the channel and notice back with its caller", async () => {
    await expect(
      db.transaction(async (tx) => {
        await closeTaskChannel(tx, channelId, "archived");
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0]?.status,
    ).toBe("active");
    expect(
      await db.select().from(events).where(eq(events.eventType, "TaskResultChannelLost")),
    ).toHaveLength(0);
  });
});

describe("S0-BCD provider checkpoints", () => {
  beforeEach(setupOutboundFixture);
  afterEach(cleanupOutboundFixture);

  it("persists each dispatch step and supplies the final checkpoint to read-only reconciliation", async () => {
    const op = await post("checkpoint sentinel text");
    fixtureOutboundControls.dispatch = async (claimed, _destination, ctx) => {
      await ctx.checkpoint({ stage: "allocating" });
      expect((await row(claimed.id)).providerCheckpoint).toEqual({ stage: "allocating" });
      await ctx.checkpoint({ stage: "allocated", fileId: "file-sentinel" });
      await ctx.checkpoint({ stage: "uploaded", fileId: "file-sentinel" });
      return { ambiguous: true };
    };
    await dispatch();
    expect((await row(op.id)).status).toBe("unconfirmed");
    const seen: (typeof op.providerCheckpoint)[] = [];
    fixtureOutboundControls.reconcile = (_op, _destination, ctx) => {
      expect(ctx).not.toHaveProperty("checkpoint");
      seen.push(ctx.providerCheckpoint);
      return Promise.resolve({ found: true, providerMessageId: "completed-file", receipt: {} });
    };
    const job = createIntegrationOutboxReconcileJob(db);
    for (const claimed of await job.claim(db, { limit: 32 })) await job.run(claimed);
    expect(seen).toEqual([{ stage: "uploaded", fileId: "file-sentinel" }]);
    expect((await row(op.id)).status).toBe("sent");
    const listed = await listLoopOperations(db, caller(), { taskId: s.taskId });
    expect(JSON.stringify(listed)).not.toMatch(
      /checkpoint sentinel|file-sentinel|providerCheckpoint/,
    );
  });

  it("fences stale tokens, wrong accounts, expired claims, settled and repaired operations", async () => {
    const op = await post();
    const job = createIntegrationOutboxDispatchJob(db);
    const claimed = required(
      (await job.claim(db, { limit: 32 })).find((claim) => claim.id === op.id),
    );
    // Preparation commits sending before the adapter is allowed to checkpoint.
    fixtureOutboundControls.dispatch = async (sending, _destination, ctx) => {
      await ctx.checkpoint({ stage: "live" });
      await expect(
        writeProviderCheckpoint(db, { ...sending, claimToken: randomUUID() }, {}),
      ).rejects.toMatchObject({ code: "lease_lost" });
      await expect(
        writeProviderCheckpoint(db, { ...sending, accountId: randomUUID() }, {}),
      ).rejects.toMatchObject({ code: "lease_lost" });
      await db
        .update(integrationOutbox)
        .set({ resolution: "dismissed" })
        .where(eq(integrationOutbox.id, sending.id));
      await expect(ctx.checkpoint({ stage: "resolved" })).rejects.toMatchObject({
        code: "lease_lost",
      });
      await db
        .update(integrationOutbox)
        .set({ resolution: null })
        .where(eq(integrationOutbox.id, sending.id));
      await db
        .update(integrationOutbox)
        .set({ claimExpiresAt: new Date(0) })
        .where(eq(integrationOutbox.id, sending.id));
      await expect(ctx.checkpoint({ stage: "late" })).rejects.toMatchObject({ code: "lease_lost" });
      return { ambiguous: true };
    };
    await expect(writeProviderCheckpoint(db, claimed, {})).rejects.toMatchObject({
      code: "lease_lost",
    });
    await job.run(claimed);
    expect((await row(op.id)).providerCheckpoint).toEqual({ stage: "live" });
  });

  it("rejects oversize and non-JSON state with payload-free failures", async () => {
    const op = await post();
    const cycle: { nested?: object } = {};
    cycle.nested = cycle;
    const invalid = [
      { text: "x".repeat(MAX_PROVIDER_CHECKPOINT_BYTES) },
      { bad: undefined },
      { bad: () => "secret sentinel" },
      { bad: BigInt(1) },
      { bad: NaN },
      { bad: new Date() },
      { bad: "\u0000secret sentinel" },
      { bad: "\ud800" },
      cycle,
    ];
    for (const value of invalid) {
      const caught = await writeProviderCheckpoint(db, op, value as never).catch(
        (error: Error) => error,
      );
      expect(caught).toMatchObject({ code: "invalid_payload", message: "invalid_payload" });
      expect(caught).not.toHaveProperty("cause");
      expect(inspect(caught)).not.toContain("secret sentinel");
    }
    expect((await row(op.id)).providerCheckpoint).toBeNull();
  });

  it("retains checkpoints on explicit resend and clears them on receipt compaction", async () => {
    const op = await post();
    fixtureOutboundControls.dispatch = async (_claimed, _destination, ctx) => {
      await ctx.checkpoint({ stage: "uploaded", fileId: "durable-file" });
      return { ambiguous: true };
    };
    await dispatch();
    await caller().resend({ opId: op.id });
    expect((await row(op.id)).providerCheckpoint).toEqual({
      stage: "uploaded",
      fileId: "durable-file",
    });
    fixtureOutboundControls.dispatch = async (_claimed, _destination, ctx) => {
      await ctx.checkpoint({ stage: "completed", fileId: "durable-file" });
      return { sent: true };
    };
    await dispatch();
    expect(await row(op.id)).toMatchObject({
      status: "sent",
      resolution: null,
      resendCount: 1,
      providerCheckpoint: { stage: "completed", fileId: "durable-file" },
    });

    const upload = await db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: s.taskId, channelId },
        op: "upload",
        payload: { op: "upload", ref: "artifact:fixture" },
        actor: { kind: "system" },
        idempotencyKey: randomUUID(),
      }),
    );
    await db
      .update(integrationOutbox)
      .set({
        status: "sent",
        providerCheckpoint: { stage: "uploaded", fileId: "compact-file" },
        updatedAt: new Date(0),
      })
      .where(eq(integrationOutbox.id, upload.id));
    await pruneIntegrationOutbox(db);
    expect((await row(upload.id)).providerCheckpoint).toBeNull();
  });
  it("fences checkpoints in the applyLatest dispatch context", async () => {
    channelId = await channel("in_place");
    const transition = await lifecycle("started");
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    const convergence = required(
      (await lifecycleOps(db, s.taskId)).find(
        (op) => op.channelId === channelId && op.laneRole === "converge",
      ),
    );
    const latest = required(
      getIntegrationProvider("fixture-outbound").channelKinds?.in_place?.outbound?.inPlaceStatus,
    );
    const apply = vi
      .spyOn(latest, "applyLatest")
      .mockImplementation(async (_payload, _seq, _destination, ctx) => {
        await ctx.checkpoint({ stage: "latest" });
        return { sent: true };
      });
    try {
      const job = createIntegrationOutboxDispatchJob(db);
      const claims = await job.claim(db, { limit: 32, now: required(convergence.dueAt) });
      for (const claimed of claims) await job.run(claimed);
      expect(apply).toHaveBeenCalledOnce();
      expect((await row(convergence.id)).providerCheckpoint).toEqual({ stage: "latest" });
      expect((await row(transition.id)).providerCheckpoint).toBeNull();
    } finally {
      apply.mockRestore();
    }
  });
});

// S0-A connection-only subjects never acquire task or project routing authority.
describe("S0-A connection identity outbox", () => {
  beforeEach(setupOutboundFixture);
  beforeEach(() => {
    registerFixtureIdentityProvider();
  });
  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });
  async function heldPrompt() {
    const loop = await profile(undefined, true, "fixture-identity");
    await db
      .update(projectLoops)
      .set({ currentRevisionId: loop.revision })
      .where(eq(projectLoops.id, loop.id));
    await db.insert(projectSubscriptions).values({
      accountId: s.accountId,
      projectId: s.projectId,
      loopId: loop.id,
      provider: "fixture-identity",
      eventTypes: ["fresh"],
      connectionKey: key,
      authorityKind: "fixture_api_key",
      authorityConfig: { id: key },
      payloadSchemas: loop.config.trigger.payloadSchemas,
    });
    await db.transaction((tx) =>
      setConnectionDefaultProject(
        tx,
        {
          accountId: s.accountId,
          provider: "fixture-identity",
          connectionKey: key,
        },
        s.projectId,
      ),
    );
    const occurrence = fixtureOccurrence(s.accountId, key, {
      provider: "fixture-identity",
      subjectKey: randomUUID(),
      subjectRevision: "1",
    });
    occurrence.envelope = {
      ...occurrence.envelope,
      provider: "fixture-identity",
      type: "fresh",
      actor: { providerUserId: "speaker", isBot: false, machine: false },
    };
    const admission = await db.transaction((tx) => admitInboxOccurrence(tx, occurrence));
    await processIntegrationDelivery(db, required(admission.deliveryId));
    return required((await db.select().from(integrationOutbox))[0]);
  }
  it("rejects every ordinary op and mismatched hold payload on the connection subject", async () => {
    const prompt = await heldPrompt();
    const subject = {
      kind: "connection_user" as const,
      connection: prompt.destination.connection,
      authorization: { identity_hold: required(prompt.identityHoldId) },
      recipientProviderUserId: required(prompt.recipientProviderUserId),
      originChannel: null,
    };
    await expect(
      db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject,
          op: "post",
          payload: { op: "post", text: "not allowed" },
          actor: { kind: "system" },
          idempotencyKey: randomUUID(),
        }),
      ),
    ).rejects.toMatchObject({ code: "unsupported_op" });
    await expect(
      db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject,
          op: "identity_prompt",
          payload: { op: "identity_prompt", holdId: randomUUID(), reason: "identity_required" },
          actor: { kind: "system" },
          idempotencyKey: randomUUID(),
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_payload" });
    expect(await db.select().from(integrationOutbox)).toHaveLength(1);
  });
  it("binds send proof to exact connection, recipient, origin, hold and op", async () => {
    const prompt = await heldPrompt();
    await db.transaction(async (tx) => {
      await prepareOutboxAccountAuthority(tx, prompt);
      const input = await readOutboundDestination(tx, prompt);
      if (input.subject !== "connection_user") throw new Error("Missing connection subject");
      const proof = await acquireOutboxSendAuthority(tx, input);
      assertSendAuthorityProof(tx, input, proof);
      for (const replacement of [
        { ...input, recipientProviderUserId: "another" },
        { ...input, authorization: { identity_hold: randomUUID() } },
        { ...input, originChannel: "another" },
        { ...input, connection: { ...input.connection, connectionKey: "another" } },
        { ...input, outboxRow: { ...prompt, op: "post" as const } },
      ])
        expect(() => {
          assertSendAuthorityProof(tx, replacement, proof);
        }).toThrow();
    });
    await dispatch();
    expect((await row(prompt.id)).status).toBe("sent");
  });
});

it("preserves the payload-free lifecycle busy type through outbox sanitization and exhaustion", async () => {
  const { LifecyclePolicyBusyError } = await import("@/server/db/lifecycle-policy-busy");
  const { markOutboxBearingTx, sanitizeOrDeferOutboxBearingFailure, sanitizeOutboxBearingFailure } =
    await import("@/server/integrations/outbound/errors");
  const busy = new LifecyclePolicyBusyError();
  const tx = {};
  markOutboxBearingTx(tx);
  expect(sanitizeOutboxBearingFailure(busy)).toBe(busy);
  expect(sanitizeOrDeferOutboxBearingFailure(tx, busy)).toBe(busy);
  await expect(
    withOutboxRetryBoundary(async () => {
      markOutboxBearingTx({});
      await outboxCallerBoundary(() => Promise.reject(busy));
    }),
  ).rejects.toBe(busy);
});

it("keeps exhausted lock contention busy but drops its driver cause at outbox boundaries", async () => {
  const { LockContentionBusyError } = await import("@/server/db/lock-contention-busy");
  const { withDbRetry } = await import("@/server/db/retry");
  const { markOutboxBearingTx, sanitizeOutboxBearingFailure } =
    await import("@/server/integrations/outbound/errors");
  const driver = Object.assign(new Error("Failed query: insert\nparams: private-marker"), {
    cause: { name: "error", severity: "ERROR", code: "55P03" },
  });
  const busy = new LockContentionBusyError({ cause: driver });
  const sanitized = sanitizeOutboxBearingFailure(busy);
  expect(sanitized).toBeInstanceOf(LockContentionBusyError);
  expect(sanitized.cause).toBeUndefined();
  const passed = await outboxCallerBoundary(() => Promise.reject(busy)).catch((e: Error) => e);
  expect(passed).toBeInstanceOf(LockContentionBusyError);
  expect(passed.cause).toBeUndefined();
  const exhausted = await withDbRetry(
    () => {
      markOutboxBearingTx({});
      return Promise.reject(driver);
    },
    { extraRetryableCodes: new Set(["55P03"]), maxRetries: 1, sleep: () => Promise.resolve() },
  ).catch((e: Error) => e);
  expect(exhausted).toBeInstanceOf(LockContentionBusyError);
  expect(exhausted.cause).toBeUndefined();
});

describe("forge receipt-bearing outbound handlers", () => {
  let frozen: ForgeFrozenAuthority;
  let coordinates: ForgeCoordinates;
  let client: ReturnType<typeof fakeForgeClient>;
  let checkpoint: JsonValue | null;
  let factory: ReturnType<
    typeof vi.fn<import("@/server/integrations/forge/runtime-client").ForgeClientFactory>
  >;
  let outbound: ReturnType<typeof createForgeOutbound>["outbound"];
  const signal = new AbortController().signal;
  beforeEach(async () => {
    await setupOutboundFixture();
    await db
      .update(projects)
      .set({
        repoUrl: "https://github.com/acme/api",
        gitProvider: "github",
        defaultBranch: "main",
        forgeRepoId: "7",
      })
      .where(eq(projects.id, s.projectId));
    await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId });
    frozen = required(
      await freezeForgeConnection(db, {
        accountId: s.accountId,
        projectId: s.projectId,
        provider: "github",
        repository: forgeAuthority().repository,
      }),
    );
    coordinates = forgeCoordinatesSchema.parse({
      connectionKey: `pat:${s.projectId}`,
      host: "github.com",
      repoId: "7",
      repoPath: "acme/api",
      targetKind: "pr",
      number: 1,
      confidential: false,
      authority: frozen,
    });
    client = fakeForgeClient();
    factory = vi.fn(() => client);
    checkpoint = null;
    outbound = createForgeOutbound("github", {
      clientFactory: factory,
      resolvePostingIdentity: () => Promise.resolve({ authorId: "42", login: "unc[bot]" }),
    }).outbound;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupOutboundFixture();
  });

  async function operation(payload: OutboxOpPayload = { op: "post", text: "hello" }) {
    const original = await row((await post()).id);
    if (!("op" in payload)) throw new Error("missing operation");
    const op: OutboxRow = {
      ...original,
      op: payload.op,
      payload,
      destination: {
        ...original.destination,
        provider: "github",
        kind: "pr_comment",
        coordinates,
        connection: {
          accountId: s.accountId,
          provider: "github",
          connectionKey: coordinates.connectionKey,
        },
      },
    };
    const channelRow = required(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0],
    );
    const input: OutboundDestinationInput = {
      subject: "task_channel",
      accountId: s.accountId,
      projectId: s.projectId,
      outboxRow: op,
      channelRow: { ...channelRow, provider: "github", kind: "pr_comment", coordinates },
    };
    return { op, input };
  }
  async function send(value: Awaited<ReturnType<typeof operation>>) {
    return required(outbound.handlers[value.op.op]).dispatch(value.op, value.input, {
      db,
      signal,
      checkpoint: (value) => {
        checkpoint = value;
        return Promise.resolve();
      },
    });
  }
  async function reconcile(value: Awaited<ReturnType<typeof operation>>) {
    return required(outbound.reconcile).reconcile(value.op, value.input, {
      db,
      signal,
      providerCheckpoint: checkpoint,
    });
  }

  it.each(["disconnect", "revoke"] as const)(
    "fences persisted staged remote sends after %s without scalar dispatch or reconciliation",
    async (mode) => {
      const repoUrl = coordinates.authority.repository.url;
      const origin = new URL(repoUrl).origin;
      const remote = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId: s.accountId,
          projectId: s.projectId,
          repoUrl,
          name: "staged",
          gitProvider: "github",
          origin,
          state: "attached",
          forgeRepoId: coordinates.repoId,
          defaultBranch: "main",
        }),
      );
      const integrationId = crypto.randomUUID();
      await db.insert(accountIntegrations).values({
        id: integrationId,
        accountId: s.accountId,
        provider: "github_app",
        externalId: "424242",
        displayName: "Staged Forge",
        accessMode: "all_projects",
        coverage: [
          { repoId: coordinates.repoId, fullName: coordinates.repoPath, key: coordinates.repoPath },
        ],
        config: {
          targetLogin: "acme",
          targetType: "Organization",
          repositorySelection: "all",
          boundByUserId: null,
          suspendedAt: null,
          coverageSyncedAt: null,
          capabilities: {
            checkedAt: new Date().toISOString(),
            events: null,
            appPermissions: null,
            permissions: { contents: "write", workflows: "write", metadata: "read" },
          },
        },
      });
      const authority = required(
        await prepareForgeRemoteAuthority(db, {
          accountId: s.accountId,
          projectId: s.projectId,
          remoteId: remote.id,
        }),
      );
      const connectionKey = forgeConnectionKey("github", authority.config);
      await db
        .update(projectGitRemotes)
        .set({
          forgeAutomation: {
            provider: "github",
            host: coordinates.host,
            repositoryId: coordinates.repoId,
            connectionKey,
            runtimeId: null,
            implementWorkflowId: "code",
            converseWorkflowId: "conversation",
            runAsUserId: "member",
          },
        })
        .where(eq(projectGitRemotes.id, remote.id));
      const stagedCoordinates = { ...coordinates, connectionKey, authority };
      const value = await operation();
      const op = {
        ...value.op,
        destination: {
          ...value.op.destination,
          coordinates: stagedCoordinates,
          connection: { ...value.op.destination.connection, connectionKey },
        },
      };
      const staged = {
        op,
        input: {
          ...value.input,
          outboxRow: op,
          channelRow: { ...value.input.channelRow, coordinates: stagedCoordinates },
        },
      };
      await expect(
        createForgeSendPreparer(factory)(db, staged.input, { signal }),
      ).resolves.toMatchObject({
        refused: "remote_forge_send_unsupported",
      });
      await expect(send(staged)).resolves.toMatchObject({
        rejected: true,
        code: "remote_forge_send_unsupported",
      });
      expect(checkpoint).toBeNull();
      const wrongCoordinates = { ...stagedCoordinates, repoId: "8" };
      await expect(
        createForgeSendPreparer(factory)(
          db,
          {
            ...staged.input,
            channelRow: { ...staged.input.channelRow, coordinates: wrongCoordinates },
            outboxRow: { ...op, destination: { ...op.destination, coordinates: wrongCoordinates } },
          },
          { signal },
        ),
      ).resolves.toMatchObject({ refused: "destination_unauthorized" });

      ensureRoutingProviders();
      const spec = required(getIntegrationProvider("github").channelKinds?.pr_comment?.outbound);
      const prepare = vi
        .spyOn(spec, "prepareSend")
        .mockImplementation(createForgeSendPreparer(factory));
      await db.update(tasks).set({ remoteId: remote.id }).where(eq(tasks.id, s.taskId));
      await db
        .update(taskChannels)
        .set({
          provider: "github",
          kind: "pr_comment",
          coordinates: stagedCoordinates,
          accessRevision: authority.anchor.accessRevision,
          bindingRevision: authority.anchor.lifecycleRevision,
        })
        .where(eq(taskChannels.id, channelId));
      await expect(post("automatic system post")).rejects.toThrow();
      const queued = op;
      await db
        .update(integrationOutbox)
        .set({
          actor: { kind: "agent", agentId: s.coordinator.id },
          destination: op.destination,
          accessRevision: authority.anchor.accessRevision,
          bindingRevision: authority.anchor.lifecycleRevision,
        })
        .where(eq(integrationOutbox.id, op.id));
      expect(await row(queued.id)).toMatchObject({
        status: "pending",
        destination: { coordinates: stagedCoordinates },
      });
      if (mode === "disconnect")
        await db
          .update(projectGitRemotes)
          .set({
            forgeAutomation: null,
            forgeAutomationEpoch: crypto.randomUUID(),
          })
          .where(eq(projectGitRemotes.id, remote.id));
      else
        await db
          .update(accountIntegrations)
          .set({
            accessMode: "selected_projects",
            accessRevision: authority.anchor.accessRevision + 1,
          })
          .where(eq(accountIntegrations.id, integrationId));
      expect(await dispatch()).toEqual([]);
      expect(prepare).not.toHaveBeenCalled();
      const worker = createStagedForgeOutboxDispatchJob(db);
      const claim = required((await worker.claim(db, { limit: 1 }))[0]);
      await worker.run(claim);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(await row(queued.id)).toMatchObject({
        status: "failed",
        lastErrorCode: "destination_access_revoked",
        sentAt: null,
        providerCheckpoint: null,
      });
      await expect(send(staged)).resolves.toMatchObject({
        rejected: true,
        code: "destination_access_revoked",
      });
      checkpoint = { original: "evidence" };
      await expect(reconcile(staged)).resolves.toEqual({ unknown: true });
      expect(checkpoint).toEqual({ original: "evidence" });
      expect(factory).not.toHaveBeenCalled();
    },
  );

  it.each([
    [false, false, false],
    [false, false, true],
    [false, true, false],
    [false, true, true],
    [true, false, false],
    [true, false, true],
    [true, true, false],
    [true, true, true],
  ])(
    "budgets one reached operation and reuses factory/client/confirmation observations (reset=%s owner=%s clock=%s)",
    async (reset, owner, injected) => {
      const value = await operation();
      const op = {
        ...value.op,
        taskId: owner ? value.op.taskId : null,
        projectId: owner ? value.op.projectId : null,
      };
      const key = required(outboxExternalKey(op, "getCommentTarget"));
      const clock = new Date();
      if (reset) {
        const initial = await externalCauseGate(db, key, { now: clock });
        const cause = required(
          await recordExternalFailure(
            db,
            externalFailureReport(initial, new GitProviderRateLimitedError("temporary", 429)),
            { now: clock },
          ),
        );
        await clearExternalFailureCauses(
          db,
          { accountId: op.accountId, causeId: cause.id },
          "retry",
        );
      }
      startExternalOutboxAttempt(op, "send", injected ? clock : undefined);
      const counter = createSqlStatementCounter();
      const stop = instrumentPgliteStatements(pglite, counter);
      const method = vi.fn(() => Promise.resolve({ allowed: true }));
      try {
        const prepared = await prepareExternalOutboxClient(db, op, "getCommentTarget", () => ({
          getCommentTarget: method,
        }));
        const wrapped = externalOutboxClient(db, op, prepared, {
          getCommentTarget: "getCommentTarget",
        });
        expect(await wrapped.getCommentTarget()).toEqual({ allowed: true });
        const admission = required(await outboxOperationAdmission(db, op, "getCommentTarget"));
        expect(admission.observedFailure).toBe(false);
        if (injected) expect(admission.now).toEqual(clock);
        expect(admission.causeId === null).toBe(!reset);
        const reloaded = carryExternalOutboxAttempt(op, { ...op, status: "sending" });
        expect(await outboxOperationAdmission(db, reloaded, "getCommentTarget")).toBe(admission);
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
        });
        expect(method).toHaveBeenCalledOnce();
        counter.reset();
        const changed = await outboxOperationAdmission(db, reloaded, "getCommentTarget", {
          credentialFingerprint: "reissued-credential",
        });
        expect(changed).not.toBe(admission);
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
        });
      } finally {
        stop();
      }
    },
  );

  it("reuses the mutation admission through confirmation and performs no healthy completion SQL", async () => {
    const value = await operation();
    startExternalOutboxAttempt(value.op, "send");
    const counter = createSqlStatementCounter();
    const stop = instrumentPgliteStatements(pglite, counter);
    try {
      const handler = confirmExternalOutboxDispatch({
        async dispatch(op) {
          const prepared = await prepareExternalOutboxClient(db, op, "postComment", () => ({
            postComment: () => Promise.resolve({ id: "accepted" }),
          }));
          const client = externalOutboxClient(db, op, prepared, { postComment: "postComment" });
          await client.postComment();
          return { sent: true };
        },
      });
      const outcome = await handler.dispatch(value.op, value.input, {
        db,
        signal,
        checkpoint: () => Promise.resolve(),
      });
      const success = required(outcome.externalSuccess);
      expect(await clearExternalFailureCause(db, success)).toEqual({ outcome: "healthy_noop" });
      expect(counter.counts()).toMatchObject({
        statements: 1,
        reads: 1,
        writes: 0,
        locks: 0,
        transactions: 0,
      });
    } finally {
      stop();
    }
  });

  it("suppresses only the matching full-key exhausted operation before block materialization", async () => {
    const first = await operation();
    const sibling = await operation({
      op: "update",
      providerMessageId: "101",
      text: "healthy update",
    });
    for (const value of [first, sibling])
      await db
        .update(integrationOutbox)
        .set({ destination: value.op.destination, op: value.op.op, payload: value.op.payload })
        .where(eq(integrationOutbox.id, value.op.id));
    const key = required(outboxExternalKey(first.op, "postComment"));
    const now = new Date();
    const gate = await externalCauseGate(db, key, { now });
    const cause = required(
      await recordExternalFailure(
        db,
        externalFailureReport(gate, new GitProviderRateLimitedError("temporary", 429)),
        { now: new Date(now.getTime() - 86400001) },
      ),
    );
    expect(cause.blockedAt).toBeNull();
    const candidates = await db
      .select({ id: integrationOutbox.id, suppressed: outboxExternalSuppressedSql(now) })
      .from(integrationOutbox);
    expect(candidates.find((item) => item.id === first.op.id)?.suppressed).toBe(true);
    expect(candidates.find((item) => item.id === sibling.op.id)?.suppressed).toBe(false);
    expect(
      (
        await db.select().from(externalFailureCauses).where(eq(externalFailureCauses.id, cause.id))
      )[0]?.blockedAt,
    ).toBeNull();
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(now.getTime() + 600000) })
      .where(eq(integrationOutbox.id, sibling.op.id));
    expect(await createIntegrationOutboxDispatchJob(db).claim(db, { limit: 32, now })).toEqual([]);
    expect(await row(first.op.id)).toMatchObject({
      status: "failed",
      lastErrorCode: "external_cause_blocked",
    });
    expect(client.postComment).not.toHaveBeenCalled();
  });

  it("does not clear a failing operation merely because its I/O-capable factory succeeds", async () => {
    const value = await operation();
    const key = required(outboxExternalKey(value.op, "getCommentTarget"));
    const initial = await externalCauseGate(db, key);
    const recorded = required(
      await recordExternalFailure(
        db,
        externalFailureReport(initial, new GitProviderRateLimitedError("temporary", 429)),
      ),
    );
    await prepareExternalOutboxClient(db, value.op, "getCommentTarget", () => client);
    expect(
      (
        await db
          .select()
          .from(externalFailureCauses)
          .where(eq(externalFailureCauses.id, recorded.id))
      )[0],
    ).toMatchObject({
      firstFailedAt: recorded.firstFailedAt,
      failureRevision: recorded.failureRevision,
      episode: recorded.episode,
      failureCount: 1,
    });
    expect(client.getCommentTarget).not.toHaveBeenCalled();
  });

  it("keeps an operation clock distinct when a row budget includes an earlier prerequisite failure", async () => {
    const value = await operation();
    const earlier = new Date(Date.now() - 86400001);
    const recent = new Date(Date.now() - 1000);
    await admitExternalOutbox(
      db,
      {
        ...value.op,
        retryFirstFailedAt: earlier,
        lastErrorCode: externalOutboxRetryError("forge_outbox:postComment", recent),
      },
      { intent: "send", firstFailedAt: earlier, now: new Date() },
    );
    const causes = await db.select().from(externalFailureCauses);
    expect(
      required(causes.find((cause) => cause.workKind === "forge_outbox:postComment")),
    ).toMatchObject({ firstFailedAt: recent, blockedAt: null });
    for (const workKind of ["forge_outbox:getCommentTarget", "forge_outbox:getPostingIdentity"])
      expect(causes.find((cause) => cause.workKind === workKind)).toBeUndefined();
    expect(
      externalOutboxRetryOperation(
        externalOutboxRetryError("slack_outbox:chat.postMessage", recent),
      ),
    ).toBe("slack_outbox:chat.postMessage");
  });

  it.each(["proven no-send", "lost acknowledgement"] as const)(
    "keeps an in-flight manual forge post on its detached UUID after %s",
    async (outcome) => {
      await installLegacyTaskStatusPreset(db, s.taskId, "running");
      ensureRoutingProviders();
      const kind = required(getIntegrationProvider("github").channelKinds?.pr_comment);
      const original = kind.outbound;
      kind.outbound = outbound;
      const url = "https://github.com/acme/api/pull/1";
      vi.spyOn(RuntimeGitProvider.prototype, "readForgeItem").mockResolvedValue({
        item: {
          targetKind: "pr",
          number: 1,
          title: "Example PR",
          author: { id: "1", login: "author", bot: false },
          labels: [],
          body: "",
          url,
          confidential: false,
          state: "open",
          createdAt: FORGE_TIME,
          updatedAt: FORGE_TIME,
        },
        truncated: false,
      });
      const input = { taskId: s.taskId, actorUserId: s.userId };
      const barrier = outboundBarrier();
      try {
        const { channelId: attached } = await attachManualForgeChannel(db, { ...input, url });
        const op = await post("Manual channel post", randomUUID(), attached);
        const receipt = { commentId: "19", authorId: "42", url: url + "#issuecomment-19" };
        let bodySent: string | null = null;
        client.postComment.mockImplementationOnce(async ({ body }) => {
          if (outcome === "lost acknowledgement") bodySent = body;
          await barrier.wait();
          if (outcome === "proven no-send") throw new CommandNotDispatchedError("not sent");
          throw new Error("lost acknowledgement");
        });
        const sending = dispatch();
        const observed = Promise.allSettled([sending]);
        try {
          await Promise.race([
            barrier.reached,
            sending.then(() => {
              throw new Error("post did not reach provider");
            }),
          ]);
          expect(await row(op.id)).toMatchObject({ status: "sending", channelId: attached });
          await expect(detachTaskChannel(db, { ...input, channelId: attached })).resolves.toEqual({
            ok: true,
          });
          const replacement = await attachManualForgeChannel(db, { ...input, url });
          expect(replacement.channelId).not.toBe(attached);
        } finally {
          barrier.release();
          await observed;
        }
        await sending;
        if (outcome === "proven no-send") {
          expect(bodySent).toBeNull();
          expect(await row(op.id)).toMatchObject({ status: "pending", channelId: attached });
          await db
            .update(integrationOutbox)
            .set({ dueAt: new Date(0), retryAfter: null })
            .where(eq(integrationOutbox.id, op.id));
          await dispatch();
          expect(await row(op.id)).toMatchObject({
            status: "failed",
            lastErrorCode: "destination_unauthorized",
            channelId: attached,
          });
          expect(client.findCommentByMarker).not.toHaveBeenCalled();
        } else {
          expect(await row(op.id)).toMatchObject({ status: "unconfirmed", channelId: attached });
          const marker = `<!-- unc:outbox:${op.id} -->`;
          expect(bodySent).toContain(marker);
          client.findCommentByMarker.mockImplementation(({ marker: sought }) =>
            Promise.resolve(
              bodySent?.includes(sought)
                ? { status: "found", comment: receipt }
                : { status: "notFound" },
            ),
          );
          const checkpoint = forgeCheckpointSchema.parse((await row(op.id)).providerCheckpoint);
          await db
            .update(integrationOutbox)
            .set({
              reconcileDueAt: new Date(0),
              providerCheckpoint: { ...checkpoint, reconcileAfter: 0 },
            })
            .where(eq(integrationOutbox.id, op.id));
          const reconcile = createIntegrationOutboxReconcileJob(db, op.id);
          const claims = await reconcile.claim(db, { limit: 32 });
          expect(claims.map(({ id }) => id)).toEqual([op.id]);
          for (const claim of claims) await reconcile.run(claim);
          expect(await row(op.id)).toMatchObject({
            channelId: attached,
            status: "sent",
            providerMessageId: "19",
          });
          expect(client.findCommentByMarker.mock.calls[0]?.[0]).toEqual({
            target: { kind: "pr", number: 1 },
            marker,
            authorId: "42",
          });
          expect(
            await db
              .select()
              .from(forgeChannelComments)
              .where(eq(forgeChannelComments.channelId, attached)),
          ).toMatchObject([{ commentId: "19", marker }]);
        }
        expect(client.postComment).toHaveBeenCalledTimes(1);
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.id, attached)),
        ).toMatchObject([
          {
            status: "closed",
            closedReason: "detached",
            manual: true,
            logicalKey: (await row(op.id)).destination.logicalKey,
          },
        ]);
      } finally {
        kind.outbound = original;
      }
    },
  );

  it("expires only the failing forge operation without poisoning prerequisites or sibling writes", async () => {
    await installLegacyTaskStatusPreset(db, s.taskId, "running");
    await db
      .update(taskChannels)
      .set({ provider: "github", kind: "pr_comment", coordinates })
      .where(eq(taskChannels.id, channelId));
    ensureRoutingProviders();
    const kind = required(getIntegrationProvider("github").channelKinds?.pr_comment);
    const original = kind.outbound;
    kind.outbound = outbound;
    try {
      const main = await operation();
      const siblings: OutboxRow[] = [];
      for (const payload of [
        { op: "update", providerMessageId: "101", text: "healthy update" },
        { op: "delete", providerMessageId: "102" },
        { op: "reaction", providerMessageId: "103", reaction: "eyes" },
      ] satisfies OutboxOpPayload[]) {
        const value = await operation(payload);
        await db
          .update(integrationOutbox)
          .set({
            op: value.op.op,
            payload: value.op.payload,
            destination: value.op.destination,
            dueAt: new Date(Date.now() + 600000),
          })
          .where(eq(integrationOutbox.id, value.op.id));
        siblings.push(value.op);
      }
      client.postComment.mockRejectedValue(new GitProviderRateLimitedError("temporary", 429));
      await dispatch();
      expect(await row(main.op.id)).toMatchObject({
        status: "pending",
        lastErrorCode: expect.stringMatching(
          /^external_operation:forge_outbox:postComment@\d+$/,
        ) as string,
      });
      expect(externalOutboxRetryOperation((await row(main.op.id)).lastErrorCode)).toBe(
        "forge_outbox:postComment",
      );
      const firstFailedAt = new Date(Date.now() - 86400001);
      await db
        .update(externalFailureCauses)
        .set({ firstFailedAt })
        .where(eq(externalFailureCauses.workKind, "forge_outbox:postComment"));
      await db
        .update(integrationOutbox)
        .set({ retryFirstFailedAt: firstFailedAt, dueAt: new Date(0), retryAfter: null })
        .where(eq(integrationOutbox.id, main.op.id));
      await dispatch();
      const causes = await db.select().from(externalFailureCauses);
      expect(
        causes.find((cause) => cause.workKind === "forge_outbox:postComment")?.blockedAt,
      ).not.toBeNull();
      for (const workKind of [
        "forge_outbox:getCommentTarget",
        "forge_outbox:getPostingIdentity",
        "forge_outbox:updateComment",
        "forge_outbox:deleteComment",
        "forge_outbox:addReaction",
      ]) {
        expect(causes.find((cause) => cause.workKind === workKind)).toBeUndefined();
      }
      expect(await row(main.op.id)).toMatchObject({ status: "failed" });
      for (const sibling of siblings)
        expect(await row(sibling.id)).toMatchObject({ status: "pending" });
      expect(client.postComment).toHaveBeenCalledTimes(1);
      expect(client.getCommentTarget).toHaveBeenCalledTimes(1);
    } finally {
      kind.outbound = original;
    }
  });

  it("awaits async forge factories before preflight, dispatch and receipt reconciliation", async () => {
    const value = await operation();
    factory.mockImplementation(() => Promise.resolve(client));
    expect(await createForgeSendPreparer(factory)(db, value.input, { signal })).toHaveProperty(
      "evidence",
    );
    client.postComment.mockRejectedValue(new Error("lost ACK"));
    expect(await send(value)).toMatchObject({ ambiguous: true });
    checkpoint = { ...forgeCheckpointSchema.parse(checkpoint), reconcileAfter: Date.now() - 1 };
    await reconcile(value);
    expect(client.findCommentByMarker).toHaveBeenCalledTimes(1);
  });
  it.each(["transient", "wait", "access"] as const)(
    "carries rejected async forge preparation as %s under each operation gate",
    async (disposition) => {
      const value = await operation();
      client.postComment.mockRejectedValue(new Error("lost ACK"));
      await send(value);
      checkpoint = { ...forgeCheckpointSchema.parse(checkpoint), reconcileAfter: Date.now() - 1 };
      client.postComment.mockClear();
      factory.mockImplementation(() =>
        Promise.reject(
          new RepositoryIdentityPreparationError(
            new Error("PRIVATE-PREPARATION-DIAGNOSTIC"),
            disposition,
          ),
        ),
      );
      const sent = await send(value);
      expect(sent).toMatchObject({
        external: {
          failure: {
            disposition,
            errorClass: disposition === "access" ? "repository_id_repair" : disposition,
          },
          admission: { key: { workKind: "forge_outbox:getPostingIdentity" } },
        },
        ...(disposition === "access"
          ? { rejected: true, code: "repository_id_repair" }
          : {
              not_sent: true,
              retryable: true,
              ...(disposition === "wait" ? { runtimeRequired: true } : {}),
            }),
      });
      expect(await createForgeSendPreparer(factory)(db, value.input, { signal })).toMatchObject({
        external: {
          failure: {
            disposition,
            errorClass: disposition === "access" ? "repository_id_repair" : disposition,
          },
          admission: { key: { workKind: "forge_outbox:getCommentTarget" } },
        },
        ...(disposition === "access"
          ? { refused: "repository_id_repair" }
          : { retryable: true, ...(disposition === "wait" ? { runtimeRequired: true } : {}) }),
      });
      expect(await reconcile(value)).toMatchObject({
        unknown: true,
        external: {
          failure: {
            disposition,
            errorClass: disposition === "access" ? "repository_id_repair" : disposition,
          },
          admission: { key: { workKind: "forge_outbox:findCommentByMarker" } },
        },
      });
      expect(client.postComment).not.toHaveBeenCalled();
    },
  );

  it("arms and sends the final Result to a checked non-origin forge channel", async () => {
    await db
      .update(taskChannels)
      .set({ provider: "github", kind: "pr_comment", coordinates, result: true })
      .where(eq(taskChannels.id, channelId));
    await db.update(tasks).set({ integrationOriginChannelKey: null }).where(eq(tasks.id, s.taskId));
    const task = required((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]);
    await db.transaction((tx) =>
      armChannelTerminalResult(tx, task, "checked-forge-result", {
        status: "completed",
        summary: "Checked forge final Result",
      }),
    );
    const card = required(
      (
        await db
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.channelId, channelId),
              eq(integrationOutbox.op, "result_card"),
            ),
          )
      )[0],
    );
    expect(await retireOutboxOperation(db, card)).toBeNull();
    const channelRow = required(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0],
    );
    client.postComment.mockResolvedValue({
      commentId: "19",
      authorId: "42",
      url: "https://github.com/acme/api/pull/1#issuecomment-19",
    });
    const outcome = await send({
      op: card,
      input: {
        subject: "task_channel",
        accountId: s.accountId,
        projectId: s.projectId,
        outboxRow: card,
        channelRow,
      },
    });
    expect(outcome).toMatchObject({ sent: true, providerMessageId: "19" });
    expect(client.postComment).toHaveBeenCalledTimes(1);
    expect(client.postComment.mock.calls[0]?.[0].body).toContain("Checked forge final Result");
  });

  it("checkpoints frozen actor/marker before POST, persists a public receipt, and retains deadline/signal", async () => {
    const value = await operation();
    expect(
      await outbound.resolveDisplayName?.(db, {
        accountId: s.accountId,
        projectId: s.projectId,
        coordinates,
      }),
    ).toBe("acme/api PR #1");
    client.postComment.mockImplementation((input) => {
      const saved = forgeCheckpointSchema.parse(checkpoint);
      expect(saved).toMatchObject({ opId: value.op.id, authorId: "42", coordinates });
      expect(input.body).toContain(saved.marker);
      expect(saved.reconcileAfter).toBeGreaterThan(Date.now() + 49000);
      return Promise.resolve({
        commentId: "19",
        authorId: "42",
        url: "https://github.com/acme/api/pull/1#issuecomment-19",
      });
    });
    const outcome = await send(value);
    expect(outcome).toMatchObject({ sent: true, providerMessageId: "19" });
    expect(JSON.stringify(outcome)).not.toContain('"authority"');
    expect(factory).toHaveBeenCalledWith(
      db,
      frozen,
      expect.objectContaining({ signal, projectId: s.projectId }),
    );
    expect(factory.mock.calls[0]?.[2]?.deadlineAt).toBeGreaterThan(Date.now());
    expect(await db.select().from(forgeChannelComments)).toMatchObject([
      { channelId, commentId: "19", authorId: "42" },
    ]);
  });
  it("preserves original marker on update after outbox retention and refuses unknown receipts", async () => {
    const value = await operation();
    await send(value);
    const marker = forgeCheckpointSchema.parse(checkpoint).marker;
    await db.delete(integrationOutbox).where(eq(integrationOutbox.id, value.op.id));
    const update = await operation({ op: "update", providerMessageId: "19", text: "replacement" });
    expect(await send(update)).toMatchObject({ sent: true });
    expect(client.updateComment).toHaveBeenCalledWith({
      target: { kind: "pr", number: 1 },
      commentId: "19",
      body: `replacement\n\n${marker}`,
    });
    expect(
      await send(await operation({ op: "update", providerMessageId: "999", text: "unknown" })),
    ).toMatchObject({ rejected: true, code: "comment_receipt_missing" });
    expect(client.updateComment).toHaveBeenCalledTimes(1);
  });
  it.each(["deleted", "alreadyAbsent"] as const)("accepts delete status %s", async (status) => {
    client.deleteComment.mockResolvedValue({ status });
    expect(await send(await operation({ op: "delete", providerMessageId: "19" }))).toMatchObject({
      sent: true,
    });
    expect(client.deleteComment).toHaveBeenCalledWith({
      target: { kind: "pr", number: 1 },
      commentId: "19",
    });
  });
  it("removes only a retained exact reaction receipt for the same actor", async () => {
    const add = await operation({ op: "reaction", providerMessageId: "19", reaction: "+1" });
    const result = await send(add);
    expect(result).toMatchObject({
      sent: true,
      receipt: { providerReceipt: { reactionId: "23", authorId: "42" } },
    });
    expect(client.addReaction).toHaveBeenCalledWith({
      target: { kind: "pr", number: 1 },
      commentId: "19",
      reaction: "+1",
      authorId: "42",
    });
    if (!("sent" in result)) throw new Error("missing receipt");
    await db
      .update(integrationOutbox)
      .set({ op: "reaction", payload: add.op.payload, status: "sent", receipt: result.receipt })
      .where(eq(integrationOutbox.id, add.op.id));
    expect(
      await send(
        await operation({ op: "reaction", providerMessageId: "19", reaction: "+1", remove: true }),
      ),
    ).toMatchObject({ sent: true });
    expect(client.removeReaction).toHaveBeenCalledWith({
      target: { kind: "pr", number: 1 },
      commentId: "19",
      reactionId: "23",
    });
    expect(
      await send(
        await operation({
          op: "reaction",
          providerMessageId: "19",
          reaction: "heart",
          remove: true,
        }),
      ),
    ).toMatchObject({ rejected: true, code: "comment_receipt_missing" });
    expect(client.removeReaction).toHaveBeenCalledTimes(1);
  });
  it.each([
    new Error("lost ACK"),
    new GitProviderError("timeout", null, "ambiguous"),
    new GitProviderError("unreadable receipt", null, "ambiguous"),
  ])("keeps uncertain writes unconfirmed: %s", async (error) => {
    client.postComment.mockRejectedValue(error);
    expect(await send(await operation())).toMatchObject({ ambiguous: true });
    expect(checkpoint).not.toBeNull();
    expect(await db.select().from(forgeChannelComments)).toHaveLength(0);
    expect(client.postComment).toHaveBeenCalledTimes(1);
  });
  it("freezes actor mismatch as ambiguous without overwriting receipt cache or checkpoint", async () => {
    client.postComment.mockResolvedValue({
      commentId: "19",
      authorId: "43",
      url: "https://github.com/acme/api/pull/1#issuecomment-19",
    });
    const value = await operation();
    expect(await send(value)).toMatchObject({ ambiguous: true, code: "posting_identity_mismatch" });
    const saved = forgeCheckpointSchema.parse(checkpoint);
    expect(saved.authorId).toBe("42");
    expect(await db.select().from(forgeChannelComments)).toHaveLength(0);
    client.findCommentByMarker.mockResolvedValue({
      status: "found",
      comment: {
        commentId: "19",
        authorId: "43",
        url: "https://github.com/acme/api/pull/1#issuecomment-19",
      },
    });
    checkpoint = { ...saved, reconcileAfter: Date.now() - 1 };
    expect(await reconcile(value)).toMatchObject({ unknown: true });
    expect(client.postComment).toHaveBeenCalledTimes(1);
  });
  it.each(["notFound", "ambiguous", "incomplete"] as const)(
    "never reposts on %s reconciliation",
    async (status) => {
      const value = await operation();
      client.postComment.mockRejectedValue(new Error("lost ACK"));
      await send(value);
      expect(await reconcile(value)).toMatchObject({
        deferred: true,
        retryAt: forgeCheckpointSchema.parse(checkpoint).reconcileAfter,
      });
      expect(client.findCommentByMarker).not.toHaveBeenCalled();
      checkpoint = { ...forgeCheckpointSchema.parse(checkpoint), reconcileAfter: Date.now() - 1 };
      client.findCommentByMarker.mockResolvedValue({ status });
      expect(await reconcile(value)).toMatchObject({ unknown: true });
      expect(client.findCommentByMarker).toHaveBeenCalledTimes(1);
      expect(client.postComment).toHaveBeenCalledTimes(1);
    },
  );
  it("confirms only an author-matched unique marker after the command window", async () => {
    const value = await operation();
    client.postComment.mockRejectedValue(new Error("lost ACK"));
    await send(value);
    checkpoint = { ...forgeCheckpointSchema.parse(checkpoint), reconcileAfter: Date.now() - 1 };
    client.findCommentByMarker.mockResolvedValue({
      status: "found",
      comment: {
        commentId: "19",
        authorId: "42",
        url: "https://github.com/acme/api/pull/1#issuecomment-19",
      },
    });
    expect(await reconcile(value)).toMatchObject({ found: true, providerMessageId: "19" });
    expect(client.postComment).toHaveBeenCalledTimes(1);
    const saved = forgeCheckpointSchema.parse(checkpoint);
    expect(
      await reconcileForgeComment(client, { ...value.op, resendCount: 1 }, saved),
    ).toMatchObject({
      unknown: true,
    });
    expect(
      await reconcileForgeComment(client, { ...value.op, id: randomUUID() }, saved),
    ).toMatchObject({
      unknown: true,
    });
    expect(
      await required(outbound.reconcile).reconcile(
        value.op,
        {
          ...value.input,
          channelRow: { ...value.input.channelRow, coordinates: { ...coordinates, number: 2 } },
        },
        { db, signal, providerCheckpoint: checkpoint },
      ),
    ).toMatchObject({ unknown: true });
    expect(client.findCommentByMarker).toHaveBeenCalledTimes(1);
  });
  it("retires forge status comments without contacting the provider", async () => {
    const value = await operation({ op: "status", state: "started", text: "Legacy started" });
    const retired = await retireOutboxOperation(db, value.op);
    expect(retired).toMatchObject({ status: "superseded", lastErrorCode: "retired_operation" });
    expect(outbound.supportedOps).not.toContain("status");
    expect(client.postComment).not.toHaveBeenCalled();
    expect(client.updateComment).not.toHaveBeenCalled();
    expect(client.getCommentTarget).not.toHaveBeenCalled();
  });
  it.each(["live", "revoked", "revoked-during-read", "wrong-generation"] as const)(
    "separates explicit Share result authorization from automatic routing: %s",
    async (mode) => {
      const value = await operation({
        op: "result_card",
        phase: "review",
        attemptId: "attempt",
        text: "Explicitly shared result",
      });
      const source = required(
        (
          await db
            .insert(taskChannels)
            .values({
              taskId: s.taskId,
              provider: "fixture-outbound",
              kind: "plain",
              logicalKey: randomUUID(),
              coordinates: { connectionKey: key, conversation: "private" },
              privacy: "private",
              ownerUserId: s.userId,
              side: true,
              result: false,
            })
            .returning()
        )[0],
      );
      const { createDisclosureGrant, revokeDisclosureGrant } =
        await import("@/server/integrations/outbound/disclosure-grants");
      const grant = await db.transaction((tx) =>
        createDisclosureGrant(tx, {
          taskId: s.taskId,
          ownerUserId: s.userId,
          sourceChannelId: source.id,
          generation: 1,
          purpose: "result",
          target: { kind: "result_attempt", id: "attempt", revision: "1" },
          coveredEntities: [],
          destinationChannelIds: [channelId],
          idempotencyKey: "forge-share",
        }),
      );
      await db
        .update(tasks)
        .set({
          integrationOriginChannelKey: source.logicalKey,
          automaticResultChannelKey: source.logicalKey,
        })
        .where(eq(tasks.id, s.taskId));
      const op = {
        ...value.op,
        actor: { kind: "system" as const },
        disclosureGrantId: grant.id,
        disclosureGeneration: mode === "wrong-generation" ? 2 : grant.generation,
      };
      const revoke = () =>
        db.transaction((tx) =>
          revokeDisclosureGrant(tx, {
            grantId: grant.id,
            generation: grant.generation,
            ownerUserId: s.userId,
          }),
        );
      if (mode === "revoked") await revoke();
      if (mode === "revoked-during-read") {
        const target = await client.getCommentTarget({ target: { kind: "pr", number: 1 } });
        client.getCommentTarget.mockImplementationOnce(async () => {
          await revoke();
          return target;
        });
      }
      const prepared = await createForgeSendPreparer(factory)(
        db,
        { ...value.input, outboxRow: op },
        { signal },
      );
      if (mode === "live") expect(prepared).toHaveProperty("evidence");
      else expect(prepared).toHaveProperty("refused");
      expect(client.postComment).not.toHaveBeenCalled();
    },
  );
  it("prepares target reads outside transactions and binds evidence to frozen coordinates, generation and TTL", async () => {
    const value = await operation();
    const prepare = createForgeSendPreparer(factory);
    const prepared = await prepare(db, value.input, { signal });
    expect(client.getCommentTarget).toHaveBeenCalledWith({ target: { kind: "pr", number: 1 } });
    if (!("evidence" in prepared)) throw new Error("missing prepared evidence");
    expect(verifyForgeSendEvidence(value.input, coordinates, prepared.evidence)).toBe(true);
    expect(verifyForgeSendEvidence(value.input, coordinates)).toBe(false);
    for (const changed of [{ resendCount: 1 }, { rootGeneration: 1 }, { id: randomUUID() }])
      expect(
        verifyForgeSendEvidence(
          { ...value.input, outboxRow: { ...value.op, ...changed } },
          coordinates,
          prepared.evidence,
        ),
      ).toBe(false);
    expect(
      verifyForgeSendEvidence(value.input, { ...coordinates, number: 2 }, prepared.evidence),
    ).toBe(false);
    const evidence = required(
      prepared.evidence &&
        typeof prepared.evidence === "object" &&
        !Array.isArray(prepared.evidence)
        ? prepared.evidence
        : null,
    );
    expect(
      verifyForgeSendEvidence(value.input, coordinates, {
        ...evidence,
        preparedAt: Date.now() - 60001,
      }),
    ).toBe(false);
    const authority = createForgeRepositoryAuthority("github");
    await db.transaction(async (tx) => {
      if (!authority.acquireSendAuthority) throw new Error("missing send authority");
      const result = await authority.acquireSendAuthority(tx, value.input, prepared.evidence);
      expect(result).not.toHaveProperty("refused");
      for (const purpose of ["enqueue", "reconcile"] as const) {
        const scoped = { ...value.input, purpose };
        const proof = await authority.acquireSendAuthority(tx, scoped);
        if ("refused" in proof) throw new Error(proof.refused);
        expect(() => {
          assertSendAuthorityProof(tx, value.input, proof);
        }).toThrow();
      }
    });
  });
  it("refuses revoked credentials, changed confidentiality and deleted targets before mutation", async () => {
    const value = await operation({
      op: "result_card",
      text: "Result",
      result: { status: "completed", summary: "Result" },
    });
    const prepare = createForgeSendPreparer(factory);
    client.getCommentTarget.mockResolvedValue({ exists: true, confidential: true, state: "open" });
    expect(await prepare(db, value.input, { signal })).toMatchObject({
      refused: "destination_access_revoked",
    });
    client.getCommentTarget.mockRejectedValue(new GitProviderError("missing", 404, "not_found"));
    expect(await prepare(db, value.input, { signal })).toMatchObject({
      refused: "destination_deleted",
    });
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0]?.status,
    ).toBe("active");
    await db
      .update(secrets)
      .set({ updatedAt: new Date(Date.now() + 1000) })
      .where(eq(secrets.id, required(frozen.secretId)));
    expect(await prepare(db, value.input, { signal })).toMatchObject({
      refused: "destination_access_revoked",
    });
    expect(client.postComment).not.toHaveBeenCalled();
  });
  it("terminally rejects repository-path replacement before posting the original Result", async () => {
    const value = await operation({
      op: "result_card",
      text: "Original confidential Result",
      result: { status: "completed", summary: "Original confidential Result" },
    });
    const mismatch = new GitProviderError(
      "Repository identity changed",
      null,
      "repository_identity_mismatch",
    );
    client.getCommentTarget.mockRejectedValue(mismatch);
    expect(await createForgeSendPreparer(factory)(db, value.input, { signal })).toMatchObject({
      refused: "repository_identity_mismatch",
    });
    expect(client.postComment).not.toHaveBeenCalled();
    expect(classifyForgeWriteFailure(mismatch)).toMatchObject({
      rejected: true,
      code: "repository_identity_mismatch",
    });
    client.postComment.mockRejectedValue(mismatch);
    expect(await send(value)).toMatchObject({
      rejected: true,
      code: "repository_identity_mismatch",
    });
    expect(client.postComment).toHaveBeenCalledTimes(1);
  });
  it("settles marker reconciliation identity mismatch as rejection, never absence or repost", async () => {
    const value = await operation();
    client.postComment.mockRejectedValue(new Error("lost ACK"));
    expect(await send(value)).toMatchObject({ ambiguous: true });
    const saved = forgeCheckpointSchema.parse(checkpoint);
    checkpoint = { ...saved, reconcileAfter: Date.now() - 1 };
    client.findCommentByMarker.mockRejectedValue(
      new GitProviderError("Repository identity changed", null, "repository_identity_mismatch"),
    );
    expect(await reconcile(value)).toMatchObject({
      rejected: true,
      code: "repository_identity_mismatch",
    });
    expect(client.postComment).toHaveBeenCalledTimes(1);
    expect(client.findCommentByMarker).toHaveBeenCalledTimes(1);
  });
  it("keeps rate-limited preparation retryable rather than ambiguous", async () => {
    const value = await operation();
    client.getCommentTarget.mockRejectedValue(new GitProviderRateLimitedError("slow", 429));
    expect(await createForgeSendPreparer(factory)(db, value.input, { signal })).toMatchObject({
      retryable: true,
      code: "rate_limited",
      retryAfterMs: 1000,
    });
    expect(client.postComment).not.toHaveBeenCalled();
  });
  it("caches posting identity only for the exact frozen credential revision", async () => {
    expect(await resolveForgePostingIdentity(db, frozen, client)).toEqual({
      authorId: "42",
      login: "unc[bot]",
    });
    expect(await resolveForgePostingIdentity(db, frozen, client)).toEqual({
      authorId: "42",
      login: "unc[bot]",
    });
    expect(client.getPostingIdentity).toHaveBeenCalledTimes(1);
    client.getPostingIdentity.mockResolvedValue({ authorId: "43", login: "other" });
    expect(
      await resolveForgePostingIdentity(
        db,
        { ...frozen, secretUpdatedAt: new Date().toISOString() },
        client,
      ),
    ).toEqual({ authorId: "43", login: "other" });
    expect(await db.select().from(forgePostingIdentities)).toHaveLength(2);
  });
  it("retries only explicit no-send/runtime/rate-limit failures", () => {
    expect(classifyForgeWriteFailure(new CommandNotDispatchedError("no dispatch"))).toEqual({
      not_sent: true,
      retryable: true,
      runtimeRequired: true,
    });
    expect(classifyForgeWriteFailure(new RuntimeRequiredError())).toEqual({
      not_sent: true,
      retryable: true,
      runtimeRequired: true,
    });
    expect(
      classifyForgeWriteFailure(
        new CommandNotDispatchedError("no dispatch", { missingCapabilities: [] }),
      ),
    ).toEqual({ not_sent: true, retryable: true, runtimeRequired: true });
    expect(
      classifyForgeWriteFailure(
        new CommandNotDispatchedError("optional feature unavailable", {
          missingCapabilities: ["mcp-stdio-v1"],
        }),
      ),
    ).toEqual({ not_sent: true, retryable: true });
    expect(classifyForgeWriteFailure(new GitProviderRateLimitedError("slow", 429))).toEqual({
      rate_limited: true,
      retryAfterMs: 1000,
    });
    expect(classifyForgeWriteFailure(new Error("lost ACK"))).toMatchObject({ ambiguous: true });
  });
  it.each([false, true])(
    "reserves one lifetime origin-only identity prompt, confidential=%s",
    async (confidential) => {
      const provider = confidential ? "gitlab" : "github";
      if (confidential) {
        await db
          .update(projects)
          .set({ repoUrl: "https://gitlab.test/acme/api", gitProvider: "gitlab" })
          .where(eq(projects.id, s.projectId));
        await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId });
        frozen = required(
          await freezeForgeConnection(db, {
            accountId: s.accountId,
            projectId: s.projectId,
            provider,
            repository: forgeAuthority(provider).repository,
          }),
        );
      }
      const raw = confidential
        ? forgeGitlabNote("@unc implement")
        : forgeGithubComment("@unc implement");
      if (confidential) {
        raw.issue = { iid: 13, confidential: true };
        raw.object_attributes = { ...forgeObject(raw.object_attributes), noteable_type: "Issue" };
      }
      const normalized = (
        confidential
          ? normalizeGitlab("Confidential Note Hook", raw, {
              authority: frozen,
              receivedAt: new Date(),
            })
          : normalizeGithub("issue_comment", raw, { authority: frozen, receivedAt: new Date() })
      )[0];
      if (!normalized) throw new Error("missing identity occurrence");
      const inbox = await insertForgeInbox(db, normalized);
      const [receipt] = await db
        .insert(integrationReceipts)
        .values({
          accountId: s.accountId,
          provider,
          connectionKey: normalized.connectionKey,
          occurrenceId: normalized.occurrenceId,
          payloadHash: normalized.payloadHash,
        })
        .returning();
      if (!receipt) throw new Error("missing identity receipt");
      const [hold] = await db
        .insert(integrationInboxDeliveries)
        .values({
          inboxId: inbox.id,
          accountId: s.accountId,
          receiptId: receipt.id,
          status: "awaiting_identity",
          identityHoldActive: true,
          identityKey: randomUUID(),
          identityExpiresAt: new Date(Date.now() + 60000),
        })
        .returning();
      if (!hold) throw new Error("missing identity hold");
      const base = await operation();
      const op: OutboxRow = {
        ...base.op,
        subjectKind: confidential ? "connection_user" : "connection_identity",
        identityHoldId: hold.id,
        recipientProviderUserId: "1",
        projectId: null,
        channelId: null,
        taskId: null,
        deliveryId: null,
        originChannel: null,
        op: "identity_prompt",
        payload: { op: "identity_prompt", holdId: hold.id, reason: "identity_required" },
        destination: {
          ...base.op.destination,
          provider,
          kind: "identity_prompt",
          coordinates: { number: 999, targetKind: "issue" },
          connection: { accountId: s.accountId, provider, connectionKey: normalized.connectionKey },
        },
      };
      expect(await db.transaction((tx) => readOutboundDestination(tx, op))).toMatchObject({
        subject: "connection_user",
        authorization: { identity_hold: hold.id },
      });
      const input: OutboundDestinationInput = {
        subject: "connection_user",
        accountId: s.accountId,
        projectId: null,
        outboxRow: op,
        connection: op.destination.connection,
        recipientProviderUserId: "1",
        authorization: { identity_hold: hold.id },
        originChannel: null,
      };
      const spec = createForgeOutbound(provider, {
        clientFactory: factory,
        resolvePostingIdentity: () => Promise.resolve({ authorId: "42", login: "unc[bot]" }),
        signInUrl: "https://unc.test/login",
      }).identityPrompt;
      const ctx = {
        db,
        signal,
        checkpoint: (value: JsonValue) => {
          checkpoint = value;
          return Promise.resolve();
        },
      };
      client.postComment.mockImplementation(async (value) => {
        expect(value.target).toEqual({
          kind: confidential ? "issue" : "pr",
          number: confidential ? 13 : 1,
        });
        expect(value.body).toContain("https://unc.test/login");
        expect(value.body).not.toContain("token");
        expect(await db.select().from(forgeIdentityPrompts)).toMatchObject([
          { state: "reserved", coordinates: { confidential, number: confidential ? 13 : 1 } },
        ]);
        return {
          commentId: "19",
          authorId: "42",
          url: "https://github.com/acme/api/pull/1#issuecomment-19",
        };
      });
      expect(await required(spec.handlers.identity_prompt).dispatch(op, input, ctx)).toMatchObject({
        sent: true,
      });
      expect(await required(spec.handlers.identity_prompt).dispatch(op, input, ctx)).toMatchObject({
        sent: true,
      });
      const another = { ...op, id: (await post()).id };
      expect(
        await required(spec.handlers.identity_prompt).dispatch(
          another,
          { ...input, outboxRow: another },
          ctx,
        ),
      ).toMatchObject({ sent: true });
      expect(client.postComment).toHaveBeenCalledTimes(1);
      expect(forgeCheckpointSchema.parse(checkpoint).coordinates).toMatchObject({
        confidential,
        number: confidential ? 13 : 1,
      });
      await db
        .update(integrationInboxDeliveries)
        .set({ status: "settled", identityHoldActive: false })
        .where(eq(integrationInboxDeliveries.id, hold.id));
      expect(await required(spec.handlers.identity_prompt).dispatch(op, input, ctx)).toMatchObject({
        rejected: true,
        code: "hold_inactive",
      });
      await db.delete(integrationOutbox).where(eq(integrationOutbox.id, op.id));
      await db.delete(integrationInboxDeliveries).where(eq(integrationInboxDeliveries.id, hold.id));
      expect(await db.select().from(forgeIdentityPrompts)).toMatchObject([
        {
          state: "sent",
          outboxOpId: null,
          coordinates: { confidential, number: confidential ? 13 : 1 },
        },
      ]);
    },
  );
  describe("address-only outbound: retirement precedes forge preflight", () => {
    it.each(["pending", "unconfirmed"] as const)(
      "supersedes %s legacy status without provider preparation",
      async (status) => {
        const value = await operation({
          op: "status",
          state: "started",
          text: "Legacy lifecycle prose",
        });
        client.getCommentTarget.mockRejectedValue(new Error("preparer must not contact forge"));
        ensureRoutingProviders();
        const spec = required(getIntegrationProvider("github").channelKinds?.pr_comment?.outbound);
        const preflight = createForgeSendPreparer(factory);
        const prepare = vi
          .spyOn(spec, "prepareSend")
          .mockImplementation((root, input, options) => preflight(root, input, options));
        try {
          const token = randomUUID();
          const expires = new Date(Date.now() + 60_000);
          const [claimed] = await db
            .update(integrationOutbox)
            .set({
              op: value.op.op,
              payload: value.op.payload,
              destination: value.op.destination,
              status,
              claimToken: status === "pending" ? token : null,
              claimExpiresAt: status === "pending" ? expires : null,
              reconcileClaimToken: status === "unconfirmed" ? token : null,
              reconcileClaimExpiresAt: status === "unconfirmed" ? expires : null,
            })
            .where(eq(integrationOutbox.id, value.op.id))
            .returning();
          const job =
            status === "pending"
              ? createIntegrationOutboxDispatchJob(db)
              : createIntegrationOutboxReconcileJob(db);
          await db.insert(integrationProviderHealth).values({
            accountId: s.accountId,
            provider: "github",
            consecutiveFailures: 3,
            episodeStartedAt: new Date(0),
            lastFailureAt: new Date(0),
          });
          const healthBefore = await db.select().from(integrationProviderHealth);
          await job.run(required(claimed));
          expect(await db.select().from(integrationProviderHealth)).toEqual(healthBefore);
          expect(await db.select().from(integrationDeliveryFailures)).toEqual([]);
          expect(await row(value.op.id)).toMatchObject({
            status: "superseded",
            lastErrorCode: "retired_operation",
            dueAt: null,
            retryAfter: null,
            claimToken: null,
            claimExpiresAt: null,
            reconcileDueAt: null,
            reconcileClaimToken: null,
            reconcileClaimExpiresAt: null,
          });
          expect(prepare).not.toHaveBeenCalled();
          expect(factory).not.toHaveBeenCalled();
          expect(client.getCommentTarget).not.toHaveBeenCalled();
          expect(client.postComment).not.toHaveBeenCalled();
          expect(client.updateComment).not.toHaveBeenCalled();
        } finally {
          prepare.mockRestore();
        }
      },
    );
  });
  it.each(["deleted", "forbidden", "rate_limited", "runtime_required"] as const)(
    "records the real forge adapter's %s outcome without losing contact evidence",
    async (failure) => {
      await installLegacyTaskStatusPreset(db, s.taskId, "running");
      coordinates = { ...coordinates, targetKind: "issue" };
      await db
        .update(taskChannels)
        .set({ provider: "github", kind: "issue_comment", coordinates })
        .where(eq(taskChannels.id, channelId));
      ensureRoutingProviders();
      const kind = required(getIntegrationProvider("github").channelKinds?.issue_comment);
      const original = kind.outbound;
      kind.outbound = outbound;
      try {
        const queued = await db.transaction((tx) =>
          enqueueOutboxOp(tx, {
            subject: { taskId: s.taskId, channelId },
            op: "post",
            payload: { op: "post", text: "PRIVATE-AGENT-REPLY" },
            actor: { kind: "agent", agentId: s.coordinator.id },
            idempotencyKey: randomUUID(),
          }),
        );
        if (failure === "deleted")
          client.getCommentTarget.mockRejectedValue(
            new GitProviderError("PRIVATE-PROVIDER-ERROR", 404, "not_found"),
          );
        else
          client.postComment.mockRejectedValue(
            failure === "forbidden"
              ? new GitProviderError("PRIVATE-PROVIDER-ERROR", 403, "forbidden")
              : failure === "rate_limited"
                ? new GitProviderRateLimitedError("PRIVATE-PROVIDER-ERROR")
                : new RuntimeRequiredError(),
          );
        const publication = vi.spyOn(taskEventHub, "publishUiTaskEvent");
        await dispatch();
        expect(client.getCommentTarget).toHaveBeenCalledTimes(1);
        expect(client.postComment).toHaveBeenCalledTimes(failure === "deleted" ? 0 : 1);
        const health = await db.select().from(integrationProviderHealth);
        if (failure === "runtime_required") expect(health).toEqual([]);
        else
          expect(health).toMatchObject([
            { accountId: s.accountId, provider: "github", consecutiveFailures: 1 },
          ]);
        const permanent = failure === "deleted" || failure === "forbidden";
        expect(await row(queued.id)).toMatchObject({
          status: permanent ? "failed" : "pending",
          claimToken: null,
          claimExpiresAt: null,
          ...(permanent
            ? {
                lastErrorCode:
                  failure === "deleted" ? "destination_deleted" : "destination_access_revoked",
              }
            : {}),
        });
        expect(
          required((await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0])
            .status,
        ).toBe(failure === "deleted" ? "closed" : "active");
        const demands = await db.select().from(integrationDeliveryFailures);
        expect(demands).toHaveLength(permanent ? 1 : 0);
        if (permanent) {
          expect(demands[0]).toMatchObject({
            outboxId: queued.id,
            taskId: s.taskId,
            taskCycle: queued.taskCycle,
            class: "explicit_post",
            errorCode: failure === "deleted" ? "destination_deleted" : "destination_access_revoked",
          });
          const { createIntegrationDeliveryFailuresJob } =
            await import("@/server/integrations/outbound/delivery-failures");
          const job = createIntegrationDeliveryFailuresJob(db);
          for (const demand of await job.claim(db, { limit: 8 })) await job.run(demand);
          const journal = await db.select().from(events).where(eq(events.taskId, s.taskId));
          expect(
            journal.filter((event) => event.eventType === "TaskChannelDeliveryFailed"),
          ).toHaveLength(1);
          expect(
            journal.some(
              (event) =>
                event.payload.type === "TaskFailed" &&
                event.payload.failureReason === "channel_delivery_failed",
            ),
          ).toBe(true);
          expect(
            publication.mock.calls.filter(
              ([, event]) => event.eventType === "TaskChannelDeliveryFailed",
            ),
          ).toHaveLength(1);
          expect(
            JSON.stringify(
              journal.filter((event) => event.eventType === "TaskChannelDeliveryFailed"),
            ),
          ).not.toContain("PRIVATE-");
        }
      } finally {
        kind.outbound = original;
      }
    },
  );
  it("refunds the real forge adapter's runtime wait on the episode clock and fails it at the deadline", async () => {
    await installLegacyTaskStatusPreset(db, s.taskId, "running");
    coordinates = { ...coordinates, targetKind: "issue" };
    await db
      .update(taskChannels)
      .set({ provider: "github", kind: "issue_comment", coordinates })
      .where(eq(taskChannels.id, channelId));
    await db.update(runtimes).set({
      status: "disconnected",
      activeConnectionId: null,
      activeConnectionSeq: null,
      connectionLeaseAt: null,
    });
    ensureRoutingProviders();
    const kind = required(getIntegrationProvider("github").channelKinds?.issue_comment);
    const original = kind.outbound;
    kind.outbound = outbound;
    try {
      const queued = await db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject: { taskId: s.taskId, channelId },
          op: "post",
          payload: { op: "post", text: "reply" },
          actor: { kind: "agent", agentId: s.coordinator.id },
          idempotencyKey: randomUUID(),
        }),
      );
      client.postComment.mockRejectedValue(new RuntimeRequiredError());
      await dispatch();
      const first = await row(queued.id);
      const firstFailedAt = required(first.retryFirstFailedAt);
      expect(first).toMatchObject({
        status: "pending",
        attempts: 0,
        lastErrorCode: "runtime_required",
        retryAfter: first.dueAt,
      });
      expect(first.dueAt).toEqual(new Date(firstFailedAt.getTime() + 5000));
      await dispatch(required(first.dueAt));
      const second = await row(queued.id);
      expect(client.postComment).toHaveBeenCalledTimes(2);
      expect(second).toMatchObject({
        status: "pending",
        attempts: 0,
        retryFirstFailedAt: firstFailedAt,
      });
      expect(second.retryAfter).toEqual(second.dueAt);
      const expired = new Date(Date.now() - RETRY_GIVE_UP_MS);
      await db
        .update(integrationOutbox)
        .set({ retryFirstFailedAt: expired, dueAt: expired, retryAfter: expired })
        .where(eq(integrationOutbox.id, queued.id));
      await dispatch();
      expect(await row(queued.id)).toMatchObject({
        status: "failed",
        attempts: 0,
        dueAt: null,
        lastErrorCode: "retry_exhausted",
      });
      expect(client.postComment).toHaveBeenCalledTimes(2);
      expect(await dispatch()).toEqual([]);
    } finally {
      kind.outbound = original;
    }
  });
  it.each(["explicit", "system", "origin", "transient"])(
    "counts contacted forge preflight failures and settles %s with the correct class",
    async (kind) => {
      await installLegacyTaskStatusPreset(db, s.taskId, "running");
      const value = await operation();
      const payload: OutboxOpPayload =
        kind === "origin"
          ? {
              op: "result_card",
              text: "Result",
              result: { status: "completed", summary: "Result" },
              automaticResult: true,
            }
          : { op: "post", text: "PRIVATE-DESTINATION-CONTENT" };
      await db.update(taskChannels).set({ coordinates }).where(eq(taskChannels.id, channelId));
      await db
        .update(integrationOutbox)
        .set({
          destination: { ...value.op.destination, provider: "fixture-outbound", kind: "plain" },
          op: payload.op,
          payload,
          actor:
            kind === "explicit" ? { kind: "agent", agentId: s.coordinator.id } : { kind: "system" },
        })
        .where(eq(integrationOutbox.id, value.op.id));
      client.getCommentTarget.mockRejectedValue(
        new GitProviderError(
          "PRIVATE-FORGE-RESPONSE",
          kind === "transient" ? 503 : 403,
          kind === "transient" ? "transient" : "forbidden",
        ),
      );
      const spec = required(
        getIntegrationProvider("fixture-outbound").channelKinds?.plain?.outbound,
      );
      const original = Object.getOwnPropertyDescriptor(spec, "prepareSend");
      const codes = spec.errorCodes;
      spec.errorCodes = [...(codes ?? []), "destination_access_revoked"];
      spec.prepareSend = createForgeSendPreparer(factory);
      try {
        for (let attempt = 0; attempt < (kind === "transient" ? 3 : 1); attempt++) {
          await ready(value.op.id);
          await dispatch();
        }
      } finally {
        if (original) Object.defineProperty(spec, "prepareSend", original);
        else delete spec.prepareSend;
        spec.errorCodes = codes;
      }
      const { integrationProviderHealth, integrationDeliveryFailures } =
        await import("@/server/db/schema");
      expect(client.getCommentTarget).toHaveBeenCalledTimes(kind === "transient" ? 3 : 1);
      expect(client.postComment).not.toHaveBeenCalled();
      expect(fixtureOutboundControls.calls).toEqual([]);
      expect(await db.select().from(integrationProviderHealth)).toMatchObject([
        {
          accountId: s.accountId,
          provider: "fixture-outbound",
          consecutiveFailures: kind === "transient" ? 3 : 1,
        },
      ]);
      const failures = await db.select().from(integrationDeliveryFailures);
      if (kind === "transient") {
        expect(failures).toEqual([]);
        expect((await row(value.op.id)).status).toBe("pending");
        return;
      }
      expect(failures).toMatchObject([
        {
          class:
            kind === "explicit" ? "explicit_post" : kind === "origin" ? "origin_result" : "system",
          errorCode: "destination_access_revoked",
        },
      ]);
      const { createIntegrationDeliveryFailuresJob } =
        await import("@/server/integrations/outbound/delivery-failures");
      const job = createIntegrationDeliveryFailuresJob(db);
      for (const claim of await job.claim(db, { limit: 8 })) await job.run(claim);
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.phase ===
          "closed",
      ).toBe(kind !== "system");
      const chat = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "TaskChannelDeliveryFailed"));
      expect(chat).toHaveLength(1);
      expect(JSON.stringify(chat)).not.toContain("PRIVATE-");
    },
  );
});

describe("provider-neutral send preparation fences", () => {
  let preparation: PrepareSendResult;
  let allowed: boolean;
  let prepare: ReturnType<typeof vi.fn<NonNullable<ChannelOutboundSpec["prepareSend"]>>>;
  let verify: ReturnType<
    typeof vi.fn<(input: OutboundDestinationInput, evidence?: JsonValue) => boolean>
  >;
  beforeEach(async () => {
    await setupOutboundFixture();
    preparation = { evidence: { revision: 1 } };
    allowed = true;
    prepare = vi.fn((root) => {
      expect(root).toBe(db);
      return Promise.resolve(preparation);
    });
    verify = vi.fn(
      (_input, evidence) => allowed && JSON.stringify(evidence) === JSON.stringify({ revision: 1 }),
    );
    const provider = `prepared-outbox-${randomUUID()}`;
    const authorityKind = `prepared-authority-${randomUUID()}`;
    const baseAuthority = getAuthorityKind("fixture_outbound");
    registerAuthorityKind({
      ...baseAuthority,
      kind: authorityKind,
      async acquireSendAuthority(tx, input, evidence) {
        expect(tx).not.toBe(db);
        if (input.purpose !== "reconcile" && !verify(input, evidence))
          return { refused: "destination_access_revoked" };
        if (!baseAuthority.acquireSendAuthority) throw new Error("missing base authority");
        return baseAuthority.acquireSendAuthority(tx, input, evidence);
      },
    });
    const base = required(getIntegrationProvider("fixture-outbound").channelKinds?.plain);
    const spec = required(base.outbound);
    registerIntegrationProvider({
      id: provider,
      source: "webhook",
      eventTypes: {},
      channelKinds: {
        plain: {
          ...base,
          outbound: {
            ...spec,
            prepareSend: prepare,
            errorCodes: ["preflight_blocked"],
            sendAuthorityKind: authorityKind,
            sendFence: (input) => ({ ...spec.sendFence(input), authorityKind }),
          },
        },
      },
    });
    await db.update(taskChannels).set({ provider }).where(eq(taskChannels.id, channelId));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupOutboundFixture();
  });
  it("prepares on the root handle, verifies under authority and dispatches exactly once", async () => {
    const op = await post();
    await dispatch();
    expect((await row(op.id)).status).toBe("sent");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(fixtureOutboundControls.calls).toHaveLength(1);
  });
  it.each(["preflight", "revoked"])(
    "fails %s preparation definitively with no send and retries with fresh evidence",
    async (mode) => {
      const op = await post();
      if (mode === "preflight") preparation = { refused: "preflight_blocked" };
      else allowed = false;
      await dispatch();
      expect(await row(op.id)).toMatchObject({
        status: "failed",
        lastErrorCode: mode === "preflight" ? "preflight_blocked" : "destination_unauthorized",
      });
      expect(fixtureOutboundControls.calls).toHaveLength(0);
      preparation = { evidence: { revision: 1 } };
      allowed = true;
      await caller().retry({ opId: op.id });
      await dispatch();
      expect((await row(op.id)).status).toBe("sent");
      expect(prepare.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(fixtureOutboundControls.calls).toHaveLength(1);
    },
  );
  it("reconciles Retry of a possibly transmitted operation without preparing or resending", async () => {
    const op = await post();
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    const prepared = prepare.mock.calls.length;
    await caller().retry({ opId: op.id });
    expect(await row(op.id)).toMatchObject({ status: "unconfirmed" });
    expect(prepare).toHaveBeenCalledTimes(prepared);
    fixtureOutboundControls.reconcile = () =>
      Promise.resolve({
        found: true,
        providerMessageId: "existing-message",
        receipt: { coordinates: { messageId: "existing-message" } },
      });
    const job = createIntegrationOutboxReconcileJob(db);
    for (const claim of await job.claim(db, { limit: 10 })) await job.run(claim);
    await dispatch();
    expect(await row(op.id)).toMatchObject({
      status: "sent",
      providerMessageId: "existing-message",
    });
    expect(fixtureOutboundControls.calls).toHaveLength(1);
  });
  it("owns repair preparation against competing Retry and worker claims, then sends once", async () => {
    const op = await post();
    preparation = { refused: "preflight_blocked" };
    await dispatch();
    preparation = { evidence: { revision: 1 } };
    const barrier = outboundBarrier();
    prepare.mockImplementationOnce(async () => {
      await barrier.wait();
      return preparation;
    });
    const repair = caller().retry({ opId: op.id });
    await barrier.reached;
    try {
      await expect(caller().retry({ opId: op.id })).rejects.toThrow(
        /another repair or delivery worker holds it/,
      );
      await dispatch();
      expect(fixtureOutboundControls.calls).toHaveLength(0);
    } finally {
      barrier.release();
    }
    await repair;
    await dispatch();
    await dispatch();
    expect((await row(op.id)).status).toBe("sent");
    expect(fixtureOutboundControls.calls).toHaveLength(1);
  });
  it("refuses Retry preparation after project deletion starts", async () => {
    const op = await post();
    preparation = { refused: "preflight_blocked" };
    await dispatch();
    const prepared = prepare.mock.calls.length;
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, s.projectId));
    await expect(caller().retry({ opId: op.id })).rejects.toThrow();
    expect(prepare).toHaveBeenCalledTimes(prepared);
    expect(fixtureOutboundControls.calls).toHaveLength(0);
    expect((await row(op.id)).status).toBe("failed");
  });
  it("keeps retryable preflight pending with bounded retry-after, never unconfirmed", async () => {
    const op = await post();
    preparation = { retryable: true, code: "rate_limited", retryAfterMs: 60000 };
    await dispatch();
    expect(await row(op.id)).toMatchObject({ status: "pending", lastErrorCode: "rate_limited" });
    expect((await row(op.id)).retryAfter?.getTime()).toBeGreaterThan(Date.now() + 50000);
    expect(fixtureOutboundControls.calls).toHaveLength(0);
    expect(verify).not.toHaveBeenCalled();
  });
  it("rejects missing, expired and mutated proof snapshots before send authority", async () => {
    const queued = await post();
    const job = createIntegrationOutboxDispatchJob(db);
    const op = required(
      (await job.claim(db, { limit: 10 })).find((claim) => claim.id === queued.id),
    );
    const prepared = await prepareOutboxSendEvidence(db, op);
    const input = await readOutboundDestination(db, op);
    await db.transaction(async (tx) => {
      await prepareOutboxAccountAuthority(tx, op);
      await expect(acquireOutboxSendAuthority(tx, input)).rejects.toThrow();
      if (!prepared) throw new Error("missing prepared evidence");
      await expect(
        acquireOutboxSendAuthority(tx, input, { ...prepared, preparedAt: Date.now() - 60001 }),
      ).rejects.toThrow();
      for (const change of [
        { resendCount: 1 },
        { rootGeneration: 1 },
        { payload: { op: "post" as const, text: "changed" } },
        { actor: { kind: "user" as const, userId: s.userId } },
        { accessRevision: 2 },
        { claimToken: randomUUID() },
      ])
        await expect(
          acquireOutboxSendAuthority(tx, { ...input, outboxRow: { ...op, ...change } }, prepared),
        ).rejects.toThrow();
      await expect(acquireOutboxSendAuthority(tx, input, prepared)).resolves.toBeDefined();
    });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(fixtureOutboundControls.calls).toHaveLength(0);
  });
  it("rechecks TTL after waiting for the authority fence", async () => {
    const queued = await post();
    const job = createIntegrationOutboxDispatchJob(db);
    const op = required(
      (await job.claim(db, { limit: 10 })).find((claim) => claim.id === queued.id),
    );
    const prepared = await prepareOutboxSendEvidence(db, op);
    const input = await readOutboundDestination(db, op);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    verify.mockImplementation(() => {
      clock.mockReturnValue(now + 60001);
      return true;
    });
    await expect(
      db.transaction(async (tx) => {
        await prepareOutboxAccountAuthority(tx, op);
        return acquireOutboxSendAuthority(tx, input, prepared);
      }),
    ).rejects.toThrow();
    expect(fixtureOutboundControls.calls).toHaveLength(0);
  });
  it("skips send preflight during checkIfSent/reconcile but re-prepares explicit resend", async () => {
    const op = await post();
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    expect((await row(op.id)).status).toBe("unconfirmed");
    const calls = prepare.mock.calls.length;
    preparation = { refused: "preflight_blocked" };
    await caller().checkIfSent({ opId: op.id });
    const job = createIntegrationOutboxReconcileJob(db);
    const claims = await job.claim(db, { limit: 10 });
    for (const claim of claims) await job.run(claim);
    expect(prepare).toHaveBeenCalledTimes(calls);
    await expect(caller().resend({ opId: op.id })).rejects.toThrow();
    expect(prepare.mock.calls.length).toBeGreaterThan(calls);
    expect(fixtureOutboundControls.calls).toHaveLength(1);
  });
});

describe("disclosure grant outbox", () => {
  beforeEach(setupOutboundFixture);
  afterEach(cleanupOutboundFixture);
  async function grantFixture() {
    const { createDisclosureGrant } =
      await import("@/server/integrations/outbound/disclosure-grants");
    const [source] = await db
      .insert(taskChannels)
      .values({
        taskId: s.taskId,
        provider: "fixture-outbound",
        kind: "plain",
        logicalKey: randomUUID(),
        coordinates: { connectionKey: key, conversation: "private" },
        privacy: "private",
        ownerUserId: s.userId,
        side: true,
        result: false,
      })
      .returning();
    return db.transaction((tx) =>
      createDisclosureGrant(tx, {
        taskId: s.taskId,
        ownerUserId: s.userId,
        sourceChannelId: required(source).id,
        generation: 1,
        purpose: "result",
        target: { kind: "result_attempt", id: "attempt", revision: "1" },
        coveredEntities: [{ kind: "document", id: "document", revision: "7" }],
        destinationChannelIds: [channelId],
        idempotencyKey: "grant",
      }),
    );
  }
  async function disclosed(
    grant: Awaited<ReturnType<typeof grantFixture>>,
    identity = randomUUID(),
  ) {
    const { enqueueDisclosureOutbox } =
      await import("@/server/integrations/outbound/disclosure-grants");
    return db.transaction((tx) =>
      enqueueDisclosureOutbox(tx, {
        disclosure: { grantId: grant.id, generation: grant.generation },
        subject: { taskId: s.taskId, channelId },
        op: "post",
        payload: { op: "post", text: "Explicitly shared content" },
        actor: { kind: "user", userId: s.userId },
        idempotencyKey: identity,
      }),
    );
  }
  async function revoke(grant: Awaited<ReturnType<typeof grantFixture>>) {
    const { revokeDisclosureGrant } =
      await import("@/server/integrations/outbound/disclosure-grants");
    return db.transaction((tx) =>
      revokeDisclosureGrant(tx, {
        grantId: grant.id,
        generation: grant.generation,
        ownerUserId: s.userId,
      }),
    );
  }
  it.each(["valid", "revoked", "different_destination", "automatic"] as const)(
    "checks explicit disclosure before automatic Result routing: %s",
    async (mode) => {
      const grant = await grantFixture();
      const op = await disclosed(grant);
      await db.update(taskChannels).set({ result: false }).where(eq(taskChannels.id, channelId));
      const [source] = await db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, grant.sourceChannelId));
      await db
        .update(tasks)
        .set({
          integrationOriginChannelKey: required(source).logicalKey,
          automaticResultChannelKey: required(source).logicalKey,
        })
        .where(eq(tasks.id, s.taskId));
      await db
        .update(integrationOutbox)
        .set({
          actor: { kind: "system" },
          ...(mode === "automatic"
            ? {
                disclosureGrantId: null,
                disclosureGeneration: null,
                payload: { ...op.payload, automaticResult: true as const },
              }
            : {}),
        })
        .where(eq(integrationOutbox.id, op.id));
      if (mode === "revoked" || mode === "different_destination")
        await db
          .update(integrationDisclosureGrants)
          .set(mode === "revoked" ? { revokedAt: new Date() } : { destinationChannelIds: [] })
          .where(eq(integrationDisclosureGrants.id, grant.id));
      await dispatch();
      if (mode === "valid") {
        expect((await row(op.id)).status).toBe("sent");
        expect(fixtureOutboundControls.calls).toHaveLength(1);
      } else {
        expect(await row(op.id)).toMatchObject({
          status: mode === "automatic" ? "superseded" : "failed",
          lastErrorCode:
            mode === "revoked"
              ? "disclosure_revoked"
              : mode === "different_destination"
                ? "destination_unauthorized"
                : "retired_operation",
        });
        expect(fixtureOutboundControls.calls).toEqual([]);
      }
    },
  );
  it("fences exact entity coverage and cancels queued disclosures without posting", async () => {
    const { findDisclosureGrantCoverage } =
      await import("@/server/integrations/outbound/disclosure-grants");
    const grant = await grantFixture();
    const op = await disclosed(grant);
    await db.transaction(async (tx) => {
      expect(
        (
          await findDisclosureGrantCoverage(tx, {
            taskId: s.taskId,
            channelId,
            entity: { kind: "document", id: "document", revision: "7" },
          })
        )?.id,
      ).toBe(grant.id);
      expect(
        await findDisclosureGrantCoverage(tx, {
          taskId: s.taskId,
          channelId,
          entity: { kind: "document", id: "document", revision: "8" },
        }),
      ).toBeNull();
      expect(
        await findDisclosureGrantCoverage(tx, {
          taskId: s.taskId,
          channelId,
          entity: { kind: "task", id: s.taskId, revision: "1" },
        }),
      ).toBeNull();
    });
    await revoke(grant);
    expect((await row(op.id)).status).toBe("superseded");
    await dispatch();
    expect(fixtureOutboundControls.calls).toEqual([]);
    await expect(disclosed(grant)).rejects.toMatchObject({ code: "disclosure_revoked" });
    await db.transaction(async (tx) => {
      expect(
        await findDisclosureGrantCoverage(tx, {
          taskId: s.taskId,
          channelId,
          entity: { kind: "document", id: "document", revision: "7" },
        }),
      ).toBeNull();
    });
  });
  it("revokes confirmed messages with one idempotent delete and retains their cleanup provenance", async () => {
    const grant = await grantFixture();
    const op = await disclosed(grant);
    await dispatch();
    const sent = await row(op.id);
    const first = await revoke(grant);
    const second = await revoke(grant);
    expect(first.postedMessages).toHaveLength(1);
    expect(second.postedMessages[0]?.deleteOpId).toBe(first.postedMessages[0]?.deleteOpId);
    const deletes = await db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.op, "delete"));
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.payload).toEqual({
      op: "delete",
      providerMessageId: sent.providerMessageId,
    });
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({ rejected: true, code: "destination_access_revoked" });
    await dispatch();
    const cleanupId = required(deletes[0]).id;
    expect((await row(cleanupId)).status).toBe("failed");
    expect(
      (await listLoopOperations(db, caller(), { taskId: s.taskId })).find(
        (value) => value.id === cleanupId,
      ),
    ).toMatchObject({
      operationLabel: "Removing a revoked shared message",
      providerLabel: "Integration",
    });
    expect(
      (await listLoopOperations(db, caller(), { taskId: s.taskId })).find(
        (value) => value.id === cleanupId,
      )?.actions.retry,
    ).toBe(true);
    delete fixtureOutboundControls.dispatch;
    await caller().retry({ opId: cleanupId });
    await dispatch();
    expect((await row(cleanupId)).status).toBe("sent");
    await db.update(integrationOutbox).set({ updatedAt: new Date(Date.now() - 40 * 86400000) });
    await pruneIntegrationOutbox(db);
    expect((await row(op.id)).payload).toEqual({ compacted: true });
    expect((await revoke(grant)).postedMessages[0]?.deleteOpId).toBe(
      first.postedMessages[0]?.deleteOpId,
    );
  });
  it.each([false, true])(
    "preserves a held provider call through revoke, lost response=%s",
    async (lost) => {
      const grant = await grantFixture();
      const op = await disclosed(grant);
      const barrier = outboundBarrier();
      fixtureOutboundControls.dispatch = async (sent) => {
        if (sent.op === "delete") return { sent: true };
        await barrier.wait();
        fixtureOutboundControls.receipts.set(sent.marker ?? sent.id, {
          providerMessageId: "known-message",
          coordinates: sent.destination.coordinates,
        });
        return lost
          ? { ambiguous: true }
          : {
              sent: true,
              providerMessageId: "known-message",
              receipt: { coordinates: sent.destination.coordinates },
            };
      };
      const sending = dispatch();
      await barrier.reached;
      try {
        await revoke(grant);
        expect((await row(op.id)).status).toBe("sending");
      } finally {
        barrier.release();
      }
      await sending;
      if (lost) {
        expect((await row(op.id)).status).toBe("unconfirmed");
        const actions = (await listLoopOperations(db, caller(), { taskId: s.taskId })).find(
          (value) => value.id === op.id,
        )?.actions;
        expect(actions).toMatchObject({ resend: false, dismiss: false });
        await expect(caller().resend({ opId: op.id })).rejects.toThrow(
          /carries a disclosure grant and cannot be resent$/,
        );
        await expect(caller().dismiss({ opId: op.id })).rejects.toThrow(
          /carries a disclosure grant and cannot be dismissed$/,
        );
        const reconcile = createIntegrationOutboxReconcileJob(db);
        const claims = await reconcile.claim(db, { limit: 32 });
        for (const claim of claims) await reconcile.run(claim);
      }
      expect((await row(op.id)).status).toBe("sent");
      const deletes = await db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.op, "delete"));
      expect(deletes).toHaveLength(1);
      expect(deletes[0]?.payload).toEqual({ op: "delete", providerMessageId: "known-message" });
      await dispatch();
      expect(fixtureOutboundControls.calls.filter((call) => call.op === "post")).toHaveLength(1);
      expect((await row(required(deletes[0]).id)).status).toBe("sent");
      expect(
        (await listLoopOperations(db, caller(), { taskId: s.taskId })).find(
          (value) => value.id === op.id,
        )?.actions.resend,
      ).toBe(false);
    },
  );
  it("Check if sent restarts revoked ambiguous disclosure reconciliation without resend authority and deletes a late-found copy", async () => {
    const grant = await grantFixture();
    const op = await disclosed(grant);
    fixtureOutboundControls.dispatch = () => Promise.resolve({ ambiguous: true });
    await dispatch();
    expect((await row(op.id)).status).toBe("unconfirmed");
    await revoke(grant);
    await db
      .update(integrationOutbox)
      .set({ reconcileDueAt: null, reconcileAttempts: 5, reconcileLastErrorCode: "not_found" })
      .where(eq(integrationOutbox.id, op.id));
    await expect(caller().retry({ opId: op.id })).resolves.toMatchObject({ status: "unconfirmed" });
    await expect(caller().resend({ opId: op.id })).rejects.toThrow(
      /carries a disclosure grant and cannot be resent$/,
    );
    await expect(caller().checkIfSent({ opId: op.id })).resolves.toMatchObject({
      status: "unconfirmed",
    });
    expect((await row(op.id)).reconcileAttempts).toBe(0);
    expect((await row(op.id)).reconcileDueAt).toBeInstanceOf(Date);
    fixtureOutboundControls.reconcile = () =>
      Promise.resolve({
        found: true,
        providerMessageId: "late-public-copy",
        receipt: { coordinates: op.destination.coordinates },
      });
    const reconcile = createIntegrationOutboxReconcileJob(db);
    for (const claim of await reconcile.claim(db, { limit: 32 })) await reconcile.run(claim);
    expect((await row(op.id)).status).toBe("sent");
    const deletes = await db
      .select()
      .from(integrationOutbox)
      .where(
        and(eq(integrationOutbox.disclosureGrantId, grant.id), eq(integrationOutbox.op, "delete")),
      );
    expect(deletes).toMatchObject([
      { payload: { op: "delete", providerMessageId: "late-public-copy" } },
    ]);
    delete fixtureOutboundControls.dispatch;
    await dispatch();
    expect((await row(required(deletes[0]).id)).status).toBe("sent");
    expect(fixtureOutboundControls.calls.filter((call) => call.op === "post")).toHaveLength(1);
  });
  it("cancels an unsent disclosure root and advances its generation before a later send", async () => {
    await profile();
    channelId = await channel("root");
    const grant = await grantFixture();
    const root = await disclosed(grant);
    expect(root.op).toBe("create_root");
    await revoke(grant);
    expect((await row(root.id)).status).toBe("superseded");
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0]
        ?.rootGeneration,
    ).toBe(1);
    await dispatch();
    expect(fixtureOutboundControls.calls).toHaveLength(0);
    const next = await post("Later ordinary content");
    expect(next).toMatchObject({ op: "create_root", rootGeneration: 1, disclosureGrantId: null });
    await dispatch();
    expect((await row(next.id)).status).toBe("sent");
  });
  it("keeps an in-flight disclosure root until late confirmation, then deletes it and creates a fresh root", async () => {
    await profile();
    channelId = await channel("root");
    const grant = await grantFixture();
    const root = await disclosed(grant);
    const gate = outboundBarrier();
    fixtureOutboundControls.dispatch = async (op) => {
      await gate.wait();
      return {
        sent: true,
        providerMessageId: "disclosure-root",
        receipt: {
          coordinates: { ...op.destination.coordinates, conversation: "disclosure-root" },
        },
      };
    };
    const sending = dispatch();
    await gate.reached;
    try {
      await revoke(grant);
      expect((await row(root.id)).status).toBe("sending");
      expect(
        (await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0]
          ?.rootGeneration,
      ).toBe(0);
    } finally {
      gate.release();
    }
    await sending;
    delete fixtureOutboundControls.dispatch;
    expect((await row(root.id)).status).toBe("sent");
    await dispatch();
    const retired = (await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0];
    expect(retired).toMatchObject({
      rootGeneration: 1,
      status: "pending",
      coordinates: { connectionKey: key },
    });
    expect(
      (
        await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.channelId, channelId))
      )[0]?.status,
    ).toBe("closed");
    expect(fixtureOutboundControls.calls.filter((op) => op.op === "delete")).toHaveLength(1);
    const next = await post("New public root");
    expect(next).toMatchObject({ op: "create_root", rootGeneration: 1 });
    await dispatch();
    expect((await row(next.id)).status).toBe("sent");
  });
  it("redacts a disclosure root with later ordinary traffic without breaking continuation", async () => {
    const { DISCLOSURE_ROOT_REDACTION } =
      await import("@/server/integrations/outbound/disclosure-roots");
    await profile();
    channelId = await channel("root");
    const grant = await grantFixture();
    const root = await disclosed(grant);
    await dispatch();
    const sent = await row(root.id);
    const later = await post("Later ordinary discussion");
    await dispatch();
    await revoke(grant);
    await dispatch();
    const cleanups = fixtureOutboundControls.calls.filter((op) => op.op === "delete");
    expect(cleanups).toHaveLength(1);
    expect(cleanups[0]?.payload).toEqual({
      op: "delete",
      providerMessageId: sent.providerMessageId,
      redactText: DISCLOSURE_ROOT_REDACTION,
    });
    const preserved = (
      await db.select().from(taskChannels).where(eq(taskChannels.id, channelId))
    )[0];
    expect(preserved).toMatchObject({ rootGeneration: 0, status: "active" });
    expect(preserved?.coordinates.conversation).toBe(sent.providerMessageId);
    expect((await row(later.id)).status).toBe("sent");
    const next = await post("Continuation remains usable");
    expect(next.op).toBe("post");
    expect(
      (
        await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.channelId, channelId))
      )[0]?.status,
    ).toBe("open");
  });
  it("reparents ordinary pending traffic away from a cancelled sensitive root", async () => {
    await profile();
    channelId = await channel("root");
    const grant = await grantFixture();
    const root = await disclosed(grant);
    const ordinary = await post("Ordinary dependent content");
    expect(ordinary.dependsOnOpId).toBe(root.id);
    await revoke(grant);
    const replacement = required(
      (
        await db
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.channelId, channelId),
              eq(integrationOutbox.op, "create_root"),
              eq(integrationOutbox.rootGeneration, 1),
            ),
          )
      )[0],
    );
    expect(replacement.disclosureGrantId).toBeNull();
    expect(replacement.payload).not.toHaveProperty("text", "Explicitly shared content");
    expect((await row(ordinary.id)).dependsOnOpId).toBe(replacement.id);
    await dispatch();
    await dispatch();
    expect((await row(replacement.id)).status).toBe("sent");
    expect((await row(ordinary.id)).status).toBe("sent");
  });
  it("never deletes an ordinary root when a disclosure updates its content", async () => {
    const { enqueueDisclosureOutbox } =
      await import("@/server/integrations/outbound/disclosure-grants");
    const { DISCLOSURE_ROOT_REDACTION } =
      await import("@/server/integrations/outbound/disclosure-roots");
    await profile();
    channelId = await channel("root");
    const ordinary = await post("Ordinary root");
    await dispatch();
    const sent = await row(ordinary.id);
    const grant = await grantFixture();
    await db.transaction((tx) =>
      enqueueDisclosureOutbox(tx, {
        subject: { taskId: s.taskId, channelId },
        disclosure: { grantId: grant.id, generation: 1 },
        op: "update",
        payload: {
          op: "update",
          providerMessageId: required(sent.providerMessageId),
          text: "Disclosed content",
        },
        actor: { kind: "user", userId: s.userId },
        idempotencyKey: "disclosed-update",
      }),
    );
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({
        sent: true,
        providerMessageId: required(sent.providerMessageId),
        receipt: required(sent.receipt),
      });
    await dispatch();
    delete fixtureOutboundControls.dispatch;
    await revoke(grant);
    await dispatch();
    expect(fixtureOutboundControls.calls.find((op) => op.op === "delete")?.payload).toEqual({
      op: "delete",
      providerMessageId: sent.providerMessageId,
      redactText: DISCLOSURE_ROOT_REDACTION,
    });
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0]
        ?.rootGeneration,
    ).toBe(0);
    expect(
      (
        await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.channelId, channelId))
      )[0]?.status,
    ).toBe("open");
  });
  it("preserves roots whose historical traffic is beyond payload retention", async () => {
    const { DISCLOSURE_ROOT_REDACTION } =
      await import("@/server/integrations/outbound/disclosure-roots");
    await profile();
    channelId = await channel("root");
    const grant = await grantFixture();
    const root = await disclosed(grant);
    await dispatch();
    await db
      .update(integrationOutbox)
      .set({ createdAt: new Date(Date.now() - 40 * 86400000) })
      .where(eq(integrationOutbox.id, root.id));
    await revoke(grant);
    await dispatch();
    expect(fixtureOutboundControls.calls.find((op) => op.op === "delete")?.payload).toHaveProperty(
      "redactText",
      DISCLOSURE_ROOT_REDACTION,
    );
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0]
        ?.rootGeneration,
    ).toBe(0);
  });
  it("registers rich-unfurl provenance and notifies revoke convergence for late rich outcomes", async () => {
    const { recordDisclosureUnfurl, registerDisclosureRevokeHook } =
      await import("@/server/integrations/outbound/disclosure-grants");
    const grant = await grantFixture();
    const hook = vi.fn<
      import("@/server/integrations/outbound/disclosure-grants").DisclosureRevokeHook
    >(() => Promise.resolve());
    const unregister = registerDisclosureRevokeHook(hook);
    try {
      await revoke(grant);
      await db.transaction((tx) =>
        recordDisclosureUnfurl(tx, {
          grantId: grant.id,
          generation: grant.generation,
          ref: {
            projectionId: randomUUID(),
            channelId,
            providerMessageId: "human-message",
            url: "https://unc.test/result",
          },
        }),
      );
      expect(hook).toHaveBeenCalledTimes(2);
      expect(hook.mock.calls.at(-1)?.[1].richUnfurls).toHaveLength(1);
    } finally {
      unregister();
    }
  });
});

describe("Delivery failures task sidebar summaries", () => {
  beforeEach(setupOutboundFixture);
  afterEach(cleanupOutboundFixture);

  it("filters Forge private failures with prepared viewer evidence before pagination and repairs", async () => {
    const loop = await profile();
    const publicOps = [await post("public one"), await post("public two")];
    const privateChannelId = await channel();
    const spec = required(getIntegrationProvider("github").channelKinds?.pr_comment);
    const savedAccess = spec.privateAccess;
    const prepare = vi.fn<NonNullable<typeof savedAccess>["prepare"]>((_db, input) =>
      Promise.resolve({ userId: input.actorOrViewerUserId }),
    );
    spec.privateAccess = {
      prepare,
      verify: (_tx, input) =>
        Promise.resolve(
          input.actorOrViewerUserId === s.userId &&
            z.object({ userId: z.string() }).parse(input.evidence).userId === s.userId,
        ),
    };
    try {
      await db
        .update(taskChannels)
        .set({
          provider: "github",
          kind: "pr_comment",
          privacy: "private",
          ownerUserId: null,
        })
        .where(eq(taskChannels.id, privateChannelId));
      const privateOps = [];
      for (const text of ["private one", "private two"]) {
        const op = await post(text);
        await db
          .update(integrationOutbox)
          .set({
            channelId: privateChannelId,
            destination: { ...op.destination, provider: "github", kind: "pr_comment" },
          })
          .where(eq(integrationOutbox.id, op.id));
        privateOps.push(op);
      }
      const allOps = [...publicOps, ...privateOps];
      for (const [index, op] of allOps.entries())
        await db
          .update(integrationOutbox)
          .set({
            status: "failed",
            lastErrorCode: "provider_rejected",
            createdAt: new Date(1000 + index),
          })
          .where(eq(integrationOutbox.id, op.id));
      const other = ulid();
      await db.insert(users).values({ id: other, name: "Other", email: `${other}@test.local` });
      await db.insert(members).values({
        id: ulid(),
        userId: other,
        organizationId: s.accountId,
        role: "admin",
        createdAt: new Date(),
      });
      const owner = caller();
      const denied = caller(other);
      expect(
        (
          await listLoopOperations(db, owner, {
            taskId: s.taskId,
            failuresOnly: true,
            limit: 2,
          })
        ).map((op) => op.id),
      ).toEqual(privateOps.toReversed().map((op) => op.id));
      expect(
        (
          await listLoopOperations(db, denied, {
            taskId: s.taskId,
            failuresOnly: true,
            limit: 2,
          })
        ).map((op) => op.id),
      ).toEqual(publicOps.toReversed().map((op) => op.id));
      const first = await owner.listForLoop({ loopId: loop.id, limit: 2 });
      expect(first.map((op) => op.id)).toEqual(privateOps.toReversed().map((op) => op.id));
      const last = required(first.at(-1));
      expect(
        (
          await owner.listForLoop({
            loopId: loop.id,
            limit: 2,
            cursor: { id: last.id, createdAt: last.createdAt },
          })
        ).map((op) => op.id),
      ).toEqual(publicOps.toReversed().map((op) => op.id));
      expect((await denied.listForLoop({ loopId: loop.id, limit: 2 })).map((op) => op.id)).toEqual(
        publicOps.toReversed().map((op) => op.id),
      );
      const privateOp = required(privateOps[0]);
      for (const repair of ["retry", "checkIfSent", "resend", "dismiss"] as const)
        await expect(denied[repair]({ opId: privateOp.id })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      await expect(owner.dismiss({ opId: privateOp.id })).resolves.toMatchObject({
        id: privateOp.id,
        resolution: "dismissed",
      });
      expect(prepare).toHaveBeenCalled();
    } finally {
      if (savedAccess) spec.privateAccess = savedAccess;
      else delete spec.privateAccess;
    }
  });

  it("omits owner-private failures from other members, including admins, without leaking payloads", async () => {
    const op = await post("payload-sentinel");
    await db
      .update(taskChannels)
      .set({ privacy: "private", ownerUserId: s.userId, side: true })
      .where(eq(taskChannels.id, channelId));
    await db
      .update(integrationOutbox)
      .set({ status: "failed", lastErrorCode: "diagnostic-payload-sentinel" })
      .where(eq(integrationOutbox.id, op.id));
    const ownerRows = await listLoopOperations(db, caller(), {
      taskId: s.taskId,
      failuresOnly: true,
    });
    expect(ownerRows).toHaveLength(1);
    expect(ownerRows[0]?.lastErrorCode).toBe("provider_rejected");
    expect(JSON.stringify(ownerRows)).not.toContain("payload-sentinel");
    expect(ownerRows[0]).not.toHaveProperty("payload");
    const otherUserId = ulid();
    await db
      .insert(users)
      .values({ id: otherUserId, name: "Other", email: `${otherUserId}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: s.accountId,
      userId: otherUserId,
      role: "admin",
      createdAt: new Date(),
    });
    expect(
      await listLoopOperations(db, caller(otherUserId), {
        taskId: s.taskId,
        failuresOnly: true,
      }),
    ).toEqual([]);
    await expect(
      listLoopOperations(db, caller(ulid()), { taskId: s.taskId }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("loop operations exclude another owner's private rows before pagination and all by-id repairs return NOT_FOUND", async () => {
    const loop = await profile();
    const publicChannelId = channelId;
    const visible = [];
    for (let i = 0; i < 4; i++) {
      const op = await post(`public-${i}`);
      await db
        .update(integrationOutbox)
        .set({
          createdAt: new Date(1000 + i),
          status: "failed",
          lastErrorCode: "provider_rejected",
        })
        .where(eq(integrationOutbox.id, op.id));
      visible.push(op);
    }
    channelId = await channel();
    await db
      .update(taskChannels)
      .set({
        privacy: "private",
        ownerUserId: s.userId,
        side: true,
        loopRevisionId: loop.revision,
      })
      .where(eq(taskChannels.id, channelId));
    const privateOp = await post("private sentinel");
    await db
      .update(integrationOutbox)
      .set({ createdAt: new Date(5000), status: "failed", lastErrorCode: "provider_rejected" })
      .where(eq(integrationOutbox.id, privateOp.id));
    const other = ulid();
    await db.insert(users).values({ id: other, name: "Other admin", email: `${other}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: s.accountId,
      userId: other,
      role: "admin",
      createdAt: new Date(),
    });
    const admin = caller(other);
    const first = await admin.listForLoop({ loopId: loop.id, limit: 2 });
    expect(first.map((row) => row.id)).toEqual([visible[3]?.id, visible[2]?.id]);
    const last = required(first.at(-1));
    const second = await admin.listForLoop({
      loopId: loop.id,
      limit: 2,
      cursor: { id: last.id, createdAt: last.createdAt },
    });
    expect(second.map((row) => row.id)).toEqual([visible[1]?.id, visible[0]?.id]);
    expect(first.concat(second).every((row) => row.channelId === publicChannelId)).toBe(true);
    expect(
      (await caller().listForLoop({ loopId: loop.id })).some((row) => row.id === privateOp.id),
    ).toBe(true);
    expect(
      (await listLoopOperations(db, admin, { taskId: s.taskId })).some(
        (row) => row.id === privateOp.id,
      ),
    ).toBe(false);
    for (const repair of ["retry", "checkIfSent", "resend", "dismiss"] as const) {
      await expect(admin[repair]({ opId: privateOp.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Outbound operation not found",
      });
      await expect(admin[repair]({ opId: randomUUID() })).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Outbound operation not found",
      });
      await expect(caller(ulid())[repair]({ opId: privateOp.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Outbound operation not found",
      });
    }
    await expect(caller().retry({ opId: privateOp.id })).resolves.toMatchObject({
      id: privateOp.id,
      status: "pending",
    });
  });

  it("resolves unfurl failure visibility through the provider hook and redacts unresolved projections", async () => {
    const original = await post();
    const spec = getIntegrationProvider("fixture-outbound").channelKinds?.plain?.outbound;
    if (!spec) throw new Error("Missing fixture outbound spec");
    const projectionId = randomUUID();
    const [op] = await db
      .update(integrationOutbox)
      .set({
        subjectKind: "provider_projection",
        channelId: null,
        op: "unfurl",
        payload: { op: "unfurl", projectionId, generation: 1 },
        status: "failed",
        lastErrorCode: "provider_rejected",
      })
      .where(eq(integrationOutbox.id, original.id))
      .returning();
    if (!op) throw new Error("Missing unfurl fixture");
    const hook = Object.getOwnPropertyDescriptor(spec, "resolveFailureVisibility");
    try {
      spec.resolveFailureVisibility = () => Promise.resolve({ sourceTaskChannelId: channelId });
      expect(await listLoopOperations(db, caller(), { taskId: s.taskId })).toMatchObject([
        { id: op.id, operationLabel: "Unfurl preview" },
      ]);
      delete spec.resolveFailureVisibility;
      expect(await listLoopOperations(db, caller(), { taskId: s.taskId })).toMatchObject([
        {
          id: op.id,
          channelLabel: "Private channel",
          channelId: null,
          taskId: null,
          actions: { retry: false },
        },
      ]);
      await db
        .update(taskChannels)
        .set({ privacy: "private", ownerUserId: null })
        .where(eq(taskChannels.id, channelId));
      expect(await listLoopOperations(db, caller(), { taskId: s.taskId })).toMatchObject([
        { id: op.id, taskId: null, channelId: null },
      ]);
    } finally {
      if (hook) Object.defineProperty(spec, "resolveFailureVisibility", hook);
      else delete spec.resolveFailureVisibility;
    }
  });

  it.each([
    {
      status: "unconfirmed",
      code: "ambiguous",
      actions: { retry: false, checkIfSent: true, resend: true, dismiss: true },
    },
    {
      status: "failed",
      code: "disclosure_revoked",
      actions: { retry: false, checkIfSent: false, resend: false, dismiss: true },
    },
  ] as const)(
    "offers a way out for $code failures and removes dismissed rows",
    async ({ status, code, actions }) => {
      const op = await post("Failure repair payload stays private");
      await db
        .update(integrationOutbox)
        .set({ status, lastErrorCode: code, dueAt: null })
        .where(eq(integrationOutbox.id, op.id));
      const api = caller();
      expect(
        await listLoopOperations(db, api, { taskId: s.taskId, failuresOnly: true }),
      ).toMatchObject([{ id: op.id, actions }]);
      await api.dismiss({ opId: op.id });
      expect(await listLoopOperations(db, api, { taskId: s.taskId, failuresOnly: true })).toEqual(
        [],
      );
      expect((await row(op.id)).resolution).toBe("dismissed");
    },
  );

  it("finds failures before pagination and omits successful or dismissed deliveries", async () => {
    const failed = await post("failure");
    await db
      .update(integrationOutbox)
      .set({ status: "failed", lastErrorCode: "provider_rejected", createdAt: new Date(0) })
      .where(eq(integrationOutbox.id, failed.id));
    await post("new pending");
    const successful = await post("sent");
    const dismissed = await post("dismissed");
    await db
      .update(integrationOutbox)
      .set({ status: "sent" })
      .where(eq(integrationOutbox.id, successful.id));
    await db
      .update(integrationOutbox)
      .set({ status: "failed", resolution: "dismissed" })
      .where(eq(integrationOutbox.id, dismissed.id));
    const listed = await listLoopOperations(db, caller(), {
      taskId: s.taskId,
      limit: 1,
      failuresOnly: true,
    });
    expect(listed).toMatchObject([{ id: failed.id }]);
    await caller().retry({ opId: failed.id });
    expect(
      await listLoopOperations(db, caller(), { taskId: s.taskId, failuresOnly: true }),
    ).toEqual([]);
  });
});

describe("address-only outbound: task transitions do not mirror prose", () => {
  it.each(["start", "plan", "question", "close-reopen-close"] as const)(
    "does not enqueue conversational notices for %s",
    async (transition) => {
      const database = await createTestDatabase();
      const db = database.db;
      try {
        const fixture = await scaffoldTask(db, {
          taskStatus:
            transition === "start" ? "created" : transition === "plan" ? "planning" : "running",
          withWorker: false,
          coordinatorState: transition === "start" ? "unknown" : "working",
          requirePlanApproval: true,
        });
        const origin = await addLifecycleChannel(db, fixture.taskId);
        await db
          .update(tasks)
          .set({ integrationOriginChannelKey: origin })
          .where(eq(tasks.id, fixture.taskId));
        if (transition === "start") {
          await seedVerifiedGitCoordinator(db, fixture);
          const { runtimeId } = await createTestRuntime(db, {
            accountId: fixture.accountId,
          });
          const coordinator = required(
            (await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id)))[0],
          );
          const input = {
            task: await taskForLifecycle(db, fixture.taskId),
            coordinatorRoleId: fixture.coordinatorRoleId,
            runtimeId,
            spawnConfig: coordinator.agentConfig,
            autoResumeOnQuota: false,
            action: { commandId: "no-mirror-start", expectedRevision: 1 },
            ingress: "browser" as const,
            existingAgent: coordinator,
          };
          await executeCanonicalFirstStart(db, input);
          await executeCanonicalFirstStart(db, input);
        } else if (transition === "plan") {
          await mcpSubmitPlan(db, buildMcpSession(fixture, "coordinator"), "Plan for approval", {
            commandId: "no-mirror-plan",
          });
        } else if (transition === "question") {
          const asked = await mcpAskUser(db, buildMcpSession(fixture, "coordinator"), {
            user: "user_testuser",
            questions: [{ content: "May I continue?" }],
          });
          await answerQuestionAsUser(db, {
            taskId: fixture.taskId,
            todoId: asked.todoId,
            userWire: "user_testuser",
            answers: ["Yes"],
          });
        } else {
          await claimTaskCloseTransition(db, fixture.taskId, {
            status: "failed",
            cause: "runtime",
            commandId: "no-mirror-failed",
            ingress: "scheduler",
            failureReason: "runtime unavailable",
          });
          const closed = required(await resolveTaskState(db, fixture.taskId));
          await runGuardedReopenCommand(db, {
            taskId: fixture.taskId,
            commandId: "no-mirror-reopen",
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
            terminalEventId: closed.transitionId,
            proposal: { type: "retry_error", toPhase: "execute" },
          });
          await claimTaskCloseTransition(db, fixture.taskId, {
            status: "cancelled",
            cause: "user",
            commandId: "no-mirror-cancel",
            ingress: "browser",
          });
        }
        expect(await lifecycleOps(db, fixture.taskId)).toMatchObject(
          transition === "close-reopen-close"
            ? [
                {
                  channelId: origin,
                  op: "post",
                  payload: { text: "Task failed: runtime unavailable" },
                },
              ]
            : [],
        );
      } finally {
        await destroyTestDatabase(database.pglite);
      }
    },
  );
});

describe("address-only outbound: repair cannot revive retired producers", () => {
  beforeEach(setupOutboundFixture);
  afterEach(cleanupOutboundFixture);
  it.each(["retry", "resend", "checkIfSent"] as const)(
    "supersedes a legacy question operation at %s before preparation",
    async (action) => {
      const queued = await post("Legacy question", "question-notice:retired-repair");
      await db
        .update(integrationOutbox)
        .set({
          status: action === "retry" ? "superseded" : "unconfirmed",
          lastErrorCode: "retired_operation",
          dueAt: null,
        })
        .where(eq(integrationOutbox.id, queued.id));
      const healthBefore = await db.select().from(integrationProviderHealth);
      const result = await caller()[action]({ opId: queued.id });
      expect(result).toMatchObject({ status: "superseded" });
      await dispatch();
      expect(await row(queued.id)).toMatchObject({
        status: "superseded",
        lastErrorCode: "retired_operation",
      });
      expect(fixtureOutboundControls.calls).toEqual([]);
      expect(await db.select().from(integrationProviderHealth)).toEqual(healthBefore);
      expect(await db.select().from(integrationDeliveryFailures)).toEqual([]);
    },
  );
});

describe("address-only outbound: legacy non-origin Result retirement", () => {
  beforeEach(setupOutboundFixture);
  afterEach(cleanupOutboundFixture);
  it("sanitizes an idle reconcile discovery failure", async () => {
    const job = createIntegrationOutboxReconcileJob(db);
    const stop = registerDueWorkJob(job);
    const query = vi
      .spyOn(pglite, "query")
      .mockRejectedValueOnce(new Error("private driver parameter"));
    try {
      await expect(idleDueWorkPollForTests(db, job.name, new Date())).rejects.toEqual(
        new Error("integration_outbox_worker_failed"),
      );
      expect(query).toHaveBeenCalled();
    } finally {
      query.mockRestore();
      stop();
    }
  });

  it.each([
    { status: "pending", review: false },
    { status: "pending", review: true },
    { status: "unconfirmed", review: false },
    { status: "unconfirmed", review: true },
  ] as const)(
    "retires $status Result review=$review without automaticResult",
    async ({ status, review }) => {
      const secondary = await channel();
      await db.update(taskChannels).set({ result: false }).where(eq(taskChannels.id, secondary));
      const queued = await post("Legacy Result", randomUUID(), secondary);
      const token = randomUUID();
      const expires = new Date(Date.now() + 60_000);
      const [claimed] = await db
        .update(integrationOutbox)
        .set({
          op: "result_card",
          payload: review
            ? {
                op: "result_card",
                phase: "review",
                text: "Legacy review",
                attemptId: "legacy-attempt",
              }
            : {
                op: "result_card",
                text: "Legacy terminal",
                result: { status: "completed", summary: "Legacy terminal" },
              },
          lifecycleSeq: 1,
          laneRole: review ? "transition" : "terminal",
          status,
          claimToken: status === "pending" ? token : null,
          claimExpiresAt: status === "pending" ? expires : null,
          reconcileClaimToken: status === "unconfirmed" ? token : null,
          reconcileClaimExpiresAt: status === "unconfirmed" ? expires : null,
        })
        .where(eq(integrationOutbox.id, queued.id))
        .returning();
      const healthBefore = await db.select().from(integrationProviderHealth);
      const job =
        status === "pending"
          ? createIntegrationOutboxDispatchJob(db)
          : createIntegrationOutboxReconcileJob(db);
      await job.run(required(claimed));
      expect(await row(queued.id)).toMatchObject({
        status: "superseded",
        lastErrorCode: "retired_operation",
        claimToken: null,
        reconcileClaimToken: null,
        dueAt: null,
        reconcileDueAt: null,
      });
      expect(fixtureOutboundControls.calls).toEqual([]);
      expect(await db.select().from(integrationProviderHealth)).toEqual(healthBefore);
      expect(await db.select().from(integrationDeliveryFailures)).toEqual([]);
    },
  );
});

describe("provider delivery health and permanent failures", () => {
  beforeEach(setupOutboundFixture);
  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupOutboundFixture();
  });

  async function health() {
    const { integrationProviderHealth } = await import("@/server/db/schema");
    return db.select().from(integrationProviderHealth);
  }
  async function demands() {
    const { integrationDeliveryFailures } = await import("@/server/db/schema");
    return db.select().from(integrationDeliveryFailures);
  }
  async function processFailures() {
    const { createIntegrationDeliveryFailuresJob } =
      await import("@/server/integrations/outbound/delivery-failures");
    const job = createIntegrationDeliveryFailuresJob(db);
    const claims = await job.claim(db, { limit: 32 });
    for (const claim of claims) await job.run(claim);
    return claims;
  }
  async function state() {
    return required((await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]);
  }
  async function failureEvents() {
    return db.select().from(events).where(eq(events.eventType, "TaskChannelDeliveryFailed"));
  }
  async function agentPost() {
    return db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: s.taskId, channelId },
        op: "post",
        payload: { op: "post", text: "explicit reply" },
        actor: { kind: "agent", agentId: s.coordinator.id },
        idempotencyKey: randomUUID(),
      }),
    );
  }
  async function contactFailure(id: string) {
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({ not_sent: true, retryable: true, providerContacted: true });
    await ready(id);
    await dispatch();
    await db.update(integrationOutbox).set({ dueAt: null }).where(eq(integrationOutbox.id, id));
  }
  async function reconcile(id: string) {
    await db
      .update(integrationOutbox)
      .set({ reconcileDueAt: new Date(0), reconcileRetryAfter: null })
      .where(eq(integrationOutbox.id, id));
    const job = createIntegrationOutboxReconcileJob(db, id);
    for (const claim of await job.claim(db, { limit: 32 })) await job.run(claim);
  }

  it("counts contacted failures across tasks but keeps retrying tasks and chat quiet", async () => {
    const op = await post();
    await contactFailure(op.id);
    expect(await health()).toMatchObject([
      { accountId: s.accountId, provider: "fixture-outbound", consecutiveFailures: 1 },
    ]);
    const second = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      withWorker: false,
    });
    const secondKey = randomUUID();
    await insertFixtureCredential(db, {
      id: secondKey,
      projectId: second.projectId,
      label: "second task",
    });
    const firstTask = s;
    const firstChannel = channelId;
    const firstKey = key;
    s = second;
    key = secondKey;
    channelId = await channel();
    const next = await post();
    await contactFailure(next.id);
    expect((await health())[0]?.consecutiveFailures).toBe(2);
    await contactFailure(next.id);
    expect(await health()).toMatchObject([
      { accountId: firstTask.accountId, provider: "fixture-outbound", consecutiveFailures: 3 },
    ]);
    expect((await row(op.id)).taskId).not.toBe((await row(next.id)).taskId);
    expect(await demands()).toEqual([]);
    expect(await failureEvents()).toEqual([]);
    expect((await state()).phase).not.toBe("closed");
    s = firstTask;
    channelId = firstChannel;
    key = firstKey;
  });
  it.each(["sent", "found"])(
    "a contacted %s clears the streak and a later failure starts a distinct episode",
    async (outcome) => {
      const op = await post();
      await contactFailure(op.id);
      await contactFailure(op.id);
      await contactFailure(op.id);
      const episode = (await health())[0]?.episodeStartedAt;
      expect(episode).toBeInstanceOf(Date);
      if (outcome === "sent") {
        fixtureOutboundControls.dispatch = () =>
          Promise.resolve({ sent: true, providerContacted: true });
        await ready(op.id);
        await dispatch();
      } else {
        fixtureOutboundControls.dispatch = () =>
          Promise.resolve({ ambiguous: true, providerContacted: true });
        await ready(op.id);
        await dispatch();
        expect((await health())[0]?.consecutiveFailures).toBe(3);
        fixtureOutboundControls.reconcile = () =>
          Promise.resolve({
            found: true,
            providerContacted: true,
            providerMessageId: "found-message",
            receipt: { coordinates: {} },
          });
        await reconcile(op.id);
      }
      expect(await health()).toMatchObject([{ consecutiveFailures: 0, episodeStartedAt: null }]);
      expect((await health())[0]?.lastSuccessAt).toBeInstanceOf(Date);
      const next = await post();
      await contactFailure(next.id);
      expect((await health())[0]?.consecutiveFailures).toBe(1);
      expect((await health())[0]?.episodeStartedAt).not.toEqual(episode);
    },
  );
  it.each(["local_rejected", "not_sent", "ambiguous", "runtime_required", "not_applicable"])(
    "keeps %s neutral for health and failure demand",
    async (outcome) => {
      const op = await post();
      if (outcome === "not_applicable") {
        await db
          .update(integrationOutbox)
          .set({
            op: "closure_notice",
            laneRole: "terminal",
            lifecycleSeq: 1,
            payload: {
              op: "closure_notice",
              reason: "superseded",
              successorChannelId: channelId,
              successorRootGeneration: 0,
              linkAllowed: false,
            },
          })
          .where(eq(integrationOutbox.id, op.id));
      }
      fixtureOutboundControls.dispatch = () =>
        Promise.resolve(
          outcome === "ambiguous"
            ? { ambiguous: true, providerContacted: true }
            : outcome === "runtime_required"
              ? { not_sent: true, retryable: true, runtimeRequired: true, providerContacted: true }
              : outcome === "local_rejected"
                ? { rejected: true, code: "provider_rejected", providerContacted: false }
                : { not_sent: true, retryable: true, providerContacted: false },
        );
      if (outcome === "not_applicable") {
        await dispatch();
        expect((await row(op.id)).status).toBe("sent");
        expect(fixtureOutboundControls.calls).toHaveLength(0);
      } else await dispatch();
      expect(await health()).toEqual([]);
      expect(await demands()).toEqual([]);
      expect(await failureEvents()).toEqual([]);
    },
  );
  it("ignores stale dispatch completion rather than counting or creating a failure", async () => {
    const op = await post();
    const gate = outboundBarrier();
    fixtureOutboundControls.dispatch = async () => {
      await gate.wait();
      return { rejected: true, code: "provider_rejected", providerContacted: true };
    };
    const job = createIntegrationOutboxDispatchJob(db);
    const [claim] = await job.claim(db, { limit: 1 });
    const run = job.run(required(claim));
    await gate.reached;
    await db
      .update(integrationOutbox)
      .set({ claimToken: "replacement-owner" })
      .where(eq(integrationOutbox.id, op.id));
    gate.release();
    await run;
    expect(await health()).toEqual([]);
    expect(await demands()).toEqual([]);
  });
  it("manual retry and dismiss neither clear nor increment health", async () => {
    const op = await post();
    await contactFailure(op.id);
    await contactFailure(op.id);
    await contactFailure(op.id);
    const before = await health();
    await db
      .update(integrationOutbox)
      .set({ status: "failed", lastErrorCode: "retry_exhausted" })
      .where(eq(integrationOutbox.id, op.id));
    await caller().retry({ opId: op.id });
    expect(await health()).toEqual(before);
    await db
      .update(integrationOutbox)
      .set({ status: "failed", dueAt: null, lastErrorCode: "provider_rejected" })
      .where(eq(integrationOutbox.id, op.id));
    await caller().dismiss({ opId: op.id });
    expect(await health()).toEqual(before);
  });

  it.each([
    "explicit",
    "system",
    "origin",
    "terminal_origin",
    "checked",
    "terminal_checked",
    "legacy",
    "stale_cycle",
  ])("permanent %s delivery has the correct durable task outcome", async (kind) => {
    await installLegacyTaskStatusPreset(db, s.taskId, "running");
    const before = await state();
    if (kind.includes("checked"))
      await db
        .update(tasks)
        .set({ integrationOriginChannelKey: "different-origin" })
        .where(eq(tasks.id, s.taskId));
    const op =
      kind === "origin" || kind === "terminal_origin" || kind.includes("checked")
        ? await db.transaction((tx) =>
            enqueueOutboxOp(tx, {
              subject: { taskId: s.taskId, channelId },
              op: "result_card",
              payload: {
                op: "result_card",
                text: "Result",
                result: { status: "completed", summary: "Result" },
                automaticResult: true,
              },
              actor: { kind: "system" },
              idempotencyKey: randomUUID(),
            }),
          )
        : kind === "system"
          ? await post()
          : await agentPost();
    expect((await row(op.id)).taskCycle).toBe(before.cycle);
    if (kind === "legacy")
      await db
        .update(integrationOutbox)
        .set({ taskCycle: null })
        .where(eq(integrationOutbox.id, op.id));
    if (kind === "terminal_origin" || kind === "terminal_checked" || kind === "stale_cycle") {
      const { claimTaskCloseTransition } = await import("@/server/engine/close-transition");
      await claimTaskCloseTransition(db, s.taskId, {
        status: "completed",
        cause: "pr_merged",
        commandId: randomUUID(),
        ingress: "browser",
      });
      if (kind === "stale_cycle") {
        const { runGuardedReopenCommand } = await import("@/server/task-state/terminal-writers");
        await runGuardedReopenCommand(db, {
          taskId: s.taskId,
          commandId: randomUUID(),
          ingress: "browser",
          terminalEventId: required(
            (
              await db
                .select()
                .from(events)
                .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskCompleted")))
            )[0],
          ).id,
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: { type: "success_followup", toPhase: "execute" },
          followupOwner: {
            agentId: s.coordinator.id,
            executionGeneration: 1,
            branchName: "delivery-followup",
          },
        });
        expect((await state()).cycle).toBeGreaterThan(before.cycle);
        expect((await row(op.id)).taskCycle).toBe(before.cycle);
      }
    }
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({ rejected: true, code: "provider_rejected", providerContacted: true });
    await dispatch();
    expect(await demands()).toHaveLength(1);
    const saved = required((await demands())[0]);
    expect(saved.taskCycle).toBe(kind === "legacy" ? null : before.cycle);
    const publication = vi.spyOn(taskEventHub, "publishUiTaskEvent");
    await processFailures();
    await processFailures();
    const { processDeliveryFailure } =
      await import("@/server/integrations/outbound/delivery-failures");
    await processDeliveryFailure(db, saved);
    expect(await failureEvents()).toMatchObject([
      {
        payload: {
          outboxId: op.id,
          operation: kind.includes("origin") || kind.includes("checked") ? "result_card" : "post",
          errorCode: "provider_rejected",
        },
      },
    ]);
    expect(await failureEvents()).toHaveLength(1);
    expect(
      publication.mock.calls.filter(([, event]) => event.eventType === "TaskChannelDeliveryFailed"),
    ).toHaveLength(1);
    expect((await demands())[0]?.processedAt).toBeInstanceOf(Date);
    const shouldFail = kind === "explicit" || kind === "origin" || kind === "checked";
    const current = await state();
    expect(current.phase === "closed" && current.outcome === "error").toBe(shouldFail);
    if (shouldFail)
      expect(
        (await db.select().from(events).where(eq(events.taskId, s.taskId))).some(
          (event) =>
            event.payload.type === "TaskFailed" &&
            event.payload.failureReason === "channel_delivery_failed",
        ),
      ).toBe(true);
    if (kind === "terminal_origin" || kind === "terminal_checked")
      expect(current.outcome).toBe("success");
    if (kind === "stale_cycle") expect(current.phase).toBe("execute");
  });
  it("records transient exhaustion only on the eighth contacted dispatch", async () => {
    await installLegacyTaskStatusPreset(db, s.taskId, "running");
    const op = await agentPost();
    for (let attempt = 1; attempt <= 8; attempt++) {
      await contactFailure(op.id);
      expect(await demands()).toHaveLength(attempt === 8 ? 1 : 0);
    }
    expect((await row(op.id)).lastErrorCode).toBe("retry_exhausted");
    await processFailures();
    expect((await state()).outcome).toBe("error");
  });
  it("a definite reconciliation rejection creates one explicit-post failure after ambiguity", async () => {
    await installLegacyTaskStatusPreset(db, s.taskId, "running");
    const op = await agentPost();
    fixtureOutboundControls.dispatch = () =>
      Promise.resolve({ ambiguous: true, providerContacted: true });
    await dispatch();
    expect(await demands()).toEqual([]);
    expect(await health()).toEqual([]);
    fixtureOutboundControls.reconcile = () =>
      Promise.resolve({ rejected: true, code: "provider_rejected", providerContacted: true });
    await reconcile(op.id);
    await reconcile(op.id);
    expect(await demands()).toHaveLength(1);
    expect((await health())[0]?.consecutiveFailures).toBe(1);
    await processFailures();
    expect(await failureEvents()).toHaveLength(1);
    expect((await state()).outcome).toBe("error");
  });
});
