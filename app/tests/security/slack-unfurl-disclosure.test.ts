import * as dueWorkPoke from "@/server/scheduler/due-work-poke";
import { parseUncUrl } from "@/server/integrations/slack/link-shared";
import { listLoopOperations } from "../helpers/db";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { saveDocumentAsHuman } from "@/server/engine/documents";
import type { ChannelSpec, LoopCreateRevisionConfig } from "@/server/db/json-types";
import {
  projectLoops,
  projectLoopRevisions,
  slackResultCardProjections,
  slackUnfurlProjections,
  integrationDisclosureGrants,
  externalFailureCauses,
  externalFailureBlockedWork,
} from "@/server/db/schema";
import {
  settleSlackUnfurlWrite,
  restrictSlackUnfurlProjection,
} from "@/server/integrations/slack/provider-storage";
import { bumpResultCards } from "@/server/db/result-card-bumps";
import { channelLogicalKey } from "@/server/integrations/routing/channel-identity";
import {
  seedSlackReviewFixture,
  runCoreResultCardPass,
  REVIEWER_SLACK_USER,
} from "../helpers/slack-review-capability";
import {
  normalizeSlackPress,
  slackCapabilityActionId,
  slackCapabilityValue,
} from "@/server/integrations/slack/press-normalize";
import { processSlackPressInline } from "@/server/integrations/slack/press-response";
import {
  readOutboundDestination,
  acquireOutboxSendAuthority,
} from "@/server/integrations/outbound/processor";
import { assertSendAuthorityProof } from "@/server/integrations/routing/registry";
import { randomUUID, createHash } from "node:crypto";
import { writeEntityName } from "@/server/integrations/entity-names";
import { taskChannels } from "@/server/db/schema";
import {
  createDisclosureGrant,
  recordDisclosureUnfurl,
  revokeDisclosureGrant,
} from "@/server/integrations/outbound/disclosure-grants";
import { persistSlackUnfurlProjection } from "@/server/integrations/slack/provider-storage";
import { handleSlackEventsRequest, SlackDedupeStore } from "@/server/integrations/slack/ingress";
import { captureSlackAfter, signedSlackCoreRequest } from "../helpers/slack-core";
import { integrationOutbox } from "@/server/db/schema";
import { integrationOutboxRouter } from "@/server/trpc/routers/integration-outbox";
import { createIntegrationOutboxDispatchJob } from "@/server/integrations/outbound/processor";
import { createIntegrationDeliveryJob } from "@/server/integrations/routing/processor";
import {
  accountIntegrations,
  slackInstallationSecrets,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
} from "@/server/db/schema";
import type { SlackClient } from "@/server/integrations/slack/client";
import {
  registerSlackRoutingProvider,
  setSlackRoutingClientFactory,
} from "@/server/integrations/slack/routing-provider";
import { createSlackClient, SlackApiError } from "@/server/integrations/slack/client";
import { runSlackCoreJobPass } from "../helpers/slack-core";
import { updateTaskPolicy } from "../helpers/fixtures";
/**
 * W6-S — the link-unfurl disclosure suite.
 *
 * `chat.unfurl` is the only thing this app writes into a message SOMEBODY ELSE
 * wrote, and the only outbound path triggered by a paste rather than by a
 * person addressing unc. Nobody asked for it, so every card is a disclosure
 * decision made unilaterally, and this file asks the one question those
 * decisions are for: **can a card reach an audience that was never meant to see
 * it?**
 *
 * The three conjuncts, one describe block each:
 *
 *  1. **Tenant fence** — the row's project must BE the signing binding's
 *     project. Without it, pasting a URL naming any account turns unc into an
 *     oracle for every task title in the deployment. Same fence
 *     `handleBreakoutOpen` applies to a button token.
 *  2. **The sharer is bound AND an account member** — a mapping outlives the
 *     membership that justified it, and membership is what project access IS.
 *     An unmapped sharer additionally gets no CLAIM OFFER: a paste is not a
 *     request to be onboarded.
 *  3. **Not an externally shared channel** — Connect, pending Connect, and
 *     org-shared all refuse, and so does an answer we could not obtain.
 *
 * Plus the tier rule (a title is not safe metadata) and the control that proves
 * every refusal above is a refusal rather than a fixture that never worked.
 *
 * Every refusal is SILENT — `chat.unfurl` is not called and nothing else is
 * either. Slack leaves the raw URL, which costs nothing and reveals nothing.
 */
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import {
  accounts,
  documents,
  externalIdentities,
  members,
  users,
  projectIntegrations,
  tasks,
} from "@/server/db/schema";
import type { SlackBindingContext } from "@/server/integrations/slack/access";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import {
  asSlackAccountIntegration,
  type SlackAccountIntegrationRow,
} from "@/server/integrations/slack/client";
import {
  processSlackLinkSharedFact,
  SlackUnfurlRetryable,
} from "@/server/integrations/slack/unfurl";
import { readLinkSharedEvent } from "@/server/integrations/slack/link-shared";
import { MAX_LINK_URL_LENGTH } from "@/server/integrations/slack/state-payload";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createFakeSlackClient, type FakeSlackOptions } from "../helpers/fake-slack";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  seedExternalIdentity,
  seedSlackBinding,
  seedSlackIntegration,
  seedSlackProjectAccess,
} from "../helpers/slack";
import { insertDocumentFixtures } from "../helpers/document-fixtures";

vi.mock("@/server/scheduler/due-work-poke", { spy: true });

const ORIGIN = "https://unc.test";
const CHANNEL = "C_ROOM";
const OTHER_CHANNEL = "C_ELSEWHERE";
const THREAD_TS = "1700000000.000100";
const MESSAGE_TS = "1700000500.000900";
const ALICE = "UALICE";
const MALLORY = "UMALLORY";

/** The title a card must never carry outside the task's own thread. */
const PRIVATE_TITLE = "Reset the prod database password";

/** The account slug `scaffoldTask` minted, which is what a real URL carries. */
async function accountSlugOf(db: TestDb, accountId: string): Promise<string> {
  const [row] = await db
    .select({ slug: accounts.slug })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  if (!row) throw new Error("account vanished");
  return row.slug;
}

function linkSharedEvent(args: {
  urls: string[];
  channel?: string;
  user?: string;
  messageTs?: string | null;
}): Record<string, JsonValue> {
  return {
    type: "link_shared",
    channel: args.channel ?? CHANNEL,
    user: args.user ?? ALICE,
    // `message_ts`, not `ts` — the one subscribed event that names its message
    // differently, which is why `messageDedupeKey` cannot see it.
    ...(args.messageTs === null ? {} : { message_ts: args.messageTs ?? MESSAGE_TS }),
    links: args.urls.map((url) => ({ domain: "unc.test", url })),
  };
}

/** The `unfurls` map of the one `chat.unfurl` call, or null if none was made. */
function unfurlPayload(
  calls: { method: string; args: JsonValue | null }[],
): Record<string, JsonValue> | null {
  const result: Record<string, JsonValue> = {};
  for (const call of calls) {
    if (call.method !== "chat.unfurl" || !isJsonObject(call.args)) continue;
    const unfurls = call.args.unfurls;
    if (unfurls != null && isJsonObject(unfurls)) Object.assign(result, unfurls);
  }
  return Object.keys(result).length ? result : null;
}

/** The one section block's mrkdwn text for `url`. */
function cardText(unfurls: Record<string, JsonValue> | null, url: string): string {
  const entry = unfurls?.[url];
  if (entry === undefined || !isJsonObject(entry)) throw new Error(`no unfurl for ${url}`);
  const blocks = entry.blocks;
  const first = Array.isArray(blocks) ? blocks[0] : undefined;
  const text = first !== undefined && isJsonObject(first) ? first.text : undefined;
  const value = text !== undefined && isJsonObject(text) ? text.text : undefined;
  if (typeof value !== "string") throw new Error("card has no mrkdwn text");
  return value;
}

async function processTestLinkSharedFact(
  deps: Pick<Parameters<typeof processSlackLinkSharedFact>[0], "db" | "clientFactory"> & {
    resolveOrigin: () => string | null;
  },
  args: {
    context: Fixture["context"];
    event: Parameters<typeof readLinkSharedEvent>[0];
  },
) {
  const previous = process.env.UNC_PUBLIC_URL;
  const origin = deps.resolveOrigin();
  if (origin) process.env.UNC_PUBLIC_URL = origin;
  else delete process.env.UNC_PUBLIC_URL;
  try {
    const event = readLinkSharedEvent(args.event, ORIGIN);
    if (!event) return;
    const { integration } = args.context;
    await processSlackLinkSharedFact(
      {
        db: deps.db,
        clientFactory: deps.clientFactory,
        signal: new AbortController().signal,
        fence: () => Promise.resolve(),
      },
      {
        accountId: integration.accountId,
        installationId: integration.id,
        fact: {
          type: "link_shared",
          channelId: event.channel,
          userId: event.user,
          messageTs: event.messageTs,
          urls: event.urls,
          lifecycleRevision: integration.lifecycleRevision,
          accessRevision: integration.accessRevision,
        },
      },
    );
  } finally {
    if (previous === undefined) delete process.env.UNC_PUBLIC_URL;
    else process.env.UNC_PUBLIC_URL = previous;
  }
}

async function seedUnfurlSource(
  db: TestDb,
  scaffold: ScaffoldResult,
  context: SlackBindingContext,
  installationId = context.integration.id,
) {
  await db.insert(taskChannels).values({
    taskId: scaffold.taskId,
    provider: "slack",
    kind: "thread",
    logicalKey: `unfurl-source:${installationId}`,
    coordinates: { installationId, channel: CHANNEL, thread_ts: THREAD_TS },
    privacy: "public",
    status: "active",
    accessRevision: context.integration.accessRevision,
    bindingRevision: context.binding.bindingRevision,
  });
}

interface Fixture {
  db: TestDb;
  pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  s: ScaffoldResult;
  accountIntegration: SlackAccountIntegrationRow;
  context: SlackBindingContext;
  accountSlug: string;
  taskUrl: string;
}

/**
 * The ordinary, fully authorized shape: a bound project, a mapped account
 * member, and the task's own open `main` thread in this channel.
 *
 * Every test below breaks exactly ONE thing about it, so a refusal can be
 * attributed to the conjunct under test rather than to the fixture.
 */
async function seedAuthorized(
  db: TestDb,
  pglite: Fixture["pglite"],
  opts: { withMainRefHere?: boolean; taskNumber?: number } = {},
): Promise<Fixture> {
  const s = await scaffoldTask(db, {
    taskNumber: opts.taskNumber ?? 42,
    taskSlug: `task-${String(opts.taskNumber ?? 42)}`,
  });
  const seeded = await seedSlackIntegration(db, s);
  const context = await loadSlackBindingContext(db, {
    bindingId: seeded.binding.id,
    projectId: s.projectId,
  });
  if (!context) throw new Error("Slack binding is not accessible");
  await updateTaskPolicy(db, s.taskId, { title: PRIVATE_TITLE });
  await seedExternalIdentity(db, s, { externalUserId: ALICE });
  if (opts.withMainRefHere !== false) {
    await seedUnfurlSource(db, s, context);
  }
  const accountSlug = await accountSlugOf(db, s.accountId);
  return {
    db,
    pglite,
    s,
    accountIntegration: asSlackAccountIntegration(seeded.integration),
    context,
    accountSlug,
    taskUrl: `${ORIGIN}/${accountSlug}/${s.projectSlug}/${String(opts.taskNumber ?? 42)}`,
  };
}

/** Run the handler with a scripted Slack client and hand back what it called. */
async function share(
  f: Fixture,
  event: Record<string, JsonValue>,
  slackOptions: FakeSlackOptions = {},
  expectRetry = false,
) {
  const client = createFakeSlackClient(slackOptions);
  registerSlackRoutingProvider(() => client);
  try {
    const run = processTestLinkSharedFact(
      { db: f.db, clientFactory: () => client, resolveOrigin: () => ORIGIN },
      { context: f.context, event },
    );
    if (expectRetry) await expect(run).rejects.toBeInstanceOf(SlackUnfurlRetryable);
    else await run;
    await runSlackCoreJobPass(f.db, createIntegrationOutboxDispatchJob(f.db));
  } finally {
    setSlackRoutingClientFactory();
  }
  return client;
}

/* ————————————————————————————————————————————————————————————————————————— */

describe("the unfurl control: a fully authorized paste DOES draw a card", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  /**
   * Without this test every "expect no chat.unfurl" below would pass against a
   * fixture that could never have unfurled anything.
   */
  it("draws a full card in the task's own thread channel", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl] }));

    const unfurls = unfurlPayload(client.calls);
    expect(unfurls).not.toBeNull();
    expect(Object.keys(unfurls ?? {})).toEqual([f.taskUrl]);
    const rendered = JSON.stringify(unfurls);
    // The full tier: title, wire id, status. The channel already sees the whole
    // thread, so the title discloses nothing new HERE.
    expect(rendered).toContain(PRIVATE_TITLE);
    expect(rendered).toContain("#42");
    expect(rendered).toContain(f.taskUrl);
  });

  it("dispatches verified links through the core account-event route, not legacy intake", async () => {
    if (!pglite) throw new Error("no database");
    const previous = process.env.UNC_PUBLIC_URL;
    process.env.UNC_PUBLIC_URL = ORIGIN;
    try {
      const f = await seedAuthorized(db, pglite, { taskNumber: 43 });
      const client = createFakeSlackClient();
      registerSlackRoutingProvider(() => client);
      const detached = captureSlackAfter();
      const legacy = vi.fn(() => Promise.resolve());
      const payload = {
        type: "event_callback",
        event_id: "Ev_LINK_CORE",
        team_id: "T1",
        api_app_id: "A_UNFURL",
        event: linkSharedEvent({ urls: [f.taskUrl] }),
      };
      const response = await handleSlackEventsRequest(
        signedSlackCoreRequest(f.accountIntegration.id, payload, {
          signingSecret: f.accountIntegration.signingSecret,
        }),
        f.accountIntegration.id,
        {
          db,
          after: detached.after,
          dedupe: new SlackDedupeStore(),
          pressClientFactory: () => client,
        },
      );
      expect(response.status).toBe(200);
      await detached.run();
      expect(legacy).not.toHaveBeenCalled();
      await runSlackCoreJobPass(db, createIntegrationDeliveryJob(db));
      await runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
      expect(unfurlPayload(client.calls)).not.toBeNull();
      expect(JSON.stringify(unfurlPayload(client.calls))).toContain(PRIVATE_TITLE);
    } finally {
      setSlackRoutingClientFactory();
      if (previous === undefined) delete process.env.UNC_PUBLIC_URL;
      else process.env.UNC_PUBLIC_URL = previous;
    }
  });
});

/* ————————————————————————————————————————————————————————————————————————— */

/**
 * `link_shared` is durable demand: the Events ACK follows inbox admission, and a
 * transient failure after it retries the delivery instead of dropping the card.
 */
describe("durable link_shared admission", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;
  let previousOrigin: string | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    previousOrigin = process.env.UNC_PUBLIC_URL;
    process.env.UNC_PUBLIC_URL = ORIGIN;
    return async () => {
      setSlackRoutingClientFactory();
      if (previousOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
      else process.env.UNC_PUBLIC_URL = previousOrigin;
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  /** Authenticated Events delivery; detached work is dropped so every attempt below is explicit. */
  async function deliver(
    f: Fixture,
    event: Record<string, JsonValue>,
    client: SlackClient,
    eventId = "Ev_LINK_DURABLE",
  ): Promise<Response> {
    registerSlackRoutingProvider(() => client);
    return handleSlackEventsRequest(
      signedSlackCoreRequest(
        f.accountIntegration.id,
        { type: "event_callback", event_id: eventId, team_id: "T1", api_app_id: "A_UNFURL", event },
        { signingSecret: f.accountIntegration.signingSecret },
      ),
      f.accountIntegration.id,
      {
        db,
        after: () => undefined,
        dedupe: new SlackDedupeStore(),
        pressClientFactory: () => client,
      },
    );
  }

  async function delivery() {
    const rows = await db.select().from(integrationInboxDeliveries);
    expect(rows).toHaveLength(1);
    return requireRow(rows[0]);
  }

  async function expectSettledLinkFact(
    admitted: Awaited<ReturnType<typeof delivery>>,
    outcome: { decision: "action" | "ignored"; reason: string | null },
  ) {
    if (!admitted.receiptId) throw new Error("link_shared receipt missing at admission");
    expect(
      await db
        .select({
          eventClass: integrationReceipts.eventClass,
          decision: integrationReceipts.decision,
          reason: integrationReceipts.reason,
        })
        .from(integrationReceipts)
        .where(eq(integrationReceipts.id, admitted.receiptId)),
    ).toEqual([{ eventClass: "provider_state_fact", ...outcome }]);
    expect(
      await db.select().from(integrationInbox).where(eq(integrationInbox.id, admitted.inboxId)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, admitted.id)),
    ).toHaveLength(0);
  }

  /** One delivery attempt, then publication of whatever it projected. */
  async function attempt(now?: Date) {
    await runSlackCoreJobPass(db, createIntegrationDeliveryJob(db), { now });
    await runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
  }

  /** The next attempt after a deferral: due at its backoff, not before. */
  async function retryAttempt() {
    const live = await delivery();
    expect(live.status).toBe("pending");
    expect(live.retryLastError).toContain("deferred");
    if (!live.retryNotBefore) throw new Error("deferral did not schedule a retry");
    await attempt(new Date(live.retryNotBefore.getTime() + 1_000));
  }

  function requireRow<T>(row: T | undefined): T {
    if (row === undefined) throw new Error("row missing");
    return row;
  }

  /** Fail matching inserts into `table` while `body` runs; the DDL is always undone. */
  async function whileInsertsFail(table: string, when: string, body: () => Promise<void>) {
    try {
      await db.execute(
        sql.raw(`CREATE OR REPLACE FUNCTION unfurl_test_fail() RETURNS trigger AS $$
          BEGIN IF ${when} THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`),
      );
      await db.execute(
        sql.raw(`CREATE TRIGGER unfurl_test_fail BEFORE INSERT ON ${table}
          FOR EACH ROW EXECUTE FUNCTION unfurl_test_fail()`),
      );
      await body();
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS unfurl_test_fail ON ${table}`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS unfurl_test_fail()`));
    }
  }

  /** Make `table.column` unreadable while `body` runs; the rename is always undone. */
  async function whileColumnMissing(table: string, column: string, body: () => Promise<void>) {
    await db.execute(
      sql.raw(`ALTER TABLE ${table} RENAME COLUMN ${column} TO ${column}_unavailable`),
    );
    try {
      await body();
    } finally {
      await db.execute(
        sql.raw(`ALTER TABLE ${table} RENAME COLUMN ${column}_unavailable TO ${column}`),
      );
    }
  }

  it("unfurls a posted message whose payload carries an unfurl_id", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = createFakeSlackClient();
    const response = await deliver(
      f,
      {
        ...linkSharedEvent({ urls: [f.taskUrl] }),
        source: "conversations_history",
        unfurl_id: "Uf1",
      },
      client,
    );
    expect(response.status).toBe(200);
    vi.mocked(dueWorkPoke.wakeDueWorkJobs).mockClear();
    await runSlackCoreJobPass(db, createIntegrationDeliveryJob(db));
    expect(dueWorkPoke.wakeDueWorkJobs).toHaveBeenCalledWith(["integration-outbox-dispatch"]);
    await runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
    expect(cardText(unfurlPayload(client.calls), f.taskUrl)).toContain(PRIVATE_TITLE);
  });

  it("asks Slack to redeliver when admission fails, and unfurls the redelivery once", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = createFakeSlackClient();
    await whileInsertsFail("integration_inbox", "true", async () => {
      const failed = await deliver(f, linkSharedEvent({ urls: [f.taskUrl] }), client);
      expect(failed.status).toBe(500);
      expect(await db.select().from(integrationInbox)).toHaveLength(0);
    });

    expect((await deliver(f, linkSharedEvent({ urls: [f.taskUrl] }), client)).status).toBe(200);
    expect((await deliver(f, linkSharedEvent({ urls: [f.taskUrl] }), client)).status).toBe(200);
    expect(await db.select().from(integrationInbox)).toHaveLength(1);
    await attempt();
    expect(client.calls.filter((call) => call.method === "chat.unfurl")).toHaveLength(1);
    expect(cardText(unfurlPayload(client.calls), f.taskUrl)).toContain(PRIVATE_TITLE);
  });

  it("retains only accepted own-entity URLs, and nothing for a message with none", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = createFakeSlackClient();
    const path = `${f.accountSlug}/${f.s.projectSlug}/42`;
    const rejected = [
      `https://alice:hunter2@unc.test/${path}`,
      `https://evil.test/${path}`,
      `${ORIGIN}/not-an-entity-path`,
      `${f.taskUrl}?pad=${"q".repeat(MAX_LINK_URL_LENGTH)}`,
    ];
    expect(
      (await deliver(f, linkSharedEvent({ urls: [...rejected, f.taskUrl] }), client)).status,
    ).toBe(200);
    const [row] = await db.select().from(integrationInbox);
    const stored = JSON.stringify(requireRow(row));
    expect(stored).not.toContain("hunter2");
    expect(stored).not.toContain("evil.test");
    expect(stored).not.toContain("not-an-entity-path");
    expect(stored).not.toContain("qqqq");
    expect(requireRow(row).payload).toMatchObject({ type: "link_shared", urls: [f.taskUrl] });
    await attempt();
    expect(Object.keys(unfurlPayload(client.calls) ?? {})).toEqual([f.taskUrl]);

    await db.delete(integrationInbox);
    const none = await deliver(f, linkSharedEvent({ urls: rejected }), client, "Ev_LINK_NONE");
    expect(none.status).toBe(200);
    expect(await db.select().from(integrationInbox)).toHaveLength(0);
  });

  it("retains nothing from a composer preview", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = createFakeSlackClient();
    const draft = {
      ...linkSharedEvent({ urls: [f.taskUrl], channel: "COMPOSER" }),
      source: "composer",
      unfurl_id: "Uf_DRAFT",
    };
    expect((await deliver(f, draft, client)).status).toBe(200);
    expect(await db.select().from(integrationInbox)).toHaveLength(0);
    await attempt();
    expect(client.calls).toHaveLength(0);
  });

  it("defers a failed project lookup and converges on the retry", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = createFakeSlackClient();
    await deliver(f, linkSharedEvent({ urls: [f.taskUrl] }), client);
    await whileColumnMissing("accounts", "slug", () => attempt());
    expect(unfurlPayload(client.calls)).toBeNull();
    await retryAttempt();
    expect(cardText(unfurlPayload(client.calls), f.taskUrl)).toContain(PRIVATE_TITLE);
  });

  it("defers an entity lookup failure without withholding the message's other cards", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    await insertDocumentFixtures(db, {
      id: ulid(),
      projectId: f.s.projectId,
      taskId: f.s.taskId,
      sourceTaskId: f.s.taskId,
      sourceTaskNumber: f.s.taskNumber,
      sourceTaskTitle: "Runbook",
      seq: 3,
      title: "Runbook",
      body: "",
    });
    const docUrl = `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/documents/doc_3`;
    const client = createFakeSlackClient();
    await deliver(f, linkSharedEvent({ urls: [f.taskUrl, docUrl] }), client);
    await whileColumnMissing("documents", "seq", () => attempt());
    expect(Object.keys(unfurlPayload(client.calls) ?? {})).toEqual([f.taskUrl]);
    await retryAttempt();
    expect(cardText(unfurlPayload(client.calls), docUrl)).toContain("Runbook");
  });

  it("defers a conversations.info timeout and settles a definite refusal", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    await deliver(
      f,
      linkSharedEvent({ urls: [f.taskUrl] }),
      createFakeSlackClient({ conversationsInfoError: "timeout" }),
    );
    const timedOut = await delivery();
    await attempt();
    const healed = createFakeSlackClient();
    setSlackRoutingClientFactory(() => healed);
    await retryAttempt();
    expect(cardText(unfurlPayload(healed.calls), f.taskUrl)).toContain(PRIVATE_TITLE);

    await expectSettledLinkFact(timedOut, { decision: "action", reason: null });
    const shared = createFakeSlackClient({ conversations: { [CHANNEL]: { isExtShared: true } } });
    await deliver(f, linkSharedEvent({ urls: [f.taskUrl] }), shared, "Ev_LINK_SHARED");
    const refused = await delivery();
    await attempt();
    expect(shared.callsTo("conversations.info")).toHaveLength(1);
    expect(unfurlPayload(shared.calls)).toBeNull();
    // The fact applied; the external-sharing policy silently refused the unfurl.
    await expectSettledLinkFact(refused, { decision: "action", reason: null });
  });

  it("replays only the link whose projection failed, leaving committed links untouched", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    await insertDocumentFixtures(db, {
      id: ulid(),
      projectId: f.s.projectId,
      taskId: f.s.taskId,
      sourceTaskId: f.s.taskId,
      sourceTaskNumber: f.s.taskNumber,
      sourceTaskTitle: "Runbook",
      seq: 3,
      title: "Runbook",
      body: "",
    });
    const docUrl = `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/documents/doc_3`;
    const docHash = createHash("sha256").update(docUrl).digest("hex");
    const client = createFakeSlackClient();
    await deliver(f, linkSharedEvent({ urls: [f.taskUrl, docUrl] }), client);
    await whileInsertsFail("slack_unfurl_projections", `NEW.url_hash = '${docHash}'`, () =>
      attempt(),
    );
    const [taskProjection] = await db.select().from(slackUnfurlProjections);
    const committed = requireRow(taskProjection);
    const opsBefore = await db.select({ id: integrationOutbox.id }).from(integrationOutbox);

    // The committed link's source read now fails; a replay that re-read it would downgrade its card.
    await db.delete(taskChannels).where(eq(taskChannels.taskId, f.s.taskId));
    await retryAttempt();
    const projections = await db.select().from(slackUnfurlProjections);
    expect(projections).toHaveLength(2);
    const replayed = requireRow(projections.find((row) => row.id === committed.id));
    expect(replayed.generation).toBe(committed.generation);
    expect(replayed.desired).toEqual(committed.desired);
    const opsAfter = await db.select({ id: integrationOutbox.id }).from(integrationOutbox);
    expect(opsAfter.length).toBe(opsBefore.length + 1);
    expect(unfurlPayload(client.calls)?.[docUrl]).toBeDefined();
  });

  it("writes nothing after losing the delivery claim, and the next owner unfurls", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const base = createFakeSlackClient();
    const stealing: SlackClient = {
      ...base,
      conversationsInfo: async (opts, signal) => {
        await db.update(integrationInboxDeliveries).set({ claimToken: "another-owner" });
        return base.conversationsInfo(opts, signal);
      },
    };
    await deliver(f, linkSharedEvent({ urls: [f.taskUrl] }), stealing);
    const job = createIntegrationDeliveryJob(db);
    const [claimed] = await job.claim(db, { limit: 1, now: new Date(Date.now() + 1_000) });
    await job.run(requireRow(claimed)).catch(() => undefined);
    expect(await db.select().from(slackUnfurlProjections)).toHaveLength(0);
    expect(await db.select().from(integrationOutbox)).toHaveLength(0);

    setSlackRoutingClientFactory(() => base);
    await db
      .update(integrationInboxDeliveries)
      .set({ claimToken: null, claimUntil: null, dueAt: new Date(), retryNotBefore: null });
    await attempt(new Date(Date.now() + 120_000));
    expect(cardText(unfurlPayload(base.calls), f.taskUrl)).toContain(PRIVATE_TITLE);
  });

  /** The real response decoder, answering every method with Slack's temporary-outage envelope. */
  function slackOutage(error = "service_unavailable"): SlackClient {
    return createSlackClient({
      token: "xoxb-test",
      maxRetries: 0,
      fetchImpl: () =>
        Promise.resolve(
          new Response(JSON.stringify({ ok: false, error }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
    });
  }

  it.each<[string, (base: SlackClient) => Partial<SlackClient>]>([
    [
      "a transient Slack error",
      () => ({
        conversationsReplies: () =>
          Promise.reject(new SlackApiError("conversations.replies", "internal_error")),
      }),
    ],
    [
      "an unclassified failure",
      () => ({ conversationsReplies: () => Promise.reject(new Error("connection terminated")) }),
    ],
    [
      "a decoded service_unavailable thread read",
      () => ({ conversationsReplies: (...args) => slackOutage().conversationsReplies(...args) }),
    ],
    [
      "a decoded service_unavailable channel lookup",
      () => ({ conversationsInfo: (...args) => slackOutage().conversationsInfo(...args) }),
    ],
    [
      "a decoded team_added_to_org thread read",
      () => ({
        conversationsReplies: (...args) =>
          slackOutage("team_added_to_org").conversationsReplies(...args),
      }),
    ],
    [
      "a decoded org_login_required channel lookup",
      () => ({
        conversationsInfo: (...args) =>
          slackOutage("org_login_required").conversationsInfo(...args),
      }),
    ],
  ])(
    "retries an authorized paste that failed with %s instead of settling it",
    async (_label, failure) => {
      if (!pglite) throw new Error("no database");
      const f = await seedAuthorized(db, pglite);
      const base = createFakeSlackClient();
      const failing: SlackClient = { ...base, ...failure(base) };
      await deliver(f, linkSharedEvent({ urls: [f.taskUrl] }), failing);
      await attempt();
      expect(await db.select().from(slackUnfurlProjections)).toHaveLength(0);
      expect(unfurlPayload(base.calls)).toBeNull();
      setSlackRoutingClientFactory(() => base);
      await retryAttempt();
      expect(cardText(unfurlPayload(base.calls), f.taskUrl)).toContain(PRIVATE_TITLE);
    },
  );

  it("unfurls a healthy sibling project while another project's link is retried", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const sibling = await scaffoldTask(db, {
      accountId: f.s.accountId,
      userId: f.s.userId,
      taskNumber: 99,
      taskSlug: "task-99",
    });
    await db.update(tasks).set({ title: "Sibling title" }).where(eq(tasks.id, sibling.taskId));
    if (f.accountIntegration.accessMode === "selected_projects")
      await seedSlackProjectAccess(db, f.accountIntegration, sibling.projectId);
    const siblingBinding = await seedSlackBinding(db, sibling, f.accountIntegration);
    const siblingContext = await loadSlackBindingContext(db, {
      bindingId: siblingBinding.id,
      projectId: sibling.projectId,
    });
    if (!siblingContext) throw new Error("sibling binding is not accessible");
    await seedUnfurlSource(db, sibling, siblingContext);
    const siblingUrl = `${ORIGIN}/${f.accountSlug}/${sibling.projectSlug}/99`;
    const firstHash = createHash("sha256").update(f.taskUrl).digest("hex");
    const client = createFakeSlackClient();
    await deliver(f, linkSharedEvent({ urls: [f.taskUrl, siblingUrl] }), client);
    await whileInsertsFail("slack_unfurl_projections", `NEW.url_hash = '${firstHash}'`, () =>
      attempt(),
    );
    expect(Object.keys(unfurlPayload(client.calls) ?? {})).toEqual([siblingUrl]);
    expect(cardText(unfurlPayload(client.calls), siblingUrl)).toContain("Sibling title");
    await retryAttempt();
    expect(cardText(unfurlPayload(client.calls), f.taskUrl)).toContain(PRIVATE_TITLE);
  });

  it("defers a fact whose installation could not be read", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = createFakeSlackClient();
    await deliver(f, linkSharedEvent({ urls: [f.taskUrl] }), client);
    await whileColumnMissing("slack_installation_secrets", "health_error", () => attempt());
    expect(client.calls).toHaveLength(0);
    await retryAttempt();
    expect(cardText(unfurlPayload(client.calls), f.taskUrl)).toContain(PRIVATE_TITLE);
  });

  it("admits nothing when the installation lifecycle moves before admission commits", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = createFakeSlackClient();
    registerSlackRoutingProvider(() => client);
    // Every transaction the ingress opens first observes a newer installation lifecycle.
    const racing = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== "transaction")
          return Reflect.get(target, property, receiver) as TestDb[keyof TestDb];
        return async (...args: Parameters<TestDb["transaction"]>) => {
          await target
            .update(accountIntegrations)
            .set({ lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1` })
            .where(eq(accountIntegrations.id, f.accountIntegration.id));
          return target.transaction(...args);
        };
      },
    });
    const response = await handleSlackEventsRequest(
      signedSlackCoreRequest(
        f.accountIntegration.id,
        {
          type: "event_callback",
          event_id: "Ev_LINK_RACE",
          team_id: "T1",
          api_app_id: "A_UNFURL",
          event: linkSharedEvent({ urls: [f.taskUrl] }),
        },
        { signingSecret: f.accountIntegration.signingSecret },
      ),
      f.accountIntegration.id,
      {
        db: racing,
        after: () => undefined,
        dedupe: new SlackDedupeStore(),
        pressClientFactory: () => client,
      },
    );
    expect(response.status).toBe(200);
    expect(await db.select().from(integrationInbox)).toHaveLength(0);
    expect(client.calls).toHaveLength(0);
  });

  it("ignores a fact whose installation revision moved, without any Slack call", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = createFakeSlackClient();
    await deliver(f, linkSharedEvent({ urls: [f.taskUrl] }), client);
    const admitted = await delivery();
    await db
      .update(accountIntegrations)
      .set({ accessRevision: sql`${accountIntegrations.accessRevision} + 1` })
      .where(eq(accountIntegrations.id, f.accountIntegration.id));
    await attempt();
    expect(client.calls).toHaveLength(0);
    await expectSettledLinkFact(admitted, { decision: "ignored", reason: "stale_state_fact" });
  });

  it("ignores a fact admitted before the installation turned unhealthy", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = createFakeSlackClient();
    await deliver(f, linkSharedEvent({ urls: [f.taskUrl] }), client);
    const admitted = await delivery();
    await db
      .update(slackInstallationSecrets)
      .set({ healthError: "invalid_auth" })
      .where(eq(slackInstallationSecrets.accountIntegrationId, f.accountIntegration.id));
    await attempt();
    expect(client.calls).toHaveLength(0);
    await expectSettledLinkFact(admitted, {
      decision: "ignored",
      reason: "installation_unhealthy",
    });
  });
});

/* ————————————————————————————————————————————————————————————————————————— */

describe("conjunct 1 — the tenant fence", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  /**
   * The cross-tenant probe this fence exists for. Mallory is a legitimate,
   * mapped member of HER OWN account, pasting a link that names somebody
   * else's. A resolver that joined on slugs alone would answer with a title.
   */
  it("refuses a URL naming another account, even from a mapped member of this one", async () => {
    if (!pglite) throw new Error("no database");
    const mine = await seedAuthorized(db, pglite);

    const theirs = await scaffoldTask(db, { taskNumber: 7, taskSlug: "task-7" });
    await db.update(tasks).set({ title: "Their secret" }).where(eq(tasks.id, theirs.taskId));
    const otherSlug = await accountSlugOf(db, theirs.accountId);

    const client = await share(
      mine,
      linkSharedEvent({ urls: [`${ORIGIN}/${otherSlug}/${theirs.projectSlug}/7`] }),
    );
    expect(unfurlPayload(client.calls)).toBeNull();
    // Silent, and cheap: refused before the Slack call that would have asked
    // about the channel.
    expect(client.calls).toEqual([]);
  });

  /**
   * The sharper version, and the one a slug-only join would leak: SAME account,
   * different project. Alice really is a member, the row really is hers to
   * read in the web app — and this binding is not the one that governs it.
   */
  it("refuses a sibling project of the same account", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const sibling = await scaffoldTask(db, {
      accountId: f.s.accountId,
      userId: f.s.userId,
      taskNumber: 99,
      taskSlug: "task-99",
    });
    await db.update(tasks).set({ title: "Sibling title" }).where(eq(tasks.id, sibling.taskId));

    const client = await share(
      f,
      linkSharedEvent({ urls: [`${ORIGIN}/${f.accountSlug}/${sibling.projectSlug}/99`] }),
    );
    expect(unfurlPayload(client.calls)).toBeNull();
  });

  /**
   * The SAME two probes against the document branch, and they are not
   * redundant with the two above.
   *
   * `resolveEntity` runs two queries, each carrying its own copy of
   * `eq(projects.id, integration.projectId)`. A task URL only ever exercises
   * the first. Deleting the fence from the document query left every test in
   * this file green while `…/documents/doc_3` under any account resolved.
   */
  it("refuses a DOCUMENT URL naming another account", async () => {
    if (!pglite) throw new Error("no database");
    const mine = await seedAuthorized(db, pglite);

    const theirs = await scaffoldTask(db, { taskNumber: 7, taskSlug: "task-7" });
    const theirTitle = "Their runbook";
    await insertDocumentFixtures(db, {
      id: ulid(),
      projectId: theirs.projectId,
      taskId: theirs.taskId,
      sourceTaskId: theirs.taskId,
      sourceTaskNumber: theirs.taskNumber,
      sourceTaskTitle: theirTitle,
      seq: 3,
      title: theirTitle,
      body: "",
    });
    const otherSlug = await accountSlugOf(db, theirs.accountId);

    const client = await share(
      mine,
      linkSharedEvent({ urls: [`${ORIGIN}/${otherSlug}/${theirs.projectSlug}/documents/doc_3`] }),
    );
    expect(unfurlPayload(client.calls)).toBeNull();
    // Silent, and refused before the Slack call that would have asked about
    // the channel.
    expect(client.calls).toEqual([]);
    expect(JSON.stringify(client.calls)).not.toContain(theirTitle);
  });

  /**
   * The document version of the sharper probe: same account, sibling project.
   * Alice really can read this document in the web app, and this binding is
   * still not the one that governs it — so a fence joined on slugs alone, or
   * one that reached only `documents.projectId` without pinning it to the
   * binding, would answer with the title.
   */
  it("refuses a DOCUMENT in a sibling project of the same account", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const sibling = await scaffoldTask(db, {
      accountId: f.s.accountId,
      userId: f.s.userId,
      taskNumber: 99,
      taskSlug: "task-99",
    });
    const siblingDocTitle = "Sibling project runbook";
    await insertDocumentFixtures(db, {
      id: ulid(),
      projectId: sibling.projectId,
      taskId: sibling.taskId,
      sourceTaskId: sibling.taskId,
      sourceTaskNumber: sibling.taskNumber,
      sourceTaskTitle: siblingDocTitle,
      seq: 4,
      title: siblingDocTitle,
      body: "",
    });

    const client = await share(
      f,
      linkSharedEvent({
        urls: [`${ORIGIN}/${f.accountSlug}/${sibling.projectSlug}/documents/doc_4`],
      }),
    );
    expect(unfurlPayload(client.calls)).toBeNull();
    expect(JSON.stringify(client.calls)).not.toContain(siblingDocTitle);
  });

  it("refuses a foreign origin that happens to carry a valid path", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const path = `/${f.accountSlug}/${f.s.projectSlug}/42`;
    for (const origin of [
      "https://unc.test.evil.example", // suffix, which `endsWith` would admit
      "https://evil.example",
      "http://unc.test", // right host, wrong scheme
      "https://unc.test:8443", // right host, wrong port
    ]) {
      const client = await share(f, linkSharedEvent({ urls: [`${origin}${path}`] }));
      expect(unfurlPayload(client.calls)).toBeNull();
    }
  });

  it("refuses everything when this deployment has no usable external origin", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = createFakeSlackClient();
    await processTestLinkSharedFact(
      { db: f.db, clientFactory: () => client, resolveOrigin: () => null },
      { context: f.context, event: linkSharedEvent({ urls: [f.taskUrl] }) },
    );
    // With no origin, no URL is identifiable as ours — so every link in the
    // message belongs to somebody else.
    expect(client.calls).toEqual([]);
  });
});

/* ————————————————————————————————————————————————————————————————————————— */

describe("conjunct 2 — the sharer must be bound AND a member", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  /**
   * And NO claim offer. A button press is a deliberate action with a question
   * behind it, so answering an unmapped presser with a claim link is a reply.
   * A paste is not a request to be onboarded, and a DM triggered by one is
   * unsolicited — so the full call list has to be empty, not merely
   * `chat.unfurl`-free.
   */
  it("gives an unmapped sharer nothing at all, including no claim offer", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl], user: MALLORY }));
    expect(client.calls).toEqual([]);
  });

  /**
   * The reason `lookupIdentity` alone is not the test. An identity row outlives
   * the membership that justified it: someone bound while employed, then
   * removed from the account, keeps a mapping and loses all access.
   */
  it("refuses a mapped sharer whose account membership is gone", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    await db.delete(members).where(eq(members.userId, f.s.userId));

    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl] }));
    expect(client.calls).toEqual([]);
  });

  it("refuses an identity minted in a different workspace", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    await db.delete(externalIdentities).where(eq(externalIdentities.externalUserId, ALICE));
    // Same Slack id, same account — a different workspace. Provider user ids
    // are only unique within a workspace, so this is a different human.
    await seedExternalIdentity(db, f.s, { externalUserId: ALICE, workspaceId: "T_OTHER" });

    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl] }));
    expect(client.calls).toEqual([]);
  });

  it("refuses the bot's own paste before consulting anything", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = await share(
      f,
      linkSharedEvent({ urls: [f.taskUrl], user: f.accountIntegration.botUserId }),
    );
    expect(client.calls).toEqual([]);
  });
});

/* ————————————————————————————————————————————————————————————————————————— */

describe("conjunct 3 — externally shared channels get nothing", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  /**
   * Three separate Slack booleans, three separate audiences, one answer.
   * `is_pending_ext_shared` is in the list because a Connect member gets
   * channel history when they arrive — anything written now is written for them
   * too.
   */
  it.each([
    ["a Slack Connect channel", { isExtShared: true }],
    ["a channel with a pending Connect invitation", { isPendingExtShared: true }],
    ["an org-shared Grid channel", { isOrgShared: true }],
  ])("refuses %s", async (_label, flags) => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl] }), {
      conversations: { [CHANNEL]: flags },
    });

    expect(unfurlPayload(client.calls)).toBeNull();
    // It ASKED — the refusal is a decision on Slack's answer, not an accident
    // of never getting that far.
    expect(client.callsTo("conversations.info")).toHaveLength(1);
  });

  /**
   * The case that decides which way this fails. `missing_scope` is what a DM
   * genuinely returns for this app (no `im:read`), and a network fault returns
   * nothing at all. Neither is evidence that the room is internal.
   */
  it.each(["missing_scope", "channel_not_found", "network_error"])(
    "refuses when conversations.info answers %s",
    async (code) => {
      if (!pglite) throw new Error("no database");
      const f = await seedAuthorized(db, pglite);
      const client = await share(
        f,
        linkSharedEvent({ urls: [f.taskUrl] }),
        { conversationsInfoError: code },
        code === "network_error",
      );
      expect(unfurlPayload(client.calls)).toBeNull();
    },
  );
});

/* ————————————————————————————————————————————————————————————————————————— */

describe("the two payload tiers — a title is not safe metadata", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  /**
   * The whole reason the minimal tier exists. A conversational task's title is
   * derived from the message that created it and a DM-rooted task's from a
   * private DM, so pasting such a link into `#general` would put a line from
   * somebody's DM on a card under unc's name.
   */
  it("withholds the title in a channel that is not the task's own thread", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl], channel: OTHER_CHANNEL }), {
      conversations: { [OTHER_CHANNEL]: {} },
    });

    const rendered = JSON.stringify(unfurlPayload(client.calls));
    expect(rendered).not.toContain(PRIVATE_TITLE);
    // What survives is what the URL already said, plus a status word.
    expect(rendered).toContain("#42");
    expect(rendered).toContain(f.taskUrl);
    expect(rendered).toContain(f.s.projectSlug);
  });

  it("withholds the title from a task that has no main thread at all", async () => {
    if (!pglite) throw new Error("no database");
    // The DM-rooted shape: no `main` ref anywhere on the task.
    const f = await seedAuthorized(db, pglite, { withMainRefHere: false });
    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl] }));

    expect(JSON.stringify(unfurlPayload(client.calls))).not.toContain(PRIVATE_TITLE);
  });

  it("withholds the title once the task's main thread is closed", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite, { withMainRefHere: false });
    await seedUnfurlSource(db, f.s, f.context);
    await db.update(taskChannels).set({ status: "closed", closedAt: new Date() });

    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl] }));
    expect(JSON.stringify(unfurlPayload(client.calls))).not.toContain(PRIVATE_TITLE);
  });

  /**
   * A card carries identity and status. It never carries content — not the
   * task body, not a plan, not a todo, not a transcript line, not a document
   * body. This asserts on the SERIALIZED payload, so a field added anywhere in
   * the block tree fails here.
   */
  it("never carries content in either tier", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const secret = "SEEDED-TASK-BODY-DO-NOT-DISCLOSE";
    await db.update(tasks).set({ content: secret }).where(eq(tasks.id, f.s.taskId));

    for (const channel of [CHANNEL, OTHER_CHANNEL]) {
      const client = await share(f, linkSharedEvent({ urls: [f.taskUrl], channel }), {
        conversations: { [channel]: {} },
      });
      expect(JSON.stringify(unfurlPayload(client.calls))).not.toContain(secret);
    }
  });

  it("gives a document the same two tiers", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const docTitle = "Rollback runbook for the incident";
    await insertDocumentFixtures(db, {
      id: ulid(),
      projectId: f.s.projectId,
      taskId: f.s.taskId,
      sourceTaskId: f.s.taskId,
      sourceTaskNumber: f.s.taskNumber,
      sourceTaskTitle: docTitle,
      seq: 3,
      title: docTitle,
      body: "",
    });
    const docUrl = `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/documents/doc_3`;

    const here = await share(f, linkSharedEvent({ urls: [docUrl] }));
    expect(JSON.stringify(unfurlPayload(here.calls))).toContain(docTitle);

    const elsewhere = await share(f, linkSharedEvent({ urls: [docUrl], channel: OTHER_CHANNEL }), {
      conversations: { [OTHER_CHANNEL]: {} },
    });
    const rendered = JSON.stringify(unfurlPayload(elsewhere.calls));
    expect(rendered).not.toContain(docTitle);
    expect(rendered).toContain("doc_3");

    await db.insert(documents).values({
      id: ulid(),
      projectId: f.s.projectId,
      placement: "library",
      state: "reserved",
      seq: 4,
    });
    const reservedUrl = `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/documents/doc_4`;
    const reserved = await share(f, linkSharedEvent({ urls: [reservedUrl] }));
    expect(unfurlPayload(reserved.calls)).toBeNull();
  });

  /**
   * The tier is decided per URL, not per message. One link to a task whose
   * thread is here and one to a sibling's must not lift each other's tier.
   */
  it("decides the tier per link, not per message", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const otherTask = await scaffoldTask(db, {
      accountId: f.s.accountId,
      userId: f.s.userId,
      taskNumber: 77,
      taskSlug: "task-77",
    });
    // Same PROJECT and binding, so the tenant fence passes — but no main ref in
    // this channel, so it stays minimal.
    await updateTaskPolicy(db, otherTask.taskId, {
      title: "Other task title",
      projectId: f.s.projectId,
    });

    const client = await share(
      f,
      linkSharedEvent({
        urls: [f.taskUrl, `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/77`],
      }),
    );
    const unfurls = unfurlPayload(client.calls);
    expect(Object.keys(unfurls ?? {})).toHaveLength(2);
    const rendered = JSON.stringify(unfurls);
    expect(rendered).toContain(PRIVATE_TITLE);
    expect(rendered).not.toContain("Other task title");
  });
});

/* ————————————————————————————————————————————————————————————————————————— */

describe("one bad link must not cost the others their cards", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  /**
   * The blast radius, end to end.
   *
   * `tasks.number` is a Postgres `integer`. A ten-digit number is a perfectly
   * good safe integer, so it sails through parsing and then RAISES
   * `value out of range for type integer` inside the query. One throw in the
   * resolve loop used to escape the handler and take every other card in the
   * message with it.
   *
   * The parser bound is the first fix and the per-candidate guard is the
   * second, so this asserts the OUTCOME rather than either mechanism: whatever
   * a future change does to the bound, the good link keeps its card.
   */
  it("still draws the good card when the same message carries an out-of-range one", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = await share(
      f,
      linkSharedEvent({
        urls: [
          `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/9999999999`,
          f.taskUrl,
          `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/documents/doc_9999999999`,
        ],
      }),
    );

    const unfurls = unfurlPayload(client.calls);
    // Exactly the one real link, and it still gets the full card.
    expect(Object.keys(unfurls ?? {})).toEqual([f.taskUrl]);
    expect(JSON.stringify(unfurls)).toContain(PRIVATE_TITLE);
  });

  it("draws nothing and throws nothing when every link is out of range", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = await share(
      f,
      linkSharedEvent({
        urls: [`${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/9999999999`],
      }),
    );
    // Refused during parsing, so not even the channel was asked about.
    expect(client.calls).toEqual([]);
  });

  /**
   * The guard ITSELF, driven directly.
   *
   * The test above proves the OUTCOME, but it cannot prove the guard: with the
   * parser bound in place the out-of-range URL is refused before any query, so
   * removing the guard leaves that test green. Verified by experiment, not
   * assumed — see the outcome note in the branch.
   *
   * So this injects the failure at the real boundary instead. The first
   * task-resolving `select` throws; every later one behaves normally. That is
   * the shape of any per-link database failure, whatever causes it, and the
   * out-of-range raise was only one instance of it.
   */
  it("loses only the failing link when a resolve query throws", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const sibling = await scaffoldTask(db, {
      accountId: f.s.accountId,
      userId: f.s.userId,
      taskNumber: 55,
      taskSlug: "task-55",
    });
    await updateTaskPolicy(db, sibling.taskId, {
      projectId: f.s.projectId,
    });

    let thrown = false;
    const realSelect = db.select.bind(db);
    // `Object.create`, not a spread: the db is a class instance, so spreading
    // it drops its prototype and every method with it.
    const failing = Object.create(db) as TestDb;
    Object.defineProperty(failing, "select", {
      // Keyed on the SHAPE of the projection rather than a call index, so a
      // refactor that adds a query elsewhere cannot silently point this at a
      // different statement. Only `resolveEntity`'s task branch selects
      // `number`.
      value: (fields?: Parameters<TestDb["select"]>[0]) => {
        if (!thrown && fields && "number" in fields) {
          thrown = true;
          throw new Error("simulated per-link query failure");
        }
        return fields ? realSelect(fields) : realSelect();
      },
    });

    const client = createFakeSlackClient();
    await expect(
      processTestLinkSharedFact(
        { db: failing, clientFactory: () => client, resolveOrigin: () => ORIGIN },
        {
          context: f.context,
          event: linkSharedEvent({
            urls: [f.taskUrl, `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/55`],
          }),
        },
      ),
    ).rejects.toBeInstanceOf(SlackUnfurlRetryable);

    registerSlackRoutingProvider(() => client);
    await runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
    setSlackRoutingClientFactory();
    expect(thrown).toBe(true);
    // The first link needs a retry. The second still got its card.
    expect(Object.keys(unfurlPayload(client.calls) ?? {})).toEqual([
      `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/55`,
    ]);
  });

  /**
   * A `|` inside `<url|label>` is the SEPARATOR, so a pasted URL carrying one
   * truncated the card's destination at the pipe — a card whose title linked
   * somewhere the person did not paste.
   */
  it("keeps the card's destination intact when the pasted URL carries a pipe", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const piped = `${f.taskUrl}?ref=a|b`;
    const client = await share(f, linkSharedEvent({ urls: [piped] }));

    const unfurls = unfurlPayload(client.calls);
    // The MAP KEY keeps the exact string Slack sent — that is what has to match
    // the link in the message, pipe and all.
    expect(Object.keys(unfurls ?? {})).toEqual([piped]);

    // The HREF is the same URL with the pipe in its canonical `%7C` spelling.
    // Asserted on the card text alone, because the key above legitimately
    // contains a raw pipe and a whole-payload match cannot tell them apart.
    const text = cardText(unfurls, piped);
    expect(text.startsWith(`*<${f.taskUrl}?ref=a%7Cb|`)).toBe(true);
    // The old bug: everything from the first pipe onward became the LABEL, so
    // the destination was the URL truncated at `?ref=a`.
    expect(text).not.toContain(`<${f.taskUrl}?ref=a|`);
  });
});

describe("a disabled binding unfurls nothing, and does not throw doing it", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  /**
   * Disconnecting the binding in unc does NOT uninstall the Slack app, so
   * `link_shared` keeps arriving. `resolveSlackIntegration` does not filter
   * disabled rows and `processor.event` has no guard, so the handler is the
   * only thing standing between that traffic and
   * `defaultSlackClientFactory`, which throws `SlackApiError` for a disabled
   * binding — and it builds the client outside every `try` in the function.
   *
   * The REAL factory is used deliberately. A fake one cannot fail this test,
   * which is why the throw survived the original suite.
   */
  it("returns silently instead of throwing out of the handler", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    await db
      .update(projectIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "disconnected" })
      .where(eq(projectIntegrations.id, f.context.binding.id));
    const [disabled] = await db
      .select()
      .from(projectIntegrations)
      .where(eq(projectIntegrations.id, f.context.binding.id))
      .limit(1);
    if (!disabled) throw new Error("integration vanished");

    await expect(
      processTestLinkSharedFact(
        { db: f.db, resolveOrigin: () => ORIGIN },
        {
          context: {
            ...f.context,
            binding: {
              ...disabled,
              ...f.context.binding,
              disabledAt: disabled.disabledAt,
              disabledReason: disabled.disabledReason,
              bindingRevision: disabled.bindingRevision,
            },
          },
          event: linkSharedEvent({ urls: [f.taskUrl] }),
        },
      ),
    ).resolves.toBeUndefined();
  });

  it("cannot resolve a disabled binding into the validated handler context", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    await db
      .update(projectIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "disconnected" })
      .where(eq(projectIntegrations.id, f.context.binding.id));
    await expect(
      loadSlackBindingContext(f.db, {
        bindingId: f.context.binding.id,
        projectId: f.s.projectId,
      }),
    ).resolves.toBeNull();
  });
});

/* ————————————————————————————————————————————————————————————————————————— */

describe("the full-card tier is workspace-scoped, not channel-scoped", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  /**
   * A Slack channel id is unique within a workspace, not across workspaces.
   * `project_integrations_account_integration_project_uidx` is unique per
   * installation rather than per project, so one project may hold a binding to
   * W_A and another to W_B — and `listOpenMainSlackRefs` binds a ref's team to
   * the TASK's integration, never to the one that received this
   * `link_shared`.
   *
   * So: the task's open main thread is `C_ROOM` in W_B, and somebody pastes
   * the task URL into a different `C_ROOM` that happens to exist in W_A. The
   * channel ids match. The audience does not — nobody in W_A has ever seen
   * that thread — and the full card would hand them the title.
   */
  it("withholds the title when the channel id matches in a DIFFERENT workspace", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite, { withMainRefHere: false });
    // The task's own binding and thread live in W_B.
    const other = await seedSlackIntegration(db, f.s, {
      integration: { externalWorkspaceId: "T_OTHER", botUserId: "U_BOT_OTHER" },
    });

    await seedUnfurlSource(db, f.s, f.context, other.integration.id);

    // The paste arrives on the W_A binding (`T1`), in a channel with the same
    // id. Alice is mapped in T1 and a member, so conjuncts 1-3 all pass.
    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl], channel: CHANNEL }));
    const rendered = JSON.stringify(unfurlPayload(client.calls));
    // A card, because the row is this binding's project — but the MINIMAL one.
    expect(rendered).toContain("#42");
    expect(rendered).toContain(f.taskUrl);
    expect(rendered).not.toContain(PRIVATE_TITLE);
  });

  /**
   * The control for the test above: the very same ref, with the team id the
   * receiving binding actually holds, DOES unlock the title. Without this, a
   * `mainThreadIsHere` that always answered false would pass the pair.
   */
  it("still draws the full card when channel and workspace both match", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite, { withMainRefHere: false });
    await seedUnfurlSource(db, f.s, f.context);
    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl], channel: CHANNEL }));
    expect(JSON.stringify(unfurlPayload(client.calls))).toContain(PRIVATE_TITLE);
  });
});

/* ————————————————————————————————————————————————————————————————————————— */

describe("the link cap says so instead of truncating quietly", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  /**
   * Eight unc URLs draw five cards. In the channel that is indistinguishable
   * from three of them failing a conjunct, and refusals are deliberately
   * silent — so the log line is the only place the difference is recorded.
   */
  it("logs how many links the cap dropped", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const urls = Array.from(
        { length: 8 },
        (_, i) => `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/${String(100 + i)}`,
      );
      const client = await share(f, linkSharedEvent({ urls }));
      // None of these tasks exists, so no card is drawn — the cap is applied
      // while reading the event, before anything is resolved.
      expect(unfurlPayload(client.calls)).toBeNull();
      const lines = info.mock.calls.flat().join(" ");
      expect(lines).toContain("[slack-unfurl]");
      expect(lines).toContain("dropped 3 past the cap");
    } finally {
      info.mockRestore();
    }
  });

  /** Five or fewer is the ordinary case and must stay quiet. */
  it("says nothing when the message is within the cap", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      // Five distinct links, plus the same one pasted twice: a duplicate is
      // deduped rather than counted against the cap.
      const urls = Array.from(
        { length: 5 },
        (_, i) => `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/${String(200 + i)}`,
      );
      await share(f, linkSharedEvent({ urls: [...urls, urls[0] ?? ""] }));
      expect(info.mock.calls.flat().join(" ")).not.toContain("past the cap");
    } finally {
      info.mockRestore();
    }
  });
});

/* ————————————————————————————————————————————————————————————————————————— */

describe("the event shapes that are dropped before any work", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  it("drops a composer preview, which has no message to decorate", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl], messageTs: null }));
    expect(client.calls).toEqual([]);
  });

  it("drops a sharer id that is not a Slack user id", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    // `B…` is a bot id. Nothing that reaches identity resolution should have
    // come from a payload without this check.
    const client = await share(f, linkSharedEvent({ urls: [f.taskUrl], user: "B123" }));
    expect(client.calls).toEqual([]);
  });

  it("ignores links that are not entity paths", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const client = await share(
      f,
      linkSharedEvent({
        urls: [`${ORIGIN}/${f.accountSlug}`, `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}`],
      }),
    );
    // The org and project pages are real routes. They are simply not entities
    // this feature names, and recognising nothing costs no query.
    expect(client.calls).toEqual([]);
  });
});

/* ————————————————————————————————————————————————————————————————————————— */

describe("a revision link is not the current document", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  /**
   * A revision URL parses with the same account, project and document number
   * as the document page. The document card describes the current version, so
   * resolving the revision URL through it would title a link with text from a
   * different version.
   */
  it("draws no card for a revision URL, next to the document URL's card", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite);
    const docTitle = "Current runbook title";
    await insertDocumentFixtures(db, {
      id: ulid(),
      projectId: f.s.projectId,
      taskId: f.s.taskId,
      sourceTaskId: f.s.taskId,
      sourceTaskNumber: f.s.taskNumber,
      sourceTaskTitle: docTitle,
      seq: 3,
      title: docTitle,
      body: "",
    });
    const docUrl = `${ORIGIN}/${f.accountSlug}/${f.s.projectSlug}/documents/doc_3`;
    const revisionUrl = `${docUrl}/revisions/revision_${ulid()}`;

    const alone = await share(f, linkSharedEvent({ urls: [revisionUrl] }));
    expect(unfurlPayload(alone.calls)).toBeNull();

    const both = await share(f, linkSharedEvent({ urls: [revisionUrl, docUrl] }));
    const unfurls = unfurlPayload(both.calls);
    expect(Object.keys(unfurls ?? {})).toEqual([docUrl]);
  });
});

describe("core restricted unfurl convergence", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });
  it("persists ids-only outbox demand for an unattached channel and writes only a restricted card", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite, { withMainRefHere: false });
    const client = createFakeSlackClient();
    registerSlackRoutingProvider(() => client);
    await processTestLinkSharedFact(
      { db, clientFactory: () => client, resolveOrigin: () => ORIGIN },
      { context: f.context, event: linkSharedEvent({ urls: [f.taskUrl], channel: OTHER_CHANNEL }) },
    );
    const [op] = await db.select().from(integrationOutbox);
    expect(op?.subjectKind).toBe("provider_projection");
    expect(op?.channelId).toBeNull();
    expect(op?.payload).toMatchObject({ op: "unfurl", generation: 1 });
    if (!op || !("op" in op.payload) || op.payload.op !== "unfurl")
      throw new Error("missing unfurl");
    expect(typeof op.payload.projectionId).toBe("string");
    expect(JSON.stringify(op.payload)).not.toContain(PRIVATE_TITLE);
    expect(client.callsTo("chat.unfurl")).toHaveLength(0);
    await runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
    const rendered = cardText(unfurlPayload(client.calls), f.taskUrl);
    expect(rendered).toContain("#42");
    expect(rendered).not.toContain(PRIVATE_TITLE);
    expect(client.callsTo("chat.delete")).toHaveLength(0);
    const [sent] = await db.select().from(integrationOutbox);
    expect(sent?.status).toBe("sent");
  });
  it("rejects forged projection destinations and cannot transfer a proof to another address", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite, { withMainRefHere: false });
    const client = createFakeSlackClient();
    registerSlackRoutingProvider(() => client);
    await processTestLinkSharedFact(
      { db, clientFactory: () => client, resolveOrigin: () => ORIGIN },
      { context: f.context, event: linkSharedEvent({ urls: [f.taskUrl] }) },
    );
    const [op] = await db.select().from(integrationOutbox);
    if (!op) throw new Error("missing operation");
    await db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, op.accountId);
      const input = await readOutboundDestination(tx, op);
      if (input.subject !== "provider_projection") throw new Error("wrong subject");
      const forged = {
        ...input,
        destination: {
          ...input.destination,
          coordinates: { ...input.destination.coordinates, channel: "C_FORGED" },
        },
      };
      await expect(acquireOutboxSendAuthority(tx, forged)).rejects.toThrow(
        "destination_unauthorized",
      );
      const proof = await acquireOutboxSendAuthority(tx, input);
      expect(() => {
        assertSendAuthorityProof(tx, forged, proof);
      }).toThrow("outbound_send_authority_proof_missing");
    });
    expect(client.callsTo("chat.unfurl")).toHaveLength(0);
  });
  it("revoke overwrites a proven unfurl after its channel closes and its binding is disabled", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite, { withMainRefHere: false });
    const client = createFakeSlackClient();
    registerSlackRoutingProvider(() => client);
    const sourceId = randomUUID(),
      destinationId = randomUUID();
    await db.insert(taskChannels).values([
      {
        id: sourceId,
        taskId: f.s.taskId,
        provider: "slack",
        kind: "dm",
        logicalKey: "unfurl-private",
        coordinates: {
          installationId: f.accountIntegration.id,
          channel: "D_PRIVATE",
          thread_ts: THREAD_TS,
          ownerProviderUserId: ALICE,
        },
        privacy: "private",
        ownerUserId: f.s.userId,
        accessRevision: f.context.integration.accessRevision,
        bindingRevision: f.context.binding.bindingRevision,
      },
      {
        id: destinationId,
        taskId: f.s.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: "unfurl-public",
        coordinates: {
          installationId: f.accountIntegration.id,
          channel: CHANNEL,
          thread_ts: THREAD_TS,
        },
        privacy: "public",
        result: true,
        accessRevision: f.context.integration.accessRevision,
        bindingRevision: f.context.binding.bindingRevision,
      },
    ]);
    const grant = await db.transaction(async (tx) => {
      const grant = await createDisclosureGrant(tx, {
        taskId: f.s.taskId,
        sourceChannelId: sourceId,
        ownerUserId: f.s.userId,
        destinationChannelIds: [destinationId],
        generation: 1,
        purpose: "result",
        target: { kind: "result_attempt", id: "attempt", revision: "1" },
        coveredEntities: [],
        idempotencyKey: "unfurl-grant",
      });
      const row = await persistSlackUnfurlProjection(tx, {
        accountId: f.s.accountId,
        projectId: f.s.projectId,
        taskId: f.s.taskId,
        accountIntegrationId: f.accountIntegration.id,
        bindingId: f.context.binding.id,
        sharerUserId: f.s.userId,
        sharerProviderUserId: ALICE,
        channel: CHANNEL,
        messageTs: MESSAGE_TS,
        url: f.taskUrl,
        urlHash: createHash("sha256").update(f.taskUrl).digest("hex"),
        entity: { kind: "result_attempt", id: "attempt", revision: "1" },
        lifecycleRevision: f.context.integration.lifecycleRevision,
        accessRevision: f.context.integration.accessRevision,
        bindingRevision: f.context.binding.bindingRevision,
        desired: "rich",
        rich: {
          blocks: [{ type: "section", text: { type: "mrkdwn", text: "Disclosed Result only" } }],
        },
        restricted: {
          blocks: [{ type: "section", text: { type: "mrkdwn", text: "Restricted #42" } }],
        },
        grantId: grant.id,
        grantGeneration: grant.generation,
        grantChannelId: destinationId,
        cleanup: false,
      });
      await recordDisclosureUnfurl(tx, {
        grantId: grant.id,
        generation: grant.generation,
        ref: {
          projectionId: row.id,
          channelId: destinationId,
          providerMessageId: MESSAGE_TS,
          url: f.taskUrl,
        },
      });
      return grant;
    });
    await db
      .update(taskChannels)
      .set({ status: "closed", closedAt: new Date() })
      .where(eq(taskChannels.id, destinationId));
    await db
      .update(projectIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "disconnected" })
      .where(eq(projectIntegrations.id, f.context.binding.id));
    await db.transaction((tx) =>
      revokeDisclosureGrant(tx, {
        grantId: grant.id,
        generation: grant.generation,
        ownerUserId: f.s.userId,
      }),
    );
    await runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
    expect(cardText(unfurlPayload(client.calls), f.taskUrl)).toBe("Restricted #42");
    expect(client.callsTo("chat.unfurl")).toHaveLength(1);
    expect(client.callsTo("chat.delete")).toHaveLength(0);
    expect((await db.select().from(integrationOutbox)).every((row) => row.status === "sent")).toBe(
      true,
    );
  });
  it("redacts unresolved failures and exposes Retry through a visible unfurl source channel", async () => {
    if (!pglite) throw new Error("no database");
    const f = await seedAuthorized(db, pglite, { withMainRefHere: false });
    let fail = true;
    const client = createFakeSlackClient();
    const write = client.chatUnfurl.bind(client);
    vi.spyOn(client, "chatUnfurl").mockImplementation((...args) =>
      fail ? Promise.reject(new SlackApiError("chat.unfurl", "missing_scope")) : write(...args),
    );
    registerSlackRoutingProvider(() => client);
    await processTestLinkSharedFact(
      { db, clientFactory: () => client, resolveOrigin: () => ORIGIN },
      { context: f.context, event: linkSharedEvent({ urls: [f.taskUrl] }) },
    );
    await runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
    const api = unfurlRepairCaller(db, f.s);
    const [failed] = await listLoopOperations(db, api, { taskId: f.s.taskId });
    expect(failed?.status).toBe("failed");
    expect(failed?.operationLabel).toBe("Unfurl preview");
    expect(failed?.actions.retry).toBe(false);
    expect(failed?.channelLabel).toBe("Private channel");
    expect(failed?.actions.resend).toBe(false);
    if (!failed) throw new Error("missing failure");
    const [source] = await db
      .insert(taskChannels)
      .values({
        taskId: f.s.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: randomUUID(),
        coordinates: {
          installationId: f.accountIntegration.id,
          channel: CHANNEL,
          thread_ts: THREAD_TS,
        },
        privacy: "private",
        side: true,
        ownerUserId: f.s.userId,
      })
      .returning();
    if (!source) throw new Error("missing unfurl source");
    await db
      .update(slackUnfurlProjections)
      .set({ sourceChannelId: source.id })
      .where(eq(slackUnfurlProjections.taskId, f.s.taskId));
    await writeEntityName(
      db,
      { accountIntegrationId: f.accountIntegration.id, kind: "channel", externalId: CHANNEL },
      "delivery-room",
    );
    expect((await listLoopOperations(db, api, { taskId: f.s.taskId }))[0]).toMatchObject({
      channelLabel: "#delivery-room thread",
      actions: { retry: true },
    });
    const other = ulid();
    await db.insert(users).values({ id: other, name: "Other admin", email: `${other}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: f.s.accountId,
      userId: other,
      role: "admin",
      createdAt: new Date(),
    });
    const otherApi = unfurlRepairCaller(db, { ...f.s, userId: other });
    expect(await listLoopOperations(db, otherApi, { taskId: f.s.taskId })).toEqual([]);
    for (const repair of ["retry", "checkIfSent", "resend", "dismiss"] as const)
      await expect(otherApi[repair]({ opId: failed.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Outbound operation not found",
      });
    const [cause] = await db.select().from(externalFailureCauses);
    if (!cause) throw new Error("missing unfurl cause");
    expect(cause.blockedAt).not.toBeNull();
    expect(await db.select().from(externalFailureBlockedWork)).not.toHaveLength(0);
    fail = false;
    await api.retry({ opId: failed.id });
    expect((await db.select().from(externalFailureCauses))[0]).toMatchObject({
      id: cause.id,
      episode: cause.episode + 1,
      blockedAt: null,
      firstFailedAt: null,
      failureCount: 0,
    });
    expect(await db.select().from(externalFailureBlockedWork)).toHaveLength(0);
    await runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
    expect((await listLoopOperations(db, api, { taskId: f.s.taskId }))[0]?.status).toBe("sent");
    expect(client.callsTo("chat.unfurl")).toHaveLength(1);
    expect(client.callsTo("chat.delete")).toHaveLength(0);
  });
});
function unfurlRepairCaller(db: TestDb, s: ScaffoldResult) {
  const now = new Date();
  return integrationOutboxRouter.createCaller({
    db,
    session: {
      session: {
        id: "unfurl",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400000),
        token: "unfurl",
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
  });
}

async function dmDisclosureFixture(db: TestDb) {
  const fixture = await seedSlackReviewFixture(db, { proposal: false, privateOrigin: true });
  const fake = createFakeSlackClient({
    trackPostedMessages: true,
    authTest: { user_id: fixture.slack.integration.botUserId, team_id: "T1" },
    users: { [REVIEWER_SLACK_USER]: { id: REVIEWER_SLACK_USER, team_id: "T1", name: "reviewer" } },
  });
  registerSlackRoutingProvider(() => fake);
  const f = { db, fixture, fake };
  const sourceId = f.fixture.card.channelId;
  const [source] = await f.db.select().from(taskChannels).where(eq(taskChannels.id, sourceId));
  if (!source) throw new Error("source missing");
  const runtimeId = f.fixture.slack.binding.runtimeId;
  if (!runtimeId) throw new Error("binding runtime missing");
  const revisionId = randomUUID();
  const loopId = randomUUID();
  const slackSpec: ChannelSpec = {
    provider: "slack",
    kind: "thread",
    result: true,
    triggerOrigin: false,
    destination: {
      installationId: f.fixture.slack.integration.id,
      channel: "C_SHARED",
      thread_ts: "1700000002.000001",
    },
  };
  const webhookSpec: ChannelSpec = {
    provider: "outgoing_webhook",
    kind: "http_webhook",
    result: true,
    triggerOrigin: false,
    destination: { destinationId: randomUUID() },
  };
  const callbackSpec: ChannelSpec = {
    provider: "outgoing_webhook",
    kind: "http_webhook",
    result: true,
    triggerOrigin: false,
    destination: { destinationId: randomUUID() },
  };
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
      replies: { enabled: false, message: "" },
    },
    afterClose: { mode: "stop", ttlDays: 30 },
    channels: [slackSpec, webhookSpec, callbackSpec],
    trigger: {
      provider: "slack",
      eventTypes: ["slack.dm_message"],
      connectionKey: f.fixture.slack.integration.id,
      filter: {},
      conditions: [],
      payloadSchemas: { "slack.dm_message": { type: "object" } },
    },
  };
  await f.db.insert(projectLoops).values({
    id: loopId,
    accountId: f.fixture.task.accountId,
    projectId: f.fixture.task.projectId,
    name: "Private Result share",
    action: "create",
    createdBy: f.fixture.task.userId,
  });
  await f.db.insert(projectLoopRevisions).values({
    id: revisionId,
    loopId,
    projectId: f.fixture.task.projectId,
    revisionNumber: 1,
    action: "create",
    workflowId: f.fixture.task.workflowId,
    runtimeId,
    workflowKind: "regular",
    runAsUserId: f.fixture.task.userId,
    config,
    createdBy: f.fixture.task.userId,
  });
  await f.db
    .update(tasks)
    .set({
      loopRevisionId: revisionId,
      integrationOriginChannelKey: source.logicalKey,
      automaticResultChannelKey: source.logicalKey,
    })
    .where(eq(tasks.id, f.fixture.task.taskId));
  await f.db
    .update(taskChannels)
    .set({ privacy: "private", ownerUserId: f.fixture.task.userId, loopRevisionId: revisionId })
    .where(eq(taskChannels.id, sourceId));
  const destinations = [];
  for (const spec of [slackSpec, webhookSpec, callbackSpec]) {
    const [channel] = await f.db
      .insert(taskChannels)
      .values({
        taskId: f.fixture.task.taskId,
        loopRevisionId: revisionId,
        provider: spec.provider,
        kind: spec.kind,
        logicalKey: channelLogicalKey(spec),
        coordinates: spec.destination,
        result: true,
        privacy: "public",
        status: "active",
        accessRevision: source.accessRevision,
        bindingRevision: source.bindingRevision,
      })
      .returning();
    if (!channel) throw new Error("destination missing");
    destinations.push(channel);
  }
  await bumpResultCards(f.db, f.fixture.submitted.attemptId);
  const reloadSource = async () => {
    const [card] = await f.db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, f.fixture.card.id));
    if (!card) throw new Error("source projection missing");
    Object.assign(f.fixture.card, card);
    return card;
  };
  await reloadSource();

  const context = await loadSlackBindingContext(db, {
    bindingId: fixture.slack.binding.id,
    projectId: fixture.task.projectId,
  });
  if (!context) throw new Error("binding missing");
  const accountSlug = await accountSlugOf(db, fixture.task.accountId);
  const taskUrl = `${ORIGIN}/${accountSlug}/${fixture.task.projectSlug}/${String(fixture.task.taskNumber)}`;
  const [document] = await db
    .select({ seq: documents.seq })
    .from(documents)
    .where(eq(documents.id, fixture.first.id));
  if (!document) throw new Error("document missing");
  const documentUrl = `${ORIGIN}/${accountSlug}/${fixture.task.projectSlug}/documents/doc_${String(document.seq)}`;
  const press = async (kind: "result.disclose" | "result.disclose_revoke") => {
    await reloadSource();
    const payload = {
      type: "block_actions",
      user: { id: REVIEWER_SLACK_USER },
      trigger_id: randomUUID(),
      channel: { id: "D_REVIEW" },
      message: { ts: "1700000001.000001", thread_ts: "1700000000.000001" },
      actions: [
        {
          action_id: slackCapabilityActionId(kind),
          action_ts: randomUUID(),
          value: slackCapabilityValue({
            kind,
            targetId: fixture.card.id,
            taskId: fixture.task.taskId,
            generation: fixture.card.generation,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        },
      ],
    };
    const normalized = normalizeSlackPress(fixture.slack.integration, payload);
    if (!normalized) throw new Error("press not normalized");
    const after: (() => Promise<void>)[] = [];
    await processSlackPressInline(db, fixture.slack.integration, normalized, {
      clientFactory: () => fake,
      budgetMs: 20000,
      after: (work) => {
        after.push(work);
      },
    });
    for (const work of after) await work();
  };
  const drain = async () => {
    for (let i = 0; i < 8; i++) await runCoreResultCardPass(db);
  };
  let pasteNumber = 0;
  const paste = async (urls = [taskUrl]) => {
    const messageTs = pasteNumber === 0 ? MESSAGE_TS : `${1700000100 + pasteNumber}.000001`;
    pasteNumber++;
    await processTestLinkSharedFact(
      { db, clientFactory: () => fake, resolveOrigin: () => ORIGIN },
      {
        context,
        event: linkSharedEvent({ urls, channel: "C_SHARED", user: REVIEWER_SLACK_USER, messageTs }),
      },
    );
  };
  await db
    .update(tasks)
    .set({ content: "FULL TASK BODY", title: "DM-origin task title" })
    .where(eq(tasks.id, fixture.task.taskId));
  return { ...f, source, destinations, context, taskUrl, documentUrl, press, drain, paste };
}

describe("exact-entity rich unfurl disclosure", () => {
  let db: TestDb;
  let pglite: Fixture["pglite"] | undefined;
  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    const origin = process.env.UNC_PUBLIC_URL;
    return async () => {
      vi.restoreAllMocks();
      setSlackRoutingClientFactory();
      await destroyTestDatabase(pglite);
      pglite = undefined;
      if (origin === undefined) delete process.env.UNC_PUBLIC_URL;
      else process.env.UNC_PUBLIC_URL = origin;
    };
  });
  it("keeps Result unfurls restricted when the grant has no consent snapshot", async () => {
    const f = await dmDisclosureFixture(db);
    await f.press("result.disclose");
    await f.drain();
    await db
      .update(integrationDisclosureGrants)
      .set({ consentSnapshot: null })
      .where(eq(integrationDisclosureGrants.taskId, f.fixture.task.taskId));
    await f.paste();
    await f.drain();
    const result = cardText(unfurlPayload(f.fake.calls), f.taskUrl);
    expect(result).not.toContain("Review the documents");
    expect(result).not.toContain("DM-origin task title");
  });

  it("Share grants only the frozen Result and covered exact document revision; ordinary task metadata remains project-visible", async () => {
    const f = await dmDisclosureFixture(db);
    await f.paste();
    await f.drain();
    expect(cardText(unfurlPayload(f.fake.calls), f.taskUrl)).toContain("DM-origin task title");
    expect(JSON.stringify(unfurlPayload(f.fake.calls))).not.toContain("Review the documents");
    await f.press("result.disclose");
    await f.drain();
    await f.paste();
    await f.drain();
    const result = cardText(unfurlPayload(f.fake.calls), f.taskUrl);
    expect(result).toContain("Review the documents");
    expect(result).toContain("Revision evidence · revision 3");
    expect(result).not.toContain(f.fixture.current.id);
    expect(result).not.toContain(f.fixture.current.revision.id);
    expect(result).not.toContain("FULL TASK BODY");
    await db
      .update(tasks)
      .set({ title: "LATER TASK TITLE", content: "LATER TASK BODY" })
      .where(eq(tasks.id, f.fixture.task.taskId));
    await bumpResultCards(db, f.fixture.submitted.attemptId);
    await f.drain();
    const uncoveredRevision = `${f.documentUrl}/revisions/${f.fixture.second.revision.id}`;
    const covered = `${f.documentUrl}/revisions/${f.fixture.current.revision.id}`;
    const bId = ulid();
    await insertDocumentFixtures(db, {
      id: bId,
      projectId: f.fixture.task.projectId,
      taskId: f.fixture.task.taskId,
      sourceTaskId: f.fixture.task.taskId,
      sourceTaskNumber: f.fixture.task.taskNumber,
      sourceTaskTitle: "Unrelated project task",
      seq: 90,
      title: "UNRELATED DOCUMENT B",
      body: "B",
    });
    const bUrl = f.documentUrl.replace(/doc_\d+$/, "doc_90");
    await f.paste([f.taskUrl, covered, uncoveredRevision, bUrl]);
    await f.drain();
    const all = unfurlPayload(f.fake.calls);
    expect(cardText(all, f.taskUrl)).toContain("Review the documents");
    expect(cardText(all, f.taskUrl)).not.toContain("LATER TASK");
    expect(cardText(all, covered)).toContain("Revision evidence");
    expect(cardText(all, uncoveredRevision)).toContain("Revision evidence");
    expect(cardText(all, bUrl)).toContain("UNRELATED DOCUMENT B");
    const projections = await db.select().from(slackUnfurlProjections);
    expect(projections.find((row) => row.url === covered)?.grantId).toBeTruthy();
    expect(projections.find((row) => row.url === uncoveredRevision)?.grantId).toBeNull();
    expect(projections.find((row) => row.url === bUrl)?.grantId).toBeNull();
    await f.press("result.disclose_revoke");
    await f.drain();
    expect(cardText(unfurlPayload(f.fake.calls), f.taskUrl)).not.toContain("Review the documents");
    await f.paste([f.taskUrl, covered]);
    await f.drain();
    expect(cardText(unfurlPayload(f.fake.calls), f.taskUrl)).toContain("LATER TASK TITLE");
    expect(cardText(unfurlPayload(f.fake.calls), covered)).toContain("Revision evidence");
    expect(
      f.fake
        .callsTo("chat.delete")
        .some((call) => isJsonObject(call.args) && call.args.ts === MESSAGE_TS),
    ).toBe(false);
  });
  it("a later document edit withdraws Result consent while ordinary authorized document metadata stays visible", async () => {
    const f = await dmDisclosureFixture(db);
    await f.press("result.disclose");
    await f.drain();
    await f.paste();
    await f.drain();
    const writesBeforeEdit = f.fake.callsTo("chat.unfurl").length;
    const future = await saveDocumentAsHuman(db, f.fixture.actor, {
      documentId: f.fixture.first.id,
      version: f.fixture.current.version,
      title: "LATER DOCUMENT TITLE",
      kind: "general",
      body: "Later private content",
      rationale: "A new revision after Share.",
    });
    // Result invalidation must repair the existing decoration without another paste.
    await f.drain();
    expect(f.fake.callsTo("chat.unfurl").length).toBeGreaterThan(writesBeforeEdit);
    expect(cardText(unfurlPayload(f.fake.calls), f.taskUrl)).not.toContain("Review the documents");
    const later = `${f.documentUrl}/revisions/${future.revision.id}`;
    await f.paste([f.taskUrl, f.documentUrl, later]);
    await f.drain();
    const cards = unfurlPayload(f.fake.calls);
    expect(cardText(cards, f.taskUrl)).not.toContain("Review the documents");
    expect(cardText(cards, f.documentUrl)).toContain("LATER DOCUMENT TITLE");
    expect(cardText(cards, later)).toContain("LATER DOCUMENT TITLE");
    const projections = await db.select().from(slackUnfurlProjections);
    expect(projections.find((row) => row.messageTs === MESSAGE_TS)).toMatchObject({
      desired: "restricted",
      cleanup: true,
    });
    expect(projections.filter((row) => row.messageTs !== MESSAGE_TS)).toHaveLength(3);
    expect(
      projections
        .filter((row) => row.messageTs !== MESSAGE_TS)
        .every((row) => row.grantId === null),
    ).toBe(true);
    const [grant] = await db
      .select()
      .from(integrationDisclosureGrants)
      .where(eq(integrationDisclosureGrants.taskId, f.fixture.task.taskId));
    expect(grant?.revokedAt).toBeInstanceOf(Date);
  });
  it("a held rich completion after revoke durably rearms a final restricted overwrite", async () => {
    const f = await dmDisclosureFixture(db);
    await f.press("result.disclose");
    await f.drain();
    await f.paste();
    let release: () => void = () => {
      throw new Error("release not initialized");
    };
    let entered: () => void = () => {
      throw new Error("entry not initialized");
    };
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = f.fake.chatUnfurl.bind(f.fake);
    let first = true;
    vi.spyOn(f.fake, "chatUnfurl").mockImplementation(async (...args) => {
      if (first) {
        first = false;
        entered();
        await held;
      }
      return write(...args);
    });
    const pass = runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
    await waiting;
    await f.press("result.disclose_revoke");
    await f.drain();
    release();
    await pass;
    await f.drain();
    const calls = f.fake.callsTo("chat.unfurl");
    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls.at(-2)?.args)).toContain("Review the documents");
    expect(JSON.stringify(calls.at(-1)?.args)).not.toContain("Review the documents");
    expect(
      f.fake
        .callsTo("chat.delete")
        .some((call) => isJsonObject(call.args) && call.args.ts === MESSAGE_TS),
    ).toBe(false);
  });
  it("downgrades a queued rich snapshot when its human source changes before send", async () => {
    const f = await dmDisclosureFixture(db);
    await f.press("result.disclose");
    await f.drain();
    await f.paste();
    await db
      .update(taskChannels)
      .set({ status: "closed", closedAt: new Date() })
      .where(eq(taskChannels.id, f.destinations[0]?.id ?? ""));
    await f.drain();
    expect(JSON.stringify(unfurlPayload(f.fake.calls))).not.toContain("Review the documents");
    expect(f.fake.callsTo("chat.unfurl")).toHaveLength(1);
  });
  it("revoke cleanup after route closure exposes Retry and never deletes the human message", async () => {
    const f = await dmDisclosureFixture(db);
    await f.press("result.disclose");
    await f.drain();
    await f.paste();
    await f.drain();
    await f.press("result.disclose_revoke");
    await db
      .update(taskChannels)
      .set({ status: "closed", closedAt: new Date() })
      .where(eq(taskChannels.id, f.destinations[0]?.id ?? ""));
    await db
      .update(projectIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "disconnected" })
      .where(eq(projectIntegrations.id, f.fixture.slack.binding.id));
    let fail = true;
    const write = f.fake.chatUnfurl.bind(f.fake);
    vi.spyOn(f.fake, "chatUnfurl").mockImplementation((...args) =>
      fail ? Promise.reject(new SlackApiError("chat.unfurl", "missing_scope")) : write(...args),
    );
    await f.drain();
    const api = unfurlRepairCaller(db, f.fixture.task);
    const failed = (await listLoopOperations(db, api, { taskId: f.fixture.task.taskId })).find(
      (op) => op.op === "unfurl" && op.status === "failed",
    );
    expect(failed?.operationLabel).toBe("Unfurl preview");
    expect(failed?.actions.retry).toBe(true);
    if (!failed) throw new Error("cleanup failure missing");
    fail = false;
    await api.retry({ opId: failed.id });
    await f.drain();
    expect(JSON.stringify(f.fake.callsTo("chat.unfurl").at(-1)?.args)).not.toContain(
      "Review the documents",
    );
    expect(
      f.fake
        .callsTo("chat.delete")
        .some((call) => isJsonObject(call.args) && call.args.ts === MESSAGE_TS),
    ).toBe(false);
  });
  it("an obsolete authorization failure cannot downgrade a newer frozen projection", async () => {
    const f = await dmDisclosureFixture(db);
    await f.press("result.disclose");
    await f.drain();
    await f.paste();
    const [old] = await db.select().from(slackUnfurlProjections);
    if (!old) throw new Error("projection missing");
    await db.transaction((tx) =>
      persistSlackUnfurlProjection(tx, {
        accountId: old.accountId,
        accountIntegrationId: old.accountIntegrationId,
        projectId: old.projectId,
        taskId: old.taskId,
        bindingId: old.bindingId,
        bindingRevision: old.bindingRevision,
        lifecycleRevision: old.lifecycleRevision,
        accessRevision: old.accessRevision,
        sharerUserId: old.sharerUserId,
        sharerProviderUserId: old.sharerProviderUserId,
        sourceChannelId: old.sourceChannelId,
        sourceFingerprint: old.sourceFingerprint,
        grantChannelId: old.grantChannelId,
        entity: old.entity,
        channel: old.channel,
        messageTs: old.messageTs,
        url: old.url,
        urlHash: old.urlHash,
        desired: old.desired,
        rich: old.rich,
        restricted: old.restricted,
        grantId: old.grantId,
        grantGeneration: old.grantGeneration,
        cleanup: old.cleanup,
      }),
    );
    await restrictSlackUnfurlProjection(db, old.id, old.generation);
    const [current] = await db
      .select()
      .from(slackUnfurlProjections)
      .where(eq(slackUnfurlProjections.id, old.id));
    expect(current?.generation).toBe(old.generation + 1);
    expect(current?.desired).toBe("rich");
    await f.drain();
    expect(cardText(unfurlPayload(f.fake.calls), f.taskUrl)).toContain("Review the documents");
  });
  it("an ambiguous obsolete write schedules immediate repair and a delayed newest-state demand", async () => {
    const f = await dmDisclosureFixture(db);
    await f.press("result.disclose");
    await f.drain();
    await f.paste();
    await f.drain();
    const [row] = await db.select().from(slackUnfurlProjections);
    if (!row) throw new Error("projection missing");
    await f.press("result.disclose_revoke");
    await settleSlackUnfurlWrite(db, row.id, row.generation, false, new Date(Date.now() + 60000));
    const operations = await db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.op, "unfurl"));
    const converge = operations.find((op) => op.idempotencyKey.endsWith(":converge"));
    expect(converge).toBeDefined();
    await f.drain();
    expect(cardText(unfurlPayload(f.fake.calls), f.taskUrl)).not.toContain("Review the documents");
    // A second obsolete completion can advance the projection again without
    // dropping the delayed overwrite for the earlier ambiguous remote call.
    await settleSlackUnfurlWrite(db, row.id, row.generation, true);
    await f.drain();
    if (!converge) throw new Error("repair demand missing");
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0) })
      .where(eq(integrationOutbox.id, converge.id));
    const before = f.fake.callsTo("chat.unfurl").length;
    await f.drain();
    expect(f.fake.callsTo("chat.unfurl").length).toBeGreaterThan(before);
    expect(JSON.stringify(f.fake.callsTo("chat.unfurl").at(-1)?.args)).not.toContain(
      "Review the documents",
    );
  });
});

it("accepts admitted tenant task URLs without recognizing userinfo or global paths as entities", () => {
  const origin = "https://unc.test";
  try {
    vi.stubEnv("UNC_PUBLIC_URL", origin);
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
    expect(parseUncUrl("https://acme.unc.test/web/7?view=result", origin)).toEqual({
      kind: "task",
      accountSlug: "acme",
      projectSlug: "web",
      taskNumber: 7,
    });
    for (const url of [
      "https://user@acme.unc.test/web/7",
      "https://user:password@unc.test/acme/web/7",
      "https://acme.unc.test/login/web/7",
      "https://42-playwright.unc.test/web/7",
    ]) {
      expect(parseUncUrl(url, origin)).toBeNull();
    }
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "false");
    expect(parseUncUrl("https://acme.unc.test/web/7", origin)).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});
