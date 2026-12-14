import { createSqlStatementCounter } from "../helpers/sql-budget";
import * as userSignals from "@/server/engine/user-signals";
import { instrumentPgliteStatements } from "../helpers/db";
import { slackExternalCall } from "@/server/integrations/slack/external-work";
import { clearExternalFailureCauses } from "@/server/external-failure";
import { SlackApiError } from "@/server/integrations/slack/client";
import { admitSlackRoutingEvent } from "@/server/integrations/slack/ingress";
import { createIntegrationDeliveryJob } from "@/server/integrations/routing/processor";
import {
  createSlackCoreHarness,
  runSlackCoreJobPass,
  SLACK_CORE,
  slackCoreMessage,
} from "../helpers/slack-core";
import { slackInstallationBlockedSql } from "@/server/integrations/slack/external-work";

import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { jsonStringField, type JsonObject } from "@/lib/json-value";
import {
  accountIntegrationEntities,
  accountIntegrations,
  externalFailureCauses,
  integrationInbox,
  integrationInboxDeliveries,
  taskChannels,
} from "@/server/db/schema";
import { asSlackAccountIntegration, type SlackUser } from "@/server/integrations/slack/client";
import {
  claimEntityNameRefresh,
  expireEntityName,
  readEntityName,
  readEntityPersonVerdicts,
  writeEntityName,
  ENTITY_NAME_TTL_MS,
} from "@/server/integrations/entity-names";
import {
  refreshSlackChannelName,
  slackChannelKey,
} from "@/server/integrations/slack/channel-names";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import {
  clearSlackUserCache,
  refreshSlackUserNames,
  slackUserKey,
} from "@/server/integrations/slack/directory-cache";
import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";

describe("channel names", () => {
  // The channel-name cache: what fills it, what refuses to fill it twice, and
  // what a rename does to it.
  //
  // The feature it exists for is one word in a transcript row — `#eng` instead of
  // "the thread" — so every guarantee here is about NOT paying for that word:
  // never on the post path, never on a render path, and never twice for one
  // channel.

  const CHANNEL = "C_ENG";
  const TEAM = "T1";

  async function fixture(clientOptions = {}) {
    const { db, pglite } = await createTestDatabase();
    const s = await scaffoldTask(db);
    const seeded = await seedSlackIntegration(db, s, {
      integration: { externalWorkspaceId: TEAM },
    });
    const client = createFakeSlackClient(clientOptions);
    return {
      db,
      pglite,
      client,
      scaffold: s,
      accountIntegration: asSlackAccountIntegration(seeded.integration),
      accountIntegrationId: seeded.integration.id,
      key: slackChannelKey(seeded.integration.id, CHANNEL),
    };
  }

  it.each([false, true])(
    "name claims fold block suppression without stranding a row (existing=%s)",
    async (existing) => {
      const f = await fixture({ conversations: { [CHANNEL]: { name: "eng" } } });
      try {
        if (existing) {
          await writeEntityName(f.db, f.key, "stale");
          await expireEntityName(f.db, f.key);
        }
        await expect(
          slackExternalCall(f.db, f.accountIntegration, "slack_housekeeping", "auth.test", () =>
            Promise.reject(new SlackApiError("auth.test", "invalid_auth")),
          ),
        ).rejects.toThrow();
        const before = await rowFor(f.db, f.accountIntegrationId, CHANNEL);
        const tag = {
          key: JSON.stringify([
            f.scaffold.accountId,
            "slack",
            `integration:${f.accountIntegrationId}`,
            "slack_inbound_metadata:conversations.info",
            `slack:${f.accountIntegrationId}`,
          ]),
          lease: `name:${f.accountIntegration.accessRevision}`,
        };
        const counter = createSqlStatementCounter();
        const restore = instrumentPgliteStatements(f.pglite, counter);
        try {
          await counter.run(tag, () =>
            refreshSlackChannelName(f.db, {
              accountIntegrationId: f.accountIntegrationId,
              channelId: CHANNEL,
              client: f.client,
            }),
          );
          expect(counter.counts(tag)).toMatchObject({
            statements: 1,
            writes: 1,
            reads: 0,
            locks: 0,
            transactions: 0,
          });
        } finally {
          restore();
        }
        expect(await rowFor(f.db, f.accountIntegrationId, CHANNEL)).toEqual(before);
        expect(f.client.callsTo("conversations.info")).toHaveLength(0);
        await clearExternalFailureCauses(
          f.db,
          { accountId: f.scaffold.accountId, credentialKey: `slack:${f.accountIntegrationId}` },
          "user_retry",
        );
        counter.reset();
        const restoreHealthy = instrumentPgliteStatements(f.pglite, counter);
        try {
          await counter.run(tag, () =>
            refreshSlackChannelName(f.db, {
              accountIntegrationId: f.accountIntegrationId,
              channelId: CHANNEL,
              client: f.client,
            }),
          );
          // Baseline claim/write/publication lookup only; suppression is folded into the claim.
          expect(counter.counts(tag)).toMatchObject({
            statements: 3,
            writes: 2,
            reads: 1,
            locks: 0,
            transactions: 0,
            savepoints: 0,
          });
        } finally {
          restoreHealthy();
        }
        expect((await rowFor(f.db, f.accountIntegrationId, CHANNEL))?.name).toBe("eng");
        expect(f.client.callsTo("conversations.info")).toHaveLength(1);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  function renameEvent(channelId: string, name: string, type = "channel_rename"): JsonObject {
    return {
      type: "event_callback",
      event_id: ulid(),
      team_id: TEAM,
      event: { type, channel: { id: channelId, name, created: 1700000000 } },
    };
  }

  async function rowFor(db: TestDb, accountIntegrationId: string, channelId: string) {
    const [row] = await db
      .select()
      .from(accountIntegrationEntities)
      .where(
        and(
          eq(accountIntegrationEntities.accountIntegrationId, accountIntegrationId),
          eq(accountIntegrationEntities.kind, "channel"),
          eq(accountIntegrationEntities.externalId, channelId),
        ),
      )
      .limit(1);
    return row;
  }

  describe("Slack channel-name cache", () => {
    it("resolves a name once and never asks again while it is fresh", async () => {
      const f = await fixture({ conversations: { [CHANNEL]: { name: "eng" } } });
      try {
        await refreshSlackChannelName(f.db, {
          accountIntegrationId: f.accountIntegrationId,
          channelId: CHANNEL,
          client: f.client,
        });
        expect(await readEntityName(f.db, f.key)).toBe("eng");
        expect(f.client.callsTo("conversations.info")).toHaveLength(1);

        // The second inbound message in the same channel. This is the ordinary
        // case — a busy channel produces dozens a minute — and it must cost
        // nothing at all.
        await refreshSlackChannelName(f.db, {
          accountIntegrationId: f.accountIntegrationId,
          channelId: CHANNEL,
          client: f.client,
        });
        expect(f.client.callsTo("conversations.info")).toHaveLength(1);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("claims the refresh so the twin delivery loses", async () => {
      // `message.channels` and `app_mention` are two deliveries of ONE mention
      // (`ingress.ts` keeps them apart on purpose) and both reach the processor.
      // The claim is what stops both of them calling Slack. Sequential here
      // because PGlite is one backend behind one connection; the genuinely
      // concurrent case is in `tests/concurrency/entity-name-claim.postgres.test.ts`.
      const f = await fixture();
      try {
        expect(await claimEntityNameRefresh(f.db, f.key)).not.toBeNull();
        expect(await claimEntityNameRefresh(f.db, f.key)).toBeNull();
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("retries in minutes, not a day, when the Slack call fails", async () => {
      // A failed refresh writes NO name, and the claim it took is a short lease
      // rather than a full TTL — so nothing has to remember to roll anything back
      // and the next message tries again shortly.
      const f = await fixture({ conversationsInfoError: "channel_not_found" });
      try {
        await refreshSlackChannelName(f.db, {
          accountIntegrationId: f.accountIntegrationId,
          channelId: CHANNEL,
          client: f.client,
        });
        expect(await readEntityName(f.db, f.key)).toBeNull();
        const row = await rowFor(f.db, f.accountIntegrationId, CHANNEL);
        expect(row?.name).toBeNull();
        // The lease is far shorter than the TTL: the row is already most of the
        // way to stale the moment it is written.
        const age = Date.now() - (row?.fetchedAt.getTime() ?? 0);
        expect(age).toBeGreaterThan(ENTITY_NAME_TTL_MS / 2);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("never asks about a DM channel, and remembers that an mpim has no name", async () => {
      const f = await fixture({ conversations: { G_MPIM: { isMpim: true, name: undefined } } });
      try {
        // A `D…` id is a 1:1 DM. There is nothing to ask about.
        await refreshSlackChannelName(f.db, {
          accountIntegrationId: f.accountIntegrationId,
          channelId: "D_PRIVATE",
          client: f.client,
        });
        expect(f.client.callsTo("conversations.info")).toHaveLength(0);
        expect(await rowFor(f.db, f.accountIntegrationId, "D_PRIVATE")).toBeUndefined();

        // An mpim id is shaped like a channel's, so it takes the round trip once
        // — and then the null name stops it being asked again.
        await refreshSlackChannelName(f.db, {
          accountIntegrationId: f.accountIntegrationId,
          channelId: "G_MPIM",
          client: f.client,
        });
        expect(f.client.callsTo("conversations.info")).toHaveLength(1);
        const row = await rowFor(f.db, f.accountIntegrationId, "G_MPIM");
        expect(row?.name).toBeNull();

        await refreshSlackChannelName(f.db, {
          accountIntegrationId: f.accountIntegrationId,
          channelId: "G_MPIM",
          client: f.client,
        });
        expect(f.client.callsTo("conversations.info")).toHaveLength(1);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("a rename ignores the claim, because the event is the authority", async () => {
      // A fresh entry would refuse a lazy refresh, and correctly so. A rename is
      // not a refresh: refusing it would leave the old name cached for a day.
      const f = await fixture();
      try {
        await writeEntityName(f.db, f.key, "eng");
        expect(await claimEntityNameRefresh(f.db, f.key)).toBeNull();
        await admitSlackRoutingEvent(f.db, f.accountIntegration, renameEvent(CHANNEL, "platform"));
        await runSlackCoreJobPass(f.db, createIntegrationDeliveryJob(f.db));
        expect(await readEntityName(f.db, f.key)).toBe("platform");
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("a rename landing mid-lookup survives the answer that was already on the wire", async () => {
      // The ordering that looks harmless and is not. A refresh takes its claim,
      // asks Slack, and while that call is on the wire the channel is renamed.
      // The response it eventually gets describes the OLD name — writing it would
      // undo the rename AND stamp it fresh for the next 24 hours, so the rename
      // would appear to work and then quietly revert.
      const f = await fixture({ conversations: { [CHANNEL]: { name: "eng" } } });
      try {
        const client: typeof f.client = {
          ...f.client,
          async conversationsInfo(opts) {
            // The rename lands between the claim and the response. Its
            // `writeEntityName` moves `fetchedAt`, which revokes the claim below.
            await writeEntityName(f.db, f.key, "platform");
            return f.client.conversationsInfo(opts);
          },
        };

        await refreshSlackChannelName(f.db, {
          accountIntegrationId: f.accountIntegrationId,
          channelId: CHANNEL,
          client,
        });

        expect(await readEntityName(f.db, f.key)).toBe("platform");
        expect(f.client.callsTo("conversations.info")).toHaveLength(1);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("expiring keeps the name readable and makes it claimable again", async () => {
      // What `user_change` does. Deleting the row would render a bare id until
      // somebody re-resolved that person; a stale name is recoverable, a missing
      // one is just worse.
      const f = await fixture();
      try {
        await writeEntityName(f.db, f.key, "eng");
        expect(await claimEntityNameRefresh(f.db, f.key)).toBeNull();
        await expireEntityName(f.db, f.key);
        expect(await readEntityName(f.db, f.key)).toBe("eng");
        expect(await claimEntityNameRefresh(f.db, f.key)).not.toBeNull();
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("applies an authenticated core state-fact rename, for both channel kinds", async () => {
      // The wiring, not just the handler: a subscribed event that nothing routes
      // is exactly as inert as one that was never subscribed, and this pair cost
      // every customer a reinstall.
      const f = await fixture();
      try {
        await writeEntityName(f.db, f.key, "eng");
        // A destination whose root is not posted yet is still on the open roster.
        const pending = await seedSlackTaskChannel(f.db, f.scaffold, {
          channel: CHANNEL,
          ts: "1.0",
        });
        await f.db
          .update(taskChannels)
          .set({
            kind: "channel",
            status: "pending",
            coordinates: { installationId: f.accountIntegrationId, channel: CHANNEL },
          })
          .where(eq(taskChannels.id, pending.id));
        const publish = vi.spyOn(userSignals, "publishTaskEntitySources");
        await admitSlackRoutingEvent(f.db, f.accountIntegration, renameEvent(CHANNEL, "platform"));
        await runSlackCoreJobPass(f.db, createIntegrationDeliveryJob(f.db));
        expect(await readEntityName(f.db, f.key)).toBe("platform");
        expect(publish).toHaveBeenCalledWith(expect.anything(), [
          { taskId: f.scaffold.taskId, sources: ["account_integration_entities.channel_name"] },
        ]);
        publish.mockRestore();

        // `group_rename` is the private-channel spelling of the same event, and a
        // private channel is precisely where a rename is least visible otherwise.
        const privateKey = slackChannelKey(f.accountIntegrationId, "G_SECRET");
        await admitSlackRoutingEvent(
          f.db,
          f.accountIntegration,
          renameEvent("G_SECRET", "incident-42", "group_rename"),
        );
        await runSlackCoreJobPass(f.db, createIntegrationDeliveryJob(f.db));
        expect(await readEntityName(f.db, privateKey)).toBe("incident-42");
        expect(f.client.callsTo("conversations.info")).toHaveLength(0);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("fills a routed conversation's name after routing commits, once, without blocking Slack", async () => {
      // A Channels roster row prints `#name` only for a conversation attached to
      // a task, so the lookup follows a committed routing outcome: never before
      // the task exists, never for an input no loop took, and never as an
      // installation-wide failure.
      const { db, pglite } = await createTestDatabase();
      const member = [SLACK_CORE.botUserId, SLACK_CORE.humanUserId];
      const f = await createSlackCoreHarness(db, {
        fake: {
          conversations: { [SLACK_CORE.channelId]: { name: "core" } },
          conversationsInfoErrors: { CFAIL: "missing_scope" },
          members: { CFAIL: member, CQUIET: member },
        },
      });
      try {
        const infoCalls = (channel: string) =>
          f.client
            .callsTo("conversations.info")
            .filter((call) => (call.args as { channel?: string } | null)?.channel === channel);
        const routed = async (event: JsonObject) => {
          f.seedRemoteMessage(event);
          expect((await f.receive(event)).status).toBe(200);
          await f.inboxPass();
          const [delivery] = await db
            .select({ delivery: integrationInboxDeliveries })
            .from(integrationInboxDeliveries)
            .innerJoin(
              integrationInbox,
              eq(integrationInbox.id, integrationInboxDeliveries.inboxId),
            )
            .where(sql`${integrationInbox.payload}->>'ts' = ${jsonStringField(event, "ts")}`);
          return delivery?.delivery;
        };

        const original = f.client.conversationsInfo.bind(f.client);
        const called = Promise.withResolvers<boolean>();
        const answer = Promise.withResolvers<boolean>();
        vi.spyOn(f.client, "conversationsInfo").mockImplementation(async (opts, attempt) => {
          const result = original(opts, attempt);
          if (opts.channel === SLACK_CORE.channelId && infoCalls(opts.channel).length === 1) {
            called.resolve(true);
            await answer.promise;
          }
          return result;
        });
        const root = slackCoreMessage();
        f.seedRemoteMessage(root);
        expect((await f.receive(root)).status).toBe(200);
        const pass = f.inboxPass();
        await called.promise;
        // Slack is reached only once the task and its channel are committed.
        const [task] = await f.createdTasks();
        const channels = await db
          .select()
          .from(taskChannels)
          .where(eq(taskChannels.taskId, String(task?.id)));
        expect(channels).toHaveLength(1);
        expect(channels[0]).toMatchObject({
          provider: "slack",
          status: "active",
          coordinates: { channel: SLACK_CORE.channelId },
        });
        expect(infoCalls(SLACK_CORE.channelId)).toEqual([
          { method: "conversations.info", args: { channel: SLACK_CORE.channelId, maxRetries: 0 } },
        ]);
        answer.resolve(true);
        await pass;
        const key = slackChannelKey(f.installation.id, SLACK_CORE.channelId);
        expect(await readEntityName(db, key)).toBe("core");

        // A follow-up into the same task costs no call while the name is fresh.
        const reply = await routed(
          slackCoreMessage({
            ts: "1800000000.000200",
            thread_ts: SLACK_CORE.rootTs,
            text: `<@${SLACK_CORE.botUserId}> one more thing`,
          }),
        );
        expect(reply).toMatchObject({ status: "settled", decision: "followup", taskId: task?.id });
        expect(infoCalls(SLACK_CORE.channelId)).toHaveLength(1);

        // A failed lookup records no cause, so Canvas imports and other Slack work stay open.
        const failed = await routed(
          slackCoreMessage({ channel: "CFAIL", ts: "1800000001.000100" }),
        );
        expect(failed).toMatchObject({ status: "settled", decision: "created" });
        expect(infoCalls("CFAIL")).toHaveLength(1);
        expect(
          await db
            .select()
            .from(externalFailureCauses)
            .where(eq(externalFailureCauses.scopeKey, `integration:${f.installation.id}`)),
        ).toEqual([]);
        expect(
          await db
            .select({ blocked: slackInstallationBlockedSql(f.installation.id) })
            .from(accountIntegrations)
            .where(eq(accountIntegrations.id, f.installation.id)),
        ).toEqual([{ blocked: false }]);

        // An input no loop takes never reaches Slack.
        await f.loops.setEnabled({ loopId: (await f.seedLoop("mention")).id, enabled: false });
        const quiet = await routed(
          slackCoreMessage({ channel: "CQUIET", ts: "1800000002.000100" }),
        );
        expect(quiet).toMatchObject({ status: "settled", decision: "ignored", reason: "no_loop" });
        expect(infoCalls("CQUIET")).toEqual([]);
      } finally {
        vi.restoreAllMocks();
        f.dispose();
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("user names", () => {
  // Filling the handles of people a message MENTIONED.
  //
  // The read side renders `<@U04ABC>` as `@robin` out of
  // `account_integration_entities`, and every other writer of a `user` row fills
  // it as a side effect of resolving somebody for another reason — an author, a
  // participant, an identity offer. That covers everyone who SPEAKS, which is
  // exactly not the person who gets @-mentioned to pull them into a thread they
  // have not written in. This is the writer for them.
  //
  // What is pinned here is the cost: one `users.info` per new person, never twice
  // for one message's twin deliveries, never again inside the TTL, and never at
  // the expense of the delivery it rides on.

  const TEAM = "T1";
  const BOT = "U0BOT0001";
  const HUMAN = "U0HUMAN01";
  const ROBIN = "U0ROBIN01";
  const GHOST = "U0GHOST01";
  const CHANNEL = "C_ENG";
  const THREAD_TS = "1700000000.000100";

  function slackUser(id: string, displayName: string): SlackUser {
    return { id, team_id: TEAM, profile: { display_name: displayName } };
  }

  async function fixture(users: Record<string, SlackUser> = {}) {
    clearSlackUserCache();
    clearSlackSelfIdentityCache();
    const { db, pglite } = await createTestDatabase();
    const scaffold = await scaffoldTask(db, { withWorker: true, taskStatus: "running" });
    const seeded = await seedSlackIntegration(db, scaffold, {
      integration: { botUserId: BOT, appId: null, externalWorkspaceId: TEAM },
    });
    await seedSlackTaskChannel(db, scaffold, { channel: CHANNEL, ts: THREAD_TS });
    // The inbound projection joins the task to its binding, so a task bound to a
    // thread has to name the binding too.

    const context = await loadSlackBindingContext(db, {
      bindingId: seeded.binding.id,
      projectId: scaffold.projectId,
    });
    if (!context) throw new Error("fixture: Slack binding context not found");
    const client = createFakeSlackClient({
      authTest: { user_id: BOT, bot_id: "B_BOT", team_id: TEAM },
      users: { [HUMAN]: slackUser(HUMAN, "the.sender"), ...users },
    });
    return {
      db,
      pglite,
      client,
      scaffold,
      accountIntegrationId: seeded.integration.id,
      accountIntegration: asSlackAccountIntegration(context.integration),
    };
  }

  describe("Slack mentioned-user names", () => {
    it("keeps filling after one id fails", async () => {
      // The failure mode a single try/catch around the loop would produce: the
      // first mention is a deactivated account, and everyone after them in the
      // same sentence silently keeps their raw id.
      const f = await fixture({ [ROBIN]: slackUser(ROBIN, "robin") });
      try {
        await refreshSlackUserNames(f.db, {
          accountIntegrationId: f.accountIntegrationId,
          userIds: [GHOST, ROBIN],
          client: f.client,
        });
        expect(await readEntityName(f.db, slackUserKey(f.accountIntegrationId, GHOST))).toBeNull();
        expect(await readEntityName(f.db, slackUserKey(f.accountIntegrationId, ROBIN))).toBe(
          "robin",
        );
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("never lets a refresh claim pass an old person verdict off as fresh", async () => {
      // The lease stamp makes a row look recently fetched. A verdict that rode
      // it would read as verified for the whole lease, and stay so after a
      // refresh that failed or answered about somebody else.
      const ODD = "U0ODD0001";
      const f = await fixture({ [ODD]: { id: "" } });
      try {
        const verdicts = async () =>
          readEntityPersonVerdicts(f.db, {
            accountIntegrationId: f.accountIntegrationId,
            externalIds: [GHOST, ROBIN, ODD],
          });
        for (const [id, name] of [
          [GHOST, "ghost"],
          [ROBIN, "robin"],
          [ODD, "odd"],
        ] as const) {
          const key = slackUserKey(f.accountIntegrationId, id);
          await writeEntityName(f.db, key, name, { isPerson: true });
          await expireEntityName(f.db, key);
        }
        expect(await verdicts()).toEqual(new Map());

        // Held lease.
        expect(
          await claimEntityNameRefresh(f.db, slackUserKey(f.accountIntegrationId, ROBIN)),
        ).not.toBeNull();
        // A refresh Slack refused, and one whose answer is about no one.
        await refreshSlackUserNames(f.db, {
          accountIntegrationId: f.accountIntegrationId,
          userIds: [GHOST, ODD],
          client: f.client,
        });
        expect(f.client.callsTo("users.info")).toHaveLength(2);
        expect(await verdicts()).toEqual(new Map());
        for (const [id, name] of [
          [GHOST, "ghost"],
          [ROBIN, "robin"],
          [ODD, "odd"],
        ] as const)
          expect(await readEntityName(f.db, slackUserKey(f.accountIntegrationId, id))).toBe(name);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });

    it("does not overwrite a name that is still fresh", async () => {
      const f = await fixture({ [ROBIN]: slackUser(ROBIN, "robin.renamed") });
      try {
        await writeEntityName(f.db, slackUserKey(f.accountIntegrationId, ROBIN), "robin");
        await refreshSlackUserNames(f.db, {
          accountIntegrationId: f.accountIntegrationId,
          userIds: [ROBIN],
          client: f.client,
        });
        expect(f.client.callsTo("users.info")).toHaveLength(0);
        expect(await readEntityName(f.db, slackUserKey(f.accountIntegrationId, ROBIN))).toBe(
          "robin",
        );
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    });
  });

  describe("after a message is routed", () => {
    // The fill rides the same committed-delivery follow-up as the channel name,
    // so the mentioned person is named, and classified for a later ping, before
    // an agent answers.
    const PERSON = "UCOREROBIN";
    const OTHER_APP = "UCOREAPP01";
    const CODE = "UCORECODE1";
    const people: Record<string, SlackUser> = {
      [PERSON]: { id: PERSON, name: "robin", profile: { display_name: "" } },
      [OTHER_APP]: { id: OTHER_APP, name: "otherapp", is_bot: true },
      [CODE]: { id: CODE, name: "code" },
    };

    async function harness(fake: Parameters<typeof createSlackCoreHarness>[1] = {}) {
      clearSlackUserCache();
      const { db, pglite } = await createTestDatabase();
      const f = await createSlackCoreHarness(db, { fake: { users: people, ...fake.fake } });
      const verdicts = async () =>
        Object.fromEntries(
          (
            await db
              .select({
                id: accountIntegrationEntities.externalId,
                name: accountIntegrationEntities.name,
                isPerson: accountIntegrationEntities.isPerson,
              })
              .from(accountIntegrationEntities)
              .where(
                and(
                  eq(accountIntegrationEntities.accountIntegrationId, f.installation.id),
                  eq(accountIntegrationEntities.kind, "user"),
                ),
              )
          ).map((row) => [row.id, { name: row.name, isPerson: row.isPerson }]),
        );
      const infoIds = () =>
        f.client.callsTo("users.info").map((call) => (call.args as { userId: string }).userId);
      const route = async (event: JsonObject) => {
        f.seedRemoteMessage(event);
        expect((await f.receive(event)).status).toBe(200);
        await f.inboxPass();
      };
      return { db, pglite, f, verdicts, infoIds, route };
    }

    it("names the author and the people it mentions, never our bot or a code example", async () => {
      const h = await harness();
      try {
        await h.route(
          slackCoreMessage({
            text: `<@${SLACK_CORE.botUserId}> loop in <@${PERSON}> and <@${OTHER_APP}>, not \`<@${CODE}>\``,
          }),
        );
        expect(await h.verdicts()).toEqual({
          [SLACK_CORE.humanUserId]: { name: "Core reviewer", isPerson: true },
          [PERSON]: { name: "robin", isPerson: true },
          [OTHER_APP]: { name: "otherapp", isPerson: false },
        });
        const calls = h.infoIds();
        expect(calls).not.toContain(SLACK_CORE.botUserId);
        expect(calls).not.toContain(CODE);
        expect(calls.filter((id) => id === PERSON)).toHaveLength(1);
      } finally {
        h.f.dispose();
        await destroyTestDatabase(h.pglite);
      }
    });

    it("names a person mentioned in a DM, which has no channel name to fill", async () => {
      const h = await harness();
      try {
        await h.f.loops.setEnabled({ loopId: (await h.f.seedLoop("dm")).id, enabled: true });
        await h.route(
          slackCoreMessage({
            type: "message",
            channel: "DCORE",
            channel_type: "im",
            text: `ask <@${PERSON}> about it`,
          }),
        );
        expect(await h.f.createdTasks()).toHaveLength(1);
        expect((await h.verdicts())[PERSON]).toEqual({ name: "robin", isPerson: true });
        expect(h.f.client.callsTo("conversations.info")).toEqual([]);
      } finally {
        h.f.dispose();
        await destroyTestDatabase(h.pglite);
      }
    });

    it("asks Slack about nobody for an input no loop takes", async () => {
      const h = await harness({
        fake: { members: { CQUIET: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId] } },
      });
      try {
        await h.f.loops.setEnabled({ loopId: (await h.f.seedLoop("mention")).id, enabled: false });
        await h.route(
          slackCoreMessage({
            channel: "CQUIET",
            text: `<@${SLACK_CORE.botUserId}> loop in <@${PERSON}>`,
          }),
        );
        expect(h.infoIds()).not.toContain(PERSON);
        expect((await h.verdicts())[PERSON]).toBeUndefined();
      } finally {
        h.f.dispose();
        await destroyTestDatabase(h.pglite);
      }
    });
  });
});
