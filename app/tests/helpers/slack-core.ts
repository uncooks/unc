import { toSlackMessage } from "@/server/integrations/slack/client";
import { docClientHeaders } from "./document-fixtures";
import { prepareLoopRevision } from "@/server/integrations/routing/metadata-authority";
import { jsonStringField } from "@/lib/json-value";
import { createHmac } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import type { LoopCreateRevisionConfig } from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  taskEffects,
  projectLoops,
  projectLoopRevisions,
  roles,
  taskChannels,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  createIntegrationOutboxDispatchJob,
  createIntegrationOutboxReconcileJob,
} from "@/server/integrations/outbound/processor";
import { createIntegrationDeliveryJob } from "@/server/integrations/routing/processor";
import {
  handleSlackEventsRequest,
  SlackDedupeStore,
  type SlackAfter,
} from "@/server/integrations/slack/ingress";
import { loadSlackAccountIntegration } from "@/server/integrations/slack/provider-storage";
import {
  registerSlackRoutingProvider,
  setSlackRoutingClientFactory,
} from "@/server/integrations/slack/routing-provider";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import type { DueWorkJob } from "@/server/scheduler/due-work";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { lifecycleEffectOriginKey } from "@/server/task-state/effects/arm";
import { executeCanonicalFirstStart } from "@/server/task-state/seams/first-start";
import { publishLoopRevision } from "@/server/integrations/routing/loop-publication";
import { loopRouter } from "@/server/trpc/routers/loop";
import { directoryRouter } from "@/server/trpc/routers/directory";
import { createFakeSlackClient, type FakeSlackOptions } from "./fake-slack";
import { scaffoldTask, type ScaffoldResult } from "./fixtures";
import { connectTestRuntime, createTestRuntime } from "./runtime-fixtures";
import { reportDreamIdle, reportDreamSpawned } from "./idle-dream-wake";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { seedExternalIdentity, seedSlackAccountIntegration } from "./slack";

export const SLACK_CORE = {
  workspaceId: "TCORE00001",
  appId: "ACORE",
  botUserId: "UCOREBOT",
  humanUserId: "UCOREHUMAN",
  channelId: "CCORE",
  rootTs: "1800000000.000100",
  signingSecret: "slack-core-signing-secret",
} as const;

/** Authenticated human message used by transport-level acceptance specs. */
export function slackCoreMessage(overrides: JsonObject = {}): JsonObject {
  return {
    type: "app_mention",
    channel: SLACK_CORE.channelId,
    user: SLACK_CORE.humanUserId,
    ts: SLACK_CORE.rootTs,
    text: `<@${SLACK_CORE.botUserId}> implement the acceptance case`,
    ...overrides,
  };
}

/** Sign the exact bytes submitted to the real Events API ingress. */
export function signedSlackCoreRequest(
  installationId: string,
  payload: JsonObject,
  options: { timestamp?: number; signingSecret?: string } = {},
): Request {
  const raw = JSON.stringify(payload);
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", options.signingSecret ?? SLACK_CORE.signingSecret)
    .update(`v0:${String(timestamp)}:${raw}`)
    .digest("hex");
  return new Request(
    `https://unc.test/api/integrations/slack/${encodeURIComponent(installationId)}/events`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": String(timestamp),
        "x-slack-signature": `v0=${digest}`,
      },
      body: raw,
    },
  );
}

/** Sign the exact URL-encoded bytes consumed by the interactivity ingress. */
export function signedSlackInteractivityRequest(
  payload: JsonValue,
  options: { timestamp?: number; signingSecret?: string; installationId?: string } = {},
): Request {
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", options.signingSecret ?? SLACK_CORE.signingSecret)
    .update(`v0:${String(timestamp)}:${body}`)
    .digest("hex");
  return new Request(
    `https://unc.test/api/integrations/slack/${options.installationId ?? "test"}/interactivity`,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": String(timestamp),
        "x-slack-signature": `v0=${digest}`,
      },
      body,
    },
  );
}

export function captureSlackAfter(): { after: SlackAfter; run(): Promise<void>; count(): number } {
  const callbacks: (() => void | Promise<void>)[] = [];
  return {
    after: (callback) => {
      callbacks.push(callback);
    },
    run: async () => {
      for (const callback of callbacks.splice(0)) await callback();
    },
    count: () => callbacks.length,
  };
}

/** One bounded scheduler pass, including completion/retry persistence. No timers. */
export async function runSlackCoreJobPass<T>(
  db: AppDb,
  job: DueWorkJob<T>,
  options: { limit?: number; now?: Date } = {},
): Promise<T[]> {
  // Test passes drain freshly committed demand across JS/DB clock precision.
  const clock = options.now
    ? null
    : await db.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
  const now =
    options.now ?? new Date(new Date(requireFixtureValue(clock?.rows[0]).now).getTime() + 1_000);
  const claimed = await job.claim(db, { limit: options.limit ?? 32, now });
  for (const row of claimed) {
    const outcome = await job.run(row);
    await job.complete(row, outcome);
  }
  return claimed;
}

/** Real HTTP MCP invocation, matching the outbox acceptance tool boundary. */
export async function createSlackCoreMcpRawCaller(target: {
  projectId: string;
  taskNumber: number;
  wireName: string;
  executionGeneration: number;
  role?: "coordinator" | "worker";
}) {
  const token = await signMcpJwt(
    {
      sub: target.wireName,
      task: `task_${String(target.taskNumber)}`,
      projectId: target.projectId,
      role: target.role ?? "coordinator",
      executionGeneration: target.executionGeneration,
    },
    getMcpJwtSecret(),
  );
  return async (name: string, args: JsonObject) => {
    const response = await handleMcpRequest(
      new Request("https://unc.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "mcp-protocol-version": "2024-11-05",
          ...docClientHeaders(name),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ulid(),
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
    );
    if (!response.ok) throw new Error(`slack_core_mcp_http_${String(response.status)}`);
    const body = z
      .object({
        result: z.object({
          isError: z.boolean().optional(),
          content: z.array(z.object({ text: z.string() })).min(1),
          _meta: z.record(z.string(), z.json()).optional(),
        }),
      })
      .parse(await response.json());
    return body.result;
  };
}

/** Text-result convenience wrapper; raw calls retain MCP materialization metadata. */
export async function createSlackCoreMcpCaller(
  target: Parameters<typeof createSlackCoreMcpRawCaller>[0],
) {
  const call = await createSlackCoreMcpRawCaller(target);
  return async (name: string, args: JsonObject): Promise<string> => {
    const result = await call(name, args);
    if (result.isError) throw new Error("slack_core_mcp_tool_error");
    const content = result.content[0];
    if (!content) throw new Error("slack_core_mcp_content_missing");
    return content.text;
  };
}

function directoryContext(db: AppDb, scaffold: ScaffoldResult) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: ulid(),
        userId: scaffold.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "slack-core-session",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "Slack core member",
        email: "slack-core@test.local",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

export async function createSlackCoreHarness(
  db: AppDb,
  options: {
    fake?: FakeSlackOptions;
    existing?: { scaffold: ScaffoldResult; runtimeId: string };
    mapped?: boolean;
    workspaceId?: string;
  } = {},
) {
  const workspaceId = options.workspaceId ?? SLACK_CORE.workspaceId;
  const replies = options.fake?.replies ?? {};
  const client = createFakeSlackClient({
    trackPostedMessages: true,
    postedMessageEpochSeconds: Math.floor(Date.now() / 1000),
    ...options.fake,
    replies,
    authTest: {
      team_id: workspaceId,
      user_id: SLACK_CORE.botUserId,
      bot_id: "BCORE",
      ...options.fake?.authTest,
    },
    users: {
      [SLACK_CORE.humanUserId]: {
        id: SLACK_CORE.humanUserId,
        team_id: workspaceId,
        name: "core-reviewer",
        profile: { email: "slack-core@test.local", display_name: "Core reviewer" },
      },
      ...options.fake?.users,
    },
    members: {
      [SLACK_CORE.channelId]: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId],
      ...options.fake?.members,
    },
  });
  setSlackRoutingClientFactory(() => client);
  try {
    registerSlackRoutingProvider();
    const scaffold =
      options.existing?.scaffold ??
      (await scaffoldTask(db, { withWorker: false, withoutCheckout: true }));
    const { runtimeId } =
      options.existing ??
      (await createTestRuntime(db, {
        accountId: scaffold.accountId,
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        ],
      }));
    if (!options.existing) await connectTestRuntime(db, runtimeId);
    const installation = await seedSlackAccountIntegration(db, scaffold, {
      externalWorkspaceId: workspaceId,
      appId: SLACK_CORE.appId,
      botUserId: SLACK_CORE.botUserId,
      botId: options.fake?.authTest?.bot_id ?? "BCORE",
      signingSecret: SLACK_CORE.signingSecret,
      defaultProjectId: null,
    });
    const directory = directoryRouter.createCaller(directoryContext(db, scaffold));
    // This production hook owns seed creation; no direct loop inserts here.
    const binding = await directory.grantProjectAccess({
      accountIntegrationId: installation.id,
      projectId: scaffold.projectId,
      accessRevision: installation.accessRevision,
      binding: { runtimeId, workflowId: scaffold.workflowId },
    });
    if (!binding.bindingId) throw new Error("slack_core_binding_missing");
    const currentInstallation = await loadSlackAccountIntegration(db, installation.id);
    if (!currentInstallation) throw new Error("slack_core_installation_missing");
    if (options.mapped !== false)
      await seedExternalIdentity(db, scaffold, {
        externalUserId: SLACK_CORE.humanUserId,
        workspaceId,
      });
    const baselineTaskIds = new Set(
      (
        await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.projectId, scaffold.projectId))
      ).map((row) => row.id),
    );
    let dedupe = new SlackDedupeStore();
    const afterQueue: (() => void | Promise<void>)[] = [];
    const after: SlackAfter = (work) => afterQueue.push(work);
    const receivePayload = (
      payload: JsonObject,
      requestOptions: Parameters<typeof signedSlackCoreRequest>[2] = {},
    ) =>
      handleSlackEventsRequest(
        signedSlackCoreRequest(installation.id, payload, requestOptions),
        installation.id,
        { db, after, pressClientFactory: () => client, dedupe },
      );
    return {
      db,
      scaffold,
      installation: currentInstallation,
      binding,
      runtimeId,
      client,
      baselineTaskIds,
      directory,
      loops: loopRouter.createCaller(directoryContext(db, scaffold)),
      async seedLoop(mode: "mention" | "dm") {
        const [row] = await db
          .select()
          .from(projectLoops)
          .where(eq(projectLoops.systemKey, `slack:${installation.id}:${mode}`));
        if (!row?.currentRevisionId) throw new Error("slack_core_seed_missing");
        return row;
      },
      async publishSeed(
        mode: "mention" | "dm",
        patch: Partial<Omit<LoopCreateRevisionConfig, "action" | "trigger">>,
        revisionOptions: { runtimeRouting?: "runtime" | "initiator" } = {},
      ) {
        const [head] = await db
          .select()
          .from(projectLoops)
          .where(eq(projectLoops.systemKey, `slack:${installation.id}:${mode}`));
        if (!head?.currentRevisionId) throw new Error("slack_core_seed_missing");
        const [revision] = await db
          .select()
          .from(projectLoopRevisions)
          .where(eq(projectLoopRevisions.id, head.currentRevisionId));
        if (revision?.config.action !== "create") throw new Error("slack_core_seed_invalid");
        const { action, trigger, ...config } = revision.config;
        const input = {
          loopId: head.id,
          name: head.name,
          action,
          runAsUserId: scaffold.userId,
          workflowId: scaffold.workflowId,
          runtimeId,
          ...(revisionOptions.runtimeRouting
            ? { runtimeRouting: revisionOptions.runtimeRouting }
            : {}),
          trigger: {
            provider: "slack",
            eventTypes: [mode === "mention" ? "slack.mention" : "slack.dm_message"],
            authorityConfig: { connectionId: installation.id },
            filter: trigger.filter,
            conditions: trigger.conditions,
          },
          config: { ...config, ...patch },
        };
        return db.transaction(async (tx) => {
          await prepareLoopRevision(tx, head.id, input);
          return publishLoopRevision(tx, input, scaffold.userId);
        });
      },
      receivePayload,
      seedRemoteMessage(event: JsonObject) {
        const channel = jsonStringField(event, "channel");
        const ts = jsonStringField(event, "ts");
        if (!channel || !ts) throw new Error("slack_core_remote_message_coordinates_missing");
        const key = `${channel}:${jsonStringField(event, "thread_ts") ?? ts}`;
        const messages = (replies[key] ?? []).flat();
        replies[key] = [...messages.filter((message) => message.ts !== ts), toSlackMessage(event)];
      },
      dispose() {
        setSlackRoutingClientFactory();
      },
      restartIngress() {
        dedupe = new SlackDedupeStore();
      },
      async receive(event: JsonObject, eventId = ulid()) {
        const payload: JsonObject = {
          type: "event_callback",
          team_id: workspaceId,
          api_app_id: SLACK_CORE.appId,
          event_id: eventId,
          event,
        };
        return receivePayload(payload);
      },
      async flushAfter() {
        // Callers decide when postcommit accelerators run, independently of ACK.
        for (let pass = 0; afterQueue.length > 0; pass++) {
          if (pass >= 100) throw new Error("slack_core_after_not_quiescent");
          const work = afterQueue.shift();
          if (work) await work();
        }
      },
      inboxPass: (now?: Date) => runSlackCoreJobPass(db, createIntegrationDeliveryJob(db), { now }),
      outboxPass: (now?: Date) =>
        runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db), { now }),
      reconcilePass: (now?: Date) =>
        runSlackCoreJobPass(db, createIntegrationOutboxReconcileJob(db), { now }),
      async startTask(
        taskId: string,
        startRuntimeId = runtimeId,
        options: { reportSpawned?: boolean } = {},
      ) {
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        const [role] = await db
          .select()
          .from(roles)
          .where(eq(roles.id, scaffold.coordinatorRoleId));
        if (!task || task.projectId !== scaffold.projectId || !role)
          throw new Error("slack_core_start_target_missing");
        await connectTestRuntime(db, startRuntimeId);
        // Input waits for process evidence: the started process reports Spawned, then Idle.
        const reportStarted = async (agent: typeof agents.$inferSelect) => {
          if (!options.reportSpawned || agent.pid !== null || agent.turnIncarnationId === null)
            return;
          await reportDreamSpawned(db, agent.id);
          await reportDreamIdle(db, agent.id);
          await dispatchPendingInputsForAgent(db, agent.id);
          await flushBackgroundWork();
        };
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
        if (!state || state.phase === "closed") throw new Error("slack_core_start_state_invalid");
        if (state.phase !== "setup") {
          const starts = await db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, taskId),
                sql`${events.dedupeKey} LIKE 'task-first-start:%'`,
                sql`${events.payload}->>'cycle' = ${String(state.cycle)}`,
              ),
            );
          const witness = starts[0];
          if (
            starts.length !== 1 ||
            !witness ||
            !["TaskExecutionStarted", "TaskPlanningStarted"].includes(witness.eventType)
          )
            throw new Error("slack_core_start_witness_invalid");
          const owners = await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, taskId),
                eq(taskEffects.originKey, lifecycleEffectOriginKey(witness.id)),
                eq(taskEffects.effectKind, "runtime_spawn"),
              ),
            );
          const owner = owners[0];
          const [agent] = owner?.agentId
            ? await db
                .select()
                .from(agents)
                .where(eq(agents.id, Number(owner.agentId)))
            : [];
          if (
            owners.length !== 1 ||
            task.runtimeId !== startRuntimeId ||
            owner?.runtimeId !== startRuntimeId ||
            !agent ||
            agent.taskId !== taskId ||
            agent.roleId !== role.id ||
            agent.wireName !== "coordinator" ||
            agent.runtimeId !== startRuntimeId ||
            agent.executionGeneration !== owner.executionGeneration ||
            !agent.turnIncarnationId ||
            agent.turnIncarnationId !== owner.spawnIncarnationId
          )
            throw new Error("slack_core_start_owner_invalid");
          // Join only this cycle's committed owner; routed ingress owns the first start.
          await flushBackgroundWork();
          await runEffectSweep(db, { kinds: ["runtime_spawn"], effectIds: [owner.id], limit: 1 });
          await flushBackgroundWork();
          const [current] = await db.select().from(agents).where(eq(agents.id, agent.id));
          if (
            !current ||
            current.runtimeId !== startRuntimeId ||
            current.executionGeneration !== owner.executionGeneration ||
            current.turnIncarnationId !== owner.spawnIncarnationId
          )
            throw new Error("slack_core_start_owner_changed");
          await reportStarted(current);
          const [ready] = await db.select().from(agents).where(eq(agents.id, agent.id));
          return ready ?? current;
        }
        const started = await executeCanonicalFirstStart(db, {
          task,
          coordinatorRoleId: role.id,
          runtimeId: startRuntimeId,
          spawnConfig: role.agent,
          autoResumeOnQuota: false,
          action: { commandId: `slack-core:start:${taskId}` },
          ingress: "browser",
        });
        await flushBackgroundWork();
        const [agent] = await db.select().from(agents).where(eq(agents.id, started.agentId));
        if (!agent) throw new Error("slack_core_started_agent_missing");
        await reportStarted(agent);
        const [ready] = await db.select().from(agents).where(eq(agents.id, agent.id));
        return ready ?? agent;
      },
      async createdTasks() {
        return (
          await db.select().from(tasks).where(eq(tasks.projectId, scaffold.projectId))
        ).filter((row) => !baselineTaskIds.has(row.id));
      },
    };
  } catch (error) {
    setSlackRoutingClientFactory();
    throw error;
  }
}

/** One signed mention materialized by its real seeded loop; caller owns DB cleanup. */
export async function createSlackCoreMention(
  db: AppDb,
  options: { fake?: FakeSlackOptions; event?: JsonObject } = {},
) {
  const event = slackCoreMessage(options.event);
  const f = await createSlackCoreHarness(db, {
    fake: {
      ...options.fake,
      replies: {
        [`${jsonStringField(event, "channel") ?? SLACK_CORE.channelId}:${jsonStringField(event, "thread_ts") ?? jsonStringField(event, "ts") ?? SLACK_CORE.rootTs}`]:
          [event],
        ...options.fake?.replies,
      },
    },
  });
  try {
    const ack = await f.receive(event);
    if (ack.status !== 200) throw new Error("slack_core_mention_ack_failed");
    await f.inboxPass();
    const [task] = await f.createdTasks();
    if (!task) throw new Error("slack_core_mention_task_missing");
    const [channel] = await db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id));
    if (!channel) throw new Error("slack_core_mention_channel_missing");
    return { ...f, task, channel, event };
  } catch (error) {
    f.dispose();
    throw error;
  }
}

/** Capability/outbox breakout fixture; production hooks and signed HTTP ingress only. */
export async function createSlackCoreOffers(
  db: AppDb,
  options: Parameters<typeof createSlackCoreMention>[1] = {},
) {
  const f = await createSlackCoreMention(db, options);
  await flushBackgroundWork();
  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, f.task.id));
  if (!state || state.phase === "setup" || state.phase === "closed")
    throw new Error("slack_core_offer_task_not_started");
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, f.task.id), eq(agents.roleId, f.scaffold.coordinatorRoleId)));
  if (!agent || agent.runtimeId !== f.runtimeId)
    throw new Error("slack_core_offer_coordinator_missing");
  const offeringCoordinatorId = agent.id;
  const { createSlackChannelOffer } =
    await import("@/server/integrations/slack/channel-offer-storage");
  const { enqueueOutboxOp } = await import("@/server/integrations/outbound/enqueue");
  const { slackChannelOffers } = await import("@/server/db/schema");
  const { slackCapabilityValue } = await import("@/server/integrations/slack/press-normalize");
  const { handleSlackInteractivityRequest } = await import("@/server/integrations/slack/ingress");
  async function offer(
    kind: "breakout" | "summary",
    channelId = f.channel.id,
    text = "We can continue in DM.",
    idempotencyKey = ulid(),
    offeringAgentId = offeringCoordinatorId,
  ) {
    return db.transaction(async (tx) => {
      const id = await createSlackChannelOffer(tx, {
        taskId: f.task.id,
        channelId,
        agentId: offeringAgentId,
        kind,
        text,
        idempotencyKey,
      });
      const op = await enqueueOutboxOp(tx, {
        subject: { taskId: f.task.id, channelId },
        op: "post",
        payload: { op: "post", text, offerId: id },
        actor: { kind: "agent", agentId: offeringAgentId },
        idempotencyKey,
      });
      await tx
        .update(slackChannelOffers)
        .set({ outboxId: op.id })
        .where(eq(slackChannelOffers.id, id));
      const [row] = await tx.select().from(slackChannelOffers).where(eq(slackChannelOffers.id, id));
      if (!row) throw new Error("offer_missing");
      return row;
    });
  }
  function press(
    target: { id: string; generation: number },
    kind: string,
    source: { channel: string; thread?: string } = {
      channel: jsonStringField(f.channel.coordinates, "channel") ?? "",
      thread: jsonStringField(f.channel.coordinates, "thread_ts") ?? "",
    },
    user: string = SLACK_CORE.humanUserId,
  ): JsonObject {
    return {
      type: "block_actions",
      team: { id: SLACK_CORE.workspaceId },
      api_app_id: SLACK_CORE.appId,
      user: { id: user },
      trigger_id: ulid(),
      channel: { id: source.channel },
      message: { ts: ulid(), ...(source.thread ? { thread_ts: source.thread } : {}) },
      actions: [
        {
          action_id: `unc_capability:${kind}`,
          action_ts: ulid(),
          value: slackCapabilityValue({
            kind,
            targetId: target.id,
            taskId: f.task.id,
            generation: target.generation,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        },
      ],
    };
  }
  async function deliver(payload: JsonObject) {
    const after = captureSlackAfter();
    const response = await handleSlackInteractivityRequest(
      signedSlackInteractivityRequest(payload, { installationId: f.installation.id }),
      f.installation.id,
      { db, after: after.after, pressClientFactory: () => f.client, pressBudgetMs: 20000 },
    );
    await after.run();
    return response;
  }
  async function drain() {
    for (let pass = 0; pass < 8; pass++) await f.outboxPass();
  }
  return { ...f, agent, offer, press, deliver, drain };
}

export function requireFixtureValue<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error("Required fixture value missing");
  return value;
}

/** Canonical source provenance for import-request fixtures; no legacy ref confers authority. */
export async function createSlackCanvasImportSource(
  db: AppDb,
  options: Parameters<typeof createSlackCoreMention>[1] = {},
) {
  const f = await createSlackCoreMention(db, options);
  // Import fixture messages exist remotely at the same exact signed timestamp.
  const receive: typeof f.receive = (event, eventId) => {
    f.seedRemoteMessage(event);
    return f.receive(event, eventId);
  };
  const { integrationInbox, integrationInboxDeliveries } = await import("@/server/db/schema");
  const { freezeSlackCanvasSourceAuthority, readSlackCanvasChannelAuthority } =
    await import("@/server/integrations/slack/canvas-authority");
  const { slackCoordinatesSchema, slackRoutingPayloadSchema } =
    await import("@/server/integrations/slack/routing-types");
  async function sourceForTask(taskId: string, messageTs?: string) {
    const deliveries = await db
      .select({ delivery: integrationInboxDeliveries, inbox: integrationInbox })
      .from(integrationInboxDeliveries)
      .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
      .where(eq(integrationInbox.connectionKey, f.installation.id));
    const original = deliveries.find(
      ({ delivery, inbox }) =>
        delivery.taskId === taskId &&
        delivery.status === "settled" &&
        (delivery.decision === "created" || delivery.decision === "followup") &&
        (messageTs === undefined ||
          slackRoutingPayloadSchema.parse(inbox.payload).ts === messageTs) &&
        inbox.eventClass === "fresh" &&
        !inbox.isDelete &&
        !inbox.actor.isBot &&
        !inbox.actor.machine &&
        inbox.actor.providerUserId === SLACK_CORE.humanUserId,
    );
    if (!original)
      throw new Error(
        `canvas_import_canonical_delivery_missing:${JSON.stringify(
          deliveries.map(({ delivery, inbox }) => ({
            taskId: delivery.taskId,
            status: delivery.status,
            decision: delivery.decision,
            reason: delivery.reason,
            actor: inbox.actor.providerUserId,
            eventClass: inbox.eventClass,
          })),
        )}`,
      );
    const originalPayload = slackRoutingPayloadSchema.parse(original.inbox.payload);
    const channels = await db.select().from(taskChannels).where(eq(taskChannels.taskId, taskId));
    const matches = channels.filter((channel) => {
      const parsed = slackCoordinatesSchema.safeParse(channel.coordinates);
      return (
        channel.provider === "slack" &&
        channel.status === "active" &&
        parsed.success &&
        parsed.data.installationId === f.installation.id &&
        parsed.data.channel === originalPayload.channelId &&
        parsed.data.thread_ts === (originalPayload.threadTs ?? originalPayload.ts)
      );
    });
    const channel = matches[0];
    if (matches.length !== 1 || !channel)
      throw new Error("canvas_import_canonical_channel_missing");
    const authority = await readSlackCanvasChannelAuthority(db, {
      taskId,
      channelId: channel.id,
      actorUserId: f.scaffold.userId,
    });
    if (!authority) throw new Error("canvas_import_canonical_authority_missing");
    return freezeSlackCanvasSourceAuthority(authority, {
      inboxId: original.inbox.id,
      deliveryId: original.delivery.id,
      externalUserId: SLACK_CORE.humanUserId,
    });
  }
  const sourceAuthority = await sourceForTask(f.task.id);
  async function messageSource(taskId: string, messageTs: string, text: string) {
    const source = await sourceForTask(taskId);
    const coordinates = slackCoordinatesSchema.parse(source.channel.coordinates);
    const ack = await receive(
      slackCoreMessage({
        type: "message",
        channel_type: "channel",
        channel: coordinates.channel,
        thread_ts: coordinates.thread_ts ?? messageTs,
        ts: messageTs,
        text,
      }),
    );
    if (ack.status !== 200) throw new Error("canvas_import_source_message_ack_failed");
    await f.inboxPass();
    return sourceForTask(taskId, messageTs);
  }
  async function createPeer(label: string) {
    const coordinates = slackCoordinatesSchema.parse(f.channel.coordinates);
    const ts = `${String(1_800_000_000 + (await f.createdTasks()).length)}.000100`;
    const before = new Set((await f.createdTasks()).map((task) => task.id));
    const event = slackCoreMessage({
      channel: coordinates.channel,
      ts,
      text: `<@${SLACK_CORE.botUserId}> ${label}`,
    });
    const ack = await receive(event);
    if (ack.status !== 200) throw new Error("canvas_import_peer_ack_failed");
    await f.inboxPass();
    const peer = (await f.createdTasks()).find((task) => !before.has(task.id));
    if (!peer) {
      const deliveries = await db
        .select({
          status: integrationInboxDeliveries.status,
          decision: integrationInboxDeliveries.decision,
          reason: integrationInboxDeliveries.reason,
        })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(eq(integrationInbox.connectionKey, f.installation.id));
      throw new Error(`canvas_import_peer_task_missing:${JSON.stringify(deliveries)}`);
    }
    await sourceForTask(peer.id);
    return peer;
  }
  return { ...f, receive, sourceAuthority, sourceForTask, messageSource, createPeer };
}

export { seedSlackTaskChannel } from "./slack";
