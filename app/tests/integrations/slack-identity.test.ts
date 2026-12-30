import { runRosterScanForInstallation } from "@/server/integrations/slack/roster";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import { externalIdentities, externalIdentityClaims, members, users } from "@/server/db/schema";
import {
  flattenSlackBindingContext,
  type IntegrationRow,
  type SlackAuthTest,
  type SlackUser,
} from "@/server/integrations/slack/client";
import { isSlackUserEligibleForAutoBinding } from "@/server/integrations/slack/eligibility";
import { tryEmailAutoMatch, mapIdentityByAdmin } from "@/server/integrations/slack/identity";
import { slackUserKey } from "@/server/integrations/slack/directory-cache";
import {
  claimEntityNameRefresh,
  expireEntityName,
  readEntityName,
  writeEntityName,
} from "@/server/integrations/entity-names";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackIntegration, type SeedSlackIntegrationOptions } from "../helpers/slack";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";

const workspaceIntegration = { externalWorkspaceId: "T1" };
const singleWorkspaceAuth: SlackAuthTest = { user_id: "U_BOT", team_id: "T1" };
const gridAuth: SlackAuthTest = {
  user_id: "U_BOT",
  team_id: "T1",
  enterprise_id: "E1",
  is_enterprise_install: true,
};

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
 * The Slack binding runtime, built through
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

describe("email auto-match", () => {
  it("route 1: binds on an email match with provenance email_auto_match", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedBindingRuntime(db, s);
      const uncUser = await addMember(db, s, { name: "alice", email: "Alice@Corp.example" });
      const identity = await tryEmailAutoMatch(db, {
        integration,
        slackUser: member(),
        authTest: singleWorkspaceAuth,
      });

      expect(identity).toMatchObject({ userId: uncUser, provenance: "email_auto_match" });
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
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
      await expect(
        tryEmailAutoMatch(db, {
          integration,
          slackUser: member({ is_stranger: true, team_id: "T_OTHER" }),
          authTest: singleWorkspaceAuth,
        }),
      ).resolves.toBeNull();

      expect(await db.select().from(externalIdentities)).toHaveLength(0);
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(0);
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

describe("workspace roster identity reconciliation", () => {
  it("binds an eligible roster member by email without users.info", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, s);
      const uncUser = await addMember(db, s, { name: "alice", email: "Alice@Corp.example" });
      const client = createFakeSlackClient({ listPages: [[member()]] });

      await runRosterScanForInstallation(db, integration.id, {
        clientFactory: () => client,
        accountClientFactory: () => client,
      });

      const [row] = await db.select().from(externalIdentities);
      expect(row?.userId).toBe(uncUser);
      expect(row?.provenance).toBe("email_auto_match");
      expect(row?.externalWorkspaceId).toBe("T1");
      // The page supplies the profiles; no additional per-user request is needed.
      expect(client.callsTo("users.info")).toHaveLength(0);
      expect(client.callsTo("users.list").length).toBeGreaterThan(0);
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
  it("issues no claim for a roster member that matches nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, s);
      const client = createFakeSlackClient({ listPages: [[member()]] });

      await runRosterScanForInstallation(db, integration.id, {
        clientFactory: () => client,
        accountClientFactory: () => client,
      });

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
      const client = createFakeSlackClient({ listPages: [[member(overrides)]] });

      await runRosterScanForInstallation(db, integration.id, {
        clientFactory: () => client,
        accountClientFactory: () => client,
      });

      // Workspace membership is not the org boundary, and W5b's identity key is
      // workspace-scoped: a foreign `team_id` must not inherit a member's
      // identity just because the emails collide.
      expect(await db.select().from(externalIdentities)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves an existing admin mapping during reconciliation", async () => {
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
      const client = createFakeSlackClient({ listPages: [[member()]] });

      await runRosterScanForInstallation(db, integration.id, {
        clientFactory: () => client,
        accountClientFactory: () => client,
      });

      const rows = await db.select().from(externalIdentities);
      expect(rows).toHaveLength(1);
      // The admin's deliberate mapping is not overwritten by an automatic route.
      expect(rows[0]?.provenance).toBe("admin_mapping");
      expect(client.callsTo("users.info")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does nothing for a disabled installation, before any Slack call", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, s, {
        integration: { disabledAt: new Date(), disabledReason: "uninstalled" },
      });
      await addMember(db, s, { name: "alice", email: "alice@corp.example" });
      const client = createFakeSlackClient({ listPages: [[member()]] });

      await runRosterScanForInstallation(db, integration.id, {
        clientFactory: () => client,
        accountClientFactory: () => client,
      });

      expect(await db.select().from(externalIdentities)).toHaveLength(0);
      expect(client.calls).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Slack user name invalidation", () => {
  it("expires a cached name without replacing it or changing the identity", async () => {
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

      await expireEntityName(db, key);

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
