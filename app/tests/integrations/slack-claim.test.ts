import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  accounts,
  externalIdentities,
  externalIdentityClaims,
  members,
  slackInstallationSecrets,
  users,
} from "@/server/db/schema";
import {
  CLAIM_DELIVERY_LEASE_MS,
  describeClaim,
  issueAdminClaimToken,
  redeemClaim,
  expireSlackIdentityClaims,
} from "@/server/integrations/slack/claim";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import {
  createSlackClient,
  flattenSlackBindingContext,
  SlackApiError,
  type IntegrationRow,
  type SlackUser,
} from "@/server/integrations/slack/client";
import {
  SLACK_CLIENT_DEFAULT_MAX_RETRIES,
  SLACK_CLIENT_MAX_RETRY_AFTER_MS,
} from "@/server/integrations/slack/client-policy";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createFakeSlackClient, type FakeSlackClient } from "../helpers/fake-slack";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackIntegration } from "../helpers/slack";

const CLAIM_EMAIL = "newcomer@corp.example";
const CLAIM_ORIGIN = "https://unc.example";
const originalOrigin = process.env.UNC_PUBLIC_URL;

beforeEach(() => {
  process.env.UNC_PUBLIC_URL = CLAIM_ORIGIN;
});

afterAll(() => {
  if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
  else process.env.UNC_PUBLIC_URL = originalOrigin;
});

function slackMember(overrides: Partial<SlackUser> = {}): SlackUser {
  return {
    id: "U1",
    team_id: "T1",
    name: "newcomer",
    profile: { display_name: "newcomer", email: CLAIM_EMAIL },
    ...overrides,
  };
}

function slackMethod(input: string | URL | Request): string {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return new URL(href).pathname.split("/").at(-1) ?? "";
}

async function hold(db: TestDb, integration: IntegrationRow, channel = "C1") {
  const { integrationInbox, integrationInboxDeliveries, integrationReceipts } =
    await import("@/server/db/schema");
  const occurrenceId = ulid();
  const scope = {
    accountId: integration.accountId,
    provider: "slack",
    connectionKey: integration.accountIntegrationId,
    occurrenceId,
    payloadHash: "0".repeat(64),
  };
  const [receipt] = await db.insert(integrationReceipts).values(scope).returning();
  if (!receipt) throw new Error("receipt missing");
  const actor = { providerUserId: "U1", isBot: false, machine: false };
  const [inbox] = await db
    .insert(integrationInbox)
    .values({
      ...scope,
      eventClass: "fresh",
      eventType: "slack.mention",
      actor,
      envelope: {
        provider: "slack",
        type: "slack.mention",
        actor,
        subject: { channel },
        receivedAt: new Date().toISOString(),
      },
      conversationKey: `${channel}:1`,
      payload: {},
      receivedAt: new Date(),
      accessTarget: { kind: "slack_installation", frozen: {} },
    })
    .returning();
  if (!inbox) throw new Error("inbox missing");
  const expiresAt = new Date(Date.now() + 86_400_000);
  const [delivery] = await db
    .insert(integrationInboxDeliveries)
    .values({
      inboxId: inbox.id,
      accountId: integration.accountId,
      receiptId: receipt.id,
      status: "awaiting_identity",
      identityHoldActive: true,
      identityKey: `${integration.accountIntegrationId}:U1:${channel}`,
      identityExpiresAt: expiresAt,
    })
    .returning();
  if (!delivery) throw new Error("delivery missing");
  const witness = {
    installationId: integration.accountIntegrationId,
    accountId: integration.accountId,
    lifecycleRevision: integration.lifecycleRevision,
    accessRevision: integration.accessRevision,
    workspaceId: "T1",
    providerUserId: "U1",
    channelId: channel,
    member: true,
    user: slackMember(),
    authTest: { user_id: "U_BOT", team_id: "T1" },
  };
  const { armIdentityPending, resolveHoldClaimLink } =
    await import("@/server/integrations/slack/claim");
  const { slackPermissionWitnessSchema } =
    await import("@/server/integrations/slack/witness-schema");
  const arm = (user: SlackUser = slackMember()) =>
    db.transaction((tx) =>
      armIdentityPending(tx, {
        inbox,
        delivery,
        holdId: delivery.id,
        generation: 0,
        expiresAt,
        witness: slackPermissionWitnessSchema.parse({ ...witness, user }),
      }),
    );
  return { delivery, inbox, arm, link: () => resolveHoldClaimLink(db, delivery.id) };
}

/** Issue a claim and pull the raw token out of the DM (the only place it exists). */
async function issueAdminAndExtractToken(
  db: TestDb,
  integration: IntegrationRow,
  client: FakeSlackClient,
  slackUser: SlackUser = slackMember(),
): Promise<string> {
  const result = await issueAdminClaimToken(db, {
    integration,
    slackUser,
    authTest: { user_id: "U_BOT", team_id: "T1" },
    client,
  });
  expect(result.status).toBe("sent");
  const dm = client.callsTo("chat.postMessage").at(-1);
  const text = JSON.stringify(dm?.args ?? "");
  const match = /\/claim\/([A-Za-z0-9_-]+)/.exec(text);
  if (!match?.[1]) throw new Error(`no claim token in DM: ${text}`);
  return match[1];
}

async function issueAndExtractToken(db: TestDb, integration: IntegrationRow): Promise<string> {
  const request = await hold(db, integration, ulid());
  await request.arm();
  const link = await request.link();
  if (link.kind !== "claim") throw new Error("identity hold produced no claim link");
  const token = new URL(link.url).pathname.split("/").at(-1);
  if (!token) throw new Error("identity hold link has no token");
  return token;
}

/** A user who exists in unc but is NOT a member of the bound account. */
async function seedOutsideUser(db: TestDb, email: string): Promise<string> {
  const userId = ulid();
  await db.insert(users).values({ id: userId, name: `u${userId.slice(0, 6)}`, email });
  return userId;
}

async function seedForClaim(db: TestDb): Promise<{
  s: ScaffoldResult;
  integration: IntegrationRow;
  client: FakeSlackClient;
}> {
  const s = await scaffoldTask(db, { withWorker: false });
  const { binding } = await seedSlackIntegration(db, s);
  const context = await loadSlackBindingContext(db, {
    bindingId: binding.id,
    projectId: s.projectId,
  });
  if (!context) throw new Error("fixture: Slack binding context not found");
  const client = createFakeSlackClient({ users: { U1: slackMember() } });
  return { s, integration: flattenSlackBindingContext(context), client };
}

/* eslint-disable @typescript-eslint/no-restricted-types, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/unbound-method, @typescript-eslint/no-unnecessary-type-assertion -- Deliberately transparent proxy around Drizzle's overloaded, thenable query builder; the production-facing value is cast back to AppDb at the boundary. */
type UnknownFunction = (...args: unknown[]) => unknown;

/** Run a deterministic hook after a claim SELECT has observed its rows. */
function afterClaimRead(db: TestDb, hook: () => Promise<void>): AppDb {
  const wrapQuery = (query: object): object =>
    new Proxy(query, {
      get(target, property) {
        const member = Reflect.get(target, property);
        if (property === "then" && typeof member === "function") {
          return (onFulfilled: UnknownFunction, onRejected: UnknownFunction) =>
            Reflect.apply(member as UnknownFunction, target, [
              async (value: unknown) => {
                await hook();
                return onFulfilled(value);
              },
              onRejected,
            ]);
        }
        if (typeof member !== "function") return member;
        return (...args: unknown[]) => {
          const result = Reflect.apply(member as UnknownFunction, target, args);
          return typeof result === "object" && result !== null ? wrapQuery(result) : result;
        };
      },
    });

  const originalSelect = db.select as unknown as UnknownFunction;
  return new Proxy(db, {
    get(target, property) {
      if (property !== "select") {
        const member = Reflect.get(target, property);
        return typeof member === "function" ? member.bind(target) : member;
      }
      return (...args: unknown[]) => {
        const selectBuilder = Reflect.apply(originalSelect, target, args) as object;
        return new Proxy(selectBuilder, {
          get(builder, builderProperty) {
            const member = Reflect.get(builder, builderProperty);
            if (builderProperty !== "from" || typeof member !== "function") {
              return typeof member === "function" ? member.bind(builder) : member;
            }
            return (...fromArgs: unknown[]) => {
              const query = Reflect.apply(member as UnknownFunction, builder, fromArgs);
              return fromArgs[0] === externalIdentityClaims && typeof query === "object" && query
                ? wrapQuery(query)
                : query;
            };
          },
        });
      };
    },
  }) as AppDb;
}
/* eslint-enable @typescript-eslint/no-restricted-types, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/unbound-method, @typescript-eslint/no-unnecessary-type-assertion */

describe("self-serve claim", () => {
  it("refuses before claim DB work or DM delivery when no public origin is usable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const dbThatMustNotBeTouched = new Proxy({} as AppDb, {
        get() {
          throw new Error("claim database was touched");
        },
      });

      for (const origin of [
        undefined,
        "",
        "not-a-url",
        "ftp://public.example",
        "https://user@public.example",
        "https://public.example/path?query=1#fragment",
        "http://localhost:3000",
        "http://api.localhost.:3000",
        "http://127.255.255.255:3000",
        "http://[::ffff:127.0.0.1]:3000",
        "http://[::]:3000",
      ]) {
        if (origin === undefined) delete process.env.UNC_PUBLIC_URL;
        else process.env.UNC_PUBLIC_URL = origin;
        await expect(
          issueAdminClaimToken(dbThatMustNotBeTouched, {
            integration,
            slackUser: slackMember(),
            authTest: { user_id: "U_BOT", team_id: "T1" },
            client,
          }),
        ).resolves.toEqual({ status: "unavailable", reason: "no_public_origin" });
      }
      expect(client.callsTo("conversations.open")).toHaveLength(0);
      expect(client.callsTo("chat.postMessage")).toHaveLength(0);
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sends exactly one canonical absolute public claim URL containing the issued token", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const token = await issueAdminAndExtractToken(db, integration, client);
      const [post] = client.callsTo("chat.postMessage");
      const body = JSON.stringify(post?.args ?? "");
      const urls = body.match(/https?:\/\/[^\s"\\]+/g) ?? [];

      expect(urls).toHaveLength(1);
      const claimUrl = new URL(urls[0] ?? "invalid:");
      expect(claimUrl.origin).toBe(CLAIM_ORIGIN);
      expect(claimUrl.pathname).toBe(`/claim/${token}`);
      expect(claimUrl.search).toBe("");
      expect(claimUrl.hash).toBe("");
      expect(claimUrl.hostname).not.toMatch(/^(?:localhost|127(?:\.|$)|\[?::1\]?$)/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Claim links target the configured external deployment origin.
   */
  it("builds the link on the external deployment origin", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);

      const result = await issueAdminClaimToken(db, {
        integration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client,
      });

      expect(result.status).toBe("sent");
      const text = JSON.stringify(client.callsTo("chat.postMessage").at(-1)?.args);
      expect(text).toContain(`${CLAIM_ORIGIN}/claim/`);
      expect(text).not.toContain("localhost");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Refused before the row is written: an unreachable minted claim would
   * suppress every later retry as claim_pending for the full TTL.
   */
  it("refuses rather than DMing a link on an unreachable origin", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      process.env.UNC_PUBLIC_URL = "http://localhost:3000";

      const result = await issueAdminClaimToken(db, {
        integration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client,
      });

      expect(result).toEqual({ status: "unavailable", reason: "no_public_origin" });
      expect(client.callsTo("chat.postMessage")).toHaveLength(0);
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
    } finally {
      process.env.UNC_PUBLIC_URL = CLAIM_ORIGIN;
      await destroyTestDatabase(pglite);
    }
  });

  it("returns every eligibility and missing-email refusal before claim mutation or DM", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration } = await seedForClaim(db);
      const dbThatMustNotBeTouched = new Proxy({} as AppDb, {
        get() {
          throw new Error("claim database was touched");
        },
      });
      const cases: {
        user: SlackUser;
        reason: "bot" | "deleted" | "guest" | "external_workspace" | "no_email";
      }[] = [
        { user: slackMember({ is_bot: true }), reason: "bot" },
        { user: slackMember({ deleted: true }), reason: "deleted" },
        { user: slackMember({ is_restricted: true }), reason: "guest" },
        { user: slackMember({ team_id: "T_OTHER" }), reason: "external_workspace" },
        { user: slackMember({ profile: { display_name: "no-email" } }), reason: "no_email" },
      ];

      for (const testCase of cases) {
        const client = createFakeSlackClient();
        await expect(
          issueAdminClaimToken(dbThatMustNotBeTouched, {
            integration,
            slackUser: testCase.user,
            authTest: { user_id: "U_BOT", team_id: "T1" },
            client,
          }),
        ).resolves.toEqual({ status: "unavailable", reason: testCase.reason });
        expect(client.calls, testCase.reason).toHaveLength(0);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("binds a person with NO unc account and joins them at role `member`", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, integration, client } = await seedForClaim(db);
      const token = await issueAndExtractToken(db, integration);

      // The signup route creates the user from the CLAIM's email; here we stand
      // in for that step, then redeem exactly as the route does.
      const newUserId = await seedOutsideUser(db, CLAIM_EMAIL);

      const result = await redeemClaim(db, {
        token,
        userId: newUserId,
        userEmail: CLAIM_EMAIL,
        slackClient: () => client,
      });

      expect(result.membershipGranted).toBe(true);
      const [membership] = await db
        .select()
        .from(members)
        .where(eq(members.userId, newUserId))
        .limit(1);
      expect(membership?.organizationId).toBe(s.accountId);
      // Lowest role, always — a claim never confers admin.
      expect(membership?.role).toBe("member");

      const [identity] = await db
        .select()
        .from(externalIdentities)
        .where(eq(externalIdentities.userId, newUserId))
        .limit(1);
      expect(identity?.provenance).toBe("self_serve_claim");
      expect(identity?.externalUserId).toBe("U1");
      expect(identity?.membershipGrantedAt).not.toBeNull();

      // The Slack email is not retained past the claim's purpose.
      const [claim] = await db.select().from(externalIdentityClaims).limit(1);
      expect(claim?.email).toBeNull();
      expect(claim?.consumedByUserId).toBe(newUserId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never elevates an existing member and records no membership-grant provenance", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, integration, client } = await seedForClaim(db);
      const token = await issueAndExtractToken(db, integration);
      await db.update(users).set({ email: CLAIM_EMAIL }).where(eq(users.id, s.userId));

      const result = await redeemClaim(db, {
        token,
        userId: s.userId,
        userEmail: CLAIM_EMAIL,
        slackClient: () => client,
      });

      expect(result.membershipGranted).toBe(false);
      const [membership] = await db
        .select()
        .from(members)
        .where(eq(members.userId, s.userId))
        .limit(1);
      expect(membership?.role).toBe("admin");
      const [identity] = await db.select().from(externalIdentities).limit(1);
      expect(identity).toMatchObject({
        provenance: "self_serve_claim",
        mappedByUserId: s.userId,
        membershipGrantedAt: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("is single-use", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const token = await issueAndExtractToken(db, integration);
      const userId = await seedOutsideUser(db, CLAIM_EMAIL);

      await redeemClaim(db, { token, userId, userEmail: CLAIM_EMAIL, slackClient: () => client });
      await expect(
        redeemClaim(db, { token, userId, userEmail: CLAIM_EMAIL, slackClient: () => client }),
      ).rejects.toThrow(/^This sign-up link was (already used on |used or expired while)/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Read-then-write would let two concurrent redeems both pass the "not
   * consumed" check. Consumption is a compare-and-set inside the same
   * transaction as the writes, so exactly one wins.
   */
  it("survives two concurrent redeems", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const token = await issueAndExtractToken(db, integration);
      const userId = await seedOutsideUser(db, CLAIM_EMAIL);

      const results = await Promise.allSettled([
        redeemClaim(db, { token, userId, userEmail: CLAIM_EMAIL, slackClient: () => client }),
        redeemClaim(db, { token, userId, userEmail: CLAIM_EMAIL, slackClient: () => client }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await db.select().from(externalIdentities)).toHaveLength(1);

      // The loser must be refused BY THE CLAIM, not incidentally by the
      // identity unique index — otherwise dropping the compare-and-set would
      // still pass this test while letting a claim be consumed twice.
      const rejected = results.find((r) => r.status === "rejected");
      const reason: Error | null =
        rejected?.status === "rejected" && rejected.reason instanceof Error
          ? rejected.reason
          : null;
      expect(reason).toBeInstanceOf(TRPCError);
      expect(reason?.message).toMatch(
        /^This sign-up link was (already used on |used or expired while)/,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Without email binding, a forwarded claim URL hands ANY signed-in unc user
   * membership of a stranger's account — and permanently mis-attributes the
   * Slack person's traffic to them.
   */
  it("refuses a session whose email differs from the claim's", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const token = await issueAndExtractToken(db, integration);
      const passerby = await seedOutsideUser(db, "passerby@elsewhere.example");

      await expect(
        redeemClaim(db, {
          token,
          userId: passerby,
          userEmail: "passerby@elsewhere.example",
          slackClient: () => client,
        }),
      ).rejects.toThrow(
        "This sign-up link is for a different email address than passerby@elsewhere.example",
      );
      expect(await db.select().from(members).where(eq(members.userId, passerby))).toHaveLength(0);
      // Refusal must not burn the claim — the rightful owner can still use it.
      const [claim] = await db.select().from(externalIdentityClaims).limit(1);
      expect(claim?.consumedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an expired claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const token = await issueAndExtractToken(db, integration);
      const userId = await seedOutsideUser(db, CLAIM_EMAIL);
      await db.update(externalIdentityClaims).set({ expiresAt: new Date(Date.now() - 1000) });

      await expect(
        redeemClaim(db, { token, userId, userEmail: CLAIM_EMAIL, slackClient: () => client }),
      ).rejects.toThrow(/^This sign-up link expired on /);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses when self-serve was switched off after issue", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const token = await issueAndExtractToken(db, integration);
      const userId = await seedOutsideUser(db, CLAIM_EMAIL);
      const accountIntegrationId = integration.accountIntegrationId;
      if (!accountIntegrationId) throw new Error("account integration not found");
      await db
        .update(slackInstallationSecrets)
        .set({ selfServeClaimEnabled: false })
        .where(eq(slackInstallationSecrets.accountIntegrationId, accountIntegrationId));

      expect(await describeClaim(db, token)).toEqual({ state: "disabled" });
      await expect(
        redeemClaim(db, { token, userId, userEmail: CLAIM_EMAIL, slackClient: () => client }),
      ).rejects.toThrow(/^Self-serve sign-up is off for this Slack workspace/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Eligibility is re-checked against a FRESH `users.info` at redeem time —
   * guest status and deactivation change between the DM and the click.
   */
  it("refuses when the Slack user became a guest after the link was sent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const token = await issueAndExtractToken(db, integration);
      const userId = await seedOutsideUser(db, CLAIM_EMAIL);
      client.setUser(slackMember({ is_ultra_restricted: true }));

      await expect(
        redeemClaim(db, { token, userId, userEmail: CLAIM_EMAIL, slackClient: () => client }),
      ).rejects.toThrow("This Slack account is a guest in the workspace");
      expect(await db.select().from(externalIdentities)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Slack unfurls links from its own servers. If merely LOADING the landing
   * page consumed the claim, every link would be burned by the preview before
   * the human clicked it.
   */
  it("describeClaim (the page's read) never consumes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration } = await seedForClaim(db);
      const token = await issueAndExtractToken(db, integration);

      const first = await describeClaim(db, token);
      const second = await describeClaim(db, token);
      expect(first.state).toBe("open");
      expect(second.state).toBe("open");
      const [claim] = await db.select().from(externalIdentityClaims).limit(1);
      expect(claim?.consumedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The reason the open-claim DELETE carries an expiry predicate: without it,
   * two concurrent inbound messages delete each other's fresh claim and the
   * first DM's link is dead before its reader clicks it.
   */
  it("does not invalidate a live claim when a second issue attempt races it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const token = await issueAndExtractToken(db, integration);

      const second = await issueAndExtractToken(db, integration);
      expect(second).toBe(token);
      const [claim, ...extra] = await db.select().from(externalIdentityClaims);
      expect(claim?.adminIssued).toBe(false);
      expect(extra).toEqual([]);

      // The first link still works.
      const userId = await seedOutsideUser(db, CLAIM_EMAIL);
      await expect(
        redeemClaim(db, { token, userId, userEmail: CLAIM_EMAIL, slackClient: () => client }),
      ).resolves.toMatchObject({ membershipGranted: true });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replaces an EXPIRED claim rather than short-circuiting forever", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      await issueAndExtractToken(db, integration);
      await db.update(externalIdentityClaims).set({ expiresAt: new Date(Date.now() - 1000) });

      const token = await issueAndExtractToken(db, integration);
      const userId = await seedOutsideUser(db, CLAIM_EMAIL);
      await expect(
        redeemClaim(db, { token, userId, userEmail: CLAIM_EMAIL, slackClient: () => client }),
      ).resolves.toMatchObject({ membershipGranted: true });
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * A committed claim whose DM never arrived is worse than no claim: every later
   * message short-circuits on "a link is already on its way" for 24 hours.
   */
  it("rolls the claim back when the DM cannot be delivered", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      client.chatPostMessage = () =>
        Promise.reject(new SlackApiError("chat.postMessage", "cannot_dm_bot"));

      const result = await issueAdminClaimToken(db, {
        integration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client,
      });

      expect(result).toEqual({ status: "unavailable", reason: "dm_failed" });
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admin issuance bypasses only the self-serve toggle and persists its provenance", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const adminIntegration = { ...integration, selfServeClaimEnabled: false };
      await db
        .update(slackInstallationSecrets)
        .set({ selfServeClaimEnabled: false })
        .where(eq(slackInstallationSecrets.accountIntegrationId, integration.accountIntegrationId));

      const request = await hold(db, integration);
      await expect(request.arm()).resolves.toEqual({ expiresAt: null });
      await expect(request.link()).resolves.toEqual({ kind: "admin_help" });
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
      expect(client.calls).toHaveLength(0);

      const issued = await issueAdminClaimToken(db, {
        integration: adminIntegration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client,
      });
      expect(issued).toEqual({ status: "sent", mode: "new" });
      const token = /\/claim\/([A-Za-z0-9_-]+)/.exec(
        JSON.stringify(client.callsTo("chat.postMessage").at(-1)?.args ?? ""),
      )?.[1];
      if (!token) throw new Error("admin claim token missing from DM");

      const [row] = await db.select().from(externalIdentityClaims).limit(1);
      expect(row?.adminIssued).toBe(true);
      expect(row?.deliveryPendingAt).toBeNull();
      expect((await describeClaim(db, token)).state).toBe("open");

      const userId = await seedOutsideUser(db, CLAIM_EMAIL);
      await expect(
        redeemClaim(db, {
          token,
          userId,
          userEmail: CLAIM_EMAIL,
          slackClient: () => client,
        }),
      ).resolves.toMatchObject({ membershipGranted: true });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks the workspace identity immediately before a no-incumbent insert", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, integration, client } = await seedForClaim(db);
      await db.insert(externalIdentities).values({
        id: ulid(),
        accountId: integration.accountId,
        provider: integration.provider,
        externalWorkspaceId: integration.externalWorkspaceId,
        externalUserId: "U1",
        userId: s.userId,
        provenance: "admin_mapping",
        mappedByUserId: s.userId,
      });

      await expect(
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client,
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "already_bound" });
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
      expect(client.callsTo("conversations.open")).toHaveLength(0);
      expect(client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admin resend rotates one live row and keeps the old token invalid", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const issue = () =>
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client,
        });

      expect(await issue()).toEqual({ status: "sent", mode: "new" });
      const firstToken = /\/claim\/([A-Za-z0-9_-]+)/.exec(
        JSON.stringify(client.callsTo("chat.postMessage").at(-1)?.args ?? ""),
      )?.[1];
      expect(await issue()).toEqual({ status: "sent", mode: "resent" });
      const secondToken = /\/claim\/([A-Za-z0-9_-]+)/.exec(
        JSON.stringify(client.callsTo("chat.postMessage").at(-1)?.args ?? ""),
      )?.[1];
      if (!firstToken || !secondToken) throw new Error("claim token missing from DM");

      expect(await db.select().from(externalIdentityClaims)).toHaveLength(1);
      expect((await describeClaim(db, firstToken)).state).toBe("invalid");
      expect((await describeClaim(db, secondToken)).state).toBe("open");
      const [claim] = await db.select().from(externalIdentityClaims).limit(1);
      expect(claim?.deliveryPendingAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports an expired incumbent replacement as a newly sent claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      await issueAdminClaimToken(db, {
        integration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client,
      });
      await db.update(externalIdentityClaims).set({ expiresAt: new Date(Date.now() - 1) });

      await expect(
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client,
        }),
      ).resolves.toEqual({ status: "sent", mode: "new" });
      expect(client.callsTo("chat.postMessage")).toHaveLength(2);
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lets exactly one competing admin resend win the incumbent CAS", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      await issueAdminClaimToken(db, {
        integration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client,
      });

      let observed = 0;
      let release: (() => void) | undefined;
      const bothObserved = new Promise<void>((resolve) => {
        release = resolve;
      });
      const racingDb = afterClaimRead(db, async () => {
        observed += 1;
        if (observed === 2) release?.();
        await bothObserved;
      });
      const send = () =>
        issueAdminClaimToken(racingDb, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client,
        });

      const results = await Promise.all([send(), send()]);
      expect(results).toEqual(
        expect.arrayContaining([{ status: "sent", mode: "resent" }, { status: "pending" }]),
      );
      expect(client.callsTo("chat.postMessage")).toHaveLength(2);
      const rows = await db.select().from(externalIdentityClaims);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.consumedAt).toBeNull();
      expect(rows[0]?.expiresAt.getTime()).toBeGreaterThan(Date.now());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds a fresh delivery lease across a staggered admin resend", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const oldToken = await issueAdminAndExtractToken(db, integration, client);
      client.calls.length = 0;

      let entered: (() => void) | undefined;
      const deliveryReserved = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release: (() => void) | undefined;
      const mayPost = new Promise<void>((resolve) => {
        release = resolve;
      });
      const postMessage = client.chatPostMessage.bind(client);
      client.chatPostMessage = async (opts) => {
        entered?.();
        await mayPost;
        return postMessage(opts);
      };
      const send = () =>
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client,
        });

      const first = send();
      await deliveryReserved;
      await expect(send()).resolves.toEqual({ status: "pending" });
      expect(client.callsTo("chat.postMessage")).toHaveLength(0);

      release?.();
      await expect(first).resolves.toEqual({ status: "sent", mode: "resent" });
      expect(client.callsTo("chat.postMessage")).toHaveLength(1);
      const replacementToken = /\/claim\/([A-Za-z0-9_-]+)/.exec(
        JSON.stringify(client.callsTo("chat.postMessage").at(-1)?.args ?? ""),
      )?.[1];
      if (!replacementToken) throw new Error("replacement token missing from DM");
      expect((await describeClaim(db, oldToken)).state).toBe("invalid");
      expect((await describeClaim(db, replacementToken)).state).toBe("open");
      const [claim] = await db.select().from(externalIdentityClaims).limit(1);
      expect(claim?.deliveryPendingAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a claim pending across the production open and post retry windows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration } = await seedForClaim(db);
      let nowMs = new Date("2026-08-10T00:00:00.000Z").getTime();
      let openAttempts = 0;
      let postAttempts = 0;
      let successfulPosts = 0;
      const postBodies: string[] = [];
      let retryWindowReached: (() => void) | undefined;
      const atRetryWindow = new Promise<void>((resolve) => {
        retryWindowReached = resolve;
      });
      let releaseRetry: (() => void) | undefined;
      const mayRetry = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      let sleeps = 0;
      const client = createSlackClient({
        token: "secret",
        fetchImpl: (input, init) => {
          const method = slackMethod(input);
          if (method === "conversations.open") {
            openAttempts += 1;
            return Promise.resolve(
              openAttempts <= SLACK_CLIENT_DEFAULT_MAX_RETRIES
                ? new Response("{}", {
                    status: 429,
                    headers: {
                      "retry-after": String(SLACK_CLIENT_MAX_RETRY_AFTER_MS / 1000),
                      "content-type": "application/json",
                    },
                  })
                : new Response(JSON.stringify({ ok: true, channel: { id: "D-U1" } }), {
                    headers: { "content-type": "application/json" },
                  }),
            );
          }
          if (method !== "chat.postMessage") throw new Error(`unexpected Slack method ${method}`);
          postAttempts += 1;
          if (typeof init?.body === "string") postBodies.push(init.body);
          if (postAttempts <= SLACK_CLIENT_DEFAULT_MAX_RETRIES) {
            return Promise.resolve(
              new Response("{}", {
                status: 429,
                headers: {
                  "retry-after": String(SLACK_CLIENT_MAX_RETRY_AFTER_MS / 1000),
                  "content-type": "application/json",
                },
              }),
            );
          }
          successfulPosts += 1;
          return Promise.resolve(
            new Response(JSON.stringify({ ok: true, ts: "1.2" }), {
              headers: { "content-type": "application/json" },
            }),
          );
        },
        sleep: async (ms) => {
          nowMs += ms;
          sleeps += 1;
          if (sleeps === SLACK_CLIENT_DEFAULT_MAX_RETRIES * 2) {
            retryWindowReached?.();
            await mayRetry;
          }
        },
      });
      const now = () => new Date(nowMs);
      const first = issueAdminClaimToken(db, {
        integration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client,
        now,
      });

      await atRetryWindow;
      expect(nowMs - new Date("2026-08-10T00:00:00.000Z").getTime()).toBeGreaterThan(5 * 60 * 1000);
      const competitor = createFakeSlackClient();
      await expect(
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client: competitor,
          now,
        }),
      ).resolves.toEqual({ status: "pending" });
      expect(competitor.callsTo("chat.postMessage")).toHaveLength(0);

      releaseRetry?.();
      await expect(first).resolves.toEqual({ status: "sent", mode: "new" });
      expect(openAttempts).toBe(SLACK_CLIENT_DEFAULT_MAX_RETRIES + 1);
      expect(postAttempts).toBe(SLACK_CLIENT_DEFAULT_MAX_RETRIES + 1);
      expect(successfulPosts).toBe(1);
      const postedTokens = new Set(
        postBodies.map(
          (body) =>
            /\/claim\/([A-Za-z0-9_-]+)/.exec(new URLSearchParams(body).get("text") ?? "")?.[1],
        ),
      );
      expect(postedTokens.size).toBe(1);
      const [token] = postedTokens;
      if (!token) throw new Error("claim token missing from retried DM");
      expect((await describeClaim(db, token, now())).state).toBe("open");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fences a stale sender before its later chat.postMessage retry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration } = await seedForClaim(db);
      let nowMs = new Date("2026-08-10T00:00:00.000Z").getTime();
      let postAttempts = 0;
      let firstAttemptDone: (() => void) | undefined;
      const atRetrySleep = new Promise<void>((resolve) => {
        firstAttemptDone = resolve;
      });
      let releaseRetry: (() => void) | undefined;
      const mayRetry = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      const firstClient = createSlackClient({
        token: "secret",
        maxRetries: 1,
        fetchImpl: (input) => {
          const method = slackMethod(input);
          if (method === "conversations.open") {
            return Promise.resolve(
              new Response(JSON.stringify({ ok: true, channel: { id: "D-U1" } }), {
                headers: { "content-type": "application/json" },
              }),
            );
          }
          postAttempts += 1;
          return Promise.resolve(
            postAttempts === 1
              ? new Response("{}", {
                  status: 429,
                  headers: { "retry-after": "0", "content-type": "application/json" },
                })
              : new Response(JSON.stringify({ ok: true, ts: "old" }), {
                  headers: { "content-type": "application/json" },
                }),
          );
        },
        sleep: async () => {
          firstAttemptDone?.();
          await mayRetry;
        },
      });
      const now = () => new Date(nowMs);
      const first = issueAdminClaimToken(db, {
        integration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client: firstClient,
        now,
      });

      await atRetrySleep;
      nowMs += CLAIM_DELIVERY_LEASE_MS + 1;
      const winner = createFakeSlackClient();
      await expect(
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client: winner,
          now,
        }),
      ).resolves.toEqual({ status: "sent", mode: "resent" });

      releaseRetry?.();
      await expect(first).resolves.toEqual({ status: "unavailable", reason: "dm_failed" });
      expect(postAttempts).toBe(1);
      expect(winner.callsTo("chat.postMessage")).toHaveLength(1);
      const winnerToken = /\/claim\/([A-Za-z0-9_-]+)/.exec(
        JSON.stringify(winner.callsTo("chat.postMessage").at(-1)?.args ?? ""),
      )?.[1];
      if (!winnerToken) throw new Error("winning token missing from DM");
      expect((await describeClaim(db, winnerToken, now())).state).toBe("open");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("takes over a stale delivery lease", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const oldToken = await issueAdminAndExtractToken(db, integration, client);
      const now = new Date("2026-08-10T12:00:00.000Z");
      await db.update(externalIdentityClaims).set({
        deliveryPendingAt: new Date(now.getTime() - CLAIM_DELIVERY_LEASE_MS - 1),
      });
      client.calls.length = 0;

      await expect(
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client,
          now: () => now,
        }),
      ).resolves.toEqual({ status: "sent", mode: "resent" });
      expect(client.callsTo("chat.postMessage")).toHaveLength(1);
      const replacementToken = /\/claim\/([A-Za-z0-9_-]+)/.exec(
        JSON.stringify(client.callsTo("chat.postMessage").at(-1)?.args ?? ""),
      )?.[1];
      if (!replacementToken) throw new Error("replacement token missing from DM");
      expect((await describeClaim(db, oldToken, now)).state).toBe("invalid");
      expect((await describeClaim(db, replacementToken, now)).state).toBe("open");
      const [claim] = await db.select().from(externalIdentityClaims).limit(1);
      expect(claim?.deliveryPendingAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("restores a stale delivered predecessor when its takeover fails before posting", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const deliveredToken = await issueAdminAndExtractToken(db, integration, client);
      const now = new Date();
      // The DM landed, then the sender crashed before clearing its reservation.
      await db.update(externalIdentityClaims).set({
        deliveryPendingAt: new Date(now.getTime() - CLAIM_DELIVERY_LEASE_MS - 1),
      });
      const failedBeforePost = createFakeSlackClient();
      failedBeforePost.chatPostMessage = () =>
        Promise.reject(new SlackApiError("chat.postMessage", "cannot_dm_bot"));

      await expect(
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client: failedBeforePost,
          now: () => now,
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "dm_failed" });

      expect((await describeClaim(db, deliveredToken)).state).toBe("open");
      expect(failedBeforePost.callsTo("chat.postMessage")).toHaveLength(0);
      const [restored] = await db.select().from(externalIdentityClaims).limit(1);
      expect(restored?.deliveryPendingAt).toBeNull();
      const userId = await seedOutsideUser(db, CLAIM_EMAIL);
      await expect(
        redeemClaim(db, {
          token: deliveredToken,
          userId,
          userEmail: CLAIM_EMAIL,
          slackClient: () => client,
        }),
      ).resolves.toMatchObject({ membershipGranted: true });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("never inserts after an observed incumbent loses its consume CAS", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      await issueAdminAndExtractToken(db, integration, client);
      const accountIntegrationId = integration.accountIntegrationId;
      if (!accountIntegrationId) throw new Error("account integration not found");
      let consumed = false;
      const racingDb = afterClaimRead(db, async () => {
        if (consumed) return;
        consumed = true;
        await db
          .update(externalIdentityClaims)
          .set({ consumedAt: new Date(), email: null })
          .where(eq(externalIdentityClaims.accountIntegrationId, accountIntegrationId));
      });

      await expect(
        issueAdminClaimToken(racingDb, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client,
        }),
      ).resolves.toEqual({ status: "pending" });
      const rows = await db.select().from(externalIdentityClaims);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.consumedAt).not.toBeNull();
      expect(client.callsTo("chat.postMessage")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("makes a resend winner invalidate an already-prevalidated old redemption", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const oldToken = await issueAdminAndExtractToken(db, integration, client);
      const userId = await seedOutsideUser(db, CLAIM_EMAIL);
      let replacementToken: string | undefined;
      let rotated = false;
      const racingDb = afterClaimRead(db, async () => {
        if (rotated) return;
        rotated = true;
        expect(
          await issueAdminClaimToken(db, {
            integration,
            slackUser: slackMember(),
            authTest: { user_id: "U_BOT", team_id: "T1" },
            client,
          }),
        ).toEqual({ status: "sent", mode: "resent" });
        replacementToken = /\/claim\/([A-Za-z0-9_-]+)/.exec(
          JSON.stringify(client.callsTo("chat.postMessage").at(-1)?.args ?? ""),
        )?.[1];
      });

      await expect(
        redeemClaim(racingDb, {
          token: oldToken,
          userId,
          userEmail: CLAIM_EMAIL,
          slackClient: () => client,
        }),
      ).rejects.toThrow(/^This sign-up link was (already used on |used or expired while)/);
      if (!replacementToken) throw new Error("replacement token missing from DM");
      await expect(
        redeemClaim(db, {
          token: replacementToken,
          userId,
          userEmail: CLAIM_EMAIL,
          slackClient: () => client,
        }),
      ).resolves.toMatchObject({ membershipGranted: true });
      expect(await db.select().from(externalIdentities)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("restores a still-valid incumbent after a definite resend rejection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      await issueAdminClaimToken(db, {
        integration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client,
      });
      const oldToken = /\/claim\/([A-Za-z0-9_-]+)/.exec(
        JSON.stringify(client.callsTo("chat.postMessage").at(-1)?.args ?? ""),
      )?.[1];
      if (!oldToken) throw new Error("claim token missing from DM");

      const rejected = createFakeSlackClient({ postMessageError: "cannot_dm_bot" });
      await expect(
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client: rejected,
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "dm_failed" });

      expect((await describeClaim(db, oldToken)).state).toBe("open");
      const claims = await db.select().from(externalIdentityClaims);
      expect(claims).toHaveLength(1);
      expect(claims[0]?.deliveryPendingAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("deletes a failed replacement instead of restoring an expired incumbent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      await issueAdminAndExtractToken(db, integration, client);
      await db.update(externalIdentityClaims).set({ expiresAt: new Date(Date.now() - 1) });
      const rejected = createFakeSlackClient({ postMessageError: "cannot_dm_bot" });

      await expect(
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client: rejected,
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "dm_failed" });
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cannot reopen a replacement consumed while its definite DM rejection is in flight", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration } = await seedForClaim(db);
      const userId = await seedOutsideUser(db, CLAIM_EMAIL);
      const rejected = createFakeSlackClient({
        users: { U1: slackMember() },
        postMessageError: "cannot_dm_bot",
        onPostMessage: async (args) => {
          const token = /\/claim\/([A-Za-z0-9_-]+)/.exec(JSON.stringify(args ?? ""))?.[1];
          if (!token) throw new Error("claim token missing from attempted DM");
          await redeemClaim(db, {
            token,
            userId,
            userEmail: CLAIM_EMAIL,
            slackClient: () => rejected,
          });
        },
      });

      await expect(
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client: rejected,
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "dm_failed" });
      const [claim] = await db.select().from(externalIdentityClaims).limit(1);
      expect(claim?.consumedAt).not.toBeNull();
      expect(claim?.email).toBeNull();
      expect(await db.select().from(externalIdentities)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not let a fresh in-flight replacement be rotated again", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const originalToken = await issueAdminAndExtractToken(db, integration, client);
      let entered: (() => void) | undefined;
      const inPostMessage = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release: (() => void) | undefined;
      const mayReject = new Promise<void>((resolve) => {
        release = resolve;
      });
      const loser = createFakeSlackClient();
      loser.chatPostMessage = async () => {
        entered?.();
        await mayReject;
        throw new SlackApiError("chat.postMessage", "cannot_dm_bot");
      };

      const losingSend = issueAdminClaimToken(db, {
        integration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client: loser,
      });
      await inPostMessage;
      await expect(
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client,
        }),
      ).resolves.toEqual({ status: "pending" });
      release?.();
      await expect(losingSend).resolves.toEqual({ status: "unavailable", reason: "dm_failed" });

      expect((await describeClaim(db, originalToken)).state).toBe("open");
      const claims = await db.select().from(externalIdentityClaims);
      expect(claims).toHaveLength(1);
      expect(claims[0]?.deliveryPendingAt).toBeNull();
      expect(client.callsTo("chat.postMessage")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retains each unconsumed replacement after ambiguous network, timeout, and 5xx resends", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      await issueAdminClaimToken(db, {
        integration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client,
      });
      let priorToken = /\/claim\/([A-Za-z0-9_-]+)/.exec(
        JSON.stringify(client.callsTo("chat.postMessage").at(-1)?.args ?? ""),
      )?.[1];
      if (!priorToken) throw new Error("claim token missing from DM");

      for (const code of ["network_error", "timeout", "http_503"]) {
        const ambiguous = createFakeSlackClient({ postMessageError: code });
        await expect(
          issueAdminClaimToken(db, {
            integration,
            slackUser: slackMember(),
            authTest: { user_id: "U_BOT", team_id: "T1" },
            client: ambiguous,
          }),
        ).resolves.toEqual({ status: "unavailable", reason: "dm_failed" });
        const replacementToken = /\/claim\/([A-Za-z0-9_-]+)/.exec(
          JSON.stringify(ambiguous.callsTo("chat.postMessage").at(-1)?.args ?? ""),
        )?.[1];
        if (!replacementToken) throw new Error(`claim token missing after ${code}`);

        expect((await describeClaim(db, priorToken)).state, code).toBe("invalid");
        expect((await describeClaim(db, replacementToken)).state, code).toBe("open");
        const rows = await db.select().from(externalIdentityClaims);
        expect(rows, code).toHaveLength(1);
        expect(rows[0]?.consumedAt, code).toBeNull();
        expect(rows[0]?.deliveryPendingAt, code).toBeNull();
        priorToken = replacementToken;
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("treats an accepted post with an empty 200 response as ambiguous", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const oldToken = await issueAdminAndExtractToken(db, integration, client);
      let attemptedText = "";
      const realClient = createSlackClient({
        token: "xoxb-test",
        maxRetries: 0,
        fetchImpl: (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/conversations.open")) {
            return Promise.resolve(
              new Response(JSON.stringify({ ok: true, channel: { id: "D-U1" } }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          attemptedText =
            new URLSearchParams(typeof init?.body === "string" ? init.body : "").get("text") ?? "";
          return Promise.resolve(
            new Response("", { status: 200, headers: { "content-type": "application/json" } }),
          );
        },
      });

      await expect(
        issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client: realClient,
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "dm_failed" });
      const replacementToken = /\/claim\/([A-Za-z0-9_-]+)/.exec(attemptedText)?.[1];
      if (!replacementToken) throw new Error("replacement token missing from attempted DM");
      expect((await describeClaim(db, oldToken)).state).toBe("invalid");
      expect((await describeClaim(db, replacementToken)).state).toBe("open");
      const claims = await db.select().from(externalIdentityClaims);
      expect(claims).toHaveLength(1);
      expect(claims[0]?.deliveryPendingAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["automatic", "admin"] as const)(
    "surfaces a disabled installation before a %s claim can submit",
    async (issuance) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { integration, client } = await seedForClaim(db);
        const token =
          issuance === "admin"
            ? await issueAdminAndExtractToken(db, integration, client)
            : await issueAndExtractToken(db, integration);
        const accountIntegrationId = integration.accountIntegrationId;
        if (!accountIntegrationId) throw new Error("account integration not found");
        await db
          .update(accountIntegrations)
          .set({ disabledAt: new Date(), disabledReason: "revoked" })
          .where(eq(accountIntegrations.id, accountIntegrationId));
        expect(await describeClaim(db, token)).toEqual({ state: "integration_disabled" });
        const userId = await seedOutsideUser(db, CLAIM_EMAIL);
        await expect(
          redeemClaim(db, {
            token,
            userId,
            userEmail: CLAIM_EMAIL,
            slackClient: () => client,
          }),
        ).rejects.toThrow("integration_disabled");
        expect(await db.select().from(externalIdentities)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("reports an unknown token as invalid", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      expect((await describeClaim(db, "nonexistent")).state).toBe("invalid");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retains consumed claims for the seven-day already-used tail", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const token = await issueAdminAndExtractToken(db, integration, client);
      const userId = await seedOutsideUser(db, CLAIM_EMAIL);
      await redeemClaim(db, { token, userId, userEmail: CLAIM_EMAIL, slackClient: () => client });

      expect(await expireSlackIdentityClaims(db)).toHaveLength(0);
      const [claim] = await db.select().from(externalIdentityClaims);
      if (!claim?.consumedAt) throw new Error("missing consumed claim");
      const tail = new Date(claim.consumedAt.getTime() + 7 * 24 * 60 * 60 * 1000);
      expect(
        await expireSlackIdentityClaims(db, { now: new Date(tail.getTime() - 1) }),
      ).toHaveLength(0);
      await expect(
        redeemClaim(db, { token, userId, userEmail: CLAIM_EMAIL, slackClient: () => client }),
      ).rejects.toThrow(/^This sign-up link was (already used on |used or expired while)/);
      expect(await expireSlackIdentityClaims(db, { now: tail })).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("core path sealed identity claims", () => {
  it("online key rotation includes sealed claim tokens without changing their hash or link", async () => {
    const priorKeyring = process.env.APP_SECRETS_KEYRING;
    const oldKey = `claim-old:${"31".repeat(32)}`;
    const newKey = `claim-new:${"42".repeat(32)}`;
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.APP_SECRETS_KEYRING = oldKey;
      const { integration } = await seedForClaim(db);
      const h = await hold(db, integration);
      await h.arm();
      const originalLink = await h.link();
      const [before] = await db.select().from(externalIdentityClaims);
      expect(before?.tokenCiphertext).toMatch(/^as1.claim-old\./);
      process.env.APP_SECRETS_KEYRING = `${newKey},${oldKey}`;
      const { rotateAppSecrets } = await import("@/server/app-secrets/rotate");
      const checked = await rotateAppSecrets(db, { check: true });
      expect(checked.counts.find((c) => c.table === "external_identity_claims")).toMatchObject({
        remaining: 1,
      });
      const result = await rotateAppSecrets(db, { batchSize: 1 });
      expect(result.counts.find((c) => c.table === "external_identity_claims")).toMatchObject({
        rotated: 1,
        remaining: 0,
      });
      const [after] = await db.select().from(externalIdentityClaims);
      expect(after?.tokenHash).toBe(before?.tokenHash);
      expect(after?.expiresAt).toEqual(before?.expiresAt);
      expect(after?.tokenCiphertext).toMatch(/^as1.claim-new\./);
      process.env.APP_SECRETS_KEYRING = newKey;
      expect(await h.link()).toEqual(originalLink);
    } finally {
      if (priorKeyring === undefined) delete process.env.APP_SECRETS_KEYRING;
      else process.env.APP_SECRETS_KEYRING = priorKeyring;
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["claim", "admin", "email", "existing"] as const)(
    "%s mapping resumes every held conversation after commit without touching other senders",
    async (route) => {
      const { db, pglite } = await createTestDatabase();
      const { registerSlackRoutingProvider, setSlackRoutingClientFactory } =
        await import("@/server/integrations/slack/routing-provider");
      const { integrationInbox, integrationInboxDeliveries } = await import("@/server/db/schema");
      const { mapIdentityByAdmin, tryEmailAutoMatch } =
        await import("@/server/integrations/slack/identity");
      try {
        const { integration, client } = await seedForClaim(db);
        registerSlackRoutingProvider(() => client);
        const h1 = await hold(db, integration, "C1");
        const h2 = await hold(db, integration, "C2");
        const other = await hold(db, integration, "C_OTHER");
        await db
          .update(integrationInbox)
          .set({ actor: { providerUserId: "U_OTHER", isBot: false, machine: false } })
          .where(eq(integrationInbox.id, other.inbox.id));
        const userId = await seedOutsideUser(db, CLAIM_EMAIL);
        if (route === "claim") {
          await h1.arm();
          await h2.arm();
          const link = await h1.link();
          if (link.kind !== "claim") throw new Error("claim link missing");
          const token = new URL(link.url).pathname.split("/").at(-1);
          if (!token) throw new Error("token missing");
          await redeemClaim(db, {
            token,
            userId,
            userEmail: CLAIM_EMAIL,
            slackClient: () => client,
          });
        } else {
          await db.insert(members).values({
            id: ulid(),
            organizationId: integration.accountId,
            userId,
            role: "member",
            createdAt: new Date(),
          });
          if (route === "existing") {
            await db.insert(externalIdentities).values({
              id: ulid(),
              accountId: integration.accountId,
              provider: "slack",
              externalWorkspaceId: "T1",
              externalUserId: "U1",
              userId,
              provenance: "admin_mapping",
            });
            const { resumeSlackIdentityHolds } =
              await import("@/server/integrations/slack/identity-holds");
            await resumeSlackIdentityHolds(db, {
              accountId: integration.accountId,
              provider: "slack",
              externalWorkspaceId: "T1",
              externalUserId: "U1",
            });
          } else if (route === "admin") {
            await mapIdentityByAdmin(db, {
              accountId: integration.accountId,
              provider: "slack",
              externalWorkspaceId: "T1",
              externalUserId: "U1",
              userId,
              actorUserId: userId,
            });
          } else {
            await tryEmailAutoMatch(db, {
              integration,
              slackUser: slackMember(),
              authTest: { user_id: "U_BOT", team_id: "T1" },
            });
          }
        }
        const rows = await db.select().from(integrationInboxDeliveries);
        for (const h of [h1, h2]) {
          expect(rows.find((row) => row.id === h.delivery.id)).toMatchObject({
            identityHoldActive: false,
            identityExpiresAt: h.delivery.identityExpiresAt,
            candidates: h.delivery.candidates,
          });
          expect(rows.find((row) => row.id === h.delivery.id)?.status).not.toBe(
            "awaiting_identity",
          );
        }
        expect(rows.find((row) => row.id === other.delivery.id)).toMatchObject({
          status: "awaiting_identity",
          identityHoldActive: true,
        });
      } finally {
        setSlackRoutingClientFactory();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("admin-issued claim is reusable even with automatic claims disabled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      await db
        .update(slackInstallationSecrets)
        .set({ selfServeClaimEnabled: false })
        .where(eq(slackInstallationSecrets.accountIntegrationId, integration.accountIntegrationId));
      await issueAdminClaimToken(db, {
        integration: { ...integration, selfServeClaimEnabled: false },
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client,
      });
      const [before] = await db.select().from(externalIdentityClaims);
      const h = await hold(db, integration);
      expect(await h.arm()).toEqual({ expiresAt: before?.expiresAt });
      expect(await h.link()).toMatchObject({ kind: "claim" });
      expect(await db.select().from(externalIdentityClaims)).toEqual([before]);
      expect(client.callsTo("chat.postMessage")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("two holds share one sealed claim and allocation does not post", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration, client } = await seedForClaim(db);
      const h1 = await hold(db, integration, "C1");
      const h2 = await hold(db, integration, "C2");
      const first = await h1.arm();
      const second = await h2.arm();
      expect(first).toEqual(second);
      const claims = await db.select().from(externalIdentityClaims);
      expect(claims).toHaveLength(1);
      const link = await h1.link();
      expect(link).toEqual(await h2.link());
      if (link.kind !== "claim") throw new Error("identity hold produced no claim link");
      const token = new URL(link.url).pathname.split("/").at(-1);
      if (!token) throw new Error("identity hold link has no token");
      expect(claims[0]?.tokenHash).toHaveLength(64);
      expect(JSON.stringify(claims[0])).not.toContain(token);
      expect(client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admin resend before dispatch resolves the replacement token without extending hold expiry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, integration, client } = await seedForClaim(db);
      await db.update(accounts).set({ slug: "acme" }).where(eq(accounts.id, s.accountId));
      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
      const h = await hold(db, integration);
      await h.arm();
      const before = await h.link();
      await issueAdminClaimToken(db, {
        integration,
        slackUser: slackMember(),
        authTest: { user_id: "U_BOT", team_id: "T1" },
        client,
      });
      const dm = JSON.stringify(client.callsTo("chat.postMessage").at(-1)?.args ?? "");
      const token = /\/claim\/([A-Za-z0-9_-]+)/.exec(dm)?.[1];
      expect(token).toBeDefined();
      const url = `https://acme.unc.example/claim/${token ?? ""}`;
      expect(dm).toContain(url);
      expect(await h.link()).toEqual({
        kind: "claim",
        url,
      });
      expect(await h.link()).not.toEqual(before);
      const { integrationInboxDeliveries } = await import("@/server/db/schema");
      expect(
        (
          await db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, h.delivery.id))
        )[0]?.identityExpiresAt,
      ).toEqual(h.delivery.identityExpiresAt);
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });

  it("definite resend rejection restores both hash and ciphertext", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration } = await seedForClaim(db);
      const h = await hold(db, integration);
      await h.arm();
      const [before] = await db.select().from(externalIdentityClaims);
      const beforeLink = await h.link();
      expect(
        await issueAdminClaimToken(db, {
          integration,
          slackUser: slackMember(),
          authTest: { user_id: "U_BOT", team_id: "T1" },
          client: createFakeSlackClient({ postMessageError: "cannot_dm_bot" }),
        }),
      ).toEqual({ status: "unavailable", reason: "dm_failed" });
      const [after] = await db.select().from(externalIdentityClaims);
      expect(after?.tokenHash).toBe(before?.tokenHash);
      expect(after?.tokenCiphertext).toBe(before?.tokenCiphertext);
      expect(await h.link()).toEqual(beforeLink);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("expired claims are reallocated; expiry or compensation at dispatch gives admin help", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration } = await seedForClaim(db);
      const h = await hold(db, integration);
      await h.arm();
      const [before] = await db.select().from(externalIdentityClaims);
      await db.update(externalIdentityClaims).set({ expiresAt: new Date(0) });
      expect(await h.link()).toEqual({ kind: "admin_help" });
      await h.arm();
      const [after] = await db.select().from(externalIdentityClaims);
      expect(after?.id).not.toBe(before?.id);
      expect(await h.link()).toMatchObject({ kind: "claim" });
      await db.delete(externalIdentityClaims);
      expect(await h.link()).toEqual({ kind: "admin_help" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { reason: "missing email", user: slackMember({ profile: {} }) },
    { reason: "guest", user: slackMember({ is_restricted: true }) },
  ])("$reason produces admin-help and no token", async ({ user }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration } = await seedForClaim(db);
      const h = await hold(db, integration);
      expect(await h.arm(user)).toEqual({ expiresAt: null });
      expect(await h.link()).toEqual({ kind: "admin_help" });
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("inactive or expired holds never expose their sender token", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { integration } = await seedForClaim(db);
      const h = await hold(db, integration);
      await h.arm();
      const { integrationInboxDeliveries } = await import("@/server/db/schema");
      await db
        .update(integrationInboxDeliveries)
        .set({ identityExpiresAt: new Date(0) })
        .where(eq(integrationInboxDeliveries.id, h.delivery.id));
      expect(await h.link()).toEqual({ kind: "inactive" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
