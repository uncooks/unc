import { unverifiedPat } from "../helpers/secrets";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { encryptSlackInstallationSecrets } from "@/server/app-secrets";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  accountIntegrationProjects,
  accountIntegrations,
  externalIdentities,
  externalIdentityClaims,
  integrationOauthTokens,
  members,
  projectMembers,
  projectIntegrations,
  projectLinks,
  projects,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  users,
} from "@/server/db/schema";
import { describeDbError } from "@/server/db/error";
import { resolveAccessibleIntegration } from "@/server/integrations/access";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

async function expectConstraint(promise: PromiseLike<object>, name: string): Promise<void> {
  try {
    await promise;
    throw new Error(`expected constraint ${name}`);
  } catch (error) {
    const cause = describeDbError(error);
    expect(cause?.constraint).toBe(name);
    expect(cause?.code).toBe(
      name.includes("uidx") ? "23505" : name.includes("check") ? "23514" : "23503",
    );
  }
}

async function seedIntegration(
  db: TestDb,
  s: ScaffoldResult,
): Promise<{ accountIntegrationId: string; integrationId: string; runtimeId: string }> {
  const runtimeId = crypto.randomUUID();
  const accountIntegrationId = crypto.randomUUID();
  const integrationId = crypto.randomUUID();
  await createTestRuntime(db, {
    id: runtimeId,
    accountId: s.accountId,
    name: `Runtime-${runtimeId}`,
  });
  await db.insert(accountIntegrations).values({
    id: accountIntegrationId,
    accountId: s.accountId,
    provider: "slack",
    displayName: `Slack ${accountIntegrationId}`,
    createdBy: s.userId,
  });
  await db.insert(slackInstallationSecrets).values({
    accountIntegrationId,
    accountId: s.accountId,
    provider: "slack",
    externalWorkspaceId: `T-${accountIntegrationId}`,
    ...encryptSlackInstallationSecrets(accountIntegrationId, "xoxb-secret", "signing-secret"),
    botUserId: "U-BOT",
    selfServeClaimEnabled: true,
    defaultProjectId: s.projectId,
  });
  await db.insert(projectIntegrations).values({
    id: integrationId,
    accountId: s.accountId,
    projectId: s.projectId,
    accountIntegrationId,
    runtimeId,
    workflowId: s.workflowId,
    createdBy: s.userId,
  });
  await db.insert(slackProjectBindingSettings).values({
    projectIntegrationId: integrationId,
    projectId: s.projectId,
    taskNotificationsEnabled: true,
    rosterScanState: "pending",
    rosterScanTruncated: false,
    rosterWarningsOverflow: 0,
    rosterWarnings: [],
  });
  return { accountIntegrationId, integrationId, runtimeId };
}

/** Add a fresh user + membership to an account, returning the user id. */
async function addAccountMember(db: TestDb, accountId: string, label: string): Promise<string> {
  const userId = crypto.randomUUID();
  await db
    .insert(users)
    .values({ id: userId, name: label, email: `${label}-${userId}@test.local` });
  await db.insert(members).values({
    id: crypto.randomUUID(),
    organizationId: accountId,
    userId,
    role: "member",
    createdAt: new Date(),
  });
  return userId;
}

describe("collab integration schema constraints", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let a: ScaffoldResult;
  let b: ScaffoldResult;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    a = await scaffoldTask(db, { taskNumber: 101, taskSlug: "schema-a" });
    b = await scaffoldTask(db, { taskNumber: 102, taskSlug: "schema-b" });
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("enforces account integration provider shapes", async () => {
    await expectConstraint(
      db.insert(accountIntegrations).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        provider: "slack",
        displayName: "Slack with MCP data",
        alias: "forbidden",
      }),
      "account_integrations_provider_shape_v2_check",
    );

    const pat = unverifiedPat(a.accountId);
    for (const invalid of [
      { ...pat, externalId: "42" },
      { ...pat, alias: "invalid" },
      { ...pat, config: null },
      {
        ...pat,
        coverage: [
          {
            forgeRepoId: "42",
            repoUrl: "https://gitlab.example/team/app",
            repoUrlKey: "gitlab.example/team/app",
            verifiedAt: new Date().toISOString(),
          },
        ],
      },
    ]) {
      await expectConstraint(
        db.insert(accountIntegrations).values(invalid),
        "account_integrations_provider_shape_v2_check",
      );
    }

    const mcpId = crypto.randomUUID();
    await db.insert(accountIntegrations).values({
      id: mcpId,
      accountId: a.accountId,
      provider: "mcp",
      mcpTransport: "http",
      displayName: "MCP with Slack data",
      alias: "shape-mcp",
      url: "https://mcp.example.test",
      authType: "none",
    });
    await expectConstraint(
      db.insert(slackInstallationSecrets).values({
        accountIntegrationId: mcpId,
        accountId: a.accountId,
        provider: "slack",
        externalWorkspaceId: "T-forbidden",
        ...encryptSlackInstallationSecrets(mcpId, "xoxb-secret", "signing-secret"),
        botUserId: "U-BOT",
        selfServeClaimEnabled: true,
      }),
      "slack_installation_secrets_integration_fkey",
    );
  });

  it("requires the self-serve toggle on a Slack installation", () => {
    // MCP rows must leave it NULL, so a plain NOT NULL is unavailable and the
    // provider shape check carries the requirement instead.
    expect(slackInstallationSecrets.selfServeClaimEnabled.notNull).toBe(true);
  });

  it("binds one installation to a project at most once", async () => {
    const { accountIntegrationId, runtimeId } = await seedIntegration(db, a);
    await expectConstraint(
      db.insert(projectIntegrations).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        accountIntegrationId,
        projectId: a.projectId,
        runtimeId,
        workflowId: a.workflowId,
        createdBy: a.userId,
      }),
      "project_integrations_account_integration_project_uidx",
    );
  });

  it("enforces transport-specific MCP shapes including required non-null values", async () => {
    const stdio = {
      id: crypto.randomUUID(),
      accountId: a.accountId,
      provider: "mcp" as const,
      displayName: "Stdio MCP",
      alias: "stdio-shape",
      mcpTransport: "stdio" as const,
      authType: "none" as const,
      mcpStdioCommand: "npx" as const,
      mcpStdioPackage: "@example/mcp",
      mcpStdioArgs: [],
    };
    await db.insert(accountIntegrations).values(stdio);
    const patches: Partial<typeof accountIntegrations.$inferInsert>[] = [
      { mcpTransport: null },
      { mcpStdioCommand: null },
      { authType: null },
      { mcpStdioPackage: null },
      { mcpStdioArgs: null },
      { url: "https://mcp.example.test" },
      { authType: "bearer" },
      { oauthClientId: "http-only" },
      { oauthScopes: "read" },
      { oauthClientSource: "manual" },
      { oauthClientRedirectUri: "https://example.com/callback" },
      { oauthClientScope: "read" },
      { alias: null },
    ];
    for (const patch of patches) {
      await expectConstraint(
        db
          .insert(accountIntegrations)
          .values({ ...stdio, id: crypto.randomUUID(), alias: crypto.randomUUID(), ...patch }),
        "account_integrations_provider_shape_v2_check",
      );
    }
    await expectConstraint(
      db
        .update(accountIntegrations)
        .set({ mcpStdioArgs: sql`'{}'::jsonb` })
        .where(eq(accountIntegrations.id, stdio.id)),
      "account_integrations_provider_shape_v2_check",
    );
    await expectConstraint(
      db
        .update(accountIntegrations)
        .set({ mcpStdioCommand: sql`'sh'` })
        .where(eq(accountIntegrations.id, stdio.id)),
      "account_integrations_provider_shape_v2_check",
    );
    const http = {
      id: crypto.randomUUID(),
      accountId: a.accountId,
      provider: "mcp" as const,
      displayName: "HTTP MCP",
      alias: "http-shape",
      mcpTransport: "http" as const,
      url: "https://mcp.example.test",
      authType: "none" as const,
    };
    await db.insert(accountIntegrations).values(http);
    for (const patch of [
      { url: null },
      { authType: null },
      { alias: null },
      { mcpTransport: null },
      { mcpStdioCommand: "npx" as const },
      { mcpStdioPackage: "pkg" },
      { mcpStdioArgs: [] },
    ]) {
      await expectConstraint(
        db.insert(accountIntegrations).values({
          ...http,
          id: crypto.randomUUID(),
          alias: crypto.randomUUID(),
          ...patch,
        }),
        "account_integrations_provider_shape_v2_check",
      );
    }
    for (const patch of [
      { mcpTransport: "stdio" as const },
      { mcpStdioCommand: "uvx" as const },
      { mcpStdioPackage: "pkg" },
      { mcpStdioArgs: [] },
    ]) {
      await expectConstraint(
        db.insert(accountIntegrations).values({
          id: crypto.randomUUID(),
          accountId: a.accountId,
          provider: "slack",
          displayName: "Slack",
          ...patch,
        }),
        "account_integrations_provider_shape_v2_check",
      );
    }
  });

  it("enforces account integration disabled and revision shapes", async () => {
    await expectConstraint(
      db.insert(accountIntegrations).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        provider: "mcp",
        mcpTransport: "http",
        displayName: "Reason without timestamp",
        alias: "bad-disabled-shape",
        url: "https://disabled.example.test",
        authType: "none",
        disabledReason: "disconnected",
      }),
      "account_integrations_disabled_shape_check",
    );

    await expectConstraint(
      db.insert(accountIntegrations).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        provider: "mcp",
        mcpTransport: "http",
        displayName: "Negative lifecycle revision",
        alias: "bad-lifecycle-revision",
        url: "https://lifecycle.example.test",
        authType: "none",
        lifecycleRevision: -1,
      }),
      "account_integrations_lifecycle_revision_check",
    );

    await expectConstraint(
      db.insert(accountIntegrations).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        provider: "mcp",
        mcpTransport: "http",
        displayName: "Negative access revision",
        alias: "bad-access-revision",
        url: "https://access.example.test",
        authType: "none",
        accessRevision: -1,
      }),
      "account_integrations_access_revision_check",
    );
  });

  it("enforces account-local workspace and MCP alias uniqueness", async () => {
    const workspaceId = `T-${crypto.randomUUID()}`;
    const firstSlackId = crypto.randomUUID();
    await db.insert(accountIntegrations).values({
      id: firstSlackId,
      accountId: a.accountId,
      provider: "slack",
      displayName: "Slack one",
    });
    await db.insert(slackInstallationSecrets).values({
      accountIntegrationId: firstSlackId,
      accountId: a.accountId,
      provider: "slack",
      externalWorkspaceId: workspaceId,
      ...encryptSlackInstallationSecrets(firstSlackId, "xoxb-one", "secret-one"),
      botUserId: "U-one",
      selfServeClaimEnabled: true,
    });
    const secondSlackId = crypto.randomUUID();
    await db.insert(accountIntegrations).values({
      id: secondSlackId,
      accountId: a.accountId,
      provider: "slack",
      displayName: "Slack two",
    });
    await expectConstraint(
      db.insert(slackInstallationSecrets).values({
        accountIntegrationId: secondSlackId,
        accountId: a.accountId,
        provider: "slack",
        externalWorkspaceId: workspaceId,
        ...encryptSlackInstallationSecrets(secondSlackId, "xoxb-two", "secret-two"),
        botUserId: "U-two",
        selfServeClaimEnabled: true,
      }),
      "slack_installation_secrets_account_workspace_uidx",
    );

    const alias = `mcp-${crypto.randomUUID()}`;
    await db.insert(accountIntegrations).values({
      id: crypto.randomUUID(),
      accountId: a.accountId,
      provider: "mcp",
      mcpTransport: "http",
      displayName: "MCP one",
      alias,
      url: "https://one.example.test",
      authType: "none",
    });
    await expectConstraint(
      db.insert(accountIntegrations).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        provider: "mcp",
        mcpTransport: "http",
        displayName: "MCP two",
        alias,
        url: "https://two.example.test",
        authType: "none",
      }),
      "account_integrations_account_alias_uidx",
    );
  });

  it("requires MCP OAuth tokens to point at an MCP integration", async () => {
    const accountIntegrationId = crypto.randomUUID();
    await db.insert(accountIntegrations).values({
      id: accountIntegrationId,
      accountId: a.accountId,
      provider: "slack",
      displayName: "Slack token parent",
    });
    await expectConstraint(
      db.insert(integrationOauthTokens).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        provider: "slack",
        accountIntegrationId,
      }),
      "integration_oauth_tokens_provider_check",
    );
  });

  it("fences all-project access through the project's account", async () => {
    const accountIntegrationId = crypto.randomUUID();
    await db.insert(accountIntegrations).values({
      id: accountIntegrationId,
      accountId: a.accountId,
      provider: "mcp",
      mcpTransport: "http",
      displayName: "Tenant-fenced MCP",
      alias: `tenant-${accountIntegrationId}`,
      url: "https://tenant.example.test",
      authType: "none",
    });

    await expect(
      resolveAccessibleIntegration(db, {
        accountIntegrationId,
        projectId: b.projectId,
        provider: "mcp",
      }),
    ).resolves.toBeNull();
    await expect(
      resolveAccessibleIntegration(db, {
        accountIntegrationId,
        projectId: a.projectId,
        provider: "mcp",
      }),
    ).resolves.toMatchObject({ id: accountIntegrationId, accountId: a.accountId });
  });

  it("uses grant rows only for selected-project access", async () => {
    const accountIntegrationId = crypto.randomUUID();
    await db.insert(accountIntegrations).values({
      id: accountIntegrationId,
      accountId: a.accountId,
      provider: "mcp",
      mcpTransport: "http",
      accessMode: "selected_projects",
      displayName: "Selected MCP",
      alias: `selected-${accountIntegrationId}`,
      url: "https://selected.example.test",
      authType: "none",
    });

    await expect(
      resolveAccessibleIntegration(db, {
        accountIntegrationId,
        projectId: a.projectId,
        provider: "mcp",
      }),
    ).resolves.toBeNull();
    await db.insert(accountIntegrationProjects).values({
      accountIntegrationId,
      projectId: a.projectId,
      accountId: a.accountId,
    });
    await expect(
      resolveAccessibleIntegration(db, {
        accountIntegrationId,
        projectId: a.projectId,
        provider: "mcp",
      }),
    ).resolves.toMatchObject({ id: accountIntegrationId });
  });

  it("rejects cross-account links and cross-project integration bindings", async () => {
    await expectConstraint(
      db.insert(projectLinks).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        sourceProjectId: a.projectId,
        targetProjectId: b.projectId,
      }),
      "project_links_target_account_fkey",
    );

    const runtimeId = "missing-runtime";
    // Its own installation: reusing one already bound to b.projectId would trip
    // project_integrations_account_integration_project_uidx at heap-insert
    // time, before the runtime FK's after-trigger, and expectConstraint would
    // then report the wrong constraint.
    const missingRuntimeIntegrationId = crypto.randomUUID();
    await db.insert(accountIntegrations).values({
      id: missingRuntimeIntegrationId,
      accountId: b.accountId,
      provider: "slack",
      displayName: "T-wrong",
      createdBy: b.userId,
    });
    await expectConstraint(
      db.insert(projectIntegrations).values({
        id: crypto.randomUUID(),
        accountId: b.accountId,
        accountIntegrationId: missingRuntimeIntegrationId,
        projectId: b.projectId,
        runtimeId,
        workflowId: b.workflowId,
        createdBy: b.userId,
      }),
      "project_integrations_runtime_id_runtimes_id_fkey",
    );
  });

  it("keys external identities on provider user id and requires account membership", async () => {
    await db.insert(externalIdentities).values({
      id: crypto.randomUUID(),
      accountId: a.accountId,
      provider: "slack",
      externalWorkspaceId: "T1",
      externalUserId: "U123",
      userId: a.userId,
      provenance: "admin_mapping",
      mappedByUserId: a.userId,
    });
    await expectConstraint(
      db.insert(externalIdentities).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        provider: "slack",
        externalWorkspaceId: "T1",
        externalUserId: "U123",
        userId: a.userId,
        provenance: "self_serve_claim",
      }),
      "external_identities_account_workspace_user_uidx",
    );
    await expectConstraint(
      db.insert(externalIdentities).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        provider: "slack",
        externalWorkspaceId: "T1",
        externalUserId: "U-other",
        userId: b.userId,
        provenance: "admin_mapping",
        mappedByUserId: a.userId,
      }),
      "external_identities_account_member_fkey",
    );
  });

  it("leaves conversation retention null for existing/default project shape", async () => {
    const [project] = await db.select().from(projects).where(eq(projects.id, a.projectId));
    expect(project?.conversationRetentionOverrideDays).toBeNull();
  });

  /* ——— W5b: directory + claim tables ——— */

  it("keeps one project_members row per (project, user) and refuses a cross-tenant one", async () => {
    await db.insert(projectMembers).values({
      id: crypto.randomUUID(),
      accountId: a.accountId,
      projectId: a.projectId,
      userId: a.userId,
      responsibility: "pricing",
    });
    await expectConstraint(
      db.insert(projectMembers).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        projectId: a.projectId,
        userId: a.userId,
      }),
      "project_members_project_user_uidx",
    );
    // Someone else's account cannot be curated into this project.
    await expectConstraint(
      db.insert(projectMembers).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        projectId: a.projectId,
        userId: b.userId,
      }),
      "project_members_account_member_fkey",
    );
  });

  /**
   * A provider user id is only unique WITHIN a workspace, so the same id string
   * in two bound workspaces is two different humans. Dropping the workspace from
   * the key would make a lookup in workspace B return workspace A's binding.
   */
  it("scopes the identity key by workspace", async () => {
    const first = await addAccountMember(db, a.accountId, "ws-one");
    const second = await addAccountMember(db, a.accountId, "ws-two");
    const base = {
      accountId: a.accountId,
      provider: "slack" as const,
      externalUserId: "U-SHARED",
      provenance: "admin_mapping" as const,
    };
    await db
      .insert(externalIdentities)
      .values({ id: crypto.randomUUID(), ...base, externalWorkspaceId: "T-A", userId: first });
    // Same id string, other workspace, different human — must be allowed.
    await db
      .insert(externalIdentities)
      .values({ id: crypto.randomUUID(), ...base, externalWorkspaceId: "T-B", userId: second });
    await expectConstraint(
      db
        .insert(externalIdentities)
        .values({ id: crypto.randomUUID(), ...base, externalWorkspaceId: "T-A", userId: second }),
      "external_identities_account_workspace_user_uidx",
    );
  });

  it("binds one Slack identity per unc user per workspace, both directions", async () => {
    const first = await addAccountMember(db, a.accountId, "dup-one");
    const second = await addAccountMember(db, a.accountId, "dup-two");
    await db.insert(externalIdentities).values({
      id: crypto.randomUUID(),
      accountId: a.accountId,
      provider: "slack",
      externalWorkspaceId: "T1",
      externalUserId: "U-DUP-1",
      userId: first,
      provenance: "admin_mapping",
    });
    // Same Slack id, a different unc user behind it.
    await expectConstraint(
      db.insert(externalIdentities).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        provider: "slack",
        externalWorkspaceId: "T1",
        externalUserId: "U-DUP-1",
        userId: second,
        provenance: "admin_mapping",
      }),
      "external_identities_account_workspace_user_uidx",
    );
    // Same unc user, a second Slack id — the ambiguity W9 must never face.
    await expectConstraint(
      db.insert(externalIdentities).values({
        id: crypto.randomUUID(),
        accountId: a.accountId,
        provider: "slack",
        externalWorkspaceId: "T1",
        externalUserId: "U-DUP-2",
        userId: first,
        provenance: "admin_mapping",
      }),
      "external_identities_account_workspace_unc_user_uidx",
    );
    // …but the same unc user MAY hold an identity in a second workspace.
    await db.insert(externalIdentities).values({
      id: crypto.randomUUID(),
      accountId: a.accountId,
      provider: "slack",
      externalWorkspaceId: "T2",
      externalUserId: "U-DUP-2",
      userId: first,
      provenance: "admin_mapping",
    });
  });

  it("keys claims on the token hash and cascades them with the account integration", async () => {
    const { accountIntegrationId, integrationId } = await seedIntegration(db, b);
    const claim = {
      accountId: b.accountId,
      accountIntegrationId,
      originProjectId: b.projectId,
      originIntegrationId: integrationId,
      provider: "slack" as const,
      externalWorkspaceId: "T-CLAIM",
      externalUserId: "U-CLAIM",
      tokenHash: "hash-1",
      email: "claim@example.com",
      expiresAt: new Date(Date.now() + 60_000),
    };
    await db.insert(externalIdentityClaims).values({ id: crypto.randomUUID(), ...claim });
    await expectConstraint(
      db.insert(externalIdentityClaims).values({ id: crypto.randomUUID(), ...claim }),
      "external_identity_claims_token_hash_uidx",
    );
    await expectConstraint(
      db.insert(externalIdentityClaims).values({
        id: crypto.randomUUID(),
        ...claim,
        tokenHash: "hash-2",
        externalUserId: "U-CROSS-ACCOUNT",
        // An integration that belongs to another account.
        accountId: a.accountId,
      }),
      "external_identity_claims_account_integration_fkey",
    );

    // One OPEN claim per external user — the invariant that stops two
    // concurrent inbound messages minting two live tokens for one person.
    await expectConstraint(
      db.insert(externalIdentityClaims).values({
        id: crypto.randomUUID(),
        ...claim,
        tokenHash: "hash-3",
      }),
      "external_identity_claims_open_uidx",
    );
    // A consumed claim does not occupy the slot.
    await db
      .update(externalIdentityClaims)
      .set({ consumedAt: new Date() })
      .where(eq(externalIdentityClaims.tokenHash, "hash-1"));
    await db
      .insert(externalIdentityClaims)
      .values({ id: crypto.randomUUID(), ...claim, tokenHash: "hash-4" });

    await db.delete(accountIntegrations).where(eq(accountIntegrations.id, accountIntegrationId));
    const remaining = await db
      .select()
      .from(externalIdentityClaims)
      .where(eq(externalIdentityClaims.accountIntegrationId, accountIntegrationId));
    expect(remaining).toHaveLength(0);
  });
});
