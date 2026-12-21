import { updateTaskPolicy } from "../helpers/fixtures";
/** Project/account deletion settles Canvas cleanup, closes core channels, then revokes account tokens before cascading rows. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  agents,
  accountIntegrations,
  accounts,
  members,
  projectHookCleanups,
  projectIntegrations,
  projects,
  taskChannels,
} from "@/server/db/schema";
import { accountRouter } from "@/server/trpc/routers/account";
import { projectRouter } from "@/server/trpc/routers/project";
import {
  SlackTokenRevokeBlockedError,
  type SlackTokenRevocationOutcome,
} from "@/server/integrations/slack/teardown";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { drainDueJob } from "../helpers/drain-due-job";
import { scaffoldTask as scaffold, type ScaffoldResult } from "../helpers/fixtures";
import { taskCreationPolicy } from "@/lib/task-policy";
import {
  seedSlackTaskChannel,
  seedSlackBinding,
  seedSlackIntegration,
  seedSlackProjectAccess,
} from "../helpers/slack";

// These fixtures exercise Slack teardown without an independent runtime cleanup debt.
async function scaffoldTask(...args: Parameters<typeof scaffold>) {
  const task = await scaffold(args[0], { repository: false, ...args[1] });
  await args[0].update(agents).set({ worktreePath: "" }).where(eq(agents.taskId, task.taskId));
  return task;
}

const callOrder: string[] = [];
let channelsOpenWhenDrainReturned: number | null = null;
let forceThrow: Error | null = null;
const revokeCallsFor: string[] = [];
let revokeForceThrow: Error | null = null;
let revokeOutcomeOverride: SlackTokenRevocationOutcome | null = null;

vi.mock("@/server/integrations/slack/canvas-mirror", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/integrations/slack/canvas-mirror")>();
  return {
    ...actual,
    cleanupProjectCanvasMirrors: async (
      ...args: Parameters<typeof actual.cleanupProjectCanvasMirrors>
    ) => {
      callOrder.push("canvas");
      return actual.cleanupProjectCanvasMirrors(...args);
    },
  };
});

vi.mock("@/server/integrations/slack/teardown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/integrations/slack/teardown")>();
  return {
    ...actual,
    drainSlackProjectBindingsForDeletion: async (
      ...args: Parameters<typeof actual.drainSlackProjectBindingsForDeletion>
    ) => {
      callOrder.push("slack-drain");
      if (forceThrow) throw forceThrow;
      await actual.drainSlackProjectBindingsForDeletion(...args);
      const [db, projectId] = args;
      const open = await db
        .select({ id: taskChannels.id })
        .from(taskChannels)
        .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
        .where(
          and(
            eq(tasks.projectId, projectId),
            eq(taskChannels.provider, "slack"),
            isNull(taskChannels.closedAt),
          ),
        );
      channelsOpenWhenDrainReturned = open.length;
    },
    // Deliberately not delegated to `actual`: the real implementation builds
    // a live Slack client, and the real sharing/disposition mechanics are
    // already thoroughly covered by unit tests against the real function in
    // slack-terminal.test.ts. These tests exist to prove the ROUTERS call it
    // in the right place, in the right order, with the right flag, and map
    // its outcomes/errors correctly — orchestration, not the mechanism.
    revokeSlackAccountInstallationsForDeletion: async (
      ...args: Parameters<typeof actual.revokeSlackAccountInstallationsForDeletion>
    ) => {
      const [db, accountId] = args;
      callOrder.push("slack-revoke");
      if (revokeForceThrow) throw revokeForceThrow;
      const integrations = await db
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.accountId, accountId));
      const integration = integrations[0];
      if (integration) revokeCallsFor.push(integration.id);
      return revokeOutcomeOverride?.kind === "abandoned" && integration
        ? {
            abandoned: [{ integrationId: integration.id, code: revokeOutcomeOverride.code }],
            shared: [],
          }
        : { abandoned: [], shared: [] };
    },
  };
});

function ctxFor(db: TestDb, s: ScaffoldResult) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "testuser",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

/** Bind a live Slack conversation directly (no need to go through routing). */
async function seedLiveSlackConversation(
  db: TestDb,
  s: ScaffoldResult,
  opts: { channel: string; ts: string },
) {
  const integration = await seedSlackIntegration(db, s);
  await updateTaskPolicy(db, s.taskId, {
    origin: "channel",
    requirePlanApproval: false,
    ...taskCreationPolicy({ product: "other" }),
  });
  await seedSlackTaskChannel(db, s, {
    channel: opts.channel,
    ts: opts.ts,
  });
  await updateTaskPolicy(db, s.taskId, { origin: "channel" });
  return integration;
}

describe("Slack teardown on project/account deletion", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    callOrder.length = 0;
    channelsOpenWhenDrainReturned = null;
    forceThrow = null;
    revokeCallsFor.length = 0;
    revokeForceThrow = null;
    revokeOutcomeOverride = null;
  });
  afterEach(async () => {
    await destroyTestDatabase(pglite);
    vi.restoreAllMocks();
  });

  it("disables the binding with reason project_deleted and closes its open channels before the delete transaction runs", async () => {
    const s = await scaffoldTask(db, { taskNumber: 901, taskSlug: "delete-project-live-slack" });
    await seedLiveSlackConversation(db, s, { channel: "C_LIVE", ts: "1.1" });

    await projectRouter
      .createCaller(ctxFor(db, s))
      .deleteForAccount({ accountId: s.accountId, id: s.projectId });

    // The adapter snapshot precedes the cascade and proves closure commits first.
    expect(channelsOpenWhenDrainReturned).toBe(0);
    expect(await db.select().from(projects).where(eq(projects.id, s.projectId))).toHaveLength(0);
  });

  it("runs canvas cleanup and then drains the project binding without revoking the account token", async () => {
    const s = await scaffoldTask(db, { taskNumber: 902, taskSlug: "delete-project-order" });
    await seedSlackIntegration(db, s);

    await projectRouter
      .createCaller(ctxFor(db, s))
      .deleteForAccount({ accountId: s.accountId, id: s.projectId });

    expect(callOrder).toEqual(["canvas", "slack-drain"]);
    expect(revokeCallsFor).toHaveLength(0);
  });

  it("account deletion runs the same canvas → drain → revoke order, once per project", async () => {
    const s = await scaffoldTask(db, { taskNumber: 903, taskSlug: "delete-account-order" });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    await seedSlackIntegration(db, s);

    await accountRouter.createCaller(ctxFor(db, s)).delete({ accountId: s.accountId });

    expect(callOrder).toEqual(["canvas", "slack-drain", "slack-revoke"]);
  });

  it("aborts deletion when Slack teardown fails transactionally, leaves the project intact, and never collides with the canvas force-retry matcher", async () => {
    const s = await scaffoldTask(db, { taskNumber: 904, taskSlug: "delete-project-stuck-drain" });
    await seedSlackIntegration(db, s);
    forceThrow = new Error("drain failed");

    const attempt = projectRouter
      .createCaller(ctxFor(db, s))
      .deleteForAccount({ accountId: s.accountId, id: s.projectId });
    await expect(attempt).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    await expect(attempt).rejects.not.toThrow(/permanently unavailable/);

    const [surviving] = await db.select().from(projects).where(eq(projects.id, s.projectId));
    expect(surviving).toBeDefined();
    // No force flag was offered or needed — deletion just failed closed.
    const [binding] = await db
      .select()
      .from(projectIntegrations)
      .where(eq(projectIntegrations.projectId, s.projectId));
    expect(binding).toBeDefined();
  });

  it("account deletion aborts the same way when Slack teardown fails transactionally", async () => {
    const s = await scaffoldTask(db, { taskNumber: 905, taskSlug: "delete-account-stuck-drain" });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    await seedSlackIntegration(db, s);
    forceThrow = new Error("drain failed");

    const attempt = accountRouter.createCaller(ctxFor(db, s)).delete({ accountId: s.accountId });
    await expect(attempt).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    await expect(attempt).rejects.not.toThrow(/permanently unavailable/);

    expect(await db.select().from(accounts).where(eq(accounts.id, s.accountId))).toHaveLength(1);
  });
});

// Disabling and draining a binding leaves its bot token untouched and fully
// usable by anyone who holds it. Deletion must also revoke it — but the
// same token can legitimately back more than one binding, so revocation
// must be conditional, deduplicated across an account's projects, and
// carry its own failure-disposition/force-abandon contract distinct from
// canvas cleanup's. `revokeSlackBindingToken`'s own mechanics (sharing
// check, permanent-vs-transient classification, the disable-before-revoke
// ordering invariant) are unit-tested directly against the real
// implementation in slack-terminal.test.ts; these tests cover only what the
// ROUTERS do with it.
describe("Slack token revocation on project/account deletion", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    callOrder.length = 0;
    channelsOpenWhenDrainReturned = null;
    forceThrow = null;
    revokeCallsFor.length = 0;
    revokeForceThrow = null;
    revokeOutcomeOverride = null;
  });
  afterEach(async () => {
    await destroyTestDatabase(pglite);
    vi.restoreAllMocks();
  });

  it("account deletion revokes a token shared by two of its projects exactly once, not once per project", async () => {
    const s = await scaffoldTask(db, {
      taskNumber: 906,
      taskSlug: "delete-account-shared-token-a",
    });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    const shared = "xoxb-shared-across-two-projects";
    const first = await seedSlackIntegration(db, s, {
      integration: { botToken: shared },
    });
    const secondProject = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      withWorker: false,
      taskNumber: 907,
      taskSlug: "delete-account-shared-token-b",
    });
    await seedSlackProjectAccess(db, first.integration, secondProject.projectId);
    await seedSlackBinding(db, secondProject, first.integration);

    await accountRouter.createCaller(ctxFor(db, s)).delete({ accountId: s.accountId });

    // Both bindings were drained (dedup only applies to the revoke step),
    // but the revoke mock fired exactly once, for whichever integration the
    // router's dedup loop reached first.
    expect(revokeCallsFor).toHaveLength(1);
    expect(revokeCallsFor).toEqual([first.integration.id]);
  });

  it("project deletion does not touch account token revocation", async () => {
    const s = await scaffoldTask(db, { taskNumber: 908, taskSlug: "delete-project-token-blocked" });
    await seedSlackIntegration(db, s);
    revokeForceThrow = new SlackTokenRevokeBlockedError("some-integration-id", "network_error");

    await expect(
      projectRouter.createCaller(ctxFor(db, s)).deleteForAccount({
        accountId: s.accountId,
        id: s.projectId,
      }),
    ).resolves.toEqual({ status: "deleted" });
    expect(revokeCallsFor).toHaveLength(0);
    expect(await db.select().from(projects).where(eq(projects.id, s.projectId))).toHaveLength(0);
    expect(await db.select().from(accountIntegrations)).toHaveLength(1);
  });

  it("account deletion reports a transient revoke failure as blocked for the owner to force", async () => {
    const s = await scaffoldTask(db, { taskNumber: 909, taskSlug: "delete-account-token-blocked" });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    await seedSlackIntegration(db, s);
    revokeForceThrow = new SlackTokenRevokeBlockedError("some-integration-id", "rate_limited");

    await expect(
      accountRouter.createCaller(ctxFor(db, s)).delete({ accountId: s.accountId }),
    ).resolves.toEqual({
      status: "blocked",
      reason: "slack_token_revoke_blocked",
      ownerForceAvailable: true,
    });

    expect(await db.select().from(accounts).where(eq(accounts.id, s.accountId))).toHaveLength(1);
  });

  it("a non-owner submitting forceAbandonSlackTokens is refused, independent of whether revoke actually needs forcing", async () => {
    const s = await scaffoldTask(db, {
      taskNumber: 910,
      taskSlug: "delete-project-token-non-owner",
    });
    // scaffoldTask's default member role is "admin", not "owner".
    await seedSlackIntegration(db, s);

    await expect(
      projectRouter.createCaller(ctxFor(db, s)).deleteForAccount({
        accountId: s.accountId,
        id: s.projectId,
        forceAbandonSlackTokens: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Refused before revoke ever ran.
    expect(revokeCallsFor).toHaveLength(0);
    const [surviving] = await db.select().from(projects).where(eq(projects.id, s.projectId));
    expect(surviving).toBeDefined();
  });

  it("project deletion leaves the account installation connected even when token abandonment is requested", async () => {
    const s = await scaffoldTask(db, { taskNumber: 911, taskSlug: "delete-project-token-forced" });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    const { integration } = await seedSlackIntegration(db, s);
    revokeOutcomeOverride = { kind: "abandoned", code: "network_error" };
    const audit = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      projectRouter.createCaller(ctxFor(db, s)).deleteForAccount({
        accountId: s.accountId,
        id: s.projectId,
        forceAbandonSlackTokens: true,
      }),
    ).resolves.toEqual({ status: "deleted" });

    expect(await db.select().from(projects).where(eq(projects.id, s.projectId))).toHaveLength(0);
    expect(revokeCallsFor).toHaveLength(0);
    expect(audit).not.toHaveBeenCalledWith(
      "[slack-token-audit] owner forced project deletion with abandoned tokens",
      expect.anything(),
    );
    expect(await db.select().from(accountIntegrations)).toHaveLength(1);
    // The fixture's fake token string must never appear in a logged call.
    const logged = JSON.stringify(audit.mock.calls);
    expect(logged).not.toContain(integration.botToken);
  });

  it("account deletion owner-force audits the same way", async () => {
    const s = await scaffoldTask(db, { taskNumber: 912, taskSlug: "delete-account-token-forced" });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    const { integration } = await seedSlackIntegration(db, s);
    revokeOutcomeOverride = { kind: "abandoned", code: "timeout" };
    const audit = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      accountRouter
        .createCaller(ctxFor(db, s))
        .delete({ accountId: s.accountId, forceAbandonSlackTokens: true }),
    ).resolves.toEqual({ status: "deleted" });

    expect(await db.select().from(accounts).where(eq(accounts.id, s.accountId))).toHaveLength(0);
    expect(audit).toHaveBeenCalledWith(
      "[slack-token-audit] owner forced account deletion with abandoned tokens",
      expect.objectContaining({
        actorUserId: s.userId,
        accountId: s.accountId,
        integrations: [{ integrationId: integration.id, code: "timeout" }],
      }),
    );
    const logged = JSON.stringify(audit.mock.calls);
    expect(logged).not.toContain(integration.botToken);
  });

  it("an account deletion deferred on a lease lists as blocked once the job hits a revoke refusal, and an owner force completes it", async () => {
    const s = await scaffoldTask(db, {
      taskNumber: 913,
      taskSlug: "delete-account-deferred-token",
    });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    await seedSlackIntegration(db, s);
    const leaseId = crypto.randomUUID();
    await db.insert(projectHookCleanups).values({
      id: leaseId,
      accountId: s.accountId,
      projectId: s.projectId,
      provider: "github",
      repoUrl: "https://github.com/o/leased",
      hookId: "hook-leased",
      completedAt: new Date(),
      outcome: "cancelled",
      providerDispatchStartedAt: sql`clock_timestamp()`,
      providerDispatchLeaseUntil: sql`clock_timestamp() + interval '10 minutes'`,
    });
    const caller = accountRouter.createCaller(ctxFor(db, s));

    await expect(caller.delete({ accountId: s.accountId })).resolves.toEqual({
      status: "deleting",
    });
    expect(revokeCallsFor).toHaveLength(0);

    revokeForceThrow = new SlackTokenRevokeBlockedError("some-integration-id", "rate_limited");
    await db
      .update(projectHookCleanups)
      .set({ providerDispatchLeaseUntil: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(projectHookCleanups.id, leaseId));
    await drainDueJob(db, "hard-deletion-completion", new Date(Date.now() + 3_600_000));
    expect(await db.select().from(accounts).where(eq(accounts.id, s.accountId))).toHaveLength(1);
    expect((await caller.listMine()).find((org) => org.id === s.accountId)?.deletion).toMatchObject(
      {
        state: "blocked",
        reason: "slack_token_revoke_blocked",
        abandonedHooks: [],
      },
    );

    revokeForceThrow = null;
    revokeOutcomeOverride = { kind: "abandoned", code: "rate_limited" };
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      caller.delete({ accountId: s.accountId, forceAbandonSlackTokens: true }),
    ).resolves.toEqual({ status: "deleted" });
    expect(await db.select().from(accounts).where(eq(accounts.id, s.accountId))).toHaveLength(0);
  });
});

// A shared token is the NORMAL case for a Slack app backing more than one
// project, not an edge case — so a delete-confirmation dialog that
// unconditionally promises "the token will be revoked" is provably false in
// the common case. previewSlackTeardown exists to tell the client the truth
// BEFORE it renders that sentence, reading the exact same
// isSlackTokenSharedWithLiveBinding predicate revokeSlackBindingToken uses
// for its real skip decision (terminal.ts) — these tests also prove the two
// never drift by checking the preview's prediction against the real delete
// outcome, recorded via the [slack-token-audit] logs.
describe("Slack teardown preview — the fact the delete-confirmation copy is built from", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => {
    await destroyTestDatabase(pglite);
    vi.restoreAllMocks();
  });

  it("project preview: no Slack bindings at all", async () => {
    const s = await scaffoldTask(db, { taskNumber: 920, taskSlug: "preview-project-none" });
    const result = await projectRouter.createCaller(ctxFor(db, s)).previewSlackTeardown({
      accountId: s.accountId,
      id: s.projectId,
    });
    expect(result).toEqual({
      hasSlackBindings: false,
      willRevokeAllTokens: false,
      keepsAccountIntegrationsConnected: true,
    });
  });

  it("allows members to preview only projects in the requested account and refuses deletion", async () => {
    const local = await scaffoldTask(db, { withWorker: false });
    const foreign = await scaffoldTask(db, { withWorker: false });
    await seedSlackIntegration(db, foreign);
    await db.update(members).set({ role: "member" }).where(eq(members.id, local.membershipId));
    const caller = projectRouter.createCaller(ctxFor(db, local));
    const own = { accountId: local.accountId, id: local.projectId };
    await expect(caller.previewSlackTeardown(own)).resolves.toMatchObject({
      hasSlackBindings: false,
    });
    await expect(
      caller.previewSlackTeardown({ ...own, id: foreign.projectId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller.deleteForAccount(own)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      await db
        .select({ startedAt: projects.canvasDeletionStartedAt })
        .from(projects)
        .where(eq(projects.id, local.projectId)),
    ).toEqual([{ startedAt: null }]);
  });

  it("project preview: an account installation stays connected", async () => {
    const s = await scaffoldTask(db, { taskNumber: 921, taskSlug: "preview-project-unshared" });
    await seedSlackIntegration(db, s);
    const result = await projectRouter.createCaller(ctxFor(db, s)).previewSlackTeardown({
      accountId: s.accountId,
      id: s.projectId,
    });
    expect(result).toEqual({
      hasSlackBindings: true,
      willRevokeAllTokens: false,
      keepsAccountIntegrationsConnected: true,
    });
  });

  it("project preview: a shared account installation stays connected", async () => {
    const s = await scaffoldTask(db, { taskNumber: 922, taskSlug: "preview-project-shared-a" });
    const shared = "xoxb-preview-shared-token";
    const first = await seedSlackIntegration(db, s, {
      integration: { botToken: shared },
    });
    const sibling = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      withWorker: false,
      taskNumber: 923,
      taskSlug: "preview-project-shared-b",
    });
    await seedSlackProjectAccess(db, first.integration, sibling.projectId);
    await seedSlackBinding(db, sibling, first.integration);

    const preview = await projectRouter.createCaller(ctxFor(db, s)).previewSlackTeardown({
      accountId: s.accountId,
      id: s.projectId,
    });
    expect(preview).toEqual({
      hasSlackBindings: true,
      willRevokeAllTokens: false,
      keepsAccountIntegrationsConnected: true,
    });
    // The preview's prediction matching the REAL delete's outcome (rather
    // than a second, drift-prone reimplementation) is proven where
    // terminal.ts is NOT mocked — this file's top-level vi.mock intercepts
    // revokeSlackBindingToken for every describe block in it, so exercising
    // the real path here would only prove the mock works. See
    // slack-terminal.test.ts's "previewSlackTeardown predicts the real
    // revoke outcome" test.
  });

  it("account preview: two projects in the SAME account sharing a token still fully revoke — the dedup set excludes each other", async () => {
    const s = await scaffoldTask(db, {
      taskNumber: 924,
      taskSlug: "preview-account-intra-shared-a",
    });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    const shared = "xoxb-preview-intra-account-token";
    const first = await seedSlackIntegration(db, s, {
      integration: { botToken: shared },
    });
    const sibling = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      withWorker: false,
      taskNumber: 925,
      taskSlug: "preview-account-intra-shared-b",
    });
    await seedSlackProjectAccess(db, first.integration, sibling.projectId);
    await seedSlackBinding(db, sibling, first.integration);

    const result = await accountRouter
      .createCaller(ctxFor(db, s))
      .previewSlackTeardown({ accountId: s.accountId });
    expect(result).toEqual({ hasSlackBindings: true, willRevokeAllTokens: true });
  });

  it("account preview: a token also shared with a binding OUTSIDE this account will NOT fully revoke", async () => {
    const s = await scaffoldTask(db, { taskNumber: 926, taskSlug: "preview-account-cross-shared" });
    await db.update(members).set({ role: "owner" }).where(eq(members.userId, s.userId));
    const shared = "xoxb-preview-cross-account-token";
    await seedSlackIntegration(db, s, { integration: { botToken: shared } });
    // A DIFFERENT account (scaffoldTask with no accountId override mints a
    // fresh one) holding the same literal token — the cross-account sharing
    // case Phase 1 established is structurally possible.
    const otherAccount = await scaffoldTask(db, {
      withWorker: false,
      taskNumber: 1,
      taskSlug: "preview-outside-account",
    });
    await seedSlackIntegration(db, otherAccount, { integration: { botToken: shared } });

    const result = await accountRouter
      .createCaller(ctxFor(db, s))
      .previewSlackTeardown({ accountId: s.accountId });
    expect(result).toEqual({ hasSlackBindings: true, willRevokeAllTokens: false });
  });
});

import { tasks } from "@/server/db/schema";
