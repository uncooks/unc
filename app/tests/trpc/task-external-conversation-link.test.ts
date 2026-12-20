import { ulid } from "ulid";
import { forgeChannelRevisions } from "@/server/integrations/forge/authority";
import { forgeConnectionKey } from "@/server/integrations/forge/contracts";
import { retireProjectRemote } from "@/server/git/project-remotes";
import { seedTestGitPat } from "../helpers/secrets";
import { updateTaskPolicy } from "../helpers/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  credentialAccounts,
  members,
  pendingAgentInputs,
  projectIntegrations,
  projectWebhookDestinations,
  projectGitRemotes,
  taskChannels,
  taskSubscriptions,
  tasks,
} from "@/server/db/schema";
import { taskRouter } from "@/server/trpc/routers/task";
import { outgoingWebhooksRouter } from "@/server/trpc/routers/outgoing-webhooks";
import * as userSignals from "@/server/engine/user-signals";
import { writeEntityName } from "@/server/integrations/entity-names";
import { slackChannelKey } from "@/server/integrations/slack/channel-names";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackTaskChannel, seedSlackIntegration } from "../helpers/slack";
import { RuntimeGitProvider } from "@/server/git/provider";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { forgeItemChannel } from "@/server/integrations/forge/items";
import {
  acquireForgeAttachmentAuthorities,
  prepareForgeItemAttachment,
  writeForgeItemAttachment,
} from "@/server/integrations/routing/manual-attachment";
import { getIntegrationProvider } from "@/server/integrations/routing/registry";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { attachManualForgeChannel, FORGE_TIME } from "../helpers/forge-routing";
import { must } from "../helpers/assert";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";

const chatGetPermalink = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(() => Promise.resolve([{ address: "93.184.216.34", family: 4 }])),
}));
vi.mock("@/server/integrations/slack/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/integrations/slack/client")>();
  return {
    ...actual,
    defaultSlackClientFactory: vi.fn(() => ({ chatGetPermalink })),
  };
});

function buildCtx(db: TestDb, s: ScaffoldResult) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "sess",
        userId: s.userId,
        token: "token",
        expiresAt: new Date(now.getTime() + 86_400_000),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "test",
        email: "test@example.com",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

async function slackFixture(db: TestDb) {
  const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
  const integration = await seedSlackIntegration(db, s);
  const context = await loadSlackBindingContext(db, {
    bindingId: integration.binding.id,
    projectId: s.projectId,
  });
  if (!context) throw new Error("Slack binding is not accessible");
  await updateTaskPolicy(db, s.taskId, {
    origin: "channel",
  });
  const ref = await seedSlackTaskChannel(db, s, { channel: "C1", ts: "1.0" });
  return { s, integration, ref };
}

describe("task.externalConversationLink", () => {
  beforeEach(() => {
    chatGetPermalink.mockReset();
    chatGetPermalink.mockResolvedValue({ permalink: "https://example.slack.com/archives/C1/p100" });
  });

  it("returns the exact enabled Slack thread permalink after the project access fence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s } = await slackFixture(db);
      const caller = taskRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.externalConversationLink({ projectId: s.projectId, taskId: s.taskId }),
      ).resolves.toEqual({ provider: "slack", url: "https://example.slack.com/archives/C1/p100" });
      expect(chatGetPermalink).toHaveBeenCalledWith({
        channel: "C1",
        message_ts: "1.0",
        maxRetries: 1,
      });

      const outsider = await scaffoldTask(db, { withWorker: false });
      const outsiderCaller = taskRouter.createCaller(buildCtx(db, outsider));
      await expect(
        outsiderCaller.externalConversationLink({ projectId: s.projectId, taskId: s.taskId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(chatGetPermalink).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("is absent without the exact source channel or for an ordinary UI task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, ref } = await slackFixture(db);
      await db.delete(taskChannels).where(eq(taskChannels.id, ref.id));
      const caller = taskRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.externalConversationLink({ projectId: s.projectId, taskId: s.taskId }),
      ).resolves.toBeNull();

      const ui = await scaffoldTask(db, { withWorker: false });
      await expect(
        taskRouter.createCaller(buildCtx(db, ui)).externalConversationLink({
          projectId: ui.projectId,
          taskId: ui.taskId,
        }),
      ).resolves.toBeNull();
      expect(chatGetPermalink).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("is absent for a disabled binding and degrades on Slack API failure", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, integration } = await slackFixture(db);
      const caller = taskRouter.createCaller(buildCtx(db, s));
      await db
        .update(projectIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "revoked" })
        .where(eq(projectIntegrations.id, integration.binding.id));
      await expect(
        caller.externalConversationLink({ projectId: s.projectId, taskId: s.taskId }),
      ).resolves.toBeNull();
      expect(chatGetPermalink).not.toHaveBeenCalled();

      await db
        .update(projectIntegrations)
        .set({ disabledAt: null, disabledReason: null })
        .where(eq(projectIntegrations.id, integration.binding.id));
      chatGetPermalink.mockRejectedValueOnce(new Error("Slack unavailable at /internal/path"));
      await expect(
        caller.externalConversationLink({ projectId: s.projectId, taskId: s.taskId }),
      ).resolves.toEqual({
        provider: "slack",
        url: null,
        reason: "Slack permalink lookup failed",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task.channels.list labels", () => {
  it("names Slack and webhook rows for humans and never prints provider ids", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, integration, ref } = await slackFixture(db);
      const installationId = integration.integration.id;
      const caller = taskRouter.createCaller(buildCtx(db, s));
      const rootless = {
        taskId: s.taskId,
        provider: "slack",
        kind: "channel",
        logicalKey: `slack:${installationId}:C2`,
        coordinates: { installationId, channel: "C2" },
        // Root not posted yet: the roster still lists it.
        status: "pending" as const,
        privacy: "public" as const,
        result: true,
        accessRevision: ref.accessRevision,
        bindingRevision: ref.bindingRevision,
      };
      const [channel] = await db.insert(taskChannels).values(rootless).returning();
      const dm = await seedSlackTaskChannel(db, s, { channel: "D1", ts: "2.0", side: true });
      const destinationId = randomUUID();
      await db.insert(projectWebhookDestinations).values({
        id: destinationId,
        projectId: s.projectId,
        accountId: s.accountId,
        name: "Deploy notifier #42",
        url: "https://receiver.example/hook",
      });
      const [webhook] = await db
        .insert(taskChannels)
        .values({
          taskId: s.taskId,
          provider: "outgoing_webhook",
          kind: "http_webhook",
          logicalKey: `webhook:${destinationId}`,
          coordinates: { destinationId },
          privacy: "public",
          result: true,
        })
        .returning();
      const [unregistered] = await db
        .insert(taskChannels)
        .values({
          taskId: s.taskId,
          provider: "retired_provider",
          kind: "thread",
          logicalKey: "retired:1",
          coordinates: { id: "R1" },
          privacy: "public",
        })
        .returning();
      const [unknownKind] = await db
        .insert(taskChannels)
        .values({
          ...rootless,
          kind: "huddle",
          logicalKey: `slack:${installationId}:C3`,
          coordinates: { installationId, channel: "C3" },
        })
        .returning();
      const labels = async () =>
        Object.fromEntries(
          (await caller.channels.list({ taskId: s.taskId })).channels.map((row) => [
            row.id,
            row.label,
          ]),
        );
      const expected = {
        [ref.id]: "Slack thread",
        [must(channel, "rootless channel").id]: "Slack channel",
        [dm.id]: "Slack DM",
        [must(webhook, "webhook channel").id]: "Deploy notifier #42",
        [must(unregistered, "unregistered channel").id]: "Destination",
        [must(unknownKind, "unknown kind channel").id]: "Destination",
      };
      expect(await labels()).toEqual(expected);

      await writeEntityName(db, slackChannelKey(installationId, "C1"), "eng");
      await writeEntityName(db, slackChannelKey(installationId, "C2"), "ops");
      const named = await labels();
      expect(named).toEqual({
        ...expected,
        [ref.id]: "#eng thread",
        [must(channel, "rootless channel").id]: "#ops",
      });
      expect(JSON.stringify(named)).not.toMatch(/C1|C2|D1|C3/);
      expect(JSON.stringify(named)).not.toContain(destinationId);

      const publish = vi.spyOn(userSignals, "publishTaskEntitySources");

      const webhooks = outgoingWebhooksRouter.createCaller(buildCtx(db, s));
      const update = (name: string) =>
        webhooks.update({
          id: destinationId,
          name,
          url: "https://receiver.example/hook",
          enabled: true,
        });
      // Every committed update publishes, even one submitting the name it read: it may
      // have overwritten a concurrent rename.
      publish.mockClear();
      await update("Deploy notifier #42");
      expect(publish).toHaveBeenCalledExactlyOnceWith(db, [
        { taskId: s.taskId, sources: ["project_webhook_destinations.name"] },
      ]);
      publish.mockClear();
      await update("Release notifier");
      expect(publish).toHaveBeenCalledExactlyOnceWith(db, [
        { taskId: s.taskId, sources: ["project_webhook_destinations.name"] },
      ]);
      expect((await labels())[must(webhook, "webhook channel").id]).toBe("Release notifier");
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manual forge channels", () => {
  const repoUrl = "https://gitlab.com/acme/api";
  const issueUrl = repoUrl + "/-/issues/13";
  async function fixture(db: TestDb) {
    ensureRoutingProviders();
    const s = await scaffoldTask(db, {
      taskStatus: "running",
      withWorker: false,
      repository: { repoUrl, forgeRepoId: "7" },
    });
    const [remote] = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.projectId, s.projectId));
    if (!remote) throw new Error("Missing exact fixture repository");
    await seedTestGitPat(db, {
      accountId: s.accountId,
      gitProvider: remote.gitProvider,
      origin: remote.origin,
      projectIds: [s.projectId],
      repositories: [remote],
    });
    const read = vi.spyOn(RuntimeGitProvider.prototype, "readForgeItem");
    read.mockResolvedValue({
      item: {
        targetKind: "issue",
        number: 13,
        title: "Task question",
        state: "open",
        author: { id: "1", login: "author", bot: false },
        labels: [],
        url: issueUrl,
        body: "Item description",
        createdAt: FORGE_TIME,
        updatedAt: FORGE_TIME,
        confidential: false,
      },
      truncated: false,
    });
    const caller = taskRouter.createCaller(buildCtx(db, s));
    return {
      s,
      remote,
      caller,
      read,
      attach: () =>
        attachManualForgeChannel(db, { taskId: s.taskId, actorUserId: s.userId, url: issueUrl }),
    };
  }

  afterEach(() => vi.restoreAllMocks());

  it("persists canonical manual channels once and permits a fresh UUID after detach", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller, read, attach } = await fixture(db);
      const first = await attach();
      expect(first.created).toBe(true);
      const getRows = () => db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId));
      const original = must((await getRows())[0], "first manual channel");
      expect(original).toMatchObject({
        id: first.channelId,
        taskId: s.taskId,
        provider: "gitlab",
        kind: "issue_comment",
        manual: true,
        status: "active",
        privacy: "public",
        attachedByUserId: s.userId,
        ownerUserId: null,
        result: false,
        side: false,
        loopRevisionId: null,
        recipientAgentId: null,
        coordinates: {
          host: "gitlab.com",
          repoId: "7",
          repoPath: "acme/api",
          targetKind: "issue",
          number: 13,
          confidential: false,
        },
      });
      expect(read.mock.calls[0]?.[0]).toEqual({
        targetKind: "issue",
        number: 13,
        includeConversation: false,
        allowConfidential: false,
      });
      expect(await attach()).toEqual({ channelId: first.channelId, created: false });
      const inputs = () =>
        db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(
        await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, s.taskId)),
      ).toEqual([]);

      // The write path's dedupe is not the only protection: the DB rejects an active duplicate.
      const insertDuplicate = () =>
        db.insert(taskChannels).values({ ...original, id: randomUUID() });
      await expect(insertDuplicate()).rejects.toMatchObject({
        cause: { code: "23505", constraint: "task_channels_logical_key_uidx" },
      });
      await expect(caller.channels.list({ taskId: s.taskId })).resolves.toEqual({
        channels: [
          {
            id: first.channelId,
            provider: "gitlab",
            kind: "issue_comment",
            manual: true,
            privacy: "public",
            status: "active",
            label: "acme/api #13",
            url: issueUrl,
            attachedByUserId: s.userId,
          },
        ],
      });
      const detach = () => caller.detachChannel({ taskId: s.taskId, channelId: first.channelId });
      await expect(detach()).resolves.toEqual({ ok: true });
      await expect(detach()).rejects.toMatchObject({ code: "CONFLICT", message: "channel_closed" });
      expect(
        (await inputs()).find(
          (input) => input.notificationId === `channel-detached:${first.channelId}`,
        ),
      ).toMatchObject({
        targetAgentId: s.coordinator.id,
        payload: `Channel ${first.channelId} detached.`,
      });
      await expect(caller.channels.list({ taskId: s.taskId })).resolves.toEqual({ channels: [] });
      const second = await attach();
      expect(second.created).toBe(true);
      expect(second.channelId).not.toBe(first.channelId);
      const rows = await getRows();
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.id === first.channelId)).toMatchObject({
        logicalKey: original.logicalKey,
        coordinates: original.coordinates,
        manual: true,
        status: "closed",
        closedReason: "detached",
      });
      expect(rows.find((row) => row.id === second.channelId)).toMatchObject({
        logicalKey: original.logicalKey,
        status: "active",
        manual: true,
      });
      await expect(insertDuplicate()).rejects.toMatchObject({
        cause: { code: "23505", constraint: "task_channels_logical_key_uidx" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses confidential items, routed detach, and attaching over a routed closed row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller, read, attach } = await fixture(db);
      const publicItem = await RuntimeGitProvider.prototype.readForgeItem({
        targetKind: "issue",
        number: 13,
        includeConversation: false,
        allowConfidential: false,
      });
      read.mockResolvedValueOnce({
        ...publicItem,
        item: { ...publicItem.item, confidential: true },
      });
      await expect(attach()).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "forge_item_not_found",
      });
      expect(await db.select().from(taskChannels)).toEqual([]);
      const prepared = await prepareForgeItemAttachment(db, {
        projectId: s.projectId,
        ref: issueUrl,
      });
      const id = randomUUID();
      await db.insert(taskChannels).values({
        taskId: s.taskId,
        id,
        provider: "gitlab",
        kind: "issue_comment",
        logicalKey: prepared.logicalKey,
        coordinates: prepared.coordinates,
        manual: false,
        result: true,
      });
      await expect(attach()).resolves.toEqual({ channelId: id, created: false });
      await expect(caller.detachChannel({ taskId: s.taskId, channelId: id })).rejects.toMatchObject(
        { code: "CONFLICT", message: "channel_not_manual" },
      );
      await db
        .update(taskChannels)
        .set({ status: "closed", closedReason: "done" })
        .where(eq(taskChannels.id, id));
      await expect(attach()).rejects.toMatchObject({ code: "CONFLICT", message: "channel_closed" });
      expect(await db.select().from(taskChannels)).toMatchObject([
        { id, status: "closed", manual: false, result: true },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks the prepared connection and refuses applying its item to a different project's task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, remote } = await fixture(db);
      const foreign = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        withWorker: false,
      });
      const prepared = await prepareForgeItemAttachment(db, {
        projectId: s.projectId,
        ref: issueUrl,
      });
      await expect(
        db.transaction(async (tx) => {
          const [authority] = await acquireForgeAttachmentAuthorities(tx, [prepared], s.userId);
          if (!authority) throw new Error("authority missing");
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, foreign.taskId))
            .for(TASK_ROW_LOCK);
          return writeForgeItemAttachment(tx, prepared, authority, {
            taskId: foreign.taskId,
            via: "request",
          });
        }),
      ).rejects.toMatchObject({ code: "channel_attachment_target_changed" });

      await db.transaction((tx) => retireProjectRemote(tx, remote, "retiring"));
      await expect(
        db.transaction((tx) => acquireForgeAttachmentAuthorities(tx, [prepared], s.userId)),
      ).rejects.toMatchObject({ code: "forge_connection_changed" });
      expect(await db.select().from(taskChannels)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a non-member and a member without task visibility before provider I/O", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, read, attach } = await fixture(db);
      const { channelId } = await attach();
      const outsider = await scaffoldTask(db, { withWorker: false });
      const caller = taskRouter.createCaller(buildCtx(db, outsider));
      read.mockClear();
      async function refuse() {
        await expect(caller.detachChannel({ taskId: s.taskId, channelId })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        await expect(caller.channels.list({ taskId: s.taskId })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      }
      await refuse();
      await db.insert(members).values({
        id: randomUUID(),
        organizationId: s.accountId,
        userId: outsider.userId,
        role: "member",
        createdAt: new Date(),
      });
      expect(
        (await caller.channels.list({ taskId: s.taskId })).channels.map(({ id }) => id),
      ).toEqual([channelId]);
      await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, s.taskId));
      await refuse();
      expect(read).not.toHaveBeenCalled();
      expect(
        await db.select().from(taskChannels).where(eq(taskChannels.id, channelId)),
      ).toMatchObject([{ status: "active", privacy: "public" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lists private forge rows only with fresh permission evidence and does no I/O for public rows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, remote, caller, read, attach } = await fixture(db);
      const frozen = (
        await prepareForgeItemAttachment(db, { projectId: s.projectId, ref: issueUrl })
      ).frozen;
      await db
        .update(projectGitRemotes)
        .set({
          forgeAutomation: {
            provider: "gitlab",
            host: "gitlab.com",
            repositoryId: "7",
            connectionKey: forgeConnectionKey("gitlab", frozen.config),
            runtimeId: ulid(),
            implementWorkflowId: s.workflowId,
            converseWorkflowId: ulid(),
            runAsUserId: s.userId,
          },
        })
        .where(eq(projectGitRemotes.id, remote.id));
      const { channelId } = await attach();
      const prepared = await prepareForgeItemAttachment(db, {
        projectId: s.projectId,
        ref: issueUrl,
      });
      const hidden = forgeItemChannel(prepared.frozen, { targetKind: "issue", number: 14 });
      const privateId = randomUUID();
      await db.insert(taskChannels).values({
        id: privateId,
        taskId: s.taskId,
        provider: "gitlab",
        kind: "issue_comment",
        logicalKey: hidden.logicalKey,
        coordinates: { ...hidden.coordinates, confidential: true },
        ...forgeChannelRevisions(prepared.frozen),
        ownerUserId: s.userId,
        privacy: "private",
      });
      read.mockClear();
      const verify = vi
        .spyOn(RuntimeGitProvider.prototype, "getMemberAccessLevel")
        .mockResolvedValue({ accessLevel: 30 });
      const list = async () =>
        (await caller.channels.list({ taskId: s.taskId })).channels.map((row) => row.id).sort();
      expect(await list()).toEqual([channelId]);
      expect(verify).not.toHaveBeenCalled();
      await db
        .insert(credentialAccounts)
        .values({ id: randomUUID(), providerId: "gitlab", accountId: "1", userId: s.userId });
      expect(await list()).toEqual([channelId, privateId].sort());
      expect(verify).toHaveBeenCalledTimes(1);
      verify.mockRejectedValueOnce(new Error("provider evidence unavailable"));
      expect(await list()).toEqual([channelId]);
      const privateAccess = must(
        getIntegrationProvider("gitlab").channelKinds?.issue_comment?.privateAccess,
        "GitLab private access policy",
      );
      const verifyEvidence = vi.spyOn(privateAccess, "verify");
      verifyEvidence.mockRejectedValueOnce(new Error("revalidation failed"));
      expect(await list()).toEqual([channelId]);
      expect(verify).toHaveBeenCalledTimes(3);
      expect(verifyEvidence).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(taskChannels)
          .where(and(eq(taskChannels.taskId, s.taskId), eq(taskChannels.status, "active"))),
      ).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
