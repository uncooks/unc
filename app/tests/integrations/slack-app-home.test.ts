import { signedSlackCoreRequest, captureSlackAfter } from "../helpers/slack-core";
import { handleSlackEventsRequest, SlackDedupeStore } from "@/server/integrations/slack/ingress";
import { ReplicaTransport } from "@/server/replica/transport";
import { replicaTestNetwork } from "../helpers/replica";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { getDb } from "@/server/db/client";
import { dispatchSlackAccountEvent } from "@/server/integrations/slack/account-event-registry";
import type {
  AccountSlackClientFactory,
  SlackAccountIntegrationRow,
} from "@/server/integrations/slack/client";
import { ulid } from "ulid";
import { isJsonObject, type JsonObject } from "@/lib/json-value";
import {
  integrationInbox,
  integrationInboxDeliveries,
  tasks,
  externalIdentities,
  externalIdentityClaims,
  taskChannels,
  projectIntegrations,
  events,
  integrationOutbox,
  slackInstallationSecrets,
  members,
  users,
} from "@/server/db/schema";
import { handleAppHomeOpenedEvent } from "@/server/integrations/slack/app-home";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import {
  flattenSlackBindingContext,
  asSlackAccountIntegration,
  type IntegrationRow,
} from "@/server/integrations/slack/client";
import * as identityModule from "@/server/integrations/slack/identity";
function createCoreHomeDispatcher(options: {
  clientFactory: AccountSlackClientFactory;
  now?: () => Date;
}) {
  return {
    event: async ({
      integration,
      payload,
    }: {
      integration: SlackAccountIntegrationRow;
      payload: JsonObject;
    }) => {
      if (payload.event == null || !isJsonObject(payload.event))
        throw new Error("fixture: missing event");
      await dispatchSlackAccountEvent(getDb(), integration, payload.event, options);
    },
  };
}
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  createFakeSlackClient,
  type FakeSlackClient,
  type FakeSlackOptions,
} from "../helpers/fake-slack";
import {
  seedSlackIntegration,
  seedExternalIdentity,
  seedSlackBinding,
  seedSlackProjectAccess,
} from "../helpers/slack";
import {
  buildAppHomeView,
  type HomeConversation,
  HOME_OPEN_MAX,
} from "@/server/integrations/slack/app-home-blocks";
import { IDENTITY_LINK_ACTION_ID } from "@/server/integrations/slack/identity-offer";
import { handleSlackDmChildInteractivity } from "@/server/integrations/slack/dm-child-interactivity";
import { type LegacyTaskStatus } from "@/lib/task-state/events";
import { eq } from "drizzle-orm";
import { memberRouter } from "@/server/trpc/routers/member";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

describe("app home", () => {
  const TEAM = "T1";
  const DM = "D_HOME";
  const HUMAN = "U_HOME";

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function homeEvent(view?: JsonObject): JsonObject {
    return {
      type: "event_callback",
      team_id: TEAM,
      api_app_id: "A_HOME",
      event_id: ulid(),
      event: {
        type: "app_home_opened",
        tab: "home",
        user: HUMAN,
        channel: DM,
        ...(view ? { view } : {}),
      },
    };
  }

  function publishedView(client: FakeSlackClient): JsonObject {
    const args = client.callsTo("views.publish").at(-1)?.args;
    if (args == null || !isJsonObject(args) || args.view == null || !isJsonObject(args.view)) {
      throw new Error("missing published view");
    }
    return args.view;
  }

  async function seedHomeIntegration(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    projectId: string,
    scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
  ) {
    const seeded = await seedSlackIntegration(db, scaffold);
    const context = await loadSlackBindingContext(db, {
      bindingId: seeded.binding.id,
      projectId,
    });
    if (!context) throw new Error("fixture: Slack binding context not found");
    return {
      accountIntegration: asSlackAccountIntegration(seeded.integration),
      bindingIntegration: flattenSlackBindingContext(context),
    };
  }

  describe("App Home processor dispatch", () => {
    it("skips a same-version digest but republishes one from a previous card version", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const { accountIntegration, bindingIntegration } = await seedHomeIntegration(
          db,
          scaffold.projectId,
          scaffold,
        );
        await db.insert(externalIdentities).values({
          id: ulid(),
          accountId: scaffold.accountId,
          provider: "slack",
          externalWorkspaceId: TEAM,
          externalUserId: HUMAN,
          userId: scaffold.userId,
          provenance: "admin_mapping",
        });
        await db.insert(taskChannels).values({
          id: randomUUID(),
          taskId: scaffold.taskId,
          provider: "slack",
          kind: "dm",
          logicalKey: "home",
          coordinates: {
            installationId: accountIntegration.id,
            channel: DM,
            thread_ts: "1700000000.000001",
            ownerProviderUserId: HUMAN,
          },
          ownerUserId: scaffold.userId,
          privacy: "private",
          accessRevision: accountIntegration.accessRevision,
          bindingRevision: bindingIntegration.bindingRevision,
        });
        const client = createFakeSlackClient();
        const processor = createCoreHomeDispatcher({ clientFactory: () => client });

        await processor.event({ integration: accountIntegration, payload: homeEvent() });
        expect(client.callsTo("views.publish")).toHaveLength(1);
        expect(client.callsTo("chat.getPermalink")).toHaveLength(1);
        const firstView = publishedView(client);
        expect(JSON.stringify(firstView)).toContain("Your conversations");
        expect(JSON.stringify(firstView)).toContain("Open thread");
        expect(firstView.private_metadata).toMatch(/^unc-home:v2:[a-f0-9]{64}:c$/);
        const privateMetadata = firstView.private_metadata;
        if (typeof privateMetadata !== "string") throw new Error("missing private metadata");

        const permalinkCalls = client.callsTo("chat.getPermalink").length;
        await processor.event({
          integration: accountIntegration,
          payload: homeEvent({
            hash: "fake-view-hash-1",
            private_metadata: privateMetadata,
          }),
        });

        expect(client.callsTo("views.publish")).toHaveLength(1);
        expect(client.callsTo("chat.getPermalink")).toHaveLength(permalinkCalls);

        const previousVersionMetadata = privateMetadata.replace(
          /^unc-home:[^:]+:/,
          "unc-home:previous-version:",
        );
        expect(previousVersionMetadata).not.toBe(privateMetadata);
        await processor.event({
          integration: accountIntegration,
          payload: homeEvent({
            hash: "fake-view-hash-1",
            private_metadata: previousVersionMetadata,
          }),
        });

        expect(client.callsTo("views.publish")).toHaveLength(2);
        expect(client.callsTo("chat.getPermalink")).toHaveLength(permalinkCalls + 1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("dispatches verified Home opens without invoking legacy event intake", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const { accountIntegration } = await seedHomeIntegration(db, scaffold.projectId, scaffold);
        const client = createFakeSlackClient();
        const detached = captureSlackAfter();
        const event = vi.fn(() => Promise.resolve());
        const response = await handleSlackEventsRequest(
          signedSlackCoreRequest(accountIntegration.id, homeEvent(), {
            signingSecret: accountIntegration.signingSecret,
          }),
          accountIntegration.id,
          {
            db,
            after: detached.after,
            dedupe: new SlackDedupeStore(),
            pressClientFactory: () => client,
          },
        );
        expect(response.status).toBe(200);
        await detached.run();
        expect(client.callsTo("views.publish")).toHaveLength(1);
        expect(event).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    // Two dedupe stores stand in for two replicas receiving Slack's redelivery.
    it("processes a redelivered event once across replicas sharing Redis (audit F20)", async () => {
      const { db, pglite } = await createTestDatabase();
      const network = replicaTestNetwork();
      const offline = network.endpoint();
      const replicaA = new ReplicaTransport(network.endpoint().io);
      const replicaB = new ReplicaTransport(network.endpoint().io);
      const replicaOffline = new ReplicaTransport(offline.io);
      const transports = [replicaA, replicaB, replicaOffline];
      try {
        for (const transport of transports) await transport.start();
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const { accountIntegration } = await seedHomeIntegration(db, scaffold.projectId, scaffold);
        const client = createFakeSlackClient();
        const deliver = async (dedupe: SlackDedupeStore, eventId: string) => {
          const detached = captureSlackAfter();
          const response = await handleSlackEventsRequest(
            signedSlackCoreRequest(
              accountIntegration.id,
              { ...homeEvent(), event_id: eventId },
              { signingSecret: accountIntegration.signingSecret },
            ),
            accountIntegration.id,
            { db, after: detached.after, dedupe, pressClientFactory: () => client },
          );
          expect(response.status).toBe(200);
          await detached.run();
        };
        const shared = (transport: ReplicaTransport) =>
          new SlackDedupeStore({ transport: () => transport });

        await deliver(shared(replicaA), "Ev-shared");
        const once = client.calls.length;
        expect(client.callsTo("views.publish")).toHaveLength(1);
        await deliver(shared(replicaB), "Ev-shared");
        expect(client.calls).toHaveLength(once);

        // Without a transport each replica dedupes only its own deliveries.
        await deliver(new SlackDedupeStore(), "Ev-local");
        await deliver(new SlackDedupeStore(), "Ev-local");
        expect(client.callsTo("views.publish")).toHaveLength(3);

        // While Redis is unavailable there is no shared dedupe; the local map still holds.
        await offline.disconnect();
        const isolated = shared(replicaOffline);
        await deliver(isolated, "Ev-shared");
        expect(client.callsTo("views.publish")).toHaveLength(4);
        await deliver(isolated, "Ev-shared");
        expect(client.callsTo("views.publish")).toHaveLength(4);
      } finally {
        for (const transport of transports) await transport.close();
        await destroyTestDatabase(pglite);
      }
    });

    it("ignores a non-Home tab", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const { accountIntegration } = await seedHomeIntegration(db, scaffold.projectId, scaffold);
        const client = createFakeSlackClient();
        const processor = createCoreHomeDispatcher({ clientFactory: () => client });

        await processor.event({
          integration: accountIntegration,
          payload: {
            type: "event_callback",
            event: { type: "app_home_opened", tab: "messages", user: HUMAN, channel: DM },
          },
        });

        expect(client.calls).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("fails closed when an identity somehow exists without its required membership", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const { accountIntegration } = await seedHomeIntegration(db, scaffold.projectId, scaffold);
        await db.insert(externalIdentities).values({
          id: ulid(),
          accountId: scaffold.accountId,
          provider: "slack",
          externalWorkspaceId: TEAM,
          externalUserId: HUMAN,
          userId: scaffold.userId,
          provenance: "admin_mapping",
        });
        vi.spyOn(identityModule, "isAccountMember").mockResolvedValueOnce(false);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const client = createFakeSlackClient();

        const result = await handleAppHomeOpenedEvent(
          { db, clientFactory: () => client },
          {
            integration: accountIntegration,
            event: { type: "app_home_opened", tab: "home", user: HUMAN, channel: DM },
          },
        );

        expect(result).toEqual({ published: false, reason: "identity_without_membership" });
        expect(client.callsTo("views.publish")).toHaveLength(0);
        expect(client.callsTo("chat.getPermalink")).toHaveLength(0);
        expect(console.error).toHaveBeenCalledWith(
          "[slack-app-home] identity exists without account membership",
          { integrationId: accountIntegration.id, slackUserId: HUMAN },
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("app home blocks", () => {
  const ACTIVITY = new Date("2026-08-21T12:34:56.000Z");

  function conversation(overrides: Partial<HomeConversation> = {}): HomeConversation {
    return {
      refId: "ref-1",
      kind: "dm",
      taskNumber: 42,
      title: "A conversation",
      status: "running",
      activityAt: ACTIVITY,
      permalink: "https://slack.example/archives/D1/p1",
      taskUrl: "https://unc.example/acme/project/42",
      ...overrides,
    };
  }

  function blocks(view: JsonObject): JsonObject[] {
    return Array.isArray(view.blocks)
      ? view.blocks.filter((block): block is JsonObject => isJsonObject(block))
      : [];
  }

  function serialized(view: JsonObject): string {
    return JSON.stringify(view);
  }

  describe("buildAppHomeView", () => {
    it("builds connect cards with the shared claim button only when allowed", () => {
      const withButton = buildAppHomeView({
        kind: "connect",
        slackUserId: "U123",
        claimButton: true,
      });
      const withoutButton = buildAppHomeView({
        kind: "connect",
        slackUserId: "U123",
        claimButton: false,
      });

      expect(withButton).toMatchObject({ type: "home", private_metadata: "" });
      expect(serialized(withButton)).toContain("U123");
      expect(serialized(withButton)).toContain(IDENTITY_LINK_ACTION_ID);
      expect(serialized(withoutButton)).not.toContain(IDENTITY_LINK_ACTION_ID);
    });

    it("adds connect feedback as inert text", () => {
      const view = buildAppHomeView({
        kind: "connect",
        slackUserId: "U123",
        claimButton: true,
        notice: "Couldn't link <@U_ATTACK> & retry",
      });

      expect(serialized(view)).toContain("Couldn't link &lt;@U_ATTACK&gt; &amp; retry");
    });

    it("shows the empty-open state and omits the closed divider and header", () => {
      const view = buildAppHomeView({ kind: "index", open: [], closed: [], openOverflowed: false });

      expect(serialized(view)).toContain("no open conversations");
      expect(serialized(view)).not.toContain("Recently closed");
      expect(blocks(view).some((block) => block.type === "divider")).toBe(false);
    });

    it("renders overflow and recently closed without claiming an overflow count", () => {
      const view = buildAppHomeView({
        kind: "index",
        open: [conversation()],
        closed: [conversation({ refId: "closed", closedAt: ACTIVITY })],
        openOverflowed: true,
      });

      expect(serialized(view)).toContain("More open conversations");
      expect(serialized(view)).toContain("Recently closed");
      expect(blocks(view).some((block) => block.type === "divider")).toBe(true);
    });

    it("escapes user titles, links the unc task, and emits a stable Slack date token", () => {
      const view = buildAppHomeView({
        kind: "index",
        open: [conversation({ title: "Fix <this> & that" })],
        closed: [],
        openOverflowed: false,
      });
      const text = serialized(view);

      expect(text).toContain("Fix &lt;this&gt; &amp; that");
      expect(text).toContain("<https://unc.example/acme/project/42|#42>");
      expect(text).toContain(
        "<!date^1787315696^{date_short_pretty} at {time}|2026-08-21T12:34:56.000Z>",
      );
      expect(text).not.toMatch(/ago/);
    });

    it("degrades a missing permalink to no accessory and a missing task URL to a plain number", () => {
      const view = buildAppHomeView({
        kind: "index",
        open: [conversation({ permalink: undefined, taskUrl: undefined })],
        closed: [],
        openOverflowed: false,
      });
      const section = blocks(view).find((block) => block.type === "section");

      expect(section?.accessory).toBeUndefined();
      expect(serialized(section ?? {})).toContain("#42");
      expect(serialized(section ?? {})).not.toContain("|#42>");
    });
  });
});

describe("app home interactivity", () => {
  const HUMAN = "UHOMEPRESS";

  function homePress(): JsonObject {
    return {
      type: "block_actions",
      user: { id: HUMAN },
      container: { type: "view", view_id: "V_HOME" },
      view: { hash: "current-home-hash" },
      actions: [{ type: "button", action_id: IDENTITY_LINK_ACTION_ID }],
    };
  }

  function renderedView(client: FakeSlackClient): string {
    const args = client.callsTo("views.publish").at(-1)?.args;
    if (args == null || !isJsonObject(args) || args.view == null || !isJsonObject(args.view)) {
      throw new Error("missing Home view");
    }
    return JSON.stringify(args.view);
  }

  describe("Home-origin identity link feedback", () => {
    const originalOrigin = process.env.UNC_PUBLIC_URL;

    afterEach(() => {
      if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
      else process.env.UNC_PUBLIC_URL = originalOrigin;
    });

    it("republishes claim_unavailable feedback instead of silently returning", async () => {
      delete process.env.UNC_PUBLIC_URL;
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const seeded = await seedSlackIntegration(db, scaffold);
        const context = await loadSlackBindingContext(db, {
          bindingId: seeded.binding.id,
          projectId: scaffold.projectId,
        });
        if (!context) throw new Error("fixture: Slack binding context not found");
        const client = createFakeSlackClient({
          users: {
            [HUMAN]: {
              id: HUMAN,
              name: "home-presser",
              team_id: context.integration.externalWorkspaceId,
              profile: { email: "home-presser@example.test" },
            },
          },
        });

        await handleSlackDmChildInteractivity(
          { db, accountClientFactory: () => client },
          { integration: asSlackAccountIntegration(seeded.integration), payload: homePress() },
        );

        expect(client.callsTo("response_url")).toHaveLength(0);
        expect(client.callsTo("views.publish")).toHaveLength(1);
        expect(renderedView(client)).toContain("no_public_origin");
        expect(renderedView(client)).not.toContain(IDENTITY_LINK_ACTION_ID);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("issues an account-scoped Home claim without a default project", async () => {
      process.env.UNC_PUBLIC_URL = "https://unc.example";
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const seeded = await seedSlackIntegration(db, scaffold, {
          integration: { defaultProjectId: null },
        });
        const client = createFakeSlackClient({
          users: {
            [HUMAN]: {
              id: HUMAN,
              team_id: "T1",
              profile: { email: "home-no-default@example.test" },
            },
          },
        });
        await handleSlackDmChildInteractivity(
          { db, accountClientFactory: () => client },
          { integration: asSlackAccountIntegration(seeded.integration), payload: homePress() },
        );
        const [claim] = await db.select().from(externalIdentityClaims);
        expect(claim?.accountIntegrationId).toBe(seeded.integration.id);
        expect(claim?.originProjectId).toBeNull();
        expect(claim?.originIntegrationId).toBeNull();
        expect(client.callsTo("conversations.open")).toHaveLength(0);
        expect(client.callsTo("chat.postMessage")).toHaveLength(0);
        const [hold] = await db.select().from(integrationInboxDeliveries);
        expect(hold).toMatchObject({
          status: "awaiting_identity",
          eventsLoopId: null,
          taskId: null,
          candidates: [],
        });
        const [inbox] = await db.select().from(integrationInbox);
        expect(inbox?.eventType).toBe("slack.identity_link");
        const { createIntegrationOutboxDispatchJob } =
          await import("@/server/integrations/outbound/processor");
        const { runSlackCoreJobPass } = await import("../helpers/slack-core");
        const { withSlackRoutingClientFactory } =
          await import("@/server/integrations/slack/routing-provider");
        await withSlackRoutingClientFactory(
          () => client,
          () => runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db)),
        );
        expect(client.callsTo("conversations.open")).toHaveLength(1);
        expect(client.callsTo("chat.postMessage")).toHaveLength(1);
        expect(await db.select().from(tasks)).toHaveLength(1);
        expect(renderedView(client)).toContain("Check your DMs");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
    it("republishes the ineligible reason without issuing a claim", async () => {
      process.env.UNC_PUBLIC_URL = "https://unc.example";
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const seeded = await seedSlackIntegration(db, scaffold);
        const context = await loadSlackBindingContext(db, {
          bindingId: seeded.binding.id,
          projectId: scaffold.projectId,
        });
        if (!context) throw new Error("fixture: Slack binding context not found");
        const client = createFakeSlackClient({
          users: {
            [HUMAN]: {
              id: HUMAN,
              name: "guest",
              team_id: context.integration.externalWorkspaceId,
              is_restricted: true,
            },
          },
        });

        await handleSlackDmChildInteractivity(
          { db, accountClientFactory: () => client },
          { integration: asSlackAccountIntegration(seeded.integration), payload: homePress() },
        );

        expect(client.callsTo("views.publish")).toHaveLength(1);
        expect(renderedView(client)).toMatch(/guest|Slack Connect/);
        expect(client.callsTo("conversations.open")).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("app home.acceptance", () => {
  const TEAM = "T1";
  const DM = "D_HOME_ACCEPTANCE";
  const HUMAN = "U_HOME_ACCEPTANCE";
  const NOW = new Date("2026-08-21T12:00:00.000Z");

  const originalOrigin = process.env.UNC_PUBLIC_URL;

  beforeEach(() => {
    delete process.env.UNC_PUBLIC_URL;
  });

  afterEach(() => {
    if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
    else process.env.UNC_PUBLIC_URL = originalOrigin;
  });

  interface ConversationSeed {
    taskId: string;
    refId: string;
    externalId: string;
    title: string;
    ts: string;
  }

  function ago(milliseconds: number): Date {
    return new Date(NOW.getTime() - milliseconds);
  }

  function daysAgo(days: number): Date {
    return ago(days * 24 * 60 * 60 * 1000);
  }

  function hoursAgo(hours: number): Date {
    return ago(hours * 60 * 60 * 1000);
  }

  function homePayload(
    args: {
      channel?: string;
      user?: string;
      view?: JsonObject;
      eventId?: string;
    } = {},
  ): JsonObject {
    return {
      type: "event_callback",
      event_id: args.eventId ?? ulid(),
      event: {
        type: "app_home_opened",
        tab: "home",
        user: args.user ?? HUMAN,
        channel: args.channel ?? DM,
        ...(args.view ? { view: args.view } : {}),
      },
    };
  }

  function publishedView(client: FakeSlackClient): JsonObject {
    const args = client.callsTo("views.publish").at(-1)?.args;
    if (args == null || !isJsonObject(args) || args.view == null || !isJsonObject(args.view)) {
      throw new Error("missing published Home view");
    }
    return args.view;
  }

  function currentEventView(client: FakeSlackClient): JsonObject {
    const metadata = publishedView(client).private_metadata;
    if (typeof metadata !== "string")
      throw new Error("published Home view has no private metadata");
    return { hash: "current-home-view-hash", private_metadata: metadata };
  }

  function blocksOf(view: JsonObject): JsonObject[] {
    return Array.isArray(view.blocks)
      ? view.blocks.filter((block): block is JsonObject => isJsonObject(block))
      : [];
  }

  function blockText(block: JsonObject): string {
    return block.text != null && isJsonObject(block.text) && typeof block.text.text === "string"
      ? block.text.text
      : "";
  }

  function conversationSections(client: FakeSlackClient): JsonObject[] {
    return blocksOf(publishedView(client)).filter((block) => {
      const text = blockText(block);
      return block.type === "section" && /^\*[^*]+\* · /.test(text);
    });
  }

  function conversationTitles(client: FakeSlackClient): string[] {
    return conversationSections(client).map((block) => {
      const match = /^\*([^*]+)\*/.exec(blockText(block));
      if (!match?.[1]) throw new Error("conversation block has no title");
      return match[1];
    });
  }

  function sectionFor(client: FakeSlackClient, title: string): JsonObject {
    const block = conversationSections(client).find((candidate) =>
      blockText(candidate).startsWith(`*${title}*`),
    );
    if (!block) throw new Error(`missing conversation section ${title}`);
    return block;
  }

  async function seedConversation(
    db: TestDb,
    scaffold: ScaffoldResult,
    integration: IntegrationRow,
    args: {
      number: number;
      title: string;
      ts: string;
      kind?: "dm" | "breakout";
      ownerUserId?: string;
      status?: LegacyTaskStatus;
      createdAt: Date;
      closedAt?: Date;
    },
  ): Promise<ConversationSeed> {
    const taskId = ulid();
    const refId = randomUUID();
    const externalId = `slack:${integration.externalWorkspaceId}:${DM}:${args.ts}`;
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: taskId,
        projectId: scaffold.projectId,
        number: args.number,
        workflowId: scaffold.workflowId,
        slug: `home-${String(args.number)}`,
        title: args.title,
        content: "Home acceptance fixture",
        kind: "collab",
        origin: "channel",
        integrationId: integration.id,
        createdBy: scaffold.userId,

        deliveryCode: "not_required",
        resultRequirement: "optional",
      }),
      commandId: `test:slack-app-home:create:${taskId}`,
      ingress: "slack",

      receipt: { scope: "project", scopeId: scaffold.projectId },
    });
    if (args.status && args.status !== "created") {
      await installLegacyTaskStatusPreset(db, taskId, args.status);
    }
    await db.insert(taskChannels).values({
      id: refId,
      taskId,
      provider: "slack",
      kind: "dm",
      side: args.kind === "breakout",
      logicalKey: `home:${refId}`,
      coordinates: {
        installationId: integration.accountIntegrationId,
        channel: DM,
        thread_ts: args.ts,
        ownerProviderUserId: HUMAN,
      },
      ownerUserId: args.ownerUserId ?? scaffold.userId,
      privacy: "private",
      accessRevision: integration.accessRevision,
      bindingRevision: integration.bindingRevision,
      createdAt: args.createdAt,
      status: args.closedAt ? "closed" : "active",
      ...(args.closedAt ? { closedAt: args.closedAt } : {}),
    });
    return { taskId, refId, externalId, title: args.title, ts: args.ts };
  }

  async function seedInboundActivity(
    db: TestDb,
    scaffold: ScaffoldResult,
    conversation: ConversationSeed,
    createdAt: Date,
  ): Promise<void> {
    await db.insert(events).values({
      id: ulid(),
      taskId: conversation.taskId,
      channelId: conversation.refId,
      eventType: "UserChat",
      source: "user",
      payload: {
        type: "UserChat",
        userId: scaffold.userId,
        text: `activity for ${conversation.title}`,
      },
      createdAt,
    });
  }

  async function seedOutboundActivity(
    db: TestDb,
    scaffold: ScaffoldResult,
    integration: IntegrationRow,
    conversation: ConversationSeed,
    args: { createdAt: Date; delivered: boolean },
  ): Promise<void> {
    await db.insert(integrationOutbox).values({
      accountId: scaffold.accountId,
      projectId: scaffold.projectId,
      taskId: conversation.taskId,
      channelId: conversation.refId,
      destination: {
        provider: "slack",
        kind: "dm",
        connection: {
          accountId: scaffold.accountId,
          provider: "slack",
          connectionKey: integration.accountIntegrationId,
        },
        coordinates: {
          installationId: integration.accountIntegrationId,
          channel: DM,
          thread_ts: conversation.ts,
        },
        logicalKey: `home:${conversation.refId}`,
      },
      op: "post",
      payload: { op: "post", text: "activity" },
      actor: { kind: "system" },
      idempotencyKey: ulid(),
      status: args.delivered ? "sent" : "pending",
      providerMessageId: args.delivered ? "1999999999.000001" : null,
      sentAt: args.delivered ? args.createdAt : null,
      createdAt: args.createdAt,
    });
  }

  function fakeOptions(overrides: FakeSlackOptions = {}): FakeSlackOptions {
    return {
      authTest: { user_id: "U_BOT", bot_id: "B_BOT", team_id: TEAM },
      users: { [HUMAN]: { id: HUMAN, team_id: TEAM } },
      ...overrides,
    };
  }

  async function seedHomeIntegration(db: TestDb, scaffold: ScaffoldResult) {
    const seeded = await seedSlackIntegration(db, scaffold, {
      integration: { externalWorkspaceId: TEAM },
    });
    const context = await loadSlackBindingContext(db, {
      bindingId: seeded.binding.id,
      projectId: scaffold.projectId,
    });
    if (!context) throw new Error("fixture: Slack binding context not found");
    return {
      accountIntegration: asSlackAccountIntegration(seeded.integration),
      integration: flattenSlackBindingContext(context),
    };
  }

  async function seedMappedBase() {
    const database = await createTestDatabase();
    const scaffold = await scaffoldTask(database.db, { withWorker: false });
    const seeded = await seedSlackIntegration(database.db, scaffold, {
      integration: { externalWorkspaceId: TEAM },
    });
    const context = await loadSlackBindingContext(database.db, {
      bindingId: seeded.binding.id,
      projectId: scaffold.projectId,
    });
    if (!context) throw new Error("fixture: Slack binding context not found");
    const integration = flattenSlackBindingContext(context);
    await seedExternalIdentity(database.db, scaffold, {
      externalUserId: HUMAN,
      workspaceId: TEAM,
    });
    return {
      ...database,
      scaffold,
      integration,
      accountIntegration: asSlackAccountIntegration(seeded.integration),
    };
  }

  function memberCallerContext(db: TestDb, scaffold: ScaffoldResult) {
    return {
      db,
      session: {
        session: {
          id: "home-acceptance-session",
          userId: scaffold.userId,
          expiresAt: new Date(NOW.getTime() + 86_400_000),
          token: "home-acceptance-token",
          createdAt: NOW,
          updatedAt: NOW,
          activeOrganizationId: scaffold.accountId,
        },
        user: {
          id: scaffold.userId,
          name: "testuser",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      },
    };
  }

  describe("Slack App Home acceptance", () => {
    it("orders the published index by core channel activity", async () => {
      const f = await seedMappedBase();
      try {
        const a = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 11,
          title: "A recent inbound",
          ts: "1700000011.000011",
          createdAt: daysAgo(10),
        });
        const b = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 12,
          title: "B delivered outbound",
          ts: "1700000012.000012",
          createdAt: daysAgo(5),
        });
        const c = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 13,
          title: "C creation only",
          ts: "1700000013.000013",
          createdAt: hoursAgo(3),
        });
        await seedInboundActivity(f.db, f.scaffold, a, hoursAgo(1));
        await seedOutboundActivity(f.db, f.scaffold, f.integration, b, {
          createdAt: hoursAgo(2),
          delivered: true,
        });

        const client = createFakeSlackClient();
        const processor = createCoreHomeDispatcher({
          clientFactory: () => client,
          now: () => NOW,
        });
        await processor.event({ integration: f.accountIntegration, payload: homePayload() });

        expect(client.callsTo("views.publish")).toHaveLength(1);
        expect(conversationTitles(client)).toEqual([a.title, b.title, c.title]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("does not treat an undelivered outbound reservation as activity", async () => {
      const f = await seedMappedBase();
      try {
        const reserved = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 21,
          title: "Old with reservation",
          ts: "1700000021.000021",
          createdAt: daysAgo(2),
        });
        const genuinelyRecent = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 22,
          title: "Newer conversation",
          ts: "1700000022.000022",
          createdAt: hoursAgo(4),
        });
        await seedOutboundActivity(f.db, f.scaffold, f.integration, reserved, {
          createdAt: hoursAgo(1),
          delivered: false,
        });

        const client = createFakeSlackClient();
        const processor = createCoreHomeDispatcher({
          clientFactory: () => client,
          now: () => NOW,
        });
        await processor.event({ integration: f.accountIntegration, payload: homePayload() });

        expect(client.callsTo("views.publish")).toHaveLength(1);
        expect(conversationTitles(client)).toEqual([genuinelyRecent.title, reserved.title]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("lists both an open dm and an open breakout", async () => {
      const f = await seedMappedBase();
      try {
        const dm = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 31,
          title: "Direct conversation",
          ts: "1700000031.000031",
          kind: "dm",
          createdAt: hoursAgo(1),
        });
        const breakout = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 32,
          title: "Breakout conversation",
          ts: "1700000032.000032",
          kind: "breakout",
          createdAt: hoursAgo(2),
        });

        const client = createFakeSlackClient();
        const processor = createCoreHomeDispatcher({
          clientFactory: () => client,
          now: () => NOW,
        });
        await processor.event({ integration: f.accountIntegration, payload: homePayload() });

        expect(conversationTitles(client)).toEqual([dm.title, breakout.title]);
        expect(client.callsTo("chat.getPermalink")).toHaveLength(2);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("keeps all visible rows and the overflow notice when one thread is permanently missing", async () => {
      const f = await seedMappedBase();
      try {
        const conversations: ConversationSeed[] = [];
        for (let index = 0; index <= HOME_OPEN_MAX; index += 1) {
          conversations.push(
            await seedConversation(f.db, f.scaffold, f.integration, {
              number: 130 + index,
              title: `Overflow conversation ${String(index)}`,
              ts: `1700000130.${String(index).padStart(6, "0")}`,
              createdAt: hoursAgo(index + 1),
            }),
          );
        }
        const missing = conversations[0];
        if (!missing) throw new Error("missing overflow fixture");
        const client = createFakeSlackClient({
          getPermalinkErrors: { [`${DM}:${missing.ts}`]: "message_not_found" },
        });
        const processor = createCoreHomeDispatcher({
          clientFactory: () => client,
          now: () => NOW,
        });

        await processor.event({ integration: f.accountIntegration, payload: homePayload() });

        expect(conversationTitles(client)).toHaveLength(HOME_OPEN_MAX);
        expect(conversationTitles(client)).toContain(missing.title);
        expect(sectionFor(client, missing.title).accessory).toBeUndefined();
        expect(JSON.stringify(publishedView(client))).toContain("More open conversations");
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("indexes accessible own conversations across projects and hides disabled bindings", async () => {
      const f = await seedMappedBase();
      try {
        const local = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 41,
          title: "Local project conversation",
          ts: "1700000041.000041",
          createdAt: hoursAgo(2),
        });
        const foreignScaffold = await scaffoldTask(f.db, {
          accountId: f.scaffold.accountId,
          userId: f.scaffold.userId,
          withWorker: false,
        });
        await seedSlackProjectAccess(f.db, f.accountIntegration, foreignScaffold.projectId);
        const foreignBinding = await seedSlackBinding(f.db, foreignScaffold, f.accountIntegration);
        const foreignContext = await loadSlackBindingContext(f.db, {
          bindingId: foreignBinding.id,
          projectId: foreignScaffold.projectId,
        });
        if (!foreignContext) throw new Error("test: foreign Slack binding context not found");
        const foreignIntegration = flattenSlackBindingContext(foreignContext);
        const foreign = await seedConversation(f.db, foreignScaffold, foreignIntegration, {
          number: 42,
          title: "Foreign project secret",
          ts: "1700000042.000042",
          createdAt: hoursAgo(1),
        });

        const client = createFakeSlackClient();
        const processor = createCoreHomeDispatcher({
          clientFactory: () => client,
          now: () => NOW,
        });
        await processor.event({ integration: f.accountIntegration, payload: homePayload() });

        expect(conversationTitles(client)).toEqual([foreign.title, local.title]);
        expect(client.callsTo("chat.getPermalink")).toHaveLength(2);
        await f.db
          .update(projectIntegrations)
          .set({ disabledAt: NOW, disabledReason: "disconnected" })
          .where(eq(projectIntegrations.id, foreignBinding.id));
        await processor.event({ integration: f.accountIntegration, payload: homePayload() });
        expect(conversationTitles(client)).toEqual([local.title]);
        expect(JSON.stringify(publishedView(client))).not.toContain(foreign.title);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("fences open refs owned by another Slack identity in the same DM", async () => {
      const f = await seedMappedBase();
      try {
        const otherUserId = ulid();
        await f.db.insert(users).values({
          id: otherUserId,
          name: "other owner",
          email: `${otherUserId}@test.local`,
        });
        await f.db.insert(members).values({
          id: ulid(),
          organizationId: f.scaffold.accountId,
          userId: otherUserId,
          role: "member",
          createdAt: NOW,
        });
        const own = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 51,
          title: "Viewer owned",
          ts: "1700000051.000051",
          createdAt: hoursAgo(2),
        });
        const other = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 52,
          title: "Other owner secret",
          ts: "1700000052.000052",
          ownerUserId: otherUserId,
          createdAt: hoursAgo(1),
        });

        const client = createFakeSlackClient();
        const processor = createCoreHomeDispatcher({
          clientFactory: () => client,
          now: () => NOW,
        });
        await processor.event({ integration: f.accountIntegration, payload: homePayload() });

        expect(conversationTitles(client)).toEqual([own.title]);
        expect(JSON.stringify(publishedView(client))).not.toContain(other.title);
        expect(client.callsTo("chat.getPermalink")).toHaveLength(1);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("shows the ten newest recent closures and omits the section when none qualify", async () => {
      const f = await seedMappedBase();
      try {
        const closureSpecs = [
          { days: 1, title: "Closed day 1", status: "completed" as const },
          { days: 2, title: "Cancelled day 2", status: "cancelled" as const },
          { days: 3, title: "Closed day 3", status: "completed" as const },
          { days: 4, title: "Closed day 4", status: "completed" as const },
          { days: 5, title: "Closed day 5", status: "completed" as const },
          { days: 6, title: "Closed day 6", status: "completed" as const },
          { days: 7, title: "Closed day 7", status: "completed" as const },
          { days: 8, title: "Closed day 8", status: "completed" as const },
          { days: 9, title: "Closed day 9", status: "completed" as const },
          { days: 29, title: "Closed day 29", status: "completed" as const },
          { days: 29.5, title: "Capped day 29.5", status: "completed" as const },
        ];
        for (const [index, spec] of closureSpecs.entries()) {
          await seedConversation(f.db, f.scaffold, f.integration, {
            number: 60 + index,
            title: spec.title,
            ts: `1700000060.${String(index).padStart(6, "0")}`,
            status: spec.status,
            createdAt: daysAgo(spec.days + 1),
            closedAt: daysAgo(spec.days),
          });
        }
        const tooOld = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 80,
          title: "Closed day 31",
          ts: "1700000080.000080",
          status: "completed",
          createdAt: daysAgo(32),
          closedAt: daysAgo(31),
        });

        const client = createFakeSlackClient();
        const processor = createCoreHomeDispatcher({
          clientFactory: () => client,
          now: () => NOW,
        });
        await processor.event({ integration: f.accountIntegration, payload: homePayload() });

        expect(conversationTitles(client)).toEqual(
          closureSpecs.slice(0, 10).map((spec) => spec.title),
        );
        const rendered = JSON.stringify(publishedView(client));
        expect(rendered).toContain("Recently closed");
        expect(rendered).toContain("Cancelled day 2");
        expect(rendered).toContain("cancelled");
        expect(rendered).toContain("Closed day 29");
        expect(rendered).not.toContain("Capped day 29.5");
        expect(rendered).not.toContain(tooOld.title);

        await processor.event({
          integration: f.accountIntegration,
          payload: homePayload({ channel: "D_HOME_EMPTY" }),
        });
        expect(client.callsTo("views.publish")).toHaveLength(2);
        expect(JSON.stringify(publishedView(client))).toContain("Recently closed");
        await f.db.update(taskChannels).set({ ownerUserId: null });
        await processor.event({ integration: f.accountIntegration, payload: homePayload() });
        expect(JSON.stringify(publishedView(client))).not.toContain("Recently closed");
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("skips an unchanged republish but publishes again after inbound activity", async () => {
      const f = await seedMappedBase();
      try {
        const conversation = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 91,
          title: "Dedupe conversation",
          ts: "1700000091.000091",
          createdAt: daysAgo(2),
        });
        const client = createFakeSlackClient();
        const processor = createCoreHomeDispatcher({
          clientFactory: () => client,
          now: () => NOW,
        });

        await processor.event({ integration: f.accountIntegration, payload: homePayload() });
        const unchangedView = currentEventView(client);
        await processor.event({
          integration: f.accountIntegration,
          payload: homePayload({ view: unchangedView }),
        });
        expect(client.callsTo("views.publish")).toHaveLength(1);

        await seedInboundActivity(f.db, f.scaffold, conversation, NOW);
        await processor.event({
          integration: f.accountIntegration,
          payload: homePayload({ view: unchangedView }),
        });
        expect(client.callsTo("views.publish")).toHaveLength(2);
        expect(conversationTitles(client)).toEqual([conversation.title]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("shows only the unmapped connect card and gates its claim button", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const { integration, accountIntegration } = await seedHomeIntegration(db, scaffold);
        const secret = await seedConversation(db, scaffold, integration, {
          number: 101,
          title: "Unmapped viewer must not see this",
          ts: "1700000101.000101",
          createdAt: hoursAgo(1),
        });
        process.env.UNC_PUBLIC_URL = "https://unc.example";

        const eligible = createFakeSlackClient(fakeOptions());
        await createCoreHomeDispatcher({ clientFactory: () => eligible }).event({
          integration: accountIntegration,
          payload: homePayload(),
        });
        expect(JSON.stringify(publishedView(eligible))).toContain(IDENTITY_LINK_ACTION_ID);
        expect(JSON.stringify(publishedView(eligible))).toContain(HUMAN);
        expect(JSON.stringify(publishedView(eligible))).not.toContain(secret.title);
        expect(eligible.callsTo("chat.getPermalink")).toHaveLength(0);

        const guest = createFakeSlackClient(
          fakeOptions({
            users: { [HUMAN]: { id: HUMAN, team_id: TEAM, is_restricted: true } },
          }),
        );
        await createCoreHomeDispatcher({ clientFactory: () => guest }).event({
          integration: accountIntegration,
          payload: homePayload(),
        });
        expect(JSON.stringify(publishedView(guest))).not.toContain(IDENTITY_LINK_ACTION_ID);

        await db
          .update(slackInstallationSecrets)
          .set({ selfServeClaimEnabled: false })
          .where(eq(slackInstallationSecrets.accountIntegrationId, accountIntegration.id));
        const disabled = createFakeSlackClient(fakeOptions());
        await createCoreHomeDispatcher({ clientFactory: () => disabled }).event({
          integration: { ...accountIntegration, selfServeClaimEnabled: false },
          payload: homePayload(),
        });
        expect(JSON.stringify(publishedView(disabled))).not.toContain(IDENTITY_LINK_ACTION_ID);

        delete process.env.UNC_PUBLIC_URL;
        const noOrigin = createFakeSlackClient(fakeOptions());
        await createCoreHomeDispatcher({ clientFactory: () => noOrigin }).event({
          integration: accountIntegration,
          payload: homePayload(),
        });
        expect(JSON.stringify(publishedView(noOrigin))).not.toContain(IDENTITY_LINK_ACTION_ID);
        expect(JSON.stringify(publishedView(noOrigin))).not.toContain(secret.title);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("shows no conversation data after the production offboarding path removes access", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const { integration, accountIntegration } = await seedHomeIntegration(db, scaffold);
        const removedUserId = ulid();
        const removedMemberId = ulid();
        await db.insert(users).values({
          id: removedUserId,
          name: "departing Home viewer",
          email: `${removedUserId}@test.local`,
        });
        await db.insert(members).values({
          id: removedMemberId,
          organizationId: scaffold.accountId,
          userId: removedUserId,
          role: "member",
          createdAt: NOW,
        });
        await seedExternalIdentity(db, scaffold, {
          externalUserId: HUMAN,
          workspaceId: TEAM,
          userId: removedUserId,
        });
        const secret = await seedConversation(db, scaffold, integration, {
          number: 111,
          title: "Revoked user's secret task title",
          ts: "1700000111.000111",
          ownerUserId: removedUserId,
          createdAt: hoursAgo(1),
        });

        // Exercise membership removal and identity invalidation through the production transaction.
        await memberRouter.createCaller(memberCallerContext(db, scaffold)).remove({
          accountId: scaffold.accountId,
          memberId: removedMemberId,
        });
        expect(await db.select().from(members).where(eq(members.id, removedMemberId))).toHaveLength(
          0,
        );
        expect(
          await db
            .select()
            .from(externalIdentities)
            .where(eq(externalIdentities.externalUserId, HUMAN)),
        ).toHaveLength(0);
        const client = createFakeSlackClient();
        const processor = createCoreHomeDispatcher({
          clientFactory: () => client,
          now: () => NOW,
        });

        await processor.event({ integration: accountIntegration, payload: homePayload() });

        const rendered = JSON.stringify(publishedView(client));
        expect(rendered).toContain("isn't linked to unc yet");
        expect(rendered).toContain(HUMAN);
        expect(rendered).not.toContain(secret.title);
        expect(rendered).not.toContain("#111");
        expect(rendered).not.toContain("running");
        expect(rendered).not.toContain("Open thread");
        expect(rendered).not.toContain(IDENTITY_LINK_ACTION_ID);
        expect(conversationSections(client)).toHaveLength(0);
        expect(client.callsTo("chat.getPermalink")).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("retries transient failures but memoizes permanent buttonless rows", async () => {
      const f = await seedMappedBase();
      try {
        const missing = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 121,
          title: "Missing permalink",
          ts: "1700000121.000121",
          createdAt: hoursAgo(1),
        });
        const healthy = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 122,
          title: "Healthy permalink",
          ts: "1700000122.000122",
          createdAt: hoursAgo(2),
        });
        const failureKey = `${DM}:${missing.ts}`;

        const transientErrors: Record<string, string> = { [failureKey]: "ratelimited" };
        const transient = createFakeSlackClient({ getPermalinkErrors: transientErrors });
        const transientProcessor = createCoreHomeDispatcher({
          clientFactory: () => transient,
          now: () => NOW,
        });
        await transientProcessor.event({
          integration: f.accountIntegration,
          payload: homePayload(),
        });
        expect(sectionFor(transient, missing.title).accessory).toBeUndefined();
        expect(sectionFor(transient, healthy.title).accessory).toMatchObject({ type: "button" });
        const transientView = currentEventView(transient);
        expect(transientView.private_metadata).toMatch(/:d$/);

        transientErrors[failureKey] = "";
        await transientProcessor.event({
          integration: f.accountIntegration,
          payload: homePayload({ view: transientView }),
        });
        expect(transient.callsTo("views.publish")).toHaveLength(2);
        expect(transient.callsTo("chat.getPermalink")).toHaveLength(4);
        expect(sectionFor(transient, missing.title).accessory).toMatchObject({ type: "button" });

        const closedMissing = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 123,
          title: "Closed missing permalink",
          ts: "1700000123.000123",
          createdAt: hoursAgo(4),
          closedAt: hoursAgo(3),
          status: "completed",
        });
        const permanent = createFakeSlackClient({
          getPermalinkErrors: {
            [failureKey]: "message_not_found",
            [`${DM}:${closedMissing.ts}`]: "message_not_found",
          },
        });
        const permanentProcessor = createCoreHomeDispatcher({
          clientFactory: () => permanent,
          now: () => NOW,
        });
        await permanentProcessor.event({
          integration: f.accountIntegration,
          payload: homePayload(),
        });
        expect(conversationTitles(permanent)).toContain(missing.title);
        expect(conversationTitles(permanent)).toContain(closedMissing.title);
        expect(sectionFor(permanent, missing.title).accessory).toBeUndefined();
        expect(sectionFor(permanent, closedMissing.title).accessory).toBeUndefined();
        expect(sectionFor(permanent, healthy.title).accessory).toMatchObject({ type: "button" });
        const permanentView = currentEventView(permanent);
        expect(permanentView.private_metadata).toMatch(/:c$/);

        await permanentProcessor.event({
          integration: f.accountIntegration,
          payload: homePayload({ view: permanentView }),
        });
        expect(permanent.callsTo("views.publish")).toHaveLength(1);
        expect(permanent.callsTo("chat.getPermalink")).toHaveLength(3);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("keeps an under-cap permanent failure visible without an overflow notice", async () => {
      const f = await seedMappedBase();
      try {
        const conversations = await Promise.all([
          seedConversation(f.db, f.scaffold, f.integration, {
            number: 127,
            title: "First under-cap conversation",
            ts: "1700000127.000127",
            createdAt: hoursAgo(1),
          }),
          seedConversation(f.db, f.scaffold, f.integration, {
            number: 128,
            title: "Missing under-cap conversation",
            ts: "1700000128.000128",
            createdAt: hoursAgo(2),
          }),
          seedConversation(f.db, f.scaffold, f.integration, {
            number: 129,
            title: "Third under-cap conversation",
            ts: "1700000129.000129",
            createdAt: hoursAgo(3),
          }),
        ]);
        const missing = conversations[1];
        const client = createFakeSlackClient({
          getPermalinkErrors: { [`${DM}:${missing.ts}`]: "message_not_found" },
        });
        const processor = createCoreHomeDispatcher({
          clientFactory: () => client,
          now: () => NOW,
        });

        await processor.event({ integration: f.accountIntegration, payload: homePayload() });

        expect(conversationTitles(client)).toEqual(
          conversations.map((conversation) => conversation.title),
        );
        for (const conversation of conversations) {
          if (conversation.refId === missing.refId) {
            expect(sectionFor(client, conversation.title).accessory).toBeUndefined();
          } else {
            expect(sectionFor(client, conversation.title).accessory).toMatchObject({
              type: "button",
            });
          }
        }
        expect(JSON.stringify(publishedView(client))).not.toContain("More open conversations");
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("keeps every row and retries when Slack reports the channel missing", async () => {
      const f = await seedMappedBase();
      try {
        const openOne = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 124,
          title: "First channel retry",
          ts: "1700000124.000124",
          createdAt: hoursAgo(1),
        });
        const openTwo = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 125,
          title: "Second channel retry",
          ts: "1700000125.000125",
          createdAt: hoursAgo(2),
        });
        const closed = await seedConversation(f.db, f.scaffold, f.integration, {
          number: 126,
          title: "Closed channel retry",
          ts: "1700000126.000126",
          createdAt: hoursAgo(4),
          closedAt: hoursAgo(3),
          status: "completed",
        });
        const client = createFakeSlackClient({ getPermalinkError: "channel_not_found" });
        const processor = createCoreHomeDispatcher({
          clientFactory: () => client,
          now: () => NOW,
        });

        await processor.event({ integration: f.accountIntegration, payload: homePayload() });

        expect(conversationTitles(client)).toEqual([openOne.title, openTwo.title, closed.title]);
        for (const conversation of [openOne, openTwo, closed]) {
          expect(sectionFor(client, conversation.title).accessory).toBeUndefined();
        }
        const degradedView = currentEventView(client);
        expect(degradedView.private_metadata).toMatch(/:d$/);

        await processor.event({
          integration: f.accountIntegration,
          payload: homePayload({ view: degradedView }),
        });

        expect(client.callsTo("views.publish")).toHaveLength(2);
        expect(client.callsTo("chat.getPermalink")).toHaveLength(6);
        expect(conversationTitles(client)).toEqual([openOne.title, openTwo.title, closed.title]);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });
  });
});
