import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listAccessibleIntegrations,
  resolveAccessibleIntegration,
  lockProviderSystemBindingContext,
} from "@/server/integrations/access";
import * as appSecrets from "@/server/app-secrets";
import {
  readSlackRoutingBinding,
  createSlackRoutingResolution,
  readSlackRoutingBindingRuntime,
} from "@/server/integrations/slack/routing-authority";
import { readSlackCanvasChannelAuthority } from "@/server/integrations/slack/canvas-authority";
import {
  SlackCanvasAuthorityError,
  slackCanvasInstallationFence,
} from "@/server/integrations/slack/canvas-authority";
import {
  accountIntegrationProjects,
  accountIntegrations,
  projectIntegrations,
  slackInstallationSecrets,
  slackProjectBindingSettings,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import {
  seedSlackAccountIntegration,
  seedSlackIntegration,
  seedSlackTaskChannel,
  seedSlackProjectAccess,
} from "../helpers/slack";

describe("account integration access", () => {
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"] | undefined;

  afterEach(async () => {
    await destroyTestDatabase(pglite);
    pglite = undefined;
    vi.restoreAllMocks();
  });

  it("resolves routing and Canvas authority with no credentials and exact scoped lookup budgets", async () => {
    const created = await createTestDatabase();
    pglite = created.pglite;
    const project = await scaffoldTask(created.db, { withWorker: false });
    const { integration, binding } = await seedSlackIntegration(created.db, project);
    const channel = await seedSlackTaskChannel(created.db, project, {
      channel: "C_AUTHORITY",
      ts: "1.1",
    });
    const { db, queries } = observeTestDatabase(pglite);
    const bot = vi.spyOn(appSecrets, "decryptSlackBotToken");
    const signing = vi.spyOn(appSecrets, "decryptSlackSigningSecret");
    const args = [project.accountId, integration.id, project.projectId] as const;
    const routing = createSlackRoutingResolution(db);
    const context = await readSlackRoutingBinding(db, ...args, routing);
    expect(context).toMatchObject({
      integration: { id: integration.id },
      binding: { id: binding.id },
    });
    expect(queries).toHaveLength(1);
    expect(await readSlackRoutingBinding(db, ...args, routing)).toBe(context);
    expect(queries).toHaveLength(1);
    expect(context?.integration).not.toHaveProperty("botToken");
    expect(context?.integration).not.toHaveProperty("signingSecret");
    expect(context?.binding).not.toHaveProperty("rosterWarnings");
    // A new resolution must re-acquire authority, not reuse the previous phase.
    await readSlackRoutingBinding(db, ...args, createSlackRoutingResolution(db));
    expect(queries).toHaveLength(2);
    expect(
      await readSlackRoutingBinding(db, "foreign-account", integration.id, project.projectId),
    ).toBeNull();
    expect(queries).toHaveLength(3);
    queries.length = 0;
    const authority = await readSlackCanvasChannelAuthority(db, {
      taskId: project.taskId,
      channelId: channel.id,
      actorUserId: project.userId,
    });
    expect(authority?.installation.accountIntegrationId).toBe(integration.id);
    // Channel + scoped binding + disable evidence + membership + actor mapping.
    expect(queries).toHaveLength(5);
    expect(queries.map(({ sql }) => sql).join("\n")).not.toMatch(
      /bot_token|signing_secret|roster_warnings|retry_not_before/,
    );
    queries.length = 0;
    expect(
      await db.transaction((tx) =>
        lockProviderSystemBindingContext(tx, {
          provider: "slack",
          accountIntegrationId: integration.id,
          bindingId: binding.id,
          projectId: project.projectId,
          lifecycleRevision: integration.lifecycleRevision,
          accessRevision: integration.accessRevision,
          bindingRevision: binding.bindingRevision,
        }),
      ),
    ).toMatchObject({ binding: { id: binding.id } });
    // Installation, Slack storage, binding, settings, project and grant; logger excludes BEGIN/COMMIT.
    expect(queries).toHaveLength(6);
    expect(queries.map(({ sql }) => sql).join("\n")).not.toMatch(/bot_token|signing_secret/);
    expect(bot).not.toHaveBeenCalled();
    expect(signing).not.toHaveBeenCalled();
    // Client operations still hydrate the current credentials explicitly.
    expect(await readSlackRoutingBindingRuntime(db, ...args)).toMatchObject({
      integration: { botToken: integration.botToken, signingSecret: integration.signingSecret },
    });
    expect(bot).toHaveBeenCalledTimes(1);
    expect(signing).toHaveBeenCalledTimes(1);
  });

  it("rechecks production authority health, grants, disable state and rotation under the lock", async () => {
    const created = await createTestDatabase();
    pglite = created.pglite;
    const project = await scaffoldTask(created.db, { withWorker: false });
    const { integration, binding } = await seedSlackIntegration(created.db, project, {
      integration: { accessMode: "selected_projects" },
    });
    const target = {
      accountIntegrationId: integration.id,
      bindingId: binding.id,
      projectId: project.projectId,
      lifecycleRevision: integration.lifecycleRevision,
      accessRevision: integration.accessRevision,
      bindingRevision: binding.bindingRevision,
    };
    const bot = vi.spyOn(appSecrets, "decryptSlackBotToken");
    const signing = vi.spyOn(appSecrets, "decryptSlackSigningSecret");
    const load = () =>
      readSlackRoutingBinding(created.db, project.accountId, integration.id, project.projectId);
    const lock = (override = {}) =>
      created.db.transaction((tx) =>
        lockProviderSystemBindingContext(tx, {
          provider: "slack",
          ...target,
          ...override,
        }),
      );
    expect(await lock()).toMatchObject({ binding: { id: binding.id } });
    for (const key of ["lifecycleRevision", "accessRevision", "bindingRevision"] as const) {
      expect(await lock({ [key]: target[key] + 1 })).toBeNull();
    }
    await created.db
      .update(slackInstallationSecrets)
      .set({ healthError: "unhealthy" })
      .where(eq(slackInstallationSecrets.accountIntegrationId, integration.id));
    expect(await load()).toBeNull();
    expect(await lock()).toBeNull();
    await created.db
      .update(slackInstallationSecrets)
      .set({ healthError: null, healthCheckedAt: null })
      .where(eq(slackInstallationSecrets.accountIntegrationId, integration.id));
    expect(await load()).toBeNull();
    expect(await lock()).toBeNull();
    await created.db
      .update(slackInstallationSecrets)
      .set({ healthCheckedAt: new Date() })
      .where(eq(slackInstallationSecrets.accountIntegrationId, integration.id));
    await created.db
      .update(projectIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "revoked" })
      .where(eq(projectIntegrations.id, binding.id));
    expect(await load()).toBeNull();
    expect(await lock()).toBeNull();
    await created.db
      .update(projectIntegrations)
      .set({ disabledAt: null, disabledReason: null })
      .where(eq(projectIntegrations.id, binding.id));
    await created.db
      .update(accountIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "disconnected" })
      .where(eq(accountIntegrations.id, integration.id));
    expect(await load()).toBeNull();
    expect(await lock()).toBeNull();
    await created.db
      .update(accountIntegrations)
      .set({
        disabledAt: null,
        disabledReason: null,
        lifecycleRevision: integration.lifecycleRevision + 1,
      })
      .where(eq(accountIntegrations.id, integration.id));
    expect((await load())?.integration.lifecycleRevision).toBe(integration.lifecycleRevision + 1);
    expect(await lock()).toBeNull();
    expect(await lock({ lifecycleRevision: integration.lifecycleRevision + 1 })).not.toBeNull();
    await created.db
      .delete(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.accountIntegrationId, integration.id));
    expect(await load()).toBeNull();
    expect(await lock({ lifecycleRevision: integration.lifecycleRevision + 1 })).toBeNull();
    expect(bot).not.toHaveBeenCalled();
    expect(signing).not.toHaveBeenCalled();
  });

  it.each(["installation", "binding"] as const)(
    "refuses missing %s child storage without decrypting",
    async (child) => {
      const created = await createTestDatabase();
      pglite = created.pglite;
      const project = await scaffoldTask(created.db, { withWorker: false });
      const { integration, binding } = await seedSlackIntegration(created.db, project);
      if (child === "installation") {
        await created.db
          .delete(slackInstallationSecrets)
          .where(eq(slackInstallationSecrets.accountIntegrationId, integration.id));
      } else {
        await created.db
          .delete(slackProjectBindingSettings)
          .where(eq(slackProjectBindingSettings.projectIntegrationId, binding.id));
      }
      const bot = vi.spyOn(appSecrets, "decryptSlackBotToken");
      const signing = vi.spyOn(appSecrets, "decryptSlackSigningSecret");
      expect(
        await readSlackRoutingBinding(
          created.db,
          project.accountId,
          integration.id,
          project.projectId,
        ),
      ).toBeNull();
      expect(
        await created.db.transaction((tx) =>
          lockProviderSystemBindingContext(tx, {
            provider: "slack",
            accountIntegrationId: integration.id,
            bindingId: binding.id,
            projectId: project.projectId,
            lifecycleRevision: integration.lifecycleRevision,
            accessRevision: integration.accessRevision,
            bindingRevision: binding.bindingRevision,
          }),
        ),
      ).toBeNull();
      expect(bot).not.toHaveBeenCalled();
      expect(signing).not.toHaveBeenCalled();
    },
  );

  it("requires an explicit grant in selected-project mode", async () => {
    const created = await createTestDatabase();
    pglite = created.pglite;
    const project = await scaffoldTask(created.db, { withWorker: false });
    const { integration } = await seedSlackIntegration(created.db, project, {
      integration: { accessMode: "selected_projects" },
      grantDefaultProject: false,
    });

    expect(
      await resolveAccessibleIntegration(created.db, {
        accountIntegrationId: integration.id,
        projectId: project.projectId,
        provider: "slack",
      }),
    ).toBeNull();

    await seedSlackProjectAccess(created.db, integration, project.projectId);
    expect(
      await resolveAccessibleIntegration(created.db, {
        accountIntegrationId: integration.id,
        projectId: project.projectId,
        provider: "slack",
      }),
    ).toMatchObject({ id: integration.id });
  });

  it("lists all-projects and granted selected-project integrations but omits disabled ones", async () => {
    const created = await createTestDatabase();
    pglite = created.pglite;
    const project = await scaffoldTask(created.db, { withWorker: false });
    const { integration: allProjects } = await seedSlackIntegration(created.db, project);
    const selected = await seedSlackAccountIntegration(created.db, project, {
      accessMode: "selected_projects",
      displayName: "Selected workspace",
      externalWorkspaceId: "T_SELECTED",
      defaultProjectId: null,
    });
    await seedSlackProjectAccess(created.db, selected, project.projectId);
    await seedSlackAccountIntegration(created.db, project, {
      displayName: "Disabled workspace",
      externalWorkspaceId: "T_DISABLED",
      defaultProjectId: null,
      disabledAt: new Date(),
      disabledReason: "disconnected",
    });

    const rows = await listAccessibleIntegrations(created.db, {
      projectId: project.projectId,
      provider: "slack",
    });
    expect(rows.map((row) => row.id).sort()).toEqual([allProjects.id, selected.id].sort());
  });

  it("locks a matching binding context and rejects stale lifecycle, access, or binding revisions", async () => {
    const created = await createTestDatabase();
    pglite = created.pglite;
    const project = await scaffoldTask(created.db, { withWorker: false });
    const { integration, binding } = await seedSlackIntegration(created.db, project);
    const target = {
      accountIntegrationId: integration.id,
      accountId: integration.accountId,
      externalWorkspaceId: integration.externalWorkspaceId,
      projectIntegrationId: binding.id,
      projectId: project.projectId,
      lifecycleRevision: integration.lifecycleRevision,
      accessRevision: integration.accessRevision,
      bindingRevision: binding.bindingRevision,
    };

    await expect(
      created.db.transaction((tx) => slackCanvasInstallationFence(target).acquire(tx)),
    ).resolves.toBeUndefined();
    await expect(
      created.db.transaction((tx) =>
        slackCanvasInstallationFence({
          ...target,
          lifecycleRevision: target.lifecycleRevision + 1,
        }).acquire(tx),
      ),
    ).rejects.toBeInstanceOf(SlackCanvasAuthorityError);
    await expect(
      created.db.transaction((tx) =>
        slackCanvasInstallationFence({
          ...target,
          accessRevision: target.accessRevision + 1,
        }).acquire(tx),
      ),
    ).rejects.toBeInstanceOf(SlackCanvasAuthorityError);
    await expect(
      created.db.transaction((tx) =>
        slackCanvasInstallationFence({
          ...target,
          bindingRevision: target.bindingRevision + 1,
        }).acquire(tx),
      ),
    ).rejects.toBeInstanceOf(SlackCanvasAuthorityError);
  });

  it("fails a captured binding context closed after selected-project access narrows", async () => {
    const created = await createTestDatabase();
    pglite = created.pglite;
    const project = await scaffoldTask(created.db, { withWorker: false });
    const { integration, binding } = await seedSlackIntegration(created.db, project, {
      integration: { accessMode: "selected_projects" },
    });

    await created.db
      .delete(accountIntegrationProjects)
      .where(
        and(
          eq(accountIntegrationProjects.accountIntegrationId, integration.id),
          eq(accountIntegrationProjects.projectId, project.projectId),
        ),
      );

    await expect(
      created.db.transaction((tx) =>
        slackCanvasInstallationFence({
          accountIntegrationId: integration.id,
          accountId: integration.accountId,
          externalWorkspaceId: integration.externalWorkspaceId,
          projectIntegrationId: binding.id,
          projectId: project.projectId,
          lifecycleRevision: integration.lifecycleRevision,
          accessRevision: integration.accessRevision,
          bindingRevision: binding.bindingRevision,
        }).acquire(tx),
      ),
    ).rejects.toBeInstanceOf(SlackCanvasAuthorityError);
  });

  it("refuses a cross-account project even in all-projects mode", async () => {
    const created = await createTestDatabase();
    pglite = created.pglite;
    const ownerProject = await scaffoldTask(created.db, { withWorker: false });
    const foreignProject = await scaffoldTask(created.db, { withWorker: false });
    const { integration } = await seedSlackIntegration(created.db, ownerProject);

    expect(
      await resolveAccessibleIntegration(created.db, {
        accountIntegrationId: integration.id,
        projectId: foreignProject.projectId,
        provider: "slack",
      }),
    ).toBeNull();
    expect(
      await listAccessibleIntegrations(created.db, {
        projectId: foreignProject.projectId,
        provider: "slack",
      }),
    ).toEqual([]);
  });
});
