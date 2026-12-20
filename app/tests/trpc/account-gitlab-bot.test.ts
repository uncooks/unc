import * as userSignals from "@/server/engine/user-signals";
import { randomUUID } from "node:crypto";
import { users, workflows } from "@/server/db/schema";
import { attachFixtureRepository, scaffoldTask } from "../helpers/fixtures";
import { forgeAutomationChoices } from "../helpers/forge-routing";
import { projectLoops } from "@/server/db/schema";
import { reconcileIntegrationLoopSeeds } from "@/server/integrations/routing/loop-seeds";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRemoteHookChangeConsumerJob } from "@/server/git/remote-hook-jobs";
import { registerDueWorkPoll } from "@/server/scheduler/due-work-poke";
import { createTRPCClient, httpLink } from "@trpc/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import { GITLAB_BOT_NOT_A_BOT_MESSAGE } from "@/lib/gitlab-bot";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { getAuth } from "@/server/auth/auth";
import {
  integrationLoopSeedDemands,
  integrationLoopSeedStates,
  accountIntegrationProjects,
  accountIntegrations,
  integrationChangeEvents,
  members,
  projects,
  projectGitRemotes,
  projectHookReconciles,
  secrets,
} from "@/server/db/schema";
import { setGitlabHostOpsForTests } from "@/server/git/gitlab-bot/host-ops";
import { changedRemotes } from "@/server/integrations/change-events";
import { refreshGitlabBot } from "@/server/git/gitlab-bot/lifecycle";
import * as commands from "@/server/runtime/commands";
import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { getEnvelope, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter, type AppRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  fakeBotUser,
  installFakeGitlabHost,
  sealBotToken,
  type FakeGitlabHost,
} from "../helpers/fake-gitlab-bot";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { sealTestSecret } from "../helpers/secrets";

const HOST = "gitlab.example";
const memberships = [
  { kind: "group" as const, path: "team", accessLevel: 30 },
  { kind: "group" as const, path: "docs", accessLevel: 20 },
  { kind: "project" as const, path: "other/app", accessLevel: 40, projectId: "77" },
];

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let accountId: string;
let caller: ReturnType<typeof appRouter.createCaller>;
let ctx: Awaited<ReturnType<typeof createTRPCContext>>;
let fake: FakeGitlabHost;

async function botRows() {
  return db
    .select()
    .from(accountIntegrations)
    .where(eq(accountIntegrations.provider, "gitlab_bot"));
}

async function events() {
  return db
    .select({
      kind: integrationChangeEvents.kind,
      lifecycleRevision: integrationChangeEvents.lifecycleRevision,
    })
    .from(integrationChangeEvents)
    .where(eq(integrationChangeEvents.provider, "gitlab_bot"))
    .orderBy(integrationChangeEvents.id);
}

async function create(
  overrides: { access?: { mode: "all_projects" | "selected_projects"; projectIds: string[] } } = {},
) {
  return caller.accountGitlabBot.create({
    accountId,
    hostUrl: `https://${HOST.toUpperCase()}/`,
    token: await sealBotToken(db, accountId, HOST),
    access: overrides.access ?? { mode: "all_projects", projectIds: [] },
  });
}

async function seedProject(id: string, repoUrl = `https://${HOST}/team/app`, forgeRepoId = "7") {
  await db.insert(projects).values({ id, slug: id, accountId });
  return attachFixtureRepository(db, { accountId, projectId: id }, { repoUrl, forgeRepoId });
}

async function connect(
  repository: { projectId: string; remoteId: string },
  choices: Awaited<ReturnType<typeof forgeAutomationChoices>>,
) {
  const ref = { accountId, ...repository };
  const { status } = await caller.projectRemotes.forgeAutomation(ref);
  if (!status.authorityVersion) throw new Error("Missing exact automation authority");
  await caller.projectRemotes.connectForgeAutomation({
    ...ref,
    expectedEpoch: status.epoch,
    expectedAuthorityVersion: status.authorityVersion,
    ...choices,
  });
}

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  const signed = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: "owner@example.com",
    password: "password12345",
    handle: "owner",
    organizationHandle: "acme-org",
  });
  accountId = signed.organizationId;
  ctx = await createTRPCContext(signed.headers);
  caller = appRouter.createCaller(ctx);
  fake = installFakeGitlabHost(fakeBotUser({ memberships }));
});

afterEach(async () => {
  setGitlabHostOpsForTests(null);
  await destroyTestDatabase(pglite);
});

describe("accountGitlabBot.probe", () => {
  it("returns identity, token kind and every direct membership without storing anything", async () => {
    fake.user = fakeBotUser({
      username: "project_12_bot_ab",
      tokenExpiresAt: "2030-01-01",
      memberships: [
        { kind: "group", path: "Team", accessLevel: 30 },
        { kind: "group", path: "docs", accessLevel: 20 },
      ],
    });
    const probe = await caller.accountGitlabBot.probe({
      accountId,
      hostUrl: `https://${HOST}`,
      token: await sealBotToken(db, accountId, HOST),
    });
    expect(probe).toEqual({
      host: HOST,
      botUserId: "901",
      botLogin: "project_12_bot_ab",
      tokenKind: "project_access_token",
      tokenExpiresAt: "2030-01-01",
      namespaces: [
        { kind: "group", path: "docs", accessLevel: 20 },
        { kind: "group", path: "team", accessLevel: 30 },
      ],
    });
    expect(fake.calls.map((call) => call.op)).toEqual(["identity", "coverage"]);
    expect(fake.calls[0]?.input).toMatchObject({ accountId, host: HOST });
    expect(await botRows()).toEqual([]);
  });

  it("accepts an IPv6 literal host and a default TLS port, as PAT projects do", async () => {
    const ipv6 = "[fd00::10]:8443";
    const probe = await caller.accountGitlabBot.probe({
      accountId,
      hostUrl: "https://[FD00:0::10]:8443",
      token: await sealBotToken(db, accountId, ipv6),
    });
    expect(probe.host).toBe(ipv6);
    expect(fake.calls[0]?.input).toMatchObject({ host: ipv6 });
    const created = await caller.accountGitlabBot.create({
      accountId,
      hostUrl: `https://${HOST}:443`,
      token: await sealBotToken(db, accountId, HOST),
      access: { mode: "all_projects", projectIds: [] },
    });
    expect((await botRows()).map((row) => [row.id, row.externalId])).toEqual([
      [created.integrationId, `${HOST}#901`],
    ]);
  });

  it("refuses a token sealed for another origin before any GitLab call", async () => {
    await expect(
      caller.accountGitlabBot.probe({
        accountId,
        hostUrl: `https://${HOST}`,
        token: await sealTestSecret(db, accountId, "glpat", gitTokenBinding("https://gitlab.com")),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fake.calls).toEqual([]);
  });

  it("refuses members", async () => {
    const member = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "member@example.com",
      password: "password12345",
      handle: "member",
      organizationHandle: "member-org",
    });
    await db.insert(members).values({
      id: "member-in-acme",
      organizationId: accountId,
      userId: member.userId,
      role: "member",
      createdAt: new Date(),
    });
    const memberCaller = appRouter.createCaller(await createTRPCContext(member.headers));
    await expect(
      memberCaller.accountGitlabBot.probe({
        accountId,
        hostUrl: `https://${HOST}`,
        token: await sealBotToken(db, accountId, HOST),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("accountGitlabBot.create", () => {
  it("stores the row, the sealed token, the grants and a bound event", async () => {
    await seedProject("p-granted");
    const { integrationId } = await create({
      access: { mode: "selected_projects", projectIds: ["p-granted"] },
    });
    const [row] = await botRows();
    expect(row).toMatchObject({
      id: integrationId,
      externalId: `${HOST}#901`,
      accessMode: "selected_projects",
      displayName: "@group_7_bot_abc",
      coverage: [
        { kind: "project", path: "other/app", accessLevel: 40, projectId: "77" },
        { kind: "group", path: "team", accessLevel: 30 },
      ],
    });
    expect(row?.config).toMatchObject({
      host: HOST,
      botUserId: "901",
      tokenKind: "group_access_token",
      refreshSeq: 0,
      namespaces: [
        { kind: "group", path: "docs", accessLevel: 20 },
        { kind: "project", path: "other/app", accessLevel: 40, projectId: "77" },
        { kind: "group", path: "team", accessLevel: 30 },
      ],
    });
    const envelope = await getEnvelope(db, {
      scope: "account",
      scopeId: integrationId,
      name: SECRET_NAMES.gitlabBotToken,
    });
    expect(envelope?.bind).toEqual(gitTokenBinding(`https://${HOST}`));
    expect(
      await db
        .select({ projectId: accountIntegrationProjects.projectId })
        .from(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.accountIntegrationId, integrationId)),
    ).toEqual([{ projectId: "p-granted" }]);
    expect(await events()).toEqual([{ kind: "bound", lifecycleRevision: 0 }]);
  });

  it("wakes the change consumer, whose claim consumes the bound event and then idles", async () => {
    const covered = await seedProject("covered");
    const sibling = await attachFixtureRepository(
      db,
      { accountId, projectId: covered.projectId },
      { repoUrl: `https://${HOST}/uncovered/app`, forgeRepoId: "8", name: "sibling" },
    );
    const job = createRemoteHookChangeConsumerJob();
    expect(await job.claim(db, { limit: 1 })).toEqual({ worked: false });
    const resume = vi.fn();
    const stop = registerDueWorkPoll(
      "remote-hook-change-consumer",
      () => Promise.resolve(),
      resume,
    );
    try {
      await create();
      expect(resume).toHaveBeenCalled();
    } finally {
      stop();
    }
    expect(await job.claim(db, { limit: 1 })).toEqual({ worked: true });
    expect(await job.claim(db, { limit: 1 })).toEqual({ worked: false });
    const reconciles = await db.select().from(projectHookReconciles);
    expect(reconciles.map(({ remoteId }) => remoteId)).toEqual([covered.id]);
    expect(reconciles[0]?.dueAt).toBeInstanceOf(Date);
    expect(sibling.id).not.toBe(covered.id);
  });

  it("refuses a duplicate bot on the same host", async () => {
    await create();
    await expect(create()).rejects.toMatchObject({
      code: "CONFLICT",
      message: "gitlab_bot_exists",
    });
    expect(await botRows()).toHaveLength(1);
  });

  it.each([
    [
      "a non-bot user",
      () => {
        fake.user = fakeBotUser({ bot: false });
      },
      { code: "BAD_REQUEST", message: GITLAB_BOT_NOT_A_BOT_MESSAGE },
    ],
    [
      "a rejected token",
      () => {
        fake.user = null;
      },
      { code: "BAD_REQUEST", message: "token_invalid" },
    ],
    [
      "a failed coverage call",
      () => {
        fake.fail.coverage = new Error("boom");
      },
      { message: "boom" },
    ],
  ])("writes nothing for %s", async (_name, arrange, expected) => {
    arrange();
    await expect(create()).rejects.toMatchObject(expected);
    expect(await botRows()).toEqual([]);
    expect(await events()).toEqual([]);
    expect(
      await db.select().from(secrets).where(eq(secrets.name, SECRET_NAMES.gitlabBotToken)),
    ).toEqual([]);
  });

  it("writes nothing without a runtime", async () => {
    setGitlabHostOpsForTests(null);
    await expect(create()).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await botRows()).toEqual([]);
  });

  it.each([
    { status: 401, errorClass: "unauthorized", trpcCode: "BAD_REQUEST", code: "token_invalid" },
    {
      status: 503,
      errorClass: "transient",
      trpcCode: "PRECONDITION_FAILED",
      code: "gitlab_unreachable",
    },
  ] as const)(
    "preserves $code and returns separate sanitized HTTP $status detail for probe and create",
    async ({ status, errorClass, trpcCode, code }) => {
      setGitlabHostOpsForTests(null);
      const { runtimeId } = await createTestRuntime(db, { accountId });
      const session = registerStubRuntimeSocket(runtimeId, []);
      const send = checkedSpyOn(commands, "sendRuntimeCommand");
      try {
        await connectTestRuntime(db, runtimeId, { session });
        send.mockImplementation(async (...args) => {
          expect(args[1]).toMatchObject({ type: "ProviderOp", op: { type: "gitlabBotIdentity" } });
          return {
            ...(await acceptRuntimeCommand(...args)),
            result: {
              ok: false,
              error: {
                class: errorClass,
                message: "private provider body",
                httpStatus: status,
                diagnostic: "Request refused https://user:password@example.test",
              },
            },
          };
        });
        const client = createTRPCClient<AppRouter>({
          links: [
            httpLink({
              url: "http://test.local/trpc",
              transformer: superjson,
              fetch: (url, init) =>
                fetchRequestHandler({
                  endpoint: "/trpc",
                  req: new Request(url, init),
                  router: appRouter,
                  createContext: () => ctx,
                }),
            }),
          ],
        });
        const input = {
          accountId,
          hostUrl: `https://${HOST}`,
          token: await sealBotToken(db, accountId, HOST),
        };
        const expected = {
          message: code,
          data: {
            code: trpcCode,
            gitlabBotDiagnostic: `GitLab returned HTTP ${status}: Request refused`,
          },
        };
        await expect(client.accountGitlabBot.probe.mutate(input)).rejects.toMatchObject(expected);
        await expect(
          client.accountGitlabBot.create.mutate({
            ...input,
            access: { mode: "all_projects", projectIds: [] },
          }),
        ).rejects.toMatchObject(expected);
        expect(send).toHaveBeenCalledTimes(2);
        expect(await botRows()).toEqual([]);
      } finally {
        send.mockRestore();
        resetRuntimeConnectionsForTests();
      }
    },
  );
});

describe("accountGitlabBot.refresh", () => {
  it.each(["repository removal", "permission change"] as const)(
    "stable refreshes keep seeds settled; a %s suspends only the affected attachment",
    async (change) => {
      const initialMemberships = [
        {
          kind: "project" as const,
          path: "team/one",
          accessLevel: 40,
          projectId: "7",
          membershipExpiresAt: null,
        },
        {
          kind: "project" as const,
          path: "team/two",
          accessLevel: 40,
          projectId: "8",
          membershipExpiresAt: null,
        },
      ];
      fake.canPush = true;
      fake.user = fakeBotUser({ memberships: [...initialMemberships] });
      const { integrationId } = await create();
      const [owner] = await db.select().from(members).where(eq(members.organizationId, accountId));
      if (!owner) throw new Error("missing owner");
      const targets = [];
      for (const membership of initialMemberships) {
        const fixture = await scaffoldTask(db, {
          accountId,
          userId: owner.userId,
          repository: {
            repoUrl: `https://${HOST}/${membership.path}`,
            forgeRepoId: membership.projectId,
          },
        });
        const [remote] = await db
          .select({ id: projectGitRemotes.id })
          .from(projectGitRemotes)
          .where(eq(projectGitRemotes.projectId, fixture.projectId));
        if (!remote) throw new Error("missing attachment");
        const ref = { accountId, projectId: fixture.projectId, remoteId: remote.id };
        await connect(ref, await forgeAutomationChoices(db, fixture));
        targets.push(ref);
      }
      const [one, two] = targets;
      if (!one || !two) throw new Error("missing targets");
      const states = await db
        .select()
        .from(integrationLoopSeedStates)
        .orderBy(integrationLoopSeedStates.projectId);
      expect(states).toHaveLength(2);
      for (let refresh = 0; refresh < 2; refresh++) {
        fake.user.memberships.reverse();
        expect((await caller.accountGitlabBot.refresh({ integrationId })).changed).toBe(false);
        expect(await db.select().from(integrationLoopSeedDemands)).toEqual([]);
        expect(await reconcileIntegrationLoopSeeds(db, { mode: "remote-forge" })).toEqual({
          attempted: 0,
          failed: 0,
        });
        expect(
          await db
            .select()
            .from(integrationLoopSeedStates)
            .orderBy(integrationLoopSeedStates.projectId),
        ).toEqual(states);
      }
      fake.user.memberships =
        change === "repository removal"
          ? initialMemberships.filter((membership) => membership.projectId === "7")
          : initialMemberships.map((membership) =>
              membership.projectId === "8" ? { ...membership, accessLevel: 20 } : membership,
            );
      expect((await caller.accountGitlabBot.refresh({ integrationId })).changed).toBe(true);
      expect((await caller.projectRemotes.forgeAutomation(one)).status.state).toBe("configured");
      expect((await caller.projectRemotes.forgeAutomation(two)).status.state).toBe("suspended");
    },
  );

  it("rewrites coverage, bumps the revision and emits synced only on a change", async () => {
    const { integrationId } = await create();
    await caller.accountGitlabBot.refresh({ integrationId });
    expect((await botRows())[0]?.lifecycleRevision).toBe(0);

    fake.user = fakeBotUser({
      memberships: [{ kind: "group", path: "team/sub", accessLevel: 40 }],
    });
    const result = await caller.accountGitlabBot.refresh({ integrationId });
    expect(result.changed).toBe(true);
    const [row] = await botRows();
    expect(row).toMatchObject({
      lifecycleRevision: 1,
      coverage: [{ kind: "group", path: "team/sub", accessLevel: 40 }],
    });
    expect(row?.config).toMatchObject({ refreshSeq: 2 });
    expect(await events()).toEqual([
      { kind: "bound", lifecycleRevision: 0 },
      { kind: "synced", lifecycleRevision: 1 },
    ]);
  });

  it("marks a rejected token, then a recovery with identical metadata bumps and emits synced", async () => {
    const { integrationId } = await create();
    fake.user = null;
    await expect(caller.accountGitlabBot.refresh({ integrationId })).rejects.toMatchObject({
      message: "token_invalid",
    });
    expect((await botRows())[0]).toMatchObject({
      healthError: "token_invalid",
      lifecycleRevision: 1,
    });
    const listed = await caller.directory.listAccountIntegrations({ accountId });
    expect(listed.find((entry) => entry.id === integrationId)?.status).toBe("token_expired");

    fake.user = fakeBotUser({ memberships });
    await caller.accountGitlabBot.refresh({ integrationId });
    expect((await botRows())[0]).toMatchObject({ healthError: null, lifecycleRevision: 2 });
    expect((await events()).map((event) => event.kind)).toEqual(["bound", "sync_failed", "synced"]);
  });

  it("refuses a token that now belongs to another user", async () => {
    const { integrationId } = await create();
    fake.user = fakeBotUser({ userId: "902", memberships });
    await expect(caller.accountGitlabBot.refresh({ integrationId })).rejects.toMatchObject({
      message: "bot_identity_changed",
    });
    expect((await botRows())[0]?.lifecycleRevision).toBe(0);
  });

  it("an older refresh that finishes last re-fetches instead of overwriting the newer one", async () => {
    const { integrationId } = await create();
    const older = fakeBotUser({ memberships: [{ kind: "group", path: "old", accessLevel: 30 }] });
    const newer = fakeBotUser({ memberships: [{ kind: "group", path: "new", accessLevel: 30 }] });
    fake.user = older;
    let interleaved = false;
    await refreshGitlabBot(db, {
      integrationId,
      hooks: {
        afterFetch: async () => {
          if (interleaved) return;
          interleaved = true;
          fake.user = newer;
          await refreshGitlabBot(db, { integrationId });
        },
      },
    });
    const [row] = await botRows();
    expect(row?.coverage).toEqual([{ kind: "group", path: "new", accessLevel: 30 }]);
    expect(row?.config).toMatchObject({ refreshSeq: 2 });
  });

  it("a revision bump re-arms exact registrar denial evidence without touching an uncovered sibling", async () => {
    const { integrationId } = await create();
    const job = createRemoteHookChangeConsumerJob();
    expect(await job.claim(db, { limit: 1 })).toEqual({ worked: true });
    const covered = await seedProject("p-denied");
    const sibling = await attachFixtureRepository(
      db,
      { accountId, projectId: covered.projectId },
      { repoUrl: `https://${HOST}/outside/app`, forgeRepoId: "8", name: "sibling" },
    );
    const denial = { integrationId, lifecycleRevision: 0 };
    await db
      .update(projectGitRemotes)
      .set({ webhookBotDenied: denial })
      .where(eq(projectGitRemotes.id, covered.id));
    await db
      .update(projectGitRemotes)
      .set({ webhookBotDenied: { integrationId: "another-bot", lifecycleRevision: 0 } })
      .where(eq(projectGitRemotes.id, sibling.id));
    fake.user = fakeBotUser({ memberships: [{ kind: "group", path: "team", accessLevel: 40 }] });
    await expect(caller.accountGitlabBot.refresh({ integrationId })).resolves.toMatchObject({
      changed: true,
    });
    expect((await botRows())[0]?.lifecycleRevision).toBe(1);
    expect(await db.select().from(projectHookReconciles)).toEqual([]);
    expect(await job.claim(db, { limit: 1 })).toEqual({ worked: true });
    const reconciles = await db.select().from(projectHookReconciles);
    expect(reconciles.map(({ remoteId }) => remoteId)).toEqual([covered.id]);
    expect(reconciles[0]?.dueAt).toBeInstanceOf(Date);
    const evidence = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, covered.id));
    expect(evidence[0]?.webhookBotDenied).toEqual(denial);
  });

  it("an unchanged refresh does not create hook demand for unattached projects", async () => {
    const { integrationId } = await create();
    const job = createRemoteHookChangeConsumerJob();
    expect(await job.claim(db, { limit: 1 })).toEqual({ worked: true });
    await db.insert(projects).values({ id: "unattached", slug: "unattached", accountId });
    await expect(caller.accountGitlabBot.refresh({ integrationId })).resolves.toMatchObject({
      changed: false,
    });
    expect(await job.claim(db, { limit: 1 })).toEqual({ worked: false });
    expect(await db.select().from(projectHookReconciles)).toEqual([]);
  });
});

describe("accountGitlabBot.remove and listProjects", () => {
  it("remove deletes the row and its token and emits removed", async () => {
    const { integrationId } = await create();
    await caller.accountGitlabBot.remove({ integrationId });
    expect(await botRows()).toEqual([]);
    expect(
      await getEnvelope(db, {
        scope: "account",
        scopeId: integrationId,
        name: SECRET_NAMES.gitlabBotToken,
      }),
    ).toBeNull();
    expect((await events()).map((event) => event.kind)).toEqual(["bound", "removed"]);
  });

  it("listProjects passes only the stored coverage entries and the integration fence", async () => {
    fake.user = fakeBotUser({
      memberships,
      projects: [
        {
          id: "1",
          pathWithNamespace: "team/a",
          httpUrlToRepo: `https://${HOST}/team/a.git`,
          defaultBranch: "main",
        },
        {
          id: "2",
          pathWithNamespace: "shared/x",
          httpUrlToRepo: `https://${HOST}/shared/x.git`,
          defaultBranch: "main",
        },
        {
          id: "3",
          pathWithNamespace: "other/app",
          httpUrlToRepo: `https://${HOST}/other/app.git`,
          defaultBranch: null,
        },
      ],
    });
    const { integrationId } = await create();
    const page = await caller.accountGitlabBot.listProjects({ integrationId, pageSize: 1 });
    expect(page.projects.map((project) => project.pathWithNamespace)).toEqual(["team/a"]);
    const next = await caller.accountGitlabBot.listProjects({
      integrationId,
      pageSize: 1,
      cursor: page.nextCursor,
    });
    expect(next.projects.map((project) => project.pathWithNamespace)).toEqual(["other/app"]);
    expect(next.nextCursor).toBeNull();
    const call = fake.calls.find((entry) => entry.op === "projects");
    expect(call?.input.credential.coverageFence).toEqual({
      integrationId,
      lifecycleRevision: 0,
      accessRevision: 0,
    });
  });
});

describe("directory writers on a GitLab bot", () => {
  it("selected-to-All grants, refresh and reconciliation never activate covered projects", async () => {
    const [owner] = await db.select().from(members).where(eq(members.organizationId, accountId));
    if (!owner) throw new Error("Missing owner");
    fake.canPush = true;
    fake.user = fakeBotUser({
      memberships: [{ kind: "group", path: "team", accessLevel: 30, membershipExpiresAt: null }],
    });
    const one = await scaffoldTask(db, {
      accountId,
      userId: owner.userId,
      repository: { repoUrl: `https://${HOST}/team/one`, forgeRepoId: "7" },
    });
    const [remote] = await db
      .select({ id: projectGitRemotes.id })
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.projectId, one.projectId));
    if (!remote) throw new Error("Missing attachment");
    const two = await seedProject("p-two", `https://${HOST}/team/two`, "8");
    const ref = { accountId, projectId: one.projectId, remoteId: remote.id };
    const { integrationId } = await create({
      access: { mode: "selected_projects", projectIds: [one.projectId] },
    });
    await caller.directory.setIntegrationAccess({
      accountIntegrationId: integrationId,
      mode: "all_projects",
      projects: [],
      accessRevision: 0,
    });
    await refreshGitlabBot(db, { integrationId });
    await reconcileIntegrationLoopSeeds(db, { mode: "remote-forge" });
    for (const attachment of [ref, { accountId, projectId: two.projectId, remoteId: two.id }]) {
      const id = attachment.projectId;
      expect((await caller.projectRemotes.forgeAutomation(attachment)).status.state).toBe(
        "unconfigured",
      );
      expect(
        await db.select().from(projectLoops).where(eq(projectLoops.projectId, id)),
      ).toHaveLength(0);
    }
    const explicitMember = randomUUID(),
      explicitCode = randomUUID();
    await db.insert(users).values({
      id: explicitMember,
      name: "Chosen member",
      email: `${explicitMember}@example.test`,
    });
    await db.insert(members).values({
      id: randomUUID(),
      organizationId: accountId,
      userId: explicitMember,
      role: "member",
      createdAt: new Date(),
    });
    const [originalCode] = await db
      .select()
      .from(workflows)
      .where(eq(workflows.id, one.workflowId));
    if (!originalCode) throw new Error("Missing code workflow");
    await db.insert(workflows).values({ ...originalCode, id: explicitCode, name: "Chosen-code" });
    const choices = await forgeAutomationChoices(db, {
      ...one,
      userId: explicitMember,
      workflowId: explicitCode,
    });
    await connect(ref, choices);
    const { status } = await caller.projectRemotes.forgeAutomation(ref);
    if (!status.authorityVersion) throw new Error("Missing routing default authority");
    await caller.projectRemotes.setForgeRoutingDefault({
      ...ref,
      expectedEpoch: status.epoch,
      expectedAuthorityVersion: status.authorityVersion,
    });
    await refreshGitlabBot(db, { integrationId });
    await reconcileIntegrationLoopSeeds(db, { mode: "remote-forge" });
    const seeded = await caller.loop.list({ projectId: one.projectId });
    expect(seeded).toHaveLength(15);
    for (const seed of seeded) {
      expect(seed.revision?.runAsUserId).toBe(choices.runAsUserId);
      if (seed.action === "create")
        expect(seed.revision).toMatchObject({
          runtimeId: choices.runtimeId,
          workflowId: seed.systemKey?.endsWith(":converse")
            ? choices.converseWorkflowId
            : choices.implementWorkflowId,
        });
    }
    expect(
      (
        await caller.projectRemotes.forgeAutomation({
          accountId,
          projectId: two.projectId,
          remoteId: two.id,
        })
      ).status.state,
    ).toBe("unconfigured");
    expect(await caller.loop.list({ projectId: "p-two" })).toHaveLength(0);
  });

  it("signals only lost bot grants for account edits, project revoke and removal", async () => {
    for (const id of ["one", "two", "three"]) await seedProject(id);
    const { integrationId } = await create();
    const signal = vi.spyOn(userSignals, "publishProjectChanged");
    try {
      const accountIntegrationId = integrationId;
      const { accessRevision } = await caller.directory.setIntegrationAccess({
        accountIntegrationId,
        accessRevision: 0,
        mode: "selected_projects",
        projects: ["one", "two"].map((projectId) => ({
          projectId,
          runtimeId: null,
          workflowId: null,
        })),
      });
      const revoked = await caller.directory.revokeProjectAccess({
        accountIntegrationId,
        projectId: "one",
        accessRevision,
      });
      await caller.directory.revokeProjectAccess({
        accountIntegrationId,
        projectId: "one",
        accessRevision: revoked.accessRevision,
      });
      await caller.accountGitlabBot.remove({ integrationId });
      expect(signal.mock.calls.map(([, id]) => id)).toEqual(["three", "one", "two"]);
    } finally {
      signal.mockRestore();
    }
  });

  it("grant and revoke emit access_changed; disconnect is refused", async () => {
    const attached = await seedProject("p-grant");
    const { integrationId } = await create({
      access: { mode: "selected_projects", projectIds: [] },
    });
    await caller.directory.grantProjectAccess({
      accountIntegrationId: integrationId,
      projectId: "p-grant",
      accessRevision: 0,
    });
    const [granted] = await botRows();
    await caller.directory.revokeProjectAccess({
      accountIntegrationId: integrationId,
      projectId: "p-grant",
      accessRevision: granted?.accessRevision ?? -1,
    });
    const kinds = (await events()).map((event) => event.kind);
    expect(kinds[0]).toBe("bound");
    expect(kinds.slice(1).map(changedRemotes)).toEqual([[attached.id], [attached.id]]);
    await expect(
      caller.directory.disconnectIntegration({ accountIntegrationId: integrationId }),
    ).rejects.toMatchObject({
      message: "GitLab bot integrations have no credentials or Slack settings to manage here",
    });
  });

  it("projects the bot with its token last4 and no envelope", async () => {
    const { integrationId } = await create();
    const listed = await caller.directory.listAccountIntegrations({ accountId });
    const bot = listed.find((entry) => entry.id === integrationId);
    expect(bot).toMatchObject({
      provider: "gitlab_bot",
      status: "connected",
      gitlabBot: { host: HOST, botLogin: "group_7_bot_abc", tokenLast4: "oken" },
    });
    expect(JSON.stringify(bot)).not.toContain("ciphertext");
    const detail = await caller.directory.getAccountIntegration({ id: integrationId });
    expect(detail).toMatchObject({
      provider: "gitlab_bot",
      gitlabBot: { host: HOST, botLogin: "group_7_bot_abc", tokenLast4: "oken" },
    });
    expect(JSON.stringify(detail)).not.toContain("ciphertext");
    const [stored] = await db
      .select({ name: secrets.name })
      .from(secrets)
      .where(and(eq(secrets.scope, "account"), eq(secrets.scopeId, integrationId)));
    expect(stored?.name).toBe(SECRET_NAMES.gitlabBotToken);
  });
});
