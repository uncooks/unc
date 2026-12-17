import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { GITHUB_APP_ENV_KEYS } from "@/server/git/github-app/config";
import { stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import { hasRuntimeDueWork } from "@/server/runtime/idle";
import { fixtureCredentials, insertFixtureCredential } from "../helpers/fixture-authority";
import { seedAccount } from "../helpers/secrets";
import { SHARED_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import {
  TASK_OUTBOX_SETTLE_MS,
  drainTaskOutboxForE2e,
  waitForIntegrationDeliveryDecisionForE2e,
} from "@/server/trpc/e2e-scheduler-drivers";
import { integrationChannelContext } from "@/server/db/schema";
import { projectLoopEvents } from "@/server/integrations/routing/event-projection";
import { SLACK_SEED_CATALOG_VERSION } from "@/server/integrations/slack/loop-seeds";
import { LOOP_SEED_SCHEMA_VERSION } from "@/server/integrations/routing/seed-state";
import {
  attachManualForgeChannel,
  createPreparedForgeSeedLoops as createForgeSeedLoops,
} from "../helpers/forge-routing";
import { observeCreation } from "../helpers/creation-publication";
import { freezeForgeConnection } from "@/server/integrations/forge/authority";
import { jsonValueSchema, isJsonObject, type JsonValue } from "@/lib/json-value";
import { forgePayloadSchema } from "@/server/integrations/forge/contracts";
import { occurrence } from "@/server/integrations/forge/normalize";
import { matchesFilter } from "@/server/integrations/routing/filter";
import { projectRepoSelection } from "@/server/engine/repo";
import { projectForgeCoordinates } from "@/server/integrations/forge/destinations";
import { PUBLIC_PAYLOAD_MAX_BYTES } from "@/server/integrations/routing/public-payload";
import { forgeAuthority, fakeForgeClient } from "../helpers/forge-routing";
import { seedProjectGitToken } from "../helpers/secrets";
import { registerForgeRoutingProvider } from "@/server/integrations/forge/routing-provider";
import {
  FORGE_SEED_CATALOG_VERSION,
  createForgeSeedTargetLister,
  listRemoteForgeSeedTargets,
} from "@/server/integrations/forge/loop-seeds";
import { lockRemoteCoverage } from "@/server/git/remote-connection";
import { insertProjectRemote } from "@/server/git/project-remotes";
import { effectiveGitRepoUrl, repositoryCoordinates } from "@/server/git/repo-url";
import { createForgeOutbound } from "@/server/integrations/forge/outbox-handlers";
import { createForgeChannelKinds } from "@/server/integrations/forge/channel-kinds";
import { createForgePrivateAccess } from "@/server/integrations/forge/private-access";
import {
  DEFAULT_REPLY,
  newLoopEditorState,
  templatePayloadSchema,
  templateEventSchema,
  selectedCatalogTypes,
  clearFilterField,
  parseAdvancedFilter,
  filterFieldValue,
  selectLoopProvider,
  loopDefinitionFromState,
  loopStateFromPublic,
  withFilterField,
  type LoopEditorState,
} from "@/components/settings/loop-editor-model";
import { registerLoopFixtureTrigger } from "@/server/e2e/loop-fixture";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import { integrationOutboxRouter } from "@/server/trpc/routers/integration-outbox";
import { materializationChannels } from "@/server/integrations/routing/materialize";
import { channelLogicalKey } from "@/server/integrations/routing/channel-identity";
import { registerFixtureOutboundProvider } from "../helpers/fixture-provider-outbound";
import { seedProjectLoop as seedUnpreparedLoop } from "@/server/integrations/routing/loop-publication";
import {
  prepareLoopCreation,
  prepareLoopSeed,
  prepareLoopRevision,
} from "@/server/integrations/routing/metadata-authority";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import * as routingAdmission from "@/server/integrations/routing/admission";
import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { registerDueWorkPoll } from "@/server/scheduler/due-work-poke";
import { z } from "zod";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { loopPreviewRows } from "@/server/trpc/routers/loop-preview";
import { workflowRouter } from "@/server/trpc/routers/workflow";
import { webhookEndpointUrl } from "@/server/integrations/webhook/secrets";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { taskRouter } from "@/server/trpc/routers/task";
import { updateTaskPolicy } from "../helpers/fixtures";
import { loopRouter } from "@/server/trpc/routers/loop";
import { senderLinkUnavailableLoopCopy } from "@/lib/sender-linking";
import {
  integrationLoopSeedStates,
  integrationLoopSeedDemands,
  slackInstallationSecrets,
  gitPushRequests,
  accountIntegrations,
  accountIntegrationProjects,
  projectIntegrations,
  projectWebhookDestinations,
  projectSubscriptions,
  projectLoops,
  projectLoopRevisions,
  projectRoutingKeys,
  integrationConnectionDefaults,
  integrationOutbox,
  integrationUserNotices,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  members,
  users,
  projects,
  projectGitRemotes,
  agents,
  artifacts,
  runtimes,
  roles,
  taskLabels,
  workflows,
  events,
  taskEffects,
  taskInputMailbox,
  pendingAgentInputs,
  tasks,
  taskStates,
  taskChannels,
  taskSubscriptions,
  integrationSubjects,
} from "@/server/db/schema";
import {
  getIntegrationProvider,
  getAuthorityKind,
  type SubscriptionLifecycleNotification,
  deriveDeclaredTriggerChannel,
  listIntegrationProviders,
  registerIntegrationProvider,
  type EventAvailability,
  type EventTypeSpec,
} from "@/server/integrations/routing/registry";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import {
  inferPayloadSchema,
  validateTemplate,
} from "@/server/integrations/routing/template-language/schema";
import {
  hasWorkflowKindChangeBlockers,
  workflowKindChangeBlockers,
  workflowKindChangeBlockedMessage,
} from "@/server/engine/workflow-kind";
import {
  admitAndProcessNow,
  selectCandidateSnapshot,
} from "@/server/integrations/routing/admission";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackIntegration } from "../helpers/slack";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { registerDecisionFixtureProvider } from "../helpers/fixture-provider-extensions";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import {
  admitPreparedInboxOccurrence as admitInboxOccurrence,
  fixtureOccurrence,
  registerFixtureProvider,
  setFixtureChannelDestination,
} from "../helpers/fixture-provider";

function context(db: TestDb, userId: string, accountId: string) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "test-session",
        userId,
        expiresAt: new Date(Date.now() + 86400000),
        token: "test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: accountId,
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
  };
}
function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing test fixture");
  return value;
}

/** Direct seed fixtures enter the same authority prefix as loop creation. */
async function seedProjectLoop(...args: Parameters<typeof seedUnpreparedLoop>) {
  await prepareLoopCreation(args[0], args[1]);
  return seedUnpreparedLoop(...args);
}
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let s: ScaffoldResult;
let runtimeId: string;
let apiKeyId: string;
let caller: ReturnType<typeof loopRouter.createCaller>;
async function seedKey(subject: ScaffoldResult, _queue: string) {
  const id = randomUUID();
  await insertFixtureCredential(db, {
    id,
    projectId: subject.projectId,
    label: "authority",
  });
  return id;
}
async function seedRuntime(subject: ScaffoldResult) {
  return (await createTestRuntime(db, { accountId: subject.accountId })).runtimeId;
}
function definition() {
  return {
    projectId: s.projectId,
    name: "Loop",
    action: "create" as const,
    workflowId: s.workflowId,
    runtimeId,
    runAsUserId: s.userId,
    trigger: { provider: "fixture", eventTypes: ["fresh"], authorityConfig: { id: apiKeyId } },
    config: { title: "Task {event.type}" },
  };
}
function revision(loopId: string) {
  const { projectId, ...input } = definition();
  expect(projectId).toBe(s.projectId);
  return { ...input, loopId };
}
async function tableCounts() {
  const result = [];
  for (const table of [
    projectLoops,
    projectLoopRevisions,
    projectSubscriptions,
    integrationInbox,
    integrationInboxDeliveries,
    integrationReceipts,
    events,
    taskEffects,
    taskInputMailbox,
    pendingAgentInputs,
    tasks,
    taskStates,
    taskChannels,
    taskSubscriptions,
    integrationSubjects,
  ])
    result.push((await db.select({ n: count() }).from(table))[0]?.n ?? 0);
  return result;
}
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  s = await scaffoldTask(db, { taskStatus: "created" });
  runtimeId = await seedRuntime(s);
  apiKeyId = await seedKey(s, runtimeId);
  caller = loopRouter.createCaller(context(db, s.userId, s.accountId));
  ensureRoutingProviders();
  registerFixtureProvider();
  await caller.setConnectionDefaultProject({
    provider: "fixture",
    connectionKey: apiKeyId,
    projectId: s.projectId,
  });
  const provider = getIntegrationProvider("fixture");
  provider.eventTypes.sample = {
    ...required(provider.eventTypes.fresh),
    type: "sample",
    payloadSchemaFromSample: true,
    payloadSchema: (row) => inferPayloadSchema(row.samplePayload ?? null),
    followUpPayloadSchema: { type: "object", properties: { reply: { type: "string" } } },
    resolveFollowUpOwner: () => Promise.resolve(null),
  };
  provider.eventTypes.changed = { ...required(provider.eventTypes.fresh), type: "changed" };
  delete provider.eventTypes.changed.resolveFollowUpOwner;
  if (!listIntegrationProviders().some((entry) => entry.id === "mcp"))
    registerIntegrationProvider({
      id: "mcp",
      source: "webhook",
      eventTypes: {
        fresh: {
          type: "fresh",
          label: "Fixture event",
          authorityKind: "installation",
          eventClass: "fresh",
          filterSchema: z.json(),
          filterFields: [
            { key: "subject.channel", label: "Channel", kind: "text", routingKey: true },
          ],
          payloadSchema: () => ({ type: "object" }),
          keyPrecedence: [],
        },
      },
    });
});
afterEach(async () => {
  await destroyTestDatabase(pglite);
});

it("appends new and seeded loops with unique priorities and displays exact admission order", async () => {
  const first = await caller.create({ ...definition(), name: "First" });
  const second = await caller.create({ ...definition(), name: "Second" });
  const third = await caller.create({ ...definition(), name: "Third" });
  const seeded = await db.transaction((tx) =>
    seedProjectLoop(tx, { ...definition(), name: "Seeded" }, s.userId),
  );
  let listed = await caller.list({ projectId: s.projectId });
  expect(listed.map((row) => row.id)).toEqual([first.id, second.id, third.id, seeded.id]);
  expect(listed.map((row) => row.priority)).toEqual([0, 1, 2, 3]);
  const snapshot = await db.transaction((tx) =>
    selectCandidateSnapshot(tx, fixtureOccurrence(s.accountId, apiKeyId)),
  );
  expect(snapshot.candidates.map((row) => row.loopId)).toEqual(listed.map((row) => row.id));
  expect((await caller.testMatch({ loopId: third.id, payload: {} })).winningLoopId).toBe(first.id);
  await caller.setEnabled({ loopId: first.id, enabled: false });
  expect((await caller.testMatch({ loopId: third.id, payload: {} })).winningLoopId).toBe(second.id);
  // Equal-priority heads still expose the subscription-id routing tiebreaker.
  await db
    .update(projectLoops)
    .set({ priority: 0 })
    .where(and(eq(projectLoops.projectId, s.projectId), isNull(projectLoops.deletedAt)));
  listed = await caller.list({ projectId: s.projectId });
  const tied = await db.transaction((tx) =>
    selectCandidateSnapshot(tx, fixtureOccurrence(s.accountId, apiKeyId)),
  );
  expect(tied.candidates.map((row) => row.loopId)).toEqual(listed.map((row) => row.id));
  expect((await caller.testMatch({ loopId: third.id, payload: {} })).winningLoopId).toBe(
    listed.find((row) => row.enabled)?.id,
  );
  const reversed = listed.map((row) => row.id).reverse();
  await caller.reorder({ projectId: s.projectId, orderedLoopIds: reversed });
  expect((await caller.list({ projectId: s.projectId })).map((row) => row.priority)).toEqual([
    0, 1, 2, 3,
  ]);
  const appended = await caller.create({ ...definition(), name: "Appended" });
  expect((await caller.list({ projectId: s.projectId })).map((row) => row.id)).toEqual([
    ...reversed,
    appended.id,
  ]);
});

it("publishes a cleared source filter as unrestricted and matches an absent channel", async () => {
  process.env.E2E_DB = "pglite";
  registerLoopFixtureTrigger();
  const catalog = await caller.triggerCatalog({ projectId: s.projectId });
  const provider = required(catalog.providers.find((p) => p.id === "e2e_loop_fixture"));
  let state: LoopEditorState = {
    ...selectLoopProvider(newLoopEditorState("create", s.userId), provider),
    name: "Optional filter",
    title: "Unrestricted",
    workflowId: s.workflowId,
    runtimeId,
    authorityConfig: { id: s.projectId },
  };
  const field = required(provider.types[0]?.filterFields?.[0]);
  state = withFilterField(state, field, "incoming");
  const created = await caller.create(loopDefinitionFromState(s.projectId, state, catalog));
  state = withFilterField(state, field, "");
  const { projectId, ...publication } = loopDefinitionFromState(s.projectId, state, catalog);
  expect(projectId).toBe(s.projectId);
  await caller.publish({ ...publication, loopId: created.id });
  expect((await caller.get({ loopId: created.id })).subscription).toMatchObject({
    filter: {},
    routingKey: null,
  });
  await caller.setConnectionDefaultProject({
    provider: provider.id,
    connectionKey: s.projectId,
    projectId: s.projectId,
  });
  const { match, actual } = await previewAndLive(created.id, { message: "No channel" });
  expect(match.decision).toBe("created");
  expect(actual.selectedLoopId).toBe(created.id);
});

it("rejects unsupported webhook routing keys and keeps fixture preview equal to live admission", async () => {
  const catalog = await caller.triggerCatalog({ projectId: s.projectId });
  expect(
    required(catalog.providers.find((p) => p.id === "webhook")).types[0]?.supportsRoutingKey,
  ).toBe(false);
  const webhook = {
    ...definition(),
    trigger: {
      provider: "webhook",
      eventTypes: ["request"],
      authorityConfig: { authMode: "hmac_sha256", authHeaderName: "x-unc-signature" },
      samplePayload: {},
    },
  };
  await expect(
    caller.create({ ...webhook, trigger: { ...webhook.trigger, routingKey: "alerts" } }),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Routing key is not supported by the selected event types",
  });
  const created = await caller.create(webhook);
  const { projectId, ...publication } = webhook;
  expect(projectId).toBe(s.projectId);
  await expect(
    caller.publish({
      ...publication,
      loopId: created.id,
      trigger: { ...webhook.trigger, routingKey: "alerts" },
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  // Unsupported synthetic keys cannot enter the webhook envelope.
  const head = required(
    (await db.select().from(projectLoops).where(eq(projectLoops.id, created.id)))[0],
  );
  const subscription = required(
    (
      await db
        .select()
        .from(projectSubscriptions)
        .where(eq(projectSubscriptions.loopId, created.id))
    )[0],
  );
  expect(
    loopPreviewRows(
      head,
      { ...subscription, routingKey: "alerts" },
      {},
      s.userId,
      created.revisionId,
      { routingKey: "alerts" },
    ).occurrence.routingKeys,
  ).toEqual([]);
  expect(
    required(catalog.providers.find((p) => p.id === "fixture")).types.find(
      (t) => t.type === "fresh",
    )?.supportsRoutingKey,
  ).toBe(true);
  const supported = await caller.create({
    ...definition(),
    trigger: { ...definition().trigger, routingKey: "alerts" },
  });
  const { match, actual } = await previewAndLive(supported.id, {}, { routingKey: "alerts" });
  expect(match).toMatchObject({ decision: "created", winningLoopId: supported.id });
  expect(actual.selectedLoopId).toBe(supported.id);
});

it("publishes numeric and boolean in conditions from the editor model", async () => {
  const catalog = await caller.triggerCatalog({ projectId: s.projectId });
  const provider = required(catalog.providers.find((p) => p.id === "webhook"));
  const state = {
    ...selectLoopProvider(newLoopEditorState("create", s.userId), provider),
    name: "Typed allowlist",
    title: "Code {payload.code}",
    workflowId: s.workflowId,
    runtimeId,
    sampleJson: JSON.stringify({ code: 500, active: true }),
    conditions: [
      { id: "code", path: "payload.code", op: "in" as const, value: "500, 502" },
      { id: "active", path: "payload.active", op: "in" as const, value: "true, false" },
    ],
  };
  const definition = loopDefinitionFromState(s.projectId, state, catalog);
  const created = await caller.create(definition);
  const loaded = loopStateFromPublic(await caller.get({ loopId: created.id }));
  const condition = required(loaded.conditions[0]);
  condition.value = "500, 502, 503";
  const { projectId, ...publication } = loopDefinitionFromState(s.projectId, loaded, catalog);
  expect(projectId).toBe(s.projectId);
  await caller.publish({ ...publication, loopId: created.id });
  expect((await caller.get({ loopId: created.id })).subscription?.conditions).toEqual([
    { path: "payload.code", op: "in", value: [500, 502, 503] },
    { path: "payload.active", op: "in", value: [true, false] },
  ]);
  expect(
    (await caller.testMatch({ loopId: created.id, payload: { code: 500, active: false } }))
      .decision,
  ).toBe("created");
});

async function admitPreviewSample(
  loopId: string,
  payload: import("@/lib/json-value").JsonValue,
  sample?: import("@/server/trpc/routers/loop-preview").NormalizedMatchSample,
  eventType?: string,
) {
  const [head] = await db.select().from(projectLoops).where(eq(projectLoops.id, loopId));
  const [subscription] = await db
    .select()
    .from(projectSubscriptions)
    .where(eq(projectSubscriptions.loopId, loopId));
  const preview = loopPreviewRows(
    required(head),
    required(subscription),
    payload,
    s.userId,
    required(head?.currentRevisionId),
    sample,
    undefined,
    eventType,
  );
  const admitted = await db.transaction((tx) => admitInboxOccurrence(tx, preview.occurrence));
  await processIntegrationDelivery(db, required(admitted.deliveryId));
  const [actual] = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, required(admitted.deliveryId)));
  return required(actual);
}

async function previewAndLive(
  loopId: string,
  payload: import("@/lib/json-value").JsonValue,
  sample?: import("@/server/trpc/routers/loop-preview").NormalizedMatchSample,
  eventType?: string,
) {
  const snapshot = await tableCounts();
  const match = await caller.testMatch({ loopId, payload, sample, eventType });
  expect(await tableCounts()).toEqual(snapshot);
  const actual = await admitPreviewSample(loopId, payload, sample, eventType);
  expect(match).toMatchObject({
    decision: actual.status === "held" ? "held" : actual.decision,
    reason: actual.status === "held" ? "pending_root" : actual.reason,
  });
  return { match, actual };
}

describe("loop router", () => {
  it("bounds worker override maps at shared create and publish admission", async () => {
    const { createLoop, publishLoopRevision } =
      await import("@/server/integrations/routing/loop-publication");
    const workerAgentOverrides = Object.fromEntries(
      Array.from({ length: 101 }, (_, index) => [
        `role-${String(index)}`,
        { type: "claude" as const, model: "sonnet" },
      ]),
    );
    const input = definition();
    const before = await tableCounts();
    await expect(
      db.transaction((tx) =>
        createLoop(
          tx,
          {
            ...input,
            config: { ...input.config, workerAgentOverrides },
          },
          s.userId,
        ),
      ),
    ).rejects.toThrow("At most 100 record keys");
    expect(await tableCounts()).toEqual(before);
    const created = await caller.create(input);
    const prior = await tableCounts();
    const edit = revision(created.id);
    await expect(
      db.transaction((tx) =>
        publishLoopRevision(
          tx,
          {
            ...edit,
            config: { ...edit.config, workerAgentOverrides },
          },
          s.userId,
        ),
      ),
    ).rejects.toThrow("At most 100 record keys");
    expect(await tableCounts()).toEqual(prior);
  });

  it("matches every accepted type in live and preview routing, including retained dedupe holders", async () => {
    const input = {
      ...definition(),
      trigger: { ...definition().trigger, eventTypes: ["fresh", "secondary"] },
      config: {
        title: "Multi {event.type}",
        dedupeKeyTemplate: "shared-business-key",
        followups: {
          repeats: { enabled: true, message: "Repeat {event.type} for {task.title}" },
          replies: { enabled: false, message: "" },
        },
      },
    };
    const created = await caller.create(input);
    const saved = await caller.get({ loopId: created.id });
    expect(saved.subscription?.eventTypes).toEqual(["fresh", "secondary"]);
    expect(Object.keys(required(saved.subscription).payloadSchemas)).toEqual([
      "fresh",
      "secondary",
    ]);
    await expect(caller.testMatch({ loopId: created.id, payload: {} })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      caller.testMatch({ loopId: created.id, eventType: "reply", payload: {} }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const first = await previewAndLive(created.id, {}, undefined, "fresh");
    expect(first.match.decision).toBe("created");
    await caller.setEnabled({ loopId: created.id, enabled: false });
    const repeat = await previewAndLive(created.id, { other: "secondary" }, undefined, "secondary");
    expect(repeat.match).toMatchObject({ decision: "followup", targetTaskId: first.actual.taskId });
    expect(repeat.match.renderedIntent?.message?.text).toBe("Repeat secondary for Multi fresh");
    expect(
      (await db.select().from(taskSubscriptions)).some((claim) =>
        claim.triggerEventTypes?.includes("secondary"),
      ),
    ).toBe(true);
  });

  it("stores the Repeats max: default 3, explicit null, and refuses non-positive or fractional values", async () => {
    const stored = async (repeats: {
      enabled?: boolean;
      message?: string;
      max?: number | null;
    }) => {
      const created = await caller.create({
        ...definition(),
        config: {
          title: "Task {event.type}",
          dedupeKeyTemplate: "max-key",
          followups: {
            repeats: { enabled: true, message: "Repeat {event.type}", ...repeats },
            replies: { enabled: false, message: "" },
          },
        },
      });
      const [row] = await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, created.revisionId));
      if (row?.config.action !== "create") throw new Error("Expected create revision");
      return row.config.followups.repeats.max;
    };
    expect(await stored({})).toBe(3);
    expect(await stored({ max: null })).toBeNull();
    expect(await stored({ max: 7 })).toBe(7);
    for (const max of [0, -1, 1.5, 2147483648])
      await expect(stored({ max })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it.each([false, true])(
    "previews and delivers only trigger-matching repeats to a retained holder, legacy filter=%s",
    async (legacy) => {
      const created = await caller.create({
        ...definition(),
        trigger: {
          ...definition().trigger,
          eventTypes: ["sample"],
          samplePayload: { message: "create" },
          conditions: [{ path: "payload.message", op: "eq", value: "create" }],
        },
        config: {
          title: "Create",
          dedupeKeyTemplate: "predicate-key",
          followups: {
            repeats: { enabled: true, message: "Repeat {event.text}" },
            replies: { enabled: false, message: "" },
          },
        },
      });
      const nonmatch = await previewAndLive(created.id, { message: "other" });
      expect(nonmatch.match.decision).toBe("ignored");
      const first = await previewAndLive(created.id, { message: "create" });
      expect(first.match.decision).toBe("created");
      const claims = await db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.taskId, required(first.actual.taskId)));
      expect(claims).toHaveLength(1);
      expect(required(claims[0]).acceptance).toEqual({ eventTypes: ["sample"] });
      if (legacy) {
        // Model persisted JSON independently of the current acceptance type.
        const acceptance = { eventTypes: ["sample"], filter: { text: "not a repeat" } };
        await db
          .update(taskSubscriptions)
          .set({ acceptance })
          .where(eq(taskSubscriptions.id, required(claims[0]).id));
      }
      const sameKey = await previewAndLive(created.id, { message: "other" });
      expect(sameKey.match).toMatchObject({
        decision: "ignored",
        reason: nonmatch.match.reason,
      });
      expect(sameKey.actual.taskId).toBeNull();
      const repeat = await previewAndLive(created.id, { message: "create" });
      expect(repeat.match).toMatchObject({
        decision: "followup",
        targetTaskId: first.actual.taskId,
      });
    },
  );

  it("a retained revision's key never exposes a holder frozen on another revision", async () => {
    const input = {
      ...definition(),
      trigger: {
        ...definition().trigger,
        eventTypes: ["sample"],
        samplePayload: { color: "red", fingerprint: "a" },
        conditions: [{ path: "payload.color", op: "eq" as const, value: "red" }],
      },
      config: {
        title: "Holder",
        dedupeKeyTemplate: "{payload.fingerprint}",
        followups: {
          repeats: { enabled: true, message: "Repeat {event.text}" },
          replies: { enabled: false, message: "" },
        },
      },
    };
    const loop = await caller.create(input);
    const a = await previewAndLive(loop.id, { color: "red", fingerprint: "a" });
    expect(a.actual.decision).toBe("created");
    await caller.publish({
      ...revision(loop.id),
      config: input.config,
      trigger: {
        ...input.trigger,
        conditions: [{ path: "payload.color", op: "eq", value: "blue" }],
      },
    });
    const b = await previewAndLive(loop.id, { color: "blue", fingerprint: "b" });
    expect(b.actual.decision).toBe("created");
    expect(b.actual.taskId).not.toBe(a.actual.taskId);
    const crossed = await previewAndLive(loop.id, { color: "red", fingerprint: "b" });
    expect(crossed.actual).toMatchObject({ decision: "ignored", taskId: null });
    const frozen = await previewAndLive(loop.id, { color: "red", fingerprint: "a" });
    expect(frozen.match).toMatchObject({ decision: "followup", targetTaskId: a.actual.taskId });
  });

  it.each([true, false])(
    "routing demand reads a matching edit staged before its nonmatching original, holder=%s",
    async (holder) => {
      const provider = getIntegrationProvider("fixture");
      const supportsPendingIdentity = provider.supportsPendingIdentity;
      provider.supportsPendingIdentity = true;
      try {
        const created = await caller.create({
          ...definition(),
          trigger: {
            ...definition().trigger,
            eventTypes: ["sample"],
            samplePayload: { message: "Match" },
            conditions: [{ path: "payload.message", op: "eq", value: "Match" }],
          },
          config: {
            title: "Holder",
            dedupeKeyTemplate: holder ? "one-key" : null,
            followups: {
              repeats: { enabled: holder, message: "Repeat {event.text}" },
              replies: { enabled: false, message: "" },
            },
          },
        });
        const first = holder ? await previewAndLive(created.id, { message: "Match" }) : null;
        if (first) expect(first.actual.decision).toBe("created");
        const mutation = fixtureOccurrence(s.accountId, apiKeyId, {
          subjectKey: "edited-before-original",
          subjectRevision: "1",
          eventClass: "input_mutation",
          payload: { message: "Match" },
        });
        mutation.envelope.type = "edit";
        expect(await admitAndProcessNow(mutation, db)).toMatchObject({
          decision: "followup",
          reason: "staged_awaiting_original",
        });
        const original = await previewAndLive(
          created.id,
          { message: "Raw nonmatch" },
          { subjectKey: "edited-before-original" },
        );
        expect(original.actual).toMatchObject(
          first ? { decision: "followup", taskId: first.actual.taskId } : { decision: "created" },
        );
      } finally {
        provider.supportsPendingIdentity = supportsPendingIdentity;
      }
    },
  );

  it("publishes per-type follow-up messages against disjoint schemas and previews their actual event type", async () => {
    const created = await caller.create({
      projectId: s.projectId,
      name: "Multi follow-up",
      action: "follow_up",
      trigger: { ...definition().trigger, eventTypes: ["fresh", "secondary"] },
      config: {
        ownerResolver: "fixture",
        messages: { fresh: "First {payload.reply}", secondary: "Second {payload.note}" },
        attachAsChannel: true,
        channelReplies: "Channel {payload.reply}",
      },
    });
    for (const [eventType, payload, expected] of [
      ["fresh", { taskId: s.taskId, reply: "one" }, "First one"],
      ["secondary", { taskId: s.taskId, note: "two" }, "Second two"],
    ] as const) {
      const result = await previewAndLive(
        created.id,
        payload,
        {
          actor: { providerUserId: s.userId, uncUserId: s.userId, bot: false },
        },
        eventType,
      );
      expect(result.match).toMatchObject({
        decision: "followup",
        targetTaskId: s.taskId,
        renderedIntent: { message: { text: expected } },
      });
    }
  });

  it("validates the shared filter against every accepted type", async () => {
    const secondary = required(getIntegrationProvider("fixture").eventTypes.secondary);
    const previous = secondary.filterSchema;
    secondary.filterSchema = z.strictObject({ scope: z.literal("secondary") });
    try {
      await expect(
        caller.create({
          ...definition(),
          trigger: { ...definition().trigger, eventTypes: ["fresh", "secondary"] },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const created = await caller.create({
        ...definition(),
        trigger: {
          ...definition().trigger,
          eventTypes: ["fresh", "secondary"],
          filter: { scope: "secondary" },
        },
      });
      expect((await caller.get({ loopId: created.id })).subscription?.filter).toEqual({
        scope: "secondary",
      });
    } finally {
      secondary.filterSchema = previous;
    }
  });

  it("refuses invalid multi-event definitions without publishing a partial subscription", async () => {
    const input = {
      projectId: s.projectId,
      name: "Multi follow-up",
      action: "follow_up" as const,
      trigger: { ...definition().trigger, eventTypes: ["fresh", "secondary"] },
      config: {
        ownerResolver: "fixture",
        messages: { fresh: "{payload.reply}", secondary: "{payload.note}" },
        attachAsChannel: true,
        channelReplies: "{payload.reply}",
      },
    };
    const countBefore = await tableCounts();
    const invalidDefinitions: Parameters<typeof caller.create>[0][] = [
      { ...input, trigger: { ...input.trigger, eventTypes: [] } },
      { ...input, trigger: { ...input.trigger, eventTypes: ["fresh", "fresh"] } },
      { ...input, trigger: { ...input.trigger, eventTypes: ["fresh", "unknown"] } },
      {
        ...input,
        trigger: { ...input.trigger, eventTypes: ["fresh", "changed"] },
        config: { ...input.config, messages: { fresh: "one", changed: "two" } },
      },
      {
        ...input,
        trigger: { ...input.trigger, eventTypes: ["fresh", "schedule"] },
        config: { ...input.config, messages: { fresh: "one", schedule: "two" } },
      },
      { ...input, config: { ...input.config, ownerResolver: "pr" } },
      { ...input, config: { ...input.config, messages: { fresh: "one" } } },
      {
        ...input,
        config: { ...input.config, messages: { ...input.config.messages, reply: "extra" } },
      },
      {
        ...input,
        config: {
          ...input.config,
          messages: { fresh: "{payload.note}", secondary: "{payload.note}" },
        },
      },
      { ...input, config: { ...input.config, channelReplies: "{payload.note}" } },
      {
        ...input,
        trigger: {
          ...input.trigger,
          conditions: [{ path: "payload.other", op: "eq" as const, value: "x" }],
        },
      },
    ];
    for (const invalid of invalidDefinitions)
      await expect(caller.create(invalid)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.create({
        ...definition(),
        trigger: input.trigger,
        config: { title: "{payload.other}" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await tableCounts()).toEqual(countBefore);
  });

  it.each([
    { defaultModel: "missing", overrideModel: "sonnet", decision: "created", reason: null },
    {
      defaultModel: "sonnet",
      overrideModel: "missing",
      decision: "refused",
      reason: "models_unavailable",
    },
  ])(
    "coordinator override $overrideModel controls preview/live admission over $defaultModel",
    async ({ defaultModel, overrideModel, decision, reason }) => {
      await db
        .update(roles)
        .set({ agent: { type: "claude", model: defaultModel } })
        .where(eq(roles.id, s.coordinatorRoleId));
      const override = { type: "claude" as const, model: overrideModel };
      const [beforeRuntime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      if (!beforeRuntime) throw new Error("Missing runtime");
      if (decision === "refused")
        await db
          .update(runtimes)
          .set({
            availableAdapters: [
              {
                id: "claude",
                name: "Claude",
                models: [
                  { efforts: [], id: defaultModel },
                  { efforts: [], id: overrideModel },
                ],
              },
            ],
          })
          .where(eq(runtimes.id, runtimeId));
      const created = await caller.create({
        ...definition(),
        config: { title: "Override task", coordinatorAgentOverride: override },
      });
      const [revisionRow] = await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, created.revisionId));
      expect(revisionRow?.config).toMatchObject({ coordinatorAgentOverride: override });
      await db
        .update(runtimes)
        .set({ availableAdapters: beforeRuntime.availableAdapters })
        .where(eq(runtimes.id, runtimeId));
      const result = await previewAndLive(created.id, {});
      expect(result.match).toMatchObject({ decision, reason });
      if (decision === "created") {
        const [task] = await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, required(result.actual.taskId)));
        expect(task?.coordinatorAgentOverride).toEqual(override);
      } else {
        expect(result.actual.taskId).toBeNull();
      }
    },
  );

  it("defaults and clears coordinator overrides on replacement publish", async () => {
    const created = await caller.create({
      ...definition(),
      config: { title: "Override", coordinatorAgentOverride: { type: "claude", model: "sonnet" } },
    });
    const published = await caller.publish(revision(created.id));
    const [row] = await db
      .select()
      .from(projectLoopRevisions)
      .where(eq(projectLoopRevisions.id, published.revisionId));
    expect(row?.config).toMatchObject({ coordinatorAgentOverride: null });
  });

  it("returns compact source/loop metadata across revisions, archives and schedule cursors", async () => {
    const taskCaller = taskRouter.createCaller(context(db, s.userId, s.accountId));
    expect((await taskCaller.sidebarSources({ projectId: s.projectId })).sources).toEqual(["user"]);
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const plan = await tx.execute(sql`EXPLAIN (COSTS OFF)
        SELECT DISTINCT source FROM tasks WHERE project_id = ${s.projectId}`);
      expect(JSON.stringify(plan)).toContain("Index Only Scan using tasks_project_source_idx");
    });
    const created = await caller.create(definition());
    const firstRevision = created.revisionId;
    const second = await caller.publish({ ...revision(created.id), name: "Renamed loop" });
    await updateTaskPolicy(db, s.taskId, { source: "webhook", loopRevisionId: firstRevision });
    const another = { taskId: randomUUID() };
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: another.taskId,
        projectId: s.projectId,
        number: 2,
        slug: "second",
        title: "Second",
        content: "Task body",
        createdBy: s.userId,
        workflowId: s.workflowId,
        kind: "regular",
      }),
      commandId: `sidebar:${another.taskId}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: s.projectId },
    });
    await updateTaskPolicy(db, another.taskId, {
      source: "webhook",
      loopRevisionId: second.revisionId,
    });
    await installLegacyTaskStatusPreset(db, another.taskId, "completed");
    const fire = new Date("2026-12-01T09:00:00Z");
    await db
      .update(projectSubscriptions)
      .set({ nextFireAt: fire })
      .where(eq(projectSubscriptions.loopId, created.id));
    await db.delete(fixtureCredentials).where(eq(fixtureCredentials.id, apiKeyId));
    let sidebar = await taskCaller.sidebarSources({ projectId: s.projectId });
    expect(sidebar.sources).toEqual(["webhook"]);
    expect(sidebar.loops).toEqual([{ id: created.id, name: "Renamed loop", nextFireAt: fire }]);
    expect(JSON.stringify(sidebar)).not.toContain(s.taskId);
    expect(JSON.stringify(sidebar)).not.toContain(another.taskId);
    expect((await taskCaller.list({ projectId: s.projectId }))[0]).toMatchObject({
      id: s.taskId,
      loopId: created.id,
    });
    expect(
      (await taskCaller.listDone({ projectId: s.projectId, source: "webhook" }))[0],
    ).toMatchObject({ id: another.taskId, loopId: created.id });
    await installLegacyTaskStatusPreset(db, s.taskId, "completed");
    expect(await taskCaller.sidebarSources({ projectId: s.projectId })).toEqual(sidebar);
    await updateTaskPolicy(db, s.taskId, { source: "schedule" });
    sidebar = await taskCaller.sidebarSources({ projectId: s.projectId });
    expect(sidebar.sources).toEqual(["webhook", "schedule"]);
    expect(sidebar.loops[0]?.nextFireAt).toEqual(fire);
    await updateTaskPolicy(db, s.taskId, { loopRevisionId: null });
    expect(
      (await taskCaller.listDone({ projectId: s.projectId, source: "schedule" }))[0],
    ).toMatchObject({ loopId: null });
    expect((await taskCaller.countDone({ projectId: s.projectId, source: "webhook" })).total).toBe(
      1,
    );
    expect(await taskCaller.list({ projectId: s.projectId })).toEqual([]);
    expect(
      (await taskCaller.listDone({ projectId: s.projectId, source: "webhook" })).map(
        (task) => task.source,
      ),
    ).toEqual(["webhook"]);
    const foreign = await scaffoldTask(db);
    await expect(taskCaller.sidebarSources({ projectId: foreign.projectId })).rejects.toThrow();
  });

  it("previews real priority competitors before and after reorder, and no match", async () => {
    const first = await caller.create({
      ...definition(),
      trigger: { ...definition().trigger, filter: { type: "other" } },
    });
    expect((await previewAndLive(first.id, {})).match).toMatchObject({
      decision: "ignored",
      reason: "no_match",
    });
    await caller.publish(revision(first.id));
    const second = await caller.create({ ...definition(), name: "Second" });
    await caller.reorder({ projectId: s.projectId, orderedLoopIds: [first.id, second.id] });
    expect((await previewAndLive(first.id, {})).match.winningLoopId).toBe(first.id);
    await caller.reorder({ projectId: s.projectId, orderedLoopIds: [second.id, first.id] });
    const reordered = await previewAndLive(first.id, {});
    expect(reordered.match.winningLoopId).toBe(second.id);
    expect(reordered.actual.selectedLoopId).toBe(second.id);
  });

  it("falls through a missing resolver owner and previews disabled repeat holders", async () => {
    await caller.create({
      projectId: s.projectId,
      name: "Missing",
      action: "follow_up",
      trigger: definition().trigger,
      config: {
        ownerResolver: "fixture",
        messages: Object.fromEntries(
          definition().trigger.eventTypes.map((type) => [type, "Reply"]),
        ),
        channelReplies: "Reply",
      },
    });
    const created = await caller.create({
      ...definition(),
      config: { title: "Create", dedupeKeyTemplate: "fixed-key" },
    });
    const first = await previewAndLive(created.id, {});
    expect(first.match).toMatchObject({ decision: "created", winningLoopId: created.id });
    const repeat = await previewAndLive(created.id, {});
    expect(repeat.match).toMatchObject({
      decision: "deduped",
      reason: "followup_disabled",
      targetTaskId: first.actual.taskId,
    });
  });

  it("refuses empty rendered keys in preview and delivery without writes during preview", async () => {
    const created = await caller.create({
      ...definition(),
      trigger: { ...definition().trigger, eventTypes: ["sample"], samplePayload: { key: "K" } },
      config: { title: "Create", dedupeKeyTemplate: "{payload.key}" },
    });
    expect((await previewAndLive(created.id, { key: "" })).match).toMatchObject({
      decision: "refused",
      reason: "empty_dedupe_key",
    });
  });

  it("previews an unavailable configured destination without taking its fences", async () => {
    const created = await caller.create({
      ...definition(),
      config: {
        title: "Create",
        channels: [
          {
            provider: "fixture-channel",
            kind: "dm",
            destination: { connectionKey: apiKeyId, conversation: "unavailable" },
            result: true,
            triggerOrigin: false,
          },
        ],
      },
    });
    const kind = required(getIntegrationProvider("fixture-channel").channelKinds?.dm);
    const resolve = vi.spyOn(kind, "resolveDestination");
    const lock = vi.spyOn(getAuthorityKind("fixture_api_key"), "lockForDestination");
    try {
      const before = await tableCounts();
      expect(await caller.testMatch({ loopId: created.id, payload: {} })).toMatchObject({
        decision: "refused",
        reason: "channel_destination_unknown",
      });
      expect(resolve).not.toHaveBeenCalled();
      expect(lock).not.toHaveBeenCalled();
      expect(await tableCounts()).toEqual(before);
    } finally {
      resolve.mockRestore();
      lock.mockRestore();
    }
    expect((await previewAndLive(created.id, {})).match).toMatchObject({
      decision: "refused",
      reason: "channel_destination_unknown",
    });
  });

  it("previews revoked access on a cross-provider configured destination", async () => {
    const destinationKey = await seedKey(s, runtimeId);
    setFixtureChannelDestination(destinationKey, "revoked", {
      privacy: "public",
      ownerUserId: null,
      accessRevision: null,
      bindingRevision: null,
    });
    const created = await caller.create({
      ...definition(),
      config: {
        title: "Create",
        channels: [
          {
            provider: "fixture-channel",
            kind: "dm",
            destination: { connectionKey: destinationKey, conversation: "revoked" },
            result: true,
            triggerOrigin: false,
          },
        ],
      },
    });
    await db
      .update(fixtureCredentials)
      .set({ deletedAt: new Date() })
      .where(eq(fixtureCredentials.id, destinationKey));
    expect((await previewAndLive(created.id, {})).match).toMatchObject({
      decision: "refused",
      reason: "destination_access_revoked",
    });
  });

  it.each([false, true])(
    "checks a private origin before its first attachment, sender owns=%s",
    async (isOwner) => {
      const { users } = await import("@/server/db/schema");
      const other = randomUUID();
      await db
        .insert(users)
        .values({ id: other, name: "Other owner", email: `${other}@example.test` });
      await db.insert(members).values({
        id: randomUUID(),
        organizationId: s.accountId,
        userId: other,
        role: "member",
        createdAt: new Date(),
      });
      const ownerUserId = isOwner ? s.userId : other;
      const conversationKey = "private-first-origin";
      setFixtureChannelDestination(apiKeyId, conversationKey, {
        privacy: "private",
        ownerUserId,
        accessRevision: 3,
        bindingRevision: 5,
      });
      const created = await caller.create(definition());
      const { match, actual } = await previewAndLive(
        created.id,
        {},
        {
          conversationKey,
          actor: { providerUserId: "human", uncUserId: s.userId, bot: false },
        },
      );
      expect(match).toMatchObject(
        isOwner
          ? { decision: "created", reason: null }
          : { decision: "ignored", reason: "context_only" },
      );
      const channels = await db.select().from(taskChannels);
      if (isOwner)
        expect(channels).toContainEqual(
          expect.objectContaining({
            taskId: actual.taskId,
            privacy: "private",
            ownerUserId,
            accessRevision: 3,
            bindingRevision: 5,
          }),
        );
      else expect(channels).toHaveLength(0);
    },
  );

  it("qualifies a destination's unresolved provider permission evidence", async () => {
    setFixtureChannelDestination(apiKeyId, "permission-only", {
      privacy: "public",
      ownerUserId: null,
      accessRevision: null,
      bindingRevision: null,
      pending: ["permission_witness"],
    });
    const created = await caller.create({
      ...definition(),
      config: {
        title: "Create",
        channels: [
          {
            provider: "fixture-channel",
            kind: "dm",
            destination: { connectionKey: apiKeyId, conversation: "permission-only" },
            result: true,
            triggerOrigin: false,
          },
        ],
      },
    });
    expect((await previewAndLive(created.id, {})).match).toMatchObject({
      decision: "created",
      pending: ["permission_witness"],
    });
  });

  it("previews passive channel context and the next member's frozen aggregate without writes", async () => {
    const { integrationChannelContext } = await import("@/server/db/schema");
    const provider = getIntegrationProvider("fixture");
    const original = { ...provider };
    const kind = required(getIntegrationProvider("fixture-channel").channelKinds?.thread);
    provider.isAddressedOccurrence = () => false;
    provider.channelKinds = { thread: { ...kind, replyEventTypes: ["reply"] } };
    provider.eventTypes = {
      ...provider.eventTypes,
      reply: {
        ...required(provider.eventTypes.reply),
        triggerChannelKinds: [{ provider: "fixture", kind: "thread" }],
      },
    };
    provider.deriveTriggerChannel = (inbox) =>
      inbox.conversationKey
        ? {
            provider: "fixture",
            kind: "thread",
            destination: {
              connectionKey: inbox.connectionKey,
              conversation: inbox.conversationKey,
            },
            result: true,
            triggerOrigin: true,
          }
        : null;
    try {
      const created = await caller.create({
        ...definition(),
        trigger: { ...definition().trigger, eventTypes: ["reply"] },
        config: {
          title: "Context preview",
          followups: {
            repeats: { enabled: false, message: "" },
            replies: { enabled: true, message: "{event.text}" },
          },
          channels: [{ triggerOrigin: true, result: true }],
        },
      });
      // This fixture type declares its own same-provider origin.
      const first = await previewAndLive(
        created.id,
        {},
        {
          subjectKey: "prior-event",
          conversationKey: "context-thread",
        },
      );
      expect(first.match.decision).toBe("created");
      const before = await tableCounts();
      const preview = await caller.testMatch({
        loopId: created.id,
        payload: {},
        sample: {
          conversationKey: "context-thread",
          actor: { providerUserId: "external", bot: false },
        },
      });
      expect(preview).toMatchObject({ decision: "ignored", reason: "context_only" });
      expect(await tableCounts()).toEqual(before);
      expect(await db.select().from(integrationChannelContext)).toHaveLength(0);
      const channel = required(
        (
          await db
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.taskId, required(first.actual.taskId)))
        )[0],
      );
      await db
        .update(taskChannels)
        .set({ privacy: "private", ownerUserId: s.userId })
        .where(eq(taskChannels.id, channel.id));
      const other = randomUUID();
      const { users } = await import("@/server/db/schema");
      await db.insert(users).values({ id: other, name: "Viewer", email: `${other}@example.test` });
      await db.insert(members).values({
        id: randomUUID(),
        organizationId: s.accountId,
        userId: other,
        role: "member",
        createdAt: new Date(),
      });
      const viewer = loopRouter.createCaller(context(db, other, s.accountId));
      const reply = {
        loopId: created.id,
        payload: {},
        sample: {
          conversationKey: "context-thread",
          text: "member reply",
          actor: { providerUserId: s.userId, uncUserId: s.userId, bot: false },
        },
      };
      const withoutBundle = await caller.testMatch(reply);
      expect(withoutBundle.targetTaskId).toBe(first.actual.taskId);
      expect(withoutBundle.previousChannelContext).toBeUndefined();
      const hidden = {
        decision: "ignored",
        reason: "context_only",
        targetTaskId: null,
        renderedIntent: null,
      };
      await expect(viewer.testMatch(reply)).resolves.toMatchObject(hidden);
      const prior = { ...reply, sample: { subjectKey: "prior-event" } };
      await expect(caller.testMatch(prior)).resolves.toMatchObject({
        reason: "subject_already_routed",
        targetTaskId: first.actual.taskId,
      });
      await expect(viewer.testMatch(prior)).resolves.toMatchObject(hidden);

      await db.insert(integrationChannelContext).values({
        accountId: s.accountId,
        projectId: s.projectId,
        taskId: required(first.actual.taskId),
        taskChannelId: channel.id,
        occurrenceKey: "preview-context",
        provider: "fixture",
        connectionKey: apiKeyId,
        actor: { providerUserId: "external", isBot: false },
        text: "passive preview words",
        originalBytes: 21,
        eventType: "reply",
        receivedAt: new Date(),
      });
      const snapshot = await db.select().from(integrationChannelContext);
      const member = await caller.testMatch(reply);
      expect(member).toMatchObject({
        decision: "followup",
        targetTaskId: first.actual.taskId,
        previousChannelContext: { channelId: channel.id, omittedCount: 0, truncated: false },
      });
      expect(member.previousChannelContext?.text).toContain("passive preview words");
      expect(member.previousChannelContext?.text).toContain("<<<previous-channel-context");
      const privatePreview = await viewer.testMatch(reply);
      expect(privatePreview).toMatchObject(hidden);
      expect(privatePreview.previousChannelContext).toBeUndefined();

      // Registered provider-scoped kinds cannot use representative ownership
      // as a substitute for provider access evidence.
      const prepare = vi.fn(() => Promise.resolve(null));
      provider.channelKinds = {
        thread: {
          ...kind,
          privateAccess: { prepare, verify: () => Promise.resolve(false) },
        },
      };
      const providerScoped = await caller.testMatch(reply);
      expect(providerScoped).toMatchObject(hidden);
      expect(providerScoped.previousChannelContext).toBeUndefined();
      expect(prepare).not.toHaveBeenCalled();
      expect(await db.select().from(integrationChannelContext)).toEqual(snapshot);
      expect(await tableCounts()).toEqual(before);
    } finally {
      Object.assign(provider, original);
      if (!original.channelKinds) delete provider.channelKinds;
    }
  });

  it("previews conversation holders and another member on their persisted private source", async () => {
    const created = await caller.create({
      ...definition(),
      trigger: { ...definition().trigger, eventTypes: ["reply"] },
      config: {
        title: "Create",
        followups: {
          repeats: { enabled: false, message: "" },
          replies: { enabled: true, message: "Reply to {task.title} ({task.ref})" },
        },
      },
    });
    const first = await previewAndLive(created.id, {}, { conversationKey: "shared-thread" });
    const repeated = await previewAndLive(created.id, {}, { conversationKey: "shared-thread" });
    expect(repeated.match).toMatchObject({
      decision: "followup",
      targetTaskId: first.actual.taskId,
      renderedIntent: {
        message: { text: `Reply to Create (unc://${s.projectSlug}/task/${s.taskNumber + 1})` },
      },
    });
    await db
      .update(taskChannels)
      .set({ privacy: "private", ownerUserId: s.userId })
      .where(eq(taskChannels.taskId, required(first.actual.taskId)));
    const { users } = await import("@/server/db/schema");
    const otherId = randomUUID();
    await db.insert(users).values({ id: otherId, name: "Other", email: `${otherId}@example.test` });
    await db.insert(members).values({
      id: randomUUID(),
      organizationId: s.accountId,
      userId: otherId,
      role: "member",
      createdAt: new Date(),
    });
    expect(
      (
        await previewAndLive(
          created.id,
          {},
          {
            conversationKey: "shared-thread",
            actor: { providerUserId: "other", uncUserId: otherId, bot: false },
          },
        )
      ).match,
    ).toMatchObject({ decision: "ignored", reason: "context_only" });
  });

  it.each([false, true])(
    "checks the resolved holder project's binding, loop binding revoked=%s",
    async (revokeLoopBinding) => {
      const destination = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        taskStatus: "created",
      });
      const destinationQueue = await seedRuntime(destination);
      const installationId = randomUUID();
      await db.insert(accountIntegrations).values({
        id: installationId,
        accountId: s.accountId,
        provider: "mcp",
        mcpTransport: "http",
        alias: "preview",
        displayName: "Preview",
        url: "https://preview.invalid",
        authType: "none",
        createdBy: s.userId,
        accessMode: "selected_projects",
      });
      for (const target of [
        { project: s, queue: runtimeId },
        { project: destination, queue: destinationQueue },
      ]) {
        await db.insert(accountIntegrationProjects).values({
          accountIntegrationId: installationId,
          accountId: s.accountId,
          projectId: target.project.projectId,
        });
        await db.insert(projectIntegrations).values({
          id: randomUUID(),
          accountIntegrationId: installationId,
          accountId: s.accountId,
          projectId: target.project.projectId,
          workflowId: target.project.workflowId,
          runtimeId: target.queue,
          createdBy: s.userId,
        });
      }
      const created = await caller.create({
        ...definition(),
        config: {
          title: "Create",
          followups: {
            repeats: { enabled: false, message: "" },
            replies: { enabled: true, message: "Reply" },
          },
        },
        trigger: {
          provider: "mcp",
          eventTypes: ["fresh"],
          routingKey: "shared-owner",
          authorityConfig: { connectionId: installationId },
        },
      });
      const scope = (await import("@/server/integrations/routing/registry")).scopedKey(
        { accountId: s.accountId, provider: "mcp", connectionKey: installationId },
        "routing",
        "fresh",
      );
      await db.insert(taskSubscriptions).values({
        accountId: s.accountId,
        projectId: destination.projectId,
        taskId: destination.taskId,
        loopId: created.id,
        loopRevisionId: created.revisionId,
        projectSubscriptionId: created.subscriptionId,
        triggerProvider: "mcp",
        triggerConnectionKey: installationId,
        triggerEventTypes: ["fresh"],
        purpose: "continuation",
        followupRow: "replies",
        keyScope: scope,
        key: "shared-owner",
        acceptance: { eventTypes: ["fresh"] },
      });
      await db
        .delete(projectIntegrations)
        .where(
          eq(
            projectIntegrations.projectId,
            revokeLoopBinding ? s.projectId : destination.projectId,
          ),
        );
      const { match, actual } = await previewAndLive(
        created.id,
        {},
        { routingKey: "shared-owner" },
      );
      expect(match).toMatchObject(
        revokeLoopBinding
          ? {
              decision: "followup",
              reason: null,
              targetTaskId: destination.taskId,
              check: { status: "refused", reason: "connection_unbound" },
            }
          : { decision: "refused", reason: "destination_access_revoked" },
      );
      if (revokeLoopBinding) {
        expect(actual.taskId).toBe(destination.taskId);
        await db.delete(taskSubscriptions).where(eq(taskSubscriptions.taskId, destination.taskId));
        expect(
          (await previewAndLive(created.id, {}, { routingKey: "shared-owner" })).match,
        ).toMatchObject({
          decision: "refused",
          reason: "destination_access_revoked",
          check: { status: "refused", reason: "connection_unbound" },
        });
      }
    },
  );

  it("reports pending parent roots and conditional permission witnesses without provider I/O", async () => {
    registerDecisionFixtureProvider();
    const provider = getIntegrationProvider("fixture-decisions");
    await caller.setConnectionDefaultProject({
      provider: provider.id,
      connectionKey: apiKeyId,
      projectId: s.projectId,
    });
    const witness = vi.spyOn(provider, "permissionWitness");
    try {
      const created = await caller.create({
        ...definition(),
        trigger: { ...definition().trigger, provider: provider.id },
      });
      const published = vi.spyOn(
        await import("@/server/engine/user-signals"),
        "publishPostCommitTaskMutation",
      );
      const wake = vi.spyOn(
        await import("@/server/integrations/routing/processor"),
        "wakeIntegrationRouting",
      );
      const dispatch = checkedSpyOn(
        await import("@/server/runtime/connection"),
        "sendCommandWithAck",
      );
      const before = await tableCounts();
      const preview = await caller.testMatch({
        loopId: created.id,
        payload: {},
        sample: { actor: { providerUserId: "human", uncUserId: s.userId, bot: false } },
      });
      expect(preview).toMatchObject({ decision: "created", pending: ["permission_witness"] });
      expect(witness).not.toHaveBeenCalled();
      expect(published).not.toHaveBeenCalled();
      expect(wake).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      published.mockRestore();
      wake.mockRestore();
      dispatch.mockRestore();
      expect(await tableCounts()).toEqual(before);
      expect(
        (
          await previewAndLive(
            created.id,
            {},
            { actor: { providerUserId: "human", uncUserId: s.userId, bot: false } },
          )
        ).match.pending,
      ).toEqual(["permission_witness"]);
      const parent = await caller.create({
        ...definition(),
        trigger: { ...definition().trigger, provider: provider.id, eventTypes: ["parent"] },
      });
      expect(
        (await previewAndLive(parent.id, {}, { parentSubjectKey: "unposted-root" })).match,
      ).toMatchObject({ decision: "held", reason: "pending_root" });
      expect(
        (
          await previewAndLive(
            parent.id,
            { resolvedRoot: "canonical-root" },
            { parentSubjectKey: "posted-root", conversationKey: "child-thread" },
          )
        ).match,
      ).toMatchObject({ decision: "created", reason: null });
    } finally {
      witness.mockRestore();
    }
  });

  it("blocks workflow archival until queued revisions and disabled current heads are cleared", async () => {
    const created = await caller.create(definition());
    const admission = await db.transaction((tx) =>
      admitInboxOccurrence(tx, fixtureOccurrence(s.accountId, apiKeyId)),
    );
    expect(admission.deliveryId).toBeTruthy();
    await caller.publish(revision(created.id));
    await caller.setEnabled({ loopId: created.id, enabled: false });
    const workflowsCaller = workflowRouter.createCaller(context(db, s.userId, s.accountId));
    await expect(
      workflowsCaller.delete({ projectId: s.projectId, id: s.workflowId }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      workflowsCaller.delete({ projectId: s.projectId, id: s.workflowId }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await db
      .update(integrationInboxDeliveries)
      .set({ status: "settled" })
      .where(eq(integrationInboxDeliveries.id, required(admission.deliveryId)));
    await expect(
      workflowsCaller.delete({ projectId: s.projectId, id: s.workflowId }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      workflowsCaller.delete({ projectId: s.projectId, id: s.workflowId }),
    ).rejects.toThrow("current loop heads");
    await caller.delete({ loopId: created.id });
    await expect(
      workflowsCaller.delete({ projectId: s.projectId, id: s.workflowId }),
    ).resolves.toEqual({ ok: true });
  });

  it("authenticates project reads, requires admin writes, and keeps immutable revisions", async () => {
    const created = await caller.create(definition());
    expect(created.revealOnce).toBeUndefined();
    expect(await caller.get({ loopId: created.id })).toMatchObject({
      name: "Loop",
      revision: { revisionNumber: 1, workflowKind: "regular" },
      subscription: { authorityConfig: { id: apiKeyId } },
    });
    const published = await caller.publish({
      ...revision(created.id),
      name: "Second",
      config: { title: "Second" },
    });
    expect(published.revisionNumber).toBe(2);
    expect(
      await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.loopId, created.id)),
    ).toHaveLength(2);
    const second = await caller.create({ ...definition(), name: "Another" });
    await caller.reorder({ projectId: s.projectId, orderedLoopIds: [second.id, created.id] });
    expect((await caller.list({ projectId: s.projectId })).map((row) => row.id)).toEqual([
      second.id,
      created.id,
    ]);
    await expect(
      caller.reorder({ projectId: s.projectId, orderedLoopIds: [second.id, second.id] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await db
      .update(members)
      .set({ role: "member" })
      .where(and(eq(members.organizationId, s.accountId), eq(members.userId, s.userId)));
    expect(await caller.list({ projectId: s.projectId })).toHaveLength(2);
    for (const attempt of [
      () => caller.create(definition()),
      () => caller.publish(revision(created.id)),
      () => caller.delete({ loopId: created.id }),
      () => caller.setEnabled({ loopId: created.id, enabled: false }),
      () => caller.reorder({ projectId: s.projectId, orderedLoopIds: [second.id, created.id] }),
      () => caller.rotateCredentials({ loopId: created.id }),
      () =>
        caller.setConnectionDefaultProject({
          provider: "fixture",
          connectionKey: apiKeyId,
          projectId: s.projectId,
        }),
    ])
      await expect(attempt()).rejects.toMatchObject({ code: "FORBIDDEN" });
    const foreign = await scaffoldTask(db);
    const outsider = loopRouter.createCaller(context(db, foreign.userId, foreign.accountId));
    await expect(outsider.get({ loopId: created.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(outsider.list({ projectId: s.projectId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("validates setup, sample schemas, expressions, conditions and channel coordinates before publishing", async () => {
    const created = await caller.create(definition());
    const other = await scaffoldTask(db);
    const foreignQueue = await seedRuntime(other);
    const rt = await createTestRuntime(db, { accountId: s.accountId });
    const labelId = randomUUID();
    await db
      .insert(taskLabels)
      .values({ id: labelId, projectId: other.projectId, name: "foreign", description: "foreign" });
    const refusals = [
      { ...revision(created.id), workflowId: other.workflowId },
      { ...revision(created.id), runtimeId: foreignQueue },
      { ...revision(created.id), runAsUserId: other.userId },
      { ...revision(created.id), labelId },
      { ...revision(created.id), config: { title: "{payload.missing}" } },
      { ...revision(created.id), config: { title: "{event.invalid}" } },
      { ...revision(created.id), config: { title: "Two\nlines" } },
      { ...revision(created.id), config: { title: "x", workOn: "trigger_pr_head" as const } },
      {
        ...revision(created.id),
        config: {
          title: "x",
          followups: {
            repeats: { enabled: true, message: "x" },
            replies: { enabled: false, message: "" },
          },
        },
      },
      {
        ...revision(created.id),
        config: {
          title: "x",
          followups: {
            repeats: { enabled: false, message: "" },
            replies: { enabled: true, message: "{payload.missing}" },
          },
        },
      },
      {
        ...revision(created.id),
        config: {
          title: "x",
          channels: [
            {
              provider: "fixture-channel",
              kind: "thread",
              destination: {},
              result: true,
              triggerOrigin: false,
            },
          ],
        },
      },
      {
        ...revision(created.id),
        trigger: {
          ...definition().trigger,
          conditions: [{ path: "event.type", op: "matches" as const, value: "(?=unsafe)" }],
        },
      },
      {
        ...revision(created.id),
        trigger: {
          ...definition().trigger,
          conditions: [{ path: "payload.missing", op: "exists" as const, value: true }],
        },
      },
      {
        ...revision(created.id),
        config: { title: "x", afterClose: { mode: "reopen" as const, ttlDays: 366 } },
      },
    ];
    for (const input of refusals)
      await expect(caller.publish(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await db
      .update(workflows)
      .set({ isManagerWorkflow: true })
      .where(eq(workflows.id, s.workflowId));
    await expect(caller.publish(revision(created.id))).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await db
      .update(workflows)
      .set({ isManagerWorkflow: false })
      .where(eq(workflows.id, s.workflowId));
    await db.update(workflows).set({ isGoalWorkflow: true }).where(eq(workflows.id, s.workflowId));
    await expect(caller.publish(revision(created.id))).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await db
      .update(workflows)
      .set({ isGoalWorkflow: false, deletedAt: new Date() })
      .where(eq(workflows.id, s.workflowId));
    await expect(caller.publish(revision(created.id))).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await db
      .update(workflows)
      .set({ deletedAt: null, isCollabWorkflow: true })
      .where(eq(workflows.id, s.workflowId));
    runtimeId = rt.runtimeId;
    await caller.publish({ ...revision(created.id), runtimeRouting: "initiator" });
    expect((await caller.get({ loopId: created.id })).revision).toMatchObject({
      workflowKind: "collab",
      runtimeRouting: "initiator",
    });
    await expect(
      caller.create({
        ...definition(),
        trigger: { ...definition().trigger, eventTypes: ["sample"] },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await caller.publish({
      ...revision(created.id),
      config: {
        title: "Replies without an initial channel",
        followups: {
          repeats: { enabled: false, message: "" },
          replies: { enabled: true, message: "{event.text}" },
        },
      },
    });
    const sample = await caller.create({
      ...definition(),
      trigger: {
        ...definition().trigger,
        eventTypes: ["sample"],
        samplePayload: { message: "text" },
      },
      config: { title: "{payload.message}" },
    });
    const match = await caller.testMatch({
      loopId: sample.id,
      payload: { message: "Rendered" },
    });
    expect(match.renderedIntent?.title?.text).toBe("Rendered");
    expect(match.renderedIntent?.title?.segments).toContainEqual({
      text: "Rendered",
      trusted: false,
    });
    const failed = await caller.publish({
      ...revision(sample.id),
      trigger: {
        ...definition().trigger,
        eventTypes: ["sample"],
        samplePayload: { message: "text" },
        conditions: [{ path: "payload.message", op: "eq", value: "Match" }],
      },
      config: { title: "{payload.message}" },
    });
    expect(failed.revisionNumber).toBe(2);
    expect(
      await caller.testMatch({ loopId: sample.id, payload: { message: "Other" } }),
    ).toMatchObject({ decision: "ignored", conditionResults: [{ matched: false }] });
    expect(
      await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.loopId, created.id)),
    ).toHaveLength(3);
  });

  it("intersects declared origin and listed reply schemas and fails closed on undeclared origins", async () => {
    const replies = {
      repeats: { enabled: false, message: "" },
      replies: { enabled: true, message: "Reply: {payload.reply}" },
    };
    const input = { ...definition(), config: { title: "Replies", followups: replies } };
    const created = await caller.create(input);
    const channelProvider = getIntegrationProvider("fixture-channel");
    const thread = required(channelProvider.channelKinds?.thread);
    if (!channelProvider.channelKinds) throw new Error("Missing channel registry");
    channelProvider.channelKinds.limited = {
      ...thread,
      kind: "limited",
      replyEventTypes: ["without_schema"],
    };
    const type = required(getIntegrationProvider("fixture").eventTypes.fresh);
    const declared = type.triggerChannelKinds;
    try {
      await expect(
        caller.create({
          ...input,
          config: {
            ...input.config,
            channels: [
              {
                provider: "fixture-channel",
                kind: "limited",
                destination: { connectionKey: apiKeyId, conversation: "limited" },
                result: true,
                triggerOrigin: false,
              },
            ],
          },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      type.triggerChannelKinds = [{ provider: "fixture-channel", kind: "missing" }];
      await expect(caller.create(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      delete type.triggerChannelKinds;
      await expect(caller.create(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        caller.create({
          ...input,
          config: {
            ...input.config,
            channels: [
              {
                provider: "fixture-channel",
                kind: "thread",
                destination: { connectionKey: apiKeyId, conversation: "listed" },
                result: true,
                triggerOrigin: false,
              },
            ],
          },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await caller.create({
        ...input,
        config: {
          title: "Unknown origin",
          followups: { ...replies, replies: { enabled: true, message: "{event.text}" } },
        },
      });
      const [head] = await db.select().from(projectLoops).where(eq(projectLoops.id, created.id));
      const [subscription] = await db
        .select()
        .from(projectSubscriptions)
        .where(eq(projectSubscriptions.id, created.subscriptionId));
      const preview = loopPreviewRows(
        required(head),
        required(subscription),
        {},
        s.userId,
        created.revisionId,
      );
      preview.inbox.conversationKey = "origin";
      expect(deriveDeclaredTriggerChannel(preview.inbox)).toEqual({
        channel: null,
        reason: "trigger_channel_undeclared",
      });
    } finally {
      if (declared) type.triggerChannelKinds = declared;
      else delete type.triggerChannelKinds;
      delete channelProvider.channelKinds.limited;
    }
  });

  it("accepts trigger type changes only within the same provider and authority kind", async () => {
    const created = await caller.create(definition());
    await caller.publish({
      ...revision(created.id),
      trigger: { ...definition().trigger, eventTypes: ["changed"] },
    });
    expect((await caller.get({ loopId: created.id })).subscription?.eventTypes).toEqual([
      "changed",
    ]);
    await caller.publish({
      ...revision(created.id),
      config: { title: "Stopped", afterClose: { mode: "stop", ttlDays: 0 } },
    });
    await expect(
      caller.publish({
        ...revision(created.id),
        trigger: { ...definition().trigger, eventTypes: ["schedule"] },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.publish({
        ...revision(created.id),
        trigger: {
          provider: "mcp",
          eventTypes: ["fresh"],
          authorityConfig: { connectionId: apiKeyId },
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("refuses follow-up messages that can render empty and names the content placeholders", async () => {
    const followUp = (message: string, channelReplies = "") => ({
      projectId: s.projectId,
      name: "Follow up",
      action: "follow_up" as const,
      trigger: {
        ...definition().trigger,
        eventTypes: ["sample"],
        samplePayload: { trigger: "first" },
      },
      config: { ownerResolver: "pr", messages: { sample: message }, channelReplies },
    });
    for (const message of ["{payload.reply}", "  {payload.reply} {event.url}\n"])
      await expect(caller.create(followUp(message))).rejects.toThrow(
        "Follow-up message can be empty: add text or one of {event.text}",
      );
    await expect(caller.create(followUp("Reply {payload.reply}", "{event.url}"))).rejects.toThrow(
      /Follow-up message can be empty/,
    );
    for (const message of ["{event.text}", "Reply {payload.reply}"])
      await expect(caller.create(followUp(message))).resolves.toHaveProperty("id");
    const create = (
      followups: Record<"repeats" | "replies", { enabled: boolean; message: string }>,
    ) =>
      caller.create({
        ...definition(),
        config: { title: "Create", dedupeKeyTemplate: "create", followups },
      });
    await expect(
      create({
        repeats: { enabled: true, message: "{event.url}" },
        replies: { enabled: false, message: "" },
      }),
    ).rejects.toThrow(/Follow-up message can be empty/);
    await expect(
      create({
        repeats: { enabled: false, message: "{event.url}" },
        replies: { enabled: true, message: "{event.url}" },
      }),
    ).rejects.toThrow(/Follow-up message can be empty/);
    // Disabled rows deliver nothing, so their text is not held to the rule.
    await expect(
      create({
        repeats: { enabled: false, message: "{event.url}" },
        replies: { enabled: true, message: "{event.text}" },
      }),
    ).resolves.toHaveProperty("id");
  });

  it("supports strict follow-up definitions with a seven-day reopen default", async () => {
    const input = {
      projectId: s.projectId,
      name: "Follow up",
      action: "follow_up" as const,
      trigger: {
        ...definition().trigger,
        eventTypes: ["sample"],
        samplePayload: { trigger: "first" },
      },
      config: {
        ownerResolver: "pr",
        messages: { sample: "Reply: {payload.reply}" },
        channelReplies: "",
      },
    };
    const created = await caller.create(input);
    expect((await caller.get({ loopId: created.id })).revision).toMatchObject({
      workflowId: null,
      runtimeId: null,
      runAsUserId: null,
      config: { action: "follow_up", afterClose: { mode: "reopen", ttlDays: 7 } },
    });
    for (const extra of [
      { workflowId: s.workflowId },
      { runtimeId },
      { runAsUserId: "ineligible-user" },
      { runtimeRouting: "initiator" as const },
      { labelId: "label" },
    ])
      await expect(caller.create({ ...input, ...extra })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    const withPrincipal = await caller.create({ ...input, runAsUserId: s.userId });
    expect((await caller.get({ loopId: withPrincipal.id })).revision?.runAsUserId).toBe(s.userId);
    await expect(
      caller.create({ ...input, trigger: { ...definition().trigger, eventTypes: ["changed"] } }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      caller.create({
        ...input,
        config: {
          ownerResolver: "pr",
          messages: { sample: "{payload.trigger}" },
          channelReplies: "{payload.trigger}",
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.create({
        ...input,
        config: { ...input.config, afterClose: { mode: "reopen", ttlDays: 0 } },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("restricts task paths to resolved conditions and existing-task message fields", async () => {
    const follow = {
      projectId: s.projectId,
      name: "Destination fields",
      action: "follow_up" as const,
      trigger: {
        ...definition().trigger,
        conditions: [
          { path: "task.id", op: "eq" as const, value: s.taskNumber },
          { path: "task.branch", op: "exists" as const, value: false },
        ],
      },
      config: {
        ownerResolver: "task",
        messages: { fresh: "Continue {task.ref}: {task.title}" },
        channelReplies: "Reply to {task.user} in {task.workflow}",
      },
    };
    const created = await caller.create(follow);
    const { projectId, ...publish } = follow;
    expect(projectId).toBe(s.projectId);
    await expect(caller.publish({ ...publish, loopId: created.id })).resolves.toBeDefined();
    const previous = await tableCounts();
    for (const path of ["task.number", "task.user.email", "task.workflow.name", "task.createdBy"]) {
      await expect(
        caller.create({
          ...follow,
          trigger: { ...follow.trigger, conditions: [{ path, op: "exists", value: true }] },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        caller.create({
          ...follow,
          config: { ...follow.config, messages: { fresh: `Continue {${path}}` } },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await expect(
      caller.create({
        ...follow,
        trigger: { ...follow.trigger, conditions: [{ path: "task.id", op: "eq", value: "42" }] },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.create({
        ...follow,
        config: { ...follow.config, messages: { fresh: "{task.branch}" } },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.create({
        ...definition(),
        trigger: { ...definition().trigger, conditions: follow.trigger.conditions },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    for (const field of ["title", "brief", "content", "dedupeKeyTemplate", "baseBranch"]) {
      await expect(
        caller.create({
          ...definition(),
          config: { ...definition().config, [field]: "{task.ref}" },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(await tableCounts()).toEqual(previous);
    await expect(
      caller.create({
        ...definition(),
        config: {
          title: "Created",
          dedupeKeyTemplate: "fixed",
          followups: {
            repeats: { enabled: true, message: "Repeat {task.title}" },
            replies: { enabled: true, message: "Reply {task.ref}" },
          },
        },
      }),
    ).resolves.toHaveProperty("id");
  });

  it.each([false, true])(
    "uses the destination snapshot in preview and delivery, repository-less=%s",
    async (repositoryLess) => {
      const target = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        taskNumber: 42,
        taskStatus: "created",
        taskTitle: "Destination private marker",
      });
      // Route through the destination's own project and distinct workflow.
      const key = await seedKey(target, runtimeId);
      await caller.setConnectionDefaultProject({
        provider: "fixture",
        connectionKey: key,
        projectId: target.projectId,
      });
      await db
        .update(workflows)
        .set({ name: "Release" })
        .where(eq(workflows.id, target.workflowId));
      await db
        .update(tasks)
        .set({ baseBranch: repositoryLess ? null : "release/base" })
        .where(eq(tasks.id, target.taskId));
      if (repositoryLess) {
        await db.update(projects).set({ repoUrl: null }).where(eq(projects.id, target.projectId));
        await updateTaskPolicy(db, target.taskId, {
          deliveryCode: "not_required",
          executionPolicy: undefined,
        });
      } else {
        const repoUrl = "https://github.com/o/r";
        const repositoryId = "42";
        await db
          .update(projects)
          .set({ forgeRepoId: repositoryId })
          .where(eq(projects.id, target.projectId));
        await db
          .update(agents)
          .set({
            executionProjectId: target.projectId,
            executionRepo: {
              kind: "git",
              projectId: target.projectId,
              repoUrl,
              effectiveRepoUrl: effectiveGitRepoUrl(repoUrl),
              defaultBranch: "main",
              gitProvider: "github",
              readOnly: false,
              verifiedOwner: {
                provider: "github",
                forgeOrigin: "https://github.com",
                repositoryId,
              },
            },
          })
          .where(eq(agents.id, target.coordinator.id));
      }
      const actor = randomUUID();
      await db
        .insert(users)
        .values({ id: actor, name: "eventactor", email: `${actor}@example.test` });
      await db.insert(members).values({
        id: randomUUID(),
        organizationId: s.accountId,
        userId: actor,
        role: "member",
        createdAt: new Date(),
      });
      const condition = repositoryLess
        ? { path: "task.branch", op: "exists" as const, value: false }
        : { path: "task.branch", op: "eq" as const, value: "b1" };
      const created = await caller.create({
        projectId: target.projectId,
        name: "Resolve destination",
        action: "follow_up",
        runAsUserId: actor,
        trigger: {
          ...definition().trigger,
          authorityConfig: { id: key },
          conditions: [
            { path: "task.id", op: "eq", value: 42 },
            condition,
            { path: "task.user", op: "eq", value: "user_testuser" },
            { path: "task.workflow", op: "eq", value: "Release" },
          ],
        },
        config: {
          ownerResolver: "task",
          attachAsChannel: false,
          messages: {
            fresh:
              "Snapshot {task.id}|{task.ref}|{task.title}|{task.kind}|{task.source}|{task.branch}|{task.baseBranch}|{task.user}|{task.workflow}",
          },
          channelReplies: "",
        },
      });
      const result = await previewAndLive(
        created.id,
        { taskId: target.taskId },
        { actor: { providerUserId: actor, uncUserId: actor, bot: false } },
      );
      const ref = `unc://${target.projectSlug}/task/42`;
      const expected = `Snapshot 42|${ref}|Destination private marker|regular|user|${repositoryLess ? "|" : "b1|release/base"}|user\\_testuser|Release`;
      expect(result.match).toMatchObject({
        decision: "followup",
        targetTaskId: target.taskId,
        renderedIntent: { message: { text: expected } },
      });
      const mailbox = await db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.deliveryId, result.actual.id));
      expect(mailbox).toHaveLength(1);
      expect(mailbox[0]?.payload).toContain("Destination private marker");
      expect(mailbox[0]?.payload).toContain(ref);
      expect(mailbox[0]?.payload).toContain("UNTRUSTED");
      const history = await caller.listEvents({ loopId: created.id });
      expect(history.events.some((row) => row.id === result.actual.id)).toBe(true);
      expect(JSON.stringify(history)).not.toContain("Destination private marker");
      expect(JSON.stringify(result.actual.routingTrace)).not.toContain(
        "Destination private marker",
      );
    },
  );

  it("returns identical generic previews for hidden predicates before sender identity resolution", async () => {
    const provider = getIntegrationProvider("fixture");
    const previous = { ...provider };
    provider.supportsPendingIdentity = true;
    provider.resolveSender = () => Promise.resolve({ pending_identity: true });
    try {
      await updateTaskPolicy(db, s.taskId, { kind: "manager" });
      const hiddenTitle = "Private manager task";
      await db.update(tasks).set({ title: hiddenTitle }).where(eq(tasks.id, s.taskId));
      const viewerId = randomUUID();
      await db
        .insert(users)
        .values({ id: viewerId, name: "viewer", email: `${viewerId}@test.local` });
      await db.insert(members).values({
        id: randomUUID(),
        userId: viewerId,
        organizationId: s.accountId,
        role: "member",
        createdAt: new Date(),
      });
      const viewer = loopRouter.createCaller(context(db, viewerId, s.accountId));
      const created = await caller.create({
        projectId: s.projectId,
        name: "Hidden predicate",
        action: "follow_up",
        trigger: {
          ...definition().trigger,
          conditions: [{ path: "task.title", op: "eq", value: hiddenTitle }],
        },
        config: {
          ownerResolver: "task",
          messages: { fresh: "Continue {task.title}" },
          channelReplies: "",
          attachAsChannel: false,
        },
      });
      const request = {
        loopId: created.id,
        payload: { taskId: s.taskId },
        sample: { actor: { providerUserId: "unlinked", bot: false } },
      };
      const before = await tableCounts();
      expect(await caller.testMatch(request)).toMatchObject({ decision: "awaiting_identity" });
      const matched = await viewer.testMatch(request);
      expect(matched).toMatchObject({
        decision: "ignored",
        reason: "context_only",
        targetTaskId: null,
        renderedIntent: null,
        conditionResults: [],
      });
      expect(await tableCounts()).toEqual(before);
      await db
        .update(tasks)
        .set({ title: "Unmatched private title" })
        .where(eq(tasks.id, s.taskId));
      expect(await caller.testMatch(request)).toMatchObject({ decision: "ignored" });
      expect(await viewer.testMatch(request)).toEqual(matched);
      // A matched create fallback must not expose which private predicate won.
      await caller.create({ ...definition(), name: "Fallback" });
      const linked = {
        ...request,
        sample: {
          actor: { providerUserId: s.userId, uncUserId: s.userId, bot: false },
        },
      };
      const fallbackMiss = await viewer.testMatch(linked);
      await db.update(tasks).set({ title: hiddenTitle }).where(eq(tasks.id, s.taskId));
      expect(await viewer.testMatch(linked)).toEqual(fallbackMiss);
      expect(fallbackMiss).toMatchObject({
        decision: "ignored",
        reason: "context_only",
        targetTaskId: null,
        renderedIntent: null,
        conditionResults: [],
      });
    } finally {
      Object.assign(provider, previous);
      if (previous.resolveSender === undefined) delete provider.resolveSender;
      if (previous.supportsPendingIdentity === undefined) delete provider.supportsPendingIdentity;
    }
  });

  it("skips a failed destination condition and falls through to the next candidate", async () => {
    const createFollowUp = (title: string, message: string) =>
      caller.create({
        projectId: s.projectId,
        name: title,
        action: "follow_up",
        runAsUserId: s.userId,
        trigger: {
          ...definition().trigger,
          conditions: [{ path: "task.title", op: "eq", value: title }],
        },
        config: {
          ownerResolver: "task",
          messages: { fresh: message },
          channelReplies: "",
          attachAsChannel: false,
        },
      });
    await createFollowUp("Absent title", "Wrong candidate");
    const second = await createFollowUp(s.taskTitle, "Correct candidate {task.id}");
    const result = await previewAndLive(second.id, { taskId: s.taskId });
    expect(result.match).toMatchObject({
      winningLoopId: second.id,
      decision: "followup",
      renderedIntent: { message: { text: `Correct candidate ${s.taskNumber}` } },
    });
    expect(result.actual.selectedLoopId).toBe(second.id);
  });

  it("previews follow-up owners, terminal targets, missing owners and failed conditions without writes", async () => {
    const type = required(getIntegrationProvider("fixture").eventTypes.sample);
    type.resolveFollowUpOwner = () => Promise.resolve({ taskId: s.taskId });
    const trigger = {
      ...definition().trigger,
      eventTypes: ["sample"],
      samplePayload: { reply: "Hello" },
    };
    const base = {
      projectId: s.projectId,
      name: "Follow-up preview",
      action: "follow_up" as const,
      trigger,
      config: {
        ownerResolver: "object",
        messages: Object.fromEntries(
          trigger.eventTypes.map((type) => [type, "Reply: {payload.reply}"]),
        ),
        channelReplies: "",
      },
    };
    const created = await caller.create(base);
    let counts = await tableCounts();
    expect(
      await caller.testMatch({
        loopId: created.id,
        sample: { actor: { providerUserId: s.userId, uncUserId: s.userId, bot: false } },
        payload: { reply: "Hello" },
      }),
    ).toMatchObject({
      decision: "followup",
      reason: null,
      targetTaskId: s.taskId,
      renderedIntent: { message: { text: "Reply: Hello" } },
    });
    expect(await tableCounts()).toEqual(counts);
    await installLegacyTaskStatusPreset(db, s.taskId, "completed");
    counts = await tableCounts();
    expect(
      await caller.testMatch({
        loopId: created.id,
        sample: { actor: { providerUserId: s.userId, uncUserId: s.userId, bot: false } },
        payload: { reply: "Hello" },
      }),
    ).toMatchObject({
      decision: "followup",
      reason: null,
      targetTaskId: s.taskId,
      renderedIntent: { message: { text: "Reply: Hello" } },
    });
    expect(await tableCounts()).toEqual(counts);
    type.resolveFollowUpOwner = () => Promise.resolve(null);
    expect(
      await caller.testMatch({
        loopId: created.id,
        sample: { actor: { providerUserId: s.userId, uncUserId: s.userId, bot: false } },
        payload: { reply: "Hello" },
      }),
    ).toMatchObject({
      decision: "ignored",
      reason: "no_match",
      targetTaskId: null,
      renderedIntent: null,
    });
    expect(await tableCounts()).toEqual(counts);
    const { projectId, ...publish } = base;
    expect(projectId).toBe(s.projectId);
    await caller.publish({
      ...publish,
      loopId: created.id,
      trigger: { ...trigger, conditions: [{ path: "payload.reply", op: "eq", value: "Match" }] },
    });
    const afterPublish = await tableCounts();
    expect(
      await caller.testMatch({
        loopId: created.id,
        sample: { actor: { providerUserId: s.userId, uncUserId: s.userId, bot: false } },
        payload: { reply: "Other" },
      }),
    ).toMatchObject({
      decision: "ignored",
      conditionResults: [{ matched: false }],
      renderedIntent: null,
    });
    expect(await tableCounts()).toEqual(afterPublish);
  });

  it("uses both local authority kinds for create, publish and testMatch, rejecting foreign bindings", async () => {
    const other = await scaffoldTask(db);
    const foreignQueue = await seedRuntime(other);
    const foreignKey = await seedKey(other, foreignQueue);
    const localProject = randomUUID();
    await db.insert(projects).values({
      id: localProject,
      accountId: s.accountId,
      slug: localProject,
    });
    const localSubject = { ...s, projectId: localProject };
    const localQueue = await seedRuntime(localSubject);
    const localKey = await seedKey(localSubject, localQueue);
    const root = await caller.create(definition());
    await db
      .update(projectSubscriptions)
      .set({ scheduleGeneration: 1 })
      .where(eq(projectSubscriptions.id, root.subscriptionId));
    const localSchedule = randomUUID();
    const foreignSchedule = randomUUID();
    const heads = [
      { id: localSchedule, projectId: localProject, accountId: s.accountId, createdBy: s.userId },
      {
        id: foreignSchedule,
        projectId: other.projectId,
        accountId: other.accountId,
        createdBy: other.userId,
      },
    ];
    for (const head of heads) {
      await db.insert(projectLoops).values({ ...head, name: "Schedule", action: "create" });
      await db.insert(projectSubscriptions).values({
        ...head,
        loopId: head.id,
        provider: "fixture",
        eventTypes: ["schedule"],
        authorityKind: "fixture_schedule",
        authorityConfig: { id: head.id },
        connectionKey: head.id,
        payloadSchemas: { schedule: { type: "object" } },
        scheduleGeneration: 1,
      });
    }
    for (const test of [
      { type: "fresh", valid: apiKeyId, invalid: [foreignKey, localKey] },
      { type: "schedule", valid: root.subscriptionId, invalid: [foreignSchedule, localSchedule] },
    ]) {
      const base = {
        ...definition(),
        trigger: {
          ...definition().trigger,
          eventTypes: [test.type],
          authorityConfig: { id: test.valid },
        },
      };
      const created = await caller.create(base);
      const { projectId, ...publish } = base;
      expect(projectId).toBe(s.projectId);
      await caller.publish({ ...publish, loopId: created.id });
      await caller.setConnectionDefaultProject({
        provider: "fixture",
        connectionKey: test.valid,
        projectId: s.projectId,
      });
      const before = await tableCounts();
      expect(await caller.testMatch({ loopId: created.id, payload: {} })).toMatchObject({
        decision: "created",
        runAsUserId: s.userId,
        check: { status: "allowed", reason: null },
      });
      expect(await tableCounts()).toEqual(before);
      for (const id of test.invalid) {
        const trigger = { ...base.trigger, authorityConfig: { id } };
        await expect(caller.create({ ...base, trigger })).rejects.toMatchObject({
          code: "BAD_REQUEST",
        });
        await expect(
          caller.publish({ ...publish, loopId: created.id, trigger }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await db
          .update(projectSubscriptions)
          .set({ authorityConfig: { id } })
          .where(eq(projectSubscriptions.id, created.subscriptionId));
        await expect(
          caller.publish({ ...publish, loopId: created.id, trigger }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(await caller.testMatch({ loopId: created.id, payload: {} })).toMatchObject({
          decision: "refused",
          check: { status: "refused", reason: "connection_unbound" },
        });
      }
    }
  });

  it("refuses publishing an installation from a different trigger provider", async () => {
    const slack = await seedSlackIntegration(db, s);
    const githubId = randomUUID();
    await db.insert(accountIntegrations).values({
      id: githubId,
      accountId: s.accountId,
      provider: "github_app",
      displayName: "GitHub",
      externalId: "42",
      config: {
        targetLogin: "fixture",
        targetType: "Organization",
        repositorySelection: "all",
        boundByUserId: s.userId,
        suspendedAt: null,
        coverageSyncedAt: null,
      },
      coverage: [],
      createdBy: s.userId,
    });
    await db.insert(projectIntegrations).values({
      id: randomUUID(),
      accountIntegrationId: githubId,
      accountId: s.accountId,
      projectId: s.projectId,
      workflowId: s.workflowId,
      runtimeId,
      createdBy: s.userId,
    });
    for (const id of ["slack", "github"] as const) {
      if (!listIntegrationProviders().some((provider) => provider.id === id))
        registerIntegrationProvider({
          id,
          source: id,
          eventTypes: { fresh: required(getIntegrationProvider("mcp").eventTypes.fresh) },
        });
    }
    const slackProvider = getIntegrationProvider("slack");
    const existingFresh = Object.getOwnPropertyDescriptor(slackProvider.eventTypes, "fresh");
    slackProvider.eventTypes.fresh = required(getIntegrationProvider("mcp").eventTypes.fresh);
    const githubProvider = getIntegrationProvider("github");
    const existingGithubFresh = Object.getOwnPropertyDescriptor(githubProvider.eventTypes, "fresh");
    githubProvider.eventTypes.fresh = required(getIntegrationProvider("mcp").eventTypes.fresh);
    try {
      const options = await caller.listConnections({
        projectId: s.projectId,
        authorityKind: "installation",
      });
      expect(options.map((option) => option.provider).sort()).toEqual(["github_app", "slack"]);
      const trigger = {
        provider: "slack",
        eventTypes: ["fresh"],
        authorityConfig: { connectionId: githubId },
      };
      await expect(caller.create({ ...definition(), trigger })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "connection_provider_mismatch",
      });
      const created = await caller.create({
        ...definition(),
        trigger: { ...trigger, authorityConfig: { connectionId: slack.integration.id } },
      });
      await expect(caller.publish({ ...revision(created.id), trigger })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "connection_provider_mismatch",
      });
      expect((await caller.get({ loopId: created.id })).subscription).toMatchObject({
        provider: "slack",
        connectionKey: slack.integration.id,
      });
      await caller.publish({
        ...revision(created.id),
        trigger: { ...trigger, authorityConfig: { connectionId: slack.integration.id } },
      });
      expect((await caller.get({ loopId: created.id })).subscription).toMatchObject({
        provider: "slack",
        connectionKey: slack.integration.id,
      });
      const github = await caller.create({
        ...definition(),
        trigger: { ...trigger, provider: "github" },
      });
      expect((await caller.get({ loopId: github.id })).subscription).toMatchObject({
        provider: "github",
        connectionKey: githubId,
      });
    } finally {
      if (existingFresh) Object.defineProperty(slackProvider.eventTypes, "fresh", existingFresh);
      else delete slackProvider.eventTypes.fresh;
      if (existingGithubFresh)
        Object.defineProperty(githubProvider.eventTypes, "fresh", existingGithubFresh);
      else delete githubProvider.eventTypes.fresh;
    }
  });

  it("validates installation account ownership and selected-project grants", async () => {
    const other = await scaffoldTask(db);
    const id = randomUUID();
    await db.insert(accountIntegrations).values({
      id,
      accountId: s.accountId,
      provider: "mcp",
      mcpTransport: "http",
      alias: "fixture",
      displayName: "Fixture",
      url: "https://fixture.invalid",
      authType: "none",
      createdBy: s.userId,
      accessMode: "selected_projects",
    });
    const base = {
      ...definition(),
      trigger: { provider: "mcp", eventTypes: ["fresh"], authorityConfig: { connectionId: id } },
    };
    await expect(caller.create(base)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "connection_unbound",
    });
    await db
      .insert(accountIntegrationProjects)
      .values({ accountIntegrationId: id, accountId: s.accountId, projectId: s.projectId });
    await db.insert(projectIntegrations).values({
      id: randomUUID(),
      accountIntegrationId: id,
      accountId: s.accountId,
      projectId: s.projectId,
      workflowId: s.workflowId,
      runtimeId,
      createdBy: s.userId,
    });
    for (const state of ["unsupported", "disabled", "binding_disabled", "unbound"] as const) {
      const excludedId = randomUUID();
      await db.insert(accountIntegrations).values({
        id: excludedId,
        accountId: s.accountId,
        provider: state === "unsupported" ? "gitlab_instance" : "mcp",
        ...(state === "unsupported"
          ? {
              externalId: "https://gitlab.fixture.invalid",
              config: { applicationId: "fixture", clientSecretCiphertext: "as1.fixture" },
            }
          : {
              mcpTransport: "http" as const,
              alias: state,
              url: "https://fixture.invalid",
              authType: "none" as const,
            }),
        displayName: state,
        createdBy: s.userId,
        disabledAt: state === "disabled" ? new Date() : null,
        disabledReason: state === "disabled" ? "disconnected" : null,
      });
      if (state !== "unbound")
        await db.insert(projectIntegrations).values({
          id: randomUUID(),
          accountIntegrationId: excludedId,
          accountId: s.accountId,
          projectId: s.projectId,
          workflowId: s.workflowId,
          runtimeId,
          createdBy: s.userId,
          disabledAt: state === "binding_disabled" ? new Date() : null,
          disabledReason: state === "binding_disabled" ? "disconnected" : null,
        });
    }
    expect(
      await caller.listConnections({ projectId: s.projectId, authorityKind: "installation" }),
    ).toEqual([
      {
        key: id,
        label: "Fixture",
        provider: "mcp",
        authorityConfig: { connectionId: id },
        eventAvailability: {
          fresh: { state: "available", reasonCode: null, message: null, checkedAt: null },
        },
      },
    ]);
    const created = await caller.create(base);
    const { projectId, ...publish } = base;
    expect(projectId).toBe(s.projectId);
    await caller.publish({ ...publish, loopId: created.id });
    const foreignId = randomUUID();
    await db.insert(accountIntegrations).values({
      id: foreignId,
      accountId: other.accountId,
      provider: "mcp",
      mcpTransport: "http",
      alias: "foreign",
      displayName: "Foreign",
      url: "https://foreign.invalid",
      authType: "none",
      createdBy: other.userId,
    });
    base.trigger.authorityConfig.connectionId = foreignId;
    await expect(caller.create(base)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "connection_foreign_account",
    });
    await expect(caller.publish({ ...publish, loopId: created.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "connection_foreign_account",
    });
  });

  it("refcounts routing keys across loops, releases keys on changes/deletes, and refuses foreign owners", async () => {
    const input = { ...definition(), trigger: { ...definition().trigger, routingKey: "shared" } };
    const first = await caller.create(input);
    const second = await caller.create(input);
    expect(await db.select().from(projectRoutingKeys)).toHaveLength(1);
    await caller.delete({ loopId: first.id });
    expect(await db.select().from(projectRoutingKeys)).toHaveLength(1);
    await caller.publish({
      ...revision(second.id),
      trigger: { ...definition().trigger, routingKey: "changed" },
    });
    expect(await db.select().from(projectRoutingKeys)).toMatchObject([{ routingKey: "changed" }]);
    const anotherProject = randomUUID();
    await db.insert(projects).values({
      id: anotherProject,
      accountId: s.accountId,
      slug: anotherProject,
    });
    await db.insert(projectRoutingKeys).values({
      accountId: s.accountId,
      projectId: anotherProject,
      provider: "fixture",
      connectionKey: apiKeyId,
      routingKey: "foreign-owned",
    });
    await expect(
      caller.create({ ...input, trigger: { ...input.trigger, routingKey: "foreign-owned" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await caller.setEnabled({ loopId: second.id, enabled: false });
    expect(
      await db
        .select()
        .from(projectRoutingKeys)
        .where(eq(projectRoutingKeys.routingKey, "changed")),
    ).toHaveLength(1);
    await caller.delete({ loopId: second.id });
    expect(
      await db
        .select()
        .from(projectRoutingKeys)
        .where(eq(projectRoutingKeys.routingKey, "changed")),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.loopId, second.id)),
    ).toHaveLength(2);
    await expect(caller.get({ loopId: second.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const system = await caller.create(definition());
    await db.update(projectLoops).set({ deletable: false }).where(eq(projectLoops.id, system.id));
    await expect(caller.delete({ loopId: system.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("serializes different projects claiming the same canonical connection key", async () => {
    const other = await scaffoldTask(db, { accountId: s.accountId, userId: s.userId });
    const otherQueue = await seedRuntime(other);
    const connectionId = randomUUID();
    await db.insert(accountIntegrations).values({
      id: connectionId,
      accountId: s.accountId,
      provider: "mcp",
      mcpTransport: "http",
      alias: "shared-key",
      displayName: "Shared",
      url: "https://shared.invalid",
      authType: "none",
      createdBy: s.userId,
      accessMode: "selected_projects",
    });
    for (const target of [
      { projectId: s.projectId, workflowId: s.workflowId, runtimeId },
      { projectId: other.projectId, workflowId: other.workflowId, runtimeId: otherQueue },
    ]) {
      await db.insert(accountIntegrationProjects).values({
        accountIntegrationId: connectionId,
        accountId: s.accountId,
        projectId: target.projectId,
      });
      await db.insert(projectIntegrations).values({
        ...target,
        id: randomUUID(),
        accountIntegrationId: connectionId,
        accountId: s.accountId,
        createdBy: s.userId,
      });
    }
    const trigger = {
      provider: "mcp",
      eventTypes: ["fresh"],
      routingKey: "one-owner",
      authorityConfig: { connectionId },
    };
    const first = await caller.create({ ...definition(), trigger });
    const second = {
      ...definition(),
      projectId: other.projectId,
      workflowId: other.workflowId,
      runtimeId: otherQueue,
      trigger,
    };
    await expect(caller.create(second)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Routing key belongs to another project",
    });
    expect(await db.select().from(projectRoutingKeys)).toMatchObject([{ projectId: s.projectId }]);
    await caller.delete({ loopId: first.id });
    await caller.create(second);
    expect(await db.select().from(projectRoutingKeys)).toMatchObject([
      { projectId: other.projectId },
    ]);
  });

  it("blocks workflow-kind conversions on immutable loop revisions", async () => {
    const created = await caller.create(definition());
    const next = { isGoalWorkflow: false, isCollabWorkflow: true };
    await caller.setConnectionDefaultProject({
      provider: "fixture",
      connectionKey: apiKeyId,
      projectId: s.projectId,
    });
    await db.transaction(async (tx) => {
      await routingAdmission.prepareInboxAdmissionAccount(tx, s.accountId);
      await admitInboxOccurrence(tx, fixtureOccurrence(s.accountId, apiKeyId));
    });
    const blockers = await workflowKindChangeBlockers(db, s.workflowId, next);
    expect(blockers.loopRevisionCount).toBe(1);
    expect(blockers.queuedDeliveryCount).toBe(1);
    expect(hasWorkflowKindChangeBlockers(blockers)).toBe(true);
    expect(workflowKindChangeBlockedMessage(blockers, next)).toContain("loop revision");
    await caller.delete({ loopId: created.id });
    expect((await workflowKindChangeBlockers(db, s.workflowId, next)).loopRevisionCount).toBe(1);
  });

  it("sets connection defaults without granting access to foreign projects", async () => {
    await caller.setConnectionDefaultProject({
      provider: "fixture",
      connectionKey: apiKeyId,
      projectId: s.projectId,
    });
    expect(await db.select().from(integrationConnectionDefaults)).toMatchObject([
      { defaultProjectId: s.projectId, accountId: s.accountId },
    ]);
    const other = await scaffoldTask(db);
    await expect(
      caller.setConnectionDefaultProject({
        provider: "fixture",
        connectionKey: apiKeyId,
        projectId: other.projectId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.setConnectionDefaultProject({
        accountId: other.accountId,
        provider: "fixture",
        connectionKey: apiKeyId,
        projectId: s.projectId,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("notifies lifecycle snapshots in the publication transaction and rolls back hook failures", async () => {
    const kind = getAuthorityKind("fixture_api_key");
    const originalCreated = Object.getOwnPropertyDescriptor(kind, "onSubscriptionCreated");
    const originalLifecycle = Object.getOwnPropertyDescriptor(kind, "onSubscriptionLifecycle");
    const events: SubscriptionLifecycleNotification[] = [];
    const order: string[] = [];
    let fail = false;
    kind.onSubscriptionCreated = () => {
      order.push("created");
      return Promise.resolve({});
    };
    kind.onSubscriptionLifecycle = async (tx, notification) => {
      order.push(notification.event);
      events.push(notification);
      expect(
        (
          await tx
            .select()
            .from(projectSubscriptions)
            .where(eq(projectSubscriptions.id, notification.after.id))
        )[0]?.enabled,
      ).toBe(notification.after.enabled);
      if (fail) throw new Error("lifecycle hook rejected");
    };
    try {
      const created = await caller.create(definition());
      expect(order).toEqual(["created", "publish"]);
      expect(events[0]).toMatchObject({
        event: "publish",
        before: null,
        after: {
          id: created.subscriptionId,
          accountId: s.accountId,
          projectId: s.projectId,
          provider: "fixture",
          eventTypes: ["fresh"],
          authorityKind: "fixture_api_key",
          connectionKey: apiKeyId,
          config: { id: apiKeyId },
          enabled: true,
          deletedAt: null,
        },
        revisionId: created.revisionId,
      });
      await caller.publish(revision(created.id));
      const nextKey = await seedKey(s, runtimeId);
      await caller.publish({
        ...revision(created.id),
        trigger: { ...revision(created.id).trigger, authorityConfig: { id: nextKey } },
      });
      const connectionChange = events.find((event) => event.event === "connection_change");
      expect(connectionChange).toMatchObject({
        before: { connectionKey: apiKeyId, config: { id: apiKeyId } },
        after: { connectionKey: nextKey, config: { id: nextKey } },
      });
      await caller.setEnabled({ loopId: created.id, enabled: false });
      await caller.setEnabled({ loopId: created.id, enabled: false });
      await caller.setEnabled({ loopId: created.id, enabled: true });
      fail = true;
      await expect(caller.setEnabled({ loopId: created.id, enabled: false })).rejects.toThrow(
        "lifecycle hook rejected",
      );
      expect((await caller.get({ loopId: created.id })).enabled).toBe(true);
      expect((await caller.get({ loopId: created.id })).subscription?.enabled).toBe(true);
      fail = false;
      await caller.delete({ loopId: created.id });
      expect(order).toEqual([
        "created",
        "publish",
        "publish",
        "publish",
        "connection_change",
        "disable",
        "enable",
        "disable",
        "delete",
      ]);
      expect(events.at(-1)).toMatchObject({
        event: "delete",
        before: { enabled: true, deletedAt: null },
        after: { enabled: false },
      });
      expect(events.at(-1)?.after.deletedAt).toBeInstanceOf(Date);
    } finally {
      if (originalCreated) Object.defineProperty(kind, "onSubscriptionCreated", originalCreated);
      else delete kind.onSubscriptionCreated;
      if (originalLifecycle)
        Object.defineProperty(kind, "onSubscriptionLifecycle", originalLifecycle);
      else delete kind.onSubscriptionLifecycle;
    }
  });

  it("invalidates an admitted schedule tick across a real disable-enable and accepts a fresh tick", async () => {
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
    runtimeId = runtime.runtimeId;
    const root = await caller.create(definition());
    await db
      .update(projectSubscriptions)
      .set({ scheduleGeneration: 1 })
      .where(eq(projectSubscriptions.id, root.subscriptionId));
    const scheduled = await caller.create({
      ...definition(),
      trigger: {
        ...definition().trigger,
        eventTypes: ["schedule"],
        authorityConfig: { id: root.subscriptionId },
      },
    });
    await caller.setConnectionDefaultProject({
      provider: "fixture",
      connectionKey: root.subscriptionId,
      projectId: s.projectId,
    });
    const tick = () => {
      const occurrence = fixtureOccurrence(s.accountId, root.subscriptionId);
      occurrence.envelope.type = "schedule";
      return occurrence;
    };
    const admitted = await db.transaction((tx) => admitInboxOccurrence(tx, tick()));
    await caller.setEnabled({ loopId: scheduled.id, enabled: false });
    await caller.setEnabled({ loopId: scheduled.id, enabled: true });
    await processIntegrationDelivery(db, required(admitted.deliveryId));
    expect(
      (
        await db
          .select()
          .from(integrationReceipts)
          .where(eq(integrationReceipts.id, admitted.receiptId))
      )[0],
    ).toMatchObject({ decision: "refused", reason: "schedule_generation_stale", taskId: null });
    const fresh = await admitAndProcessNow(tick(), db);
    expect(fresh, JSON.stringify(fresh)).toMatchObject({ decision: "created", reason: null });
  });

  it("redacts credentials, rotates only through kinds and keeps disabled endpoints live", async () => {
    const base = {
      ...definition(),
      trigger: {
        provider: "webhook",
        eventTypes: ["request"],
        samplePayload: { message: "Hello" },
        authorityConfig: { authMode: "static_header", authHeaderName: "X-Secret" },
      },
    };
    const created = await caller.create(base);
    expect(created.revealOnce).toBeDefined();
    const stored = (
      await db
        .select()
        .from(projectSubscriptions)
        .where(eq(projectSubscriptions.id, created.subscriptionId))
    )[0];
    if (!stored) throw new Error("Missing subscription");
    const reloaded = await caller.get({ loopId: created.id });
    expect(reloaded.subscription?.authorityMetadata).toEqual({
      endpointId: stored.endpointId,
      url: webhookEndpointUrl(required(stored.endpointId)),
    });
    expect(
      (await caller.list({ projectId: s.projectId }))[0]?.subscription?.authorityMetadata,
    ).toEqual(reloaded.subscription?.authorityMetadata);
    const publicResult = JSON.stringify(reloaded);
    expect(publicResult).not.toContain("secretCiphertext");
    expect(publicResult).not.toContain(stored.secretCiphertext);
    expect(JSON.stringify(await caller.list({ projectId: s.projectId }))).not.toContain(
      "secretRevision",
    );
    const rotated = await caller.rotateCredentials({ loopId: created.id });
    expect(rotated.revealOnce).toBeDefined();
    const after = (
      await db
        .select()
        .from(projectSubscriptions)
        .where(eq(projectSubscriptions.id, created.subscriptionId))
    )[0];
    if (!after) throw new Error("Missing rotated subscription");
    expect(after.endpointId).not.toBe(stored.endpointId);
    expect(after.secretRevision).toBe(stored.secretRevision + 1);
    expect(after.connectionKey).toBe(stored.connectionKey);
    const metadata = (await caller.get({ loopId: created.id })).subscription?.authorityMetadata;
    expect(metadata).toEqual({
      endpointId: after.endpointId,
      url: webhookEndpointUrl(required(after.endpointId)),
    });
    expect(JSON.stringify(await caller.list({ projectId: s.projectId }))).not.toContain(
      stored.endpointId,
    );
    const foreign = await scaffoldTask(db);
    await expect(
      loopRouter
        .createCaller(context(db, foreign.userId, foreign.accountId))
        .get({ loopId: created.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await caller.setEnabled({ loopId: created.id, enabled: false });
    expect(
      (
        await db
          .select()
          .from(projectSubscriptions)
          .where(eq(projectSubscriptions.id, created.subscriptionId))
      )[0],
    ).toMatchObject({ enabled: false, endpointId: after.endpointId });
    expect((await caller.get({ loopId: created.id })).subscription?.authorityMetadata).toEqual(
      metadata,
    );
    expect(
      (await caller.list({ projectId: s.projectId }))[0]?.subscription?.authorityMetadata,
    ).toEqual(metadata);
    const local = await caller.create(definition());
    await expect(caller.rotateCredentials({ loopId: local.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      caller.create({
        ...base,
        trigger: {
          ...base.trigger,
          authorityConfig: {
            ...base.trigger.authorityConfig,
            occurrenceIdSource: { kind: "template", value: "{payload.missing}" },
          },
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("lists only the loop's deliveries from the last thirty days with stable pagination", async () => {
    const created = await caller.create(definition());
    const other = await caller.create(definition());
    for (let i = 0; i < 54; i++) {
      const [receipt] = await db
        .insert(integrationReceipts)
        .values({
          accountId: s.accountId,
          provider: "fixture",
          connectionKey: apiKeyId,
          occurrenceId: randomUUID(),
          payloadHash: "0".repeat(64),
        })
        .returning();
      const actor = { providerUserId: "fixture", isBot: false, machine: true };
      const [inbox] = await db
        .insert(integrationInbox)
        .values({
          accountId: s.accountId,
          provider: "fixture",
          connectionKey: apiKeyId,
          occurrenceId: required(receipt).occurrenceId,
          payloadHash: required(receipt).payloadHash,
          eventClass: "fresh",
          eventType: "fresh",
          actor,
          envelope: {
            provider: "fixture",
            type: "fresh",
            actor,
            subject: {},
            receivedAt: new Date().toISOString(),
          },
          payload: {
            message: "Visible",
            nested: [{ secret: "sensitive", headers: { custom: "hidden" } }],
          },
          accessTarget: { kind: "fixture_api_key", frozen: {} },
          receivedAt: new Date(),
        })
        .returning();
      await db.insert(integrationInboxDeliveries).values({
        inboxId: required(inbox).id,
        accountId: s.accountId,
        receiptId: required(receipt).id,
        selectedLoopId: i === 52 ? other.id : created.id,
        selectedRevisionId: created.revisionId,
        decision: i === 51 ? "refused" : "created",
        admittedAt:
          i === 53 ? new Date(Date.now() - 31 * 86400000) : new Date(Date.now() + i * 1000),
        status: "settled",
      });
    }
    const first = await caller.listEvents({ loopId: created.id, direction: "forward" });
    expect(await caller.listEvents({ loopId: created.id })).toEqual(first);
    await expect(
      caller.listEvents({ loopId: created.id, ...{ unknownKey: true } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(first.events).toHaveLength(50);
    expect(first.events[0]?.inbox).toMatchObject({
      provider: "fixture",
      type: "fresh",
      payload: { message: "Visible", nested: [{ secret: "[redacted]", headers: "[redacted]" }] },
    });
    const fresh = required(getIntegrationProvider("fixture").eventTypes.fresh);
    fresh.publicPayload = () => ({
      summary: "Public override",
      Signature: "must not appear",
      headers: { auth: "must not appear" },
    });
    try {
      const projected = await caller.listEvents({ loopId: created.id });
      expect(projected.events[0]?.inbox.payload).toEqual({
        summary: "Public override",
        Signature: "[redacted]",
        headers: "[redacted]",
      });
      expect(JSON.stringify(projected)).not.toContain("must not appear");
      fresh.publicPayload = () => null;
      expect((await caller.listEvents({ loopId: created.id })).events[0]?.inbox.payload).toBeNull();
    } finally {
      delete fresh.publicPayload;
    }

    expect(first.cursor).not.toBeNull();
    const candidateOnly = required(first.events.find((row) => row.decision === "created"));
    await db
      .update(integrationInboxDeliveries)
      .set({
        decision: "ignored",
        reason: "no_match",
        candidates: [
          {
            subscriptionId: created.subscriptionId,
            projectId: s.projectId,
            loopId: created.id,
            revisionId: created.revisionId,
            action: "create",
            priority: 0,
            enabled: true,
          },
        ],
        selectedLoopId: null,
      })
      .where(eq(integrationInboxDeliveries.id, candidateOnly.id));
    expect((await caller.listEvents({ loopId: created.id })).events.map((row) => row.id)).toContain(
      candidateOnly.id,
    );
    expect(
      (await caller.listEvents({ loopId: created.id, decision: "ignored" })).events.map(
        (row) => row.id,
      ),
    ).toContain(candidateOnly.id);
    // SQL containment reads raw persisted JSON, not the JSONB read decoder.
    const historicalCandidates = JSON.stringify([
      {
        subscriptionId: created.subscriptionId,
        projectId: s.projectId,
        templateId: created.id,
        revisionId: created.revisionId,
        action: "create",
        priority: 0,
        enabled: true,
      },
    ]);
    await db.execute(sql`UPDATE integration_inbox_deliveries
      SET candidates = ${historicalCandidates}::jsonb WHERE id = ${candidateOnly.id}`);
    expect(
      (await caller.listEvents({ loopId: created.id, decision: "ignored" })).events.map(
        (row) => row.id,
      ),
    ).toContain(candidateOnly.id);
    const preserved = await db.execute<{
      candidates: string;
    }>(sql`SELECT candidates::text AS candidates
      FROM integration_inbox_deliveries WHERE id = ${candidateOnly.id}`);
    expect(JSON.parse(required(preserved.rows[0]).candidates)).toEqual(
      JSON.parse(historicalCandidates),
    );
    const { initialDecisionGroup, DEFAULT_DECISION_GROUP_POLICY } =
      await import("@/server/integrations/routing/decision-group-state");
    const originalOutcome = {
      kind: "new",
      taskId: s.taskId,
      templateId: created.id,
      revisionId: created.revisionId,
      subscriptionId: created.subscriptionId,
    };
    const originalState = {
      ...initialDecisionGroup(DEFAULT_DECISION_GROUP_POLICY),
      phase: "selected",
      nextSequence: 2,
      actor: { providerUserId: s.userId, uncUserId: s.userId, isBot: false, machine: false },
      outcome: originalOutcome,
      opaque: { templateId: "provider-value" },
    };
    await db.execute(sql`UPDATE integration_inbox_deliveries
      SET decision_reserved = true, decision_key = 'historical-choice', decision_state = ${JSON.stringify(originalState)}::jsonb WHERE id = ${candidateOnly.id}`);
    const stateRow = required(
      (
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, candidateOnly.id))
      )[0],
    );
    const state = required(stateRow.decisionState);
    expect(state.outcome).toMatchObject({ loopId: created.id });
    expect(state.outcome).not.toHaveProperty("templateId");
    await db
      .update(integrationInboxDeliveries)
      .set({ decisionState: { ...state, drainedThrough: 1 } })
      .where(eq(integrationInboxDeliveries.id, candidateOnly.id));
    const storedState = await db.execute<{ state: string }>(sql`SELECT decision_state::text AS state
      FROM integration_inbox_deliveries WHERE id = ${candidateOnly.id}`);
    expect(JSON.parse(required(storedState.rows[0]).state)).toEqual({
      ...originalState,
      drainedThrough: 1,
    });
    const { runTasklessExpiry } = await import("@/server/scheduler/taskless-expiry");
    const anchor = required(first.events.at(-1));
    const anchorInbox = db
      .select({ id: integrationInboxDeliveries.inboxId })
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, anchor.id));
    await db
      .update(integrationInbox)
      .set({ createdAt: new Date(Date.now() - 24 * 3600_000) })
      .where(inArray(integrationInbox.id, anchorInbox));
    await runTasklessExpiry(db, { tables: ["integration_inbox"] });
    expect(
      await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, anchor.id)),
    ).toEqual([]);
    const next = await caller.listEvents({
      loopId: created.id,
      cursor: required(first.cursor),
    });
    expect(next.events).toHaveLength(2);
    expect(new Set([...first.events, ...next.events].map((row) => row.id)).size).toBe(52);
    expect(
      (await caller.listEvents({ loopId: created.id, decision: "refused" })).events,
    ).toHaveLength(1);
    await expect(
      caller.listEvents({ loopId: created.id, cursor: randomUUID() }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("keeps provider-specific identities and branches out of the router", () => {
    const source = readFileSync("src/server/trpc/routers/loop.ts", "utf8");
    expect(source).not.toMatch(/webhook|installation|fixture_api_key|fixture_schedule/);
  });
});

import { registerFixtureTriggerHeadProvider } from "../helpers/fixture-provider-extensions";

describe("loop code target and base branch contract", () => {
  it("validates and normalizes base branches through the trusted seed publication seam", async () => {
    const before = await tableCounts();
    for (const baseBranch of [
      "   ",
      "a..b",
      "a@{b",
      "a.lock",
      "a\u0001b",
      "a".repeat(257),
      "界".repeat(171),
    ]) {
      await expect(
        db.transaction((tx) =>
          seedProjectLoop(tx, { ...definition(), config: { title: "Seed", baseBranch } }, s.userId),
        ),
      ).rejects.toThrow("invalid_base_branch");
    }
    expect(await tableCounts()).toEqual(before);
    for (const baseBranch of [
      "  feature/nested  ",
      "feature/日本語",
      "release+2026",
      "@",
      "-release",
      null,
    ]) {
      const created = await db.transaction((tx) =>
        seedProjectLoop(tx, { ...definition(), config: { title: "Seed", baseBranch } }, s.userId),
      );
      const seeded = await caller.get({ loopId: created.id });
      expect(seeded.revision?.config).toMatchObject({ baseBranch: baseBranch?.trim() ?? null });
      expect(seeded.deletable).toBe(false);
    }
  });
  it("rejects undeclared trigger-head support, requires the registration hook, and publishes the fixture type", async () => {
    const fresh = required(getIntegrationProvider("fixture").eventTypes.fresh);
    expect(() => {
      registerIntegrationProvider({
        id: randomUUID(),
        source: "github",
        eventTypes: { head: { ...fresh, type: "head", supportsWorkOnTriggerHead: true } },
      });
    }).toThrow("lacks code target preparation");
    await expect(
      caller.create({ ...definition(), config: { title: "Head", workOn: "trigger_pr_head" } }),
    ).rejects.toThrow("Trigger-head work is unsupported");
    registerFixtureTriggerHeadProvider();
    const created = await caller.create({
      ...definition(),
      trigger: {
        provider: "fixture-trigger-head",
        eventTypes: ["head"],
        authorityConfig: { id: apiKeyId },
      },
      config: { title: "Head", product: "code", workOn: "trigger_pr_head" },
    });
    expect((await caller.get({ loopId: created.id })).revision?.config).toMatchObject({
      workOn: "trigger_pr_head",
    });
  });
  it("refuses invalid base branches on create and publish without writing revisions", async () => {
    const created = await caller.create(definition());
    const before = await tableCounts();
    for (const baseBranch of [
      "   ",
      "a..b",
      "a@{b",
      "a.lock",
      "a/.hidden",
      "/main",
      "main/",
      "main.",
      "a//b",
      "a b",
      "a~b",
      "a^b",
      "a:b",
      "a?b",
      "a*b",
      "a[b",
      "a\\b",
      "a\u0001b",
      "a\u007fb",
      "a".repeat(257),
      "界".repeat(171),
    ]) {
      await expect(
        caller.create({ ...definition(), config: { title: "Invalid", baseBranch } }),
      ).rejects.toThrow("invalid_base_branch");
      await expect(
        caller.publish({ ...revision(created.id), config: { title: "Invalid", baseBranch } }),
      ).rejects.toThrow("invalid_base_branch");
    }
    expect(await tableCounts()).toEqual(before);
  });
  it("stores trimmed nested, Unicode and wire-valid punctuation branch names and keeps null as default", async () => {
    const created = await caller.create({
      ...definition(),
      config: { title: "Branch", baseBranch: "  feature/nested  " },
    });
    expect((await caller.get({ loopId: created.id })).revision?.config).toMatchObject({
      baseBranch: "feature/nested",
    });
    for (const baseBranch of [
      "release+2026",
      "-release",
      "@",
      "feature/日本語",
      "a".repeat(256),
      "界".repeat(170),
      null,
    ]) {
      await caller.publish({ ...revision(created.id), config: { title: "Branch", baseBranch } });
      expect((await caller.get({ loopId: created.id })).revision?.config).toMatchObject({
        baseBranch,
      });
    }
  });
});

it.each([
  { attachAsChannel: true, privateStart: false },
  { attachAsChannel: false, privateStart: false },
  { attachAsChannel: true, privateStart: true },
])(
  "checks persisted channel compatibility only when attaching=$attachAsChannel, private start=$privateStart",
  async ({ attachAsChannel, privateStart }) => {
    const conversationKey = "destination-owner-changed";
    const base = definition();
    const created = await caller.create({
      projectId: s.projectId,
      name: "Resolver",
      action: "follow_up",
      runAsUserId: s.userId,
      trigger: base.trigger,
      config: {
        messages: Object.fromEntries(base.trigger.eventTypes.map((type) => [type, "Follow up"])),
        channelReplies: "Follow up",
        ownerResolver: "task",
        attachAsChannel: true,
      },
    });
    setFixtureChannelDestination(apiKeyId, conversationKey, {
      ...(privateStart
        ? { privacy: "private" as const, ownerUserId: s.userId }
        : { privacy: "public" as const, ownerUserId: null }),
      accessRevision: 1,
      bindingRevision: 1,
    });
    const payload = { taskId: s.taskId };
    const sample = { conversationKey };
    // The simulation cannot disclose a channel-backed target before its
    // channel exists. Live routing can materialize the binding.
    await expect(caller.testMatch({ loopId: created.id, payload, sample })).resolves.toMatchObject({
      targetTaskId: null,
      renderedIntent: null,
    });
    const first = await admitPreviewSample(created.id, payload, sample);
    expect(first).toMatchObject({ decision: "followup", taskId: s.taskId });
    expect(await db.select().from(taskChannels)).toMatchObject([
      { privacy: privateStart ? "private" : "public" },
    ]);
    const { users } = await import("@/server/db/schema");
    const changedOwner = randomUUID();
    await db
      .insert(users)
      .values({ id: changedOwner, name: "Owner", email: `${changedOwner}@example.test` });
    setFixtureChannelDestination(apiKeyId, conversationKey, {
      privacy: "private",
      ownerUserId: privateStart ? changedOwner : s.userId,
      accessRevision: 2,
      bindingRevision: 1,
    });
    if (!attachAsChannel)
      await caller.publish({
        loopId: created.id,
        name: "Resolver",
        trigger: base.trigger,
        action: "follow_up",
        runAsUserId: s.userId,
        config: {
          messages: Object.fromEntries(base.trigger.eventTypes.map((type) => [type, "Follow up"])),
          channelReplies: "Follow up",
          ownerResolver: "task",
          attachAsChannel: false,
        },
      });
    const next = await previewAndLive(created.id, { taskId: s.taskId }, { conversationKey });
    expect(next.match).toMatchObject(
      attachAsChannel
        ? { decision: "refused", reason: "channel_destination_changed" }
        : { decision: "followup", reason: null },
    );
  },
);

it("previews winning content of an edit that arrived before original", async () => {
  const base = definition();
  const created = await caller.create({
    ...base,
    trigger: {
      ...base.trigger,
      eventTypes: ["sample"],
      samplePayload: { message: "Match" },
      conditions: [{ path: "payload.message", op: "eq", value: "Match" }],
    },
  });
  const mutation = fixtureOccurrence(s.accountId, apiKeyId, {
    subjectKey: "edited-before-original",
    subjectRevision: "1",
    eventClass: "input_mutation",
    payload: { message: "Changed" },
  });
  mutation.envelope.type = "edit";
  expect(await admitAndProcessNow(mutation, db)).toMatchObject({
    decision: "followup",
    reason: "staged_awaiting_original",
  });
  await previewAndLive(created.id, { message: "Match" }, { subjectKey: "edited-before-original" });
});

it("renders the effective staged payload and drops an ineligible staged sender", async () => {
  const { users } = await import("@/server/db/schema");
  const editor = randomUUID();
  await db.insert(users).values({ id: editor, name: "Editor", email: `${editor}@example.test` });
  await db.insert(members).values({
    id: randomUUID(),
    organizationId: s.accountId,
    userId: editor,
    role: "member",
    createdAt: new Date(),
  });
  const created = await caller.create({
    ...definition(),
    config: { title: "Task {payload.message}" },
    trigger: {
      ...definition().trigger,
      eventTypes: ["sample"],
      samplePayload: { message: "Original" },
    },
  });
  for (const eligible of [true, false]) {
    const subjectKey = `editor-eligible-${eligible}`;
    const mutation = fixtureOccurrence(s.accountId, apiKeyId, {
      subjectKey,
      subjectRevision: "1",
      eventClass: "input_mutation",
      payload: { message: "Edited" },
    });
    mutation.envelope = {
      ...mutation.envelope,
      type: "edit",
      actor: {
        providerUserId: "editor",
        uncUserId: editor,
        machine: false,
        isBot: false,
      },
    };
    expect(await admitAndProcessNow(mutation, db)).toMatchObject({
      decision: "followup",
      reason: "staged_awaiting_original",
    });
    if (!eligible) await db.delete(members).where(eq(members.userId, editor));
    const result = await previewAndLive(created.id, { message: "Original" }, { subjectKey });
    expect(result.match).toMatchObject({
      decision: "created",
      renderedIntent: { title: { text: eligible ? "Task Edited" : "Task Original" } },
    });
    const [task] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, required(result.actual.taskId)));
    expect(task?.title).toBe(eligible ? "Task Edited" : "Task Original");
    expect(task?.slug).toBe(eligible ? "task-edited" : "task-original");
  }
});

it.each([
  [
    "a long title",
    "Investigate invoice synchronization please",
    "",
    "investigate-invoice-synchroniza",
  ],
  ["the brief for an unsluggable title", "42 — !!", "Fix the login flow", "fix-the-login-flow"],
  ["the brief for an empty title", "", "Fix the login flow", "fix-the-login-flow"],
  ["the generic fallback", "", "", "task"],
])("derives a created task slug from %s", async (_case, title, brief, slug) => {
  const created = await caller.create({
    ...definition(),
    config: { title: "{payload.title}", brief: "{payload.brief}" },
    trigger: {
      ...definition().trigger,
      eventTypes: ["sample"],
      samplePayload: { title: "Title", brief: "Brief" },
    },
  });
  const actual = await admitPreviewSample(created.id, { title, brief });
  expect(actual.decision).toBe("created");
  const [task] = await db
    .select()
    .from(tasks)
    .where(eq(tasks.id, required(actual.taskId)));
  expect(task?.slug).toBe(slug);
});

it("discards a staged dm-origin non-owner before routing the original", async () => {
  const { users } = await import("@/server/db/schema");
  const editor = randomUUID();
  await db.insert(users).values({ id: editor, name: "Editor", email: `${editor}@example.test` });
  await db.insert(members).values({
    id: randomUUID(),
    organizationId: s.accountId,
    userId: editor,
    role: "member",
    createdAt: new Date(),
  });
  const created = await caller.create({
    ...definition(),
    config: { title: "Task {payload.message}" },
    trigger: {
      ...definition().trigger,
      eventTypes: ["sample"],
      samplePayload: { message: "Original" },
    },
  });
  const subjectKey = "private-editor";
  const conversationKey = "private-editor-origin";
  setFixtureChannelDestination(apiKeyId, conversationKey, {
    privacy: "private",
    ownerUserId: s.userId,
    accessRevision: 1,
    bindingRevision: 1,
  });
  const mutation = fixtureOccurrence(s.accountId, apiKeyId, {
    subjectKey,
    conversationKey,
    subjectRevision: "1",
    eventClass: "input_mutation",
    payload: { message: "Edited" },
  });
  mutation.envelope = {
    ...mutation.envelope,
    type: "edit",
    actor: {
      providerUserId: "editor",
      uncUserId: editor,
      machine: false,
      isBot: false,
    },
  };
  expect(await admitAndProcessNow(mutation, db)).toMatchObject({
    reason: "staged_awaiting_original",
  });
  const result = await previewAndLive(
    created.id,
    { message: "Original" },
    { subjectKey, conversationKey },
  );
  expect(result.match).toMatchObject({
    decision: "created",
    renderedIntent: { title: { text: "Task Original" } },
  });
});

it("qualifies staged-sender permission evidence without provider I/O in preview", async () => {
  registerDecisionFixtureProvider();
  const provider = getIntegrationProvider("fixture-decisions");
  provider.eventTypes.sample = { ...required(getIntegrationProvider("fixture").eventTypes.sample) };
  provider.eventTypes.edit = { ...required(getIntegrationProvider("fixture").eventTypes.edit) };
  await caller.setConnectionDefaultProject({
    provider: provider.id,
    connectionKey: apiKeyId,
    projectId: s.projectId,
  });
  const created = await caller.create({
    ...definition(),
    trigger: {
      ...definition().trigger,
      provider: provider.id,
      eventTypes: ["sample"],
      samplePayload: { message: "Original" },
    },
    config: { title: "Task {payload.message}" },
  });
  const subjectKey = "witness-editor";
  const mutation = fixtureOccurrence(s.accountId, apiKeyId, {
    provider: provider.id,
    subjectKey,
    subjectRevision: "1",
    eventClass: "input_mutation",
    payload: { message: "Edited" },
  });
  mutation.envelope = {
    ...mutation.envelope,
    provider: provider.id,
    type: "edit",
    actor: {
      providerUserId: "editor",
      uncUserId: s.userId,
      machine: false,
      isBot: false,
    },
  };
  expect(await admitAndProcessNow(mutation, db)).toMatchObject({
    reason: "staged_awaiting_original",
  });
  const witness = vi.spyOn(provider, "permissionWitness");
  const revalidate = vi.spyOn(provider, "revalidatePermission");
  try {
    const before = await tableCounts();
    const match = await caller.testMatch({
      loopId: created.id,
      payload: { message: "Original" },
      sample: { subjectKey },
    });
    expect(match).toMatchObject({
      decision: "created",
      pending: ["permission_witness"],
      renderedIntent: { title: { text: "Task Edited" } },
    });
    expect(witness).not.toHaveBeenCalled();
    expect(revalidate).not.toHaveBeenCalled();
    expect(await tableCounts()).toEqual(before);
    expect(
      (await previewAndLive(created.id, { message: "Original" }, { subjectKey })).actual,
    ).toMatchObject({ decision: "created" });
  } finally {
    witness.mockRestore();
    revalidate.mockRestore();
  }
});

it("checks registered event class before loop preview like admission", async () => {
  const created = await caller.create(definition());
  const sample = { eventClass: "input_mutation" as const };
  expect(await caller.testMatch({ loopId: created.id, payload: {}, sample })).toMatchObject({
    decision: "refused",
    reason: "unsupported_class",
  });
  const [head] = await db.select().from(projectLoops).where(eq(projectLoops.id, created.id));
  const [subscription] = await db
    .select()
    .from(projectSubscriptions)
    .where(eq(projectSubscriptions.loopId, created.id));
  const { occurrence } = loopPreviewRows(
    required(head),
    required(subscription),
    {},
    s.userId,
    required(head?.currentRevisionId),
    sample,
  );
  await expect(db.transaction((tx) => admitInboxOccurrence(tx, occurrence))).rejects.toThrow(
    "unsupported_class",
  );
});

it.each(["explicit", "edit", "press"])(
  "refuses unrepresentable non-loop preview type %s",
  async (type) => {
    const created = await caller.create({
      ...definition(),
      trigger: { ...definition().trigger, eventTypes: [type] },
    });
    expect(await caller.testMatch({ loopId: created.id, payload: {} })).toMatchObject({
      decision: "refused",
      reason: "preview_unsupported_class",
    });
  },
);

it.each([true, false])(
  "checks a staged tombstone only on a committing route, matches=%s",
  async (matches) => {
    const created = await caller.create({
      ...definition(),
      trigger: {
        ...definition().trigger,
        eventTypes: ["sample"],
        samplePayload: { message: "Match" },
        conditions: [{ path: "payload.message", op: "eq", value: "Match" }],
      },
    });
    const subjectKey = `deleted-before-original-${matches}`;
    const mutation = fixtureOccurrence(s.accountId, apiKeyId, {
      subjectKey,
      subjectRevision: "1",
      eventClass: "input_mutation",
      isDelete: true,
      payload: { message: matches ? "Match" : "Changed" },
    });
    mutation.envelope.type = "edit";
    expect(await admitAndProcessNow(mutation, db)).toMatchObject({
      reason: "staged_awaiting_original",
    });
    const result = await previewAndLive(created.id, { message: "Match" }, { subjectKey });
    expect(result.match).toMatchObject({
      decision: "ignored",
      reason: matches ? "tombstoned" : "payload.message = Changed ≠ Match",
    });
  },
);

it.each(["models_unavailable", "no_runtime_bound"] as const)(
  "keeps permission qualification on a later runtime refusal: %s",
  async (reason) => {
    registerDecisionFixtureProvider();
    const provider = getIntegrationProvider("fixture-decisions");
    await caller.setConnectionDefaultProject({
      provider: provider.id,
      connectionKey: apiKeyId,
      projectId: s.projectId,
    });
    const created = await caller.create({
      ...definition(),
      trigger: { ...definition().trigger, provider: provider.id },
    });
    if (reason === "no_runtime_bound") {
      await db.delete(runtimes).where(eq(runtimes.id, runtimeId));
    } else {
      await db.update(runtimes).set({ availableAdapters: [] }).where(eq(runtimes.id, runtimeId));
    }
    const result = await previewAndLive(
      created.id,
      {},
      {
        actor: { providerUserId: "human", uncUserId: s.userId, bot: false },
      },
    );
    expect(result.match).toMatchObject({
      decision: "refused",
      reason,
      pending: ["permission_witness"],
    });
  },
);

it("never lists ephemeral forge conversations as loop destinations", async () => {
  ensureRoutingProviders();
  expect("listDestinations" in getIntegrationProvider("github")).toBe(false);
  expect("listDestinations" in getIntegrationProvider("gitlab")).toBe(false);
  await db
    .update(projects)
    .set({
      gitProvider: "gitlab",
      repoUrl: "https://gitlab.example/acme/api.git",
      forgeRepoId: "42",
    })
    .where(eq(projects.id, s.projectId));
  await db.insert(artifacts).values({
    id: randomUUID(),
    projectId: s.projectId,
    taskId: s.taskId,
    type: "pr",
    title: "MR",
    refData: {},
    prNumber: 12,
    prUrl: "https://gitlab.example/acme/api/-/merge_requests/12",
  });
  const coordinates = {
    connectionKey: `pat:${s.projectId}`,
    host: "gitlab.example",
    repoId: "42",
    repoPath: "acme/api",
    targetKind: "issue",
    number: 7,
    confidential: false,
  };
  await db.insert(taskChannels).values({
    taskId: s.taskId,
    provider: "gitlab",
    kind: "issue_comment",
    coordinates,
    logicalKey: channelLogicalKey({
      provider: "gitlab",
      kind: "issue_comment",
      destination: coordinates,
      result: false,
      triggerOrigin: false,
    }),
    privacy: "public",
    status: "active",
  });
  const id = randomUUID();
  await db.insert(projectWebhookDestinations).values({
    id,
    accountId: s.accountId,
    projectId: s.projectId,
    name: "Stable webhook",
    url: "https://receiver.example/stable",
  });
  const options = await caller.listDestinations({ projectId: s.projectId });
  expect(options.filter((option) => ["github", "gitlab"].includes(option.provider))).toEqual([]);
  expect(options).toContainEqual({
    provider: "outgoing_webhook",
    kind: "http_webhook",
    label: "Stable webhook",
    destination: { destinationId: id },
  });
});

it("lists fixture and outgoing webhook destinations together without credentials", async () => {
  registerFixtureOutboundProvider();
  const id = randomUUID();
  await db.insert(projectWebhookDestinations).values({
    id,
    accountId: s.accountId,
    projectId: s.projectId,
    name: "Result webhook",
    url: "https://receiver.example/hook",
  });
  await db.insert(projectWebhookDestinations).values([
    {
      accountId: s.accountId,
      projectId: s.projectId,
      name: "Disabled webhook",
      url: "https://receiver.example/disabled",
      enabled: false,
    },
    {
      accountId: s.accountId,
      projectId: s.projectId,
      name: "Deleted webhook",
      url: "https://receiver.example/deleted",
      deletedAt: new Date(),
    },
  ]);
  const options = await caller.listDestinations({ projectId: s.projectId });
  expect(options).toEqual(
    expect.arrayContaining([
      {
        provider: "fixture-outbound",
        kind: "plain",
        label: "Fixture plain",
        destination: { connectionKey: apiKeyId, conversation: "plain" },
      },
      {
        provider: "outgoing_webhook",
        kind: "http_webhook",
        label: "Result webhook",
        destination: { destinationId: id },
      },
    ]),
  );
  expect(options.filter((option) => option.provider === "outgoing_webhook")).toHaveLength(1);
  expect(JSON.stringify(options)).not.toContain("receiver.example");
});

describe("outbound root-required channel revisions", () => {
  it("publishes a root-required destination without inventing a conversation key", async () => {
    const { registerFixtureOutboundProvider } =
      await import("../helpers/fixture-provider-outbound");
    registerFixtureOutboundProvider();
    const channel = {
      provider: "fixture-outbound",
      kind: "root",
      destination: { connectionKey: apiKeyId },
      result: true,
      triggerOrigin: false,
    };
    const created = await caller.create({
      ...definition(),
      config: { title: "Outbound", channels: [channel] },
    });
    const published = await caller.get({ loopId: created.id });
    expect(published.revision?.config).toMatchObject({ action: "create", channels: [channel] });
  });
  it("rejects invalid coordinates and a non-root channel without conversation identity", async () => {
    const { registerFixtureOutboundProvider } =
      await import("../helpers/fixture-provider-outbound");
    registerFixtureOutboundProvider();
    await expect(
      caller.create({
        ...definition(),
        config: {
          title: "Outbound",
          channels: [
            {
              provider: "fixture-outbound",
              kind: "root",
              destination: { connectionKey: 1 },
              result: true,
              triggerOrigin: false,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.create({
        ...definition(),
        config: {
          title: "Outbound",
          channels: [
            {
              provider: "fixture-outbound",
              kind: "plain",
              destination: { connectionKey: apiKeyId },
              result: true,
              triggerOrigin: false,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("loop catalog and source controls", () => {
  it.each(["webhook", "slack"])(
    "publishes %s after switching away from Schedule with Repeats disabled",
    async (providerId) => {
      const catalog = await caller.triggerCatalog({ projectId: s.projectId });
      const schedule = required(catalog.providers.find((provider) => provider.id === "schedule"));
      const provider = required(catalog.providers.find((provider) => provider.id === providerId));
      const scheduleState = selectLoopProvider(newLoopEditorState("create", s.userId), schedule);
      let state = selectLoopProvider(scheduleState, provider);
      state = {
        ...state,
        name: "Switched provider",
        title: "New work",
        workflowId: s.workflowId,
        runtimeId,
        product: "other",
        sampleJson: JSON.stringify({ message: "Release" }),
      };
      if (providerId === "slack") {
        const { integration } = await seedSlackIntegration(db, s);
        const { directoryRouter } = await import("@/server/trpc/routers/directory");
        await directoryRouter.createCaller(context(db, s.userId, s.accountId)).grantProjectAccess({
          accountIntegrationId: integration.id,
          projectId: s.projectId,
          accessRevision: integration.accessRevision,
        });
        state.authorityConfig = { connectionId: integration.id };
      }
      expect(state.repeats).toEqual({ enabled: false, message: DEFAULT_REPLY, max: 3 });
      const input = loopDefinitionFromState(s.projectId, state, catalog);
      const created = await caller.create(input);
      const { projectId, ...publication } = input;
      expect(projectId).toBe(s.projectId);
      await caller.publish({ ...publication, loopId: created.id });
      expect((await caller.get({ loopId: created.id })).revision).toMatchObject({
        revisionNumber: 2,
        config: { followups: { repeats: { enabled: false, message: DEFAULT_REPLY } } },
      });
    },
  );

  it.each(["fresh", "webhook"])(
    "exposes Schedule payload fields before first Save after %s selection and preserves authored samples",
    async (source) => {
      const catalog = await caller.triggerCatalog({ projectId: s.projectId });
      const schedule = required(catalog.providers.find((provider) => provider.id === "schedule"));
      const sourceProvider = catalog.providers.find((provider) => provider.id === source);
      let initial = newLoopEditorState("create", s.userId);
      if (sourceProvider) {
        initial = selectLoopProvider(initial, sourceProvider);
        initial.sampleJson = JSON.stringify({ message: "alert" });
      }
      const state = selectLoopProvider(initial, schedule);
      const types = selectedCatalogTypes(state, catalog);
      const payload = templatePayloadSchema(state, types);
      expect(payload.properties).toEqual({
        scheduleId: { type: "string", description: "This schedule's id" },
        nominalFireAt: { type: "string", description: "Planned run time" },
      });
      expect(
        validateTemplate(state.repeats.message, { payload, event: templateEventSchema(types) }),
      ).toEqual([]);
      if (sourceProvider) {
        const restored = selectLoopProvider(state, sourceProvider);
        expect(restored.sampleJson).toBe(initial.sampleJson);
        expect(
          templatePayloadSchema(restored, selectedCatalogTypes(restored, catalog)).properties,
        ).toEqual({ message: { type: "string" } });
      }
    },
  );

  it.each(["webhook"])(
    "publishes Schedule with an incomplete retained %s sample and validates the draft on return",
    async (source) => {
      const catalog = await caller.triggerCatalog({ projectId: s.projectId });
      const sourceProvider = required(catalog.providers.find((provider) => provider.id === source));
      const schedule = required(catalog.providers.find((provider) => provider.id === "schedule"));
      const partial = '{"message":';
      const initial = {
        ...selectLoopProvider(newLoopEditorState("create", s.userId), sourceProvider),
        name: "Schedule from partial sample",
        title: "Scheduled work",
        workflowId: s.workflowId,
        runtimeId,
        sampleJson: partial,
        product: "other" as const,
      };
      const state = selectLoopProvider(initial, schedule);
      const input = loopDefinitionFromState(s.projectId, state, catalog);
      expect(input.trigger).not.toHaveProperty("samplePayload");
      expect(state.sampleJson).toBe("");
      expect(state.providerDrafts[source]?.sampleJson).toBe(partial);
      const created = await caller.create(input);
      const { projectId, ...publication } = input;
      expect(projectId).toBe(s.projectId);
      await caller.publish({ ...publication, loopId: created.id });
      expect((await caller.get({ loopId: created.id })).revision?.revisionNumber).toBe(2);
      const restored = selectLoopProvider(state, sourceProvider);
      expect(restored.sampleJson).toBe(partial);
      expect(() => loopDefinitionFromState(s.projectId, restored, catalog)).toThrow(
        "Sample payload must be valid JSON",
      );
    },
  );

  it.each(["schedule", "webhook"])(
    "restores and publishes only the active %s provider draft after a round trip",
    async (source) => {
      const catalog = await caller.triggerCatalog({ projectId: s.projectId });
      const provider = required(catalog.providers.find((entry) => entry.id === source));
      let state = selectLoopProvider(newLoopEditorState("create", s.userId), provider);
      state = {
        ...state,
        name: "Provider round trip",
        title: "Work",
        workflowId: s.workflowId,
        runtimeId,
        product: "other",
        sampleJson: source === "schedule" ? "" : '{"message":"alert"}',
        ...(source === "schedule"
          ? {
              authorityConfig: {
                cron: "15 8 * * MON",
                timezone: "Europe/London",
                overlapPolicy: "parallel",
              },
            }
          : {
              authMode: "static_header",
              authHeaderName: "x-draft-auth",
              occurrenceKind: "header",
              occurrenceValue: "x-draft-occurrence",
            }),
      };
      const authored = state;
      for (const id of ["webhook", "schedule"].filter((id) => id !== source))
        state = selectLoopProvider(
          state,
          required(catalog.providers.find((entry) => entry.id === id)),
        );
      state = selectLoopProvider(state, provider);
      expect(state.authorityConfig).toEqual(authored.authorityConfig);
      expect(state.sampleJson).toBe(authored.sampleJson);
      expect(state.authMode).toBe(authored.authMode);
      expect(state.authHeaderName).toBe(authored.authHeaderName);
      expect(state.occurrenceValue).toBe(authored.occurrenceValue);
      const input = loopDefinitionFromState(s.projectId, state, catalog);
      expect(input).not.toHaveProperty("providerDrafts");
      const created = await caller.create(input);
      const { projectId, ...publication } = input;
      expect(projectId).toBe(s.projectId);
      await caller.publish({ ...publication, loopId: created.id });
      expect((await caller.get({ loopId: created.id })).subscription).toMatchObject({
        provider: source,
        authorityConfig: input.trigger.authorityConfig,
      });
    },
  );

  it("labels every registered event type, including events excluded from the trigger picker", async () => {
    const catalog = await caller.triggerCatalog({ projectId: s.projectId });
    for (const provider of listIntegrationProviders()) {
      for (const type of Object.values(provider.eventTypes)) {
        expect(type.label.trim()).not.toBe("");
        expect(type.label).not.toMatch(/^[a-z]+[._][a-z_]+$/);
        const entry = catalog.providers.find((entry) => entry.id === provider.id);
        if (entry) expect(entry.eventLabels[type.type]).toBe(type.label);
      }
    }
    expect(
      catalog.providers.find((provider) => provider.id === "slack")?.eventLabels,
    ).toMatchObject({
      "slack.mention": "Mention",
      "slack.thread_reply": "Thread reply",
      "slack.dm_message": "Direct message",
    });
  });

  it("catalogs only serializable metadata without invoking subscription schema functions", async () => {
    const type = required(getIntegrationProvider("fixture").eventTypes.fresh);
    const schemaSpy = vi.spyOn(type, "payloadSchema").mockImplementation(() => {
      throw new Error("requires a subscription");
    });
    try {
      const catalog = await caller.triggerCatalog({ projectId: s.projectId });
      const fixture = required(catalog.providers.find((provider) => provider.id === "fixture"));
      expect(fixture.label).toBe("fixture");
      expect(fixture.types.find((entry) => entry.type === "fresh")).toMatchObject({
        type: "fresh",
        catalogPayloadSchema: null,
        followUpSupported: true,
        hasTriggerChannel: true,
        ownerResolvers: required(getIntegrationProvider("fixture").eventTypes.fresh).ownerResolvers,
      });
      expect(JSON.parse(JSON.stringify(catalog))).toEqual(catalog);
    } finally {
      schemaSpy.mockRestore();
    }
  });

  it("gates fixture registration and publishes both actions with listConnections config verbatim", async () => {
    const e2e = e2eRouter.createCaller(context(db, s.userId, s.accountId));
    vi.stubEnv("E2E_DB", "vitest");
    try {
      await expect(e2e.registerFixtureTrigger({ projectId: s.projectId })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    } finally {
      vi.unstubAllEnvs();
    }
    vi.stubEnv("E2E_DB", "pglite");
    try {
      await e2e.registerFixtureTrigger({ projectId: s.projectId });
      registerLoopFixtureTrigger();
      const option = required(
        (
          await caller.listConnections({
            projectId: s.projectId,
            authorityKind: "e2e_loop_fixture",
          })
        )[0],
      );
      expect(option).toEqual({
        key: s.projectId,
        label: "Fixture connection",
        provider: "e2e_loop_fixture",
        authorityConfig: { id: s.projectId },
        eventAvailability: {
          request: { state: "available", reasonCode: null, message: null, checkedAt: null },
          reply: { state: "available", reasonCode: null, message: null, checkedAt: null },
          machine_reply: { state: "available", reasonCode: null, message: null, checkedAt: null },
        },
      });
      const base = definition();
      const trigger = {
        provider: option.provider,
        eventTypes: ["request"],
        authorityConfig: option.authorityConfig,
      };
      const create = { ...base, trigger };
      const created = await caller.create(create);
      const { projectId, ...publish } = create;
      expect(projectId).toBe(s.projectId);
      await caller.publish({ ...publish, loopId: created.id });
      const followup = {
        projectId: s.projectId,
        name: "Follow up",
        action: "follow_up" as const,
        trigger,
        config: {
          ownerResolver: "payload_task",
          messages: { request: "Request: {payload.message}" },
        },
      };
      const followed = await caller.create(followup);
      const { projectId: followProject, ...followPublish } = followup;
      expect(followProject).toBe(s.projectId);
      await caller.publish({ ...followPublish, loopId: followed.id });
      expect((await caller.get({ loopId: followed.id })).subscription?.authorityConfig).toEqual(
        option.authorityConfig,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([undefined, true, false])(
    "applies origin result policy %s while preserving explicit destinations",
    async (result) => {
      const destination = {
        provider: "fixture-channel",
        kind: "thread",
        destination: { connectionKey: apiKeyId, conversation: "explicit" },
        result: false,
        triggerOrigin: false,
      };
      const created = await caller.create({
        ...definition(),
        config: {
          title: "Task",
          channels: [
            destination,
            ...(result === undefined ? [] : [{ triggerOrigin: true as const, result }]),
          ],
        },
      });
      const revision = required((await caller.get({ loopId: created.id })).revision);
      const [head] = await db.select().from(projectLoops).where(eq(projectLoops.id, created.id));
      const [subscription] = await db
        .select()
        .from(projectSubscriptions)
        .where(eq(projectSubscriptions.id, created.subscriptionId));
      const { inbox } = loopPreviewRows(
        required(head),
        required(subscription),
        {},
        s.userId,
        revision.id,
        { conversationKey: "origin-thread" },
      );
      expect(materializationChannels(inbox, revision)).toMatchObject([
        destination,
        {
          triggerOrigin: true,
          result: result ?? true,
          destination: { conversation: "origin-thread" },
        },
      ]);
      inbox.conversationKey = null;
      expect(materializationChannels(inbox, revision)).toEqual([destination]);
      const match = await caller.testMatch({
        loopId: created.id,
        payload: {},
        sample: { conversationKey: "origin-thread" },
      });
      expect(match.channels).toMatchObject([
        destination,
        {
          provider: "fixture-channel",
          kind: "thread",
          label: "fixture-channel · thread",
          result: result ?? true,
          triggerOrigin: true,
          destination: { conversation: "origin-thread" },
        },
      ]);
      const delivered = await admitAndProcessNow(
        fixtureOccurrence(s.accountId, apiKeyId, { payload: {}, conversationKey: "origin-thread" }),
        db,
      );
      expect(delivered.decision).toBe("created");
      const channels = await db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.taskId, required(delivered.taskId)));
      expect(
        channels.find((channel) => channel.coordinates.conversation === "origin-thread")?.result,
      ).toBe(result ?? true);
      expect(
        channels.find((channel) => channel.coordinates.conversation === "explicit")?.result,
      ).toBe(false);
    },
  );

  it("uses the selected event in multi-event channel previews and refuses duplicate origin policies", async () => {
    const base = definition();
    await expect(
      caller.create({
        ...base,
        config: {
          title: "Task",
          channels: [
            { triggerOrigin: true, result: true },
            { triggerOrigin: true, result: false },
          ],
        },
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Only one trigger origin policy is allowed",
    });
    const created = await caller.create({
      ...base,
      trigger: { ...base.trigger, eventTypes: ["fresh", "reply"] },
      config: { title: "Task", channels: [{ triggerOrigin: true, result: false }] },
    });
    const published = await caller.get({ loopId: created.id });
    expect(published.subscription?.eventTypes).toEqual(["fresh", "reply"]);
    expect(Object.keys(published.subscription?.payloadSchemas ?? {})).toEqual(["fresh", "reply"]);
    const match = await caller.testMatch({
      loopId: created.id,
      eventType: "reply",
      payload: {},
      sample: { conversationKey: "reply-origin" },
    });
    expect(match.channels).toMatchObject([
      { result: false, triggerOrigin: true, destination: { conversation: "reply-origin" } },
    ]);
  });

  it("attributes a failed op to the follow-up revision attaching its channel", async () => {
    registerFixtureOutboundProvider();
    const followed = await caller.create({
      projectId: s.projectId,
      name: "Follow up",
      action: "follow_up",
      trigger: definition().trigger,
      config: { ownerResolver: "pr", messages: { fresh: "hello" }, attachAsChannel: true },
    });
    const coordinates = { connectionKey: apiKeyId, conversation: "attached" };
    const [channel] = await db
      .insert(taskChannels)
      .values({
        taskId: s.taskId,
        loopRevisionId: followed.revisionId,
        provider: "fixture-outbound",
        kind: "plain",
        coordinates,
        logicalKey: channelLogicalKey({
          provider: "fixture-outbound",
          kind: "plain",
          destination: coordinates,
          result: true,
          triggerOrigin: true,
        }),
        result: true,
        privacy: "public",
        status: "active",
      })
      .returning();
    const [op] = await db
      .insert(integrationOutbox)
      .values({
        accountId: s.accountId,
        projectId: s.projectId,
        taskId: s.taskId,
        channelId: required(channel).id,
        destination: {
          provider: "fixture-outbound",
          kind: "plain",
          coordinates,
          connection: {
            accountId: s.accountId,
            provider: "fixture-outbound",
            connectionKey: apiKeyId,
          },
          logicalKey: required(channel).logicalKey,
        },
        op: "post",
        payload: { op: "post", text: "hello" },
        idempotencyKey: randomUUID(),
        status: "failed",
        lastErrorCode: "provider_rejected",
      })
      .returning();
    const outbox = integrationOutboxRouter.createCaller(context(db, s.userId, s.accountId));
    expect(await outbox.listForLoop({ loopId: followed.id })).toMatchObject([
      { id: required(op).id, channelId: required(channel).id, status: "failed" },
    ]);
    const other = await caller.create(definition());
    expect(await outbox.listForLoop({ loopId: other.id })).toEqual([]);
  });
});

describe("declared trigger-origin channel rows", () => {
  it.each([true, false])(
    "publishes and resolves the origin result flag %s without coordinates",
    async (result) => {
      const origin = { triggerOrigin: true as const, result };
      const created = await caller.create({
        ...definition(),
        config: { title: "Origin", channels: [origin] },
      });
      const published = await caller.get({ loopId: created.id });
      expect(published.revision?.config).toMatchObject({
        action: "create",
        channels: [{ triggerOrigin: true, result }],
      });
      const input = fixtureOccurrence(s.accountId, apiKeyId, { conversationKey: "origin-thread" });
      const [revisionRow] = await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, required(published.revision).id));
      const { materializationChannels } = await import("@/server/integrations/routing/materialize");
      const { inboxRowFromOccurrence } = await import("@/server/integrations/routing/admission");
      const channels = materializationChannels(
        inboxRowFromOccurrence(input, { kind: "fixture_api_key", frozen: {} }),
        required(revisionRow),
      );
      expect(channels).toEqual([
        {
          provider: "fixture-channel",
          kind: "thread",
          destination: { connectionKey: apiKeyId, conversation: "origin-thread" },
          triggerOrigin: true,
          result,
        },
      ]);
    },
  );
  it("requires an explicit result flag for an origin-policy row", async () => {
    const { createLoopInput } = await import("@/server/trpc/routers/loop-input");
    expect(
      createLoopInput.safeParse({
        ...definition(),
        config: { title: "Origin", channels: [{ triggerOrigin: true }] },
      }).success,
    ).toBe(false);
  });
  it.each(["no-policy", "concrete-origin", "multiple-policies"] as const)(
    "uses the shared origin materialization rule for %s",
    async (mode) => {
      const destination = {
        provider: "fixture-channel",
        kind: "thread",
        destination: { connectionKey: apiKeyId, conversation: "explicit-thread" },
        triggerOrigin: true,
        result: false,
      };
      const declared =
        mode === "concrete-origin"
          ? [destination]
          : mode === "multiple-policies"
            ? [
                { triggerOrigin: true as const, result: false },
                { triggerOrigin: true as const, result: true },
              ]
            : [];
      const created = await caller.create({
        ...definition(),
        config: {
          title: "Origin",
          channels: mode === "multiple-policies" ? declared.slice(0, 1) : declared,
        },
      });
      const published = await caller.get({ loopId: created.id });
      const [revision] = await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, required(published.revision).id));
      const { materializationChannels } = await import("@/server/integrations/routing/materialize");
      const { inboxRowFromOccurrence } = await import("@/server/integrations/routing/admission");
      const frozenRevision = required(revision);
      if (frozenRevision.config.action !== "create") throw new Error("Create revision required");
      const channels = materializationChannels(
        inboxRowFromOccurrence(
          fixtureOccurrence(s.accountId, apiKeyId, { conversationKey: "origin-thread" }),
          { kind: "fixture_api_key", frozen: {} },
        ),
        mode === "multiple-policies"
          ? { ...frozenRevision, config: { ...frozenRevision.config, channels: declared } }
          : required(revision),
      );
      if (mode === "multiple-policies") {
        await expect(
          caller.create({ ...definition(), config: { title: "Origin", channels: declared } }),
        ).rejects.toThrow("Only one trigger origin policy is allowed");
      }
      expect(channels).toEqual([
        ...(mode === "concrete-origin" ? [destination] : []),
        {
          provider: "fixture-channel",
          kind: "thread",
          destination: { connectionKey: apiKeyId, conversation: "origin-thread" },
          triggerOrigin: true,
          result: mode !== "multiple-policies",
        },
      ]);
    },
  );
  it("does not skip validation of concrete empty coordinates", async () => {
    await expect(
      caller.create({
        ...definition(),
        config: {
          title: "Concrete",
          channels: [
            {
              provider: "fixture-channel",
              kind: "thread",
              destination: {},
              triggerOrigin: false,
              result: true,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

import {
  reconcileIntegrationLoopSeeds,
  seedLoopsForBinding,
  createIntegrationLoopSeedJob,
  requestIntegrationLoopSeedReconciliation,
} from "@/server/integrations/routing/loop-seeds";
import {
  eventEnvelopeSchemaForType,
  EVENT_ENVELOPE_SCHEMA,
} from "@/server/integrations/routing/template-language/schema";
import { setConnectionDefaultProject } from "@/server/integrations/routing/admission";

describe("S0-BCD generic seeds and command schemas", () => {
  it("rejects obsolete public loop identity fields before mutation", async () => {
    const created = await caller.create(definition());
    const obsolete = { templateId: created.id };
    const before = await tableCounts();
    await expect(caller.get({ loopId: created.id, ...obsolete })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(caller.publish({ ...revision(created.id), ...obsolete })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(await tableCounts()).toEqual(before);
  });

  it.each([false, true])(
    "versioned seed upgrades untouched definitions and preserves disabled flags (legacy=%s)",
    async (legacy) => {
      const original = definition();
      const first = await db.transaction((tx) =>
        seedProjectLoop(tx, original, s.userId, {
          systemKey: "fixture:versioned",
          enabled: false,
          version: 1,
        }),
      );
      if (legacy)
        await db
          .update(projectLoops)
          .set({ seedVersion: null, seedDefinitionHash: null })
          .where(eq(projectLoops.id, first.id));
      const next = { ...original, config: { title: "Updated seeded title" } };
      const upgrade = () =>
        db.transaction((tx) =>
          seedProjectLoop(tx, next, s.userId, {
            systemKey: "fixture:versioned",
            enabled: true,
            version: 2,
            previous: { version: 1, definition: original },
          }),
        );
      const second = await upgrade();
      expect(second.id).toBe(first.id);
      expect(second.revisionId).not.toBe(first.revisionId);
      const head = await caller.get({ loopId: first.id });
      expect(head).toMatchObject({
        enabled: false,
        subscription: { enabled: false },
        revision: { revisionNumber: 2 },
      });
      expect(
        (await db.select().from(projectLoops).where(eq(projectLoops.id, first.id)))[0]?.seedVersion,
      ).toBe(2);
      const counts = await tableCounts();
      expect((await upgrade()).revisionId).toBe(second.revisionId);
      expect(await tableCounts()).toEqual(counts);
    },
  );

  it.each(["customized", "identical"] as const)(
    "versioned seed respects %s user publications",
    async (variant) => {
      const original = definition();
      const first = await db.transaction((tx) =>
        seedProjectLoop(tx, original, s.userId, {
          systemKey: "fixture:versioned",
          enabled: true,
          version: 1,
        }),
      );
      const published = await caller.publish({
        ...revision(first.id),
        config: variant === "customized" ? { title: "User title" } : original.config,
      });
      const updated = await db.transaction((tx) =>
        seedProjectLoop(tx, { ...original, config: { title: "Updated seed" } }, s.userId, {
          systemKey: "fixture:versioned",
          enabled: false,
          version: 2,
          previous: { version: 1, definition: original },
        }),
      );
      expect(updated.revisionId === published.revisionId).toBe(variant === "customized");
      expect((await caller.get({ loopId: first.id })).enabled).toBe(true);
    },
  );

  it("publishes only the seed winner, keeps disabled state and preserves user revisions", async () => {
    const kind = getAuthorityKind("fixture_api_key");
    const original = Object.getOwnPropertyDescriptor(kind, "onSubscriptionLifecycle");
    const notifications: SubscriptionLifecycleNotification[] = [];
    kind.onSubscriptionLifecycle = (_tx, notification) => {
      notifications.push(notification);
      return Promise.resolve();
    };
    try {
      const seed = () =>
        db.transaction((tx) =>
          seedProjectLoop(tx, definition(), s.userId, {
            systemKey: "fixture:seed",
            enabled: false,
          }),
        );
      const first = await seed();
      expect(first.inserted).toBe(true);
      const head = await caller.get({ loopId: first.id });
      expect(head).toMatchObject({
        enabled: false,
        deletable: false,
        systemKey: "fixture:seed",
        subscription: { enabled: false },
      });
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({
        event: "publish",
        before: null,
        after: { enabled: false },
        revisionId: first.revisionId,
      });
      const before = await tableCounts();
      const second = await seed();
      expect(second).toMatchObject({ id: first.id, revisionId: first.revisionId, inserted: false });
      expect(await tableCounts()).toEqual(before);
      expect(notifications).toHaveLength(1);
      const edited = await caller.publish({
        ...revision(first.id),
        name: "User edit",
        config: { title: "User title" },
      });
      const third = await seed();
      expect(third.revisionId).toBe(edited.revisionId);
      expect((await caller.get({ loopId: first.id })).name).toBe("User edit");
      expect(notifications).toHaveLength(2);
    } finally {
      if (original) Object.defineProperty(kind, "onSubscriptionLifecycle", original);
      else delete kind.onSubscriptionLifecycle;
    }
  });

  it("pages existing bindings, retries invalid targets and responds to local reconciliation demand", async () => {
    const provider = getIntegrationProvider("fixture");
    const seedDescriptor = Object.getOwnPropertyDescriptor(provider, "seedLoops");
    const listDescriptor = Object.getOwnPropertyDescriptor(provider, "listSeedTargets");
    let valid = false;
    const cursors: (string | undefined)[] = [];
    const target = {
      connection: {
        accountId: s.accountId,
        provider: "fixture",
        connectionKey: apiKeyId,
      },
      projectId: s.projectId,
      createdBy: s.userId,
    };
    provider.listSeedTargets = (_db, input) => {
      cursors.push(input.cursor);
      return Promise.resolve({ targets: [target], nextCursor: input.cursor ? null : "second" });
    };
    provider.seedLoops = () =>
      valid ? Promise.resolve("published") : Promise.reject(new Error("invalid target sentinel"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await reconcileIntegrationLoopSeeds(db, { pageSize: 1 })).toEqual({
        attempted: 2,
        failed: 2,
      });
      expect(cursors).toEqual([undefined, "second"]);
      expect(warn.mock.calls.flat().join(" ")).not.toContain("sentinel");
      valid = true;
      await db.transaction(async (tx) => {
        await prepareLoopSeed(tx, target);
        await seedLoopsForBinding(tx, target);
      });
      const before = await tableCounts();
      const job = createIntegrationLoopSeedJob(db);
      await job.claim(db, { limit: 1, now: new Date(1000) });
      expect(await tableCounts()).toEqual(before);
      const listed = cursors.length;
      // A skipped claim reports when the next sweep is due.
      const skipped = await job.claim(db, { limit: 1, now: new Date(1001) });
      expect(skipped.worked).toBe(false);
      expect(skipped.nextDueInMs).toBeGreaterThanOrEqual(59_999);
      expect(cursors).toHaveLength(listed);
      requestIntegrationLoopSeedReconciliation();
      expect(await job.claim(db, { limit: 1, now: new Date(1002) })).toEqual({ worked: true });
      expect(cursors.length).toBeGreaterThan(listed);
    } finally {
      warn.mockRestore();
      if (seedDescriptor) Object.defineProperty(provider, "seedLoops", seedDescriptor);
      else delete provider.seedLoops;
      if (listDescriptor) Object.defineProperty(provider, "listSeedTargets", listDescriptor);
      else delete provider.listSeedTargets;
    }
  });

  it.each([false, true])(
    "yields to pending I/O between seed targets (first target fails=%s)",
    async (failFirst) => {
      const provider = getIntegrationProvider("fixture");
      const seedDescriptor = Object.getOwnPropertyDescriptor(provider, "seedLoops");
      const listDescriptor = Object.getOwnPropertyDescriptor(provider, "listSeedTargets");
      const target = {
        connection: { accountId: s.accountId, provider: "fixture", connectionKey: apiKeyId },
        projectId: s.projectId,
        createdBy: s.userId,
      };
      let ioRan = true;
      const observed: boolean[] = [];
      const pending: NodeJS.Immediate[] = [];
      provider.listSeedTargets = () =>
        Promise.resolve({ targets: [target, target], nextCursor: null });
      provider.seedLoops = () => {
        observed.push(ioRan);
        ioRan = false;
        pending.push(
          setImmediate(() => {
            ioRan = true;
          }),
        );
        return failFirst && observed.length === 1
          ? Promise.reject(new Error("fixture seed failure"))
          : Promise.resolve("published");
      };
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        expect(await reconcileIntegrationLoopSeeds(db)).toEqual({
          attempted: 2,
          failed: failFirst ? 1 : 0,
        });
        expect(observed).toEqual([true, true]);
        expect(ioRan).toBe(true);
      } finally {
        for (const handle of pending) clearImmediate(handle);
        warn.mockRestore();
        if (seedDescriptor) Object.defineProperty(provider, "seedLoops", seedDescriptor);
        else delete provider.seedLoops;
        if (listDescriptor) Object.defineProperty(provider, "listSeedTargets", listDescriptor);
        else delete provider.listSeedTargets;
      }
    },
  );

  it("yields to pending I/O between empty seed pages", async () => {
    const provider = getIntegrationProvider("fixture");
    const seedDescriptor = Object.getOwnPropertyDescriptor(provider, "seedLoops");
    const listDescriptor = Object.getOwnPropertyDescriptor(provider, "listSeedTargets");
    let ioRan = true;
    const observed: boolean[] = [];
    const pending: NodeJS.Immediate[] = [];
    provider.seedLoops = () => Promise.resolve("published");
    provider.listSeedTargets = (_db, input) => {
      observed.push(ioRan);
      ioRan = false;
      pending.push(
        setImmediate(() => {
          ioRan = true;
        }),
      );
      return Promise.resolve({ targets: [], nextCursor: input.cursor ? null : "second" });
    };
    try {
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
      expect(observed).toEqual([true, true]);
      expect(ioRan).toBe(true);
    } finally {
      for (const handle of pending) clearImmediate(handle);
      if (seedDescriptor) Object.defineProperty(provider, "seedLoops", seedDescriptor);
      else delete provider.seedLoops;
      if (listDescriptor) Object.defineProperty(provider, "listSeedTargets", listDescriptor);
      else delete provider.listSeedTargets;
    }
  });

  it("clears only the selected connection default", async () => {
    const connection = { accountId: s.accountId, provider: "fixture", connectionKey: apiKeyId };
    await db.transaction((tx) => setConnectionDefaultProject(tx, connection, null));
    expect(
      await db
        .select()
        .from(integrationConnectionDefaults)
        .where(eq(integrationConnectionDefaults.connectionKey, apiKeyId)),
    ).toHaveLength(0);
  });

  it("uses the selected type command vocabulary in placeholders, conditions and preview samples", async () => {
    const provider = getIntegrationProvider("fixture");
    const fresh = required(provider.eventTypes.fresh);
    provider.eventTypes.commanded = {
      ...fresh,
      type: "commanded",
      commandSchema: {
        type: "object",
        properties: { verb: { type: "string" }, addressed: { type: "boolean" } },
      },
    };
    try {
      const input = {
        ...definition(),
        trigger: {
          ...definition().trigger,
          eventTypes: ["commanded"],
          conditions: [{ path: "event.command.verb", op: "eq" as const, value: "implement" }],
        },
        config: { title: "{event.command.verb}", brief: "{event.command.addressed}" },
      };
      const created = await caller.create(input);
      const head = await caller.get({ loopId: created.id });
      expect(head.revision?.config).toMatchObject({ title: "{event.command.verb}" });
      const sub = required(
        (
          await db
            .select()
            .from(projectSubscriptions)
            .where(eq(projectSubscriptions.loopId, created.id))
        )[0],
      );
      const rows = loopPreviewRows(head, sub, {}, s.userId, created.revisionId, {
        command: { verb: "implement", addressed: true },
      });
      expect(rows.occurrence.envelope.command).toEqual({ verb: "implement", addressed: true });
      expect(() =>
        loopPreviewRows(head, sub, {}, s.userId, created.revisionId, {
          command: { wrong: true },
        }),
      ).toThrow("Invalid sample command");
      await expect(
        caller.create({ ...input, trigger: { ...input.trigger, eventTypes: ["fresh"] } }),
      ).rejects.toThrow("Unknown condition path");
      await expect(
        caller.create({
          ...input,
          trigger: { ...input.trigger, eventTypes: ["fresh"], conditions: [] },
        }),
      ).rejects.toThrow("Unknown loop paths");
      const schema = eventEnvelopeSchemaForType(required(provider.eventTypes.commanded));
      if (schema.properties?.command) schema.properties.command.type = "null";
      expect(EVENT_ENVELOPE_SCHEMA.properties?.command).toEqual({
        type: "object",
        description: "Parsed command",
      });
      expect(
        eventEnvelopeSchemaForType(required(provider.eventTypes.commanded)).properties?.command
          ?.type,
      ).toBe("object");
    } finally {
      delete provider.eventTypes.commanded;
    }
  });
});

describe("Slack transport binding loop seeds", () => {
  it("publishes and republishes Slack replies using every reply event command schema", async () => {
    const { integration } = await seedSlackIntegration(db, s);
    const { directoryRouter } = await import("@/server/trpc/routers/directory");
    await directoryRouter.createCaller(context(db, s.userId, s.accountId)).grantProjectAccess({
      accountIntegrationId: integration.id,
      projectId: s.projectId,
      accessRevision: integration.accessRevision,
    });
    const input = {
      ...definition(),
      trigger: {
        provider: "slack",
        eventTypes: ["slack.mention"],
        authorityConfig: { connectionId: integration.id },
        conditions: [{ path: "event.command.addressed", op: "eq" as const, value: true }],
      },
      config: {
        title: "{event.text}",
        channels: [{ triggerOrigin: true as const, result: true }],
        followups: {
          replies: { enabled: true, message: "Command {event.command.verb}" },
          repeats: { enabled: false, message: "" },
        },
      },
    };
    const created = await caller.create(input);
    const { projectId, ...publication } = input;
    expect(projectId).toBe(s.projectId);
    await caller.publish({ ...publication, loopId: created.id, name: "Unrelated edit" });
    expect((await caller.get({ loopId: created.id })).revision?.config).toMatchObject({
      followups: { replies: { message: "Command {event.command.verb}" } },
    });
    await expect(
      caller.publish({
        ...publication,
        loopId: created.id,
        config: {
          ...input.config,
          followups: {
            ...input.config.followups,
            replies: { enabled: true, message: "{event.command.unknown}" },
          },
        },
      }),
    ).rejects.toThrow("Unknown loop paths: event.command.unknown");
  });

  it("requests reconciliation after connecting without creating projectless loops", async () => {
    const clients = await import("@/server/integrations/slack/client");
    const seeds = await import("@/server/integrations/routing/loop-seeds");
    const { connectSlackInstallation } = await import("@/server/integrations/slack/admin");
    const auth = vi.spyOn(clients, "createSlackAuthTestClient").mockReturnValue({
      authTest: () =>
        Promise.resolve({
          user_id: "U_SEED_BOT",
          team_id: "T_SEED_CONNECT",
          team: "Seed workspace",
        }),
    });
    const request = vi.spyOn(seeds, "requestIntegrationLoopSeedReconciliation");
    try {
      const connected = await connectSlackInstallation(db, {
        accountId: s.accountId,
        createdBy: s.userId,
        externalWorkspaceId: "T_SEED_CONNECT",
        botToken: "xoxb-seed-test",
        signingSecret: "seed-signing-test",
      });
      expect(connected.accountIntegrationId).toBeTruthy();
      expect(request).toHaveBeenCalledOnce();
      expect(
        await db
          .select()
          .from(projectLoops)
          .where(and(eq(projectLoops.projectId, s.projectId), isNull(projectLoops.deletedAt))),
      ).toHaveLength(0);
    } finally {
      auth.mockRestore();
      request.mockRestore();
    }
  });

  it.each(["revoke", "access"] as const)(
    "clears the generic default when %s removes access",
    async (operation) => {
      const { seedSlackIntegration } = await import("../helpers/slack");
      const { directoryRouter } = await import("@/server/trpc/routers/directory");
      const { integration } = await seedSlackIntegration(db, s);
      const directory = directoryRouter.createCaller(context(db, s.userId, s.accountId));
      const bound = await directory.grantProjectAccess({
        accountIntegrationId: integration.id,
        projectId: s.projectId,
        accessRevision: integration.accessRevision,
      });
      expect(
        await db
          .select()
          .from(integrationConnectionDefaults)
          .where(eq(integrationConnectionDefaults.connectionKey, integration.id)),
      ).toHaveLength(1);
      if (operation === "revoke") {
        await directory.revokeProjectAccess({
          accountIntegrationId: integration.id,
          projectId: s.projectId,
          accessRevision: bound.accessRevision,
        });
      } else {
        await directory.setIntegrationAccess({
          accountIntegrationId: integration.id,
          mode: "selected_projects",
          projects: [],
          accessRevision: bound.accessRevision,
        });
      }
      expect(
        await db
          .select()
          .from(integrationConnectionDefaults)
          .where(eq(integrationConnectionDefaults.connectionKey, integration.id)),
      ).toHaveLength(0);
    },
  );

  it("seeds enabled mentions and DMs on bind, preserves user edits, and synchronizes the default", async () => {
    const { seedSlackIntegration } = await import("../helpers/slack");
    const { directoryRouter } = await import("@/server/trpc/routers/directory");
    const { seedLoopsForBinding } = await import("@/server/integrations/routing/loop-seeds");
    const { integration, binding } = await seedSlackIntegration(db, s);
    const directory = directoryRouter.createCaller(context(db, s.userId, s.accountId));
    await directory.grantProjectAccess({
      accountIntegrationId: integration.id,
      projectId: s.projectId,
      accessRevision: integration.accessRevision,
    });
    const heads = await db
      .select()
      .from(projectLoops)
      .where(and(eq(projectLoops.projectId, s.projectId), isNull(projectLoops.deletedAt)));
    expect(heads).toHaveLength(2);
    const mention = heads.find((head) => head.systemKey === `slack:${integration.id}:mention`);
    const dm = heads.find((head) => head.systemKey === `slack:${integration.id}:dm`);
    expect(mention).toMatchObject({ name: "Slack mention", enabled: true });
    expect(dm).toMatchObject({ name: "Slack DM", enabled: true });
    if (!mention?.currentRevisionId) throw new Error("mention seed missing");
    const [revision] = await db
      .select()
      .from(projectLoopRevisions)
      .where(eq(projectLoopRevisions.id, mention.currentRevisionId));
    expect(revision).toMatchObject({
      runAsUserId: binding.createdBy,
      workflowId: binding.workflowId,
      runtimeId: binding.runtimeId,
    });
    expect(revision?.config).toMatchObject({
      title: "{event.text}",
      followups: { replies: { enabled: true } },
      channels: [{ result: true, triggerOrigin: true }],
    });
    if (!revision) throw new Error("mention revision missing");
    const { normalizeSlackEvent } = await import("@/server/integrations/slack/normalize");
    const { inboxRowFromOccurrence } = await import("@/server/integrations/routing/admission");
    const { materializationChannels } = await import("@/server/integrations/routing/materialize");
    const occurrence = normalizeSlackEvent({
      integration,
      payload: {
        event_id: "E-seed-origin",
        event: {
          type: "app_mention",
          channel: "C_SEED",
          user: "U_SEED",
          ts: "1.0",
          text: "@unc work",
        },
      },
    });
    if (!occurrence) throw new Error("mention occurrence missing");
    expect(
      materializationChannels(
        inboxRowFromOccurrence(occurrence, { kind: "slack_installation", frozen: {} }),
        revision,
      ),
    ).toEqual([
      {
        provider: "slack",
        kind: "thread",
        triggerOrigin: true,
        result: true,
        destination: { installationId: integration.id, channel: "C_SEED", thread_ts: "1.0" },
      },
    ]);
    await caller.setEnabled({ loopId: mention.id, enabled: false });
    await db
      .update(projectLoops)
      .set({ name: "My custom mention" })
      .where(eq(projectLoops.id, mention.id));
    const target = {
      connection: { accountId: s.accountId, provider: "slack", connectionKey: integration.id },
      projectId: s.projectId,
      createdBy: s.userId,
    };
    await db.transaction(async (tx) => {
      await prepareLoopSeed(tx, target);
      await seedLoopsForBinding(tx, target);
    });
    const reread = await db
      .select()
      .from(projectLoops)
      .where(and(eq(projectLoops.projectId, s.projectId), isNull(projectLoops.deletedAt)));
    expect(reread).toHaveLength(2);
    expect(reread.find((head) => head.id === mention.id)).toMatchObject({
      name: "My custom mention",
      enabled: false,
      currentRevisionId: mention.currentRevisionId,
    });
    const [connectionDefault] = await db
      .select()
      .from(integrationConnectionDefaults)
      .where(eq(integrationConnectionDefaults.connectionKey, integration.id));
    expect(connectionDefault?.defaultProjectId).toBe(s.projectId);
    const [current] = await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, integration.id));
    if (!current) throw new Error("installation missing");
    await directory.setDefaultProject({
      accountIntegrationId: integration.id,
      projectId: null,
      accessRevision: current.accessRevision,
    });
    expect(
      await db
        .select()
        .from(integrationConnectionDefaults)
        .where(eq(integrationConnectionDefaults.connectionKey, integration.id)),
    ).toHaveLength(0);
  });

  it("seeds enabled DMs when selecting a default project", async () => {
    const { seedSlackIntegration } = await import("../helpers/slack");
    const { directoryRouter } = await import("@/server/trpc/routers/directory");
    const { integration } = await seedSlackIntegration(db, s);
    const directory = directoryRouter.createCaller(context(db, s.userId, s.accountId));
    await directory.setDefaultProject({
      accountIntegrationId: integration.id,
      projectId: s.projectId,
      accessRevision: integration.accessRevision,
    });
    const [dm] = await db
      .select()
      .from(projectLoops)
      .where(eq(projectLoops.systemKey, `slack:${integration.id}:dm`));
    expect(dm).toMatchObject({ enabled: true, seedVersion: 2, seedEnabledOverride: null });
    expect(required((await caller.get({ loopId: required(dm).id })).subscription).enabled).toBe(
      true,
    );
  });

  it("reconciles existing bindings idempotently and reports invalid workflows without partial seeds", async () => {
    const { seedSlackIntegration } = await import("../helpers/slack");
    const { reconcileIntegrationLoopSeeds } =
      await import("@/server/integrations/routing/loop-seeds");
    await seedSlackIntegration(db, s);
    expect(await reconcileIntegrationLoopSeeds(db, { pageSize: 1 })).toMatchObject({
      attempted: 1,
      failed: 0,
    });
    expect(await reconcileIntegrationLoopSeeds(db, { pageSize: 1 })).toMatchObject({
      attempted: 0,
      failed: 0,
    });
    expect(
      await db
        .select()
        .from(projectLoops)
        .where(and(eq(projectLoops.projectId, s.projectId), isNull(projectLoops.deletedAt))),
    ).toHaveLength(2);
    const [connectionDefault] = await db
      .select()
      .from(integrationConnectionDefaults)
      .where(
        and(
          eq(integrationConnectionDefaults.accountId, s.accountId),
          eq(integrationConnectionDefaults.provider, "slack"),
        ),
      );
    expect(connectionDefault?.defaultProjectId).toBe(s.projectId);
    const invalid = await scaffoldTask(db);
    await seedSlackIntegration(db, invalid);
    await db
      .update(workflows)
      .set({ deletedAt: new Date() })
      .where(eq(workflows.id, invalid.workflowId));
    expect(await reconcileIntegrationLoopSeeds(db, { pageSize: 1 })).toMatchObject({
      attempted: 1,
      failed: 1,
    });
    expect(
      await db.select().from(projectLoops).where(eq(projectLoops.projectId, invalid.projectId)),
    ).toHaveLength(0);
  });
});
describe("staged repository-scoped Forge seed recovery", () => {
  it("isolates sibling demand, settlement and routing defaults under one native connection", async () => {
    registerForgeRoutingProvider("github");
    stubFakeGithubAppEnv(vi.stubEnv);
    const now = new Date().toISOString();
    const integrationId = randomUUID();
    const connection = {
      accountId: s.accountId,
      provider: "github",
      connectionKey: `github_app:${integrationId}`,
    };
    const coverage = [
      { repoId: "7", fullName: "acme/alpha", key: "acme/alpha" },
      { repoId: "8", fullName: "acme/beta", key: "acme/beta" },
    ];
    const app = {
      id: integrationId,
      accountId: s.accountId,
      provider: "github_app" as const,
      displayName: "Shared Forge connection",
      externalId: "42",
      accessMode: "all_projects" as const,
      config: {
        targetLogin: "acme",
        targetType: "Organization" as const,
        repositorySelection: "selected" as const,
        suspendedAt: null,
        boundByUserId: s.userId,
        coverageSyncedAt: now,
        capabilities: {
          checkedAt: now,
          events: null,
          appPermissions: null,
          permissions: { contents: "write", workflows: "write", metadata: "read" },
        },
      },
      coverage,
      createdBy: s.userId,
    };
    await db.insert(accountIntegrations).values(app);
    const remotes = await db.transaction(async (tx) => {
      const result = [];
      for (const repo of coverage)
        result.push(
          await insertProjectRemote(tx, {
            projectId: s.projectId,
            accountId: s.accountId,
            name: repo.key.split("/")[1],
            state: "attached",
            defaultBranch: "main",
            forgeRepoId: repo.repoId,
            ...repositoryCoordinates(`https://github.com/${repo.fullName}`),
          }),
        );
      return result;
    });
    const [a, b] = [required(remotes[0]), required(remotes[1])];
    expect(await listRemoteForgeSeedTargets(db, "github", { limit: 5 })).toEqual({
      targets: [],
      nextCursor: null,
    });
    expect(await db.select().from(integrationLoopSeedDemands)).toEqual([]);
    const collab = required(
      (await db.select().from(workflows).where(eq(workflows.id, s.workflowId)))[0],
    );
    const collabId = randomUUID();
    await db.insert(workflows).values({
      ...collab,
      id: collabId,
      name: "Repository seed conversation",
      isCollabWorkflow: true,
    });
    const activate = (tx: AppDbOrTx, remote: typeof a) =>
      tx
        .update(projectGitRemotes)
        .set({
          forgeAutomation: {
            host: "github.com",
            provider: "github",
            repositoryId: required(remote.forgeRepoId),
            connectionKey: connection.connectionKey,
            implementWorkflowId: s.workflowId,
            converseWorkflowId: collabId,
            runtimeId,
            runAsUserId: s.userId,
          },
        })
        .where(eq(projectGitRemotes.id, remote.id));
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL unc.git_backfill = 'on'`);
      await activate(tx, a);
    });
    expect(await db.select().from(integrationLoopSeedDemands)).toEqual([]);
    expect(await db.select().from(integrationLoopSeedStates)).toEqual([]);
    expect(
      await db
        .select()
        .from(integrationConnectionDefaults)
        .where(eq(integrationConnectionDefaults.provider, "github")),
    ).toEqual([]);
    await activate(db, b);

    const staged = { mode: "remote-forge", pageSize: 1, maxMs: 60_000 } as const;
    const scopedKey = (remoteId: string) =>
      JSON.stringify(["forge-remote-seed-v1", connection.connectionKey, remoteId]);
    const aKey = scopedKey(a.id);
    const bKey = scopedKey(b.id);
    const demandKeys = async () =>
      (await db.select().from(integrationLoopSeedDemands)).map((row) => row.connectionKey).sort();
    expect(await demandKeys()).toEqual([bKey]);
    expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
    expect(await reconcileIntegrationLoopSeeds(db, staged)).toEqual({ attempted: 2, failed: 0 });
    expect(await db.select().from(integrationLoopSeedDemands)).toEqual([]);
    const states = await db.select().from(integrationLoopSeedStates);
    expect(states.map((row) => row.connectionKey).sort()).toEqual([aKey, bKey].sort());
    const heads = await db.select().from(projectLoops);
    expect(heads.length).toBeGreaterThan(2);
    expect(await reconcileIntegrationLoopSeeds(db, staged)).toEqual({ attempted: 0, failed: 0 });

    const alpha = { origin: a.origin, id: required(a.forgeRepoId) };
    const beta = { origin: b.origin, id: required(b.forgeRepoId) };
    await db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, s.accountId);
      await routingAdmission.setForgeRepositoryDefaultProject(tx, connection, alpha, s.projectId);
      expect(await routingAdmission.readForgeRepositoryDefaultProject(tx, connection, alpha)).toBe(
        s.projectId,
      );
      expect(
        await routingAdmission.readForgeRepositoryDefaultProject(tx, connection, beta),
      ).toBeNull();
    });
    expect(
      (await db.select().from(integrationLoopSeedDemands)).map((row) => row.connectionKey),
    ).toEqual([aKey]);
    expect(await reconcileIntegrationLoopSeeds(db, staged)).toEqual({ attempted: 1, failed: 0 });
    expect(await db.select().from(projectLoops)).toEqual(heads);

    // A competing installation changes eligibility on just its covered repository.
    const competingAlpha = randomUUID();
    const competingBeta = randomUUID();
    const candidate = (id: string, externalId: string, repo: (typeof coverage)[number]) => ({
      ...app,
      id,
      externalId,
      accessMode: "selected_projects" as const,
      coverage: [repo],
    });
    await db
      .insert(accountIntegrations)
      .values([
        candidate(competingAlpha, "43", required(coverage[0])),
        candidate(competingBeta, "44", required(coverage[1])),
      ]);
    expect(await demandKeys()).toEqual([]);
    const grant = {
      accountId: s.accountId,
      projectId: s.projectId,
      accountIntegrationId: competingAlpha,
    };
    await db.insert(accountIntegrationProjects).values(grant);
    expect(await demandKeys()).toEqual([aKey]);
    await db.delete(integrationLoopSeedDemands);
    await db
      .update(accountIntegrationProjects)
      .set({ accountIntegrationId: competingBeta })
      .where(eq(accountIntegrationProjects.accountIntegrationId, competingAlpha));
    expect(await demandKeys()).toEqual([aKey, bKey].sort());
    await db.delete(integrationLoopSeedDemands);
    await db.delete(accountIntegrations).where(eq(accountIntegrations.id, competingBeta));
    expect(await demandKeys()).toEqual([bKey]);
    await db.delete(integrationLoopSeedDemands);
    await db.delete(accountIntegrations).where(eq(accountIntegrations.id, competingAlpha));
    expect(await demandKeys()).toEqual([]);

    const patId = randomUUID();
    const patConfig = {
      provider: "github" as const,
      origin: a.origin,
      owner: { login: "test-owner", email: null },
      expiresAt: null,
      refreshSeq: 0,
      verifiedSecret: null,
    };
    await db.insert(accountIntegrations).values({
      ...app,
      id: patId,
      provider: "git_pat",
      externalId: null,
      config: patConfig,
      coverage: [],
    });
    const { sealTestSecret } = await import("../helpers/secrets");
    const { getEnvelopeWithIdentity, putSealedSecret, SECRET_NAMES } =
      await import("@/server/kbs/secrets-store");
    const slot = { scope: "account" as const, scopeId: patId, name: SECRET_NAMES.gitPatToken };
    const writeSlot = async (value: string) =>
      putSealedSecret(db, {
        accountId: s.accountId,
        ...slot,
        ...(await sealTestSecret(db, s.accountId, value)),
      });
    await writeSlot("initial-synthetic-pat");
    expect(await demandKeys()).toEqual([]);
    const stored = required(await getEnvelopeWithIdentity(db, slot));
    await db
      .update(accountIntegrations)
      .set({
        config: {
          ...patConfig,
          verifiedSecret: { id: stored.secretId, updatedAt: stored.secretUpdatedAt },
        },
        coverage: [
          {
            forgeRepoId: required(a.forgeRepoId),
            repoUrl: a.repoUrl,
            repoUrlKey: a.repoUrlKey,
            verifiedAt: now,
          },
        ],
      })
      .where(eq(accountIntegrations.id, patId));
    expect(await demandKeys()).toEqual([aKey]);
    await db.delete(integrationLoopSeedDemands);
    await writeSlot("replacement-synthetic-pat");
    expect(await demandKeys()).toEqual([aKey]);
    await db.delete(integrationLoopSeedDemands);

    const alphaLoop = required(
      (await db.select().from(projectSubscriptions)).find(
        (sub) =>
          sub.authorityConfig.repository &&
          isJsonObject(sub.authorityConfig.repository) &&
          sub.authorityConfig.repository.id === alpha.id,
      ),
    );
    await db
      .update(projectLoops)
      .set({ name: "Authored alpha seed" })
      .where(eq(projectLoops.id, alphaLoop.loopId));
    expect(await demandKeys()).toEqual([aKey]);
    await db.delete(integrationLoopSeedDemands);

    await db
      .update(members)
      .set({ role: "member" })
      .where(and(eq(members.organizationId, s.accountId), eq(members.userId, s.userId)));
    expect(await demandKeys()).toEqual([aKey, bKey].sort());
    await db.delete(integrationLoopSeedDemands);
    await db
      .update(accountIntegrations)
      .set({ coverage: [required(coverage[0])] })
      .where(eq(accountIntegrations.id, integrationId));
    expect(
      (await db.select().from(integrationLoopSeedDemands)).map((row) => row.connectionKey),
    ).toEqual([bKey]);
    expect(await reconcileIntegrationLoopSeeds(db, staged)).toEqual({ attempted: 0, failed: 0 });
  });
});

describe("change-driven loop seed recovery", () => {
  async function targets() {
    const { seedSlackIntegration } = await import("../helpers/slack");
    const other = await scaffoldTask(db, { accountId: s.accountId, userId: s.userId });
    const first = await seedSlackIntegration(db, s);
    const second = await seedSlackIntegration(db, other, {
      integration: { externalWorkspaceId: "T_SECOND" },
    });
    expect(await reconcileIntegrationLoopSeeds(db, { maxMs: 60_000 })).toEqual({
      attempted: 2,
      failed: 0,
    });
    return { first, second, other };
  }

  it.each([0, 20])(
    "does zero settled reconciliation work with %s additional loops",
    async (extra) => {
      await targets();
      for (let index = 0; index < extra; index++)
        await caller.create({ ...definition(), name: `Additional ${index}` });
      const observed = observeTestDatabase(pglite);
      const provider = getIntegrationProvider("slack");
      const seed = vi.spyOn(provider, "seedLoops");
      try {
        for (let tick = 0; tick < 3; tick++) {
          observed.queries.length = 0;
          expect(await reconcileIntegrationLoopSeeds(observed.db)).toEqual({
            attempted: 0,
            failed: 0,
          });
          expect(observed.queries).toHaveLength(3);
          expect(observed.queries.every((q) => q.sql.startsWith("select"))).toBe(true);
        }
        expect(seed).not.toHaveBeenCalled();
      } finally {
        seed.mockRestore();
      }
    },
  );

  it("checks a settled 100-project / 2000-loop inventory with three statements", async () => {
    // Synthetic settled inventory tests discovery cost, not publication authority.
    await db.execute(sql`INSERT INTO projects (id, slug, account_id, git_provider, repo_url, forge_repo_id, forge_automation)
      SELECT 'capacity-' || n, 'capacity-' || n, ${s.accountId}, 'github',
        'https://github.com/capacity/repo-' || n, n::text,
        jsonb_build_object('provider', 'github', 'host', 'github.com', 'repositoryId', n::text,
          'connectionKey', 'pat:capacity-' || n, 'runtimeId', ${runtimeId}::text,
          'implementWorkflowId', ${s.workflowId}::text, 'converseWorkflowId', ${s.workflowId}::text,
          'runAsUserId', ${s.userId}::text)
      FROM generate_series(1, 100) n`);
    await db.execute(sql`INSERT INTO project_loops (project_id, account_id, name, action, created_by)
      SELECT 'capacity-' || n, ${s.accountId}, 'Loop ' || t, 'create', ${s.userId}
      FROM generate_series(1, 100) n CROSS JOIN generate_series(1, 20) t`);
    await db.execute(sql`INSERT INTO integration_loop_seed_states (project_id, provider, connection_key, schema_version, catalog_version)
      SELECT 'capacity-' || n, 'github', 'pat:capacity-' || n, ${LOOP_SEED_SCHEMA_VERSION}, ${FORGE_SEED_CATALOG_VERSION} FROM generate_series(1, 100) n`);
    await db.delete(integrationLoopSeedDemands);
    const observed = observeTestDatabase(pglite);
    expect(await reconcileIntegrationLoopSeeds(observed.db)).toEqual({
      attempted: 0,
      failed: 0,
    });
    expect(observed.queries).toHaveLength(3);
    expect(observed.queries.every((q) => q.sql.startsWith("select"))).toBe(true);
  });

  it.each([
    "binding",
    "workflow",
    "runtime",
    "loop",
    "subscription",
    "connection default",
    "installation",
    "grant",
    "credential",
    "member",
    "catalog",
    "schema",
  ] as const)("reconciles only the target affected by a %s change", async (input) => {
    const { first, other } = await targets();
    const targetWhere = and(
      eq(integrationLoopSeedStates.projectId, s.projectId),
      eq(integrationLoopSeedStates.provider, "slack"),
    );
    const [head] = await db
      .select()
      .from(projectLoops)
      .where(eq(projectLoops.systemKey, `slack:${first.integration.id}:mention`));
    const loop = required(head);
    switch (input) {
      case "binding": {
        const [original] = await db
          .select()
          .from(workflows)
          .where(eq(workflows.id, first.binding.workflowId));
        const replacement = required(original);
        const workflowId = randomUUID();
        await db
          .insert(workflows)
          .values({ ...replacement, id: workflowId, name: "Replacement binding workflow" });
        await db
          .update(projectIntegrations)
          .set({ workflowId })
          .where(eq(projectIntegrations.id, first.binding.id));
        break;
      }
      case "workflow":
        await db
          .update(workflows)
          .set({ description: "changed workflow" })
          .where(eq(workflows.id, first.binding.workflowId));
        break;
      case "runtime":
        await db
          .update(runtimes)
          .set({ name: "Changed runtime" })
          .where(eq(runtimes.id, first.binding.runtimeId ?? ""));
        break;
      case "loop": {
        const current = await caller.get({ loopId: loop.id });
        const catalog = await caller.triggerCatalog({ projectId: s.projectId });
        const { projectId: editedProjectId, ...edited } = loopDefinitionFromState(
          s.projectId,
          { ...loopStateFromPublic(current), name: "Owner edit" },
          catalog,
        );
        expect(editedProjectId).toBe(s.projectId);
        await caller.publish({ ...edited, loopId: loop.id });
        break;
      }
      case "subscription":
        await db
          .update(projectSubscriptions)
          .set({ enabled: false })
          .where(eq(projectSubscriptions.loopId, loop.id));
        break;
      case "connection default":
        await db
          .delete(integrationConnectionDefaults)
          .where(eq(integrationConnectionDefaults.connectionKey, first.integration.id));
        break;
      case "installation":
        await db
          .update(accountIntegrations)
          .set({ accessMode: "all_projects" })
          .where(eq(accountIntegrations.id, first.integration.id));
        break;
      case "grant": {
        const { seedSlackProjectAccess } = await import("../helpers/slack");
        await db
          .delete(accountIntegrationProjects)
          .where(
            and(
              eq(accountIntegrationProjects.accountIntegrationId, first.integration.id),
              eq(accountIntegrationProjects.projectId, s.projectId),
            ),
          );
        await seedSlackProjectAccess(db, first.integration, s.projectId);
        break;
      }
      case "credential":
        await db
          .update(slackInstallationSecrets)
          .set({ botUserId: "U_CHANGED" })
          .where(eq(slackInstallationSecrets.accountIntegrationId, first.integration.id));
        break;
      case "member":
        await db.update(members).set({ role: "member" }).where(eq(members.userId, s.userId));
        break;
      case "catalog":
        await db.update(integrationLoopSeedStates).set({ catalogVersion: 0 }).where(targetWhere);
        break;
      case "schema":
        await db.update(integrationLoopSeedStates).set({ schemaVersion: 0 }).where(targetWhere);
        break;
    }
    const seed = vi.spyOn(getIntegrationProvider("slack"), "seedLoops");
    try {
      const affected = input === "member" ? [s.projectId, other.projectId] : [s.projectId];
      expect(await reconcileIntegrationLoopSeeds(db, { maxMs: 60_000 })).toEqual({
        attempted: affected.length,
        failed: 0,
      });
      expect(seed).toHaveBeenCalledTimes(affected.length);
      expect(seed.mock.calls.map((call) => call[1].projectId).sort()).toEqual(affected.sort());
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
      if (input === "loop") expect((await caller.get({ loopId: loop.id })).name).toBe("Owner edit");
    } finally {
      seed.mockRestore();
    }
  });

  it("does not dirty targets for unrelated metadata or rolled-back changes", async () => {
    const { first } = await targets();
    await db
      .update(projects)
      .set({ description: "unrelated metadata" })
      .where(eq(projects.id, s.projectId));
    await db
      .update(accountIntegrations)
      .set({ healthCheckedAt: new Date() })
      .where(eq(accountIntegrations.id, first.integration.id));
    await expect(
      db.transaction(async (tx) => {
        await tx
          .update(workflows)
          .set({ description: "uncommitted" })
          .where(eq(workflows.id, s.workflowId));
        throw new Error("rollback fixture");
      }),
    ).rejects.toThrow("rollback fixture");
    expect(await db.select().from(integrationLoopSeedDemands)).toEqual([]);
    expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
  });

  it("recovers missing and failed targets without replaying settled neighbors", async () => {
    await targets();
    await db
      .delete(integrationLoopSeedStates)
      .where(eq(integrationLoopSeedStates.projectId, s.projectId));
    const seed = vi
      .spyOn(getIntegrationProvider("slack"), "seedLoops")
      .mockRejectedValueOnce(new Error("retry fixture"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 1, failed: 1 });
      const [failed] = await db
        .select()
        .from(integrationLoopSeedStates)
        .where(eq(integrationLoopSeedStates.projectId, s.projectId));
      expect(failed).toMatchObject({
        schemaVersion: 0,
        catalogVersion: 0,
      });
      expect(failed?.retryAfter).toBeInstanceOf(Date);
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
      await db
        .update(integrationLoopSeedStates)
        .set({ retryAfter: new Date(0) })
        .where(eq(integrationLoopSeedStates.projectId, s.projectId));
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 1, failed: 0 });
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
    } finally {
      seed.mockRestore();
      warn.mockRestore();
    }
  });

  it.each(["deferred", "thrown"] as const)(
    "settles only successful targets in a page with a %s publication",
    async (failure) => {
      const { seedSlackIntegration } = await import("../helpers/slack");
      const other = await scaffoldTask(db, { accountId: s.accountId, userId: s.userId });
      const first = await seedSlackIntegration(db, s);
      const second = await seedSlackIntegration(db, other, {
        integration: { externalWorkspaceId: "T_PARTIAL" },
      });
      await db.insert(integrationLoopSeedStates).values([
        { projectId: s.projectId, provider: "slack", connectionKey: first.integration.id },
        { projectId: other.projectId, provider: "slack", connectionKey: second.integration.id },
      ]);
      const outstanding = await db
        .select()
        .from(integrationLoopSeedDemands)
        .where(eq(integrationLoopSeedDemands.projectId, s.projectId));
      expect(outstanding).toHaveLength(1);
      const beforeHeads = await db.select().from(projectLoops);
      const provider = getIntegrationProvider("slack");
      const actual = provider.seedLoops?.bind(provider);
      if (!actual) throw new Error("missing seed hook");
      const hook = vi.spyOn(provider, "seedLoops").mockImplementation(async (tx, target) => {
        const outcome = await actual(tx, target);
        if (target.projectId === s.projectId) {
          if (failure === "deferred") return "deferred";
          throw new Error("failed after partial page publication");
        }
        return outcome;
      });
      try {
        expect(await reconcileIntegrationLoopSeeds(db, { pageSize: 10, maxMs: 60_000 })).toEqual({
          attempted: 2,
          failed: 1,
        });
        const states = await db.select().from(integrationLoopSeedStates);
        // Each target's versions and acknowledged demand belong to its own publication transaction.
        expect(states.find((row) => row.projectId === s.projectId)).toMatchObject({
          schemaVersion: 0,
          catalogVersion: 0,
        });
        expect(states.find((row) => row.projectId === other.projectId)).toMatchObject({
          schemaVersion: LOOP_SEED_SCHEMA_VERSION,
          catalogVersion: SLACK_SEED_CATALOG_VERSION,
          retryAfter: null,
        });
        expect(await db.select().from(integrationLoopSeedDemands)).toEqual(outstanding);
        const heads = await db.select().from(projectLoops);
        expect(heads).toHaveLength(beforeHeads.length + 2);
        expect(heads.filter((head) => head.projectId === s.projectId)).toEqual(
          beforeHeads.filter((head) => head.projectId === s.projectId),
        );
        expect(heads.filter((head) => head.projectId === other.projectId)).toHaveLength(2);
      } finally {
        hook.mockRestore();
      }
      if (failure === "thrown") {
        // Advance the existing failure backoff to the next recovery tick without changing an input.
        await db
          .update(integrationLoopSeedStates)
          .set({ retryAfter: new Date(0) })
          .where(eq(integrationLoopSeedStates.projectId, s.projectId));
      }
      const retry = vi.spyOn(provider, "seedLoops");
      try {
        expect(await reconcileIntegrationLoopSeeds(db, { maxMs: 60_000 })).toEqual({
          attempted: 1,
          failed: 0,
        });
        expect(retry.mock.calls.map((call) => call[1].projectId)).toEqual([s.projectId]);
      } finally {
        retry.mockRestore();
      }
      expect(await db.select().from(integrationLoopSeedDemands)).toEqual([]);
      expect(await db.select().from(projectLoops)).toHaveLength(beforeHeads.length + 4);
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
    },
  );

  it("resumes a target budget across pages and repairs outstanding work after restart", async () => {
    const { seedSlackIntegration } = await import("../helpers/slack");
    await seedSlackIntegration(db, s);
    await seedSlackIntegration(db, await scaffoldTask(db));
    await seedSlackIntegration(db, await scaffoldTask(db));
    const progress = { providerIndex: 0 };
    const attempts = [];
    for (let slice = 0; slice < 3; slice++)
      attempts.push(
        await reconcileIntegrationLoopSeeds(db, {
          maxTargets: 1,
          pageSize: 2,
          maxMs: 60_000,
          progress,
        }),
      );
    expect(attempts).toEqual(Array.from({ length: 3 }, () => ({ attempted: 1, failed: 0 })));
    expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
  });

  it("resumes a page budget without redoing settled targets", async () => {
    const { seedSlackIntegration } = await import("../helpers/slack");
    await seedSlackIntegration(db, s);
    await seedSlackIntegration(db, await scaffoldTask(db));
    const progress: import("@/server/integrations/routing/loop-seeds").SeedRecoveryProgress = {
      providerIndex: 0,
    };
    const listed = vi.spyOn(getIntegrationProvider("slack"), "listSeedTargets");
    let attempted = 0;
    try {
      for (let slice = 0; slice < 10; slice++) {
        const before = listed.mock.calls.length;
        const result = await reconcileIntegrationLoopSeeds(db, {
          maxPages: 1,
          pageSize: 1,
          maxMs: 60_000,
          progress,
        });
        attempted += result.attempted;
        expect(listed.mock.calls.length - before).toBeLessThanOrEqual(1);
        if (progress.done) break;
      }
      expect(progress.done).toBe(true);
      expect(attempted).toBe(2);
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
    } finally {
      listed.mockRestore();
    }
  });

  it("never downgrades or acknowledges a newer replica's settled version", async () => {
    await targets();
    await db
      .update(integrationLoopSeedStates)
      .set({ catalogVersion: SLACK_SEED_CATALOG_VERSION + 1 })
      .where(eq(integrationLoopSeedStates.projectId, s.projectId));
    await db
      .update(workflows)
      .set({ description: "new demand" })
      .where(eq(workflows.id, s.workflowId));
    expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
    expect(await db.select().from(integrationLoopSeedDemands)).toHaveLength(1);
  });
});
describe("loop schedule trigger", () => {
  it("gates Forge flow inspection separately and leaves provider pruning unavailable", async () => {
    const fixture = await caller.create(definition());
    const e2e = e2eRouter.createCaller(context(db, s.userId, s.accountId));
    const input = { projectId: s.projectId, loopId: fixture.id };
    try {
      for (const provider of ["github", "gitlab"]) {
        await db
          .update(projectSubscriptions)
          .set({ provider })
          .where(eq(projectSubscriptions.loopId, fixture.id));
        vi.stubEnv("E2E_DB", "pglite");
        vi.stubEnv("UNC_FORGE_FAKE", "0");
        await expect(e2e.getInboxFlowState(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
        vi.stubEnv("UNC_FORGE_FAKE", "1");
        vi.stubEnv("E2E_DB", "vitest");
        await expect(e2e.getInboxFlowState(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
        vi.stubEnv("E2E_DB", "pglite");
        const before = await db.select().from(projectSubscriptions);
        expect(await e2e.getInboxFlowState(input)).toMatchObject({
          subscription: { provider },
          tasks: [],
          inbox: [],
          receipts: [],
        });
        expect(await db.select().from(projectSubscriptions)).toEqual(before);
        await expect(
          e2e.pruneInboxFlow({ ...input, now: new Date().toISOString() }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        const foreign = await scaffoldTask(db);
        await expect(
          e2e.getInboxFlowState({ ...input, projectId: foreign.projectId }),
        ).rejects.toThrow();
        const outsider = e2eRouter.createCaller(context(db, foreign.userId, foreign.accountId));
        await expect(outsider.getInboxFlowState(input)).rejects.toThrow();
        await db.update(members).set({ role: "member" }).where(eq(members.userId, s.userId));
        await expect(e2e.getInboxFlowState(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
        await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("inspects forge inbox chronologically with stable same-time ids", async () => {
    const e2e = e2eRouter.createCaller(context(db, s.userId, s.accountId));
    const earlyId = "ffffffff-ffff-4fff-bfff-ffffffffffff";
    const firstAtSameTime = "11111111-1111-4111-b111-111111111111";
    const secondAtSameTime = "22222222-2222-4222-b222-222222222222";
    const early = new Date("2026-01-01T00:00:00.000Z");
    const later = new Date("2026-01-01T00:00:01.000Z");
    const actor = { providerUserId: "fixture", isBot: false, machine: true };
    // Both insertion order and id order differ from chronological inspection order.
    for (const [id, receivedAt] of [
      [secondAtSameTime, later],
      [earlyId, early],
      [firstAtSameTime, later],
    ] as const)
      await db.insert(integrationInbox).values({
        id,
        accountId: s.accountId,
        provider: "fixture",
        connectionKey: apiKeyId,
        occurrenceId: id,
        payloadHash: "0".repeat(64),
        eventClass: "fresh",
        eventType: "fresh",
        actor,
        envelope: {
          provider: "fixture",
          type: "fresh",
          actor,
          subject: {},
          receivedAt: receivedAt.toISOString(),
        },
        payload: {},
        accessTarget: { kind: "fixture_api_key", frozen: {} },
        receivedAt,
      });
    try {
      vi.stubEnv("E2E_DB", "pglite");
      vi.stubEnv("UNC_FORGE_FAKE", "1");
      expect(
        (await e2e.inspectForge({ projectId: s.projectId })).inbox.map((row) => row.id),
      ).toEqual([earlyId, firstAtSameTime, secondAtSameTime]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("redacts frozen producer commands and scopes push evidence to the authenticated project", async () => {
    const e2e = e2eRouter.createCaller(context(db, s.userId, s.accountId));
    const foreign = await scaffoldTask(db);
    const insert = async (owner: ScaffoldResult) => {
      const id = randomUUID();
      await db.insert(gitPushRequests).values({
        id,
        taskId: owner.taskId,
        projectId: owner.projectId,
        runtimeId: "fixture-runtime",
        coordinatorAgentId: owner.coordinator.id,
        repoUrl: "https://github.com/acme/api",
        forgeRepoId: "7",
        gitProvider: "github",
        defaultBranch: "main",
        branch: "feature/evidence",
        origin: "manual",
        timeoutSeconds: 60,
        deadlineAt: new Date(Date.now() + 60000),
        credentialPrincipal: "pat",
        error: "secret-bearing-provider-error-not-public",
        command: {
          type: "GitPush",
          agentId: String(owner.coordinator.id),
          pushId: id,
          repoUrl: "https://github.com/acme/api",
          verifiedOwner: {
            provider: "github",
            forgeOrigin: "https://github.com",
            repositoryId: "7",
          },
          branch: "feature/evidence",
          gitToken: null,
          authScheme: null,
          credentialExpiresAt: null,
          prePushHookTimeoutSecs: 60,
        },
      });
      return id;
    };
    const id = await insert(s);
    const other = await insert(foreign);
    try {
      vi.stubEnv("E2E_DB", "vitest");
      vi.stubEnv("UNC_FORGE_FAKE", "1");
      await expect(e2e.inspectForge({ projectId: s.projectId })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      vi.stubEnv("E2E_DB", "pglite");
      vi.stubEnv("UNC_FORGE_FAKE", "0");
      await expect(e2e.inspectForge({ projectId: s.projectId })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      vi.stubEnv("UNC_FORGE_FAKE", "1");
      const before = await db.select().from(gitPushRequests);
      const view = await e2e.inspectForge({ projectId: s.projectId });
      expect(view.pushes).toHaveLength(1);
      expect(view.pushes[0]).toMatchObject({
        id,
        taskId: s.taskId,
        forgeRepoId: "7",
        branch: "feature/evidence",
      });
      expect(view.pushes[0]?.commandHash).toMatch(/^[0-9a-f]{64}$/);
      expect(view.pushes[0]).not.toHaveProperty("command");
      expect(JSON.stringify(view.pushes)).not.toContain("secret-bearing-provider-error-not-public");
      expect(JSON.stringify(view.pushes)).not.toContain(other);
      expect(await db.select().from(gitPushRequests)).toEqual(before);
      const outsider = e2eRouter.createCaller(context(db, foreign.userId, foreign.accountId));
      await expect(outsider.inspectForge({ projectId: s.projectId })).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("claims only project-owned PR demand in the bounded CI recovery driver", async () => {
    const { insertArtifact } = await import("@/server/engine/artifacts");
    const { artifacts, forgeCiHeadStates } = await import("@/server/db/schema");
    const foreign = await scaffoldTask(db);
    for (const fixture of [s, foreign]) {
      await db
        .update(projects)
        .set({ gitProvider: "github", forgeRepoId: "7", repoUrl: "https://github.com/acme/api" })
        .where(eq(projects.id, fixture.projectId));
      await seedProjectGitToken(db, {
        accountId: fixture.accountId,
        projectId: fixture.projectId,
        plaintext: "ci-fixture",
      });
    }
    const { demandArtifactCi } = await import("@/server/integrations/forge/ci-demand");
    const seed = async (taskId: string) => {
      const id = randomUUID();
      await insertArtifact(db, {
        id,
        taskId,
        type: "pr",
        prNumber: 1,
        prUrl: "https://github.com/acme/api/pull/1",
        refData: {
          ci_tests: "running",
          headSha: "a".repeat(40),
          repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
        },
      });
      await db.transaction((tx) => demandArtifactCi(tx, id));
      return id;
    };
    const id = await seed(s.taskId);
    const other = await seed(foreign.taskId);
    const e2e = e2eRouter.createCaller(context(db, s.userId, s.accountId));
    const input = { projectId: s.projectId, ciRecoveryOnly: true };
    try {
      vi.stubEnv("E2E_DB", "pglite");
      vi.stubEnv("UNC_FORGE_FAKE", "0");
      await expect(e2e.runForgeRouting(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
      vi.stubEnv("UNC_FORGE_FAKE", "1");
      const beforeHeads = await db.select().from(forgeCiHeadStates);
      expect(beforeHeads).toHaveLength(2);
      const [before] = await db.select().from(artifacts).where(eq(artifacts.id, other));
      const outsider = e2eRouter.createCaller(context(db, foreign.userId, foreign.accountId));
      await expect(outsider.runForgeRouting(input)).rejects.toThrow();
      await db.update(members).set({ role: "member" }).where(eq(members.userId, s.userId));
      await expect(e2e.runForgeRouting(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
      expect(await e2e.runForgeRouting(input)).toEqual({
        processed: 0,
        ci: 0,
        tags: 0,
        prs: 0,
        recovered: 1,
      });
      const [after] = await db.select().from(artifacts).where(eq(artifacts.id, other));
      expect(after).toEqual(before);
      const foreignHead = beforeHeads.find((head) => head.accountId === foreign.accountId);
      expect(foreignHead).toBeDefined();
      const afterHeads = await db.select().from(forgeCiHeadStates);
      expect(afterHeads.find((head) => head.id === foreignHead?.id)).toEqual(foreignHead);
      const ownHead = afterHeads.find((head) => head.accountId === s.accountId);
      expect(ownHead).toBeDefined();
      expect(ownHead?.claimToken).toBeNull();
      expect(
        (await db.select().from(artifacts).where(eq(artifacts.id, id)))[0]?.ciNextCheckAt,
      ).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("scopes running-app flow inspection and taskless expiry to one authorized connection", async () => {
    const first = await caller.create(scheduled());
    const second = await caller.create({ ...scheduled(), name: "Other schedule" });
    const e2e = e2eRouter.createCaller(context(db, s.userId, s.accountId));
    const scope = { projectId: s.projectId, loopId: first.id };
    const now = new Date(Date.now() + 45 * 86400000).toISOString();
    vi.stubEnv("E2E_DB", "vitest");
    await expect(e2e.getInboxFlowState(scope)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(e2e.pruneInboxFlow({ ...scope, now })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    // The Postgres-backed e2e server opens the same fixtures as PGlite.
    vi.stubEnv("E2E_DB", "postgres");
    try {
      await e2e.runScheduleTick(scope);
      await e2e.runScheduleTick({ ...scope, loopId: second.id });
      const initial = await e2e.getInboxFlowState(scope);
      expect(initial.tasks).toHaveLength(1);
      expect(initial.receipts).toHaveLength(1);
      expect(initial.inbox).toHaveLength(1);
      expect((await e2e.getInboxFlowState({ ...scope, loopId: second.id })).inbox).toHaveLength(1);
      expect(initial.receipts[0]?.taskId).toBe(initial.tasks[0]?.id);
      expect(JSON.stringify(initial)).not.toMatch(/encrypted|tokenHash|secret/);
      const foreign = await scaffoldTask(db);
      await expect(
        e2e.getInboxFlowState({ ...scope, projectId: foreign.projectId }),
      ).rejects.toThrow();
      const outsider = e2eRouter.createCaller(context(db, foreign.userId, foreign.accountId));
      await expect(outsider.pruneInboxFlow({ ...scope, now })).rejects.toThrow();
      const fixture = await caller.create(definition());
      await expect(e2e.getInboxFlowState({ ...scope, loopId: fixture.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(await e2e.runScheduleTick(scope)).toMatchObject({ decision: "refused", taskId: null });
      expect(await e2e.runScheduleTick({ ...scope, loopId: second.id })).toMatchObject({
        decision: "refused",
        taskId: null,
      });
      const before = await e2e.getInboxFlowState(scope);
      const other = await e2e.getInboxFlowState({ ...scope, loopId: second.id });
      expect(before.inbox).toHaveLength(2);
      expect(other.inbox).toHaveLength(2);
      expect(before.deliveries).toContainEqual(
        expect.objectContaining({ taskId: null, reason: "skipped: prior run open" }),
      );
      await e2e.pruneInboxFlow({ ...scope, now });
      const pruned = await e2e.getInboxFlowState(scope);
      expect(pruned.inbox).toEqual(initial.inbox);
      expect(pruned.deliveries).toEqual(initial.deliveries);
      expect(pruned.receipts).toEqual(before.receipts);
      expect(pruned.tasks).toEqual(initial.tasks);
      expect(await e2e.getInboxFlowState({ ...scope, loopId: second.id })).toEqual(other);
      const next = await e2e.runScheduleTick(scope);
      expect(next.decision).toBe("refused");
      expect((await caller.listEvents({ loopId: first.id })).events[0]?.reason).toBe(
        "skipped: prior run open",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([false, true])(
    "gates and scopes the browser Schedule tick driver and processes its real delivery; started=%s",
    async (started) => {
      if (started) {
        const { connectTestRuntime } = await import("../helpers/runtime-fixtures");
        await connectTestRuntime(db, runtimeId);
      }
      const schedule = scheduled("follow_up");
      const created = await caller.create({
        ...schedule,
        config: {
          ...schedule.config,
          followups: {
            repeats: { enabled: true, message: "Prepare the next report" },
            replies: { enabled: true, message: "{event.text}" },
          },
        },
      });
      const e2e = e2eRouter.createCaller(context(db, s.userId, s.accountId));
      const input = { projectId: s.projectId, loopId: created.id };
      vi.stubEnv("E2E_DB", "vitest");
      await expect(e2e.runScheduleTick(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
      // The Postgres-backed e2e server opens the same fixtures as PGlite.
      vi.stubEnv("E2E_DB", "postgres");
      try {
        await expect(e2e.runScheduleTick({ ...input, projectId: "missing" })).rejects.toThrow();
        await expect(e2e.runScheduleTick({ ...input, loopId: randomUUID() })).rejects.toMatchObject(
          {
            code: "NOT_FOUND",
          },
        );
        const first = await e2e.runScheduleTick(input);
        expect(first.decision).toBe("created");
        expect(first.taskId).not.toBeNull();
        expect(first.messages).toEqual([]);
        const [delivery] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.taskId, required(first.taskId)));
        if (!delivery) throw new Error("Schedule delivery missing");
        const token = "scheduler-owned";
        await db
          .update(integrationInboxDeliveries)
          .set({
            decision: null,
            status: "pending",
            claimToken: token,
            claimUntil: new Date(Date.now() + 60_000),
          })
          .where(eq(integrationInboxDeliveries.id, delivery.id));
        const wait = vi.fn(async () => {
          const [live] = await db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, delivery.id));
          expect(live?.claimToken).toBe(token);
          await db
            .update(integrationInboxDeliveries)
            .set({
              decision: delivery.decision,
              status: delivery.status,
              claimToken: null,
              claimUntil: null,
            })
            .where(eq(integrationInboxDeliveries.id, delivery.id));
        });
        expect(
          (await waitForIntegrationDeliveryDecisionForE2e(db, delivery.id, { wait })).decision,
        ).toBe("created");
        expect(wait).toHaveBeenCalledTimes(1);
        await db
          .update(integrationInboxDeliveries)
          .set({ decision: null })
          .where(eq(integrationInboxDeliveries.id, delivery.id));
        let clock = 0;
        await expect(
          waitForIntegrationDeliveryDecisionForE2e(db, delivery.id, {
            now: () => clock,
            wait: () => {
              clock = 30_000;
              return Promise.resolve();
            },
          }),
        ).rejects.toMatchObject({ code: "TIMEOUT" });
        await db
          .update(integrationInboxDeliveries)
          .set({ decision: delivery.decision })
          .where(eq(integrationInboxDeliveries.id, delivery.id));

        const next = await e2e.runScheduleTick(input);
        expect(next.decision).toBe("followup");
        expect(next.taskId).toBe(first.taskId);
        const attributedReport =
          "Event schedule.tick, outside this task's channels.\n\nPrepare the next report";
        expect(next.messages).toEqual([attributedReport]);
        if (started) {
          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, required(first.taskId)));
          const followup = required(pending.find((row) => row.integrationDeliveryId !== null));
          // Retained handoff evidence must not duplicate the same logical input.
          await db.insert(taskInputMailbox).values({
            taskId: required(first.taskId),
            deliveryId: required(followup.integrationDeliveryId),
            payload: followup.payload,
            sender: {},
            drainedAt: new Date(),
          });
        }
        const repeated = await e2e.runScheduleTick(input);
        expect(repeated.messages).toEqual([attributedReport, attributedReport]);
        await caller.setEnabled({ loopId: created.id, enabled: false });
        await expect(e2e.runScheduleTick(input)).rejects.toThrow("enabled Schedule loop");
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    ["30 2 * * *", "America/New_York", "2030-03-09T12:00:00Z"],
    ["30 1 * * *", "America/New_York", "2030-11-02T12:00:00Z"],
    ["*/15 8-10 * JAN MON-FRI", "Europe/London", "2030-01-01T00:00:00Z"],
  ])(
    "preview matches forward scheduler traversal for %s in %s",
    async (cron, timezone, instant) => {
      const { nextScheduleFire, coalesceScheduleFire } =
        await import("@/server/integrations/schedule/config");
      const from = new Date(instant);
      const preview = await caller.previewSchedule({
        projectId: s.projectId,
        cron,
        timezone,
        from: from.toISOString(),
      });
      expect(preview.ok).toBe(true);
      if (!preview.ok) throw new Error("Missing preview");
      let cursor = from;
      for (const fire of preview.fireTimes) {
        expect(fire).toEqual(nextScheduleFire(cron, timezone, cursor));
        const tick = coalesceScheduleFire(cron, timezone, fire, fire);
        expect(tick.nominal).toEqual(fire);
        expect(tick.nextFireAt).toEqual(nextScheduleFire(cron, timezone, fire));
        cursor = fire;
      }
      expect(preview.summary).toContain(timezone);
      if (instant.includes("03-09"))
        expect(preview.fireTimes.map((time) => time.toISOString())).toEqual([
          "2030-03-10T07:30:00.000Z",
          "2030-03-11T06:30:00.000Z",
          "2030-03-12T06:30:00.000Z",
        ]);
    },
  );
  it("returns separate cron/timezone preview errors and describes OR day matching", async () => {
    const { previewSchedule } = await import("@/server/integrations/schedule/config");
    const from = new Date("2030-01-01T00:00:00Z");
    const invalid = previewSchedule("invalid", "Not/A_Zone", from);
    expect(invalid.ok).toBe(false);
    if (invalid.ok) throw new Error("Expected errors");
    expect(invalid.errors.cron).toContain("Cron");
    expect(invalid.errors.timezone).toContain("Timezone");
    const preview = previewSchedule("0 9 1 * MON", "UTC", from);
    expect(preview.ok).toBe(true);
    if (!preview.ok) throw new Error("Expected summary");
    expect(preview.summary).toContain("on days 1 of the month or on Monday");
    await expect(
      caller.previewSchedule({ projectId: "missing", cron: "0 9 * * *", timezone: "UTC" }),
    ).rejects.toThrow();
  });
  it("accepts schedule follow-ups made only of the schedule's content placeholders", async () => {
    const valid = scheduled("follow_up");
    for (const message of ["{payload.nominalFireAt}", "{payload.scheduleId}"])
      await expect(
        caller.create({
          ...valid,
          config: {
            ...valid.config,
            followups: {
              repeats: { enabled: true, message },
              replies: { enabled: false, message: "" },
            },
          },
        }),
      ).resolves.toHaveProperty("id");
  });
  it.each([
    { enabled: false, message: "Next report" },
    { enabled: true, message: "   " },
  ])(
    "refuses follow-up overlap with invalid Repeats on create and publish: %j",
    async (repeats) => {
      const valid = scheduled("follow_up");
      const created = await caller.create(valid);
      const invalid = {
        ...valid,
        config: {
          ...valid.config,
          followups: { repeats, replies: { enabled: false, message: "" } },
        },
      };
      // A blank enabled Repeats message is refused as empty before the overlap check.
      const refusal = repeats.enabled
        ? /Follow-up message can be empty/
        : /Follow-up overlap requires Repeats/;
      await expect(caller.create(invalid)).rejects.toThrow(refusal);
      const { projectId, ...publication } = invalid;
      expect(projectId).toBe(s.projectId);
      await expect(caller.publish({ ...publication, loopId: created.id })).rejects.toThrow(refusal);
      expect((await caller.get({ loopId: created.id })).revision?.revisionNumber).toBe(1);
    },
  );

  function scheduled(overlapPolicy: "parallel" | "skip" | "follow_up" = "skip") {
    return {
      ...definition(),
      trigger: {
        provider: "schedule",
        eventTypes: ["tick"],
        authorityConfig: { cron: "0 9 * * 1", timezone: "UTC", overlapPolicy },
      },
      config: {
        title: "Weekly {payload.nominalFireAt}",
        ...(overlapPolicy === "follow_up"
          ? {
              dedupeKeyTemplate: "weekly",
              followups: {
                repeats: { enabled: true, message: "Next report {payload.nominalFireAt}" },
                replies: { enabled: true, message: "{event.text}" },
              },
            }
          : {}),
      },
    };
  }
  async function subscription(id: string) {
    return required(
      (await db.select().from(projectSubscriptions).where(eq(projectSubscriptions.id, id)))[0],
    );
  }
  async function fire(id: string, now: Date) {
    const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
    const result = await tickSchedule(db, id, { now });
    if (!result || "refused" in result || !result.deliveryId)
      throw new Error("Missing tick delivery");
    await processIntegrationDelivery(db, result.deliveryId);
    return required(
      (
        await db
          .select()
          .from(integrationReceipts)
          .where(eq(integrationReceipts.id, result.receiptId))
      )[0],
    );
  }
  it("publishes schedule creation once and never on receipt replay", async () => {
    const created = await caller.create(scheduled());
    const observed = observeCreation(s);
    const receipt = await fire(created.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    const taskId = required(receipt.taskId);
    observed.expectCreated(taskId, [s.projectId]);
    observed.clear();
    const [delivery] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.receiptId, receipt.id));
    await processIntegrationDelivery(db, required(delivery).id);
    observed.expectNoCreation(taskId);
  });
  it("publishes a default-skip schedule with isolated live and real Test match candidates", async () => {
    const config = { cron: "0 9 * * 1", timezone: "UTC" };
    const input = scheduled();
    const first = await caller.create({
      ...input,
      trigger: { ...input.trigger, authorityConfig: config },
    });
    const second = await caller.create({ ...scheduled(), name: "Other schedule" });
    const row = await subscription(first.subscriptionId);
    expect(row).toMatchObject({
      connectionKey: `subscription:${row.id}`,
      scheduleCron: "0 9 * * 1",
      scheduleTz: "UTC",
      overlapPolicy: "skip",
      misfirePolicy: "coalesce",
      scheduleGeneration: 1,
    });
    expect(row.nextFireAt).not.toBeNull();
    const before = await tableCounts();
    expect(
      await caller.testMatch({
        loopId: first.id,
        payload: { scheduleId: row.id, nominalFireAt: "2030-01-07T09:00:00.000Z" },
      }),
    ).toMatchObject({ decision: "created", winningLoopId: first.id, runAsUserId: s.userId });
    expect(await caller.testMatch({ loopId: second.id, payload: {} })).toMatchObject({
      decision: "created",
      winningLoopId: second.id,
    });
    expect(await tableCounts()).toEqual(before);
    const now = new Date("2030-01-07T09:00:00Z");
    const receipt = await fire(row.id, now);
    expect(receipt.decision).toBe("created");
    const task = required(
      (
        await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, required(receipt.taskId)))
      )[0],
    );
    expect(task).toMatchObject({
      source: "schedule",
      createdBy: s.userId,
      loopRevisionId: first.revisionId,
    });
    expect(await caller.testMatch({ loopId: first.id, payload: {} })).toMatchObject({
      decision: "refused",
      reason: "skipped: prior run open",
    });
    expect(await caller.testMatch({ loopId: second.id, payload: {} })).toMatchObject({
      decision: "created",
      winningLoopId: second.id,
    });
    const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
    expect(await tickSchedule(db, row.id, { now })).toBeNull();
    await caller.delete({ loopId: first.id });
    expect(await subscription(row.id)).toMatchObject({ scheduleGeneration: 2, nextFireAt: null });
    const defaults = await db
      .select()
      .from(integrationConnectionDefaults)
      .where(eq(integrationConnectionDefaults.provider, "schedule"));
    expect(defaults.map((value) => value.connectionKey)).toEqual([
      `subscription:${second.subscriptionId}`,
    ]);
    expect(await tickSchedule(db, row.id, { now: new Date("2030-02-01T00:00:00Z") })).toBeNull();
  });
  it("coalesces missed slots to the latest nominal instant, advances atomically and fences edits/toggles", async () => {
    const created = await caller.create(scheduled("parallel"));
    await db
      .update(projectSubscriptions)
      .set({ nextFireAt: new Date("2030-01-07T09:00:00Z") })
      .where(eq(projectSubscriptions.id, created.subscriptionId));
    const old = await subscription(created.subscriptionId);
    const now = new Date("2030-01-21T10:30:00Z");
    const receipt = await fire(old.id, now);
    expect(receipt.occurrenceId).toBe(`${old.id}:2030-01-21T09:00:00.000Z`);
    expect((await subscription(old.id)).nextFireAt).toEqual(new Date("2030-01-28T09:00:00Z"));
    const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
    const pending = await tickSchedule(db, old.id, { now: new Date("2030-01-28T09:00:00Z") });
    if (!pending || "refused" in pending || !pending.deliveryId)
      throw new Error("Missing pending tick");
    await caller.setEnabled({ loopId: created.id, enabled: false });
    expect((await subscription(old.id)).nextFireAt).toBeNull();
    await caller.setEnabled({ loopId: created.id, enabled: true });
    expect(
      await tickSchedule(db, old.id, { now, generation: required(old.scheduleGeneration) }),
    ).toMatchObject({ refused: "schedule_generation_stale" });
    await processIntegrationDelivery(db, pending.deliveryId);
    expect(
      (
        await db
          .select()
          .from(integrationReceipts)
          .where(eq(integrationReceipts.id, pending.receiptId))
      )[0],
    ).toMatchObject({ decision: "refused", reason: "schedule_generation_stale" });
    await db
      .update(projectSubscriptions)
      .set({ nextFireAt: new Date(0) })
      .where(eq(projectSubscriptions.id, old.id));
    const { projectId, ...edited } = scheduled("parallel");
    expect(projectId).toBe(s.projectId);
    await caller.publish({
      ...edited,
      loopId: created.id,
      trigger: {
        ...edited.trigger,
        authorityConfig: {
          cron: "0 10 * * 2",
          timezone: "Europe/Berlin",
          overlapPolicy: "parallel",
        },
      },
    });
    const updated = await subscription(old.id);
    expect(updated.scheduleCron).toBe("0 10 * * 2");
    expect(required(updated.nextFireAt).getTime()).toBeGreaterThan(Date.now() - 1000);
  });
  it("keeps skip identity across loop revisions, scoped to this schedule", async () => {
    const created = await caller.create(scheduled());
    await fire(created.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    const { projectId, ...input } = scheduled();
    expect(projectId).toBe(s.projectId);
    await caller.publish({ ...input, loopId: created.id });
    const skipped = await fire(created.subscriptionId, new Date("2031-01-06T09:00:00Z"));
    expect(skipped).toMatchObject({ decision: "refused", reason: "skipped: prior run open" });
    expect(await caller.testMatch({ loopId: created.id, payload: {} })).toMatchObject({
      decision: "refused",
      reason: "skipped: prior run open",
    });
    const events = await caller.listEvents({ loopId: created.id });
    expect(JSON.stringify(events)).toContain("skipped: prior run open");
    const other = await caller.create(scheduled());
    expect(await fire(other.subscriptionId, new Date("2031-01-06T09:00:00Z"))).toMatchObject({
      decision: "created",
    });
  });
  async function manualDeliveries(subscriptionId: string) {
    return db
      .select({
        receipt: integrationReceipts,
        delivery: integrationInboxDeliveries,
        payload: integrationInbox.payload,
      })
      .from(integrationReceipts)
      .innerJoin(
        integrationInboxDeliveries,
        eq(integrationInboxDeliveries.receiptId, integrationReceipts.id),
      )
      .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
      .where(sql`${integrationReceipts.occurrenceId} like ${`${subscriptionId}:manual:%`}`);
  }
  it("runs a schedule now off-cycle without moving its cursor, under its overlap policy", async () => {
    const created = await caller.create(scheduled());
    const before = await subscription(created.subscriptionId);
    expect(await caller.runNow({ loopId: created.id })).toEqual({ ok: true });
    const first = required((await manualDeliveries(before.id))[0]);
    expect(first.receipt.occurrenceId).toMatch(
      new RegExp(
        `^${before.id}:manual:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
      ),
    );
    await processIntegrationDelivery(db, first.delivery.id);
    const receipt = required(
      (
        await db
          .select()
          .from(integrationReceipts)
          .where(eq(integrationReceipts.id, first.receipt.id))
      )[0],
    );
    expect(receipt.decision).toBe("created");
    expect(
      (
        await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, required(receipt.taskId)))
      )[0],
    ).toMatchObject({ source: "schedule", loopRevisionId: created.revisionId });
    expect((await subscription(before.id)).nextFireAt).toEqual(before.nextFireAt);
    // Admission succeeds; routing then refuses the overlapping run and Events records it.
    expect(await caller.runNow({ loopId: created.id })).toEqual({ ok: true });
    const second = required(
      (await manualDeliveries(before.id)).find((row) => row.receipt.id !== first.receipt.id),
    );
    await processIntegrationDelivery(db, second.delivery.id);
    const refused = await caller.listEvents({ loopId: created.id, decision: "refused" });
    expect(refused.events.map((event) => [event.id, event.reason])).toEqual([
      [second.delivery.id, "skipped: prior run open"],
    ]);
    expect((await subscription(before.id)).nextFireAt).toEqual(before.nextFireAt);
  });
  it("admits a distinct manual run per request at the same clock instant", async () => {
    const created = await caller.create(scheduled("parallel"));
    const { runScheduleNow } = await import("@/server/integrations/schedule/due-work");
    const now = new Date("2030-01-07T08:00:00Z");
    const first = await runScheduleNow(db, created.subscriptionId, { now });
    const second = await runScheduleNow(db, created.subscriptionId, { now });
    expect(first?.duplicate).toBe(false);
    expect(second?.duplicate).toBe(false);
    expect(new Set([first?.deliveryId, second?.deliveryId]).size).toBe(2);
    const rows = await manualDeliveries(created.subscriptionId);
    expect(rows).toHaveLength(2);
    for (const row of rows)
      expect(row.payload).toEqual({
        scheduleId: created.subscriptionId,
        nominalFireAt: now.toISOString(),
      });
  });
  it("refuses Run now for disabled, non-Schedule and non-admin callers", async () => {
    const created = await caller.create(scheduled());
    await caller.setEnabled({ loopId: created.id, enabled: false });
    await expect(caller.runNow({ loopId: created.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Enable the loop to run it now",
    });
    const webhook = await caller.create(definition());
    await expect(caller.runNow({ loopId: webhook.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Only Schedule loops can run now",
    });
    await caller.setEnabled({ loopId: created.id, enabled: true });
    await db.update(members).set({ role: "member" }).where(eq(members.userId, s.userId));
    try {
      await expect(caller.runNow({ loopId: created.id })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    } finally {
      await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    }
    expect(await manualDeliveries(created.subscriptionId)).toEqual([]);
  });
  it("publishes loopChanged for loop writes and every advanced schedule cursor", async () => {
    const observed = observeCreation(s);
    const loopSignals = () => observed.signals.filter((signal) => signal.type === "loopChanged");
    const created = await caller.create(scheduled());
    expect(loopSignals()).toEqual([{ type: "loopChanged", projectId: s.projectId }]);
    await fire(created.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    observed.clear();
    // The prior run is still open: the tick advances the cursor without a task.
    const skipped = await fire(created.subscriptionId, new Date("2030-01-14T09:00:00Z"));
    expect(skipped).toMatchObject({ decision: "refused", reason: "skipped: prior run open" });
    expect(observed.signals.some((signal) => signal.type === "TaskEntityChanged")).toBe(false);
    expect(loopSignals()).toEqual([{ type: "loopChanged", projectId: s.projectId }]);
    observed.clear();
    await caller.setEnabled({ loopId: created.id, enabled: false });
    await caller.delete({ loopId: created.id });
    expect(loopSignals()).toHaveLength(2);
  });
  it("parallel creates separate runs and follow_up uses core repeats/mailbox", async () => {
    const parallel = await caller.create(scheduled("parallel"));
    const one = await fire(parallel.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    const two = await fire(parallel.subscriptionId, new Date("2030-01-14T09:00:00Z"));
    expect(one.taskId).not.toBe(two.taskId);
    const follow = await caller.create(scheduled("follow_up"));
    const first = await fire(follow.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    const next = await fire(follow.subscriptionId, new Date("2030-01-14T09:00:00Z"));
    expect(next).toMatchObject({ decision: "followup", taskId: first.taskId });
    expect(
      await db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.taskId, required(first.taskId))),
    ).toMatchObject([
      // The schedule's own fire time is an allowlisted value: no fence, no notice.
      {
        payload:
          "Event schedule.tick, outside this task's channels.\n\nNext report 2030-01-14T09:00:00.000Z",
      },
    ]);
  });
  it.each([
    ["follow_up", "parallel"],
    ["follow_up", "skip"],
    ["parallel", "follow_up"],
  ] as const)("applies %s → %s to the next tick with a prior open run", async (before, after) => {
    const created = await caller.create(scheduled(before));
    const first = await fire(created.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    const other = await caller.create(scheduled("follow_up"));
    const unrelated = await fire(other.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    if (before === "follow_up") {
      const { reactivateRoutingClaimsOnReopen } =
        await import("@/server/integrations/routing/claim-lifecycle");
      await db.transaction(async (tx) => {
        await tx
          .select()
          .from(tasks)
          .where(eq(tasks.id, required(first.taskId)))
          .for("update");
        await reactivateRoutingClaimsOnReopen(tx, required(first.taskId));
      });
      // Exercise retained legacy provenance without a subscription FK.
      await db
        .update(taskSubscriptions)
        .set({ projectSubscriptionId: null })
        .where(
          and(
            eq(taskSubscriptions.taskId, required(first.taskId)),
            eq(taskSubscriptions.purpose, "continuation"),
          ),
        );
      expect(
        await db
          .select()
          .from(taskSubscriptions)
          .where(
            and(
              eq(taskSubscriptions.taskId, required(first.taskId)),
              sql`${taskSubscriptions.projectSubscriptionId} IS NULL`,
            ),
          ),
      ).toHaveLength(1);
    }
    const { projectId, ...edited } = scheduled(after);
    expect(projectId).toBe(s.projectId);
    const published = await caller.publish({ ...edited, loopId: created.id });
    const next = await fire(created.subscriptionId, new Date("2030-01-14T09:00:00Z"));
    expect(next.decision).toBe(after === "skip" ? "refused" : "created");
    if (after === "skip") {
      expect(next.reason).toBe("skipped: prior run open");
    } else {
      expect(next.taskId).not.toBe(first.taskId);
      expect(
        (
          await db
            .select()
            .from(tasks)
            .where(eq(tasks.id, required(next.taskId)))
        )[0]?.loopRevisionId,
      ).toBe(published.revisionId);
      const third = await fire(created.subscriptionId, new Date("2030-01-21T09:00:00Z"));
      expect(third.decision).toBe(after === "follow_up" ? "followup" : "created");
      expect(third.taskId === next.taskId).toBe(after === "follow_up");
    }
    expect(
      await db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.taskId, required(first.taskId))),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, required(first.taskId))),
    ).toEqual([expect.objectContaining({ phase: "setup" })]);
    if (before === "follow_up") {
      const claims = await db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.taskId, required(first.taskId)));
      expect(claims).toHaveLength(2);
      expect(
        claims.every((claim) => claim.status === "closed" && claim.closureReason === "superseded"),
      ).toBe(true);
      const { reactivateRoutingClaimsOnReopen } =
        await import("@/server/integrations/routing/claim-lifecycle");
      await db.transaction(async (tx) => {
        await tx
          .select()
          .from(tasks)
          .where(eq(tasks.id, required(first.taskId)))
          .for("update");
        await reactivateRoutingClaimsOnReopen(tx, required(first.taskId));
      });
      expect(
        await db
          .select()
          .from(taskSubscriptions)
          .where(eq(taskSubscriptions.taskId, required(first.taskId))),
      ).toEqual(claims);
    }
    expect(await fire(other.subscriptionId, new Date("2030-01-14T09:00:00Z"))).toMatchObject({
      decision: "followup",
      taskId: unrelated.taskId,
    });
  });
  it("keeps closed follow_up provenance retired when publication precedes reopen", async () => {
    const created = await caller.create(scheduled("follow_up"));
    const first = await fire(created.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    const taskId = required(first.taskId);
    await installLegacyTaskStatusPreset(db, taskId, "completed");
    const { lockTaskRoutingKeys, reactivateRoutingClaimsOnReopen } =
      await import("@/server/integrations/routing/claim-lifecycle");
    const { releaseRoutingClaim } = await import("@/server/integrations/routing/claims");
    await db.transaction(async (tx) => {
      await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update");
      await lockTaskRoutingKeys(tx, taskId);
      for (const claim of await tx
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.taskId, taskId)))
        await releaseRoutingClaim(tx, claim.id, "success");
    });
    const { projectId, ...edited } = scheduled("parallel");
    expect(projectId).toBe(s.projectId);
    await caller.publish({ ...edited, loopId: created.id });
    const claims = await db
      .select()
      .from(taskSubscriptions)
      .where(eq(taskSubscriptions.taskId, taskId));
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ status: "closed", closureReason: "superseded" });
    await db.transaction(async (tx) => {
      await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update");
      await reactivateRoutingClaimsOnReopen(tx, taskId);
    });
    expect(
      await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, taskId)),
    ).toEqual(claims);
    expect(await fire(created.subscriptionId, new Date("2030-01-14T09:00:00Z"))).toMatchObject({
      decision: "created",
    });
  });
  it.each([projectLoops, projectSubscriptions])(
    "busy current-policy parent $table preserves the closed owner through bounded retry",
    async (parent) => {
      const { LifecyclePolicyBusyError } = await import("@/server/db/lifecycle-policy-busy");
      const { runGuardedTerminalCommand, runGuardedReopenCommand } =
        await import("@/server/task-state/terminal-writers");
      const created = await caller.create(scheduled("follow_up"));
      const first = await fire(created.subscriptionId, new Date("2030-01-07T09:00:00Z"));
      const taskId = required(first.taskId);
      await installLegacyTaskStatusPreset(db, taskId, "running");
      const closed = await runGuardedTerminalCommand(db, {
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
      const retry = {
        taskId,
        terminalEventId: closed.eventId,
        commandId: randomUUID(),
        ingress: "browser" as const,
        actionOwner: { ownerKind: "task" as const, ownerId: null },
        proposal: { type: "retry_error" as const, toPhase: "execute" as const },
      };
      const snapshot = async () => ({
        state: await db.select().from(taskStates).where(eq(taskStates.taskId, taskId)),
        claims: await db
          .select()
          .from(taskSubscriptions)
          .where(eq(taskSubscriptions.taskId, taskId)),
        journal: await db.select().from(events).where(eq(events.taskId, taskId)),
        effects: await db.select().from(taskEffects).where(eq(taskEffects.taskId, taskId)),
      });
      const before = await snapshot();
      let skipped = 0;
      let busy = true;
      let once = false;
      const busyTx = (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) =>
        new Proxy(tx, {
          get(target, property, receiver) {
            if (property === "select")
              return (...args: Parameters<typeof tx.select>) => {
                const select = target.select(...args);
                return new Proxy(select, {
                  get(selectTarget, selectProperty, selectReceiver) {
                    if (selectProperty === "from")
                      return (table: Parameters<typeof selectTarget.from>[0]) => {
                        const builder = selectTarget.from(table as never);
                        if (table === parent) {
                          const original = builder.for.bind(builder);
                          builder.for = (strength, options) => {
                            if (busy && strength === "share" && options?.skipLocked) {
                              skipped++;
                              if (once) busy = false;
                              return Promise.resolve([]) as never;
                            }
                            return original(strength, options);
                          };
                        }
                        return builder;
                      };
                    return Reflect.get(
                      selectTarget,
                      selectProperty,
                      selectReceiver,
                    ) as (typeof selectTarget)[keyof typeof selectTarget];
                  },
                });
              };
            return Reflect.get(target, property, receiver) as (typeof target)[keyof typeof target];
          },
        });
      // The validator's exact empty-SKIP-LOCKED sequence must roll back its whole owner.
      await expect(
        db.transaction((tx) => runGuardedReopenCommand(busyTx(tx), retry)),
      ).rejects.toBeInstanceOf(LifecyclePolicyBusyError);
      expect(await snapshot()).toEqual(before);
      const busyDb = new Proxy(db, {
        get(target, property, receiver) {
          if (property === "transaction")
            return (run: Parameters<typeof db.transaction>[0]) =>
              target.transaction((tx) => run(busyTx(tx)));
          return Reflect.get(target, property, receiver) as (typeof target)[keyof typeof target];
        },
      });
      skipped = 0;
      const clock = useFakeContentionClock();
      try {
        await expect(runGuardedReopenCommand(busyDb, retry)).rejects.toThrow("busy, try again");
      } finally {
        clock.restore();
      }
      expect(skipped).toBe(SHARED_POLICY_ATTEMPTS);
      expect(await snapshot()).toEqual(before);
      // A fresh outer transaction retries the same command after the transient proof failure.
      once = true;
      skipped = 0;
      const reopened = await runGuardedReopenCommand(busyDb, retry);
      expect(skipped).toBe(1);
      expect(reopened.state).toMatchObject({ phase: "execute", cycle: 2 });
      expect((await snapshot()).claims.filter((claim) => claim.status === "open")).toHaveLength(2);
      expect((await runGuardedReopenCommand(db, retry)).replayed).toBe(true);
      const next = await fire(created.subscriptionId, new Date("2030-01-14T09:00:00Z"));
      expect(next).toMatchObject({ decision: "followup", taskId });
    },
  );

  it.each(["parallel", "skip", "changed_key", "unchanged", "disabled"] as const)(
    "retention then guarded retry uses current %s policy without retirement markers",
    async (policy) => {
      const created = await caller.create(scheduled("follow_up"));
      const first = await fire(created.subscriptionId, new Date("2030-01-07T09:00:00Z"));
      const taskId = required(first.taskId);
      const { runGuardedTerminalCommand, runGuardedReopenCommand } =
        await import("@/server/task-state/terminal-writers");
      await installLegacyTaskStatusPreset(db, taskId, "running");
      const closed = await runGuardedTerminalCommand(db, {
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
      const { projectId, ...input } = scheduled(
        policy === "parallel" || policy === "skip" ? policy : "follow_up",
      );
      expect(projectId).toBe(s.projectId);
      await caller.publish({
        ...input,
        loopId: created.id,
        config: {
          ...input.config,
          ...(policy === "changed_key" ? { dedupeKeyTemplate: "new-weekly" } : {}),
        },
      });
      if (policy === "disabled") await caller.setEnabled({ loopId: created.id, enabled: false });
      const { pruneRoutingMetadata } = await import("@/server/integrations/routing/retention");
      await pruneRoutingMetadata(db, { now: new Date("2031-01-01T00:00:00Z") });
      expect(
        await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, taskId)),
      ).toHaveLength(0);
      expect((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]).toMatchObject({
        inboxDeliveryId: expect.any(String) as string,
        errorArchivedAt: null,
      });
      const reopened = await runGuardedReopenCommand(db, {
        taskId,
        terminalEventId: closed.eventId,
        commandId: randomUUID(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "retry_error", toPhase: "execute" },
      });
      expect(reopened.state).toMatchObject({ phase: "execute", cycle: 2 });
      const claims = await db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.taskId, taskId));
      expect(claims).toHaveLength(policy === "unchanged" ? 2 : 0);
      if (policy === "unchanged")
        expect(
          claims.every((claim) => claim.projectSubscriptionId === created.subscriptionId),
        ).toBe(true);
      if (policy === "disabled") return;
      const next = await fire(created.subscriptionId, new Date("2031-01-06T09:00:00Z"));
      expect(next.decision).toBe(
        policy === "unchanged" ? "followup" : policy === "skip" ? "refused" : "created",
      );
      if (policy === "skip") expect(next.reason).toBe("skipped: prior run open");
      else expect(next.taskId === taskId).toBe(policy === "unchanged");
    },
  );
  it("terminal snapshot cannot undo publication retirement before guarded retry", async () => {
    const created = await caller.create(scheduled("follow_up"));
    const first = await fire(created.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    const taskId = required(first.taskId);
    const task = required((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]);
    await installLegacyTaskStatusPreset(db, taskId, "failed");
    const { resolveTaskState } = await import("@/server/task-state/resolve");
    const closed = required(await resolveTaskState(db, taskId));
    const { releaseRoutingClaimsOnTerminal } =
      await import("@/server/integrations/routing/claim-lifecycle");
    const { publishLoopRevision } = await import("@/server/integrations/routing/loop-publication");
    const { projectId, ...edited } = scheduled("parallel");
    expect(projectId).toBe(s.projectId);
    let interleaved = false;
    await db.transaction(async (tx) => {
      await prepareLoopRevision(tx, created.id, { ...edited, loopId: created.id });
      await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("update");
      const interleavingTx = new Proxy(tx, {
        get(target, property, receiver) {
          if (property === "execute")
            return async (...args: Parameters<typeof tx.execute>) => {
              if (!interleaved) {
                interleaved = true;
                await publishLoopRevision(tx, { ...edited, loopId: created.id }, s.userId);
                const retired = await tx
                  .select()
                  .from(taskSubscriptions)
                  .where(eq(taskSubscriptions.taskId, taskId));
                expect(retired).toHaveLength(1);
                expect(
                  retired.every(
                    (claim) => claim.status === "closed" && claim.closureReason === "superseded",
                  ),
                ).toBe(true);
              }
              return target.execute(...args);
            };
          return Reflect.get(target, property, receiver) as (typeof tx)[keyof typeof tx];
        },
      });
      await releaseRoutingClaimsOnTerminal(
        interleavingTx,
        task,
        closed,
        new Date("2030-01-08T09:00:00Z"),
      );
    });
    expect(interleaved).toBe(true);
    const retired = await db
      .select()
      .from(taskSubscriptions)
      .where(eq(taskSubscriptions.taskId, taskId));
    expect(
      retired.every((claim) => claim.status === "closed" && claim.closureReason === "superseded"),
    ).toBe(true);
    const { runGuardedReopenCommand } = await import("@/server/task-state/terminal-writers");
    await runGuardedReopenCommand(db, {
      taskId,
      terminalEventId: closed.transitionId,
      commandId: randomUUID(),
      ingress: "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: { type: "retry_error", toPhase: "execute" },
    });
    expect(
      await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, taskId)),
    ).toEqual(retired);
    const next = await fire(created.subscriptionId, new Date("2030-01-14T09:00:00Z"));
    expect(next.decision).toBe("created");
    expect(next.taskId).not.toBe(taskId);
  });
  it("uses the current follow_up key while preserving unchanged-key holders on publication", async () => {
    const created = await caller.create(scheduled("follow_up"));
    const first = await fire(created.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    const { projectId, ...edited } = scheduled("follow_up");
    expect(projectId).toBe(s.projectId);
    await caller.publish({ ...edited, loopId: created.id });
    expect(await fire(created.subscriptionId, new Date("2030-01-14T09:00:00Z"))).toMatchObject({
      decision: "followup",
      taskId: first.taskId,
    });
    await caller.publish({
      ...edited,
      loopId: created.id,
      config: { ...edited.config, dedupeKeyTemplate: "new-key" },
    });
    const next = await fire(created.subscriptionId, new Date("2030-01-21T09:00:00Z"));
    expect(next.decision).toBe("created");
    expect(next.taskId).not.toBe(first.taskId);
    expect(await fire(created.subscriptionId, new Date("2030-01-28T09:00:00Z"))).toMatchObject({
      decision: "followup",
      taskId: next.taskId,
    });
    expect(
      (
        await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, required(next.taskId)))
      )[0]?.integrationDedupeKey,
    ).toBe("new-key");
  });
  it.each(["direct", "job"] as const)(
    "contains failed inbox INSERT diagnostics at the %s schedule boundary",
    async (path) => {
      const { tickSchedule, createScheduleTickJob } =
        await import("@/server/integrations/schedule/due-work");
      const { sanitizeEffectDiagnostic } = await import("@/server/task-state/effects/sanitize");
      const created = await caller.create(scheduled("parallel"));
      const now = new Date("2030-01-07T09:00:00Z");
      await db
        .update(projectSubscriptions)
        .set({ nextFireAt: now })
        .where(eq(projectSubscriptions.id, created.subscriptionId));
      await pglite.exec(
        "ALTER TABLE integration_inbox ADD CONSTRAINT schedule_payload_failure CHECK (provider <> 'schedule')",
      );
      const original = routingAdmission.admitInboxOccurrence;
      let writeError: Error | undefined;
      const writer = vi
        .spyOn(routingAdmission, "admitInboxOccurrence")
        .mockImplementation(async (...args) => {
          try {
            return await original(...args);
          } catch (error) {
            if (!(error instanceof Error)) throw new Error("Expected database exception");
            writeError = error;
            throw error;
          }
        });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        let surfaced: Error | undefined;
        try {
          if (path === "direct") await tickSchedule(db, created.subscriptionId, { now });
          else await createScheduleTickJob(db).claim(db, { now, limit: 1 });
        } catch (error) {
          if (!(error instanceof Error)) throw new Error("Expected safe exception");
          surfaced = error;
        }
        expect(inspect(writeError, { depth: null })).toContain("nominalFireAt");
        expect(surfaced).toBeInstanceOf(Error);
        expect(surfaced).toMatchObject({ message: "integration_schedule_failed" });
        if (!(surfaced instanceof Error)) throw new Error("Missing safe exception");
        expect(surfaced.cause).toBeUndefined();
        expect(inspect(surfaced, { depth: null })).not.toContain("nominalFireAt");
        // The production runner logs through this helper before rendering its fixed message.
        sanitizeEffectDiagnostic(surfaced);
        const logged = inspect([warn.mock.calls, errorLog.mock.calls], { depth: null });
        expect(logged).not.toContain("nominalFireAt");
        expect(logged).not.toContain(now.toISOString());
        expect(warn).toHaveBeenCalledWith("Schedule routing diagnostic", {
          code: "schedule_tick_failed",
          scheduleId: created.subscriptionId,
        });
        expect((await subscription(created.subscriptionId)).nextFireAt).toEqual(now);
        expect(await db.select().from(integrationReceipts)).toHaveLength(0);
      } finally {
        writer.mockRestore();
        warn.mockRestore();
        errorLog.mockRestore();
        await pglite.exec("ALTER TABLE integration_inbox DROP CONSTRAINT schedule_payload_failure");
      }
      expect(await fire(created.subscriptionId, now)).toMatchObject({ decision: "created" });
    },
  );
  it("contains cursor scan failures before generic scheduler logging", async () => {
    const { createScheduleTickJob } = await import("@/server/integrations/schedule/due-work");
    const { sanitizeEffectDiagnostic } = await import("@/server/task-state/effects/sanitize");
    const sentinel = "CONFIDENTIAL_SCHEDULE_SCAN";
    const failure = {
      params: [sentinel],
      cause: new Error(sentinel),
      envelope: { payload: sentinel },
    };
    const read = vi.spyOn(db, "select").mockImplementationOnce(() => {
      throw Object.assign(new Error("scan_failed"), failure);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      let surfaced: Error | undefined;
      try {
        await createScheduleTickJob(db).claim(db, {
          limit: 1,
          now: new Date("2030-01-07T09:00:00Z"),
        });
      } catch (error) {
        if (!(error instanceof Error)) throw new Error("Expected safe exception");
        surfaced = error;
      }
      expect(read).toHaveBeenCalledTimes(1);
      expect(surfaced).toBeInstanceOf(Error);
      expect(surfaced).toMatchObject({ message: "integration_schedule_failed" });
      if (!(surfaced instanceof Error)) throw new Error("Missing safe exception");
      expect(surfaced.cause).toBeUndefined();
      sanitizeEffectDiagnostic(surfaced);
      expect(
        inspect([surfaced, warn.mock.calls, errorLog.mock.calls], { depth: null }),
      ).not.toContain(sentinel);
      expect(warn).toHaveBeenCalledWith("Schedule routing diagnostic", {
        code: "schedule_tick_failed",
      });
    } finally {
      read.mockRestore();
      warn.mockRestore();
      errorLog.mockRestore();
    }
  });
  it("arms the tick on the earliest enabled cursor while idle and resumes it on publish", async () => {
    const { createScheduleTickJob } = await import("@/server/integrations/schedule/due-work");
    const job = createScheduleTickJob(db);
    const now = new Date("2030-01-07T09:00:00Z");
    expect(await job.claim(db, { now, limit: 4 })).toEqual({ worked: false });
    const resume = vi.fn();
    const stop = registerDueWorkPoll("integration-schedule-tick", () => Promise.resolve(), resume);
    let soon: Awaited<ReturnType<typeof caller.create>>;
    try {
      soon = await caller.create(scheduled("parallel"));
      expect(resume).toHaveBeenCalled();
    } finally {
      stop();
    }
    const later = await caller.create(scheduled("parallel"));
    const disabled = await caller.create(scheduled("parallel"));
    const cursor = async (id: string, nextFireAt: Date, enabled = true) =>
      db
        .update(projectSubscriptions)
        .set({ nextFireAt, enabled })
        .where(eq(projectSubscriptions.id, id));
    await cursor(soon.subscriptionId, new Date(now.getTime() + 30_000));
    await cursor(later.subscriptionId, new Date(now.getTime() + 90_000));
    await cursor(disabled.subscriptionId, new Date(now.getTime() + 10_000), false);
    expect(await job.claim(db, { now, limit: 4 })).toEqual({ worked: false, nextDueInMs: 30_000 });
    await cursor(soon.subscriptionId, now);
    expect(await job.claim(db, { now, limit: 4 })).toEqual({ worked: true });
    expect((await subscription(soon.subscriptionId)).nextFireAt).toEqual(
      new Date("2030-01-14T09:00:00Z"),
    );
  });
  it("skips a backlogged schedule's fire without stalling schedules that sort after it", async () => {
    const { tickSchedule, createScheduleTickJob } =
      await import("@/server/integrations/schedule/due-work");
    const backlogged = await caller.create(scheduled("parallel"));
    const healthy = await caller.create(scheduled("parallel"));
    const first = new Date("2030-01-07T09:00:00Z");
    await db
      .update(projectSubscriptions)
      .set({ nextFireAt: first })
      .where(eq(projectSubscriptions.id, backlogged.subscriptionId));
    const seeded = await tickSchedule(db, backlogged.subscriptionId, { now: first });
    if (!seeded || "refused" in seeded) throw new Error("Missing seed tick");
    const baseInbox = required((await db.select().from(integrationInbox))[0]);
    const baseReceipt = required((await db.select().from(integrationReceipts))[0]);
    const baseDelivery = required((await db.select().from(integrationInboxDeliveries))[0]);
    const ids = Array.from({ length: 999 }, (_, index) => ({
      inboxId: randomUUID(),
      receiptId: randomUUID(),
      occurrenceId: `backlog-${String(index)}`,
    }));
    await db.transaction(async (tx) => {
      await tx.insert(integrationReceipts).values(
        ids.map((item) => ({
          ...baseReceipt,
          id: item.receiptId,
          occurrenceId: item.occurrenceId,
        })),
      );
      await tx
        .insert(integrationInbox)
        .values(
          ids.map((item) => ({ ...baseInbox, id: item.inboxId, occurrenceId: item.occurrenceId })),
        );
      await tx.insert(integrationInboxDeliveries).values(
        ids.map((item) => ({
          accountId: baseDelivery.accountId,
          createProjectId: baseDelivery.createProjectId,
          inboxId: item.inboxId,
          receiptId: item.receiptId,
        })),
      );
    });
    // The backlogged cursor sorts first; both schedules are due.
    const now = new Date("2030-01-21T09:00:00Z");
    await db
      .update(projectSubscriptions)
      .set({ nextFireAt: new Date("2030-01-14T09:00:00Z") })
      .where(eq(projectSubscriptions.id, backlogged.subscriptionId));
    await db
      .update(projectSubscriptions)
      .set({ nextFireAt: now })
      .where(eq(projectSubscriptions.id, healthy.subscriptionId));
    const receiptsBefore = await db
      .select({ id: integrationReceipts.id })
      .from(integrationReceipts)
      .where(eq(integrationReceipts.connectionKey, `subscription:${backlogged.subscriptionId}`));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(createScheduleTickJob(db).claim(db, { now, limit: 4 })).resolves.toEqual({
        worked: true,
      });
      expect(warn).toHaveBeenCalledWith("Schedule routing diagnostic", {
        code: "schedule_backlog_full",
        scheduleId: backlogged.subscriptionId,
      });
    } finally {
      warn.mockRestore();
    }
    const next = new Date("2030-01-28T09:00:00Z");
    expect((await subscription(backlogged.subscriptionId)).nextFireAt).toEqual(next);
    expect(
      await db
        .select({ id: integrationReceipts.id })
        .from(integrationReceipts)
        .where(eq(integrationReceipts.connectionKey, `subscription:${backlogged.subscriptionId}`)),
    ).toHaveLength(receiptsBefore.length);
    expect((await subscription(healthy.subscriptionId)).nextFireAt).toEqual(next);
    expect(
      await db
        .select({ id: integrationReceipts.id })
        .from(integrationReceipts)
        .where(eq(integrationReceipts.connectionKey, `subscription:${healthy.subscriptionId}`)),
    ).toHaveLength(1);
  });
  it("keeps ticking later schedules when an earlier one fails, then surfaces the failure", async () => {
    const { createScheduleTickJob } = await import("@/server/integrations/schedule/due-work");
    const broken = await caller.create(scheduled("parallel"));
    const healthy = await caller.create(scheduled("parallel"));
    const now = new Date("2030-01-14T09:00:00Z");
    await db
      .update(projectSubscriptions)
      .set({ nextFireAt: new Date("2030-01-07T09:00:00Z"), authorityConfig: { cron: 7 } })
      .where(eq(projectSubscriptions.id, broken.subscriptionId));
    await db
      .update(projectSubscriptions)
      .set({ nextFireAt: now })
      .where(eq(projectSubscriptions.id, healthy.subscriptionId));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(createScheduleTickJob(db).claim(db, { now, limit: 4 })).rejects.toThrow(
        "integration_schedule_failed",
      );
      expect(warn).toHaveBeenCalledWith("Schedule routing diagnostic", {
        code: "schedule_tick_failed",
        scheduleId: broken.subscriptionId,
      });
    } finally {
      warn.mockRestore();
    }
    expect((await subscription(healthy.subscriptionId)).nextFireAt).toEqual(
      new Date("2030-01-21T09:00:00Z"),
    );
    expect(
      await db
        .select({ id: integrationReceipts.id })
        .from(integrationReceipts)
        .where(eq(integrationReceipts.connectionKey, `subscription:${healthy.subscriptionId}`)),
    ).toHaveLength(1);
  });
  it("validates named IANA zones and aliases on create and publish, refusing numeric offsets atomically", async () => {
    const { scheduleConfigSchema } = await import("@/server/integrations/schedule/config");
    const created = await caller.create(scheduled());
    const before = await tableCounts();
    const { projectId, ...edited } = scheduled();
    expect(projectId).toBe(s.projectId);
    for (const timezone of ["+01:00", "-05:00", "+0100", "+01", "-2359"]) {
      const trigger = {
        ...edited.trigger,
        authorityConfig: { ...edited.trigger.authorityConfig, timezone },
      };
      expect(scheduleConfigSchema.safeParse(trigger.authorityConfig).success).toBe(false);
      await expect(caller.create({ ...scheduled(), trigger })).rejects.toThrow();
      await expect(caller.publish({ ...edited, loopId: created.id, trigger })).rejects.toThrow();
      expect(await tableCounts()).toEqual(before);
      expect((await subscription(created.subscriptionId)).authorityConfig).toMatchObject({
        timezone: "UTC",
      });
    }
    for (const timezone of ["UTC", "Etc/UTC", "US/Eastern", "Asia/Kolkata", "Etc/GMT+1"])
      expect(scheduleConfigSchema.safeParse({ cron: "0 9 * * 1", timezone }).success).toBe(true);
    const published = await caller.publish({
      ...edited,
      loopId: created.id,
      trigger: {
        ...edited.trigger,
        authorityConfig: { ...edited.trigger.authorityConfig, timezone: "Etc/UTC" },
      },
    });
    expect(published.revisionId).not.toBe(created.revisionId);
    expect((await subscription(created.subscriptionId)).scheduleTz).toBe("Etc/UTC");
  });
  it("refuses nonfinishing workflows, routing keys, invalid cron/timezones and overlap/dedupe combinations", async () => {
    for (const authorityConfig of [
      { cron: "* * * * * *", timezone: "UTC" },
      { cron: "0 9 * * 1", timezone: "not/a-zone" },
      { cron: "H * * * *", timezone: "UTC" },
    ]) {
      await expect(
        caller.create({ ...scheduled(), trigger: { ...scheduled().trigger, authorityConfig } }),
      ).rejects.toThrow();
    }
    await expect(
      caller.create({ ...scheduled(), trigger: { ...scheduled().trigger, routingKey: "other" } }),
    ).rejects.toThrow(/routing key/i);
    for (const overlap of ["parallel", "skip"] as const)
      await expect(
        caller.create({
          ...scheduled(overlap),
          config: { title: "Task", dedupeKeyTemplate: "key" },
        }),
      ).rejects.toThrow("refuse a dedupe key");
    await expect(
      caller.create({ ...scheduled("follow_up"), config: { title: "Task" } }),
    ).rejects.toThrow("requires a dedupe key");
    await db
      .update(workflows)
      .set({ isCollabWorkflow: true })
      .where(eq(workflows.id, s.workflowId));
    await expect(caller.create(scheduled())).rejects.toThrow("finishing regular workflow");
  });
  it("isolates schedule previews across projects in the same account", async () => {
    const first = await caller.create(scheduled("parallel"));
    const other = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      taskStatus: "created",
    });
    const otherQueue = await seedRuntime(other);
    const second = await caller.create({
      ...scheduled("parallel"),
      projectId: other.projectId,
      workflowId: other.workflowId,
      runtimeId: otherQueue,
    });
    for (const created of [first, second]) {
      const preview = await caller.testMatch({ loopId: created.id, payload: {} });
      expect(preview).toMatchObject({ decision: "created", winningLoopId: created.id });
    }
    const firstRun = await fire(first.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    const secondRun = await fire(second.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    expect(
      (
        await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, required(firstRun.taskId)))
      )[0]?.projectId,
    ).toBe(s.projectId);
    expect(
      (
        await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, required(secondRun.taskId)))
      )[0]?.projectId,
    ).toBe(other.projectId);
  });
  it("creates a separate outbound thread per scheduled run and replies continue only that run", async () => {
    const { registerFixtureOutboundProvider, fixtureOutboundControls } =
      await import("../helpers/fixture-provider-outbound");
    const { enqueueOutboxOp } = await import("@/server/integrations/outbound/enqueue");
    const { createIntegrationOutboxDispatchJob } =
      await import("@/server/integrations/outbound/processor");
    const { channelRoutingKey } = await import("@/server/integrations/routing/channels");
    registerFixtureOutboundProvider();
    fixtureOutboundControls.reset();
    const base = scheduled("parallel");
    const created = await caller.create({
      ...base,
      config: {
        ...base.config,
        followups: {
          repeats: { enabled: false, message: "" },
          replies: { enabled: true, message: "Reply {event.text}" },
        },
        channels: [
          {
            provider: "fixture-outbound",
            kind: "root",
            destination: { connectionKey: apiKeyId },
            result: true,
            triggerOrigin: false,
          },
        ],
      },
    });
    const first = await fire(created.subscriptionId, new Date("2030-01-07T09:00:00Z"));
    const second = await fire(created.subscriptionId, new Date("2030-01-14T09:00:00Z"));
    const job = createIntegrationOutboxDispatchJob(db);
    const conversations: string[] = [];
    for (const run of [first, second]) {
      const channel = required(
        (
          await db
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.taskId, required(run.taskId)))
        )[0],
      );
      const root = await db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject: { taskId: required(run.taskId), channelId: channel.id },
          op: "post",
          payload: { op: "post", text: "Weekly report" },
          actor: { kind: "system" },
          idempotencyKey: randomUUID(),
        }),
      );
      expect(root.op).toBe("create_root");
      if (run === first) {
        // A foreign worker holds the claim: the e2e drain observes it without stealing it.
        const foreign = {
          claimToken: "scheduler-owned",
          claimExpiresAt: new Date(Date.now() + 60_000),
        };
        await db.update(integrationOutbox).set(foreign).where(eq(integrationOutbox.id, root.id));
        let clock = 0;
        await expect(
          drainTaskOutboxForE2e(db, required(run.taskId), {
            now: () => clock,
            wait: () => {
              clock = TASK_OUTBOX_SETTLE_MS;
              return Promise.resolve();
            },
          }),
        ).rejects.toMatchObject({ code: "TIMEOUT" });
        const wait = vi.fn(async () => {
          const [held] = await db
            .select()
            .from(integrationOutbox)
            .where(eq(integrationOutbox.id, root.id));
          expect(held).toMatchObject({ status: "pending", claimToken: foreign.claimToken });
          await db
            .update(integrationOutbox)
            .set({ claimToken: null, claimExpiresAt: null, dueAt: new Date(0) })
            .where(eq(integrationOutbox.id, root.id));
        });
        await drainTaskOutboxForE2e(db, required(run.taskId), { wait });
        expect(wait).toHaveBeenCalledTimes(1);
        expect(
          (await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, root.id)))[0]
            ?.status,
        ).toBe("sent");
      } else {
        const [claim] = await job.claim(db, { limit: 1 });
        if (!claim) throw new Error("Missing root claim");
        await job.complete(claim, await job.run(claim));
      }
      const live = required(
        (await db.select().from(taskChannels).where(eq(taskChannels.id, channel.id)))[0],
      );
      const conversation = live.coordinates.conversation;
      if (typeof conversation !== "string") throw new Error("Missing conversation identity");
      conversations.push(conversation);
      const key = required(
        channelRoutingKey(s.accountId, {
          provider: live.provider,
          kind: live.kind,
          destination: live.coordinates,
          result: true,
          triggerOrigin: false,
        }),
      );
      const reply = fixtureOccurrence(s.accountId, apiKeyId, {
        provider: "fixture-outbound",
        conversationKey: key.key,
        routingKeys: [key],
      });
      reply.envelope = {
        ...reply.envelope,
        provider: "fixture-outbound",
        type: "reply",
        text: "Follow up",
      };
      const result = await admitAndProcessNow(reply, db);
      expect(result).toMatchObject({ decision: "followup", taskId: run.taskId });
      expect(
        await db
          .select()
          .from(taskInputMailbox)
          .where(eq(taskInputMailbox.taskId, required(run.taskId))),
      ).toHaveLength(1);
    }
    expect(new Set(conversations).size).toBe(2);
    expect(fixtureOutboundControls.calls.filter((op) => op.op === "create_root")).toHaveLength(2);
  });
  it.each([0, 1000])(
    "fires the spring-forward gap occurrence with a %i ms tick delay",
    async (delay) => {
      const input = scheduled("parallel");
      input.trigger.authorityConfig.cron = "30 2 * * *";
      input.trigger.authorityConfig.timezone = "America/New_York";
      const created = await caller.create(input);
      const id = created.subscriptionId;
      await db
        .update(projectSubscriptions)
        .set({ nextFireAt: new Date("2030-03-09T07:30:00Z") })
        .where(eq(projectSubscriptions.id, id));
      const before = await fire(id, new Date("2030-03-09T07:30:00Z"));
      expect((await subscription(id)).nextFireAt).toEqual(new Date("2030-03-10T07:30:00Z"));
      const now = new Date(Date.parse("2030-03-10T07:30:00Z") + delay);
      const gap = await fire(id, now);
      expect(gap).toMatchObject({
        decision: "created",
        occurrenceId: `${id}:2030-03-10T07:30:00.000Z`,
      });
      expect((await subscription(id)).nextFireAt).toEqual(new Date("2030-03-11T06:30:00Z"));
      const { tickSchedule } = await import("@/server/integrations/schedule/due-work");
      expect(await tickSchedule(db, id, { now })).toBeNull();
      const after = await fire(id, new Date("2030-03-11T06:30:00Z"));
      expect(after.occurrenceId).toBe(`${id}:2030-03-11T06:30:00.000Z`);
      expect(new Set([before.taskId, gap.taskId, after.taskId]).size).toBe(3);
    },
  );
  it("computes forward coalescing and future instants with timezone/DST and bounded grammar", async () => {
    const { nextScheduleFire, coalesceScheduleFire, scheduleConfigSchema } =
      await import("@/server/integrations/schedule/config");
    expect(
      nextScheduleFire("0 9 * * 1", "America/New_York", new Date("2030-03-04T14:00:00Z")),
    ).toEqual(new Date("2030-03-11T13:00:00Z"));
    expect(
      coalesceScheduleFire(
        "0 9 * * 1",
        "America/New_York",
        new Date("2030-03-04T14:00:00Z"),
        new Date("2030-03-11T13:00:00Z"),
      ),
    ).toEqual({
      nominal: new Date("2030-03-11T13:00:00Z"),
      nextFireAt: new Date("2030-03-18T13:00:00Z"),
    });
    expect(
      coalesceScheduleFire(
        "30 2 * * *",
        "America/New_York",
        new Date("2030-03-08T07:30:00Z"),
        new Date("2030-03-10T07:30:01Z"),
      ),
    ).toEqual({
      nominal: new Date("2030-03-10T07:30:00Z"),
      nextFireAt: new Date("2030-03-11T06:30:00Z"),
    });
    expect(
      coalesceScheduleFire(
        "30 1 * * *",
        "America/New_York",
        new Date("2030-11-02T05:30:00Z"),
        new Date("2030-11-03T06:30:01Z"),
      ),
    ).toEqual({
      nominal: new Date("2030-11-03T05:30:00Z"),
      nextFireAt: new Date("2030-11-04T06:30:00Z"),
    });
    expect(scheduleConfigSchema.parse({ cron: "0 9 * * MON", timezone: "UTC" }).overlapPolicy).toBe(
      "skip",
    );
  });
});

it("uses an optional read-only authority eligibility hook identically in admission and preview", async () => {
  const high = await caller.create({ ...definition(), name: "Excluded" });
  const low = await caller.create({ ...definition(), name: "Eligible" });
  await caller.reorder({ projectId: s.projectId, orderedLoopIds: [high.id, low.id] });
  const authority = getAuthorityKind("fixture_api_key");
  const original = authority.filterEligibleSubscriptions?.bind(authority);
  const seen: string[][] = [];
  authority.filterEligibleSubscriptions = (_tx, { subscriptions }) => {
    seen.push(subscriptions.map((row) => row.id));
    return Promise.resolve(
      subscriptions.filter((row) => row.id !== high.subscriptionId).map((row) => row.id),
    );
  };
  try {
    const before = await tableCounts();
    expect(await caller.testMatch({ loopId: high.id, payload: {} })).toMatchObject({
      decision: "created",
      winningLoopId: low.id,
    });
    expect(await tableCounts()).toEqual(before);
    const admitted = await db.transaction((tx) =>
      admitInboxOccurrence(tx, fixtureOccurrence(s.accountId, apiKeyId)),
    );
    const [delivery] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, required(admitted.deliveryId)));
    expect(delivery?.candidates.map((row) => row.loopId)).toEqual([low.id]);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual(seen[1]);
  } finally {
    if (original) authority.filterEligibleSubscriptions = original;
    else delete authority.filterEligibleSubscriptions;
  }
});

it("publishes and previews sample-backed base-branch loops", async () => {
  const trigger = {
    provider: "fixture",
    eventTypes: ["sample"],
    authorityConfig: { id: apiKeyId },
    samplePayload: { build: { branch: "release/v1", number: 2 } },
  };
  const config = { title: "Build", baseBranch: "{payload.build.branch}" };
  const created = await caller.create({ ...definition(), trigger, config });
  expect(
    await caller.testMatch({
      loopId: created.id,
      payload: { build: { branch: "bad..branch", number: 2 } },
    }),
  ).toMatchObject({ decision: "refused", reason: "invalid_base_branch" });
  await expect(
    caller.publish({
      ...revision(created.id),
      trigger,
      config: { ...config, baseBranch: "{payload.unknown}" },
    }),
  ).rejects.toThrow("Unknown loop paths");
});

describe("machine follow-up publication contract", () => {
  function machineDefinition() {
    const provider = `machine-publish-${randomUUID()}`;
    const base = getIntegrationProvider("fixture").eventTypes.fresh;
    if (!base) throw new Error("missing fixture event");
    registerIntegrationProvider({
      id: provider,
      source: "webhook",
      eventTypes: {
        fresh: { ...base, machineAuthenticated: true },
        human: { ...base, type: "human", machineAuthenticated: false },
      },
    });
    return {
      projectId: s.projectId,
      name: "Machine follow up",
      action: "follow_up" as const,
      trigger: { provider, eventTypes: ["fresh"], authorityConfig: { id: apiKeyId } },
      config: {
        messages: { fresh: "Machine event" },
        ownerResolver: "task",
        attachAsChannel: false,
      },
    };
  }
  it("requires Run-as at create and publish, validates membership and persists the selected principal", async () => {
    const input = machineDefinition();
    await expect(caller.create(input)).rejects.toThrow(
      "Machine follow-up loops require a Run-as user",
    );
    await expect(caller.create({ ...input, runAsUserId: "outsider" })).rejects.toThrow(
      `Run-as user outsider is not a member of the organization that owns project ${s.projectId}`,
    );
    const created = await caller.create({ ...input, runAsUserId: s.userId });
    const [head] = await db.select().from(projectLoops).where(eq(projectLoops.id, created.id));
    const [current] = await db
      .select()
      .from(projectLoopRevisions)
      .where(eq(projectLoopRevisions.id, head?.currentRevisionId ?? ""));
    expect(current).toMatchObject({ action: "follow_up", runAsUserId: s.userId });
    const publication = {
      name: input.name,
      action: input.action,
      trigger: input.trigger,
      config: input.config,
    };
    await expect(caller.publish({ ...publication, loopId: created.id })).rejects.toThrow(
      "Machine follow-up loops require a Run-as user",
    );
    const [retained] = await db.select().from(projectLoops).where(eq(projectLoops.id, created.id));
    expect(retained?.currentRevisionId).toBe(head?.currentRevisionId);
  });
  it("requires Run-as for mixed machine/human events and exact messages, but not for human-only sets", async () => {
    const input = machineDefinition();
    const mixed = {
      ...input,
      trigger: { ...input.trigger, eventTypes: ["human", "fresh"] },
      config: { ...input.config, messages: { human: "Human event", fresh: "Machine event" } },
    };
    await expect(caller.create(mixed)).rejects.toThrow(
      "Machine follow-up loops require a Run-as user",
    );
    const created = await caller.create({ ...mixed, runAsUserId: s.userId });
    const saved = await caller.get({ loopId: created.id });
    expect(saved.subscription?.eventTypes).toEqual(["human", "fresh"]);
    expect(saved.revision?.config).toMatchObject({ messages: mixed.config.messages });
    await expect(
      caller.create({
        ...mixed,
        runAsUserId: s.userId,
        config: { ...mixed.config, messages: { human: "Human event" } },
      }),
    ).rejects.toThrow("Follow-up messages must include exactly the accepted event types");
    await expect(
      caller.create({
        ...mixed,
        runAsUserId: s.userId,
        config: { ...mixed.config, messages: { ...mixed.config.messages, extra: "Not accepted" } },
      }),
    ).rejects.toThrow("Follow-up messages must include exactly the accepted event types");
    const human = await caller.create({
      ...input,
      trigger: { ...input.trigger, eventTypes: ["human"] },
      config: { ...input.config, messages: { human: "Human event" } },
    });
    expect((await caller.get({ loopId: human.id })).revision?.runAsUserId).toBeNull();
  });
  it("exposes machine authentication and read-only availability in the catalog", async () => {
    const input = machineDefinition();
    const result = await caller.triggerCatalog({ projectId: s.projectId });
    expect(JSON.stringify(result)).toContain(input.trigger.provider);
    expect(JSON.stringify(result)).toContain('"machineAuthenticated":true');
  });
  it.each(["creator", "run-as"] as const)(
    "uses follow-up Run-as when %s membership is revoked",
    async (revoked) => {
      const { users } = await import("@/server/db/schema");
      const runAs = randomUUID();
      await db
        .insert(users)
        .values({ id: runAs, name: "Operator", email: `${runAs}@example.test` });
      await db.insert(members).values({
        id: randomUUID(),
        userId: runAs,
        organizationId: s.accountId,
        role: "member",
        createdAt: new Date(),
      });
      const input = machineDefinition();
      await caller.create({ ...input, runAsUserId: runAs });
      await caller.setConnectionDefaultProject({
        provider: input.trigger.provider,
        connectionKey: apiKeyId,
        projectId: s.projectId,
      });
      await db.delete(members).where(eq(members.userId, revoked === "creator" ? s.userId : runAs));
      const value = fixtureOccurrence(s.accountId, apiKeyId, {
        provider: input.trigger.provider,
        payload: { taskId: s.taskId },
      });
      value.envelope = {
        ...value.envelope,
        provider: input.trigger.provider,
        type: "fresh",
        actor: { providerUserId: "robot", isBot: false, machine: true },
      };
      const admitted = await db.transaction((tx) => admitInboxOccurrence(tx, value));
      if (!admitted.deliveryId) throw new Error("missing machine delivery");
      await processIntegrationDelivery(db, admitted.deliveryId);
      const [delivery] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, admitted.deliveryId));
      if (revoked === "creator") {
        expect(delivery).toMatchObject({ decision: "followup", taskId: s.taskId });
        const [mailbox] = await db
          .select()
          .from(taskInputMailbox)
          .where(eq(taskInputMailbox.deliveryId, admitted.deliveryId));
        expect(mailbox?.sender).toEqual({ userId: runAs });
        expect(mailbox?.payload).toContain("Machine event");
      } else {
        expect(delivery).toMatchObject({
          decision: "refused",
          reason: "principal_ineligible",
          taskId: null,
        });
        expect(await db.select().from(taskInputMailbox)).toHaveLength(0);
      }
    },
  );
});

describe("forge seed loops and PAT catalog exposure", () => {
  let runtimeId: string;
  beforeEach(async () => {
    stubFakeGithubAppEnv(vi.stubEnv);
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "fixture-client");
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "fixture-secret");
    ({ runtimeId } = await createTestRuntime(db, { accountId: s.accountId }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  async function setupForge(provider: "github" | "gitlab") {
    const client = fakeForgeClient();
    const factory = () => Promise.resolve(client);
    const { outbound, identityPrompt } = createForgeOutbound(provider, {
      clientFactory: () => client,
    });
    registerForgeRoutingProvider(provider, {
      clientFactory: factory,
      channelKinds: createForgeChannelKinds(provider, outbound, createForgePrivateAccess(factory)),
      identityPrompt,
    });
    const host = provider === "github" ? "github.com" : "gitlab.com";
    await db
      .update(projects)
      .set({
        repoUrl: `https://${host}/acme/api`,
        defaultBranch: "main",
        gitProvider: provider,
        forgeRepoId: "7",
        gitTokenLogin: "not-a-principal",
      })
      .where(eq(projects.id, s.projectId));
    await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId });
    const [standard] = await db.select().from(workflows).where(eq(workflows.id, s.workflowId));
    if (!standard) throw new Error("missing standard workflow");
    const converseWorkflowId = randomUUID();
    await db
      .insert(workflows)
      .values({ ...standard, id: converseWorkflowId, name: "collab", isCollabWorkflow: true });
    await db
      .update(projects)
      .set({
        forgeAutomation: {
          provider,
          connectionKey: `pat:${s.projectId}`,
          host,
          repositoryId: "7",
          runtimeId,
          implementWorkflowId: s.workflowId,
          converseWorkflowId,
          runAsUserId: s.userId,
        },
      })
      .where(eq(projects.id, s.projectId));
    return {
      client,
      target: {
        connection: { accountId: s.accountId, provider, connectionKey: `pat:${s.projectId}` },
        projectId: s.projectId,
        createdBy: s.userId,
      },
    };
  }

  it("reports unavailable sign-in for a stored-enabled human loop in Test match", async () => {
    const { target } = await setupForge("github");
    await db.transaction((tx) => createForgeSeedLoops("github")(tx, target));
    const label = required(
      (await caller.list({ projectId: s.projectId })).find((head) =>
        head.systemKey?.endsWith(":issue-label"),
      ),
    );
    const catalog = await caller.triggerCatalog({ projectId: s.projectId });
    const types = required(catalog.providers.find((choice) => choice.id === "github")).types;
    const eventType = required(types.find((type) => type.type === "github.issue.updated"));
    const payload = required(eventType.testMatchSample?.payload);
    expect(await caller.testMatch({ loopId: label.id, payload })).toMatchObject({
      decision: "created",
      winningLoopId: label.id,
    });
    for (const key of GITHUB_APP_ENV_KEYS) vi.stubEnv(key, undefined);
    expect(await caller.testMatch({ loopId: label.id, payload })).toMatchObject({
      decision: "ignored",
      reason: "sender_link_unavailable",
    });
    expect(
      (await db.select().from(projectLoops).where(eq(projectLoops.id, label.id)))[0]?.enabled,
    ).toBe(true);
  });

  it.each([false, true])("previews an unaddressed public PR (attach=%s)", async (attach) => {
    const provider = "github";
    const eventType = "github.pr.updated";
    const { client } = await setupForge(provider);
    const repository = { host: "github.com", id: "7", url: "https://github.com/acme/api" };
    const config = { via: "pat" as const, projectId: s.projectId };
    const loop = await caller.create({
      projectId: s.projectId,
      name: "Task PR follow-up",
      action: "follow_up",
      runAsUserId: s.userId,
      trigger: {
        provider,
        eventTypes: [eventType],
        authorityConfig: { ...config, repository: { host: repository.host, id: repository.id } },
      },
      config: {
        ownerResolver: "task_code",
        messages: { [eventType]: "Follow-up {event.text}" },
        attachAsChannel: attach,
      },
    });
    const spec = required(getIntegrationProvider(provider).eventTypes[eventType]);
    const authority = required(
      await freezeForgeConnection(db, {
        accountId: s.accountId,
        projectId: s.projectId,
        provider,
        config,
        repository: { ...repository, fullPath: "acme/api" },
      }),
    );
    const payload = forgePayloadSchema.parse(
      required(spec.testMatchSample?.({ projectSlug: s.projectSlug, repository }).payload),
    );
    if (payload.kind !== "pr") throw new Error("Expected PR sample");
    await db.insert(gitPushRequests).values({
      id: randomUUID(),
      taskId: s.taskId,
      projectId: s.projectId,
      runtimeId,
      coordinatorAgentId: s.coordinator.id,
      repoUrl: repository.url,
      forgeRepoId: repository.id,
      gitProvider: provider,
      defaultBranch: "main",
      branch: "feature/test",
      origin: "manual",
      timeoutSeconds: 60,
      deadlineAt: new Date(Date.now() + 60_000),
      state: "succeeded",
      completedAt: new Date(),
      headSha: payload.headSha,
    });
    const event = occurrence(
      { authority, receivedAt: new Date() },
      {
        type: "pr.updated",
        objectId: `pr:${payload.target.number}`,
        revision: "first",
        actorId: "1",
        machine: true,
        payload,
      },
    );
    const preview = (subjectKey = event.subjectKey) =>
      caller.testMatch({
        loopId: loop.id,
        payload,
        sample: { subjectKey, conversationKey: event.conversationKey },
      });
    expect(await preview()).toMatchObject({ decision: "followup", targetTaskId: s.taskId });
    const { createForgeOccurrenceEnricher } = await import("@/server/integrations/forge/enrich");
    const enrich = vi
      .spyOn(getIntegrationProvider(provider), "enrichOccurrence")
      .mockImplementation(createForgeOccurrenceEnricher(() => Promise.resolve(client)));
    try {
      const admitted = await db.transaction((tx) => admitInboxOccurrence(tx, event));
      const id = required(admitted.deliveryId);
      await processIntegrationDelivery(db, id);
      const [delivered] = await db
        .select({
          decision: integrationInboxDeliveries.decision,
          reason: integrationInboxDeliveries.reason,
          taskId: integrationInboxDeliveries.taskId,
          retryHint: integrationInboxDeliveries.retryLastError,
        })
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, id));
      expect(delivered).toMatchObject({ decision: "followup", taskId: s.taskId });
    } finally {
      enrich.mockRestore();
    }
    const channels = () => db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId));
    expect(await channels()).toEqual([]);
    const providerReads = client.getPullRequestTarget.mock.calls.length;
    expect(await preview()).toMatchObject({
      decision: "ignored",
      reason: "subject_already_routed",
      targetTaskId: s.taskId,
    });
    expect(await channels()).toEqual([]);
    expect(client.getPullRequestTarget).toHaveBeenCalledTimes(providerReads);

    if (attach) {
      await db
        .update(integrationSubjects)
        .set({ winningRevision: "later-revision" })
        .where(
          and(
            eq(integrationSubjects.accountId, s.accountId),
            eq(integrationSubjects.provider, provider),
            eq(integrationSubjects.subjectKey, required(event.subjectKey)),
          ),
        );
      expect(await preview()).toMatchObject({
        decision: "ignored",
        reason: "context_only",
        targetTaskId: null,
      });
      return;
    }

    const url = `${repository.url}/pull/${payload.target.number}`;
    const { RuntimeGitProvider } = await import("@/server/git/provider");
    const at = new Date().toISOString();
    const read = vi.spyOn(RuntimeGitProvider.prototype, "readForgeItem").mockResolvedValue({
      item: {
        targetKind: "pr",
        number: payload.target.number,
        title: "Fixture PR",
        state: "open",
        author: { id: "1", login: "author", bot: false },
        labels: [],
        url,
        body: "",
        createdAt: at,
        updatedAt: at,
        confidential: false,
      },
      truncated: false,
    });
    const task = taskRouter.createCaller(context(db, s.userId, s.accountId));
    try {
      const attachPr = () =>
        attachManualForgeChannel(db, { taskId: s.taskId, actorUserId: s.userId, url });
      const first = await attachPr();
      await task.detachChannel({ taskId: s.taskId, channelId: first.channelId });
      const second = await attachPr();
      expect(await channels()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: first.channelId, closedReason: "detached" }),
          expect.objectContaining({ id: second.channelId, status: "active" }),
        ]),
      );
      expect(await preview("fresh-pr-subject")).toMatchObject({
        decision: "followup",
        targetTaskId: s.taskId,
      });
    } finally {
      read.mockRestore();
    }
  });

  it("allocates consecutive priorities once for missing keys in a partial Forge catalog", async () => {
    const { target } = await setupForge("github");
    const publish = async (database: TestDb) =>
      database.transaction(async (tx) => {
        await prepareLoopSeed(tx, target);
        await seedLoopsForBinding(tx, target);
      });
    await publish(db);
    const heads = await db
      .select()
      .from(projectLoops)
      .where(eq(projectLoops.projectId, s.projectId));
    const removed = heads.filter((head) => head.systemKey !== null).slice(0, 2);
    for (const head of removed) {
      await db
        .update(projectLoops)
        .set({ deletedAt: new Date(), enabled: false })
        .where(eq(projectLoops.id, head.id));
      await db
        .update(projectSubscriptions)
        .set({ enabled: false })
        .where(eq(projectSubscriptions.loopId, head.id));
    }
    const maxPriority = Math.max(
      ...heads.filter((head) => !removed.includes(head)).map((head) => head.priority),
    );
    const observed = observeTestDatabase(pglite);
    await publish(observed.db);
    expect(
      observed.queries.filter((q) => q.sql.startsWith('insert into "project_loops"')),
    ).toHaveLength(2);
    expect(observed.queries.filter((q) => q.sql.includes('max("priority")'))).toHaveLength(1);
    const live = await db
      .select()
      .from(projectLoops)
      .where(and(eq(projectLoops.projectId, s.projectId), isNull(projectLoops.deletedAt)));
    expect(live.filter((head) => head.systemKey !== null)).toHaveLength(15);
    const replacements = live.filter((head) =>
      removed.some((old) => old.systemKey === head.systemKey),
    );
    expect(replacements.map((head) => head.priority).sort((a, b) => a - b)).toEqual([
      maxPriority + 1,
      maxPriority + 2,
    ]);
    for (const head of live.filter((head) => !replacements.includes(head)))
      expect(head).toEqual(heads.find((old) => old.id === head.id));
  });
  it("budgets a demanded unchanged full Forge catalog with 15 system keys", async () => {
    const { target } = await setupForge("github");
    const initial = observeTestDatabase(pglite);
    await initial.db.transaction(async (tx) => {
      await prepareLoopSeed(tx, target);
      await seedLoopsForBinding(tx, target);
    });
    expect(
      initial.queries.filter((q) => q.sql.startsWith('insert into "project_loops"')),
    ).toHaveLength(15);
    expect(initial.queries.filter((q) => q.sql.includes('max("priority")'))).toHaveLength(1);
    const before = await db
      .select()
      .from(projectLoops)
      .where(eq(projectLoops.projectId, s.projectId));
    expect(before.filter((head) => head.systemKey !== null)).toHaveLength(15);
    // A fresh connect publishes each seed at its latest authored version.
    const seedVersion = (key: string) =>
      before.find((head) => head.systemKey?.endsWith(`:follow-up:${key}`))?.seedVersion;
    expect(["ci", "deployment", "release", "tag", "review.submitted"].map(seedVersion)).toEqual([
      5, 3, 3, 3, 2,
    ]);
    await db.insert(integrationLoopSeedDemands).values({
      projectId: s.projectId,
      provider: "github",
      connectionKey: target.connection.connectionKey,
    });
    const observed = observeTestDatabase(pglite);
    expect(await reconcileIntegrationLoopSeeds(observed.db, { maxMs: 60_000 })).toEqual({
      attempted: 1,
      failed: 0,
    });
    expect(observed.queries).toHaveLength(275);
    expect(
      observed.queries.filter(
        (q) => q.sql.includes("for no key update nowait") && q.sql.includes('from "project_loops"'),
      ),
    ).toHaveLength(37);
    expect(
      observed.queries.some(
        (q) => q.sql.startsWith('insert into "project_loops"') || q.sql.includes('max("priority")'),
      ),
    ).toBe(false);
    expect(
      await db.select().from(projectLoops).where(eq(projectLoops.projectId, s.projectId)),
    ).toEqual(before);
  });
  it.each(
    (["review.submitted"] as const).flatMap((event) =>
      (["untouched", "disabled", "edited"] as const).map((mode) => ({ event, mode })),
    ),
  )(
    "reconciles the GitLab $event catalog upgrade once, preserving $mode owner intent",
    async ({ event, mode }) => {
      const { target } = await setupForge("gitlab");
      const { forgeSeedDefinitions } = await import("@/server/integrations/forge/seed-definitions");
      const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
      const choices = required(project?.forgeAutomation);
      const repository = {
        host: "gitlab.com",
        id: "7",
        fullPath: "acme/api",
        url: "https://gitlab.com/acme/api",
      };
      const seed = required(
        forgeSeedDefinitions(
          "gitlab",
          { id: s.projectId },
          choices,
          repository,
          { via: "pat", projectId: s.projectId },
          target.connection.connectionKey,
        ).find((seed) => seed.options.systemKey.endsWith(`:follow-up:${event}`)),
      );
      const previous = required(seed.options.previous);
      expect(previous.version).toBe(1);
      const old = await db.transaction((tx) =>
        seedProjectLoop(tx, previous.definition, s.userId, {
          ...seed.options,
          version: 1,
          previous: undefined,
        }),
      );
      const before = await caller.get({ loopId: old.id });
      if (mode === "disabled") await caller.setEnabled({ loopId: old.id, enabled: false });
      if (mode === "edited") {
        const { projectId, ...definition } = previous.definition;
        expect(projectId).toBe(s.projectId);
        await caller.publish({
          ...definition,
          loopId: old.id,
          name: "Owner-authored MR follow-up",
        });
      }
      await db.insert(integrationLoopSeedStates).values({
        projectId: s.projectId,
        provider: "gitlab",
        connectionKey: target.connection.connectionKey,
        schemaVersion: 1,
        catalogVersion: 2,
      });
      await db.delete(integrationLoopSeedDemands);
      expect(FORGE_SEED_CATALOG_VERSION).toBeGreaterThan(2);
      expect(await reconcileIntegrationLoopSeeds(db, { maxMs: 60_000 })).toEqual({
        attempted: 1,
        failed: 0,
      });
      const after = await caller.get({ loopId: old.id });
      if (mode === "edited") {
        expect(after.name).toBe("Owner-authored MR follow-up");
        expect(after.seedVersion).toBe(1);
        expect(after.revision?.config).toEqual(before.revision?.config);
        expect(after.subscription?.conditions).toEqual(before.subscription?.conditions);
      } else {
        expect(after.seedVersion).toBe(4);
        expect(after.name).toBe("MR follow-up");
        expect(after.revision?.config).toMatchObject({
          messages: {
            "gitlab.review.submitted":
              "Review {payload.reviewState} by {event.subject.actorLogin} on MR #{payload.target.number}\n{payload.url}",
          },
          channelReplies: "{event.text}",
        });
        expect(after.revision?.id).not.toBe(before.revision?.id);
        expect(after.enabled).toBe(mode !== "disabled");
        expect(after.subscription?.enabled).toBe(mode !== "disabled");
        if (mode === "disabled") expect(after.seedEnabledOverride).toBe(false);
      }
      expect((await db.select().from(integrationLoopSeedStates))[0]?.catalogVersion).toBe(
        FORGE_SEED_CATALOG_VERSION,
      );
      const counts = await tableCounts();
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
      expect(await tableCounts()).toEqual(counts);
    },
  );
  it.each([
    ["github", 1, false],
    ["gitlab", 1, false],
    ["github", 2, false],
    ["gitlab", 2, false],
    ["github", 2, true],
    ["gitlab", 2, true],
  ] as const)(
    "reconciles %s issue-label seed v%s to conditions while preserving edits=%s",
    async (provider, version, edited) => {
      const { target } = await setupForge(provider);
      const seed = createForgeSeedLoops(provider);
      await db.transaction((tx) => seed(tx, target));
      const heads = await caller.list({ projectId: s.projectId });
      expect(heads.filter((head) => head.systemKey !== null)).toHaveLength(15);
      const head = required(heads.find((head) => head.systemKey?.endsWith(":issue-label")));
      const old = await caller.publish({
        loopId: head.id,
        name: edited
          ? "Custom label"
          : version === 1
            ? `${provider === "github" ? "GitHub" : "GitLab"} Issue labeled unc`
            : "Issue labeled unc",
        action: "create",
        runAsUserId: s.userId,
        workflowId: s.workflowId,
        runtimeId,
        trigger: {
          provider,
          eventTypes: [`${provider}.issue.updated`],
          authorityConfig: {
            via: "pat",
            projectId: s.projectId,
            repository: { host: provider === "github" ? "github.com" : "gitlab.com", id: "7" },
          },
          filter: { subject: { action: "labeled", label: edited ? "custom" : "unc" } },
        },
        config: {
          title: "{payload.title}",
          brief: "{payload.body}",
          content: "{payload.body}",
          product: "code",
          followups: {
            repeats: { enabled: false, message: "" },
            replies: { enabled: true, message: "{event.text}" },
          },
          channels: [{ triggerOrigin: true, result: true }],
        },
      });
      await db
        .update(projectLoops)
        .set({
          seedVersion: version,
          seedDefinitionHash: null,
          enabled: false,
        })
        .where(eq(projectLoops.id, head.id));
      await db
        .update(projectSubscriptions)
        .set({ enabled: false })
        .where(eq(projectSubscriptions.loopId, head.id));
      await db.transaction((tx) => seed(tx, target));
      const after = await caller.get({ loopId: head.id });
      expect(after.enabled).toBe(false);
      expect(after.subscription?.enabled).toBe(false);
      if (edited) {
        expect(after.revision?.id).toBe(old.revisionId);
        expect(after.name).toBe("Custom label");
        expect(after.subscription?.filter).toEqual({
          subject: { action: "labeled", label: "custom" },
        });
        expect(after.seedVersion).toBe(version);
      } else {
        expect(after.seedVersion).toBe(4);
        expect(after.revision?.id).not.toBe(old.revisionId);
        expect(after.subscription?.filter).toEqual({});
        expect(after.subscription?.conditions).toEqual([
          { path: "payload.action", op: "in", value: ["labeled", "open"] },
          { path: "payload.label", op: "eq", value: "unc" },
        ]);
      }
      const counts = await tableCounts();
      await db.transaction((tx) => seed(tx, target));
      expect(await tableCounts()).toEqual(counts);
      expect(
        (await caller.list({ projectId: s.projectId })).filter((row) => row.systemKey !== null),
      ).toHaveLength(15);
    },
  );
  it.each([
    ["github", 1],
    ["gitlab", 1],
    ["github", 2],
    ["gitlab", 2],
  ] as const)(
    "upgrades an untouched %s CI seed version %s to summary-only failed-head delivery",
    async (provider, version) => {
      const { target } = await setupForge(provider);
      const seed = createForgeSeedLoops(provider);
      await db.transaction((tx) => seed(tx, target));
      const head = required(
        (
          await db
            .select()
            .from(projectLoops)
            .where(
              sql`${projectLoops.systemKey} like ${`forge:${provider}:pat:${s.projectId}:repo:%:follow-up:ci`}`,
            )
        )[0],
      );
      const old = await caller.publish({
        loopId: head.id,
        // Legacy seed versions carry the pre-rename name.
        name: `${provider === "github" ? "GitHub" : "GitLab"} CI/deploy for task commits follow-up — ci`,
        action: "follow_up",
        runAsUserId: s.userId,
        trigger: {
          provider,
          eventTypes: [`${provider}.ci`],
          authorityConfig: {
            via: "pat",
            projectId: s.projectId,
            repository: { host: provider === "github" ? "github.com" : "gitlab.com", id: "7" },
          },
          ...(version === 2
            ? { conditions: [{ path: "payload.outcome", op: "eq" as const, value: "failed" }] }
            : {}),
        },
        config: {
          ownerResolver: "task_code",
          channelReplies: "{event.text}",
          messages: {
            [`${provider}.ci`]:
              version === 1
                ? "{event.text}"
                : "{event.text}\n\n{payload.failureSummary}\n\n{payload.uploadRefs}",
          },
          attachAsChannel: false,
          afterClose: version === 1 ? { mode: "reopen", ttlDays: 7 } : { mode: "stop", ttlDays: 0 },
        },
      });
      await db
        .update(projectLoops)
        .set({
          seedVersion: version === 1 ? null : version,
          seedDefinitionHash: null,
          enabled: false,
        })
        .where(eq(projectLoops.id, head.id));
      await db
        .update(projectSubscriptions)
        .set({ enabled: false })
        .where(eq(projectSubscriptions.loopId, head.id));
      await db.transaction((tx) => seed(tx, target));
      const upgraded = await caller.get({ loopId: head.id });
      expect(upgraded).toMatchObject({
        enabled: false,
        name: "CI failure follow-up",
        seedVersion: 5,
        subscription: {
          enabled: false,
          conditions: [{ path: "payload.outcome", op: "eq", value: "failed" }],
        },
        revision: { config: { afterClose: { mode: "stop", ttlDays: 0 } } },
      });
      expect(upgraded.revision?.id).not.toBe(old.revisionId);
      const counts = await tableCounts();
      await db.transaction((tx) => seed(tx, target));
      expect(await tableCounts()).toEqual(counts);
    },
  );

  it.each(["github", "gitlab"] as const)(
    "renders only the failure summary, with its own attachment links, in the seeded %s CI message",
    async (provider) => {
      const { target } = await setupForge(provider);
      await db.transaction((tx) => createForgeSeedLoops(provider)(tx, target));
      const heads = await caller.list({ projectId: s.projectId });
      const ci = required(heads.find((head) => head.systemKey?.endsWith(":follow-up:ci")));
      const detail = await caller.get({ loopId: ci.id });
      const config = required(detail.revision).config;
      if (config.action !== "follow_up") throw new Error("Expected CI follow-up");
      const logRef = "upload://11111111-1111-4111-8111-111111111111";
      const summary = `${"diagnostic".repeat(900)}\n- tests — [ci-tests-1.log](${logRef})`;
      const { render } = await import("@/server/integrations/routing/template-language/render");
      const message = render(
        required(config.messages[`${provider}.ci`]),
        {
          event: { text: summary },
          payload: { failureSummary: summary, uploadRefs: `[ci-tests-1.log](${logRef})` },
        },
        { mode: "markdown" },
      ).text;
      expect(message.split(logRef)).toHaveLength(2);
      expect(message.split("diagnostic".repeat(900))).toHaveLength(2);
    },
  );

  function expectPublicPreview(value: JsonValue) {
    if (Array.isArray(value)) {
      for (const child of value) expectPublicPreview(child);
    } else if (isJsonObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        expect(["authority", "frozen", "secretId", "secretUpdatedAt"]).not.toContain(key);
        expectPublicPreview(child);
      }
    }
  }
  it.each(["github", "gitlab"] as const)(
    "previews the seeded %s label and commandless CI using the admitted subject without leaking authority",
    async (provider) => {
      const { target, client } = await setupForge(provider);
      await db.transaction((tx) => createForgeSeedLoops(provider)(tx, target));
      const heads = await caller.list({ projectId: s.projectId });
      const label = required(heads.find((head) => head.systemKey?.endsWith(":issue-label")));
      const ci = required(heads.find((head) => head.systemKey?.endsWith(":follow-up:ci")));
      const catalog = await caller.triggerCatalog({ projectId: s.projectId });
      const types = required(catalog.providers.find((choice) => choice.id === provider)).types;
      const issueType = required(types.find((type) => type.type === `${provider}.issue.updated`));
      const ciType = required(types.find((type) => type.type === `${provider}.ci`));
      const payload = required(issueType.testMatchSample?.payload);
      const before = await tableCounts();
      const result = await caller.testMatch({ loopId: label.id, payload });
      expect(result).toMatchObject({
        decision: "created",
        winningLoopId: label.id,
        check: { status: "allowed", reason: null },
      });
      expect(result.channels).toHaveLength(1);
      expect(result.channels[0]?.destination).toEqual(
        projectForgeCoordinates(required(result.channels[0]).destination),
      );
      expectPublicPreview(jsonValueSchema.parse(JSON.parse(JSON.stringify(result))));
      expect(await tableCounts()).toEqual(before);
      expect(issueType.carriesCommand).toBe(true);
      expect(ciType.carriesCommand).toBe(false);
      expect(ciType.eventEnvelopeSchema.properties).not.toHaveProperty("command");
      expect(ciType.catalogPayloadSchema?.properties).not.toHaveProperty("command");
      // Missing changed-label evidence is a valid sample, not an inferred label change.
      const withoutLabel = jsonValueSchema.parse(JSON.parse(JSON.stringify(payload)));
      if (!isJsonObject(withoutLabel)) throw new Error("Expected issue payload");
      delete withoutLabel.label;
      expect((await caller.testMatch({ loopId: label.id, payload: withoutLabel })).decision).toBe(
        "ignored",
      );
      await db.insert(gitPushRequests).values({
        id: randomUUID(),
        taskId: s.taskId,
        projectId: s.projectId,
        runtimeId: "fixture-runtime",
        coordinatorAgentId: s.coordinator.id,
        repoUrl: `https://${provider === "github" ? "github.com" : "gitlab.com"}/acme/api`,
        forgeRepoId: "7",
        gitProvider: provider,
        defaultBranch: "main",
        branch: "feature/test",
        origin: "manual",
        timeoutSeconds: 60,
        deadlineAt: new Date(Date.now() + 60000),
        state: "succeeded",
        completedAt: new Date(),
        headSha: "a".repeat(40),
      });
      const { insertArtifact } = await import("@/server/engine/artifacts");
      await insertArtifact(
        db,
        {
          id: randomUUID(),
          taskId: s.taskId,
          type: "branch-pushed",
          refData: {
            repository: {
              provider,
              host: provider === "github" ? "github.com" : "gitlab.com",
              forgeRepoId: "7",
            },
            branch: "feature/test",
            sha: "a".repeat(40),
            headBranch: "feature/test",
            headSha: "a".repeat(40),
            ciRun: {
              pipelineId: 123,
              jobs: { "123/ci": { id: 456, name: "CI", status: "success" } },
            },
          },
        },
        { repositoryHeadAdvance: false },
      );
      const beforeMachine = await tableCounts();
      const ciPayload = required(ciType.testMatchSample?.payload);
      const machine = await caller.testMatch({ loopId: ci.id, payload: ciPayload });
      expect(machine).toMatchObject({
        decision: "followup",
        targetTaskId: s.taskId,
        runAsUserId: s.userId,
      });
      expectPublicPreview(jsonValueSchema.parse(JSON.parse(JSON.stringify(machine))));
      expect(await tableCounts()).toEqual(beforeMachine);
      await expect(
        caller.testMatch({ loopId: ci.id, payload: ciPayload, sample: { command: {} } }),
      ).rejects.toThrow("does not carry a command");
      await expect(
        caller.testMatch({ loopId: label.id, payload, sample: { command: {} } }),
      ).rejects.toThrow("Invalid sample command");
      const authority = {
        ...forgeAuthority(provider),
        accountId: s.accountId,
        config: { via: "pat" as const, projectId: s.projectId },
        repository: {
          ...forgeAuthority(provider).repository,
          host: provider === "github" ? "github.com" : "gitlab.com",
          url: `https://${provider === "github" ? "github.com" : "gitlab.com"}/acme/api`,
        },
      };
      const issue = getIntegrationProvider(provider).eventTypes[`${provider}.issue.updated`];
      if (!issue?.normalizeSample) throw new Error("Missing pure sample normalizer");
      for (const confidential of [false, true]) {
        if (!isJsonObject(payload)) throw new Error("Expected issue payload");
        const admitted = occurrence(
          { authority, receivedAt: new Date() },
          {
            type: "issue.updated",
            objectId: "issue:13",
            revision: "revision",
            actorId: "1",
            label: "unc",
            payload: forgePayloadSchema.parse({ ...payload, confidential }),
          },
        );
        expect(issue.normalizeSample(admitted.payload).subject).toEqual(admitted.envelope.subject);
        expect(issue.normalizeSample(admitted.payload).subject).toMatchObject({
          action: "labeled",
          label: "unc",
          labels: ["unc"],
          confidential,
          repoId: "7",
          repoPath: "acme/api",
        });
      }
      const pushType = required(types.find((type) => type.type === `${provider}.push`));
      const push = occurrence(
        { authority, receivedAt: new Date() },
        {
          type: "push",
          objectId: "refs/heads/feature/test",
          revision: "revision",
          actorId: "1",
          machine: true,
          payload: forgePayloadSchema.parse(required(pushType.testMatchSample?.payload)),
        },
      );
      const spec = required(getIntegrationProvider(provider).eventTypes[`${provider}.push`]);
      expect(spec.normalizeSample?.(push.payload).subject).toEqual(push.envelope.subject);
      expect(push.envelope.subject).toMatchObject({
        branch: "feature/test",
        repoId: "7",
        repoPath: "acme/api",
      });
      const frozen = required(
        await freezeForgeConnection(db, {
          accountId: s.accountId,
          projectId: s.projectId,
          provider,
          config: { via: "pat", projectId: s.projectId },
          repository: authority.repository,
        }),
      );
      const redelivery = occurrence(
        { authority: frozen, receivedAt: new Date() },
        {
          type: "issue.updated",
          objectId: "issue:13",
          revision: "stable-replay",
          discriminator: "unc",
          label: "unc",
          actorId: "1",
          payload: forgePayloadSchema.parse(payload),
        },
      );
      const retainedPayload = { ...forgePayloadSchema.parse(redelivery.payload) };
      if ("label" in retainedPayload) delete retainedPayload.label;
      const retained = await db.transaction((tx) =>
        admitInboxOccurrence(tx, { ...redelivery, payload: retainedPayload }),
      );
      const replay = await db.transaction((tx) => admitInboxOccurrence(tx, redelivery));
      expect(replay).toMatchObject({
        duplicate: true,
        conflict: false,
        receiptId: retained.receiptId,
      });
      expect(client.getCommentTarget).not.toHaveBeenCalled();
      expect(client.getCollaboratorPermission).not.toHaveBeenCalled();
      expect(client.listOpenPullRequestsByHead).not.toHaveBeenCalled();
    },
  );
  it("accepts a ULID Slack integration and factual bot principal in read-only preview", async () => {
    const { integration } = await seedSlackIntegration(db, s);
    expect(integration.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    const created = await caller.create({
      ...definition(),
      config: { title: "Bot preview", channels: [{ triggerOrigin: true, result: true }] },
      trigger: {
        provider: "slack",
        eventTypes: ["slack.mention"],
        authorityConfig: { connectionId: integration.id },
      },
    });
    const before = await tableCounts();
    const result = await caller.testMatch({
      loopId: created.id,
      payload: { channelId: "C_SAMPLE", ts: "1.0" },
      sample: {
        integrationId: integration.id,
        actor: { providerUserId: "U_EXTERNAL", bot: true, botPrincipal: { userId: "U_EXTERNAL" } },
      },
    });
    expect(result).toMatchObject({ decision: "ignored", reason: "bot_actor" });
    expect(result.check.status).toBe("allowed");
    expect(await tableCounts()).toEqual(before);
    expect(await db.select().from(integrationChannelContext)).toHaveLength(0);
  });
  it("keeps a Slack preview public without changing its permission evidence", async () => {
    const { integration } = await seedSlackIntegration(db, s);
    const created = await caller.create({
      ...definition(),
      config: { title: "Slack preview", channels: [{ triggerOrigin: true, result: true }] },
      trigger: {
        provider: "slack",
        eventTypes: ["slack.mention"],
        authorityConfig: { connectionId: integration.id },
      },
    });
    const result = await caller.testMatch({
      loopId: created.id,
      payload: { channelId: "C_SAMPLE", ts: "1.0" },
      sample: { command: { addressed: true, verb: "implement", projectSlug: "", roles: [] } },
    });
    expect(result.check.status).toBe("allowed");
    expectPublicPreview(jsonValueSchema.parse(JSON.parse(JSON.stringify(result))));
  });
  it.each(["github", "gitlab"] as const)(
    "lists and publishes %s PAT seeds with machine Run-as and preserves edits on reseed",
    async (provider) => {
      const { target, client } = await setupForge(provider);
      const seed = createForgeSeedLoops(provider);
      await db.transaction((tx) => seed(tx, target));
      const heads = await db
        .select()
        .from(projectLoops)
        .where(and(eq(projectLoops.projectId, s.projectId), isNull(projectLoops.deletedAt)));
      const seeded = heads.filter((head) => head.systemKey?.startsWith(`forge:${provider}:`));
      expect(seeded).toHaveLength(15);
      const revisions = await db.select().from(projectLoopRevisions);
      const subscriptions = await db
        .select()
        .from(projectSubscriptions)
        .where(eq(projectSubscriptions.provider, provider));
      expect(subscriptions.flatMap((row) => row.eventTypes)).toEqual(
        expect.arrayContaining([
          `${provider}.comment.created`,
          `${provider}.issue.updated`,
          `${provider}.pr.updated`,
          `${provider}.review.submitted`,
          `${provider}.ci`,
          `${provider}.deployment`,
          `${provider}.release`,
          `${provider}.tag`,
        ]),
      );
      expect(subscriptions.flatMap((row) => row.eventTypes)).not.toContain(`${provider}.push`);
      for (const head of seeded) {
        const revision = required(
          revisions.find((revision) => revision.id === head.currentRevisionId),
        );
        const subscription = required(subscriptions.find((sub) => sub.loopId === head.id));
        expect(revision.runAsUserId).toBe(s.userId);
        expect(revision.config.trigger.eventTypes).toEqual(subscription.eventTypes);
        expect(Object.keys(revision.config.trigger.payloadSchemas)).toEqual(
          subscription.eventTypes,
        );
        if (revision.config.action === "follow_up") {
          if (subscription.eventTypes.includes(`${provider}.ci`)) {
            expect(head.seedVersion).toBe(5);
            expect(subscription.conditions).toEqual([
              { path: "payload.outcome", op: "eq", value: "failed" },
            ]);
            expect(revision.config.afterClose).toEqual({ mode: "stop", ttlDays: 0 });
            expect(revision.config.messages[`${provider}.ci`]).toBe("{payload.failureSummary}");
          }
          if (
            subscription.eventTypes.some((type) =>
              [`${provider}.deployment`, `${provider}.release`, `${provider}.tag`].includes(type),
            )
          )
            expect(revision.config.afterClose).toEqual({ mode: "reopen", ttlDays: 7 });
          expect(Object.keys(revision.config.messages)).toEqual(subscription.eventTypes);
          expect(revision.config.channelReplies).toBe("{event.text}");
          expect(
            Object.values(revision.config.messages).every((message) => message.length > 0),
          ).toBe(true);
        }
      }
      expect(seeded.map((head) => head.name)).toEqual(
        expect.arrayContaining([
          "@unc implement",
          "@unc collab",
          "Issue labeled unc",
          `${provider === "github" ? "PR" : "MR"} follow-up`,
          "CI failure follow-up",
          "Deployment follow-up",
          "Release follow-up",
          "Tag follow-up",
        ]),
      );
      const options = await caller.listConnections({
        projectId: s.projectId,
        authorityKind: `${provider}_repository`,
        eventType: `${provider}.comment.created`,
      });
      expect(options).toMatchObject([
        {
          key: target.connection.connectionKey,
          eventAvailability: { [`${provider}.comment.created`]: { state: "available" } },
        },
      ]);
      const edited = seeded.find((head) => head.action === "create");
      if (!edited) throw new Error("missing editable seed");
      const subscription = subscriptions.find((sub) => sub.loopId === edited.id);
      if (!subscription) throw new Error("missing seed subscription");
      await caller.publish({
        loopId: edited.id,
        name: "My customized seed",
        action: "create",
        workflowId: s.workflowId,
        runtimeId,
        runAsUserId: s.userId,
        trigger: {
          provider,
          eventTypes: subscription.eventTypes,
          authorityConfig: {
            via: "pat",
            projectId: s.projectId,
            repository: { host: provider === "github" ? "github.com" : "gitlab.com", id: "7" },
          },
        },
        config: { title: "My customized title" },
      });
      const [published] = await db
        .select()
        .from(projectLoops)
        .where(eq(projectLoops.id, edited.id));
      await db.update(projectLoops).set({ enabled: false }).where(eq(projectLoops.id, edited.id));
      await db.transaction((tx) => seed(tx, target));
      const [retained] = await db.select().from(projectLoops).where(eq(projectLoops.id, edited.id));
      expect(retained).toMatchObject({
        name: "My customized seed",
        enabled: false,
        currentRevisionId: published?.currentRevisionId,
      });
      expect(
        (await db.select().from(projectLoops)).filter((head) =>
          head.systemKey?.startsWith(`forge:${provider}:`),
        ),
      ).toHaveLength(15);
      expect(
        await db
          .select()
          .from(integrationConnectionDefaults)
          .where(eq(integrationConnectionDefaults.provider, provider)),
      ).toMatchObject([{ defaultProjectId: s.projectId }]);
      expect(client.getCommentTarget).not.toHaveBeenCalled();
      expect(client.getCollaboratorPermission).not.toHaveBeenCalled();
    },
  );
  it.each(["github", "gitlab"] as const)(
    "round-trips every seeded %s machine follow-up through the real editor and publication",
    async (provider) => {
      const { target } = await setupForge(provider);
      await db.transaction((tx) => createForgeSeedLoops(provider)(tx, target));
      const catalog = await caller.triggerCatalog({ projectId: s.projectId });
      const choice = required(catalog.providers.find((row) => row.id === provider));
      const heads = await db
        .select()
        .from(projectLoops)
        .where(and(eq(projectLoops.projectId, s.projectId), isNull(projectLoops.deletedAt)));
      expect(heads.some((row) => row.systemKey?.endsWith(":follow-up:push"))).toBe(false);
      for (const type of ["ci", "deployment", "release", "tag"]) {
        const eventType = `${provider}.${type}`;
        expect(
          required(choice.types.find((row) => row.type === eventType)).machineAuthenticated,
        ).toBe(true);
        const head = required(heads.find((row) => row.systemKey?.endsWith(`:follow-up:${type}`)));
        const original = await caller.get({ loopId: head.id });
        const state = loopStateFromPublic(original);
        expect(state.runAsUserId).toBe(s.userId);
        const definition = loopDefinitionFromState(
          s.projectId,
          {
            ...state,
            name: `Edited ${type}`,
            messages: { ...state.messages, [eventType]: `Edited ${type} at {payload.headSha}` },
          },
          catalog,
        );
        expect(definition.runAsUserId).toBe(s.userId);
        const { projectId, ...publication } = definition;
        expect(projectId).toBe(s.projectId);
        await caller.publish({ loopId: head.id, ...publication });
        const saved = await caller.get({ loopId: head.id });
        expect(saved.revision).toMatchObject({
          runAsUserId: s.userId,
          revisionNumber: required(original.revision).revisionNumber + 1,
          config: { messages: { [eventType]: `Edited ${type} at {payload.headSha}` } },
        });
        const created = await caller.create({ ...definition, name: `New ${type}` });
        expect((await caller.get({ loopId: created.id })).revision?.runAsUserId).toBe(s.userId);
      }
      // The forge catalogue seeds no push follow-up; owners author one in the editor.
      const pushType = `${provider}.push`;
      expect(required(choice.types.find((row) => row.type === pushType)).machineAuthenticated).toBe(
        true,
      );
      const tagHead = required(heads.find((row) => row.systemKey?.endsWith(":follow-up:tag")));
      const tagState = loopStateFromPublic(await caller.get({ loopId: tagHead.id }));
      const pushDefinition = loopDefinitionFromState(
        s.projectId,
        {
          ...tagState,
          name: "Authored push",
          eventTypes: [pushType],
          conditions: [],
          messages: { [pushType]: "Pushed {payload.headSha}" },
        },
        catalog,
      );
      const pushLoop = await caller.create(pushDefinition);
      expect((await caller.get({ loopId: pushLoop.id })).revision).toMatchObject({
        runAsUserId: s.userId,
        config: { messages: { [pushType]: "Pushed {payload.headSha}" } },
      });
    },
  );
  it.each(["github", "gitlab"] as const)(
    "creates, publishes and matches typed %s boolean and free-form labels filters",
    async (provider) => {
      await setupForge(provider);
      const catalog = await caller.triggerCatalog({ projectId: s.projectId });
      const choice = required(catalog.providers.find((row) => row.id === provider));
      const eventType = required(
        choice.types.find((row) => row.type === `${provider}.issue.updated`),
      );
      const confidential = required(
        eventType.filterFields?.find((field) => field.key === "subject.confidential"),
      );
      const labels = required(
        eventType.filterFields?.find((field) => field.key === "subject.labels"),
      );
      expect(confidential.kind).toBe("boolean");
      expect(labels.kind).toBe("tags");
      let state: LoopEditorState = {
        ...selectLoopProvider(newLoopEditorState("create", s.userId), choice),
        name: "Typed forge filters",
        title: "Filtered issue",
        workflowId: s.workflowId,
        runtimeId,
        authorityConfig: {
          via: "pat",
          projectId: s.projectId,
          repository: { host: provider === "github" ? "github.com" : "gitlab.com", id: "7" },
        },
        eventTypes: [eventType.type],
      };
      state = withFilterField(state, labels, ["bug", "team, infrastructure"]);
      expect(parseAdvancedFilter(state.filterJson)).toEqual({
        subject: { labels: ["bug", "team, infrastructure"] },
      });
      const arbitrary = await caller.create(loopDefinitionFromState(s.projectId, state, catalog));
      expect((await caller.get({ loopId: arbitrary.id })).subscription?.filter).toEqual({
        subject: { labels: ["bug", "team, infrastructure"] },
      });
      const valid = loopDefinitionFromState(s.projectId, state, catalog);
      for (const filter of [{ subject: { confidential: "true" } }, { subject: { labels: [1] } }]) {
        await expect(
          caller.create({ ...valid, trigger: { ...valid.trigger, filter } }),
        ).rejects.toThrow();
      }
      state = withFilterField(state, labels, ["bug", "release"]);
      for (const value of [true, false]) {
        state = withFilterField(state, confidential, value);
        const created = await caller.create(loopDefinitionFromState(s.projectId, state, catalog));
        let saved = await caller.get({ loopId: created.id });
        expect(saved.subscription?.filter).toEqual({
          subject: { labels: ["bug", "release"], confidential: value },
        });
        let loaded = loopStateFromPublic(saved);
        expect(filterFieldValue(parseAdvancedFilter(loaded.filterJson), confidential.key)).toBe(
          value,
        );
        const filter = required(saved.subscription).filter;
        expect(
          matchesFilter(filter, { subject: { labels: ["bug", "release"], confidential: value } }),
        ).toBe(true);
        for (const mismatch of [["bug"], ["bug", "release", "extra"], ["release", "bug"]])
          expect(
            matchesFilter(filter, { subject: { labels: mismatch, confidential: value } }),
          ).toBe(false);
        expect(
          matchesFilter(filter, { subject: { labels: ["bug", "release"], confidential: !value } }),
        ).toBe(false);
        expect(
          matchesFilter(filter, {
            subject: { labels: ["bug", "release"], confidential: String(value) },
          }),
        ).toBe(false);
        loaded = withFilterField(loaded, confidential, !value);
        const { projectId: ignoredProject, ...publication } = loopDefinitionFromState(
          s.projectId,
          loaded,
          catalog,
        );
        expect(ignoredProject).toBe(s.projectId);
        await caller.publish({ loopId: created.id, ...publication });
        saved = await caller.get({ loopId: created.id });
        expect(saved.subscription?.filter).toEqual({
          subject: { labels: ["bug", "release"], confidential: !value },
        });
        loaded = clearFilterField(loaded, confidential.key);
        expect(parseAdvancedFilter(loaded.filterJson)).toEqual({
          subject: { labels: ["bug", "release"] },
        });
        loaded = withFilterField(withFilterField(loaded, confidential, value), labels, []);
        expect(parseAdvancedFilter(loaded.filterJson)).toEqual({
          subject: { confidential: value },
        });
        loaded = clearFilterField(withFilterField(loaded, labels, ["arbitrary,label"]), labels.key);
        expect(parseAdvancedFilter(loaded.filterJson)).toEqual({
          subject: { confidential: value },
        });
        loaded = clearFilterField(loaded, confidential.key);
        const { projectId: clearedProject, ...cleared } = loopDefinitionFromState(
          s.projectId,
          loaded,
          catalog,
        );
        expect(clearedProject).toBe(s.projectId);
        await caller.publish({ loopId: created.id, ...cleared });
        const unrestricted = required(
          (await caller.get({ loopId: created.id })).subscription,
        ).filter;
        expect(unrestricted).toEqual({});
        expect(matchesFilter(unrestricted, {})).toBe(true);
      }
    },
  );
  it("reconciliation retains the explicitly chosen principal after membership removal", async () => {
    const { target } = await setupForge("github");
    const result = await createForgeSeedTargetLister("github")(db, { limit: 10 });
    expect(result.targets).toContainEqual(target);
    expect(result.nextCursor).toBeNull();
    await db.delete(members).where(eq(members.userId, s.userId));
    expect((await createForgeSeedTargetLister("github")(db, { limit: 10 })).targets).toContainEqual(
      target,
    );
  });
});

describe("multi-event Events availability", () => {
  it("projects selected per-event diagnostics, worst state and inactive connections without provider I/O", async () => {
    const provider = `availability-${randomUUID()}`;
    const base = required(getIntegrationProvider("fixture").eventTypes.fresh);
    const available: EventAvailability = {
      state: "available",
      reasonCode: null,
      message: null,
      checkedAt: null,
    };
    const unknown: EventAvailability = {
      state: "unknown",
      reasonCode: "runtime_offline",
      message: "Reconnect the runtime",
      checkedAt: null,
    };
    const unavailable: EventAvailability = {
      state: "unavailable",
      reasonCode: "permission_missing",
      message: "Grant event access",
      checkedAt: "2026-10-23T20:00:00Z",
    };
    let states: Record<string, EventAvailability> = {
      one: available,
      two: available,
      three: available,
      unrelated: unavailable,
    };
    const read = vi.fn((key: string, type: string) => {
      expect(key).toBe(apiKeyId);
      return Promise.resolve(required(states[type]));
    });
    const eventTypes: Record<string, EventTypeSpec> = {};
    for (const type of ["one", "two", "three", "unrelated"])
      eventTypes[type] = {
        ...base,
        type,
        availability: (_tx, input) => read(input.connection.key, type),
      };
    registerIntegrationProvider({ id: provider, source: "webhook", eventTypes });
    const authority = getAuthorityKind("fixture_api_key");
    const original = Object.getOwnPropertyDescriptor(authority, "listConnections");
    let active = true;
    authority.listConnections = () =>
      Promise.resolve(
        active
          ? [
              {
                key: apiKeyId,
                label: "Selected connection",
                provider,
                authorityConfig: { id: apiKeyId },
              },
            ]
          : [],
      );
    try {
      const created = await caller.create({
        ...definition(),
        trigger: {
          provider,
          eventTypes: ["one", "two", "three"],
          authorityConfig: { id: apiKeyId },
        },
      });
      for (const [next, worst] of [
        [{ one: available, two: available, three: available }, available],
        [{ one: available, two: unknown, three: available }, unknown],
        [{ one: available, two: unknown, three: unavailable }, unavailable],
      ] as const) {
        states = { ...next, unrelated: unavailable };
        const result = await caller.listEvents({ loopId: created.id });
        expect(result.eventAvailability).toEqual(next);
        expect(result.availability).toEqual(worst);
        expect(result.events).toEqual([]);
      }
      active = false;
      read.mockClear();
      const inactive = await caller.listEvents({ loopId: created.id });
      const diagnostic = {
        state: "unavailable",
        reasonCode: "connection_inactive",
        message: "Connection is unavailable",
        checkedAt: null,
      };
      expect(inactive.eventAvailability).toEqual({
        one: diagnostic,
        two: diagnostic,
        three: diagnostic,
      });
      expect(inactive.availability).toEqual(diagnostic);
      expect(read).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(authority, "listConnections", original);
      else delete authority.listConnections;
    }
  });
});

it("bounds Events payloads and projects frozen coordinates for every project member", async () => {
  const provider = `private-events-${randomUUID()}`;
  const base = required(getIntegrationProvider("fixture").eventTypes.fresh);
  const kind = required(getIntegrationProvider("fixture-channel").channelKinds?.thread);
  const coordinates = {
    connectionKey: apiKeyId,
    host: "github.com",
    repoId: "7",
    repoPath: "acme/api",
    targetKind: "issue",
    number: 13,
    confidential: true,
    authority: { ...forgeAuthority(), secretId: "sensitive-frozen-authority" },
  };
  let permitted = true;
  const publicPayload = vi.fn(() => ({
    coordinates,
    message: "x".repeat(5000),
    token: "hidden-provider-token",
    nested: [{ coordinates }],
  }));
  registerIntegrationProvider({
    id: provider,
    source: "webhook",
    eventTypes: { fresh: { ...base, publicPayload } },
    deriveTriggerChannel: () => ({
      provider,
      kind: "thread",
      destination: coordinates,
      result: true,
      triggerOrigin: true,
    }),
    channelKinds: {
      thread: {
        ...kind,
        projectCoordinates: projectForgeCoordinates,
        privateAccess: {
          prepare: () => Promise.resolve({ allowed: true }),
          verify: () => Promise.resolve(permitted),
        },
      },
    },
  });
  const created = await caller.create({
    ...definition(),
    trigger: { provider, eventTypes: ["fresh"], authorityConfig: { id: apiKeyId } },
  });
  const value = fixtureOccurrence(s.accountId, apiKeyId, { provider });
  value.envelope = {
    ...value.envelope,
    provider,

    text: "private source prose",
    subject: { coordinates },
  };
  value.payload = { coordinates, message: "retained private payload" };
  const admitted = await db.transaction((tx) => admitInboxOccurrence(tx, value));
  const deliveryId = required(admitted.deliveryId);
  await db
    .update(integrationInboxDeliveries)
    .set({
      status: "settled",
      decision: "ignored",
      selectedLoopId: created.id,
      selectedRevisionId: created.revisionId,
      preparedOccurrence: { envelope: value.envelope, payload: value.payload },
    })
    .where(eq(integrationInboxDeliveries.id, deliveryId));
  const allowed = await caller.listEvents({ loopId: created.id });
  const event = required(allowed.events[0]);
  expect(event).toMatchObject({
    inbox: {
      payload: {
        message: "x".repeat(1024),
        token: "[redacted]",
        coordinates: projectForgeCoordinates(coordinates),
      },
    },
  });
  expect(
    new TextEncoder().encode(JSON.stringify(event.inbox.payload)).byteLength,
  ).toBeLessThanOrEqual(PUBLIC_PAYLOAD_MAX_BYTES);
  expect(event.preparedOccurrence?.payload).toEqual({
    coordinates: projectForgeCoordinates(coordinates),
    message: "retained private payload",
  });
  expect(JSON.stringify(allowed)).not.toContain('"authority":');
  expect(JSON.stringify(allowed)).not.toContain("sensitive-frozen-authority");
  expect(JSON.stringify(allowed)).not.toContain("hidden-provider-token");
  publicPayload.mockClear();
  permitted = false;
  const denied = await caller.listEvents({ loopId: created.id });
  expect(denied.events).toEqual(allowed.events);
  expect(JSON.stringify(denied)).toContain("private source prose");
  expect(JSON.stringify(denied)).toContain("retained private payload");
  expect(JSON.stringify(denied)).not.toContain("sensitive-frozen-authority");
  expect(publicPayload).toHaveBeenCalled();
  permitted = true;
  publicPayload.mockImplementation(() => ({
    coordinates,
    message: "x".repeat(5000),
    token: "hidden-provider-token",
    nested: Array.from({ length: 100 }, () => ({ coordinates, message: "x".repeat(5000) })),
  }));
  const oversized = await caller.listEvents({ loopId: created.id });
  expect(oversized.events[0]?.inbox.payload).toBe("[payload omitted: size limit]");
});

it.each(["unregistered", "throw", "sql"] as const)(
  "keeps unknown %s connection diagnostics fail-closed without aborting the parent transaction",
  async (mode) => {
    const { connectionEventAvailability } =
      await import("@/server/integrations/routing/event-availability");
    const provider = `diagnostic-${randomUUID()}`;
    if (mode !== "unregistered") {
      const base = required(getIntegrationProvider("fixture").eventTypes.fresh);
      registerIntegrationProvider({
        id: provider,
        source: "webhook",
        eventTypes: {
          fresh: {
            ...base,
            availability: async (tx) => {
              if (mode === "throw") throw new Error("diagnostic unavailable");
              await tx.execute(sql`select 1 / 0`);
              return { state: "available", reasonCode: null, message: null, checkedAt: null };
            },
          },
        },
      });
    }
    const result = await db.transaction(async (tx) => {
      const diagnostic = await connectionEventAvailability(tx, {
        accountId: s.accountId,
        projectId: s.projectId,
        authorityKind: "fixture_api_key",
        eventType: "fresh",
        connection: {
          provider,
          key: apiKeyId,
          label: "Diagnostic fixture",
          authorityConfig: { id: apiKeyId },
        },
      });
      await tx
        .update(projects)
        .set({ slug: "diagnostic-parent-survived" })
        .where(eq(projects.id, s.projectId));
      return diagnostic;
    });
    expect(result).toEqual({
      fresh: {
        state: "unknown",
        reasonCode: "availability_unknown",
        message: "Event availability could not be determined",
        checkedAt: null,
      },
    });
    expect((await db.select().from(projects).where(eq(projects.id, s.projectId)))[0]?.slug).toBe(
      "diagnostic-parent-survived",
    );
  },
);

describe("explicit forge automation Connect", () => {
  let runtimeId: string;
  beforeEach(async () => {
    ({ runtimeId } = await createTestRuntime(db, { accountId: s.accountId }));
  });
  async function fixture(
    provider: "github" | "gitlab" = "github",
    host = `${provider}.com`,
    withPat = true,
  ) {
    registerForgeRoutingProvider(provider);
    await db
      .update(projects)
      .set({
        repoUrl: `https://${host}/acme/api`,
        defaultBranch: "main",
        gitProvider: provider,
        forgeRepoId: "7",
      })
      .where(eq(projects.id, s.projectId));
    if (withPat) await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId });
    const standard = required(
      (await db.select().from(workflows).where(eq(workflows.id, s.workflowId)))[0],
    );
    const converseWorkflowId = randomUUID();
    await db.insert(workflows).values({
      ...standard,
      id: converseWorkflowId,
      name: "explicit collab",
      isCollabWorkflow: true,
    });
    return {
      projectId: s.projectId,
      connectionKey: `pat:${s.projectId}`,
      host,
      repositoryId: "7",
      runtimeId,
      implementWorkflowId: s.workflowId,
      converseWorkflowId,
      runAsUserId: s.userId,
    };
  }
  async function appFixture(
    cachedRepositoryId: string | null,
    accessMode: "selected_projects" | "all_projects" = "selected_projects",
  ) {
    const input = await fixture("github", "github.com", false);
    const integrationId = randomUUID();
    await db
      .update(projects)
      .set({ forgeRepoId: cachedRepositoryId })
      .where(eq(projects.id, s.projectId));
    await db.insert(accountIntegrations).values({
      id: integrationId,
      accountId: s.accountId,
      provider: "github_app",
      displayName: "Chosen GitHub App",
      externalId: "42",
      accessMode,
      config: {
        targetLogin: "acme",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: s.userId,
        coverageSyncedAt: new Date().toISOString(),
      },
      coverage: [{ repoId: "7", fullName: "acme/api", key: "acme/api" }],
      createdBy: s.userId,
    });
    if (accessMode === "selected_projects")
      await db.insert(accountIntegrationProjects).values({
        accountIntegrationId: integrationId,
        accountId: s.accountId,
        projectId: s.projectId,
      });
    return { ...input, connectionKey: `github_app:${integrationId}`, integrationId };
  }
  it("isolates staged Forge activation, seed edits and suspended disconnect per exact remote", async () => {
    const input = await appFixture("7");
    const { projectRemotesRouter } = await import("@/server/trpc/routers/project-remotes");
    const { insertProjectRemote } = await import("@/server/git/project-remotes");
    const { projectGitRemotes } = await import("@/server/db/schema");
    const { githubAppInstallationConfigSchema } = await import("@/server/db/json-types");
    const installed = required(
      (
        await db
          .select()
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, input.integrationId))
      )[0],
    );
    const now = new Date().toISOString();
    await db
      .update(accountIntegrations)
      .set({
        config: {
          ...githubAppInstallationConfigSchema.parse(installed.config),
          capabilities: {
            events: null,
            permissions: { contents: "write", workflows: "write", metadata: "read" },
            appPermissions: null,
            checkedAt: now,
          },
        },
        coverage: [
          { repoId: "7", fullName: "acme/api", key: "acme/api" },
          { repoId: "8", fullName: "acme/second", key: "acme/second" },
        ],
      })
      .where(eq(accountIntegrations.id, input.integrationId));
    const owner = { accountId: s.accountId, projectId: s.projectId };
    const [a, b] = await db.transaction(async (tx) => {
      const repository = {
        ...owner,
        gitProvider: "github" as const,
        origin: "https://github.com",
        defaultBranch: "main",
        state: "attached" as const,
      };
      return [
        await insertProjectRemote(tx, {
          ...repository,
          repoUrl: "https://github.com/acme/api",
          forgeRepoId: "7",
        }),
        await insertProjectRemote(tx, {
          ...repository,
          repoUrl: "https://github.com/acme/second",
          forgeRepoId: "8",
          name: "second",
        }),
      ] as const;
    });
    const first = { ...owner, remoteId: a.id };
    const second = { ...owner, remoteId: b.id };
    const staged = projectRemotesRouter.createCaller(context(db, s.userId, s.accountId));
    const choices = {
      runtimeId: input.runtimeId,
      implementWorkflowId: input.implementWorkflowId,
      converseWorkflowId: input.converseWorkflowId,
      runAsUserId: input.runAsUserId,
    };
    async function form(ref: typeof first) {
      const { status } = await staged.forgeAutomation(ref);
      return {
        ...ref,
        ...choices,
        expectedEpoch: status.epoch,
        expectedAuthorityVersion: required(status.authorityVersion),
      };
    }
    const rows = () =>
      db.select().from(projectLoops).where(eq(projectLoops.projectId, s.projectId));
    expect(await rows()).toHaveLength(0);
    const firstForm = await form(first);
    await db.update(members).set({ role: "member" }).where(eq(members.userId, s.userId));
    await expect(staged.connectForgeAutomation(firstForm)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await rows()).toHaveLength(0);
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    await staged.connectForgeAutomation(firstForm);
    await expect(staged.forgeAutomation(second)).resolves.toMatchObject({
      status: { state: "unconfigured", epoch: b.forgeAutomationEpoch },
    });
    const firstRows = await rows();
    expect(firstRows).toHaveLength(15);
    const edited = required(firstRows.find((loop) => loop.systemKey?.endsWith(":issue-label")));
    await db
      .update(projectLoops)
      .set({ name: "Authored issue loop", enabled: false, seedEnabledOverride: false })
      .where(eq(projectLoops.id, edited.id));
    await db
      .update(projectSubscriptions)
      .set({ enabled: false })
      .where(eq(projectSubscriptions.loopId, edited.id));

    const secondForm = await form(second);
    await staged.connectForgeAutomation(secondForm);
    await expect(staged.connectForgeAutomation(secondForm)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const { prepareForgeRemoteAuthority } =
      await import("@/server/integrations/forge/remote-authority");
    const channels = [];
    for (const [ref, number] of [
      [first, 1],
      [first, 2],
      [second, 1],
    ] as const) {
      const authority = required(await prepareForgeRemoteAuthority(db, ref));
      const coordinates = {
        connectionKey: input.connectionKey,
        host: "github.com",
        repoId: authority.repository.id,
        repoPath: authority.repository.fullPath,
        targetKind: "issue" as const,
        number,
        authority,
      };
      const [channel] = await db
        .insert(taskChannels)
        .values({
          taskId: s.taskId,
          provider: "github",
          kind: "issue_comment",
          coordinates,
          logicalKey: randomUUID(),
          accessRevision: authority.anchor.accessRevision,
          bindingRevision: authority.anchor.lifecycleRevision,
          manual: true,
        })
        .returning();
      channels.push(required(channel));
    }
    const [movable, blocked, sibling] = channels.map(required);
    await db.insert(integrationOutbox).values({
      accountId: s.accountId,
      projectId: s.projectId,
      taskId: s.taskId,
      channelId: required(blocked).id,
      destination: {
        provider: "github",
        kind: "issue_comment",
        coordinates: required(blocked).coordinates,
        connection: {
          accountId: s.accountId,
          provider: "github",
          connectionKey: input.connectionKey,
        },
        logicalKey: required(blocked).logicalKey,
      },
      op: "post",
      payload: { op: "post", text: "hello" },
      idempotencyKey: randomUUID(),
      status: "unconfirmed",
      reconcileDueAt: new Date(),
    });
    const readChannel = async (id: string) =>
      (await db.select().from(taskChannels).where(eq(taskChannels.id, id)))[0];
    const previous = await form(first);
    await staged.disconnectForgeAutomation({ ...first, expectedEpoch: previous.expectedEpoch });
    const otherRuntime = (await createTestRuntime(db, { accountId: s.accountId })).runtimeId;
    await staged.connectForgeAutomation({ ...(await form(first)), runtimeId: otherRuntime });
    const live = await rows();
    expect(live).toHaveLength(30);
    expect(live.find((loop) => loop.id === edited.id)).toMatchObject({
      name: "Authored issue loop",
      enabled: false,
      seedEnabledOverride: false,
      currentRevisionId: edited.currentRevisionId,
    });
    const untouched = required(
      firstRows.find((loop) => loop.systemKey?.endsWith(":command:pr.updated:implement")),
    );
    expect(live.find((loop) => loop.id === untouched.id)?.currentRevisionId).not.toBe(
      untouched.currentRevisionId,
    );
    const identical = { ...(await form(first)), runtimeId: otherRuntime };
    expect(await readChannel(required(movable).id)).toMatchObject({
      coordinates: { authority: { activationEpoch: identical.expectedEpoch } },
    });
    expect(await readChannel(required(blocked).id)).toEqual(blocked);
    expect(await readChannel(required(sibling).id)).toEqual(sibling);
    await expect(staged.connectForgeAutomation(identical)).resolves.toMatchObject({
      epoch: identical.expectedEpoch,
    });
    expect(await rows()).toEqual(live);
    const defaultForm = {
      ...first,
      expectedEpoch: identical.expectedEpoch,
      expectedAuthorityVersion: identical.expectedAuthorityVersion,
    };
    await db.update(members).set({ role: "member" }).where(eq(members.userId, s.userId));
    await expect(staged.setForgeRoutingDefault(defaultForm)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    await expect(
      staged.setForgeRoutingDefault({
        ...defaultForm,
        expectedEpoch: previous.expectedEpoch,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await staged.setForgeRoutingDefault(defaultForm);
    const { createSeedCatchUp } = await import("@/server/integrations/routing/loop-seeds");
    const catchUp = createSeedCatchUp(db, "remote-forge");
    expect((await catchUp({ maxPages: 1, pageSize: 1 })).status).toBe("scanning");
    const resumed = createSeedCatchUp(db, "remote-forge");
    expect((await resumed()).status).toBe("retry");
    expect((await resumed()).status).toBe("settled");
    expect((await staged.forgeAutomation(first)).status.routingDefault).toEqual({
      savedProjectId: s.projectId,
      eligible: true,
    });
    expect((await staged.forgeAutomation(second)).status.routingDefault).toEqual({
      savedProjectId: null,
      eligible: false,
    });
    await db.transaction(async (tx) => {
      const connection = {
        accountId: s.accountId,
        provider: "github",
        connectionKey: input.connectionKey,
      };
      expect(
        await routingAdmission.readForgeRepositoryDefaultProject(tx, connection, {
          origin: a.origin,
          id: "7",
        }),
      ).toBe(s.projectId);
      expect(
        await routingAdmission.readForgeRepositoryDefaultProject(tx, connection, {
          origin: b.origin,
          id: "8",
        }),
      ).toBeNull();
    });
    const subscriptions = await db
      .select()
      .from(projectSubscriptions)
      .where(eq(projectSubscriptions.projectId, s.projectId));
    for (const id of ["7", "8"])
      expect(
        subscriptions.filter(
          (subscription) =>
            subscription.connectionKey === input.connectionKey &&
            subscription.authorityConfig.repository &&
            isJsonObject(subscription.authorityConfig.repository) &&
            subscription.authorityConfig.repository.id === id,
        ),
      ).toHaveLength(15);

    await db
      .update(accountIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "uninstalled" })
      .where(eq(accountIntegrations.id, input.integrationId));
    const { status } = await staged.forgeAutomation(second);
    expect(status).toMatchObject({ state: "suspended", authorityVersion: null });
    await staged.disconnectForgeAutomation({ ...second, expectedEpoch: status.epoch });
    await expect(
      staged.disconnectForgeAutomation({ ...second, expectedEpoch: status.epoch }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const [savedSecond] = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, b.id));
    expect(savedSecond?.forgeAutomation).toBeNull();
    await expect(staged.forgeAutomation(first)).resolves.toMatchObject({
      status: { state: "suspended", choices: { runtimeId: otherRuntime } },
    });
    expect(await rows()).toHaveLength(30);
  });
  it("reports unsupported sender linking without changing seed intent and creates human loops disabled", async () => {
    for (const key of GITHUB_APP_ENV_KEYS) vi.stubEnv(key, undefined);
    try {
      const input = await fixture();
      const { connectForgeAutomation } = await import("@/server/integrations/forge/automation");
      await connectForgeAutomation(db, input, s.userId);

      const loops = await caller.list({ projectId: s.projectId });
      const human = required(loops.find((row) => row.systemKey?.endsWith(":issue-label")));
      const ci = required(loops.find((row) => row.systemKey?.endsWith(":follow-up:ci")));
      expect(human).toMatchObject({
        enabled: true,
        subscription: { enabled: true },
        unsupportedReason: "sender_link_unavailable",
      });
      expect(ci).toMatchObject({ enabled: true, unsupportedReason: null });
      await expect(caller.setEnabled({ loopId: human.id, enabled: true })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: senderLinkUnavailableLoopCopy("github"),
      });

      async function createFollowUp(eventType: string) {
        return caller.create({
          projectId: s.projectId,
          name: eventType,
          action: "follow_up",
          runAsUserId: s.userId,
          trigger: {
            provider: "github",
            eventTypes: [eventType],
            authorityConfig: {
              via: "pat",
              projectId: s.projectId,
              repository: { host: "github.com", id: "7" },
            },
          },
          config: {
            ownerResolver: "task_code",
            messages: { [eventType]: "Follow-up {event.text}" },
          },
        });
      }

      const senderLoop = await createFollowUp("github.pr.updated");
      expect(await caller.get({ loopId: senderLoop.id })).toMatchObject({
        enabled: false,
        subscription: { enabled: false },
        unsupportedReason: "sender_link_unavailable",
      });
      const pushLoop = await createFollowUp("github.push");
      expect(await caller.get({ loopId: pushLoop.id })).toMatchObject({
        enabled: true,
        subscription: { enabled: true },
        unsupportedReason: null,
      });

      stubFakeGithubAppEnv(vi.stubEnv);
      expect(await caller.get({ loopId: human.id })).toMatchObject({
        enabled: true,
        unsupportedReason: null,
      });
      expect(
        (await caller.list({ projectId: s.projectId })).find((row) => row.id === senderLoop.id),
      ).toMatchObject({ enabled: false, unsupportedReason: null });
      await caller.setEnabled({ loopId: senderLoop.id, enabled: true });
      expect(await caller.get({ loopId: senderLoop.id })).toMatchObject({
        enabled: true,
        unsupportedReason: null,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each([
    { cachedRepositoryId: null, accessMode: "selected_projects" as const },
    { cachedRepositoryId: "7", accessMode: "selected_projects" as const },
    { cachedRepositoryId: null, accessMode: "all_projects" as const },
    { cachedRepositoryId: "7", accessMode: "all_projects" as const },
  ])(
    "connects a covered App with cache=$cachedRepositoryId and grant=$accessMode",
    async ({ cachedRepositoryId, accessMode }) => {
      const { integrationId, ...input } = await appFixture(cachedRepositoryId, accessMode);
      const { currentForgeConnection, connectForgeAutomation, getForgeAutomationStatus } =
        await import("@/server/integrations/forge/automation");
      expect(await currentForgeConnection(db, s.projectId)).toMatchObject({
        connectionKey: input.connectionKey,
        repositoryId: "7",
        connection: { ready: true, integrationId },
      });
      expect(await getForgeAutomationStatus(db, s.projectId)).toMatchObject({
        state: "unconfigured",
        ready: true,
      });
      expect(await caller.list({ projectId: s.projectId })).toHaveLength(0);
      await expect(connectForgeAutomation(db, input, s.userId)).resolves.toEqual({
        configured: true,
      });
      const published = await caller.list({ projectId: s.projectId });
      expect(published).toHaveLength(15);
      for (const loop of published) {
        expect(loop.subscription?.authorityConfig).toEqual({
          via: "installation",
          integrationId,
          repository: { host: "github.com", id: "7" },
        });
        expect(loop.revision?.runAsUserId).toBe(input.runAsUserId);
        if (loop.action === "create") {
          expect(loop.revision?.runtimeId).toBe(input.runtimeId);
          expect(loop.revision?.workflowId).toBe(
            loop.systemKey?.endsWith(":converse")
              ? input.converseWorkflowId
              : input.implementWorkflowId,
          );
        }
      }
      await expect(connectForgeAutomation(db, input, s.userId)).resolves.toEqual({
        configured: true,
      });
      const target = required(
        (await createForgeSeedTargetLister("github")(db, { limit: 100, includeSettled: true }))
          .targets[0],
      );
      expect(target.connection.connectionKey).toBe(input.connectionKey);
      await db.transaction(async (tx) => {
        await prepareLoopSeed(tx, target);
        await seedLoopsForBinding(tx, target);
      });
      const after = await caller.list({ projectId: s.projectId });
      expect(after.map((row) => [row.id, row.revision?.id])).toEqual(
        published.map((row) => [row.id, row.revision?.id]),
      );
      const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
      expect(project?.forgeRepoId).toBe(cachedRepositoryId);
      expect(project?.forgeAutomation).toMatchObject({
        provider: "github",
        connectionKey: input.connectionKey,
        host: input.host,
        repositoryId: input.repositoryId,
        runtimeId: input.runtimeId,
        implementWorkflowId: input.implementWorkflowId,
        converseWorkflowId: input.converseWorkflowId,
        runAsUserId: input.runAsUserId,
      });
      expect(await getForgeAutomationStatus(db, s.projectId)).toMatchObject({
        state: "configured",
      });
    },
  );
  it.each(["missing coverage", "changed repository", "revoked grant"] as const)(
    "refuses uncached App Connect after %s without partial publication",
    async (change) => {
      const { integrationId, ...input } = await appFixture(null);
      const { currentForgeConnection, connectForgeAutomation } =
        await import("@/server/integrations/forge/automation");
      expect((await currentForgeConnection(db, s.projectId))?.connection?.ready).toBe(true);
      if (change === "revoked grant")
        await db
          .delete(accountIntegrationProjects)
          .where(eq(accountIntegrationProjects.accountIntegrationId, integrationId));
      else
        await db
          .update(accountIntegrations)
          .set({
            coverage:
              change === "missing coverage"
                ? []
                : [{ repoId: "8", fullName: "acme/api", key: "acme/api" }],
            accessRevision: 2,
          })
          .where(eq(accountIntegrations.id, integrationId));
      await expect(connectForgeAutomation(db, input, s.userId)).rejects.toThrow();
      expect(await caller.list({ projectId: s.projectId })).toHaveLength(0);
      const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
      expect(project?.forgeAutomation).toBeNull();
      expect(project?.forgeRepoId).toBeNull();
    },
  );
  it.each(["github", "gitlab"] as const)(
    "never reconciles credential-only %s projects and publishes exact explicit choices",
    async (provider) => {
      const input = await fixture(provider);
      const { connectForgeAutomation } = await import("@/server/integrations/forge/automation");
      expect((await createForgeSeedTargetLister(provider)(db, { limit: 100 })).targets).toEqual([]);
      expect(await caller.list({ projectId: s.projectId })).toHaveLength(0);
      await connectForgeAutomation(db, input, s.userId);
      const seeds = await caller.list({ projectId: s.projectId });
      expect(seeds).toHaveLength(15);
      for (const seed of seeds) {
        expect(seed.systemKey).toContain(":repo:");
        expect(seed.subscription?.authorityConfig).toMatchObject({
          repository: { host: input.host, id: "7" },
        });
        expect(seed.revision?.runAsUserId).toBe(input.runAsUserId);
        if (seed.action === "create") {
          expect(seed.revision?.runtimeId).toBe(runtimeId);
          expect(seed.revision?.workflowId).toBe(
            seed.systemKey?.endsWith(":converse")
              ? input.converseWorkflowId
              : input.implementWorkflowId,
          );
        }
      }
      await connectForgeAutomation(db, input, s.userId);
      expect(await caller.list({ projectId: s.projectId })).toHaveLength(15);
    },
  );
  it.each(["project", "PAT credential"] as const)(
    "dirties only the Forge target after %s inputs change",
    async (inputClass) => {
      const input = await fixture();
      const { connectForgeAutomation } = await import("@/server/integrations/forge/automation");
      await connectForgeAutomation(db, input, s.userId);
      const { seedSlackIntegration } = await import("../helpers/slack");
      await seedSlackIntegration(db, s);
      await reconcileIntegrationLoopSeeds(db, { maxMs: 60_000 });
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
      if (inputClass === "project")
        await db
          .update(projects)
          .set({ repoUrl: "https://github.com/acme/renamed" })
          .where(eq(projects.id, s.projectId));
      else await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId });
      const forge = vi.spyOn(getIntegrationProvider("github"), "seedLoops");
      const slack = vi.spyOn(getIntegrationProvider("slack"), "seedLoops");
      try {
        expect(await reconcileIntegrationLoopSeeds(db, { maxMs: 60_000 })).toEqual({
          attempted: 1,
          failed: 0,
        });
        expect(forge).toHaveBeenCalledTimes(1);
        expect(slack).not.toHaveBeenCalled();
        expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
      } finally {
        forge.mockRestore();
        slack.mockRestore();
      }
    },
  );
  it.each(["github", "gitlab"] as const)(
    "sets the default project through live pinned %s authority",
    async (provider) => {
      const input = await fixture(provider);
      const { connectForgeAutomation } = await import("@/server/integrations/forge/automation");
      await connectForgeAutomation(db, input, s.userId);
      const before = await caller.list({ projectId: s.projectId });
      await expect(
        caller.setConnectionDefaultProject({
          projectId: s.projectId,
          provider,
          connectionKey: input.connectionKey,
        }),
      ).resolves.toEqual({ ok: true });
      const missingConnectionKey = `pat:${randomUUID()}`;
      await expect(
        caller.setConnectionDefaultProject({
          projectId: s.projectId,
          provider,
          connectionKey: missingConnectionKey,
        }),
      ).rejects.toThrow(
        `${provider} connection ${missingConnectionKey} is no longer available to project ${s.projectId}`,
      );
      expect(await caller.list({ projectId: s.projectId })).toEqual(before);
    },
  );
  it("refuses different bootstrap choices on reconnect without changing the saved binding or seeds", async () => {
    const input = await fixture();
    const { connectForgeAutomation } = await import("@/server/integrations/forge/automation");
    await connectForgeAutomation(db, input, s.userId);
    const before = await caller.list({ projectId: s.projectId });
    for (const field of [
      "runtimeId",
      "implementWorkflowId",
      "converseWorkflowId",
      "runAsUserId",
    ] as const)
      await expect(
        connectForgeAutomation(db, { ...input, [field]: randomUUID() }, s.userId),
      ).rejects.toThrow("reconnect with the saved defaults");
    expect(await caller.list({ projectId: s.projectId })).toEqual(before);
    expect(
      (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0]?.forgeAutomation,
    ).toEqual({
      provider: "github",
      ...Object.fromEntries(Object.entries(input).filter(([key]) => key !== "projectId")),
    });
  });
  it.each(["workflow", "departed member"] as const)(
    "changes saved %s choices and only refreshes untouched seeds",
    async (invalidChoice) => {
      const input = await fixture();
      const departed = randomUUID();
      await db
        .insert(users)
        .values({ id: departed, name: "Departing member", email: `${departed}@example.test` });
      await db.insert(members).values({
        id: randomUUID(),
        organizationId: s.accountId,
        userId: departed,
        role: "member",
        createdAt: new Date(),
      });
      if (invalidChoice === "departed member") input.runAsUserId = departed;
      const expectedChoices = {
        runtimeId: input.runtimeId,
        implementWorkflowId: input.implementWorkflowId,
        converseWorkflowId: input.converseWorkflowId,
        runAsUserId: input.runAsUserId,
      };
      const { connectForgeAutomation, getForgeAutomationStatus, forgeAutomationOptions } =
        await import("@/server/integrations/forge/automation");
      await connectForgeAutomation(db, input, s.userId);
      const rows = await caller.list({ projectId: s.projectId });
      const edited = required(rows.find((row) => row.systemKey?.endsWith(":issue-label")));
      const catalog = await caller.triggerCatalog({ projectId: s.projectId });
      const authored = { ...loopStateFromPublic(edited), name: "User-authored seed" };
      const { projectId, ...definition } = loopDefinitionFromState(s.projectId, authored, catalog);
      expect(projectId).toBe(s.projectId);
      await caller.publish({ ...definition, loopId: edited.id });
      const editedBefore = await caller.get({ loopId: edited.id });
      const disabled = required(
        rows.find((row) => row.systemKey?.endsWith(":command:comment.created:implement")),
      );
      await caller.setEnabled({ loopId: disabled.id, enabled: false });
      const replacementWorkflowId = randomUUID();
      const code = required(
        (await db.select().from(workflows).where(eq(workflows.id, input.implementWorkflowId)))[0],
      );
      await db
        .insert(workflows)
        .values({ ...code, id: replacementWorkflowId, name: "Replacement code" });
      if (invalidChoice === "workflow")
        await db
          .update(workflows)
          .set({ deletedAt: new Date() })
          .where(eq(workflows.id, input.implementWorkflowId));
      else
        await db
          .delete(members)
          .where(and(eq(members.organizationId, s.accountId), eq(members.userId, departed)));
      const status = await getForgeAutomationStatus(db, s.projectId);
      expect(status).toMatchObject({ state: "invalid", choices: expectedChoices });
      expect(
        status?.invalidFields[invalidChoice === "workflow" ? "implementWorkflow" : "runAs"],
      ).toContain(invalidChoice === "workflow" ? "archived" : "no longer");
      const options = await forgeAutomationOptions(db, s.projectId, s.accountId, s.userId);
      expect(options.runtimes.find((runtime) => runtime.id === input.runtimeId)).toMatchObject({
        kind: "shared",
        assignee: null,
      });
      if (invalidChoice === "departed member")
        expect(
          (await forgeAutomationOptions(db, s.projectId, s.accountId, s.userId)).members.some(
            (member) => member.id === departed,
          ),
        ).toBe(false);
      const changed = {
        ...input,
        implementWorkflowId:
          invalidChoice === "workflow" ? replacementWorkflowId : input.implementWorkflowId,
        runAsUserId: s.userId,
        expectedChoices,
      };
      await expect(connectForgeAutomation(db, changed, s.userId)).resolves.toEqual({
        configured: true,
      });
      expect(await getForgeAutomationStatus(db, s.projectId)).toMatchObject({
        state: "configured",
        invalidFields: {},
      });
      const after = await caller.list({ projectId: s.projectId });
      expect(after).toHaveLength(rows.length);
      for (const row of after.filter((row) => row.id !== edited.id)) {
        expect(row.revision?.runAsUserId).toBe(s.userId);
        if (row.action === "create")
          expect(row.revision?.workflowId).toBe(
            row.systemKey?.endsWith(":converse")
              ? input.converseWorkflowId
              : changed.implementWorkflowId,
          );
        if (row.systemKey?.endsWith(":follow-up:ci")) {
          const [head] = await db.select().from(projectLoops).where(eq(projectLoops.id, row.id));
          expect(head?.seedVersion).toBe(5);
        }
      }
      expect(after.find((row) => row.id === disabled.id)?.enabled).toBe(false);
      const editedAfter = await caller.get({ loopId: edited.id });
      expect(editedAfter.name).toBe(editedBefore.name);
      expect(editedAfter.revision).toEqual(editedBefore.revision);
      expect(editedAfter.currentRevisionId).toBe(editedBefore.currentRevisionId);
      const beforeRetry = await caller.list({ projectId: s.projectId });
      await connectForgeAutomation(db, { ...changed, expectedChoices: undefined }, s.userId);
      expect(await caller.list({ projectId: s.projectId })).toEqual(beforeRetry);
      await expect(
        connectForgeAutomation(db, { ...input, expectedChoices }, s.userId),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    },
  );
  it("canonicalizes equivalent hosts while preserving distinct non-default ports", async () => {
    const input = await fixture("gitlab", "gitlab.a.test");
    const { connectForgeAutomation, getForgeAutomationStatus } =
      await import("@/server/integrations/forge/automation");
    await connectForgeAutomation(db, { ...input, host: "GITLAB.A.TEST:443" }, s.userId);
    await db
      .update(projects)
      .set({ repoUrl: "https://GITLAB.A.TEST:443/acme/api" })
      .where(eq(projects.id, s.projectId));
    expect((await getForgeAutomationStatus(db, s.projectId))?.state).toBe("configured");
    await connectForgeAutomation(db, input, s.userId);
    expect(await caller.list({ projectId: s.projectId })).toHaveLength(15);
    await db
      .update(projects)
      .set({ repoUrl: "https://gitlab.a.test:8443/acme/api" })
      .where(eq(projects.id, s.projectId));
    expect((await getForgeAutomationStatus(db, s.projectId))?.state).toBe("stale");
    await expect(connectForgeAutomation(db, input, s.userId)).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });
  it("refuses missing, wrong-kind, archived and blocked choices without partial seeds", async () => {
    const input = await fixture();
    const { connectForgeAutomation } = await import("@/server/integrations/forge/automation");
    for (const field of [
      "runtimeId",
      "implementWorkflowId",
      "converseWorkflowId",
      "runAsUserId",
    ] as const)
      await expect(
        connectForgeAutomation(db, { ...input, [field]: "" }, s.userId),
      ).rejects.toThrow();
    await expect(
      connectForgeAutomation(
        db,
        { ...input, converseWorkflowId: input.implementWorkflowId },
        s.userId,
      ),
    ).rejects.toThrow("wrong kind");
    await db.update(workflows).set({ deletedAt: new Date() }).where(eq(workflows.id, s.workflowId));
    await expect(connectForgeAutomation(db, input, s.userId)).rejects.toThrow("archived");
    await db.update(workflows).set({ deletedAt: null }).where(eq(workflows.id, s.workflowId));
    await db.update(runtimes).set({ availableAdapters: [] }).where(eq(runtimes.id, runtimeId));
    await expect(connectForgeAutomation(db, input, s.userId)).rejects.toMatchObject({
      cause: {
        fields: {
          implementWorkflow: "Code workflow: This runtime does not support the workflow's models.",
          converseWorkflow:
            "Conversation workflow: This runtime does not support the workflow's models.",
        },
      },
    });
    const { forgeAutomationChoiceErrors } = await import("@/server/integrations/forge/automation");
    expect(
      await forgeAutomationChoiceErrors(db, s.projectId, {
        ...input,
        provider: "github",
        runtimeId: null,
      }),
    ).toEqual({ runtime: "Needs a runtime" });

    expect(await caller.list({ projectId: s.projectId })).toHaveLength(0);
    expect(
      (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0]?.forgeAutomation,
    ).toBeNull();
  });
  it.each(["github", "gitlab"] as const)(
    "ignores unconfigured %s before enrichment and exposes project-scoped Events",
    async (provider) => {
      await fixture(provider);
      const { freezeForgeProjectConnection } =
        await import("@/server/integrations/forge/authority");
      const project = required(
        (
          await db.select(projectRepoSelection()).from(projects).where(eq(projects.id, s.projectId))
        )[0],
      );
      const authority = required(await freezeForgeProjectConnection(db, project));
      const type = required(
        getIntegrationProvider(provider).eventTypes[`${provider}.issue.updated`],
      );
      const payload = forgePayloadSchema.parse(
        required(
          type.testMatchSample?.({
            projectSlug: s.projectSlug,
            repository: { url: authority.repository.url, id: authority.repository.id },
          }).payload,
        ),
      );
      const event = occurrence(
        { authority, receivedAt: new Date() },
        {
          type: "issue.updated",
          objectId: "issue:13",
          revision: "unconfigured",
          actorId: "123456",
          label: "unc",
          payload,
        },
      );
      const admitted = await db.transaction((tx) => admitInboxOccurrence(tx, event));
      const id = required(admitted.deliveryId);
      await db.update(runtimes).set({ status: "disconnected" });
      await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
      expect(await hasRuntimeDueWork(db, runtimeId)).toBe(false);
      const before = await tableCounts();
      await processIntegrationDelivery(db, id);
      expect(await tableCounts()).toEqual(before);
      // A shared PAT key and equal host/id do not merge different providers' history.
      const historical = required(
        (
          await db
            .select()
            .from(integrationInbox)
            .where(eq(integrationInbox.id, required(admitted.inboxId)))
        )[0],
      );
      const otherProvider = provider === "github" ? "gitlab" : "github";
      const otherInboxId = randomUUID();
      await db.insert(integrationInbox).values({
        ...historical,
        id: otherInboxId,
        provider: otherProvider,
        eventType: `${otherProvider}.issue.updated`,
        accessTarget: {
          kind: `${otherProvider}_repository`,
          frozen: jsonValueSchema.parse({ ...authority, provider: otherProvider }),
        },
      });
      await db.insert(integrationInboxDeliveries).values({
        id: randomUUID(),
        inboxId: otherInboxId,
        accountId: s.accountId,
        receiptId: required(admitted.receiptId),
        status: "settled",
        decision: "ignored",
        reason: "forge_automation_not_configured",
        candidates: [],
      });
      const feed = await caller.listProjectForgeEvents({ projectId: s.projectId });
      expect(feed.events).toHaveLength(1);
      expect(feed.events[0]).toMatchObject({
        decision: "ignored",
        reason: "forge_automation_not_configured",
        taskId: null,
      });
      // The settings feed pages through `useInfiniteQuery`, which adds its direction.
      expect(
        (await caller.listProjectForgeEvents({ projectId: s.projectId, direction: "forward" }))
          .events,
      ).toEqual(feed.events);
      const added = await db
        .insert(integrationInbox)
        .values(
          Array.from({ length: 51 }, () => ({
            ...historical,
            id: randomUUID(),
            occurrenceId: randomUUID(),
          })),
        )
        .returning({ id: integrationInbox.id });
      const admittedAt = new Date();
      await db.insert(integrationInboxDeliveries).values(
        added.map(({ id: inboxId }): typeof integrationInboxDeliveries.$inferInsert => ({
          inboxId,
          accountId: s.accountId,
          admittedAt,
          receiptId: required(admitted.receiptId),
          status: "settled",
          decision: "ignored",
          candidates: [],
        })),
      );
      const page = await caller.listProjectForgeEvents({ projectId: s.projectId });
      const anchor = required(page.events.at(-1));
      const anchorInbox = db
        .select({ id: integrationInboxDeliveries.inboxId })
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, anchor.id));
      await db
        .update(integrationInbox)
        .set({ createdAt: new Date(Date.now() - 24 * 3600_000) })
        .where(inArray(integrationInbox.id, anchorInbox));
      const { runTasklessExpiry } = await import("@/server/scheduler/taskless-expiry");
      await runTasklessExpiry(db, { tables: ["integration_inbox"] });
      expect(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, anchor.id)),
      ).toEqual([]);
      const pageTwo = await caller.listProjectForgeEvents({
        projectId: s.projectId,
        cursor: required(page.cursor),
      });
      expect(pageTwo.events).toHaveLength(2);
      expect(new Set([...page.events, ...pageTwo.events].map((row) => row.id)).size).toBe(52);
      const peerId = randomUUID();
      await db
        .insert(projects)
        .values({ id: peerId, accountId: s.accountId, slug: "other-project" });
      const remoteInbox = randomUUID();
      await db.insert(integrationInbox).values({
        ...historical,
        id: remoteInbox,
        occurrenceId: randomUUID(),
        connectionKey: "non-default-pat",
        accessTarget: {
          kind: historical.accessTarget.kind,
          frozen: jsonValueSchema.parse({
            mode: "remote_ingress",
            authority: {
              accountId: s.accountId,
              anchor: { accountId: s.accountId, projectId: s.projectId, remoteId: "non-default" },
            },
            routing: {
              projectRefusal: "forge_automation_not_configured",
              createProjectId: null,
              owner: null,
            },
          }),
        },
      });
      const refusal = randomUUID();
      await db.insert(integrationInboxDeliveries).values({
        id: refusal,
        inboxId: remoteInbox,
        receiptId: required(admitted.receiptId),
        accountId: s.accountId,
        status: "settled",
        decision: "ignored",
        reason: "forge_automation_not_configured",
        candidates: [],
      });
      expect(
        (await caller.listProjectForgeEvents({ projectId: s.projectId })).events.find(
          (row) => row.id === refusal,
        ),
      ).toMatchObject({ decision: "ignored", reason: "forge_automation_not_configured" });
      expect((await caller.listProjectForgeEvents({ projectId: peerId })).events).toEqual([]);
      expect(await db.select().from(integrationOutbox)).toHaveLength(0);
      const outsider = await scaffoldTask(db);
      await expect(
        loopRouter
          .createCaller(context(db, outsider.userId, outsider.accountId))
          .listProjectForgeEvents({ projectId: s.projectId }),
      ).rejects.toThrow();
    },
  );
  it("keeps archived workflow and departed-member loops visible with invalid reasons", async () => {
    const input = await fixture();
    const { connectForgeAutomation, getForgeAutomationStatus } =
      await import("@/server/integrations/forge/automation");
    await connectForgeAutomation(db, input, s.userId);
    await db.update(workflows).set({ deletedAt: new Date() }).where(eq(workflows.id, s.workflowId));
    const rows = await caller.list({ projectId: s.projectId });
    expect(rows).toHaveLength(15);
    const invalid = required(rows.find((row) => row.systemKey?.endsWith(":issue-label")));
    expect(invalid.invalidReason).toContain("archived");
    expect((await caller.get({ loopId: invalid.id })).invalidReason).toContain("archived");
    const status = await getForgeAutomationStatus(db, s.projectId);
    expect(status?.state).toBe("invalid");
    expect(status?.invalid.some((reason) => reason.includes("archived"))).toBe(true);
    await db
      .delete(members)
      .where(and(eq(members.organizationId, s.accountId), eq(members.userId, s.userId)));
    const { currentLoopInvalidReason } =
      await import("@/server/integrations/routing/loop-validity");
    const [sub] = await db
      .select()
      .from(projectSubscriptions)
      .where(eq(projectSubscriptions.loopId, invalid.id));
    const [rev] = await db
      .select()
      .from(projectLoopRevisions)
      .where(eq(projectLoopRevisions.id, invalid.currentRevisionId ?? ""));
    expect(await currentLoopInvalidReason(db, sub, rev)).toContain("member");
  });
  it.each([
    ["repository rebind", "gitlab.a.test", "8"],
    ["equal-id host rebind", "gitlab.b.test", "7"],
  ])(
    "requires explicit activation and preserves edited A seeds on %s",
    async (_label, hostB, idB) => {
      const input = await fixture("gitlab", "gitlab.a.test");
      const { connectForgeAutomation, getForgeAutomationStatus } =
        await import("@/server/integrations/forge/automation");
      await connectForgeAutomation(db, input, s.userId);
      const first = required(
        (await caller.list({ projectId: s.projectId })).find((row) =>
          row.systemKey?.endsWith(":command:comment.created:implement"),
        ),
      );
      await db
        .update(projectLoops)
        .set({ name: "Authored A", enabled: false })
        .where(eq(projectLoops.id, first.id));
      await db
        .update(projects)
        .set({ repoUrl: `https://${hostB}/acme/new-api`, forgeRepoId: idB })
        .where(eq(projects.id, s.projectId));
      expect(await getForgeAutomationStatus(db, s.projectId)).toMatchObject({ state: "stale" });
      await expect(connectForgeAutomation(db, input, s.userId)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const { runtimeId: secondRuntime } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      const code = required(
        (await db.select().from(workflows).where(eq(workflows.id, input.implementWorkflowId)))[0],
      );
      const implementWorkflowId = randomUUID(),
        converseWorkflowId = randomUUID(),
        runAsUserId = randomUUID();
      await db.insert(workflows).values([
        { ...code, id: implementWorkflowId, name: "B code" },
        { ...code, id: converseWorkflowId, name: "B conversation", isCollabWorkflow: true },
      ]);
      await db
        .insert(users)
        .values({ id: runAsUserId, name: "B author", email: `b-${runAsUserId}@example.test` });
      await db.insert(members).values({
        id: randomUUID(),
        organizationId: s.accountId,
        userId: runAsUserId,
        role: "member",
        createdAt: new Date(),
      });
      await connectForgeAutomation(
        db,
        {
          ...input,
          host: hostB,
          repositoryId: idB,
          runtimeId: secondRuntime,
          implementWorkflowId,
          converseWorkflowId,
          runAsUserId,
        },
        s.userId,
      );
      const all = await caller.list({ projectId: s.projectId });
      expect(all).toHaveLength(30);
      expect(all.find((row) => row.id === first.id)).toMatchObject({
        name: "Authored A",
        enabled: false,
        currentRevisionId: first.currentRevisionId,
      });
      const newer = all.filter((row) => {
        const config = row.subscription?.authorityConfig;
        return (
          config &&
          isJsonObject(config) &&
          config.repository &&
          isJsonObject(config.repository) &&
          config.repository.host === hostB &&
          config.repository.id === idB
        );
      });
      expect(newer).toHaveLength(15);
      for (const row of newer) {
        expect(row.revision?.runAsUserId).toBe(runAsUserId);
        if (row.action === "create") {
          expect(row.revision?.runtimeId).toBe(secondRuntime);
          expect(row.revision?.workflowId).toBe(
            row.systemKey?.endsWith(":converse") ? converseWorkflowId : implementWorkflowId,
          );
        }
      }
      const sub = required(
        (
          await db
            .select()
            .from(projectSubscriptions)
            .where(eq(projectSubscriptions.loopId, first.id))
        )[0],
      );
      expect(sub.authorityConfig.repository).toEqual({ host: "gitlab.a.test", id: "7" });
      expect((await caller.get({ loopId: first.id })).invalidReason).toContain(
        "Repository changed",
      );
      const authority = getAuthorityKind("gitlab_repository");
      const frozen = required(
        await freezeForgeConnection(db, {
          accountId: s.accountId,
          projectId: s.projectId,
          provider: "gitlab",
          repository: {
            host: hostB,
            id: idB,
            fullPath: "acme/new-api",
            url: `https://${hostB}/acme/new-api`,
          },
        }),
      );
      expect(
        await db.transaction((tx) =>
          authority.lockForDestination(tx, {
            accountId: s.accountId,
            projectId: s.projectId,
            subscriptionId: sub.id,
            frozen: jsonValueSchema.parse(frozen),
            stage: "test",
          }),
        ),
      ).toEqual({ refused: "destination_access_revoked" });
      const type = required(getIntegrationProvider("gitlab").eventTypes["gitlab.issue.updated"]);
      const payload = required(
        type.testMatchSample?.({
          projectSlug: s.projectSlug,
          repository: { url: frozen.repository.url, id: idB },
        }).payload,
      );
      const eventB = occurrence(
        { authority: frozen, receivedAt: new Date() },
        {
          type: "issue.updated",
          objectId: "issue:13",
          revision: "B",
          actorId: "1",
          payload: forgePayloadSchema.parse(payload),
        },
      );
      const oldSubscriptions = (
        await db
          .select()
          .from(projectSubscriptions)
          .where(eq(projectSubscriptions.projectId, s.projectId))
      ).filter((subscription) => {
        const pin = subscription.authorityConfig.repository ?? null;
        return isJsonObject(pin) && pin.host === "gitlab.a.test" && pin.id === "7";
      });
      expect(oldSubscriptions).toHaveLength(15);
      expect(
        await db.transaction(async (tx) => {
          const ids = await authority.filterEligibleSubscriptions?.(tx, {
            occurrence: eventB,
            subscriptions: oldSubscriptions,
          });
          if (!ids) throw new Error("Missing forge candidate filter");
          return ids;
        }),
      ).toEqual([]);
      expect(
        await db.transaction((tx) =>
          authority.checkDestinationAccess(tx, {
            projectId: s.projectId,
            subscriptionId: sub.id,
            accessTarget: { kind: "gitlab_repository", frozen: jsonValueSchema.parse(frozen) },
            actor: eventB.envelope.actor,
          }),
        ),
      ).toEqual({ refused: "destination_access_revoked" });
      expect(
        await db.transaction((tx) =>
          authority.testMatchAuthority(tx, {
            accountId: s.accountId,
            projectId: s.projectId,
            subscriptionId: sub.id,
            config: sub.authorityConfig,
            payload,
          }),
        ),
      ).toEqual({ refused: "repository_identity_mismatch" });
    },
  );

  it("disambiguates Shared and Dedicated runtime choices with equal names", async () => {
    await fixture();
    const { forgeAutomationOptions } = await import("@/server/integrations/forge/automation");
    const { runtimeId: personal } = await createTestRuntime(db, {
      accountId: s.accountId,
      assigneeUserId: s.userId,
      name: "test-runtime",
    });
    const options = await forgeAutomationOptions(db, s.projectId, s.accountId, s.userId);
    expect(options.runtimes.find((runtime) => runtime.id === personal)).toMatchObject({
      name: "test-runtime",
      kind: "dedicated",
      assignee: { id: s.userId },
    });
    expect(options.runtimes.find((runtime) => runtime.id === runtimeId)?.kind).toBe("shared");
  });
  it("repairs a saved null runtime through Change", async () => {
    const input = await fixture();
    const { connectForgeAutomation, getForgeAutomationStatus } =
      await import("@/server/integrations/forge/automation");
    await connectForgeAutomation(db, input, s.userId);
    const saved = required(
      (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0]?.forgeAutomation,
    );
    await db
      .update(projects)
      .set({ forgeAutomation: { ...saved, runtimeId: null } })
      .where(eq(projects.id, s.projectId));
    expect(await getForgeAutomationStatus(db, s.projectId)).toMatchObject({
      state: "invalid",
      summary: { runtime: "Needs a runtime" },
    });
    await expect(
      connectForgeAutomation(
        db,
        {
          ...input,
          expectedChoices: {
            runtimeId: null,
            implementWorkflowId: saved.implementWorkflowId,
            converseWorkflowId: saved.converseWorkflowId,
            runAsUserId: saved.runAsUserId,
          },
        },
        s.userId,
      ),
    ).resolves.toEqual({ configured: true });
  });
  it("rejects a Dedicated runtime with a different Run-as member", async () => {
    const input = await fixture();
    const { connectForgeAutomation } = await import("@/server/integrations/forge/automation");
    const { runtimeId: personal } = await createTestRuntime(db, {
      accountId: s.accountId,
      assigneeUserId: s.userId,
    });
    const other = await scaffoldTask(db);
    await db.insert(members).values({
      id: randomUUID(),
      organizationId: s.accountId,
      userId: other.userId,
      role: "member",
      createdAt: new Date(),
    });
    await expect(
      connectForgeAutomation(
        db,
        { ...input, runtimeId: personal, runAsUserId: other.userId },
        s.userId,
      ),
    ).rejects.toMatchObject({
      cause: {
        fields: {
          runtime:
            "A dedicated runtime can only run tasks created by its assignee — choose a shared runtime or use Initiator routing.",
        },
      },
    });
  });
});

describe("runtime routing publication", () => {
  it("requires a fixed runtime for authored loops and keeps null-destination seeds repairable", async () => {
    await expect(caller.create({ ...definition(), runtimeId: null })).rejects.toThrow(
      "no_runtime_bound",
    );
    const seeded = await db.transaction((tx) =>
      seedProjectLoop(tx, { ...definition(), runtimeId: null }, s.userId, {
        systemKey: "fixture:unbound-runtime",
        enabled: true,
        version: 1,
      }),
    );
    expect(
      (await caller.list({ projectId: s.projectId })).find((row) => row.id === seeded.id),
    ).toMatchObject({ invalidReason: "no_runtime_bound" });
    expect((await caller.get({ loopId: seeded.id })).revision).toMatchObject({
      runtimeId: null,
      runtimeRouting: "runtime",
    });
  });
  it("persists initiator routing without a fixed runtime", async () => {
    const created = await caller.create({
      ...definition(),
      runtimeRouting: "initiator",
      runtimeId: null,
    });
    expect((await caller.get({ loopId: created.id })).revision).toMatchObject({
      runtimeId: null,
      runtimeRouting: "initiator",
    });
    expect(
      (await caller.list({ projectId: s.projectId })).find((row) => row.id === created.id)
        ?.invalidReason,
    ).toBeNull();
  });
  it("refuses a runtime that loses project reachability identically in preview and live routing", async () => {
    const created = await caller.create(definition());
    const foreign = await seedAccount(db, { slug: `foreign-${runtimeId}` });
    await db.update(runtimes).set({ accountId: foreign.id }).where(eq(runtimes.id, runtimeId));
    const result = await previewAndLive(created.id, {});
    expect(result.match).toMatchObject({ decision: "refused", reason: "runtime_ineligible" });
    expect(result.actual.taskId).toBeNull();
  });
});

describe("runtime routing normalized seed identity", () => {
  it.each([false, true])(
    "updates only untouched normalized seed identity (authored=%s)",
    async (authored) => {
      const { seedDefinitionHash } = await import("@/server/integrations/routing/loop-publication");
      const input = definition();
      const seeded = await db.transaction((tx) =>
        seedProjectLoop(tx, input, s.userId, {
          systemKey: "fixture:runtime-hash",
          enabled: true,
          version: 1,
        }),
      );
      const legacyHash = seedDefinitionHash(input);
      await db
        .update(projectLoops)
        .set({ seedDefinitionHash: legacyHash })
        .where(eq(projectLoops.id, seeded.id));
      const [revision] = await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, seeded.revisionId));
      if (revision?.config.action !== "create") throw new Error("Missing seed");
      if (authored)
        await db
          .update(projectLoopRevisions)
          .set({ config: { ...revision.config, title: "Authored title" } })
          .where(eq(projectLoopRevisions.id, seeded.revisionId));
      const next = await db.transaction((tx) =>
        seedProjectLoop(tx, { ...input, config: { title: "Seed upgrade" } }, s.userId, {
          systemKey: "fixture:runtime-hash",
          enabled: true,
          version: 2,
        }),
      );
      const [head] = await db.select().from(projectLoops).where(eq(projectLoops.id, seeded.id));
      expect(next.revisionId === seeded.revisionId).toBe(authored);
      expect(head?.seedDefinitionHash === legacyHash).toBe(authored);
      const [current] = await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, next.revisionId));
      expect(current?.config).toMatchObject({
        title: authored ? "Authored title" : "Seed upgrade",
      });
      if (!authored) expect(current).toMatchObject({ runtimeId, runtimeRouting: "runtime" });
    },
  );
});

describe("loop read API SQL budgets", () => {
  it("preserves singleton diagnostic precedence and missing-row behavior in a batch", async () => {
    const { currentLoopInvalidReason, currentLoopInvalidReasons } =
      await import("@/server/integrations/routing/loop-validity");
    const created = await caller.create(definition());
    const subscription = required(
      (
        await db
          .select()
          .from(projectSubscriptions)
          .where(eq(projectSubscriptions.id, created.subscriptionId))
      )[0],
    );
    const rev = required(
      (
        await db
          .select()
          .from(projectLoopRevisions)
          .where(eq(projectLoopRevisions.id, created.revisionId))
      )[0],
    );
    const rows = [
      { subscription, revision: rev },
      {
        subscription,
        revision: {
          ...rev,
          runAsUserId: "missing-member",
          workflowId: "missing-workflow",
          runtimeId: "missing-queue",
        },
      },
      {
        subscription,
        revision: { ...rev, workflowId: "missing-workflow", runtimeId: "missing-queue" },
      },
      {
        subscription,
        revision: { ...rev, workflowKind: "collab" as const, runtimeId: "missing-queue" },
      },
      { subscription, revision: { ...rev, runtimeId: "missing-queue" } },
      {
        subscription,
        revision: { ...rev, action: "follow_up" as const, workflowId: null, runtimeId: null },
      },
      {
        subscription: {
          ...subscription,
          id: randomUUID(),
          authorityKind: "github_repository",
          authorityConfig: {},
        },
        revision: { ...rev, runAsUserId: "missing-member" },
      },
      { subscription: null, revision: rev },
      { subscription, revision: null },
    ];
    const expected = [
      null,
      "Run as member is no longer in this organization",
      "Workflow is no longer available",
      "Workflow kind changed",
      "no_runtime_bound",
      null,
      "Repository configuration is invalid",
      null,
      null,
    ];
    expect(await currentLoopInvalidReasons(db, rows)).toEqual(expected);
    for (const [index, row] of rows.entries())
      expect(
        await currentLoopInvalidReason(
          db,
          row.subscription ?? undefined,
          row.revision ?? undefined,
        ),
      ).toBe(expected[index]);
    await db.update(workflows).set({ deletedAt: new Date() }).where(eq(workflows.id, s.workflowId));
    expect((await currentLoopInvalidReasons(db, rows))[0]).toContain("archived");
    expect(await currentLoopInvalidReason(db, subscription, rev)).toContain("archived");
  });
  it.each([1, 20])("lists %i loops with shared validity dependencies", async (size) => {
    for (let i = 0; i < size; i++) await caller.create(definition());
    const observed = observeTestDatabase(pglite);
    const reader = loopRouter.createCaller(context(observed.db, s.userId, s.accountId));
    const result = await reader.list({ projectId: s.projectId });
    expect(observed.queries).toHaveLength(5);
    expect(result.filter((row) => row.name === "Loop")).toHaveLength(size);
    expect(
      result.filter((row) => row.name === "Loop").every((row) => row.invalidReason === null),
    ).toBe(true);
  });
  it.each([1, 20])("lists %i Forge loops with shared provider diagnostics", async (size) => {
    await db
      .update(projects)
      .set({
        repoUrl: "https://github.com/acme/api",
        defaultBranch: "main",
        gitProvider: "github",
        forgeRepoId: "7",
      })
      .where(eq(projects.id, s.projectId));
    await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId });
    for (let i = 0; i < size; i++) {
      const created = await caller.create(definition());
      await db
        .update(projectSubscriptions)
        .set({
          provider: "github",
          authorityKind: "github_repository",
          eventTypes: Object.keys(getIntegrationProvider("github").eventTypes).slice(0, 1),
          connectionKey: `pat:${s.projectId}`,
          authorityConfig: {
            via: "pat",
            projectId: s.projectId,
            repository: { host: "github.com", id: "7" },
          },
        })
        .where(eq(projectSubscriptions.id, created.subscriptionId));
    }
    const observed = observeTestDatabase(pglite);
    const reader = loopRouter.createCaller(context(observed.db, s.userId, s.accountId));
    const result = await reader.list({ projectId: s.projectId });
    expect(observed.queries).toHaveLength(8);
    expect(result.filter((row) => row.name === "Loop")).toHaveLength(size);
    expect(
      result.filter((row) => row.name === "Loop").every((row) => row.invalidReason === null),
    ).toBe(true);
  });
  it.each([1, 50])("projects a %i-event page without per-event reads", async (size) => {
    const created = await caller.create(definition());
    for (let i = 0; i < size; i++) {
      const [receipt] = await db
        .insert(integrationReceipts)
        .values({
          accountId: s.accountId,
          provider: "fixture",
          connectionKey: apiKeyId,
          occurrenceId: randomUUID(),
          payloadHash: "0".repeat(64),
        })
        .returning();
      const actor = { providerUserId: "fixture", isBot: false, machine: true };
      const [inbox] = await db
        .insert(integrationInbox)
        .values({
          accountId: s.accountId,
          provider: "fixture",
          connectionKey: apiKeyId,
          occurrenceId: required(receipt).occurrenceId,
          payloadHash: required(receipt).payloadHash,
          eventClass: "fresh",
          eventType: "fresh",
          actor,
          envelope: {
            provider: "fixture",
            type: "fresh",
            actor,
            subject: {},
            receivedAt: new Date().toISOString(),
          },
          payload: {
            message: "Visible",
            nested: [{ secret: "sensitive", headers: { custom: "hidden" } }],
          },
          accessTarget: { kind: "fixture_api_key", frozen: {} },
          receivedAt: new Date(),
        })
        .returning();
      await db.insert(integrationInboxDeliveries).values({
        inboxId: required(inbox).id,
        accountId: s.accountId,
        receiptId: required(receipt).id,
        selectedLoopId: created.id,
        selectedRevisionId: created.revisionId,
        decision: "refused",
        admittedAt: new Date(),
        routingTrace: [{ step: "project_selection", reason: "no_project" }],
        status: "settled",
      });
    }

    const observed = observeTestDatabase(pglite);
    const reader = loopRouter.createCaller(context(observed.db, s.userId, s.accountId));
    const result = await reader.listEvents({ loopId: created.id });
    expect(observed.queries).toHaveLength(5);
    expect(
      observed.queries.filter((query) => query.sql.includes('from "integration_inbox"')),
    ).toHaveLength(0);
    expect(
      observed.queries.filter((query) => query.sql.includes('from "integration_outbox"')),
    ).toHaveLength(1);
    expect(result.events).toHaveLength(size);
    expect(result.events.every((event) => event.refusalNoticeDelivery === null)).toBe(true);
    const deliveries = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.selectedLoopId, created.id));
    observed.queries.length = 0;
    const fallback = await projectLoopEvents(observed.db, deliveries);
    expect(observed.queries).toHaveLength(2);
    expect(fallback.map((event) => event.inbox.provider)).toEqual(deliveries.map(() => "fixture"));
    observed.queries.length = 0;
    const retained = await projectLoopEvents(
      observed.db,
      deliveries,
      new Map(deliveries.map((delivery) => [delivery.inboxId, null])),
    );
    expect(observed.queries).toHaveLength(1);
    expect(
      retained.every((event) => event.inbox.payload === null && event.inbox.provider === null),
    ).toBe(true);

    const first = required(deliveries[0]);
    const wrongSubject = { ...first, id: randomUUID() };
    const wrongOp = { ...first, id: randomUUID() };
    const noProjectRefusal = { ...first, id: randomUUID(), routingTrace: [] };
    const other = await scaffoldTask(db);
    const wrongAccount = { ...first, id: randomUUID() };
    const [notice] = await db
      .insert(integrationUserNotices)
      .values({
        accountId: s.accountId,
        provider: "fixture",
        connectionKey: apiKeyId,
        principalUserId: s.userId,
        recipientProviderUserId: "recipient",
        accessTarget: { kind: "fixture_api_key", frozen: {} },
        body: "Refused",
        idempotencyKey: randomUUID(),
      })
      .returning();
    for (const [delivery, subjectKind, op, accountId] of [
      [first, "connection_user", "user_notice", s.accountId],
      [wrongSubject, "connection_identity", "user_notice", s.accountId],
      [wrongOp, "connection_user", "identity_prompt", s.accountId],
      [noProjectRefusal, "connection_user", "user_notice", s.accountId],
      [wrongAccount, "connection_user", "user_notice", other.accountId],
    ] as const) {
      await db.insert(integrationOutbox).values({
        accountId,
        subjectKind,
        op,
        recipientProviderUserId: "recipient",
        ...(op === "user_notice"
          ? { userNoticeId: required(notice).id }
          : { identityHoldId: first.id }),
        payload:
          op === "user_notice"
            ? { op, noticeId: required(notice).id }
            : { op, holdId: first.id, reason: "identity_required" },
        destination: {
          provider: "fixture",
          kind: "user_notice",
          connection: { accountId, provider: "fixture", connectionKey: apiKeyId },
          coordinates: {},
          logicalKey: "notice",
        },
        idempotencyKey: `project-refusal:${delivery.id}`,
      });
    }
    observed.queries.length = 0;
    const notices = await projectLoopEvents(observed.db, [
      first,
      wrongSubject,
      wrongOp,
      noProjectRefusal,
      wrongAccount,
    ]);
    expect(observed.queries).toHaveLength(2);
    expect(notices[0]?.refusalNoticeDelivery).toMatchObject({
      status: "pending",
      lastErrorCode: null,
    });
    expect(notices.slice(1).map((event) => event.refusalNoticeDelivery)).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });
});
