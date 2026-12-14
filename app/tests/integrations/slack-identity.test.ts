import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { externalIdentities, externalIdentityClaims, members, users } from "@/server/db/schema";
import {
  flattenSlackBindingContext,
  asSlackAccountIntegration,
  type IntegrationRow,
  type SlackAuthTest,
  type SlackUser,
} from "@/server/integrations/slack/client";
import { isSlackUserEligibleForAutoBinding } from "@/server/integrations/slack/eligibility";
import {
  ensureBindingForExternalUser,
  handleTeamJoinEvent,
  handleUserChangeEvent,
  isMappedExternalUser,
  mapIdentityByAdmin,
} from "@/server/integrations/slack/identity";
import { slackUserKey } from "@/server/integrations/slack/directory-cache";
import {
  claimEntityNameRefresh,
  readEntityName,
  writeEntityName,
} from "@/server/integrations/entity-names";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackIntegration, type SeedSlackIntegrationOptions } from "../helpers/slack";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";

// Route 2 mints a claim link, which needs the deployment's external origin.
const originalOrigin = process.env.UNC_PUBLIC_URL;

const workspaceIntegration = { externalWorkspaceId: "T1" };
const singleWorkspaceAuth: SlackAuthTest = { user_id: "U_BOT", team_id: "T1" };
const gridAuth: SlackAuthTest = {
  user_id: "U_BOT",
  team_id: "T1",
  enterprise_id: "E1",
  is_enterprise_install: true,
};

beforeEach(() => {
  process.env.UNC_PUBLIC_URL = "https://unc.test";
});

afterAll(() => {
  if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
  else process.env.UNC_PUBLIC_URL = originalOrigin;
});

function member(overrides: Partial<SlackUser> = {}): SlackUser {
  return {
    id: "U1",
    team_id: "T1",
    name: "alice",
    profile: { display_name: "alice", email: "alice@corp.example" },
    ...overrides,
  };
}

/**
 * The flat binding runtime `ensureBindingForExternalUser` takes, built through
 * the real access query rather than assembled from the seeded rows.
 */
async function seedBindingRuntime(
  db: TestDb,
  s: ScaffoldResult,
  options: SeedSlackIntegrationOptions = {},
): Promise<IntegrationRow> {
  const { binding } = await seedSlackIntegration(db, s, options);
  const context = await loadSlackBindingContext(db, {
    bindingId: binding.id,
    projectId: s.projectId,
  });
  if (!context) throw new Error("fixture: Slack binding context not found");
  return flattenSlackBindingContext(context);
}

async function addMember(
  db: TestDb,
  s: ScaffoldResult,
  args: { name: string; email: string },
): Promise<string> {
  const userId = ulid();
  await db.insert(users).values({ id: userId, name: args.name, email: args.email });
  await db.insert(members).values({
    id: ulid(),
    organizationId: s.accountId,
    userId,
    role: "member",
    createdAt: new Date(),
  });
  return userId;
}

describe("auto-binding eligibility", () => {
  it("accepts a full member of the bound workspace", () => {
    expect(
      isSlackUserEligibleForAutoBinding(member(), {
        integration: workspaceIntegration,
        authTest: singleWorkspaceAuth,
      }),
    ).toEqual({ eligible: true });
  });

  it.each([
    ["multi-channel guest", { is_restricted: true }, "guest"],
    ["single-channel guest", { is_ultra_restricted: true }, "guest"],
    ["Slack Connect stranger", { is_stranger: true }, "guest"],
    ["deactivated user", { deleted: true }, "deleted"],
    ["bot", { is_bot: true }, "bot"],
    ["another company's workspace", { team_id: "T_OTHER" }, "external_workspace"],
  ])("refuses a %s", (_label, overrides, reason) => {
    expect(
      isSlackUserEligibleForAutoBinding(member(overrides), {
        integration: workspaceIntegration,
        authTest: singleWorkspaceAuth,
      }),
    ).toEqual({ eligible: false, reason });
  });

  it("refuses Slackbot, which reports is_bot:false", () => {
    expect(
      isSlackUserEligibleForAutoBinding(member({ id: "USLACKBOT", is_bot: false }), {
        integration: workspaceIntegration,
        authTest: singleWorkspaceAuth,
      }),
    ).toEqual({ eligible: false, reason: "bot" });
  });

  /**
   * On Grid the per-user `team_id` is the member's home WORKSPACE, which need
   * not be the workspace the binding was created against. Comparing them there
   * would fail every Grid user and kill self-serve on the deployment lazy-first
   * resolution exists for.
   */
  it("compares the ORG identity under an org-wide install", () => {
    const gridUser = member({
      team_id: "T_OTHER_WORKSPACE",
      enterprise_user: { enterprise_id: "E1" },
    });
    expect(
      isSlackUserEligibleForAutoBinding(gridUser, {
        integration: workspaceIntegration,
        authTest: gridAuth,
      }),
    ).toEqual({ eligible: true });
  });

  it("refuses a foreign org under an org-wide install", () => {
    const foreign = member({ team_id: "T_OTHER", enterprise_user: { enterprise_id: "E_OTHER" } });
    expect(
      isSlackUserEligibleForAutoBinding(foreign, {
        integration: workspaceIntegration,
        authTest: gridAuth,
      }),
    ).toEqual({ eligible: false, reason: "external_workspace" });
  });
});

describe("ensureBindingForExternalUser", () => {
  it("route 1: binds on an email match with provenance email_auto_match", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedBindingRuntime(db, s);
      const uncUser = await addMember(db, s, { name: "alice", email: "Alice@Corp.example" });
      const client = createFakeSlackClient({ users: { U1: member() } });

      const result = await ensureBindingForExternalUser(db, {
        integration,
        externalUserId: "U1",
        client,
      });

      expect(result.status).toBe("mapped");
      expect(result.identity?.userId).toBe(uncUser);
      expect(result.identity?.provenance).toBe("email_auto_match");
      // Nothing was DM'd — the claim path is only for people we cannot match.
      expect(client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The composition that makes eligibility load-bearing on route 1 as well as
   * route 2: a Slack Connect guest from another company whose profile email
   * happens to match an unc member would otherwise inherit that member's
   * identity in every task — no membership granted, but full attribution.
   */
  it("route 1: refuses to email-match a Slack Connect guest", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedBindingRuntime(db, s);
      await addMember(db, s, { name: "alice", email: "alice@corp.example" });
      const client = createFakeSlackClient({
        users: { U1: member({ is_stranger: true, team_id: "T_OTHER" }) },
      });

      const result = await ensureBindingForExternalUser(db, {
        integration,
        externalUserId: "U1",
        client,
      });

      expect(result.status).toBe("claim_unavailable");
      expect(result.reason).toBe("guest");
      const rows = await db.select().from(externalIdentities);
      expect(rows).toHaveLength(0);
      expect(client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("route 2: DMs a claim link when nothing matches", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedBindingRuntime(db, s);
      const client = createFakeSlackClient({ users: { U1: member() } });

      const result = await ensureBindingForExternalUser(db, {
        integration,
        externalUserId: "U1",
        client,
      });

      expect(result.status).toBe("claim_sent");
      const dm = client.callsTo("chat.postMessage")[0];
      expect(dm).toBeDefined();
      const claims = await db.select().from(externalIdentityClaims);
      expect(claims).toHaveLength(1);
      // Hashed at rest: the raw token appears in the DM, never in the row.
      expect(claims[0]?.tokenHash).toHaveLength(64);
      expect(JSON.stringify(dm?.args)).toContain("/claim/");
      expect(JSON.stringify(dm?.args)).not.toContain(claims[0]?.tokenHash);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * W8 calls this on EVERY message from an unmapped user. Re-minting per
   * message would churn tokens and spam a channel against a ~1/sec ceiling.
   */
  it("route 2: reuses an open claim instead of DMing again", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedBindingRuntime(db, s);
      const client = createFakeSlackClient({ users: { U1: member() } });

      await ensureBindingForExternalUser(db, { integration, externalUserId: "U1", client });
      const second = await ensureBindingForExternalUser(db, {
        integration,
        externalUserId: "U1",
        client,
      });

      expect(second.status).toBe("claim_pending");
      expect(client.callsTo("chat.postMessage")).toHaveLength(1);
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("route 2: no Slack email means no claim, ever", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedBindingRuntime(db, s);
      const client = createFakeSlackClient({
        users: { U1: member({ profile: { display_name: "alice" } }) },
      });

      const result = await ensureBindingForExternalUser(db, {
        integration,
        externalUserId: "U1",
        client,
      });

      expect(result).toEqual({ status: "claim_unavailable", reason: "no_email" });
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("respects the self-serve toggle — but the toggle cannot resurrect eligibility", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedBindingRuntime(db, s, {
        integration: { selfServeClaimEnabled: false },
      });
      const client = createFakeSlackClient({ users: { U1: member() } });

      const disabled = await ensureBindingForExternalUser(db, {
        integration,
        externalUserId: "U1",
        client,
      });
      expect(disabled).toEqual({ status: "claim_unavailable", reason: "self_serve_disabled" });

      // Toggle ON, guest user: still refused, and refused for being a guest —
      // the exclusion is not part of the toggle.
      const guestClient = createFakeSlackClient({
        users: { U2: member({ id: "U2", is_restricted: true }) },
      });
      const guest = await ensureBindingForExternalUser(db, {
        integration: { ...integration, selfServeClaimEnabled: true },
        externalUserId: "U2",
        client: guestClient,
      });
      expect(guest).toEqual({ status: "claim_unavailable", reason: "guest" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns the existing binding without touching Slack", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedBindingRuntime(db, s);
      await db.insert(externalIdentities).values({
        id: ulid(),
        accountId: s.accountId,
        provider: "slack",
        externalWorkspaceId: "T1",
        externalUserId: "U1",
        userId: s.userId,
        provenance: "admin_mapping",
      });
      const client = createFakeSlackClient({});

      const result = await ensureBindingForExternalUser(db, {
        integration,
        externalUserId: "U1",
        client,
      });
      expect(result.status).toBe("mapped");
      expect(client.calls).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("mapIdentityByAdmin (route 3)", () => {
  it("may deliberately bind a guest the automatic routes refuse", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const guestUser = await addMember(db, s, { name: "consultant", email: "c@vendor.example" });

      const row = await mapIdentityByAdmin(db, {
        accountId: s.accountId,
        provider: "slack",
        externalWorkspaceId: "T1",
        externalUserId: "U_GUEST",
        userId: guestUser,
        actorUserId: s.userId,
      });

      expect(row.provenance).toBe("admin_mapping");
      expect(row.mappedByUserId).toBe(s.userId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a user who is not a member of the account", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const a = await scaffoldTask(db, { withWorker: false, taskSlug: "a", taskNumber: 1 });
      const b = await scaffoldTask(db, { withWorker: false, taskSlug: "b", taskNumber: 2 });
      await expect(
        mapIdentityByAdmin(db, {
          accountId: a.accountId,
          provider: "slack",
          externalWorkspaceId: "T1",
          externalUserId: "U9",
          userId: b.userId,
          actorUserId: a.userId,
        }),
      ).rejects.toThrow("not_a_member");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a second Slack id for the same unc user", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await mapIdentityByAdmin(db, {
        accountId: s.accountId,
        provider: "slack",
        externalWorkspaceId: "T1",
        externalUserId: "U1",
        userId: s.userId,
        actorUserId: s.userId,
      });
      await expect(
        mapIdentityByAdmin(db, {
          accountId: s.accountId,
          provider: "slack",
          externalWorkspaceId: "T1",
          externalUserId: "U2",
          userId: s.userId,
          actorUserId: s.userId,
        }),
      ).rejects.toThrow("already_bound");

      // …but the SAME unc user may bind in a DIFFERENT workspace. Without the
      // workspace in the key they never can: they are DM'd a claim every 24h
      // and every click fails `already_bound`.
      await expect(
        mapIdentityByAdmin(db, {
          accountId: s.accountId,
          provider: "slack",
          externalWorkspaceId: "T2",
          externalUserId: "U1",
          userId: s.userId,
          actorUserId: s.userId,
        }),
      ).resolves.toMatchObject({ externalWorkspaceId: "T2" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("team_join", () => {
  /**
   * The event carries the FULL user object. Subscribing to it and then calling
   * `users.info` anyway would defeat the argument that put it in the manifest,
   * so every case below asserts the call count, not just the writes.
   */
  it("binds an eligible arrival by email with NO users.info call", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, s);
      const uncUser = await addMember(db, s, { name: "alice", email: "Alice@Corp.example" });
      const client = createFakeSlackClient();

      const result = await handleTeamJoinEvent(db, {
        integration: asSlackAccountIntegration(integration),
        slackUser: member(),
        client: () => client,
      });

      expect(result.outcome).toBe("mapped");
      const [row] = await db.select().from(externalIdentities);
      expect(row?.userId).toBe(uncUser);
      expect(row?.provenance).toBe("email_auto_match");
      expect(row?.externalWorkspaceId).toBe("T1");
      // The profile came from the event. One `auth.test` for the eligibility
      // context, and nothing else.
      expect(client.callsTo("users.info")).toHaveLength(0);
      expect(client.callsTo("auth.test")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Never route 2. A claim link grants ACCOUNT MEMBERSHIP on redemption, so
   * DMing one to every arriving workspace member — none of whom has addressed
   * unc — is the phishing-shaped surface W8b's third round removed from the
   * message path.
   */
  it("issues NO claim for an arrival that matches nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, s);
      const client = createFakeSlackClient();

      const result = await handleTeamJoinEvent(db, {
        integration: asSlackAccountIntegration(integration),
        slackUser: member(),
        client: () => client,
      });

      expect(result.outcome).toBe("no_match");
      expect(await db.select().from(externalIdentities)).toHaveLength(0);
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
      expect(client.callsTo("conversations.open")).toHaveLength(0);
      expect(client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["a guest", { is_restricted: true }],
    ["a Slack Connect participant", { is_stranger: true, team_id: "T_OTHER" }],
    ["a member of another workspace", { team_id: "T_OTHER" }],
  ])("refuses %s whose email matches an account member", async (_label, overrides) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, s);
      await addMember(db, s, { name: "alice", email: "alice@corp.example" });
      const client = createFakeSlackClient();

      const result = await handleTeamJoinEvent(db, {
        integration: asSlackAccountIntegration(integration),
        slackUser: member(overrides),
        client: () => client,
      });

      // Workspace membership is not the org boundary, and W5b's identity key is
      // workspace-scoped: a foreign `team_id` must not inherit a member's
      // identity just because the emails collide.
      expect(result.outcome).toBe("ineligible");
      expect(await db.select().from(externalIdentities)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves an already-mapped id alone, without spending a Slack call", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, s);
      await db.insert(externalIdentities).values({
        id: ulid(),
        accountId: s.accountId,
        provider: "slack",
        externalWorkspaceId: "T1",
        externalUserId: "U1",
        userId: s.userId,
        provenance: "admin_mapping",
      });
      const client = createFakeSlackClient();

      const result = await handleTeamJoinEvent(db, {
        integration: asSlackAccountIntegration(integration),
        slackUser: member(),
        client: () => client,
      });

      expect(result.outcome).toBe("already_mapped");
      const rows = await db.select().from(externalIdentities);
      expect(rows).toHaveLength(1);
      // The admin's deliberate mapping is not overwritten by an automatic route.
      expect(rows[0]?.provenance).toBe("admin_mapping");
      expect(client.calls).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // `team_join` is workspace-wide, so the row it refuses on is the INSTALLATION.
  // The outcome keeps production's `disabled_binding` name.
  it("does nothing for a disabled installation, before any Slack call", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, s, {
        integration: { disabledAt: new Date(), disabledReason: "uninstalled" },
      });
      await addMember(db, s, { name: "alice", email: "alice@corp.example" });
      const client = createFakeSlackClient();

      const result = await handleTeamJoinEvent(db, {
        integration: asSlackAccountIntegration(integration),
        slackUser: member(),
        client: () => client,
      });

      expect(result.outcome).toBe("disabled_binding");
      expect(await db.select().from(externalIdentities)).toHaveLength(0);
      expect(client.calls).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("user_change gating", () => {
  /**
   * The requirement is an ORDERING one: the mapped-id predicate must run before
   * the endpoint persists anything, or a 50k-user workspace's profile edits
   * become an event-log firehose. `isMappedExternalUser` is the gate W8 must
   * call first; this pins that it is DB-only and that an unmapped id costs
   * nothing beyond it.
   */
  it("drops an unmapped id with no writes and no Slack traffic", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, s);

      expect(
        await isMappedExternalUser(db, {
          accountId: s.accountId,
          provider: "slack",
          externalWorkspaceId: "T1",
          externalUserId: "U_UNKNOWN",
        }),
      ).toBe(false);

      const result = await handleUserChangeEvent(db, {
        integration: asSlackAccountIntegration(integration),
        event: { type: "user_change", user: { id: "U_UNKNOWN" } },
      });

      expect(result).toEqual({ dropped: true });
      expect(await db.select().from(externalIdentities)).toHaveLength(0);
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("processes a mapped id", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, s);
      await db.insert(externalIdentities).values({
        id: ulid(),
        accountId: s.accountId,
        provider: "slack",
        externalWorkspaceId: "T1",
        externalUserId: "U1",
        userId: s.userId,
        provenance: "admin_mapping",
      });

      // A handle cached by an earlier resolve, and fresh enough that nothing
      // would re-fetch it on its own.
      const key = slackUserKey(integration.id, "U1");
      await writeEntityName(db, key, "alice");
      expect(await claimEntityNameRefresh(db, key)).toBeNull();

      const result = await handleUserChangeEvent(db, {
        // The INSTALLATION row, which is what the processor passes. A
        // binding-flattened row is structurally accepted here and would key the
        // cache by binding id instead — the caches are workspace-scoped, and a
        // channel or a person does not belong to one project's binding.
        integration: asSlackAccountIntegration(integration),
        event: { type: "user_change", user: { id: "U1" } },
      });
      expect(result).toEqual({ dropped: false });

      // The cached handle is EXPIRED, not deleted. By the time the event lands
      // here it no longer carries the new name, so there is nothing to write in
      // its place — and dropping the row would leave a reader looking at a bare
      // `U1` until somebody happened to resolve that person again. A stale name
      // is recognisable and self-correcting; a missing one is just worse.
      expect(await readEntityName(db, key)).toBe("alice");
      expect(await claimEntityNameRefresh(db, key)).not.toBeNull();

      // Deactivation is NOT acted on here — that is a send-time decision.
      const [row] = await db
        .select()
        .from(externalIdentities)
        .where(eq(externalIdentities.externalUserId, "U1"))
        .limit(1);
      expect(row).toBeDefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
