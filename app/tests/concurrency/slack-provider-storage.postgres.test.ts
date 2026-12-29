import { seedSlackRateLimitFact } from "../helpers/slack-rate-limit-fact";
import { directoryRouter } from "@/server/trpc/routers/directory";
import { runtimeRouter } from "@/server/trpc/routers/runtime";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { projectIntegrations, runtimes, members, workflows } from "@/server/db/schema";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { taskChannels } from "@/server/db/schema";
import { decryptSlackBotToken } from "@/server/app-secrets";
import { markAccountHardDeletionStarted } from "@/server/engine/hard-delete";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  accountIntegrationProjects,
  accountIntegrations,
  slackInstallationSecrets,
  slackProjectBindingSettings,
} from "@/server/db/schema";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import {
  SlackCanvasAuthorityError,
  slackCanvasInstallationFence,
} from "@/server/integrations/slack/canvas-authority";
import {
  disconnectSlackInstallationStorage,
  loadSlackAccountIntegration,
  persistSlackInstallationHealth,
  rearmSlackRosterBindings,
  recordSlackAppId,
  recordSlackInboundTelemetry,
  rotateSlackInstallationStorage,
  setSlackInstallationPolicy,
} from "@/server/integrations/slack/provider-storage";
import { scanOneAccountIntegration } from "@/server/integrations/slack/roster";
import { revokeSlackAccountInstallationsForDeletion } from "@/server/integrations/slack/teardown";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { installTriggerGate, nowaitProbe } from "../helpers/postgres-lock-probes";
import {
  bindTaskToSlackConversation,
  seedSlackTaskChannel,
  seedSlackIntegration,
} from "../helpers/slack";

function routingContext(
  actor: PostgresSession,
  scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
) {
  const now = new Date();
  return {
    db: actor.db,
    session: {
      session: {
        id: "routing-session",
        userId: scaffold.userId,
        expiresAt: new Date(now.getTime() + 86400000),
        token: "test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "Routing user",
        email: `${scaffold.userId}@example.test`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

async function rotateWithAuthority(...args: Parameters<typeof rotateSlackInstallationStorage>) {
  await lockAccountNotDeleting(args[0], args[1].accountId);
  return rotateSlackInstallationStorage(...args);
}

describePostgres("Slack provider storage authority", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  const originalFake = process.env.UNC_SLACK_FAKE;

  beforeEach(async () => {
    process.env.UNC_SLACK_FAKE = "1";
    env = await createPostgresTestEnv({ label: "slack_storage", schema: { kind: "app" } });
    first = await env.session("Slack provider writer one");
    second = await env.session("Slack provider writer two");
  }, 180_000);

  afterEach(async () => {
    await env.destroy();
    if (originalFake === undefined) delete process.env.UNC_SLACK_FAKE;
    else process.env.UNC_SLACK_FAKE = originalFake;
  });

  it("refuses roster completion after disconnect changes its authority", async () => {
    const scaffold = await scaffoldTask(first.db, {
      withWorker: false,
      taskNumber: 9575,
      taskSlug: "roster-disconnect-fence",
    });
    const seeded = await seedSlackIntegration(first.db, scaffold);
    const integration = await loadSlackAccountIntegration(first.db, seeded.integration.id);
    if (!integration) throw new Error("Slack integration fixture missing");

    const authStarted = barrier();
    const releaseAuth = barrier();
    const client = createFakeSlackClient({
      authTest: { user_id: integration.botUserId, team_id: integration.externalWorkspaceId },
      listPages: [[]],
    });
    const realAuthTest = client.authTest.bind(client);
    client.authTest = async () => {
      authStarted.release();
      await releaseAuth.wait;
      return realAuthTest();
    };
    const scan = scanOneAccountIntegration(first.db, integration, {
      clientFactory: () => client,
      sleep: () => Promise.resolve(),
    });
    await authStarted.wait;

    await expect(
      disconnectSlackInstallationStorage(second.db, {
        accountIntegrationId: integration.id,
        accountId: integration.accountId,
        lifecycleRevision: integration.lifecycleRevision,
        accessRevision: integration.accessRevision,
      }),
    ).resolves.toMatchObject({ accountIntegrationId: integration.id });
    releaseAuth.release();
    await expect(scan).resolves.toBe(true);

    const [settings] = await first.db
      .select({ state: slackProjectBindingSettings.rosterScanState })
      .from(slackProjectBindingSettings)
      .where(eq(slackProjectBindingSettings.projectIntegrationId, seeded.binding.id));
    expect(settings?.state).not.toBe("done");
  }, 180_000);

  it("serializes account deletion after rotation and rejects a later token generation", async () => {
    const scaffold = await scaffoldTask(first.db, {
      withWorker: false,
      taskNumber: 9576,
      taskSlug: "rotation-account-delete-fence",
    });
    const seeded = await seedSlackIntegration(first.db, scaffold);
    const integration = await loadSlackAccountIntegration(first.db, seeded.integration.id);
    if (!integration) throw new Error("Slack integration fixture missing");

    const rotationReady = barrier();
    const releaseRotation = barrier();
    const rotation = first.db.transaction(async (tx) => {
      const rotated = await rotateWithAuthority(
        tx,
        {
          accountIntegrationId: integration.id,
          accountId: integration.accountId,
          lifecycleRevision: integration.lifecycleRevision,
          accessRevision: integration.accessRevision,
        },
        {
          botToken: "xoxb-rotated-before-delete",
          signingSecret: "rotated-signing-secret",
          botUserId: integration.botUserId,
          externalWorkspaceName: "Rotated workspace",
          checkedAt: new Date("2026-09-01T10:00:00.000Z"),
        },
      );
      rotationReady.release();
      await releaseRotation.wait;
      return rotated;
    });
    await Promise.race([rotationReady.wait, rotation.then(() => true)]);

    // Account deletion starts its clock, then revokes, as the deletion pipeline does.
    const deletion = (async () => {
      await second.db.transaction((tx) => markAccountHardDeletionStarted(tx, scaffold.accountId));
      return revokeSlackAccountInstallationsForDeletion(second.db, scaffold.accountId);
    })();
    await env.waitUntilBlocked(second);
    releaseRotation.release();
    await expect(rotation).resolves.toMatchObject({ botToken: "xoxb-rotated-before-delete" });
    await expect(deletion).resolves.toEqual({ abandoned: [], shared: [] });

    const [authority] = await first.db
      .select({
        lifecycleRevision: accountIntegrations.lifecycleRevision,
        accessRevision: accountIntegrations.accessRevision,
        disabledAt: accountIntegrations.disabledAt,
        teardownPendingAt: accountIntegrations.teardownPendingAt,
        botToken: slackInstallationSecrets.botToken,
      })
      .from(accountIntegrations)
      .innerJoin(
        slackInstallationSecrets,
        eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
      )
      .where(eq(accountIntegrations.id, integration.id));
    if (!authority) throw new Error("deleted Slack authority missing before cascade");
    expect(authority.botToken).toMatch(/^as1\.test\./);
    expect(decryptSlackBotToken(integration.id, authority.botToken)).toBe(
      "xoxb-rotated-before-delete",
    );
    expect(authority.disabledAt).not.toBeNull();
    expect(authority.teardownPendingAt).not.toBeNull();

    await expect(
      first.db.transaction((tx) =>
        rotateWithAuthority(
          tx,
          {
            accountIntegrationId: integration.id,
            accountId: integration.accountId,
            lifecycleRevision: authority.lifecycleRevision,
            accessRevision: authority.accessRevision,
          },
          {
            botToken: "xoxb-orphaned",
            signingSecret: "orphaned-signing-secret",
            botUserId: integration.botUserId,
            externalWorkspaceName: null,
            checkedAt: new Date("2026-09-01T10:01:00.000Z"),
          },
        ),
      ),
    ).rejects.toMatchObject({ code: "account_deletion_started" });
  }, 180_000);

  it("rejects installation and binding writers queued behind credential rotation", async () => {
    const scaffold = await scaffoldTask(first.db, {
      withWorker: false,
      taskNumber: 9577,
      taskSlug: "rotation-stale-provider-writers",
    });
    const seeded = await seedSlackIntegration(first.db, scaffold);
    const integration = await loadSlackAccountIntegration(first.db, seeded.integration.id);
    if (!integration) throw new Error("Slack integration fixture missing");
    const installationFence = {
      accountIntegrationId: integration.id,
      accountId: integration.accountId,
      lifecycleRevision: integration.lifecycleRevision,
      accessRevision: integration.accessRevision,
    };

    const applyRateLimit = await seedSlackRateLimitFact(second.db, installationFence, 123);
    const rotationReady = barrier();
    const releaseRotation = barrier();
    const rotation = first.db.transaction(async (tx) => {
      const rotated = await rotateWithAuthority(tx, installationFence, {
        botToken: "xoxb-writer-race",
        signingSecret: "writer-race-secret",
        botUserId: integration.botUserId,
        externalWorkspaceName: null,
        checkedAt: new Date("2026-09-01T11:00:00.000Z"),
      });
      rotationReady.release();
      await releaseRotation.wait;
      return rotated;
    });
    await Promise.race([rotationReady.wait, rotation.then(() => true)]);

    const staleWrites = Promise.all([
      recordSlackInboundTelemetry(second.db, installationFence, {
        at: new Date("2026-09-01T11:00:01.000Z"),
        eventType: "message",
        channelId: "C_STALE",
      }),
      applyRateLimit(second.db),
      recordSlackAppId(second.db, installationFence, "A_STALE"),
      persistSlackInstallationHealth(second.db, installationFence, {
        checkedAt: new Date("2026-09-01T11:00:01.000Z"),
        error: "invalid_auth",
      }),
      setSlackInstallationPolicy(second.db, installationFence, {
        selfServeClaimEnabled: false,
      }),
      rearmSlackRosterBindings(
        second.db,
        installationFence,
        [
          {
            bindingId: seeded.binding.id,
            bindingRevision: seeded.binding.bindingRevision,
            projectId: scaffold.projectId,
          },
        ],
        true,
      ),
    ]);
    await env.waitUntilBlocked(second);
    releaseRotation.release();
    await expect(rotation).resolves.not.toBeNull();
    await expect(staleWrites).resolves.toEqual([
      false,
      { decision: "ignored", reason: "stale_state_fact" },
      false,
      false,
      null,
      false,
    ]);

    const [storage] = await first.db
      .select({
        appId: slackInstallationSecrets.appId,
        healthError: slackInstallationSecrets.healthError,
        selfServeClaimEnabled: slackInstallationSecrets.selfServeClaimEnabled,
        lastInboundEventAt: slackInstallationSecrets.lastInboundEventAt,
        rateLimitedAt: slackInstallationSecrets.rateLimitedAt,
      })
      .from(slackInstallationSecrets)
      .where(eq(slackInstallationSecrets.accountIntegrationId, integration.id));
    expect(storage).toMatchObject({
      appId: null,
      healthError: null,
      selfServeClaimEnabled: true,
      lastInboundEventAt: null,
      rateLimitedAt: null,
    });
  }, 180_000);

  it("rejects revision-zero authority after access revoke and regrant advances to revision two", async () => {
    const scaffold = await scaffoldTask(first.db, {
      withWorker: false,
      taskNumber: 9578,
      taskSlug: "access-revision-aba",
    });
    const seeded = await seedSlackIntegration(first.db, scaffold);
    await bindTaskToSlackConversation(first.db, scaffold, seeded.binding);
    const ref = await seedSlackTaskChannel(first.db, scaffold, {
      channel: "C_ACCESS_ABA",
      ts: "1700000000.000100",
    });
    const stale = await loadSlackBindingContext(first.db, {
      bindingId: seeded.binding.id,
      projectId: scaffold.projectId,
    });
    if (!stale) throw new Error("captured Slack context missing");
    expect(stale.integration.accessRevision).toBe(0);

    await first.db.transaction(async (tx) => {
      await tx
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, stale.integration.id))
        .for("update");
      await tx
        .delete(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.accountIntegrationId, stale.integration.id));
      await tx
        .update(accountIntegrations)
        .set({ accessRevision: 1 })
        .where(eq(accountIntegrations.id, stale.integration.id));
    });
    await first.db.transaction(async (tx) => {
      await tx
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, stale.integration.id))
        .for("update");
      await tx.insert(accountIntegrationProjects).values({
        accountId: stale.integration.accountId,
        accountIntegrationId: stale.integration.id,
        projectId: scaffold.projectId,
      });
      await tx
        .update(accountIntegrations)
        .set({ accessRevision: 2 })
        .where(eq(accountIntegrations.id, stale.integration.id));
    });

    const staleFence = {
      accountIntegrationId: stale.integration.id,
      accountId: stale.integration.accountId,
      lifecycleRevision: stale.integration.lifecycleRevision,
      accessRevision: stale.integration.accessRevision,
    };
    await expect(
      first.db.transaction((tx) =>
        slackCanvasInstallationFence({
          ...staleFence,
          externalWorkspaceId: stale.integration.externalWorkspaceId,
          projectIntegrationId: stale.binding.id,
          projectId: stale.project.id,
          bindingRevision: stale.binding.bindingRevision,
        }).acquire(tx),
      ),
    ).rejects.toBeInstanceOf(SlackCanvasAuthorityError);

    expect(
      (await first.db.select().from(taskChannels).where(eq(taskChannels.id, ref.id)))[0]
        ?.accessRevision,
    ).toBe(0);
    await expect(
      rearmSlackRosterBindings(
        second.db,
        staleFence,
        [
          {
            bindingId: stale.binding.id,
            bindingRevision: stale.binding.bindingRevision,
            projectId: stale.project.id,
          },
        ],
        true,
      ),
    ).resolves.toBe(false);
  }, 180_000);

  /**
   * Rotation and disconnect lock the bindings, then their projects FOR NO KEY
   * UPDATE. Counter and serial FK rechecks (KEY SHARE) on the project pass;
   * FOR SHARE readers of the project and the binding still wait.
   */
  async function expectBindingLocksLetFkThrough(
    prober: PostgresSession,
    projectId: string,
    bindingId: string,
  ): Promise<void> {
    expect(
      await nowaitProbe(prober, `SELECT 1 FROM projects WHERE id = $1 FOR KEY SHARE NOWAIT`, [
        projectId,
      ]),
    ).toBe("acquired");
    expect(
      await nowaitProbe(prober, `SELECT 1 FROM projects WHERE id = $1 FOR SHARE NOWAIT`, [
        projectId,
      ]),
    ).toBe("locked");
    expect(
      await nowaitProbe(
        prober,
        `SELECT 1 FROM slack_project_binding_settings WHERE project_integration_id = $1 FOR SHARE NOWAIT`,
        [bindingId],
      ),
    ).toBe("locked");
  }

  it("rotation holds its project without blocking FK checks", async () => {
    const scaffold = await scaffoldTask(first.db, {
      withWorker: false,
      taskNumber: 9580,
      taskSlug: "rotation-project-lock-mode",
    });
    const seeded = await seedSlackIntegration(first.db, scaffold);
    const integration = await loadSlackAccountIntegration(first.db, seeded.integration.id);
    if (!integration) throw new Error("Slack integration fixture missing");
    const prober = await env.session("Slack lock prober");

    const parked = barrier();
    const release = barrier();
    const rotation = first.db.transaction(async (tx) => {
      const rotated = await rotateWithAuthority(
        tx,
        {
          accountIntegrationId: integration.id,
          accountId: integration.accountId,
          lifecycleRevision: integration.lifecycleRevision,
          accessRevision: integration.accessRevision,
        },
        {
          botToken: "xoxb-lock-mode",
          signingSecret: "lock-mode-secret",
          botUserId: integration.botUserId,
          externalWorkspaceName: null,
          checkedAt: new Date("2026-09-01T12:00:00.000Z"),
        },
      );
      parked.release();
      await release.wait;
      return rotated;
    });
    await Promise.race([parked.wait, rotation.then(() => true)]);
    try {
      await expectBindingLocksLetFkThrough(prober, scaffold.projectId, seeded.binding.id);
    } finally {
      release.release();
    }
    await expect(rotation).resolves.not.toBeNull();
  }, 180_000);

  it("disconnect holds its project without blocking FK checks", async () => {
    const scaffold = await scaffoldTask(first.db, {
      withWorker: false,
      taskNumber: 9581,
      taskSlug: "disconnect-project-lock-mode",
    });
    const seeded = await seedSlackIntegration(first.db, scaffold);
    const integration = await loadSlackAccountIntegration(first.db, seeded.integration.id);
    if (!integration) throw new Error("Slack integration fixture missing");
    const keeper = await env.session("Slack gate keeper");
    const prober = await env.session("Slack lock prober");
    const gate = await installTriggerGate(
      keeper,
      "slack_installation_secrets",
      "UPDATE",
      `NEW.account_integration_id = '${integration.id}'`,
    );
    await gate.close();
    const disconnect = disconnectSlackInstallationStorage(second.db, {
      accountIntegrationId: integration.id,
      accountId: integration.accountId,
      lifecycleRevision: integration.lifecycleRevision,
      accessRevision: integration.accessRevision,
    });
    try {
      await env.waitUntilBlocked(second);
      await expectBindingLocksLetFkThrough(prober, scaffold.projectId, seeded.binding.id);
    } finally {
      await gate.open();
    }
    await expect(disconnect).resolves.toMatchObject({ accountIntegrationId: integration.id });
    await gate.drop();
  }, 180_000);
  it("runtime routing bind rechecks scope after a concurrent runtime change", async () => {
    const scaffold = await scaffoldTask(first.db);
    const seeded = await seedSlackIntegration(first.db, scaffold);
    const foreign = await scaffoldTask(first.db);
    const { runtimeId } = await createTestRuntime(first.db, {
      accountId: scaffold.accountId,
      assigneeUserId: scaffold.userId,
    });
    const changed = barrier(),
      release = barrier();
    const mutation = first.db.transaction(async (tx) => {
      await tx
        .update(runtimes)
        .set({ accountId: foreign.accountId })
        .where(eq(runtimes.id, runtimeId));
      changed.release();
      await release.wait;
    });
    await changed.wait;
    const binding = directoryRouter
      .createCaller(routingContext(second, scaffold))
      .updateIntegrationSettings({
        projectId: scaffold.projectId,
        integrationId: seeded.binding.id,
        runtimeId,
        workflowId: scaffold.workflowId,
      });
    const observed = Promise.allSettled([binding]);
    try {
      expect(await env.waitUntilBlocked(second, { operation: binding })).toContain(first.pid);
    } finally {
      release.release();
    }
    await mutation;
    expect((await observed)[0]).toMatchObject({
      status: "rejected",
      reason: { message: "runtime_ineligible" },
    });
  }, 180_000);

  it("runtime routing bind holds owner membership through commit", async () => {
    const scaffold = await scaffoldTask(first.db);
    const seeded = await seedSlackIntegration(first.db, scaffold);
    const { runtimeId } = await createTestRuntime(first.db, {
      accountId: scaffold.accountId,
      assigneeUserId: scaffold.userId,
    });
    const keeper = await env.session("routing bind gate");
    const gate = await installTriggerGate(
      keeper,
      "project_integrations",
      "UPDATE",
      `NEW.id = '${seeded.binding.id}'`,
    );
    await gate.close();
    const binding = directoryRouter
      .createCaller(routingContext(second, scaffold))
      .updateIntegrationSettings({
        projectId: scaffold.projectId,
        integrationId: seeded.binding.id,
        runtimeId,
        workflowId: scaffold.workflowId,
      });
    const bound = Promise.allSettled([binding]);
    await env.waitUntilBlocked(second, { operation: binding });
    const remove = first.db.delete(members).where(eq(members.userId, scaffold.userId));
    const removed = Promise.allSettled([remove]);
    try {
      expect(await env.waitUntilBlocked(first, { operation: remove })).toContain(second.pid);
    } finally {
      await gate.open();
    }
    expect((await bound)[0].status).toBe("fulfilled");
    expect((await removed)[0].status).toBe("fulfilled");
    await gate.drop();
  }, 180_000);

  it("runtime delete waits behind a binding before taking its runtime lock without deadlocking", async () => {
    const scaffold = await scaffoldTask(first.db);
    const seeded = await seedSlackIntegration(first.db, scaffold);
    const runtimeId = seeded.binding.runtimeId;
    if (!runtimeId) throw new Error("runtime missing");
    const deleter = await env.session("routing runtime deleter");
    const locked = barrier(),
      release = barrier();
    const hold = first.db.transaction(async (tx) => {
      await tx.select().from(workflows).where(eq(workflows.id, scaffold.workflowId)).for("update");
      locked.release();
      await release.wait;
    });
    await locked.wait;
    const binding = directoryRouter
      .createCaller(routingContext(second, scaffold))
      .editProjectBinding({
        accountIntegrationId: seeded.integration.id,
        projectId: scaffold.projectId,
        runtimeId,
        workflowId: scaffold.workflowId,
        bindingRevision: seeded.binding.bindingRevision,
        taskNotificationsEnabled: true,
      });
    const bound = Promise.allSettled([binding]);
    await env.waitUntilBlocked(second, { operation: binding });
    const deletion = runtimeRouter
      .createCaller(routingContext(deleter, scaffold))
      .delete({ id: runtimeId });
    const deleted = Promise.allSettled([deletion]);
    try {
      expect(await env.waitUntilBlocked(deleter, { operation: deletion })).toContain(second.pid);
    } finally {
      release.release();
    }
    await hold;
    expect((await bound)[0].status).toBe("fulfilled");
    expect((await deleted)[0].status).toBe("fulfilled");
    const [saved] = await first.db
      .select()
      .from(projectIntegrations)
      .where(eq(projectIntegrations.id, seeded.binding.id));
    expect(saved?.runtimeId).toBeNull();
  }, 180_000);
  it("runtime routing bind refuses a runtime deleted after preflight", async () => {
    const scaffold = await scaffoldTask(first.db);
    const seeded = await seedSlackIntegration(first.db, scaffold);
    const runtimeId = seeded.binding.runtimeId;
    if (!runtimeId) throw new Error("runtime missing");
    const changed = barrier(),
      release = barrier();
    const deletion = first.db.transaction(async (tx) => {
      await tx.delete(runtimes).where(eq(runtimes.id, runtimeId));
      changed.release();
      await release.wait;
    });
    await changed.wait;
    const binding = directoryRouter
      .createCaller(routingContext(second, scaffold))
      .updateIntegrationSettings({
        projectId: scaffold.projectId,
        integrationId: seeded.binding.id,
        runtimeId,
        workflowId: scaffold.workflowId,
      });
    const observed = Promise.allSettled([binding]);
    try {
      expect(await env.waitUntilBlocked(second, { operation: binding })).toContain(first.pid);
    } finally {
      release.release();
    }
    await deletion;
    expect((await observed)[0]).toMatchObject({
      status: "rejected",
      reason: { message: "no_runtime_bound" },
    });
  }, 180_000);
});
