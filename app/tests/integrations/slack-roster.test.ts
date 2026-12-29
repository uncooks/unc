import { seedSlackRateLimitFact } from "../helpers/slack-rate-limit-fact";
import { ulid } from "ulid";
import { asSlackAccountIntegration } from "@/server/integrations/slack/client";
import { integrationReceipts } from "@/server/db/schema";
import { normalizeSlackEvent } from "@/server/integrations/slack/normalize";
import {
  admitInboxOccurrence,
  prepareInboxAdmissionAccount,
} from "@/server/integrations/routing/admission";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import {
  registerSlackRoutingProvider,
  setSlackRoutingClientFactory,
} from "@/server/integrations/slack/routing-provider";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import { contentionRetryClock } from "@/server/db/retry";
import { runWithTickWatchdog, TickWatchdogExpiredError } from "@/server/lib/tick-watchdog";
import { DUE_WORK_CLAIM_WATCHDOG_MS } from "@/server/scheduler/due-work";
import { barrier } from "../helpers/postgres";
import { clearExternalFailureCauses } from "@/server/external-failure";
import {
  slackExternalCall,
  SlackExternalAdmissionSuperseded,
} from "@/server/integrations/slack/external-work";
import {
  externalFailureCauses,
  canvasImportRequests,
  externalFailureBlockedWork,
} from "@/server/db/schema";
import { armRosterScan } from "@/server/integrations/slack/due-work/arm";
import { slackRosterScanJob } from "@/server/integrations/slack/due-work/housekeeping";
import { runHousekeepingJob } from "../helpers/slack-housekeeping";
import type { AppDb } from "@/server/db/client";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  integrationLoopSeedDemands,
  workflows,
  roles,
  slackProjectBindingSettings,
  accountIntegrations,
  projectIntegrations,
} from "@/server/db/schema";
import { SlackApiError, type SlackUser } from "@/server/integrations/slack/client";
import {
  computeRoleNameCollisions,
  type RosterScanDeps,
  runRosterScanForInstallation,
} from "@/server/integrations/slack/roster";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSlackBinding, seedSlackIntegration } from "../helpers/slack";

async function runDueRoster(db: AppDb, deps: RosterScanDeps = {}): Promise<{ scanned: number }> {
  const candidates = await db
    .select({ id: accountIntegrations.id })
    .from(accountIntegrations)
    .innerJoin(
      projectIntegrations,
      eq(projectIntegrations.accountIntegrationId, accountIntegrations.id),
    )
    .innerJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .where(
      and(
        isNull(accountIntegrations.disabledAt),
        isNull(projectIntegrations.disabledAt),
        inArray(slackProjectBindingSettings.rosterScanState, ["pending", "running"]),
      ),
    );
  const now = deps.now?.() ?? new Date();
  await armRosterScan(
    db,
    candidates.map((row) => row.id),
    now,
  );
  return { scanned: await runHousekeepingJob(db, slackRosterScanJob(db, deps), now) };
}

function human(id: string, name: string, extra: Partial<SlackUser> = {}): SlackUser {
  return { id, name, team_id: "T1", profile: { display_name: name }, ...extra };
}

const noSleep = () => Promise.resolve();

describe("role-name collision check", () => {
  it("flags exact matches", () => {
    const warnings = computeRoleNameCollisions(["unc", "tech"], [{ name: "tech", kind: "user" }]);
    expect(warnings).toEqual([
      { roleName: "tech", workspaceName: "tech", kind: "user", match: "exact" },
    ]);
  });

  /**
   * The finding that exact-match-only misses: a live workspace had `@tech-team`
   * and `@product_team`. Slack's composer autocompletes those when a human types
   * `@tech`, so the human never produces a role mention at all — even though
   * nothing collides exactly.
   */
  it("flags prefix matches, which shadow a role in the composer's autocomplete", () => {
    const warnings = computeRoleNameCollisions(
      ["tech", "product"],
      [
        { name: "tech-team", kind: "usergroup" },
        { name: "product_team", kind: "usergroup" },
      ],
    );
    expect(warnings).toEqual([
      { roleName: "product", workspaceName: "product_team", kind: "usergroup", match: "prefix" },
      { roleName: "tech", workspaceName: "tech-team", kind: "usergroup", match: "prefix" },
    ]);
  });

  it("does not flag a workspace name that merely contains a role name", () => {
    expect(computeRoleNameCollisions(["tech"], [{ name: "fintech", kind: "user" }])).toEqual([]);
  });

  /**
   * This repo's own roles include `ts`, `ui`, `be`, `qa`. In a 50k-person
   * workspace `be` prefix-matches every ben, beth and becky, and the one
   * warning that matters drowns — the check stops working at exactly the scale
   * it was built for. Exact matching stays unconditional.
   */
  it("does not prefix-match a short role name, but still matches it exactly", () => {
    expect(
      computeRoleNameCollisions(
        ["be", "qa"],
        [
          { name: "ben", kind: "user" },
          { name: "beth", kind: "user" },
          { name: "qadir", kind: "user" },
        ],
      ),
    ).toEqual([]);
    expect(computeRoleNameCollisions(["be"], [{ name: "be", kind: "user" }])).toEqual([
      { roleName: "be", workspaceName: "be", kind: "user", match: "exact" },
    ]);
  });
});

async function scanFixture(
  client: ReturnType<typeof createFakeSlackClient>,
  deps: RosterScanDeps = {},
  options: {
    workspaceId?: string;
    beforeRead?: (settings: typeof slackProjectBindingSettings.$inferSelect) => void;
  } = {},
) {
  const { db, pglite } = await createTestDatabase();
  try {
    const project = await scaffoldTask(db, { withWorker: false });
    const { integration, binding } = await seedSlackIntegration(db, project, {
      integration: { externalWorkspaceId: options.workspaceId ?? "T1" },
    });
    async function readSettings() {
      const [row] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, binding.id));
      if (!row) throw new Error("roster fixture missing settings");
      return row;
    }
    await runRosterScanForInstallation(db, integration.id, {
      ...deps,
      sleep: noSleep,
      clientFactory: () => ({
        ...client,
        async usersList(...args) {
          if (options.beforeRead) options.beforeRead(await readSettings());
          return client.usersList(...args);
        },
        async usergroupsList(...args) {
          if (options.beforeRead) options.beforeRead(await readSettings());
          return client.usergroupsList(...args);
        },
      }),
    });
    return await readSettings();
  } finally {
    await destroyTestDatabase(pglite);
  }
}

describe("the registered workspace roster scan", () => {
  it("excludes our own bot id, so the reserved `unc` alias does not flag against itself", async () => {
    const client = createFakeSlackClient({
      listPages: [[{ ...human("U_BOT", "unc"), is_bot: true }, human("U1", "alice")]],
    });
    const result = await scanFixture(client);
    expect(result.rosterWarnings).toEqual([]);
  });

  it("excludes bots and Slackbot (which reports is_bot:false) and deleted users", async () => {
    const client = createFakeSlackClient({
      listPages: [
        [
          // Slackbot is the trap: `is_bot` is false on it, so an `is_bot`-only
          // filter leaks it into the name set.
          { id: "USLACKBOT", name: "dev", team_id: "T1", is_bot: false },
          { ...human("U2", "unc"), is_bot: true },
          { ...human("U3", "dev"), deleted: true },
          human("U4", "alice"),
        ],
      ],
    });
    const result = await scanFixture(client);
    expect(result.rosterWarnings).toEqual([]);
  });

  it("walks every page and keeps only a name set", async () => {
    const client = createFakeSlackClient({
      listPages: [
        [human("U1", "alice")],
        [human("U2", "bob")],
        [human("U3", "dev"), human("U4", "dev")],
      ],
    });
    const result = await scanFixture(client);
    expect(client.callsTo("users.list")).toHaveLength(3);
    expect(result.rosterWarnings).toHaveLength(1);
  });

  it("announces truncation rather than reporting a partial walk as clean", async () => {
    const client = createFakeSlackClient({
      listPages: [[human("U1", "alice")], [human("U2", "dev")]],
    });
    const result = await scanFixture(client, { maxPages: 1 });
    expect(result.rosterScanTruncated).toBe(true);
    expect(result.rosterWarnings).toEqual([]);
  });

  it("caps stored warnings and counts the remainder", async () => {
    const many = Array.from({ length: 80 }, (_unused, i) =>
      human(`U${String(i)}`, `dev-${String(i)}`),
    );
    const client = createFakeSlackClient({ listPages: [many] });
    const result = await scanFixture(client);
    // An uncapped jsonb column rendered wholesale makes the binding panel
    // unreadable; the overflow is counted, never silently dropped.
    expect(result.rosterWarnings).toHaveLength(50);
    expect(result.rosterWarningsOverflow).toBe(30);
  });

  it("heartbeats the claim once per page", async () => {
    const client = createFakeSlackClient({
      listPages: [[human("U1", "a")], [human("U2", "b")], [human("U3", "c")]],
    });
    const beats: number[] = [];
    let clock = Date.now();
    const settings = await scanFixture(
      client,
      { now: () => new Date(++clock) },
      {
        beforeRead(row) {
          expect(row.rosterScanState).toBe("running");
          if (!row.rosterScanStartedAt) throw new Error("roster heartbeat missing");
          beats.push(row.rosterScanStartedAt.getTime());
        },
      },
    );
    expect(settings.rosterScanState).toBe("done");
    expect(beats).toHaveLength(4); // claim, followed by one heartbeat per page
    expect(beats.slice(1).every((beat, i) => beat > (beats[i] ?? Infinity))).toBe(true);
  });

  it.each([false, true])("sends team_id only for an org-wide install (grid=%s)", async (grid) => {
    const client = createFakeSlackClient({
      authTest: { is_enterprise_install: grid, user_id: "U_BOT", team_id: "T_GRID" },
      listPages: [[human("U1", "alice")]],
    });
    await scanFixture(client, {}, { workspaceId: "T_GRID" });
    expect(client.callsTo("users.list")[0]?.args).toMatchObject({
      teamId: grid ? "T_GRID" : undefined,
    });
    expect(client.callsTo("usergroups.list")[0]?.args).toMatchObject({
      teamId: grid ? "T_GRID" : undefined,
    });
  });
});

describe("runDueRoster", () => {
  it("does not start a new seed transaction when a rollback races the claim watchdog", async () => {
    const { db, pglite } = await createTestDatabase();
    const { reconcileIntegrationLoopSeeds } =
      await import("@/server/integrations/routing/loop-seeds");
    const s = await scaffoldTask(db, { withWorker: false });
    await seedSlackIntegration(db, s);
    const reached = barrier();
    const release = barrier();
    const late = Promise.withResolvers<{ attempted: number; failed: number } | Error>();
    const runTransaction = db.transaction.bind(db);
    const transaction = vi.spyOn(db, "transaction").mockImplementationOnce((_fn, config) =>
      runTransaction(async () => {
        reached.release();
        await release.wait;
        throw Object.assign(new Error("serialization failure"), { code: "40001" });
      }, config),
    );
    const sleep = vi.spyOn(contentionRetryClock, "sleep").mockResolvedValue(undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const watchdog = runWithTickWatchdog(
      { name: "loop seed claim", deadlineMs: DUE_WORK_CLAIM_WATCHDOG_MS },
      (signal) => {
        const work = reconcileIntegrationLoopSeeds(db, { maxMs: 60_000, mode: "slack", signal });
        void work.then(late.resolve, late.resolve);
        return work;
      },
    ).catch((error: Error) => error);
    try {
      expect(await Promise.race([reached.wait.then(() => "reached"), late.promise])).toBe(
        "reached",
      );
      await vi.advanceTimersByTimeAsync(DUE_WORK_CLAIM_WATCHDOG_MS);
      const error = await watchdog;
      expect(error).toBeInstanceOf(TickWatchdogExpiredError);
      release.release();
      expect(await late.promise).toBe(error);
      expect(sleep).toHaveBeenCalledOnce();
      expect(transaction).toHaveBeenCalledOnce();
      transaction.mockRestore();
      expect(await reconcileIntegrationLoopSeeds(db, { maxMs: 60_000, mode: "slack" })).toEqual({
        attempted: 1,
        failed: 0,
      });
    } finally {
      release.release();
      await late.promise;
      vi.useRealTimers();
      transaction.mockRestore();
      sleep.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("seed semantics: real Slack observation, policy and roster refresh writers leave settled targets clean", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { reconcileIntegrationLoopSeeds } =
        await import("@/server/integrations/routing/loop-seeds");
      const { seedSlackBinding, seedSlackProjectAccess } = await import("../helpers/slack");
      const {
        persistSlackInstallationHealth,
        recordSlackInboundTelemetry,
        recordSlackAppId,
        updateSlackBindingPolicy,
      } = await import("@/server/integrations/slack/provider-storage");
      const s = await scaffoldTask(db, { withWorker: false });
      const other = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        withWorker: false,
      });
      const { integration, binding } = await seedSlackIntegration(db, s);
      await seedSlackProjectAccess(db, integration, other.projectId);
      await seedSlackBinding(db, other, integration);
      expect(await reconcileIntegrationLoopSeeds(db, { maxMs: 60_000 })).toEqual({
        attempted: 2,
        failed: 0,
      });
      const fence = {
        accountIntegrationId: integration.id,
        accountId: s.accountId,
        lifecycleRevision: integration.lifecycleRevision,
        accessRevision: integration.accessRevision,
      };
      const clean = async () => {
        expect(await db.select().from(integrationLoopSeedDemands)).toEqual([]);
      };
      await clean();
      expect(
        await persistSlackInstallationHealth(db, fence, {
          checkedAt: new Date(),
          error: null,
          workspaceName: "Refreshed workspace",
        }),
      ).toBe(true);
      await clean();
      expect(
        await recordSlackInboundTelemetry(db, fence, {
          at: new Date(),
          eventType: "message",
          channelId: "C_OBSERVATION",
        }),
      ).toBe(true);
      const applyRateLimit = await seedSlackRateLimitFact(db, fence, 12);
      expect(await applyRateLimit(db)).toEqual({ decision: "action", reason: null });
      expect(await recordSlackAppId(db, fence, "A_OBSERVATION")).toBe(true);
      await clean();
      for (const enabled of [false, true]) {
        expect(
          await updateSlackBindingPolicy(
            db,
            {
              ...fence,
              bindingId: binding.id,
              projectId: s.projectId,
              bindingRevision: binding.bindingRevision,
            },
            { taskNotificationsEnabled: enabled },
          ),
        ).toMatchObject({ changed: true });
        await clean();
      }
      const client = createFakeSlackClient({ listPages: [[human("U_OBSERVATION", "observer")]] });
      expect(
        (await runDueRoster(db, { clientFactory: () => client, sleep: noSleep })).scanned,
      ).toBe(1);
      await clean();
      expect(await reconcileIntegrationLoopSeeds(db)).toEqual({ attempted: 0, failed: 0 });
      const [original] = await db.select().from(workflows).where(eq(workflows.id, s.workflowId));
      if (!original) throw new Error("missing workflow");
      const replacementId = `replacement-${s.workflowId}`;
      await db
        .insert(workflows)
        .values({ ...original, id: replacementId, name: "New binding workflow" });
      await db
        .update(projectIntegrations)
        .set({ workflowId: replacementId })
        .where(eq(projectIntegrations.id, binding.id));
      expect(
        (await db.select().from(integrationLoopSeedDemands)).map((row) => row.projectId),
      ).toEqual([s.projectId]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("scans a pending integration and stores warnings", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedSlackIntegration(db, s);
      const client = createFakeSlackClient({
        listPages: [[human("U1", "dev-team"), human("U2", "alice")]],
        usergroups: [{ id: "S1", handle: "unc-bots", name: "unc bots" }],
      });

      const { scanned } = await runDueRoster(db, {
        clientFactory: () => client,
        sleep: noSleep,
      });
      expect(scanned).toBe(1);

      const [row] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, integration.binding.id))
        .limit(1);
      expect(row?.rosterScanState).toBe("done");
      // The scaffold has a `dev` role; `dev-team` shadows it. `unc-bots`
      // shadows the reserved coordinator alias.
      expect(row?.rosterWarnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ roleName: "dev", workspaceName: "dev-team", match: "prefix" }),
          expect.objectContaining({ roleName: "unc", workspaceName: "unc-bots", match: "prefix" }),
        ]),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses the LIVE bot id from auth.test, not just the stored one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedSlackIntegration(db, s, {
        integration: { botUserId: "U_OLD" },
      });
      // The app was reinstalled: its bot id changed, and it is named `unc`.
      const client = createFakeSlackClient({
        authTest: { user_id: "U_NEW" },
        listPages: [[{ ...human("U_NEW", "unc"), is_bot: false }]],
      });

      await runDueRoster(db, { clientFactory: () => client, sleep: noSleep });

      const [row] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, integration.binding.id))
        .limit(1);
      expect(row?.rosterWarnings).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records the Slack error code (never the token) when the walk fails", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedSlackIntegration(db, s);
      const client = createFakeSlackClient({});
      client.usersList = () => Promise.reject(new SlackApiError("users.list", "invalid_auth"));

      await expect(
        runDueRoster(db, { clientFactory: () => client, sleep: noSleep }),
      ).rejects.toThrow("invalid_auth");

      const [row] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, integration.binding.id))
        .limit(1);
      expect(row?.rosterScanState).toBe("error");
      // Slack's error CODE only. A Slack error body can echo the request, and
      // the request carries the bot token.
      expect(row?.rosterScanError).toBe("invalid_auth");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * A rate-limited large-workspace walk routinely runs past the staleness
   * threshold. Without the per-page heartbeat another instance steals the claim
   * and `stillOurs` discards the whole walk — a multi-instance deploy can thrash
   * without ever completing a scan.
   */
  it("keeps its claim across a walk longer than the staleness threshold", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedSlackIntegration(db, s);
      const client = createFakeSlackClient({
        listPages: [
          ...Array.from({ length: 9 }, (_, i) => [human(`U${i}`, "alice")]),
          [human("U_LAST", "dev-team")],
        ],
      });

      // The walk lasts 36 minutes. Each page arrives before the installation lease expires.
      let clock = new Date("2026-01-01T00:00:00Z").getTime();
      await runDueRoster(db, {
        clientFactory: () => client,
        sleep: () => {
          clock += 4 * 60_000;
          return Promise.resolve();
        },
        now: () => new Date(clock),
      });

      const [row] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, integration.binding.id))
        .limit(1);
      expect(row?.rosterScanState).toBe("done");
      expect(row?.rosterWarnings).toEqual(
        expect.arrayContaining([expect.objectContaining({ workspaceName: "dev-team" })]),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does nothing when no integration is awaiting a scan", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await seedSlackIntegration(db, s, { binding: { rosterScanState: "done" } });
      const client = createFakeSlackClient({});
      const { scanned } = await runDueRoster(db, { clientFactory: () => client });
      expect(scanned).toBe(0);
      expect(client.calls).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("only considers live roles", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await db.update(roles).set({ deletedAt: new Date() }).where(eq(roles.id, s.workerRoleId));
      const integration = await seedSlackIntegration(db, s);
      const client = createFakeSlackClient({ listPages: [[human("U1", "dev")]] });

      await runDueRoster(db, { clientFactory: () => client, sleep: noSleep });

      const [row] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, integration.binding.id))
        .limit(1);
      expect(row?.rosterWarnings).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function receiveUsergroupChange(
  db: AppDb,
  installation: Parameters<typeof asSlackAccountIntegration>[0],
) {
  registerSlackRoutingProvider(() => {
    throw new Error("group state facts must not call Slack");
  });
  try {
    const occurrence = normalizeSlackEvent({
      integration: asSlackAccountIntegration(installation),
      payload: {
        type: "event_callback",
        event_id: ulid(),
        team_id: installation.externalWorkspaceId,
        event: { type: "subteam_updated" },
      },
    });
    if (!occurrence) throw new Error("missing usergroup occurrence");
    const admitted = await db.transaction(async (tx) => {
      await prepareInboxAdmissionAccount(tx, occurrence.accountId);
      return admitInboxOccurrence(tx, occurrence);
    });
    if (!admitted.deliveryId) throw new Error("missing usergroup delivery");
    await processIntegrationDelivery(db, admitted.deliveryId);
    expect(
      await db
        .select()
        .from(integrationReceipts)
        .where(eq(integrationReceipts.id, admitted.receiptId)),
    ).toMatchObject([{ decision: "action", reason: null }]);
  } finally {
    setSlackRoutingClientFactory();
  }
}

describe("usergroup state facts", () => {
  it("re-arms a completed scan and clears its stored output", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedSlackIntegration(db, s, {
        binding: {
          rosterScanState: "done",
          rosterScanCompletedAt: new Date(),
          rosterScanError: "ratelimited",
          rosterScanTruncated: true,
          rosterWarnings: [
            { roleName: "qa", workspaceName: "qa", kind: "usergroup", match: "exact" },
          ],
          rosterWarningsOverflow: 3,
        },
      });

      await receiveUsergroupChange(db, integration.integration);

      const [row] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, integration.binding.id))
        .limit(1);
      expect(row?.rosterScanState).toBe("pending");
      // Stale warnings next to a `pending` badge tell an admin the workspace is
      // dirty on the authority of a scan that has been superseded.
      expect(row?.rosterWarnings).toEqual([]);
      expect(row?.rosterWarningsOverflow).toBe(0);
      expect(row?.rosterScanError).toBeNull();
      expect(row?.rosterScanTruncated).toBe(false);
      expect(row?.rosterScanStartedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rearms only the live project binding on a workspace group change", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const other = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        withWorker: false,
      });
      const completed = {
        rosterScanState: "done",
        rosterScanCompletedAt: new Date(),
        rosterWarnings: [
          { roleName: "qa", workspaceName: "qa", kind: "usergroup", match: "exact" },
        ],
      } satisfies Parameters<typeof seedSlackBinding>[3];
      const { integration, binding: live } = await seedSlackIntegration(db, s, {
        binding: completed,
      });
      const disabled = await seedSlackBinding(db, other, integration, {
        ...completed,
        disabledAt: new Date(),
        disabledReason: "disconnected",
      });
      const settings = (id: string) =>
        db
          .select()
          .from(slackProjectBindingSettings)
          .where(eq(slackProjectBindingSettings.projectIntegrationId, id));
      const before = await settings(disabled.id);
      expect(before).toMatchObject([completed]);

      await receiveUsergroupChange(db, integration);

      expect(await settings(live.id)).toMatchObject([
        { rosterScanState: "pending", rosterWarnings: [] },
      ]);
      expect(await settings(disabled.id)).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a single pending scan through repeated group changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedSlackIntegration(db, s, {
        binding: { rosterScanState: "pending" },
      });
      await receiveUsergroupChange(db, integration.integration);
      const demand = () =>
        db
          .select({ rosterScanDueAt: accountIntegrations.rosterScanDueAt })
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, integration.integration.id));
      const [before] = await demand();
      // An admin editing membership can emit many distinct events.
      for (let i = 0; i < 5; i += 1) {
        await receiveUsergroupChange(db, integration.integration);
      }
      const [after] = await demand();
      expect(before?.rosterScanDueAt).toBeInstanceOf(Date);
      expect(after?.rosterScanDueAt).toEqual(before?.rosterScanDueAt);
      expect(await db.select().from(slackProjectBindingSettings)).toMatchObject([
        { projectIntegrationId: integration.binding.id, rosterScanState: "pending" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not clobber a live walk's claim mid-page, and discards its stale answer", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedSlackIntegration(db, s);
      // The usergroup change lands while the walk is between pages — after it
      // claimed `running`, before it stored anything.
      let fired = false;
      const client = createFakeSlackClient({
        listPages: [[human("U1", "dev-team")], [human("U2", "alice")]],
      });
      const racing = {
        ...client,
        usersList: async (opts?: { cursor?: string; limit?: number; teamId?: string }) => {
          const page = await client.usersList(opts);
          if (!fired) {
            fired = true;
            await receiveUsergroupChange(db, integration.integration);
          }
          return page;
        },
      };

      await runDueRoster(db, { clientFactory: () => racing, sleep: noSleep });

      const [row] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, integration.binding.id))
        .limit(1);
      // The walk lost its claim, so `stillOurs()` matched nothing and its
      // warnings — computed before the group changed — were never written.
      expect(fired).toBe(true);
      // The walk itself ran to completion — it reached the usergroup half and
      // computed a `dev-team` warning; it simply no longer owned the row.
      expect(client.callsTo("usergroups.list")).toHaveLength(1);
      expect(row?.rosterScanState).toBe("pending");
      expect(row?.rosterWarnings).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Slack external failure budgets", () => {
  it.each(
    [false, true].flatMap((tombstone) =>
      [false, true].flatMap((injectedClock) =>
        [false, true].map((owner) => ({ tombstone, injectedClock, owner })),
      ),
    ),
  )(
    "single-read Slack admission (tombstone=$tombstone, clock=$injectedClock, owner=$owner)",
    async ({ tombstone, injectedClock, owner }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await scaffoldTask(db, { withWorker: false });
        const { integration } = await seedSlackIntegration(db, fixture);
        if (tombstone) {
          await expect(
            slackExternalCall(db, integration, "slack_housekeeping", "auth.test", () =>
              Promise.reject(new SlackApiError("auth.test", "network_error")),
            ),
          ).rejects.toThrow();
          await clearExternalFailureCauses(
            db,
            { accountId: fixture.accountId, credentialKey: `slack:${integration.id}` },
            "user_retry",
          );
        }
        const counter = createSqlStatementCounter();
        const restore = instrumentPgliteStatements(pglite, counter);
        try {
          await counter.run(
            {
              key: JSON.stringify([
                fixture.accountId,
                "slack",
                `integration:${integration.id}`,
                "slack_housekeeping:auth.test",
                `slack:${integration.id}`,
              ]),
              lease: `test:${integration.accessRevision}`,
            },
            () =>
              slackExternalCall(
                db,
                integration,
                "slack_housekeeping",
                "auth.test",
                () => Promise.resolve("healthy"),
                owner
                  ? {
                      workKind: "account_integrations",
                      workId: integration.id,
                      ...(injectedClock ? { now: new Date() } : {}),
                    }
                  : injectedClock
                    ? { now: new Date() }
                    : undefined,
              ),
          );
          expect(counter.counts()).toMatchObject({
            statements: 1,
            reads: 1,
            writes: 0,
            locks: 0,
            transactions: 0,
            commits: 0,
            rollbacks: 0,
            savepoints: 0,
            releases: 0,
          });
        } finally {
          restore();
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["slack_housekeeping", "slack_canvas_sync", "slack_canvas_import"] as const)(
    "%s blocks a new unit without another Slack call",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await scaffoldTask(db, { withWorker: false });
        const { integration } = await seedSlackIntegration(db, fixture);
        if (kind === "slack_canvas_import")
          await db.insert(canvasImportRequests).values({
            id: "sibling",
            accountId: fixture.accountId,
            projectId: fixture.projectId,
            hostTaskId: fixture.taskId,
            accountIntegrationId: integration.id,
            projectIntegrationId: (await db.select().from(projectIntegrations))[0]?.id ?? "missing",
            externalWorkspaceId: integration.externalWorkspaceId,
            canvasId: "FTEST",
            requestedByUserId: fixture.userId,
            requesterExternalUserId: "U1",
            channelId: "C1",
            messageTs: "1.0",
            threadTs: "1.0",
          });
        const operation = kind === "slack_housekeeping" ? "users.list" : "files.info";
        let calls = 0;
        const run = () => {
          calls++;
          return Promise.reject(new SlackApiError("test", "invalid_auth"));
        };
        await expect(slackExternalCall(db, integration, kind, operation, run)).rejects.toThrow();
        await expect(slackExternalCall(db, integration, kind, operation, run)).rejects.toThrow();
        expect(calls).toBe(1);
        const [cause] = await db.select().from(externalFailureCauses);
        expect(cause?.blockedAt).toBeInstanceOf(Date);
        expect(cause?.message).not.toContain("test");
        if (kind === "slack_canvas_import") {
          expect((await db.select().from(canvasImportRequests))[0]).toMatchObject({
            state: "failed",
            failureCode: "external_cause_blocked",
          });
          expect(
            (await db.select().from(externalFailureBlockedWork)).find(
              (link) => link.workKind === "canvas_import_requests" && link.workId === "sibling",
            ),
          ).toMatchObject({ taskId: fixture.taskId, projectId: fixture.projectId });
          await clearExternalFailureCauses(
            db,
            { accountId: fixture.accountId, credentialKey: `slack:${integration.id}` },
            "test rotation",
          );
          expect((await db.select().from(canvasImportRequests))[0]).toMatchObject({
            state: "pending",
            failureCode: null,
            attempts: 0,
          });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("pending-unblock owner links suppress even a healthy tombstone without provider I/O", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, f);
      await expect(
        slackExternalCall(db, integration, "slack_housekeeping", "auth.test", () =>
          Promise.reject(new SlackApiError("auth.test", "network_error")),
        ),
      ).rejects.toThrow();
      await clearExternalFailureCauses(
        db,
        { accountId: f.accountId, credentialKey: `slack:${integration.id}` },
        "user_retry",
      );
      const [cause] = await db.select().from(externalFailureCauses);
      if (!cause) throw new Error("missing reset episode");
      await db.insert(externalFailureBlockedWork).values({
        causeId: cause.id,
        workKind: "account_integrations",
        workId: integration.id,
        blockedAt: new Date(),
        unblockPendingAt: new Date(),
        unblockEpisode: cause.episode,
      });
      let calls = 0;
      await expect(
        slackExternalCall(
          db,
          integration,
          "slack_housekeeping",
          "auth.test",
          () => {
            calls++;
            return Promise.resolve({});
          },
          { workKind: "account_integrations", workId: integration.id },
        ),
      ).rejects.toBeInstanceOf(SlackExternalAdmissionSuperseded);
      expect(calls).toBe(0);
      expect(await db.select().from(externalFailureBlockedWork)).toHaveLength(1);
      expect((await db.select().from(externalFailureCauses))[0]).toMatchObject({
        firstFailedAt: null,
        blockedAt: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("settles and revives teardown metadata independently of roster metadata", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, fixture);
      await expect(
        slackExternalCall(
          db,
          integration,
          "slack_housekeeping",
          "auth.revoke",
          () => Promise.reject(new SlackApiError("private", "missing_scope")),
          { workKind: "account_integrations", workId: integration.id },
        ),
      ).rejects.toThrow();
      const [blocked] = await db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, integration.id));
      expect(blocked?.teardownRetryGaveUpAt).toBeInstanceOf(Date);
      expect(blocked?.rosterRetryGaveUpAt).toBeNull();
      await clearExternalFailureCauses(
        db,
        { accountId: fixture.accountId, credentialKey: `slack:${integration.id}` },
        "test rotation",
      );
      const [reset] = await db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, integration.id));
      expect(reset?.teardownRetryGaveUpAt).toBeNull();
      expect(reset?.teardownRetryLastError).toBeNull();
      expect(reset?.teardownNextAttemptAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("defers a stale credential revision before creating a failure episode", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, fixture);
      let calls = 0;
      await expect(
        slackExternalCall(
          db,
          { ...integration, accessRevision: integration.accessRevision - 1 },
          "slack_housekeeping",
          "users.list",
          () => {
            calls++;
            return Promise.resolve({});
          },
          {
            workKind: "account_integrations",
            workId: integration.id,
          },
        ),
      ).rejects.toBeInstanceOf(SlackExternalAdmissionSuperseded);
      expect(calls).toBe(0);
      expect(await db.select().from(externalFailureCauses)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("discards a permanent response from an admission cleared during its call", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, fixture);
      await expect(
        slackExternalCall(db, integration, "slack_housekeeping", "usergroups.list", () =>
          Promise.reject(new SlackApiError("usergroups.list", "network_error")),
        ),
      ).rejects.toThrow();
      await expect(
        slackExternalCall(db, integration, "slack_housekeeping", "usergroups.list", async () => {
          await clearExternalFailureCauses(
            db,
            { accountId: fixture.accountId, credentialKey: `slack:${integration.id}` },
            "test rotation",
          );
          throw new SlackApiError("private", "invalid_auth");
        }),
      ).rejects.toBeInstanceOf(SlackExternalAdmissionSuperseded);
      expect((await db.select().from(externalFailureCauses))[0]).toMatchObject({
        firstFailedAt: null,
        blockedAt: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("unit rejections create no shared episode; transient units inherit the old cause deadline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      const { integration } = await seedSlackIntegration(db, fixture);
      const now = new Date();
      await expect(
        slackExternalCall(db, integration, "slack_canvas_import", "files.info", () =>
          Promise.reject(new SlackApiError("files.info", "http_404", 404)),
        ),
      ).rejects.toThrow();
      expect(await db.select().from(externalFailureCauses)).toHaveLength(0);
      await expect(
        slackExternalCall(db, integration, "slack_canvas_import", "files.info", () =>
          Promise.reject(new SlackApiError("files.info", "network_error")),
        ),
      ).rejects.toThrow();
      const old = new Date(now.getTime() - 86400001);
      await db.update(externalFailureCauses).set({ firstFailedAt: old });
      let calls = 0;
      await expect(
        slackExternalCall(db, integration, "slack_canvas_import", "files.info", () => {
          calls++;
          return Promise.resolve({});
        }),
      ).rejects.toThrow();
      expect(calls).toBe(0);
      expect((await db.select().from(externalFailureCauses))[0]?.firstFailedAt).toEqual(old);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
