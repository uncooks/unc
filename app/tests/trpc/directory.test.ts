import { attachFixtureRepository } from "../helpers/fixtures";
import { unverifiedPat } from "../helpers/secrets";
import { seedTaskOwners } from "../helpers/fixtures";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
} from "@/server/db/schema";
import { readWakeBot } from "@/server/integrations/routing/wake-bots";
import { disableInstallationForStateFact } from "@/server/integrations/slack/state-facts";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { seedSlackIntegration } from "../helpers/slack";
import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import {
  accountIntegrationProjects,
  accountIntegrationEntities,
  projectWakeBots,
} from "@/server/db/schema";
import type { SlackUser } from "@/server/integrations/slack/client";
import { GitProviderError } from "@/server/git/errors";
import { RuntimeRequiredError } from "@/server/git/runtime-required";

const { resolveUser } = vi.hoisted(() => ({ resolveUser: vi.fn() }));
vi.mock("@/server/git/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/git/provider")>()),
  createForgeUserLookupProvider: () => ({ resolveUser }),
}));
import { requireFixtureValue as required } from "../helpers/slack-core";
import { createSlackCoreHarness, slackCoreMessage, SLACK_CORE } from "../helpers/slack-core";
import { projectLoopRevisions } from "@/server/db/schema";
import type { JsonValue } from "@/lib/json-value";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { decryptSlackBotToken, decryptSlackSigningSecret } from "@/server/app-secrets";
import { seedProjectGitToken } from "../helpers/secrets";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it, vi } from "vitest";
import { SLACK_RATE_LIMIT_RECENCY_MS } from "@/lib/slack-rate-limit";
import { getAuth } from "@/server/auth/auth";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  externalIdentities,
  externalIdentityClaims,
  members,
  projectIntegrations,
  projectMembers,
  projects,
  roles,
  runtimes,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  slackResultCardProjections,
  taskChannels,
  integrationStatusRefreshes,
  integrationChannelRebinds,
  tasks,
  users,
  workflows,
} from "@/server/db/schema";
import { SlackApiError, type SlackClient } from "@/server/integrations/slack/client";
import { loadOrgDirectory } from "@/server/engine/directory";
import { redeemClaim } from "@/server/integrations/slack/claim";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { taskStatusSql } from "../helpers/task-lifecycle";

/** Swapped at the module boundary so account Slack credential checks stay local. */
let currentClient: SlackClient = createFakeSlackClient({});

vi.mock("@/server/integrations/slack/client", async () => {
  const actual = await vi.importActual<typeof import("@/server/integrations/slack/client")>(
    "@/server/integrations/slack/client",
  );
  return {
    ...actual,
    createSlackClient: () => currentClient,
    createSlackAuthTestClient: () => currentClient,
    defaultSlackClientFactory: () => currentClient,
    // The identity procedures address the installation, not a binding, so they
    // build their client through the account-level factory.
    defaultAccountSlackClientFactory: () => currentClient,
  };
});

// ulid()'s first ~6 chars only encode a millisecond timestamp, so two
// seedProject() calls issued close together (this file calls it many times
// per `it`) can collide on the account+slug unique constraint. A monotonic
// counter disambiguates deterministically regardless of timing — same
// rationale as `runtime-fixtures.ts`'s `seedSeq`.
let seedProjectSeq = 0;

/** A project and compatible runtime for binding tests. */
async function seedProject(
  db: TestDb,
  accountId: string,
  runtimeOverrides: { runtimeId?: string | null } = {},
): Promise<{ projectId: string; runtimeId: string; workflowId: string; ownerId: string }> {
  const projectId = ulid();
  const seq = String(seedProjectSeq++);
  await db.insert(projects).values({
    id: projectId,
    slug: `proj-${projectId.slice(0, 6)}-${seq}`,
    accountId,
  });
  await attachFixtureRepository(
    db,
    { accountId, projectId },
    { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
  );
  await seedProjectGitToken(db, { accountId, projectId, plaintext: "t" });
  const roleId = ulid();
  await db.insert(roles).values({
    id: roleId,
    projectId,
    name: "coordinator",
    description: "c",
    systemPrompt: "c",
    agent: { type: "claude", model: "sonnet" },
  });
  const workflowId = ulid();
  await db
    .insert(workflows)
    .values({ id: workflowId, projectId, name: "W", coordinatorRoleId: roleId });
  const [owner] = await db
    .select()
    .from(members)
    .where(eq(members.organizationId, accountId))
    .limit(1);
  const ownerId = owner?.userId ?? "";
  let runtimeId = runtimeOverrides.runtimeId;
  if (runtimeId === undefined) {
    ({ runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
      ],
    }));
  }
  return { projectId, runtimeId: runtimeId ?? "missing-runtime", workflowId, ownerId };
}

async function callerFor(db: AppDb, headers: Headers) {
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return appRouter.createCaller(ctx);
}

type DirectoryCaller = Awaited<ReturnType<typeof callerFor>>;

async function connectSlackBinding(
  caller: DirectoryCaller,
  input: {
    accountId: string;
    projectId: string;
    externalWorkspaceId: string;
    botToken: string;
    signingSecret: string;
    runtimeId: string;
    workflowId: string;
  },
) {
  const connected = await caller.directory.connectSlack({
    accountId: input.accountId,
    externalWorkspaceId: input.externalWorkspaceId,
    botToken: input.botToken,
    signingSecret: input.signingSecret,
  });
  const granted = await caller.directory.grantProjectAccess({
    accountIntegrationId: connected.accountIntegrationId,
    projectId: input.projectId,
    accessRevision: connected.accessRevision,
    binding: {
      runtimeId: input.runtimeId,
      workflowId: input.workflowId,
      taskNotificationsEnabled: true,
    },
  });
  if (!granted.bindingId) throw new Error("Slack binding was not created");
  return {
    id: granted.bindingId,
    accountIntegrationId: connected.accountIntegrationId,
    lifecycleRevision: connected.lifecycleRevision,
    accessRevision: granted.accessRevision,
  };
}

/* eslint-disable @typescript-eslint/no-restricted-types, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/unbound-method, @typescript-eslint/no-unnecessary-type-assertion -- Deliberately transparent proxy around Drizzle's overloaded, thenable query builder; the production-facing value is cast back to AppDb at the boundary. */
type UnknownFunction = (...args: unknown[]) => unknown;

function beforeClaimRead(db: TestDb, hook: () => Promise<void>): AppDb {
  const wrapQuery = (query: object): object =>
    new Proxy(query, {
      get(target, property) {
        const member = Reflect.get(target, property);
        if (property === "then" && typeof member === "function") {
          return (onFulfilled: UnknownFunction, onRejected: UnknownFunction) =>
            hook()
              .then(
                () =>
                  new Promise<unknown>((resolve, reject) => {
                    Reflect.apply(member as UnknownFunction, target, [resolve, reject]);
                  }),
              )
              .then(onFulfilled, onRejected);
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

/** Run one hook after the next integration inventory read, before its caller resumes. */
function afterNextIntegrationRead(db: TestDb, hook: () => Promise<void>): AppDb {
  let armed = true;
  const wrapQuery = (query: object): object =>
    new Proxy(query, {
      get(target, property) {
        const member = Reflect.get(target, property);
        if (property === "then" && typeof member === "function") {
          return (onFulfilled: UnknownFunction, onRejected: UnknownFunction) =>
            new Promise<unknown>((resolve, reject) => {
              Reflect.apply(member as UnknownFunction, target, [resolve, reject]);
            })
              .then(async (value) => {
                if (armed) {
                  armed = false;
                  await hook();
                }
                return value;
              })
              .then(onFulfilled, onRejected);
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
              return fromArgs[0] === accountIntegrations && typeof query === "object" && query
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

function decryptedSlackStorage(row: typeof slackInstallationSecrets.$inferSelect | undefined) {
  if (!row) throw new Error("Slack secret storage missing");
  expect(row.botToken).toMatch(/^as1\.[a-z0-9-]+\./);
  expect(row.signingSecret).toMatch(/^as1\.[a-z0-9-]+\./);
  return {
    ...row,
    botToken: decryptSlackBotToken(row.accountIntegrationId, row.botToken),
    signingSecret: decryptSlackSigningSecret(row.accountIntegrationId, row.signingSecret),
  };
}

describe("directory router", () => {
  it("keeps Slack bindings durable across access transitions and fences stale admins", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "access-owner@example.com",
        password: "password12345",
        handle: "access-owner",
        organizationHandle: "access-org",
      });
      const caller = await callerFor(db, headers);
      const first = await seedProject(db, organizationId);
      const second = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_ACCESS", team_id: "T_ACCESS" },
      });
      const connected = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId: first.projectId,
        externalWorkspaceId: "T_ACCESS",
        botToken: "xoxb-access-secret",
        signingSecret: "access-signing-secret",
        runtimeId: first.runtimeId,
        workflowId: first.workflowId,
      });
      const secondGrant = await caller.directory.grantProjectAccess({
        accountIntegrationId: connected.accountIntegrationId,
        projectId: second.projectId,
        accessRevision: connected.accessRevision,
        binding: {
          runtimeId: second.runtimeId,
          workflowId: second.workflowId,
          taskNotificationsEnabled: true,
        },
      });
      if (!secondGrant.bindingId) throw new Error("Second Slack binding was not created");

      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        commandId: `access-transition-${taskId}`,
        ingress: "browser",
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId: second.projectId,
          number: 1,
          workflowId: second.workflowId,
          integrationId: secondGrant.bindingId,
          slug: "access-transition-task",
          title: "Access transition task",
          content: "",
          deliveryCode: "not_required",
          origin: "channel",
          requirePlanApproval: false,
          createdBy: second.ownerId,

          resultRequirement: "optional",
        }),

        receipt: { scope: "project", scopeId: second.projectId },
      });

      const narrowed = await caller.directory.setIntegrationAccess({
        accountIntegrationId: connected.accountIntegrationId,
        mode: "selected_projects",
        projects: [
          {
            projectId: first.projectId,
            runtimeId: first.runtimeId,
            workflowId: first.workflowId,
          },
        ],
        accessRevision: secondGrant.accessRevision,
      });
      expect(narrowed.stoppedProjectIds).toEqual([second.projectId]);
      const demands = await db.select().from(integrationChannelRebinds);
      const disabledDemand = demands.find((row) => row.bindingId === secondGrant.bindingId);
      const siblingDemand = demands.find((row) => row.bindingId === connected.id);
      expect(disabledDemand?.disableBindingRevFloor).toBeGreaterThan(0);
      expect(disabledDemand?.disableAccessRevFloor).toBeNull();
      expect(siblingDemand).toMatchObject({
        disableBindingRevFloor: null,
        disableAccessRevFloor: null,
      });
      expect(
        await db
          .select()
          .from(projectIntegrations)
          .where(eq(projectIntegrations.id, secondGrant.bindingId)),
      ).toHaveLength(1);

      const widened = await caller.directory.setIntegrationAccess({
        accountIntegrationId: connected.accountIntegrationId,
        mode: "all_projects",
        projects: [],
        accessRevision: narrowed.accessRevision,
      });
      expect(widened.stoppedProjectIds).toEqual([]);
      expect(
        await db
          .select()
          .from(projectIntegrations)
          .where(eq(projectIntegrations.id, secondGrant.bindingId)),
      ).toHaveLength(1);

      const revoked = await caller.directory.revokeProjectAccess({
        accountIntegrationId: connected.accountIntegrationId,
        projectId: first.projectId,
        accessRevision: widened.accessRevision,
      });
      expect(
        await db.select().from(projectIntegrations).where(eq(projectIntegrations.id, connected.id)),
      ).toHaveLength(1);
      await expect(
        caller.directory.grantProjectAccess({
          accountIntegrationId: connected.accountIntegrationId,
          projectId: first.projectId,
          accessRevision: revoked.accessRevision,
        }),
      ).rejects.toThrow(/slack_binding_configuration_required/);
      const reenabled = await caller.directory.grantProjectAccess({
        accountIntegrationId: connected.accountIntegrationId,
        projectId: first.projectId,
        accessRevision: revoked.accessRevision,
        binding: {
          runtimeId: first.runtimeId,
          workflowId: first.workflowId,
          taskNotificationsEnabled: true,
        },
      });
      expect(reenabled.bindingId).toBe(connected.id);
      await expect(
        caller.directory.setIntegrationAccess({
          accountIntegrationId: connected.accountIntegrationId,
          mode: "all_projects",
          projects: [],
          accessRevision: revoked.accessRevision,
        }),
      ).rejects.toThrow(/integration_access_changed/);

      const accountRows = await caller.directory.listAccountIntegrations({
        accountId: organizationId,
      });
      const pat = unverifiedPat(organizationId);
      const projectBefore = await caller.directory.listProjectIntegrations({
        projectId: first.projectId,
      });
      await db.insert(accountIntegrations).values(pat);
      await db.insert(accountIntegrationProjects).values({
        accountId: organizationId,
        projectId: first.projectId,
        accountIntegrationId: pat.id,
      });
      expect(await caller.directory.listAccountIntegrations({ accountId: organizationId })).toEqual(
        accountRows,
      );
      expect(
        await caller.directory.listProjectIntegrations({ projectId: first.projectId }),
      ).toEqual(projectBefore);
      await expect(caller.directory.getAccountIntegration({ id: pat.id })).rejects.toThrow(
        "integration_not_found",
      );
      await expect(
        caller.directory.setIntegrationAccess({
          accountIntegrationId: pat.id,
          mode: "all_projects",
          projects: [],
          accessRevision: 0,
        }),
      ).rejects.toThrow("integration_not_found");
      const accountRow = accountRows.find((row) => row.id === connected.accountIntegrationId);
      const detail = await caller.directory.getAccountIntegration({
        id: connected.accountIntegrationId,
      });
      const projectRows = await caller.directory.listProjectIntegrations({
        projectId: first.projectId,
      });
      for (const projection of [accountRow, detail, ...projectRows.integrations]) {
        expect(projection).not.toHaveProperty("botToken");
        expect(projection).not.toHaveProperty("signingSecret");
      }
      expect(accountRow).toMatchObject({ bearerToken: null, staticHeaders: [], env: [] });
      expect(detail).toMatchObject({ bearerToken: null, staticHeaders: [], env: [] });
      expect(detail).toMatchObject({ resultCards: { status: "none_observed" } });
      // Two cards on this installation: the row reports the newest observation,
      // whichever card wrote it.
      const [owner] = await db
        .select({ userId: members.userId })
        .from(members)
        .where(eq(members.organizationId, organizationId));
      const task = await scaffoldTask(db, {
        accountId: organizationId,
        userId: required(owner).userId,
        withWorker: false,
        taskNumber: 9301,
        taskSlug: "result-cards-row",
      });
      const { attemptId } = await seedSubmittedResult(db, task.taskId, "Cards");
      const cardChannels = await db
        .insert(taskChannels)
        .values(
          ["C_NEWER", "C_OLDER"].map((channel) => ({
            taskId: task.taskId,
            provider: "slack",
            kind: "thread",
            logicalKey: `slack:${channel}`,
            coordinates: {
              installationId: connected.accountIntegrationId,
              channel,
              thread_ts: "1700000000.000001",
            },
          })),
        )
        .returning({ id: taskChannels.id });
      const [newer, older] = cardChannels.map((row) => row.id);
      await db.insert(slackResultCardProjections).values([
        {
          taskId: task.taskId,
          attemptId,
          channelId: required(newer),
          providerWarnings: [],
          providerObservedAt: new Date("2026-12-02T10:00:00.000Z"),
          providerObservedGeneration: 1,
        },
        {
          taskId: task.taskId,
          attemptId,
          channelId: required(older),
          providerWarnings: ["rich_preview_type_unsupported"],
          providerObservedAt: new Date("2026-12-02T09:00:00.000Z"),
          providerObservedGeneration: 1,
        },
      ]);
      expect(
        await caller.directory.getAccountIntegration({ id: connected.accountIntegrationId }),
      ).toMatchObject({
        resultCards: { status: "clean", at: new Date("2026-12-02T10:00:00.000Z") },
      });
      await db
        .update(slackResultCardProjections)
        .set({ providerObservedAt: new Date("2026-12-02T11:00:00.000Z") })
        .where(eq(slackResultCardProjections.channelId, required(older)));
      expect(
        await caller.directory.getAccountIntegration({ id: connected.accountIntegrationId }),
      ).toMatchObject({
        resultCards: {
          status: "warned",
          at: new Date("2026-12-02T11:00:00.000Z"),
          warnings: ["rich_preview_type_unsupported"],
        },
      });
      for (const projection of projectRows.integrations) {
        expect(projection).not.toHaveProperty("bearerToken");
        expect(projection).not.toHaveProperty("staticHeaders");
        expect(projection).not.toHaveProperty("env");
      }
      expect(detail).not.toHaveProperty("botToken");
      expect(detail).not.toHaveProperty("signingSecret");
      const safeJson = JSON.stringify([accountRow, detail, projectRows]);
      expect(safeJson).not.toMatch(/xoxb-access-secret|access-signing-secret/);
      expect(safeJson).not.toMatch(
        /"(?:botToken|signingSecret|accessToken|refreshToken|clientSecret)"/,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("invalidates an access preview when another admin creates a binding", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "access-race-owner@example.com",
        password: "password12345",
        handle: "access-race-owner",
        organizationHandle: "access-race-org",
      });
      const caller = await callerFor(db, headers);
      const first = await seedProject(db, organizationId);
      const second = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_ACCESS_RACE", team_id: "T_ACCESS_RACE" },
      });
      const connected = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId: first.projectId,
        externalWorkspaceId: "T_ACCESS_RACE",
        botToken: "xoxb-access-race",
        signingSecret: "access-race-secret",
        runtimeId: first.runtimeId,
        workflowId: first.workflowId,
      });
      const widened = await caller.directory.setIntegrationAccess({
        accountIntegrationId: connected.accountIntegrationId,
        mode: "all_projects",
        projects: [],
        accessRevision: connected.accessRevision,
      });
      const rule = {
        accountIntegrationId: connected.accountIntegrationId,
        mode: "selected_projects" as const,
        projects: [
          {
            projectId: first.projectId,
            runtimeId: first.runtimeId,
            workflowId: first.workflowId,
          },
        ],
      };
      const preview = await caller.directory.previewIntegrationAccess(rule);
      expect(preview.accessRevision).toBe(widened.accessRevision);
      expect(preview.affected).toEqual([
        expect.objectContaining({ projectId: second.projectId, bindingId: null }),
      ]);

      const createdElsewhere = await caller.directory.grantProjectAccess({
        accountIntegrationId: connected.accountIntegrationId,
        projectId: second.projectId,
        accessRevision: preview.accessRevision,
        binding: {
          runtimeId: second.runtimeId,
          workflowId: second.workflowId,
          taskNotificationsEnabled: true,
        },
      });
      expect(createdElsewhere.bindingId).not.toBeNull();
      expect(createdElsewhere.accessRevision).toBe(preview.accessRevision + 1);

      await expect(
        caller.directory.setIntegrationAccess({
          ...rule,
          accessRevision: preview.accessRevision,
        }),
      ).rejects.toThrow(/integration_access_changed/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects malformed public origins before initializing authentication", async () => {
    const originalRuntimeOrigin = process.env.UNC_PUBLIC_URL;
    process.env.UNC_PUBLIC_URL = "://malformed-runtime-origin";
    const { pglite } = await createTestDatabase();
    try {
      await expect(getAuth()).rejects.toThrow("Invalid UNC_PUBLIC_URL");
    } finally {
      if (originalRuntimeOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
      else process.env.UNC_PUBLIC_URL = originalRuntimeOrigin;
      await destroyTestDatabase(pglite);
    }
  });

  it("upserts a project member idempotently and refuses a non-member", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "acme",
      });
      const caller = await callerFor(db, headers);
      const { projectId, ownerId } = await seedProject(db, organizationId);

      const first = await caller.directory.upsertProjectMember({
        projectId,
        userId: ownerId,
        responsibility: "pricing",
      });
      const second = await caller.directory.upsertProjectMember({
        projectId,
        userId: ownerId,
        responsibility: "pricing + billing",
      });
      expect(second.id).toBe(first.id);
      const rows = await db
        .select()
        .from(projectMembers)
        .where(eq(projectMembers.projectId, projectId));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.responsibility).toBe("pricing + billing");

      const outsiderId = ulid();
      await db.insert(users).values({ id: outsiderId, name: "outsider", email: "o@x.example" });
      await expect(
        caller.directory.upsertProjectMember({ projectId, userId: outsiderId }),
      ).rejects.toThrow(/Not a member/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps git overrides separate from the curated roster and its ordering", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const owner = await signUpAndCreateOrganization({
        auth,
        email: "roster-owner@example.com",
        password: "password12345",
        handle: "roster-owner",
        organizationHandle: "roster-account",
      });
      const member = await signUpAndCreateOrganization({
        auth,
        email: "roster-member@example.com",
        password: "password12345",
        handle: "roster-member",
        organizationHandle: "roster-member-account",
      });
      const accountId = owner.organizationId;
      const projectId = ulid();
      await db.insert(projects).values({ id: projectId, accountId, slug: "roster" });
      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId: member.userId,
        role: "member",
        createdAt: new Date(),
      });
      const ownerCaller = await callerFor(db, owner.headers);
      const memberCaller = await callerFor(db, member.headers);
      const gitEmail = "override@example.com";
      await memberCaller.user.setProjectGitEmail({ projectId, gitEmail });

      const memberSettings = and(
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.userId, member.userId),
      );
      const backdateMemberRow = () =>
        db
          .update(projectMembers)
          .set({ createdAt: new Date("2000-01-01") })
          .where(memberSettings);
      await backdateMemberRow();
      // Existing directory entries need no explicit roster flag.
      await db.insert(projectMembers).values({
        id: ulid(),
        accountId,
        projectId,
        userId: owner.userId,
        createdAt: new Date("2001-01-01"),
      });

      const expectRoster = async (expected: string[]) => {
        const rows = await ownerCaller.directory.listProjectMembers({ projectId });
        expect(rows.map((row) => row.userId)).toEqual(expected);
        // The task creator is implicitly included; the override-only member is not.
        const spawned = await loadOrgDirectory(db, {
          accountId,
          projectId,
          createdBy: owner.userId,
        });
        expect(spawned.entries.map((row) => row.userId)).toEqual(expected);
      };
      const rosterEntry = { projectId, userId: member.userId, responsibility: "Billing" };
      const readMemberSettings = async () =>
        (await db.select().from(projectMembers).where(memberSettings))[0];

      await expectRoster([owner.userId]);
      await ownerCaller.directory.upsertProjectMember(rosterEntry);
      await expectRoster([owner.userId, member.userId]);
      expect(await readMemberSettings()).toMatchObject({ gitEmail, inDirectory: true });

      // A retained creation time would place this row ahead of the other entry
      // when it is re-added, even though the roster edit goes through upsert.
      await backdateMemberRow();
      await ownerCaller.directory.removeProjectMember(rosterEntry);
      await expectRoster([owner.userId]);
      expect(await readMemberSettings()).toMatchObject({
        gitEmail,
        inDirectory: false,
        responsibility: null,
      });

      await ownerCaller.directory.upsertProjectMember(rosterEntry);
      await expectRoster([owner.userId, member.userId]);
      expect(await readMemberSettings()).toMatchObject({ gitEmail, inDirectory: true });

      await memberCaller.user.setProjectGitEmail({ projectId, gitEmail: null });
      await expectRoster([owner.userId, member.userId]);
      expect(await readMemberSettings()).toMatchObject({
        gitEmail: null,
        inDirectory: true,
        responsibility: "Billing",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a non-admin member on every mutating procedure", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner2@example.com",
        password: "password12345",
        handle: "owner2",
        organizationHandle: "acme2",
      });
      const ownerCaller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);

      // A plain member of the same account.
      const memberHeaders = (
        await signUpAndCreateOrganization({
          auth,
          email: "plain@example.com",
          password: "password12345",
          handle: "plain",
          organizationHandle: "other-org",
        })
      ).headers;
      const [plain] = await db
        .select()
        .from(users)
        .where(eq(users.email, "plain@example.com"))
        .limit(1);
      await db.insert(members).values({
        id: ulid(),
        organizationId,
        userId: plain?.id ?? "",
        role: "member",
        createdAt: new Date(),
      });
      const memberCaller = await callerFor(db, memberHeaders);

      // Reading the roster is fine for any member…
      await expect(memberCaller.directory.listProjectMembers({ projectId })).resolves.toEqual([]);
      // …writing it is not.
      await expect(
        memberCaller.directory.upsertProjectMember({ projectId, userId: plain?.id ?? "" }),
      ).rejects.toThrow(/Admin role required/);
      await expect(
        memberCaller.directory.setMemberTitle({
          accountId: organizationId,
          userId: plain?.id ?? "",
          title: "CTO",
        }),
      ).rejects.toThrow(/Admin role required/);
      await expect(memberCaller.directory.rosterStatus({ projectId })).rejects.toThrow(
        /Admin role required/,
      );
      await expect(
        connectSlackBinding(memberCaller, {
          accountId: organizationId,
          projectId,
          externalWorkspaceId: "T_FORBIDDEN",
          botToken: "xoxb-forbidden",
          signingSecret: "forbidden",
          runtimeId,
          workflowId,
        }),
      ).rejects.toThrow(/Admin role required/);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_ADMIN_ONLY", team_id: "T_ADMIN_ONLY" },
      });
      const binding = await connectSlackBinding(ownerCaller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_ADMIN_ONLY",
        botToken: "xoxb-admin-only",
        signingSecret: "admin-only",
        runtimeId,
        workflowId,
      });
      const target = { projectId, integrationId: binding.id };
      const accountTarget = { accountIntegrationId: binding.accountIntegrationId };
      await expect(
        memberCaller.directory.checkBindingPair({
          ...accountTarget,
          projectId,
          runtimeId,
          workflowId,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        memberCaller.directory.editProjectBinding({
          ...accountTarget,
          projectId,
          bindingRevision: 1,
          taskNotificationsEnabled: false,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        memberCaller.directory.updateIntegrationSettings({ ...target, runtimeId, workflowId }),
      ).rejects.toThrow(/Admin role required/);
      await expect(
        memberCaller.directory.rotateIntegrationCredentials({
          ...accountTarget,
          botToken: "xoxb-forbidden",
          signingSecret: "forbidden",
        }),
      ).rejects.toThrow(/Admin role required/);
      await expect(memberCaller.directory.disconnectIntegration(accountTarget)).rejects.toThrow(
        /Admin role required/,
      );
      await expect(memberCaller.directory.checkIntegrationHealth(accountTarget)).rejects.toThrow(
        /Admin role required/,
      );
      // The identity procedures are account-owned too, and gate the same way.
      await expect(memberCaller.directory.listIdentities(accountTarget)).rejects.toThrow(
        /Admin role required/,
      );
      await expect(
        memberCaller.directory.sendIdentityClaim({ ...accountTarget, externalUserId: "U1" }),
      ).rejects.toThrow(/Admin role required/);
      await expect(
        memberCaller.directory.mapIdentity({
          ...accountTarget,
          externalUserId: "U1",
          userId: plain?.id ?? "",
        }),
      ).rejects.toThrow(/Admin role required/);
      await expect(
        memberCaller.directory.setIntegrationTaskNotificationsEnabled({
          ...target,
          enabled: false,
        }),
      ).rejects.toThrow(/Admin role required/);
      // And the owner still can.
      await expect(
        ownerCaller.directory.setMemberTitle({
          accountId: organizationId,
          userId: plain?.id ?? "",
          title: "CTO",
        }),
      ).resolves.toEqual({ ok: true });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("names a re-connect of an already-connected workspace instead of blaming the credentials", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner-dup@example.com",
        password: "password12345",
        handle: "ownerdup",
        organizationHandle: "acme-dup",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({ authTest: { user_id: "U_BOT", team_id: "T_DUP" } });
      const created = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_DUP",
        botToken: "xoxb-first",
        signingSecret: "s",
        runtimeId,
        workflowId,
      });

      // Disconnecting keeps the installation row, so a second connect attempt
      // for the same workspace hits the unique key. The refusal must name that
      // rather than report valid credentials as an auth failure — rotation on
      // the existing row is the way back.
      await caller.directory.disconnectIntegration({
        accountIntegrationId: created.accountIntegrationId,
      });
      await expect(
        caller.directory.connectSlack({
          accountId: organizationId,
          externalWorkspaceId: "T_DUP",
          botToken: "xoxb-second",
          signingSecret: "s2",
        }),
      ).rejects.toThrow(/workspace_already_connected/);

      // The refusal wrote nothing: the original credentials still stand.
      const [untouched] = await db
        .select()
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, created.accountIntegrationId));
      expect(decryptedSlackStorage(untouched)).toMatchObject({
        botToken: "xoxb-first",
        signingSecret: "s",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a binding whose workspace id does not match the token", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner3@example.com",
        password: "password12345",
        handle: "owner3",
        organizationHandle: "acme3",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({ authTest: { user_id: "U_BOT", team_id: "T_REAL" } });

      // `externalWorkspaceId` IS the single-workspace branch of the eligibility
      // check; a typo would silently make every workspace member ineligible.
      await expect(
        connectSlackBinding(caller, {
          accountId: organizationId,
          projectId,
          externalWorkspaceId: "T_TYPO",
          botToken: "xoxb-x",
          signingSecret: "s",
          runtimeId,
          workflowId,
        }),
      ).rejects.toThrow(/workspace_token_mismatch/);

      const created = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_REAL",
        botToken: "xoxb-x",
        signingSecret: "s",
        runtimeId,
        workflowId,
      });
      const [row] = await db
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, created.id))
        .limit(1);
      // Created bindings arm the roster scan; the walk itself is backgrounded.
      const [settings] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, created.id));
      expect(settings?.rosterScanState).toBe("pending");
      // Credentials and bot identity live on the installation the binding points at.
      const [installation] = await db
        .select()
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, row?.accountIntegrationId ?? ""))
        .limit(1);
      expect(installation?.botUserId).toBe("U_BOT");

      const status = await caller.directory.rosterStatus({ projectId });
      expect(status).toMatchObject({ state: "pending", truncated: false, warnings: [] });
      // The bot token is never handed back by any procedure here.
      expect(JSON.stringify(status)).not.toContain("xoxb");

      // A disabled binding stays disabled and keeps the installation's
      // credentials: only rotation re-arms it.
      await db
        .update(projectIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "revoked" })
        .where(eq(projectIntegrations.id, created.id));
      const [untouched] = await db
        .select()
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, created.accountIntegrationId));
      expect(decryptedSlackStorage(untouched)).toMatchObject({
        botToken: "xoxb-x",
        signingSecret: "s",
      });
      expect(
        await db
          .select({ id: projectIntegrations.id })
          .from(projectIntegrations)
          .where(eq(projectIntegrations.projectId, projectId)),
      ).toEqual([{ id: created.id }]);

      const rebound = await caller.directory.rotateIntegrationCredentials({
        accountIntegrationId: created.accountIntegrationId,
        botToken: "xoxb-fresh",
        signingSecret: "fresh-secret",
      });
      expect(rebound.accountIntegrationId).toBe(created.accountIntegrationId);
      const [rearmed] = await db
        .select({
          disabledAt: accountIntegrations.disabledAt,
          disabledReason: accountIntegrations.disabledReason,
        })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, created.accountIntegrationId))
        .limit(1);
      expect(rearmed).toEqual({ disabledAt: null, disabledReason: null });
      const [bindingAfterRotation] = await db
        .select({ disabledReason: projectIntegrations.disabledReason })
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, created.id));
      expect(bindingAfterRotation?.disabledReason).toBe("revoked");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("derives current versus historical rate-limit inventory from the recency window", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "rate-limit-owner@example.com",
        password: "password12345",
        handle: "rate-limit-owner",
        organizationHandle: "rate-limit-org",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_RATE", team_id: "T_RATE" },
      });
      const integration = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_RATE",
        botToken: "xoxb-rate",
        signingSecret: "rate-secret",
        runtimeId,
        workflowId,
      });

      await db
        .update(slackInstallationSecrets)
        .set({ rateLimitedAt: new Date(Date.now() - SLACK_RATE_LIMIT_RECENCY_MS + 5_000) })
        .where(eq(slackInstallationSecrets.accountIntegrationId, integration.accountIntegrationId));
      expect((await caller.directory.listIntegrations({ projectId }))[0]?.recentlyRateLimited).toBe(
        true,
      );

      await db
        .update(slackInstallationSecrets)
        .set({ rateLimitedAt: new Date(Date.now() - SLACK_RATE_LIMIT_RECENCY_MS - 5_000) })
        .where(eq(slackInstallationSecrets.accountIntegrationId, integration.accountIntegrationId));
      const [historical] = await caller.directory.listIntegrations({ projectId });
      expect(historical?.recentlyRateLimited).toBe(false);
      expect(historical?.rateLimitedAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admin-sends and resends one pending claim without exposing a token", async () => {
    const { db, pglite } = await createTestDatabase();
    const originalOrigin = process.env.UNC_PUBLIC_URL;
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "claim-admin@example.com",
        password: "password12345",
        handle: "claim-admin",
        organizationHandle: "claim-admin-org",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId, ownerId } = await seedProject(db, organizationId);
      const fake = createFakeSlackClient({
        authTest: { user_id: "U_BOT", team_id: "T_CLAIM" },
        users: {
          U_CLAIM: {
            id: "U_CLAIM",
            team_id: "T_CLAIM",
            profile: { email: "recipient@example.com", display_name: "Recipient" },
          },
        },
      });
      currentClient = fake;
      const binding = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_CLAIM",
        botToken: "xoxb-claim",
        signingSecret: "claim-secret",
        runtimeId,
        workflowId,
      });
      // Identities and claims are addressed by the WORKSPACE connection, so
      // the binding id plays no part in any of the calls below.
      const accountIntegrationId = binding.accountIntegrationId;
      await caller.directory.setSelfServeClaimEnabled({
        accountIntegrationId,
        enabled: false,
      });
      fake.calls.length = 0;

      process.env.UNC_PUBLIC_URL = "http://localhost:3000";
      await expect(
        caller.directory.sendIdentityClaim({
          accountIntegrationId,
          externalUserId: "U_CLAIM",
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "no_public_origin" });
      expect(fake.calls).toHaveLength(0);

      process.env.UNC_PUBLIC_URL = "https://unc.example";
      const first = await caller.directory.sendIdentityClaim({
        accountIntegrationId,
        externalUserId: "U_CLAIM",
      });
      expect(first).toEqual({ status: "sent", mode: "new" });
      expect(JSON.stringify(first)).not.toContain("claim/");

      const lookup = await caller.directory.lookupExternalUser({
        accountIntegrationId,
        externalUserId: "U_CLAIM",
      });
      expect(lookup.claimPending).toBe(true);

      const refusalClient = createFakeSlackClient({
        authTest: { user_id: "U_BOT", team_id: "T_CLAIM" },
        users: {
          U_BOT_PERSON: {
            id: "U_BOT_PERSON",
            team_id: "T_CLAIM",
            is_bot: true,
            profile: { email: "bot@example.com" },
          },
          U_DELETED: {
            id: "U_DELETED",
            team_id: "T_CLAIM",
            deleted: true,
            profile: { email: "deleted@example.com" },
          },
          U_GUEST: {
            id: "U_GUEST",
            team_id: "T_CLAIM",
            is_restricted: true,
            profile: { email: "guest@example.com" },
          },
          U_EXTERNAL: {
            id: "U_EXTERNAL",
            team_id: "T_OTHER",
            profile: { email: "external@example.com" },
          },
          U_NO_EMAIL: {
            id: "U_NO_EMAIL",
            team_id: "T_CLAIM",
            profile: { display_name: "No Email" },
          },
        },
      });
      currentClient = refusalClient;
      for (const testCase of [
        { id: "U_BOT_PERSON", reason: "bot" },
        { id: "U_DELETED", reason: "deleted" },
        { id: "U_GUEST", reason: "guest" },
        { id: "U_EXTERNAL", reason: "external_workspace" },
      ] as const) {
        await expect(
          caller.directory.sendIdentityClaim({
            accountIntegrationId,
            externalUserId: testCase.id,
          }),
        ).resolves.toEqual({ status: "unavailable", reason: testCase.reason });
        await expect(
          caller.directory.lookupExternalUser({
            accountIntegrationId,
            externalUserId: testCase.id,
          }),
        ).resolves.toMatchObject({
          externalUserId: testCase.id,
          autoBindingEligible: false,
          ineligibilityReason: testCase.reason,
          claimPending: false,
        });
      }
      await expect(
        caller.directory.sendIdentityClaim({
          accountIntegrationId,
          externalUserId: "U_NO_EMAIL",
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "no_email" });
      expect(refusalClient.callsTo("conversations.open")).toHaveLength(0);
      expect(refusalClient.callsTo("chat.postMessage")).toHaveLength(0);

      currentClient = createFakeSlackClient({ unknownUsers: ["U_MISSING"] });
      await expect(
        caller.directory.sendIdentityClaim({
          accountIntegrationId,
          externalUserId: "U_MISSING",
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "external_user_not_found" });
      const unavailable = createFakeSlackClient();
      unavailable.usersInfo = () => Promise.reject(new Error("socket reset with secret prose"));
      currentClient = unavailable;
      await expect(
        caller.directory.sendIdentityClaim({
          accountIntegrationId,
          externalUserId: "U_UNAVAILABLE",
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "slack_unavailable" });
      const authUnavailable = createFakeSlackClient();
      authUnavailable.authTest = () => Promise.reject(new Error("timeout with raw details"));
      currentClient = authUnavailable;
      await expect(
        caller.directory.sendIdentityClaim({
          accountIntegrationId,
          externalUserId: "U_AUTH_UNAVAILABLE",
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "slack_unavailable" });

      const boundClient = createFakeSlackClient({
        users: {
          U_BOUND: {
            id: "U_BOUND",
            team_id: "T_CLAIM",
            profile: { email: "bound@example.com" },
          },
        },
      });
      currentClient = boundClient;
      await db.insert(externalIdentities).values({
        id: ulid(),
        accountId: organizationId,
        provider: "slack",
        externalWorkspaceId: "T_CLAIM",
        externalUserId: "U_BOUND",
        userId: ownerId,
        provenance: "admin_mapping",
        mappedByUserId: ownerId,
      });
      await expect(
        caller.directory.sendIdentityClaim({
          accountIntegrationId,
          externalUserId: "U_BOUND",
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "already_bound" });
      expect(boundClient.callsTo("chat.postMessage")).toHaveLength(0);

      currentClient = fake;

      await expect(
        caller.directory.sendIdentityClaim({
          accountIntegrationId,
          externalUserId: "U_CLAIM",
        }),
      ).resolves.toEqual({ status: "sent", mode: "resent" });
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(1);

      await db
        .update(externalIdentityClaims)
        .set({ consumedAt: new Date(), email: null })
        // A connection-issued claim records no binding provenance, so the
        // account integration is what owns and identifies it.
        .where(eq(externalIdentityClaims.accountIntegrationId, accountIntegrationId));
      await expect(
        caller.directory.lookupExternalUser({
          accountIntegrationId,
          externalUserId: "U_CLAIM",
        }),
      ).resolves.toMatchObject({ claimPending: false });

      await db
        .update(externalIdentityClaims)
        .set({ consumedAt: null, expiresAt: new Date(Date.now() - 1) })
        // A connection-issued claim records no binding provenance, so the
        // account integration is what owns and identifies it.
        .where(eq(externalIdentityClaims.accountIntegrationId, accountIntegrationId));
      const expiredLookup = await caller.directory.lookupExternalUser({
        accountIntegrationId,
        externalUserId: "U_CLAIM",
      });
      expect(expiredLookup.claimPending).toBe(false);

      await db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "revoked" })
        .where(eq(accountIntegrations.id, binding.accountIntegrationId));
      const callsBeforeDisabled = fake.calls.length;
      await expect(
        caller.directory.sendIdentityClaim({
          accountIntegrationId,
          externalUserId: "U_CLAIM",
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "integration_disabled" });
      expect(fake.calls).toHaveLength(callsBeforeDisabled);
    } finally {
      if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
      else process.env.UNC_PUBLIC_URL = originalOrigin;
      await destroyTestDatabase(pglite);
    }
  });

  it("does not mint after the router bound-check when the old claim redeems before helper read", async () => {
    const { db, pglite } = await createTestDatabase();
    const originalOrigin = process.env.UNC_PUBLIC_URL;
    try {
      process.env.UNC_PUBLIC_URL = "https://unc.example";
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "claim-race-admin@example.com",
        password: "password12345",
        handle: "claim-race-admin",
        organizationHandle: "claim-race-admin-org",
      });
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);
      const recipient = {
        id: "U_RACE",
        team_id: "T_RACE",
        profile: { email: "race-recipient@example.com", display_name: "Race Recipient" },
      };
      const fake = createFakeSlackClient({
        authTest: { user_id: "U_BOT", team_id: "T_RACE" },
        users: { U_RACE: recipient },
      });
      currentClient = fake;
      const caller = await callerFor(db, headers);
      const binding = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_RACE",
        botToken: "xoxb-race",
        signingSecret: "race-secret",
        runtimeId,
        workflowId,
      });
      // Identities and claims are addressed by the WORKSPACE connection, so
      // the binding id plays no part in any of the calls below.
      const accountIntegrationId = binding.accountIntegrationId;
      await caller.directory.setSelfServeClaimEnabled({
        accountIntegrationId,
        enabled: false,
      });
      await expect(
        caller.directory.sendIdentityClaim({
          accountIntegrationId,
          externalUserId: "U_RACE",
        }),
      ).resolves.toEqual({ status: "sent", mode: "new" });
      const token = /\/claim\/([A-Za-z0-9_-]+)/.exec(
        JSON.stringify(fake.callsTo("chat.postMessage").at(-1)?.args ?? ""),
      )?.[1];
      if (!token) throw new Error("claim token missing from DM");
      const redeemerId = ulid();
      await db.insert(users).values({
        id: redeemerId,
        name: "race-recipient",
        email: "race-recipient@example.com",
      });

      let redeemed = false;
      const racingDb = beforeClaimRead(db, async () => {
        if (redeemed) return;
        redeemed = true;
        await redeemClaim(db, {
          token,
          userId: redeemerId,
          userEmail: "race-recipient@example.com",
          slackClient: () => fake,
        });
      });
      const racingCaller = await callerFor(racingDb, headers);
      await expect(
        racingCaller.directory.sendIdentityClaim({
          accountIntegrationId,
          externalUserId: "U_RACE",
        }),
      ).resolves.toEqual({ status: "unavailable", reason: "already_bound" });

      expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
      expect(await db.select().from(externalIdentityClaims)).toHaveLength(1);
      expect((await db.select().from(externalIdentityClaims))[0]?.consumedAt).not.toBeNull();
      expect(await db.select().from(externalIdentities)).toHaveLength(1);
    } finally {
      if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
      else process.env.UNC_PUBLIC_URL = originalOrigin;
      await destroyTestDatabase(pglite);
    }
  });

  it("lists only safe Slack binding fields for any current project member", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "binding-owner@example.com",
        password: "password12345",
        handle: "binding-owner",
        organizationHandle: "binding-acme",
      });
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_BOT_INTERNAL", team_id: "T_SAFE" },
      });
      const safe = await connectSlackBinding(await callerFor(db, headers), {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_SAFE",
        botToken: "xoxb-never-return",
        signingSecret: "signing-never-return",
        runtimeId,
        workflowId,
      });
      await db
        .update(projectIntegrations)
        .set({
          disabledAt: new Date(),
          disabledReason: "revoked",
        })
        .where(eq(projectIntegrations.id, safe.id));
      await db
        .update(slackProjectBindingSettings)
        .set({
          rosterScanState: "done",
          rosterWarnings: [
            { roleName: "tech", workspaceName: "tech-team", kind: "usergroup", match: "prefix" },
          ],
        })
        .where(eq(slackProjectBindingSettings.projectIntegrationId, safe.id));
      await db
        .update(slackInstallationSecrets)
        .set({ selfServeClaimEnabled: false })
        .where(eq(slackInstallationSecrets.accountIntegrationId, safe.accountIntegrationId));

      const memberHeaders = (
        await signUpAndCreateOrganization({
          auth,
          email: "binding-member@example.com",
          password: "password12345",
          handle: "binding-member",
          organizationHandle: "binding-member-org",
        })
      ).headers;
      const [member] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, "binding-member@example.com"))
        .limit(1);
      await db.insert(members).values({
        id: ulid(),
        organizationId,
        userId: member?.id ?? "",
        role: "member",
        createdAt: new Date(),
      });
      const memberCaller = await callerFor(db, memberHeaders);

      const rows = await memberCaller.directory.listIntegrations({ projectId });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        externalWorkspaceId: "T_SAFE",
        runtimeId,
        runtimeName: "test-runtime",
        workflowId,
        workflowName: "W",
        disabledReason: "revoked",
        rosterScanState: "done",
        selfServeClaimEnabled: false,
      });
      expect(JSON.stringify(rows)).not.toMatch(/xoxb|signing-never|U_BOT_INTERNAL/);

      await db
        .delete(members)
        .where(
          and(eq(members.organizationId, organizationId), eq(members.userId, member?.id ?? "")),
        );
      await expect(memberCaller.directory.listIntegrations({ projectId })).rejects.toThrow(
        /Project not found/,
      );
      await db
        .update(projectIntegrations)
        .set({ runtimeId: null })
        .where(eq(projectIntegrations.projectId, projectId));
      const nullBindings = await (
        await callerFor(db, headers)
      ).directory.listIntegrations({ projectId });
      expect(nullBindings).toHaveLength(1);
      expect(nullBindings[0]).toMatchObject({ runtimeId: null, runtimeName: null });
      // The owner remains able to read after the member fence is exercised.
      await expect(
        (await callerFor(db, headers)).directory.listIntegrations({ projectId }),
      ).resolves.toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects goal, manager and deleted workflows before binding", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "binding-shape@example.com",
        password: "password12345",
        handle: "binding-shape",
        organizationHandle: "binding-shape-org",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId, ownerId } = await seedProject(db, organizationId);
      const [workflow] = await db
        .select({ coordinatorRoleId: workflows.coordinatorRoleId })
        .from(workflows)
        .where(eq(workflows.id, workflowId))
        .limit(1);
      const managerWorkflowId = ulid();
      await db.insert(workflows).values({
        id: managerWorkflowId,
        projectId,
        name: "Manager",
        coordinatorRoleId: workflow?.coordinatorRoleId ?? "",
        isManagerWorkflow: true,
      });
      const goalWorkflowId = ulid();
      const deletedWorkflowId = ulid();
      await db.insert(workflows).values([
        {
          id: goalWorkflowId,
          projectId,
          name: "Goal workflow",
          coordinatorRoleId: workflow?.coordinatorRoleId ?? "",
          isGoalWorkflow: true,
        },
        {
          id: deletedWorkflowId,
          projectId,
          name: "Deleted workflow",
          coordinatorRoleId: workflow?.coordinatorRoleId ?? "",
          deletedAt: new Date(),
        },
      ]);
      const goalTaskId = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: goalTaskId,
          slug: "goal-binding-shape",
          projectId,
          number: 1,
          kind: "goal",
          workflowId: goalWorkflowId,
          title: "Goal",
          content: "",
          createdBy: ownerId,
        }),
      );
      await seedTaskOwners(db);

      const input = {
        accountId: organizationId,
        projectId,
        botToken: "xoxb-shape",
        signingSecret: "shape-secret",
        runtimeId,
        workflowId,
      };
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_SHAPE_GOAL", team_id: "T_SHAPE_GOAL" },
      });
      await expect(
        connectSlackBinding(caller, {
          ...input,
          externalWorkspaceId: "T_SHAPE_GOAL",
          workflowId: goalWorkflowId,
        }),
      ).rejects.toThrow(/workflow_not_in_project/);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_SHAPE_MANAGER", team_id: "T_SHAPE_MANAGER" },
      });
      await expect(
        connectSlackBinding(caller, {
          ...input,
          externalWorkspaceId: "T_SHAPE_MANAGER",
          workflowId: managerWorkflowId,
        }),
      ).rejects.toThrow(/Manager workflow is protected/);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_SHAPE_DELETED", team_id: "T_SHAPE_DELETED" },
      });
      await expect(
        connectSlackBinding(caller, {
          ...input,
          externalWorkspaceId: "T_SHAPE_DELETED",
          workflowId: deletedWorkflowId,
        }),
      ).rejects.toThrow(/workflow_not_in_project/);
      expect(
        await db
          .select()
          .from(projectIntegrations)
          .where(eq(projectIntegrations.projectId, projectId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("patches Slack binding fields independently, fences explicit activation, and rolls back unhealthy edits", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const owner = await signUpAndCreateOrganization({
        auth,
        email: "binding-patch-owner@example.com",
        password: "password12345",
        handle: "binding-patch-owner",
        organizationHandle: "binding-patch-org",
      });
      const caller = await callerFor(db, owner.headers);
      const defaults = await seedProject(db, owner.organizationId);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_PATCH", team_id: "T_PATCH" },
      });
      const connected = await connectSlackBinding(caller, {
        accountId: owner.organizationId,
        ...defaults,
        externalWorkspaceId: "T_PATCH",
        botToken: "b",
        signingSecret: "s",
      });
      const target = {
        accountIntegrationId: connected.accountIntegrationId,
        projectId: defaults.projectId,
      };
      const read = async () =>
        required(
          (
            await db
              .select()
              .from(projectIntegrations)
              .where(eq(projectIntegrations.id, connected.id))
          )[0],
        );
      const readPolicy = async () =>
        required(
          (
            await db
              .select()
              .from(slackProjectBindingSettings)
              .where(eq(slackProjectBindingSettings.projectIntegrationId, connected.id))
          )[0],
        );
      const workflow = required(
        (await db.select().from(workflows).where(eq(workflows.id, defaults.workflowId)))[0],
      );
      const alternateWorkflow = ulid();
      await db.insert(workflows).values({
        id: alternateWorkflow,
        projectId: defaults.projectId,
        name: "Alternate workflow",
        coordinatorRoleId: workflow.coordinatorRoleId,
      });
      const { runtimeId: alternateRuntime } = await createTestRuntime(db, {
        accountId: owner.organizationId,
      });
      const before = await read();
      const input = { ...target, bindingRevision: before.bindingRevision };

      // A disabled but still granted binding is editable without reactivation.
      await db
        .update(projectIntegrations)
        .set({
          runtimeId: null,
          disabledAt: new Date(),
          disabledReason: "access_revoked",
        })
        .where(eq(projectIntegrations.id, connected.id));
      const disabled = await read();
      await caller.directory.editProjectBinding({ ...input, taskNotificationsEnabled: false });
      expect(await read()).toMatchObject({
        runtimeId: null,
        workflowId: defaults.workflowId,
        bindingRevision: before.bindingRevision,
        disabledAt: disabled.disabledAt,
        disabledReason: disabled.disabledReason,
      });
      expect((await readPolicy()).taskNotificationsEnabled).toBe(false);
      await caller.directory.editProjectBinding({ ...input, workflowId: alternateWorkflow });
      expect(await read()).toMatchObject({
        runtimeId: null,
        workflowId: alternateWorkflow,
        disabledAt: disabled.disabledAt,
      });
      await caller.directory.editProjectBinding({ ...input, runtimeId: defaults.runtimeId });
      expect(await read()).toMatchObject({
        runtimeId: defaults.runtimeId,
        workflowId: alternateWorkflow,
        bindingRevision: before.bindingRevision,
        disabledAt: disabled.disabledAt,
      });
      expect((await readPolicy()).taskNotificationsEnabled).toBe(false);

      const reviewedPair = {
        expectedRuntimeId: defaults.runtimeId,
        expectedWorkflowId: alternateWorkflow,
      };
      const other = await signUpAndCreateOrganization({
        auth,
        email: "binding-patch-admin@example.com",
        password: "password12345",
        handle: "binding-patch-admin",
        organizationHandle: "binding-patch-other",
      });
      await db.insert(members).values({
        id: ulid(),
        organizationId: owner.organizationId,
        userId: other.userId,
        role: "admin",
        createdAt: new Date(),
      });
      const otherCaller = await callerFor(db, other.headers);
      await otherCaller.directory.editProjectBinding({ ...input, runtimeId: alternateRuntime });
      const edited = await read();
      expect(edited).toMatchObject({
        runtimeId: alternateRuntime,
        workflowId: alternateWorkflow,
        bindingRevision: before.bindingRevision,
        disabledAt: disabled.disabledAt,
      });
      await expect(
        caller.directory.editProjectBinding({
          ...input,
          reenable: true,
          ...reviewedPair,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await read()).toEqual(edited);
      const currentPair = {
        expectedRuntimeId: alternateRuntime,
        expectedWorkflowId: alternateWorkflow,
      };
      await expect(
        caller.directory.editProjectBinding({
          ...input,
          ...currentPair,
          reenable: true,
          runtimeId: defaults.runtimeId,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await read()).toEqual(edited);

      // Health authority can change independently of the binding revision.
      await db
        .update(slackInstallationSecrets)
        .set({ healthError: "invalid_auth" })
        .where(eq(slackInstallationSecrets.accountIntegrationId, connected.accountIntegrationId));
      const policy = await readPolicy();
      await expect(
        caller.directory.editProjectBinding({
          ...input,
          runtimeId: defaults.runtimeId,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        caller.directory.editProjectBinding({
          ...input,
          reenable: true,
          ...currentPair,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await read()).toEqual(edited);
      expect(await readPolicy()).toEqual(policy);
      await db
        .update(slackInstallationSecrets)
        .set({ healthError: null })
        .where(eq(slackInstallationSecrets.accountIntegrationId, connected.accountIntegrationId));

      const activated = await caller.directory.editProjectBinding({
        ...input,
        reenable: true,
        ...currentPair,
      });
      expect(activated.bindingRevision).toBe(before.bindingRevision + 1);
      const active = await read();
      expect(active).toMatchObject({
        runtimeId: alternateRuntime,
        workflowId: alternateWorkflow,
        bindingRevision: activated.bindingRevision,
        disabledAt: null,
        disabledReason: null,
      });
      expect((await readPolicy()).taskNotificationsEnabled).toBe(false);
      await expect(
        caller.directory.editProjectBinding({
          ...input,
          taskNotificationsEnabled: true,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await read()).toEqual(active);
      expect((await readPolicy()).taskNotificationsEnabled).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects missing models, allows disconnected runtimes and preserves routing after a refused edit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "runtime-bind@example.com",
        password: "password12345",
        handle: "runtime-owner",
        organizationHandle: "runtime-org",
      });
      const caller = await callerFor(db, headers);
      const defaults = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_RUNTIME", team_id: "T_RUNTIME" },
      });
      const input = {
        accountId: organizationId,
        ...defaults,
        externalWorkspaceId: "T_RUNTIME",
        botToken: "b",
        signingSecret: "s",
      };
      const { runtimeId: badRuntime } = await createTestRuntime(db, {
        accountId: organizationId,
        availableAdapters: [],
      });
      await expect(
        connectSlackBinding(caller, { ...input, runtimeId: badRuntime }),
      ).rejects.toThrow("models_unavailable");
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_MISSING", team_id: "T_MISSING" },
      });
      await expect(
        connectSlackBinding(caller, {
          ...input,
          externalWorkspaceId: "T_MISSING",
          runtimeId: "missing",
        }),
      ).rejects.toThrow("no_runtime_bound");
      currentClient = createFakeSlackClient({ authTest: { user_id: "U_GOOD", team_id: "T_GOOD" } });
      const binding = await connectSlackBinding(caller, {
        ...input,
        externalWorkspaceId: "T_GOOD",
      });
      const pair = {
        accountIntegrationId: binding.accountIntegrationId,
        projectId: defaults.projectId,
        runtimeId: defaults.runtimeId,
        workflowId: defaults.workflowId,
      };
      await expect(caller.directory.checkBindingPair(pair)).resolves.toEqual({ ok: true });
      const incompatible = await caller.directory.checkBindingPair({
        ...pair,
        runtimeId: badRuntime,
      });
      expect(incompatible).toMatchObject({
        ok: false,
        field: "pair",
        reason: "models_unavailable",
      });
      if (incompatible.ok) throw new Error("Incompatible binding pair accepted");
      expect(incompatible.message).toContain("lacks models");
      const sibling = await seedProject(db, organizationId);
      await expect(
        caller.directory.checkBindingPair({ ...pair, workflowId: sibling.workflowId }),
      ).resolves.toMatchObject({
        ok: false,
        field: "workflow",
        reason: "workflow_not_in_project",
      });
      await expect(
        caller.directory.checkBindingPair({ ...pair, runtimeId: "missing" }),
      ).resolves.toMatchObject({
        ok: false,
        field: "runtime",
        reason: "no_runtime_bound",
      });
      const before = required(
        (
          await db.select().from(projectIntegrations).where(eq(projectIntegrations.id, binding.id))
        )[0],
      );
      await expect(
        caller.directory.editProjectBinding({
          accountIntegrationId: binding.accountIntegrationId,
          projectId: defaults.projectId,
          bindingRevision: before.bindingRevision,
          runtimeId: badRuntime,
        }),
      ).rejects.toThrow("models_unavailable");
      expect(
        (
          await db.select().from(projectIntegrations).where(eq(projectIntegrations.id, binding.id))
        )[0],
      ).toEqual(before);
      await expect(
        caller.directory.updateIntegrationSettings({
          projectId: defaults.projectId,
          integrationId: binding.id,
          runtimeId: badRuntime,
          workflowId: defaults.workflowId,
        }),
      ).rejects.toThrow("models_unavailable");
      const [saved] = await db
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, binding.id));
      expect(saved?.runtimeId).toBe(defaults.runtimeId);
      expect(saved?.disabledAt).toBeNull();
      const { runtimeId: personal } = await createTestRuntime(db, {
        accountId: organizationId,
        assigneeUserId: defaults.ownerId,
      });
      // Actor owns the runtime, but the stored task creator is a different member.
      const other = await signUpAndCreateOrganization({
        auth,
        email: "runtime-other@example.com",
        password: "password12345",
        handle: "runtime-other",
        organizationHandle: "runtime-other-org",
      });
      const [otherMember] = await db
        .select()
        .from(members)
        .where(eq(members.organizationId, other.organizationId));
      if (!otherMember) throw new Error("missing member");
      await db.insert(members).values({
        id: ulid(),
        organizationId,
        userId: otherMember.userId,
        role: "admin",
        createdAt: new Date(),
      });
      const { runtimeId: anotherPersonal } = await createTestRuntime(db, {
        accountId: organizationId,
        assigneeUserId: otherMember.userId,
      });
      await expect(
        caller.directory.checkBindingPair({ ...pair, runtimeId: anotherPersonal }),
      ).resolves.toMatchObject({
        ok: false,
        field: "runtime",
        reason: "runtime_ineligible",
      });
      await expect(
        caller.directory.checkBindingPair({ ...pair, runtimeId: personal }),
      ).resolves.toEqual({ ok: true });
      await db
        .update(projectIntegrations)
        .set({ createdBy: otherMember.userId })
        .where(eq(projectIntegrations.id, binding.id));
      await expect(
        caller.directory.checkBindingPair({ ...pair, runtimeId: personal }),
      ).resolves.toMatchObject({
        ok: false,
        field: "runtime",
        reason: "runtime_ineligible",
      });
      await expect(
        caller.directory.updateIntegrationSettings({
          projectId: defaults.projectId,
          integrationId: binding.id,
          runtimeId: personal,
          workflowId: defaults.workflowId,
        }),
      ).rejects.toThrow("runtime_ineligible");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks runtime models after auth.test", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "runtime-race@example.com",
        password: "password12345",
        handle: "runtime-race",
        organizationHandle: "runtime-race-org",
      });
      const caller = await callerFor(db, headers);
      const defaults = await seedProject(db, organizationId);
      const fake = createFakeSlackClient({ authTest: { user_id: "U_RACE", team_id: "T_RACE" } });
      const original = fake.authTest.bind(fake);
      fake.authTest = async () => {
        await db
          .update(runtimes)
          .set({ availableAdapters: [] })
          .where(eq(runtimes.id, defaults.runtimeId));
        return original();
      };
      currentClient = fake;
      await expect(
        connectSlackBinding(caller, {
          accountId: organizationId,
          ...defaults,
          externalWorkspaceId: "T_RACE",
          botToken: "b",
          signingSecret: "s",
        }),
      ).rejects.toThrow("models_unavailable");
      expect(
        await db
          .select()
          .from(projectIntegrations)
          .where(eq(projectIntegrations.projectId, defaults.projectId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The collision check answers "does any workspace name shadow one of THIS
   * project's role names?" — its answer expires the moment the role set changes.
   * Without a re-arm a workspace that scanned clean silently goes dirty and
   * nobody learns until a human's `@tech` mention fails to reach unc.
   */
  it("re-arms the roster scan when a role is created or renamed, but not otherwise", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner5@example.com",
        password: "password12345",
        handle: "owner5",
        organizationHandle: "acme5",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({ authTest: { user_id: "U_BOT", team_id: "T_REAL" } });
      const { id: integrationId } = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_REAL",
        botToken: "xoxb-x",
        signingSecret: "s",
        runtimeId,
        workflowId,
      });

      const settle = async () => {
        await db
          .update(slackProjectBindingSettings)
          .set({ rosterScanState: "done" })
          .where(eq(slackProjectBindingSettings.projectIntegrationId, integrationId));
      };
      const state = async () => {
        const [row] = await db
          .select({ state: slackProjectBindingSettings.rosterScanState })
          .from(slackProjectBindingSettings)
          .where(eq(slackProjectBindingSettings.projectIntegrationId, integrationId))
          .limit(1);
        return row?.state;
      };

      await settle();
      const role = await caller.role.create({
        projectId,
        name: "tech",
        description: "d",
        systemPrompt: "p",
        agent: { type: "claude", model: "sonnet" },
      });
      expect(await state()).toBe("pending");

      await settle();
      await caller.role.update({ projectId, id: role?.id ?? "", description: "changed" });
      // A description edit cannot shadow anything.
      expect(await state()).toBe("done");

      await caller.role.update({ projectId, id: role?.id ?? "", name: "tech-lead" });
      expect(await state()).toBe("pending");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("persists self-serve policy only on the explicitly selected binding", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner4@example.com",
        password: "password12345",
        handle: "owner4",
        organizationHandle: "acme4",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);

      currentClient = createFakeSlackClient({ authTest: { user_id: "U_BOT", team_id: "T_ONE" } });
      const first = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_ONE",
        botToken: "xoxb-1",
        signingSecret: "s",
        runtimeId,
        workflowId,
      });
      currentClient = createFakeSlackClient({ authTest: { user_id: "U_BOT2", team_id: "T_TWO" } });
      const second = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_TWO",
        botToken: "xoxb-2",
        signingSecret: "s",
        runtimeId,
        workflowId,
      });

      // A second workspace INSERTS; it must not overwrite the first binding.
      expect(second.id).not.toBe(first.id);
      expect(
        await db
          .select()
          .from(projectIntegrations)
          .where(eq(projectIntegrations.projectId, projectId)),
      ).toHaveLength(2);

      await expect(
        caller.directory.setSelfServeClaimEnabled({
          accountIntegrationId: second.accountIntegrationId,
          enabled: false,
        }),
      ).resolves.toMatchObject({
        id: second.accountIntegrationId,
        selfServeClaimEnabled: false,
      });
      const inventory = await caller.directory.listAccountIntegrations({
        accountId: organizationId,
      });
      expect(
        inventory.find((row) => row.id === first.accountIntegrationId)?.selfServeClaimEnabled,
      ).toBe(true);
      expect(
        inventory.find((row) => row.id === second.accountIntegrationId)?.selfServeClaimEnabled,
      ).toBe(false);
      const persisted = await db
        .select({
          id: slackInstallationSecrets.accountIntegrationId,
          enabled: slackInstallationSecrets.selfServeClaimEnabled,
        })
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountId, organizationId));
      expect(Object.fromEntries(persisted.map((row) => [row.id, row.enabled]))).toEqual({
        [first.accountIntegrationId]: true,
        [second.accountIntegrationId]: false,
      });

      // The account-owned procedure requires the exact installation id.
      await expect(
        caller.directory.setSelfServeClaimEnabled({
          accountIntegrationId: "missing-integration",
          enabled: false,
        }),
      ).rejects.toThrow(/integration_not_found/);
      // Identities are addressed by connection, so two workspaces on one
      // project can no longer be ambiguous — each names its own, and neither
      // can be reached through the other's id.
      await expect(
        caller.directory.listIdentities({ accountIntegrationId: "missing-integration" }),
      ).rejects.toThrow(/integration_not_found/);
      await expect(
        caller.directory.listIdentities({ accountIntegrationId: first.accountIntegrationId }),
      ).resolves.toEqual([]);
      await expect(
        caller.directory.listIdentities({ accountIntegrationId: second.accountIntegrationId }),
      ).resolves.toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rotates credentials atomically without changing routing defaults and returns no credentials", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "rotation-owner@example.com",
        password: "password12345",
        handle: "rotation-owner",
        organizationHandle: "rotation-org",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_ROTATE", team_id: "T_ROTATE", bot_id: "B_ROTATE" },
      });
      const created = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_ROTATE",
        botToken: "xoxb-original",
        signingSecret: "secret-original",
        runtimeId,
        workflowId,
      });
      await db
        .update(slackInstallationSecrets)
        .set({ appId: "A_OLD" })
        .where(eq(slackInstallationSecrets.accountIntegrationId, created.accountIntegrationId));
      await db
        .update(slackProjectBindingSettings)
        .set({
          rosterScanState: "done",
          rosterScanTruncated: true,
          rosterWarningsOverflow: 7,
        })
        .where(eq(slackProjectBindingSettings.projectIntegrationId, created.id));

      const invalid = createFakeSlackClient({});
      currentClient = {
        ...invalid,
        authTest: () => Promise.reject(new SlackApiError("auth.test", "invalid_auth")),
      };
      const invalidRotation = await caller.directory
        .rotateIntegrationCredentials({
          accountIntegrationId: created.accountIntegrationId,
          botToken: "xoxb-invalid",
          signingSecret: "secret-must-not-land",
        })
        .catch((error: Error) => error);
      expect(invalidRotation).toMatchObject({ message: "invalid_auth" });
      expect(JSON.stringify(invalidRotation)).not.toMatch(/xoxb-invalid|secret-must-not-land/);
      let [accountRow] = await db
        .select()
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, created.accountIntegrationId))
        .limit(1);
      expect(accountRow?.botId).toBe("B_ROTATE");
      expect(decryptedSlackStorage(accountRow)).toMatchObject({
        botToken: "xoxb-original",
        signingSecret: "secret-original",
        appId: "A_OLD",
      });
      let [bindingRow] = await db
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, created.id));
      expect(bindingRow).toMatchObject({
        runtimeId,
        workflowId,
      });
      let [bindingSettings] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, created.id));
      expect(bindingSettings).toMatchObject({ rosterWarningsOverflow: 7 });

      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_ROTATE", team_id: "T_ROTATE", bot_id: "B_FRESH" },
      });
      const response = await caller.directory.rotateIntegrationCredentials({
        accountIntegrationId: created.accountIntegrationId,
        botToken: "xoxb-fresh",
        signingSecret: "secret-fresh",
      });
      expect(response).toMatchObject({ accountIntegrationId: created.accountIntegrationId });
      expect(JSON.stringify(response)).not.toMatch(/xoxb|secret|U_ROTATE/);
      [accountRow] = await db
        .select()
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, created.accountIntegrationId))
        .limit(1);
      expect(accountRow?.botId).toBe("B_FRESH");
      expect(decryptedSlackStorage(accountRow)).toMatchObject({
        botToken: "xoxb-fresh",
        signingSecret: "secret-fresh",
        appId: null,
        healthError: null,
      });
      [bindingRow] = await db
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, created.id));
      expect(bindingRow).toMatchObject({
        runtimeId,
        workflowId,
      });
      [bindingSettings] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, created.id));
      expect(bindingSettings).toMatchObject({
        rosterScanState: "pending",
        rosterScanTruncated: false,
        rosterWarnings: [],
        rosterWarningsOverflow: 0,
      });
      const inventory = await caller.directory.listIntegrations({ projectId });
      expect(JSON.stringify(inventory)).not.toMatch(/xoxb|secret-fresh|U_ROTATE|A_OLD/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The headline defect: a stale signing secret means every subsequent
   * callback fails signature verification and never reaches routing, but a
   * PRIOR observation (from before rotation) would otherwise keep reading
   * "Receiving events" / "Setup complete" — telling the admin the event path
   * works at exactly the moment it stopped working. Since rotation is when an
   * admin is most likely to be checking, this is the same class of lie the
   * whole credentials/events split exists to remove.
   */
  it("clears a stale events-received observation on credential rotation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "rotation-clears-owner@example.com",
        password: "password12345",
        handle: "rotation-clears-owner",
        organizationHandle: "rotation-clears-org",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_CLEARS", team_id: "T_CLEARS" },
      });
      const integration = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_CLEARS",
        botToken: "xoxb-pre-rotation",
        signingSecret: "secret-pre-rotation",
        runtimeId,
        workflowId,
      });
      // Simulate a verified event that landed before rotation — the exact
      // shape `ingress.ts`'s `recordInboundEvent` would have written.
      await db
        .update(slackInstallationSecrets)
        .set({
          lastInboundEventAt: new Date("2026-01-01T00:00:00.000Z"),
          lastInboundEventType: "app_mention",
          lastInboundEventChannelId: "C_PRE_ROTATION",
        })
        .where(eq(slackInstallationSecrets.accountIntegrationId, integration.accountIntegrationId));

      const [beforeRotation] = await caller.directory.listIntegrations({ projectId });
      expect(beforeRotation?.events).toEqual({
        status: "received",
        at: new Date("2026-01-01T00:00:00.000Z"),
        type: "app_mention",
        channelId: "C_PRE_ROTATION",
      });

      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_CLEARS", team_id: "T_CLEARS" },
      });
      await caller.directory.rotateIntegrationCredentials({
        accountIntegrationId: integration.accountIntegrationId,
        botToken: "xoxb-post-rotation",
        signingSecret: "secret-post-rotation",
      });

      const [afterRotation] = await caller.directory.listIntegrations({ projectId });
      expect(afterRotation?.events).toEqual({ status: "never_received" });
      const [row] = await db
        .select({
          at: slackInstallationSecrets.lastInboundEventAt,
          type: slackInstallationSecrets.lastInboundEventType,
          channelId: slackInstallationSecrets.lastInboundEventChannelId,
        })
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, integration.accountIntegrationId))
        .limit(1);
      expect(row).toEqual({ at: null, type: null, channelId: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("scopes the rotation-cleared observation to the rotated integration only", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const [victim, other] = await Promise.all([
        signUpAndCreateOrganization({
          auth,
          email: "rotation-fence-victim@example.com",
          password: "password12345",
          handle: "rotation-fence-victim",
          organizationHandle: "rotation-fence-victim-org",
        }),
        signUpAndCreateOrganization({
          auth,
          email: "rotation-fence-other@example.com",
          password: "password12345",
          handle: "rotation-fence-other",
          organizationHandle: "rotation-fence-other-org",
        }),
      ]);
      const victimCaller = await callerFor(db, victim.headers);
      const victimProject = await seedProject(db, victim.organizationId);
      const otherProject = await seedProject(db, other.organizationId);

      currentClient = createFakeSlackClient({ authTest: { user_id: "U_V", team_id: "T_V" } });
      const victimIntegration = await connectSlackBinding(victimCaller, {
        accountId: victim.organizationId,
        projectId: victimProject.projectId,
        externalWorkspaceId: "T_V",
        botToken: "xoxb-victim",
        signingSecret: "secret-victim",
        runtimeId: victimProject.runtimeId,
        workflowId: victimProject.workflowId,
      });
      const otherCaller = await callerFor(db, other.headers);
      currentClient = createFakeSlackClient({ authTest: { user_id: "U_O", team_id: "T_O" } });
      const otherIntegration = await connectSlackBinding(otherCaller, {
        accountId: other.organizationId,
        projectId: otherProject.projectId,
        externalWorkspaceId: "T_O",
        botToken: "xoxb-other",
        signingSecret: "secret-other",
        runtimeId: otherProject.runtimeId,
        workflowId: otherProject.workflowId,
      });

      const observedAt = new Date("2026-01-01T00:00:00.000Z");
      await db
        .update(slackInstallationSecrets)
        .set({
          lastInboundEventAt: observedAt,
          lastInboundEventType: "message",
          lastInboundEventChannelId: "C_EITHER",
        })
        .where(
          eq(slackInstallationSecrets.accountIntegrationId, victimIntegration.accountIntegrationId),
        );
      await db
        .update(slackInstallationSecrets)
        .set({
          lastInboundEventAt: observedAt,
          lastInboundEventType: "message",
          lastInboundEventChannelId: "C_EITHER",
        })
        .where(
          eq(slackInstallationSecrets.accountIntegrationId, otherIntegration.accountIntegrationId),
        );

      currentClient = createFakeSlackClient({ authTest: { user_id: "U_V", team_id: "T_V" } });
      await victimCaller.directory.rotateIntegrationCredentials({
        accountIntegrationId: victimIntegration.accountIntegrationId,
        botToken: "xoxb-victim-rotated",
        signingSecret: "secret-victim-rotated",
      });

      const [victimRow] = await db
        .select({ at: slackInstallationSecrets.lastInboundEventAt })
        .from(slackInstallationSecrets)
        .where(
          eq(slackInstallationSecrets.accountIntegrationId, victimIntegration.accountIntegrationId),
        )
        .limit(1);
      expect(victimRow?.at).toBeNull();
      const [otherRow] = await db
        .select({ at: slackInstallationSecrets.lastInboundEventAt })
        .from(slackInstallationSecrets)
        .where(
          eq(slackInstallationSecrets.accountIntegrationId, otherIntegration.accountIntegrationId),
        )
        .limit(1);
      expect(otherRow?.at).toEqual(observedAt);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fences disconnect and rotation in both lifecycle interleavings", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "race-owner@example.com",
        password: "password12345",
        handle: "race-owner",
        organizationHandle: "race-org",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId, ownerId } = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({ authTest: { user_id: "U_RACE", team_id: "T_RACE" } });
      const integration = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_RACE",
        botToken: "xoxb-old",
        signingSecret: "old-secret",
        runtimeId,
        workflowId,
      });

      const base = createFakeSlackClient({ authTest: { user_id: "U_RACE", team_id: "T_RACE" } });
      let disconnected = false;
      currentClient = {
        ...base,
        authTest: async () => {
          if (!disconnected) {
            disconnected = true;
            await caller.directory.disconnectIntegration({
              accountIntegrationId: integration.accountIntegrationId,
            });
          }
          return { user_id: "U_RACE", team_id: "T_RACE", is_enterprise_install: false };
        },
      };
      await expect(
        caller.directory.rotateIntegrationCredentials({
          accountIntegrationId: integration.accountIntegrationId,
          botToken: "xoxb-stale",
          signingSecret: "stale-secret",
        }),
      ).rejects.toThrow(/integration_lifecycle_changed/);
      const [disabledSnapshot] = await db
        .select({
          disabledReason: accountIntegrations.disabledReason,
          accessRevision: accountIntegrations.accessRevision,
          botToken: slackInstallationSecrets.botToken,
        })
        .from(accountIntegrations)
        .innerJoin(
          slackInstallationSecrets,
          eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
        )
        .where(eq(accountIntegrations.id, integration.accountIntegrationId))
        .limit(1);
      expect(disabledSnapshot?.disabledReason).toBe("disconnected");
      expect(disabledSnapshot?.accessRevision).toBe(integration.accessRevision + 1);
      if (!disabledSnapshot) throw new Error("Disabled Slack installation missing");
      expect(
        decryptSlackBotToken(integration.accountIntegrationId, disabledSnapshot.botToken),
      ).toBe("xoxb-old");

      currentClient = createFakeSlackClient({ authTest: { user_id: "U_RACE", team_id: "T_RACE" } });
      await caller.directory.rotateIntegrationCredentials({
        accountIntegrationId: integration.accountIntegrationId,
        botToken: "xoxb-new",
        signingSecret: "new-secret",
      });
      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        commandId: `test-directory-create-${taskId}`,
        ingress: "browser",
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId,
          integrationId: integration.id,
          slug: "disconnect-rotation-race",
          title: "Disconnect rotation race",
          content: "",
          deliveryCode: "not_required",
          origin: "channel",
          requirePlanApproval: false,
          createdBy: ownerId,

          resultRequirement: "optional",
        }),

        receipt: { scope: "project", scopeId: projectId },
      });
      await installLegacyTaskStatusPreset(db, taskId, "running");
      const refId = crypto.randomUUID();
      await db.insert(taskChannels).values({
        id: refId,
        taskId,
        provider: "slack",
        logicalKey: "slack:T_RACE:C_RACE:1.0",
        kind: "thread",
        coordinates: {},
      });

      let rotationAdvanced = false;
      const racingCaller = await callerFor(
        afterNextIntegrationRead(db, async () => {
          await caller.directory.rotateIntegrationCredentials({
            accountIntegrationId: integration.accountIntegrationId,
            botToken: "xoxb-newer",
            signingSecret: "newer-secret",
          });
          rotationAdvanced = true;
        }),
        headers,
      );
      const disconnectAttempt = racingCaller.directory.disconnectIntegration({
        accountIntegrationId: integration.accountIntegrationId,
      });
      await expect(disconnectAttempt).rejects.toHaveProperty("code", "CONFLICT");
      await expect(disconnectAttempt).rejects.toThrow(/integration_lifecycle_changed/);
      expect(rotationAdvanced).toBe(true);
      const [enabled] = await db
        .select({
          disabledAt: accountIntegrations.disabledAt,
          disabledReason: accountIntegrations.disabledReason,
          accessRevision: accountIntegrations.accessRevision,
          botToken: slackInstallationSecrets.botToken,
        })
        .from(accountIntegrations)
        .innerJoin(
          slackInstallationSecrets,
          eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
        )
        .where(eq(accountIntegrations.id, integration.accountIntegrationId))
        .limit(1);
      if (!enabled) throw new Error("Enabled Slack installation missing");
      expect(enabled).toMatchObject({
        disabledAt: null,
        disabledReason: null,
        accessRevision: integration.accessRevision + 2,
      });
      expect(decryptSlackBotToken(integration.accountIntegrationId, enabled.botToken)).toBe(
        "xoxb-newer",
      );
      const [liveTask] = await db
        .select({ status: taskStatusSql })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      const [liveRef] = await db
        .select({ closedAt: taskChannels.closedAt })
        .from(taskChannels)
        .where(eq(taskChannels.id, refId));
      expect(liveTask?.status).toBe("running");
      expect(liveRef?.closedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns a closed health union and never probes a disabled binding", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "health-owner@example.com",
        password: "password12345",
        handle: "health-owner",
        organizationHandle: "health-org",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_HEALTH", team_id: "T_HEALTH" },
      });
      const integration = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_HEALTH",
        botToken: "xoxb-health",
        signingSecret: "health-secret",
        runtimeId,
        workflowId,
      });

      const failing = createFakeSlackClient({});
      currentClient = {
        ...failing,
        authTest: () => Promise.reject(new SlackApiError("auth.test", "invalid_auth")),
      };
      const unhealthy = await caller.directory.checkIntegrationHealth({
        accountIntegrationId: integration.accountIntegrationId,
      });
      expect(unhealthy).toMatchObject({ status: "unhealthy", error: "invalid_auth" });
      expect(JSON.stringify(unhealthy)).not.toMatch(/xoxb|health-secret/);

      await caller.directory.disconnectIntegration({
        accountIntegrationId: integration.accountIntegrationId,
      });
      const mustNotBeCalled = createFakeSlackClient({});
      currentClient = mustNotBeCalled;
      await expect(
        caller.directory.checkIntegrationHealth({
          accountIntegrationId: integration.accountIntegrationId,
        }),
      ).resolves.toMatchObject({ status: "disabled", error: "integration_disabled" });
      expect(mustNotBeCalled.calls).toHaveLength(0);
      const [stored] = await db
        .select({ error: slackInstallationSecrets.healthError })
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, integration.accountIntegrationId))
        .limit(1);
      expect(stored?.error).toBe("integration_disabled");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The workspace name is display-only and always optional. It titles a binding
   * in settings so an admin reads "Acme" instead of `T_NAMED`, but it is never
   * an identifier — `externalWorkspaceId` stays what the unique index, ingress
   * and identity paths key on.
   */
  it("captures the workspace name at bind, refreshes it on health check, and never clears it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "wsname-owner@example.com",
        password: "password12345",
        handle: "wsname-owner",
        organizationHandle: "wsname-org",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);
      const storedName = async (id: string): Promise<string | null> => {
        const [row] = await db
          .select({ name: slackInstallationSecrets.externalWorkspaceName })
          .from(slackInstallationSecrets)
          .where(eq(slackInstallationSecrets.accountIntegrationId, id))
          .limit(1);
        return row?.name ?? null;
      };

      // Slack answers `auth.test` without a `team` — the binding is created and
      // usable, it simply has no name to show yet.
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_NAMED", team_id: "T_NAMED" },
      });
      const integration = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_NAMED",
        botToken: "xoxb-named",
        signingSecret: "named-secret",
        runtimeId,
        workflowId,
      });
      expect(await storedName(integration.accountIntegrationId)).toBeNull();
      const [beforeNaming] = await caller.directory.listIntegrations({ projectId });
      expect(beforeNaming?.externalWorkspaceName).toBeNull();

      // A health check is the only call that re-runs `auth.test` on a live
      // binding, so it is what fills the name in and what tracks a rename.
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_NAMED", team_id: "T_NAMED", team: "Acme HQ" },
      });
      await caller.directory.checkIntegrationHealth({
        accountIntegrationId: integration.accountIntegrationId,
      });
      expect(await storedName(integration.accountIntegrationId)).toBe("Acme HQ");

      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_NAMED", team_id: "T_NAMED", team: "Acme Global" },
      });
      await caller.directory.checkIntegrationHealth({
        accountIntegrationId: integration.accountIntegrationId,
      });
      expect(await storedName(integration.accountIntegrationId)).toBe("Acme Global");

      // A FAILED check says nothing about the workspace's name, so the stored
      // one survives rather than being blanked alongside the health error.
      const failing = createFakeSlackClient({});
      currentClient = {
        ...failing,
        authTest: () => Promise.reject(new SlackApiError("auth.test", "invalid_auth")),
      };
      await caller.directory.checkIntegrationHealth({
        accountIntegrationId: integration.accountIntegrationId,
      });
      expect(await storedName(integration.accountIntegrationId)).toBe("Acme Global");

      // Nor does a successful check that simply carries no `team`.
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_NAMED", team_id: "T_NAMED" },
      });
      await caller.directory.checkIntegrationHealth({
        accountIntegrationId: integration.accountIntegrationId,
      });
      expect(await storedName(integration.accountIntegrationId)).toBe("Acme Global");

      const [named] = await caller.directory.listIntegrations({ projectId });
      expect(named).toMatchObject({
        externalWorkspaceId: "T_NAMED",
        externalWorkspaceName: "Acme Global",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The headline case this split exists to fix: a valid token proves the app
   * CAN call Slack, not that Slack CAN reach the app. Before this column
   * existed, a binding in exactly this state — checked, token good, zero
   * events ever delivered — rendered as plain "Healthy" with no way to tell
   * the two apart.
   */
  it("reports credentials valid and events never_received for a checked binding with no inbound event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "silent-owner@example.com",
        password: "password12345",
        handle: "silent-owner",
        organizationHandle: "silent-org",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId } = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_SILENT", team_id: "T_SILENT" },
      });
      const integration = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_SILENT",
        botToken: "xoxb-silent",
        signingSecret: "silent-secret",
        runtimeId,
        workflowId,
      });
      // connectSlack already stamps healthCheckedAt from the proving
      // auth.test; re-run the explicit check too, so this is unambiguously
      // "credentials confirmed good" and not merely "never checked".
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_SILENT", team_id: "T_SILENT" },
      });
      await caller.directory.checkIntegrationHealth({
        accountIntegrationId: integration.accountIntegrationId,
      });

      const [binding] = await caller.directory.listIntegrations({ projectId });
      expect(binding?.credentials).toEqual({ status: "valid" });
      expect(binding?.events).toEqual({ status: "never_received" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("arms core status snapshots when binding policy flips without invalidating access", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "notify-owner@example.com",
        password: "password12345",
        handle: "notify-owner",
        organizationHandle: "notify-org",
      });
      const caller = await callerFor(db, headers);
      const { projectId, runtimeId, workflowId, ownerId } = await seedProject(db, organizationId);
      currentClient = createFakeSlackClient({
        authTest: { user_id: "U_NOTIFY", team_id: "T_NOTIFY" },
      });
      const integration = await connectSlackBinding(caller, {
        accountId: organizationId,
        projectId,
        externalWorkspaceId: "T_NOTIFY",
        botToken: "xoxb-notify",
        signingSecret: "notify-secret",
        runtimeId,
        workflowId,
      });
      const integrationId = integration.id;
      const taskId = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId,
          integrationId,
          slug: "notify-task",
          title: "Notification task",
          content: "",
          createdBy: ownerId,
        }),
      );
      await seedTaskOwners(db);
      const [before] = await db
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, integrationId));
      if (!before) throw new Error("binding missing");
      const [channel] = await db
        .insert(taskChannels)
        .values({
          taskId,
          provider: "slack",
          kind: "thread",
          logicalKey: "notify-root",
          coordinates: {
            installationId: integration.accountIntegrationId,
            channel: "C_NOTIFY",
            thread_ts: "1.0",
          },
          statusSnapshot: {
            phase: "setup",
            outcome: null,
            activity: "queued",
            messageText: null,
            targets: [{ messageId: "1.1", role: "origin", answered: false, state: "queued" }],
            composer: null,
          },
        })
        .returning();
      if (!channel) throw new Error("channel missing");
      const { materializeChannelStatusRefresh } =
        await import("@/server/integrations/outbound/status-refresh");
      for (const enabled of [false, true]) {
        await caller.directory.setIntegrationTaskNotificationsEnabled({
          projectId,
          integrationId,
          enabled,
        });
        const [demand] = await db
          .select()
          .from(integrationStatusRefreshes)
          .where(eq(integrationStatusRefreshes.taskId, taskId));
        expect(demand).toBeDefined();
        const [binding] = await db
          .select()
          .from(projectIntegrations)
          .where(eq(projectIntegrations.id, integrationId));
        expect(binding?.bindingRevision).toBe(before.bindingRevision);
        expect(binding?.settingsRevision).toBe(before.settingsRevision + (enabled ? 2 : 1));
        await materializeChannelStatusRefresh(db, taskId);
        const [refreshed] = await db
          .select()
          .from(taskChannels)
          .where(eq(taskChannels.id, channel.id));
        expect(refreshed?.statusSnapshot?.targets).toEqual(channel.statusSnapshot?.targets);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("pins each core conversation to its loop revision when routing defaults change", async () => {
    const { db, pglite } = await createTestDatabase();
    currentClient = createFakeSlackClient({
      authTest: { team_id: SLACK_CORE.workspaceId, user_id: SLACK_CORE.botUserId },
    });
    const firstEvent = slackCoreMessage();
    const nextEvent = slackCoreMessage({
      ts: "1800000200.000100",
      text: `<@${SLACK_CORE.botUserId}> next`,
    });
    const f = await createSlackCoreHarness(db, {
      fake: {
        replies: {
          [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [firstEvent],
          [`${SLACK_CORE.channelId}:1800000200.000100`]: [nextEvent],
        },
      },
    });
    try {
      await f.receive(firstEvent);
      await f.inboxPass();
      const first = (await f.createdTasks())[0];
      if (!first) throw new Error("first task missing");
      const seed = await f.seedLoop("mention");
      const [revision] = await db
        .select()
        .from(projectLoopRevisions)
        .where(eq(projectLoopRevisions.id, required(seed.currentRevisionId)));
      if (revision?.config.action !== "create") throw new Error("create revision missing");
      const workflowId = ulid();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: f.scaffold.accountId,
      });
      await db.insert(workflows).values({
        id: workflowId,
        projectId: f.scaffold.projectId,
        name: "Next workflow",
        coordinatorRoleId: f.scaffold.coordinatorRoleId,
      });
      const { action, trigger, ...config } = revision.config;
      await f.loops.publish({
        loopId: seed.id,
        name: seed.name,
        action,
        runAsUserId: f.scaffold.userId,
        workflowId,
        runtimeId,
        trigger: {
          provider: "slack",
          eventTypes: ["slack.mention"],
          authorityConfig: { connectionId: f.installation.id },
          conditions: trigger.conditions,
        },
        config,
      });
      await f.receive(nextEvent);
      await f.inboxPass();
      const rows = await f.createdTasks();
      const { integrationInboxDeliveries } = await import("@/server/db/schema");
      expect(
        rows,
        JSON.stringify(
          await db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.createProjectId, f.scaffold.projectId)),
        ),
      ).toHaveLength(2);
      expect(rows.find((row) => row.id === first.id)).toMatchObject({
        workflowId: f.scaffold.workflowId,
        runtimeId: f.runtimeId,
      });
      expect(rows.find((row) => row.id !== first.id)).toMatchObject({ workflowId, runtimeId });
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("directory member title isolation", () => {
  it("updates only the target account's member title", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const admin = await signUpAndCreateOrganization({
        auth,
        email: "title-admin@example.com",
        password: "password12345",
        handle: "title-admin",
        organizationHandle: "title-admin-org",
      });
      const target = await signUpAndCreateOrganization({
        auth,
        email: "title-target@example.com",
        password: "password12345",
        handle: "title-target",
        organizationHandle: "title-target-org",
      });
      await db.insert(members).values({
        id: ulid(),
        organizationId: admin.organizationId,
        userId: target.userId,
        role: "member",
        title: "Original",
        createdAt: new Date(),
      });
      const caller = await callerFor(db, admin.headers);
      await caller.directory.setMemberTitle({
        accountId: admin.organizationId,
        userId: target.userId,
        title: "Architect",
      });
      const rows = await db
        .select({ accountId: members.organizationId, title: members.title })
        .from(members)
        .where(eq(members.userId, target.userId));
      expect(rows).toEqual(
        expect.arrayContaining([
          { accountId: admin.organizationId, title: "Architect" },
          { accountId: target.organizationId, title: null },
        ]),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("project wake bot settings", () => {
  async function fixture(db: TestDb) {
    const signed = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "wake-admin@example.com",
      password: "password12345",
      handle: "wake-admin",
      organizationHandle: "wake-org",
    });
    const caller = await callerFor(db, signed.headers);
    const scaffold = await scaffoldTask(db, {
      accountId: signed.organizationId,
      userId: signed.userId,
    });
    const slack = await seedSlackIntegration(db, scaffold);
    return {
      ...scaffold,
      ownerId: signed.userId,
      caller,
      accountId: signed.organizationId,
      integrationId: slack.integration.id,
    };
  }

  const bot = (id: string, name: string, extra: Partial<SlackUser> = {}): SlackUser => ({
    id,
    name,
    is_bot: true,
    ...extra,
  });

  it("resolves exact paginated handles, deduplicates, replaces one integration, and preserves the name cache", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await db
        .update(slackInstallationSecrets)
        .set({ botId: null })
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.integrationId));
      currentClient = createFakeSlackClient({
        listPages: [[bot("U1", "builder")], [bot("U2", "reviewer")]],
      });
      const input = {
        projectId: f.projectId,
        accountIntegrationId: f.integrationId,
        keep: [],
        add: [" @BUILDER ", "builder"],
      };
      const first = await f.caller.project.setWakeBots(input);
      const [identity] = await db
        .select()
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.integrationId));
      expect(identity?.botId).toBe("B_BOT");
      expect(first).toHaveLength(1);
      const approved = required(first[0]);
      const [entity] = await db
        .select()
        .from(accountIntegrationEntities)
        .where(eq(accountIntegrationEntities.id, approved.entityId));
      expect(entity).toMatchObject({ externalId: "U1", name: "builder", fetchedAt: new Date(0) });
      await db
        .update(accountIntegrationEntities)
        .set({ name: "Fresh provider label", fetchedAt: new Date("2026-01-01") })
        .where(eq(accountIntegrationEntities.id, approved.entityId));
      await f.caller.project.setWakeBots({
        ...input,
        keep: [approved.entityId],
        add: ["builder", "reviewer"],
      });
      const [cached] = await db
        .select()
        .from(accountIntegrationEntities)
        .where(eq(accountIntegrationEntities.id, approved.entityId));
      expect(cached).toMatchObject({
        name: "Fresh provider label",
        fetchedAt: new Date("2026-01-01"),
      });
      const otherId = await seedGitlabBot(db, { accountId: f.accountId, memberships: [] });
      resolveUser.mockResolvedValue({ userId: "88", login: "forge-bot" });
      await f.caller.project.setWakeBots({
        ...input,
        accountIntegrationId: otherId,
        add: ["forge-bot"],
      });
      await f.caller.project.setWakeBots({ ...input, keep: [approved.entityId], add: [] });
      const listing = await f.caller.directory.listProjectIntegrations({ projectId: f.projectId });
      expect(listing.integrations.find((i) => i.id === f.integrationId)?.wakeBots).toEqual([
        { entityId: approved.entityId, name: "Fresh provider label" },
      ]);
      expect(listing.integrations.find((i) => i.id === otherId)?.wakeBots).toHaveLength(1);
      await expect(
        f.caller.project.setWakeBots({ ...input, keep: ["unapproved"] }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await db.select().from(projectWakeBots)).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["ambiguous", [[bot("U1", "build")], [bot("U2", "BUILD")]]],
    ["human", [[bot("U1", "build", { is_bot: false })]]],
    ["deleted", [[bot("U1", "build", { deleted: true })]]],
    ["unknown", [[bot("U1", "builder")]]],
  ])("rejects %s Slack handles without altering approval or cache", async (_reason, pages) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      currentClient = createFakeSlackClient({ listPages: pages });
      await expect(
        f.caller.project.setWakeBots({
          projectId: f.projectId,
          accountIntegrationId: f.integrationId,
          keep: [],
          add: ["build"],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await db.select().from(projectWakeBots)).toEqual([]);
      expect(await db.select().from(accountIntegrationEntities)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("requires account admin for writes but lets members read approved labels", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      currentClient = createFakeSlackClient({ listPages: [[bot("U1", "build")]] });
      await f.caller.project.setWakeBots({
        projectId: f.projectId,
        accountIntegrationId: f.integrationId,
        keep: [],
        add: ["build"],
      });
      await db.update(members).set({ role: "member" }).where(eq(members.userId, f.ownerId));
      expect(
        (
          await f.caller.directory.listProjectIntegrations({ projectId: f.projectId })
        ).integrations.find((i) => i.id === f.integrationId)?.wakeBots,
      ).toHaveLength(1);
      await expect(
        f.caller.project.setWakeBots({
          projectId: f.projectId,
          accountIntegrationId: f.integrationId,
          keep: [],
          add: [],
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await db.select().from(projectWakeBots)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("checks ownership, selected grants, disabled integrations and Slack bindings, while accepting all_projects Forge access", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const integrationId = await seedGitlabBot(db, {
        accountId: f.accountId,
        memberships: [],
        grants: [],
      });
      const input = {
        projectId: f.projectId,
        accountIntegrationId: integrationId,
        keep: [],
        add: [],
      };
      await expect(f.caller.project.setWakeBots(input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await db.insert(accountIntegrationProjects).values({
        accountId: f.accountId,
        accountIntegrationId: integrationId,
        projectId: f.projectId,
      });
      await expect(f.caller.project.setWakeBots(input)).resolves.toEqual([]);
      await db
        .delete(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.accountIntegrationId, integrationId));
      await db
        .update(accountIntegrations)
        .set({ accessMode: "all_projects" })
        .where(eq(accountIntegrations.id, integrationId));
      await expect(f.caller.project.setWakeBots(input)).resolves.toEqual([]);
      await db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "disconnected" })
        .where(eq(accountIntegrations.id, integrationId));
      await expect(f.caller.project.setWakeBots(input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await db
        .update(projectIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "disconnected" })
        .where(eq(projectIntegrations.accountIntegrationId, f.integrationId));
      await expect(
        f.caller.project.setWakeBots({ ...input, accountIntegrationId: f.integrationId }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      const foreign = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "foreign-wake@example.com",
        password: "password12345",
        handle: "foreign-wake",
        organizationHandle: "foreign-wake-org",
      });
      const foreignId = await seedGitlabBot(db, {
        accountId: foreign.organizationId,
        botUserId: "902",
        memberships: [],
      });
      await expect(
        f.caller.project.setWakeBots({ ...input, accountIntegrationId: foreignId }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["not_found", "ambiguous", "runtime_absent"] as const)(
    "maps Forge %s lookup failures without persisting approvals",
    async (reason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await fixture(db);
        const integrationId = await seedGitlabBot(db, { accountId: f.accountId, memberships: [] });
        resolveUser.mockRejectedValueOnce(
          reason === "runtime_absent"
            ? new RuntimeRequiredError()
            : new GitProviderError("lookup", null, reason),
        );
        await expect(
          f.caller.project.setWakeBots({
            projectId: f.projectId,
            accountIntegrationId: integrationId,
            keep: [],
            add: ["builder"],
          }),
        ).rejects.toMatchObject({
          code: reason === "runtime_absent" ? "PRECONDITION_FAILED" : "BAD_REQUEST",
        });
        expect(await db.select().from(projectWakeBots)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("enforces 50 across integrations and rolls back an overflowing replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const names = Array.from({ length: 50 }, (_, n) => `bot${n}`);
      currentClient = createFakeSlackClient({ listPages: [names.map((name) => bot(name, name))] });
      const input = {
        projectId: f.projectId,
        accountIntegrationId: f.integrationId,
        keep: [],
        add: names,
      };
      await expect(
        f.caller.project.setWakeBots({ ...input, add: [...names, "extra"] }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await f.caller.project.setWakeBots(input);
      const integrationId = await seedGitlabBot(db, { accountId: f.accountId, memberships: [] });
      resolveUser.mockResolvedValue({ userId: "51", login: "extra" });
      await expect(
        f.caller.project.setWakeBots({
          ...input,
          accountIntegrationId: integrationId,
          add: ["extra"],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await db.select().from(projectWakeBots)).toHaveLength(50);
      expect(await db.select().from(accountIntegrationEntities)).toHaveLength(50);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  function wakeEvidence(
    f: { accountId: string; projectId: string },
    integrationId: string,
    via: "installation" | "pat" = "installation",
  ) {
    const repository = {
      host: "gitlab.example",
      id: "1",
      fullPath: "team/app",
      url: "https://gitlab.example/team/app",
    };
    const config: JsonValue =
      via === "installation" ? { via, integrationId } : { via, projectId: f.projectId };
    const authority = {
      mode: "remote",
      provider: "gitlab",
      accountId: f.accountId,
      repository,
      activationEpoch: ulid(),
      config,
      anchor: {
        accountId: f.accountId,
        projectId: f.projectId,
        remoteId: ulid(),
        repoUrl: repository.url,
        provider: "gitlab",
        forgeRepoId: repository.id,
        defaultBranch: "main",
        purpose: "automation",
        kind: via === "installation" ? "gitlab_bot" : "pat",
        integrationId,
        lifecycleRevision: 1,
        accessRevision: 1,
        installationId: null,
        slot: null,
        patMembershipExpiresAt: null,
        grant: null,
        expiresAt: null,
      },
    };
    return {
      mode: "remote_ingress",
      authority,
      routing: {
        semanticId: ulid(),
        designation: null,
        destinations: [authority],
        createProjectId: f.projectId,
        projectRefusal: null,
        ownerRefusal: null,
        owner: null,
        candidates: [],
      },
    };
  }
  async function occurrence(
    db: TestDb,
    accountId: string,
    connectionKey: string,
    provider = "slack",
    frozen: JsonValue = {},
  ) {
    const actor = {
      providerUserId: "U1",
      isBot: true,
      machine: false,
      botPrincipal: { userId: "U1" },
    };
    const [row] = await db
      .insert(integrationInbox)
      .values({
        accountId,
        connectionKey,
        provider,
        occurrenceId: ulid(),
        payloadHash: "a".repeat(64),
        eventClass: "fresh",
        eventType: "message",
        actor,
        envelope: {
          provider,
          type: "message",
          actor,
          subject: {},
          receivedAt: new Date().toISOString(),
        },
        payload: {},
        accessTarget: { kind: provider === "gitlab" ? "gitlab_repository" : "test", frozen },
        receivedAt: new Date(),
      })
      .returning();
    return required(row);
  }

  it("scopes wake authority to the actual installation, project and principal, never a PAT", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      currentClient = createFakeSlackClient({ listPages: [[bot("U1", "build")]] });
      const [approved] = await f.caller.project.setWakeBots({
        projectId: f.projectId,
        accountIntegrationId: f.integrationId,
        keep: [],
        add: ["build"],
      });
      const inbox = await occurrence(db, f.accountId, f.integrationId);
      expect(await readWakeBot(db, f.projectId, inbox)).toEqual({
        entityId: required(approved).entityId,
      });
      const other = await seedSlackIntegration(db, f, {
        integration: { externalWorkspaceId: "T_OTHER" },
      });
      expect(
        await readWakeBot(db, f.projectId, { ...inbox, connectionKey: other.integration.id }),
      ).toBeNull();
      const otherProject = await seedProject(db, f.accountId);
      expect(await readWakeBot(db, otherProject.projectId, inbox)).toBeNull();
      expect(
        await readWakeBot(db, f.projectId, { ...inbox, actor: { ...inbox.actor, machine: true } }),
      ).toBeNull();
      expect(
        await readWakeBot(db, f.projectId, {
          ...inbox,
          actor: { ...inbox.actor, botPrincipal: undefined },
        }),
      ).toBeNull();
      expect(
        await readWakeBot(db, f.projectId, {
          ...inbox,
          envelope: { ...inbox.envelope, ignoredReason: "self_actor" },
        }),
      ).toBeNull();
      const integrationId = await seedGitlabBot(db, { accountId: f.accountId, memberships: [] });
      resolveUser.mockResolvedValue({ userId: "U1", login: "build" });
      await f.caller.project.setWakeBots({
        projectId: f.projectId,
        accountIntegrationId: integrationId,
        keep: [],
        add: ["build"],
      });
      const frozen = wakeEvidence(f, integrationId);
      const forge = await occurrence(
        db,
        f.accountId,
        `gitlab_bot:${integrationId}`,
        "gitlab",
        frozen,
      );
      expect(await readWakeBot(db, f.projectId, forge)).not.toBeNull();
      expect(
        await readWakeBot(db, f.projectId, {
          ...forge,
          connectionKey: `pat:${f.projectId}`,
          accessTarget: {
            kind: "gitlab_repository",
            frozen: wakeEvidence(f, integrationId, "pat"),
          },
        }),
      ).toBeNull();
      expect(
        await readWakeBot(db, f.projectId, { ...forge, connectionKey: "gitlab_bot:other" }),
      ).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["gitlab", "slack"])(
    "revokes %s wake authority without losing deliveries referencing approved entities",
    async (provider) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await fixture(db);
        const integrationId =
          provider === "slack"
            ? f.integrationId
            : await seedGitlabBot(db, { accountId: f.accountId, memberships: [] });
        currentClient = createFakeSlackClient({ listPages: [[bot("U1", "build")]] });
        resolveUser.mockResolvedValue({ userId: "U1", login: "build" });
        const approved = required(
          (
            await f.caller.project.setWakeBots({
              projectId: f.projectId,
              accountIntegrationId: integrationId,
              keep: [],
              add: ["build"],
            })
          )[0],
        );
        const inbox = await occurrence(
          db,
          f.accountId,
          provider === "gitlab" ? `gitlab_bot:${integrationId}` : integrationId,
          provider,
          provider === "gitlab" ? wakeEvidence(f, integrationId) : {},
        );
        expect(await readWakeBot(db, f.projectId, inbox)).toEqual({ entityId: approved.entityId });
        const receipt = required(
          (
            await db
              .insert(integrationReceipts)
              .values({
                accountId: f.accountId,
                provider,
                connectionKey: integrationId,
                occurrenceId: inbox.occurrenceId,
                payloadHash: inbox.payloadHash,
              })
              .returning()
          )[0],
        );
        const delivery = required(
          (
            await db
              .insert(integrationInboxDeliveries)
              .values({
                inboxId: inbox.id,
                accountId: f.accountId,
                receiptId: receipt.id,
                destinationProjectId: f.projectId,
                taskId: f.taskId,
                wakeBotEntityId: approved.entityId,
                wakeBotSponsorUserId: f.userId,
              })
              .returning()
          )[0],
        );
        if (provider === "gitlab") {
          await expect(f.caller.accountGitlabBot.remove({ integrationId })).resolves.toEqual({
            removed: true,
          });
        } else {
          await db.transaction((tx) =>
            disableInstallationForStateFact(tx, integrationId, "uninstalled"),
          );
          expect(await readWakeBot(db, f.projectId, inbox)).toBeNull();
        }
        expect(await readWakeBot(db, f.projectId, inbox)).toBeNull();
        const remaining = required(
          (
            await db
              .select()
              .from(integrationInboxDeliveries)
              .where(eq(integrationInboxDeliveries.id, delivery.id))
          )[0],
        );
        expect(remaining.taskId).toBe(f.taskId);
        expect(remaining.wakeBotEntityId).toBe(provider === "gitlab" ? null : approved.entityId);
        await expect(
          f.caller.project.setWakeBots({
            projectId: f.projectId,
            accountIntegrationId: integrationId,
            keep: [],
            add: [],
          }),
        ).rejects.toMatchObject({ code: provider === "gitlab" ? "BAD_REQUEST" : "FORBIDDEN" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
