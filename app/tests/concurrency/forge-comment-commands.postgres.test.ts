import { taskRouter } from "@/server/trpc/routers/task";
import { encryptAppSecret } from "@/server/app-secrets";
import { describeDbError } from "@/server/db/error";
import { forgeRoutingEvidenceSchema } from "@/server/integrations/forge/remote-ingress-contracts";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { patSecretTimestamp } from "@/server/git/pat-storage";
import { parseGitlabBotConfig } from "@/server/git/gitlab-bot/config";
import type { Tx } from "@/server/task-state/tx";
import { flushBackgroundWork } from "@/server/engine/background";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { loopReasonLabel } from "@/lib/loop-labels";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth, resetAuthForTests } from "@/server/auth/auth";
import { setTestDb, type AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  secrets,
  codeOwnershipRecords,
  taskInputMailbox,
  taskEffects,
  pendingAgentInputs,
  integrationInbox,
  integrationSubjects,
  integrationOutbox,
  tasks,
  agents,
  credentialAccounts,
  members,
  projectGitRemotes,
  runtimes,
  users,
  projectLoops,
  workflows,
} from "@/server/db/schema";
import { ingestForgeFixture } from "../helpers/forge-routing";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { prepareForgeRemoteAuthority } from "@/server/integrations/forge/remote-authority";
import { forgeConnectionKey } from "@/server/integrations/forge/contracts";
import { projectRemotesRouter } from "@/server/trpc/routers/project-remotes";
import { removeGitPat, replaceGitPat } from "@/server/git/pat-lifecycle";
import { object } from "@/server/integrations/forge/normalize";
import { createForgeRoutingProvider } from "@/server/integrations/forge/routing-provider";
import { createForgeOutbound } from "@/server/integrations/forge/outbox-handlers";
import { createForgeChannelKinds } from "@/server/integrations/forge/channel-kinds";
import { createForgePrivateAccess } from "@/server/integrations/forge/private-access";
import { createPreparedForgeSeedLoops as createForgeSeedLoops } from "../helpers/forge-routing";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { getIntegrationProvider, getAuthorityKind } from "@/server/integrations/routing/registry";
import {
  connectRemoteForgeAutomation,
  remoteForgeAuthorityVersion,
} from "@/server/integrations/forge/automation";
import { forgeAutomationChoices } from "../helpers/forge-routing";
import { FORGE_OWNER_RESOLVER } from "@/server/integrations/forge/routing-types";
import { handleGithubAppWebhook } from "@/server/git/github-app/app-webhook";
import { FAKE_GITHUB_APP_CREDENTIALS, stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import { loopRouter } from "@/server/trpc/routers/loop";
import { processStagedForgeDelivery } from "@/server/integrations/routing/processor";
import * as remoteRouting from "@/server/integrations/forge/remote-routing";
import { integrationInboxDeliveries } from "@/server/db/schema";
import { fakeForgeClient } from "../helpers/forge-routing";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { linkedAccountsRouter } from "@/server/trpc/routers/linked-accounts";
import { directoryRouter } from "@/server/trpc/routers/directory";
import { removeGitlabBot } from "@/server/git/gitlab-bot/lifecycle";
import { memberRouter } from "@/server/trpc/routers/member";
import type { TRPCContext } from "@/server/trpc/init";
import { createTRPCContext } from "@/server/trpc/context";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { issueCommentInput, seedCommentCommandProject } from "../helpers/forge-comment-commands";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import { sealTestSecret } from "../helpers/secrets";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { must } from "../helpers/assert";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import {
  barrier,
  assertSessionConnectionFree,
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { deadlockCount } from "../helpers/postgres-lock-probes";

vi.mock("@/server/runtime/commands", async (original) => {
  const actual = await original<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

describePostgres("forge comment command commit order", () => {
  let env: PostgresTestEnv, seed: PostgresSession, first: PostgresSession, second: PostgresSession;
  let fixture: Awaited<ReturnType<typeof seedCommentCommandProject>>;
  let context: TRPCContext;
  let runtimeId: string;
  let client: ReturnType<typeof fakeForgeClient>;
  const restoreProviders: (() => void)[] = [];
  type Fixture = Awaited<ReturnType<typeof seedCommentCommandProject>>;
  function repoRef(f: Fixture = fixture) {
    return { accountId: f.accountId, projectId: f.projectId, remoteId: f.remote.id };
  }
  async function connection(f: Fixture = fixture) {
    const ref = repoRef(f);
    const frozen = must(await prepareForgeRemoteAuthority(seed.db, ref), "exact fixture authority");
    return {
      ref,
      frozen,
      connectionKey: forgeConnectionKey(frozen.provider, frozen.config),
      fence: {
        ...ref,
        expectedEpoch: frozen.activationEpoch,
        expectedAuthorityVersion: remoteForgeAuthorityVersion(frozen),
      },
    };
  }
  async function changeRepository(
    db: AppDb,
    repoUrl: string,
    forgeRepoId: string,
    f: Fixture = fixture,
  ) {
    await db
      .update(projectGitRemotes)
      .set({
        ...repositoryCoordinates(repoUrl),
        forgeRepoId,
        forgeAutomationEpoch: randomUUID(),
      })
      .where(eq(projectGitRemotes.id, f.remote.id));
  }
  async function connect(
    db: AppDb,
    f: Fixture,
    choices: Awaited<ReturnType<typeof forgeAutomationChoices>>,
  ) {
    return connectRemoteForgeAutomation(
      db,
      { ...(await connection(f)).fence, ...choices },
      f.userId,
    );
  }
  async function setDefault(f: Fixture) {
    return projectRemotesRouter
      .createCaller(context)
      .setForgeRoutingDefault((await connection(f)).fence);
  }

  async function seedRouting(provider: "github" | "gitlab") {
    const [code] = await seed.db
      .select()
      .from(workflows)
      .where(eq(workflows.id, fixture.workflowId));
    if (!code) throw new Error("Missing code workflow");
    const converseWorkflowId = ulid();
    await seed.db.insert(workflows).values({
      ...code,
      id: converseWorkflowId,
      name: `Conversation ${converseWorkflowId}`,
      isCollabWorkflow: true,
    });
    const current = await connection();
    expect(current.frozen.provider).toBe(provider);
    await seed.db
      .update(projectGitRemotes)
      .set({
        forgeAutomation: {
          provider,
          host: current.frozen.repository.host,
          repositoryId: current.frozen.repository.id,
          connectionKey: current.connectionKey,
          runtimeId: fixture.runtimeId,
          implementWorkflowId: fixture.workflowId,
          converseWorkflowId,
          runAsUserId: fixture.userId,
        },
      })
      .where(eq(projectGitRemotes.id, fixture.remote.id));
    await seed.db.transaction((tx) =>
      createForgeSeedLoops(provider)(tx, {
        projectId: fixture.projectId,
        createdBy: fixture.userId,
        connection: {
          accountId: fixture.accountId,
          provider,
          connectionKey: current.connectionKey,
        },
        remoteAuthority: current.frozen,
      }),
    );
  }
  let botIntegrationId = "";

  beforeEach(async () => {
    stubFakeGithubAppEnv(vi.stubEnv);
    env = await createPostgresTestEnv({ label: "forge_comment", schema: { kind: "app" } });
    seed = await env.session("seed and observation");
    first = await env.session("first comment");
    second = await env.session("second actor");
    setTestDb(seed.db);
    resetAuthForTests();
    const signup = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "comment@example.test",
      password: "password12345",
      handle: "commenter",
      organizationHandle: "comment-org",
    });
    fixture = await seedCommentCommandProject(seed.db, {
      accountId: signup.organizationId,
      userId: signup.userId,
    });
    context = await createTRPCContext(signup.headers);
    ensureRoutingProviders();
    client = fakeForgeClient();
    client.getCollaboratorPermission.mockResolvedValue({ permission: "write", userId: "77" });
    for (const provider of ["github", "gitlab"] as const) {
      const registered = getIntegrationProvider(provider);
      const original = { ...registered };
      const factory = () => Promise.resolve(client);
      const { outbound, identityPrompt } = createForgeOutbound(provider, {
        clientFactory: () => client,
      });
      Object.assign(
        registered,
        createForgeRoutingProvider(provider, {
          clientFactory: factory,
          channelKinds: createForgeChannelKinds(
            provider,
            outbound,
            createForgePrivateAccess(factory),
          ),
          identityPrompt,
        }),
      );
      restoreProviders.push(() => Object.assign(registered, original));
    }
    await seedRouting("github");
    const runtime = await createTestRuntime(seed.db, {
      accountId: fixture.accountId,
      assigneeUserId: fixture.userId,
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "opus" },
            { efforts: [], id: "sonnet" },
          ],
        },
      ],
    });
    runtimeId = runtime.runtimeId;
    await connectTestRuntime(seed.db, runtimeId);

    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, fixture.coordinator.id));
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      if (args[1].type !== "ProviderOp") return ack;
      if (args[1].op.type === "verifyGitPatRepository") {
        expect(args[1]).toMatchObject({
          provider: "github",
          repoUrl: fixture.project.repoUrl,
          op: { expectedRepositoryId: fixture.project.forgeRepoId },
        });
        return {
          ...ack,
          result: {
            ok: true,
            value: {
              gitProvider: "github",
              repoUrl: fixture.project.repoUrl,
              repoId: fixture.project.forgeRepoId,
              owner: { userId: "77", login: "writer", email: null },
              expiresAt: null,
              membershipExpiresAt: null,
            },
          },
        };
      }
      if (args[1].op.type === "getMemberAccessLevel")
        return { ...ack, result: { ok: true, value: { accessLevel: 30 } } };
      expect(args[1].op.type).toBe("getCollaboratorPermission");
      return { ...ack, result: { ok: true, value: { permission: "write", userId: "77" } } };
    });
  }, 180_000);

  afterEach(async () => {
    await flushBackgroundWork();
    for (const restore of restoreProviders.splice(0)) restore();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetAuthForTests();
    resetRuntimeConnectionsForTests();
    setTestDb(null);
    await env.destroy();
  });

  async function admitUnknownMutation() {
    const input = issueCommentInput(fixture.project, { id: 999, body: "@unc fix obsolete edit" });
    const payload = {
      ...object(input.payload),
      action: "edited",
      comment: {
        ...object(object(input.payload).comment),
        updated_at: "2026-10-20T10:03:00.000Z",
      },
    };
    await ingestForgeFixture(seed.db, {
      ...input,
      payload,
      payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    });
    return must((await seed.db.select().from(integrationInboxDeliveries))[0], "Missing edit");
  }

  async function reconnectStagingProject(db: AppDb = seed.db) {
    const [remote] = await seed.db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, fixture.remote.id));
    const saved = must(remote?.forgeAutomation, "existing exact automation");
    return connectRemoteForgeAutomation(
      db,
      {
        ...(await connection()).fence,
        runtimeId: must(saved.runtimeId, "configured runtime"),
        implementWorkflowId: saved.implementWorkflowId,
        converseWorkflowId: saved.converseWorkflowId,
        runAsUserId: saved.runAsUserId,
      },
      fixture.userId,
    );
  }

  async function admitLateOriginal() {
    await ingestForgeFixture(
      seed.db,
      issueCommentInput(fixture.project, {
        id: 999,
        deliveryId: "late-original",
        body: "@unc fix original content",
      }),
    );
    return must(
      (
        await seed.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.status, "pending"))
      )[0],
      "Missing original",
    );
  }

  function holdSettlement(session: PostgresSession, deliveryId: string, decision: string) {
    return holdCommit(session, async (tx) => {
      const [delivery] = await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, deliveryId));
      return delivery?.status === "settled" && delivery.decision === decision;
    });
  }

  function holdCommit(session: PostgresSession, matches: (tx: Tx) => Promise<boolean>) {
    const entered = barrier();
    const release = barrier();
    let held = false;
    const db = new Proxy(session.db, {
      get(source, property, receiver): AppDb[keyof AppDb] {
        if (property !== "transaction")
          return Reflect.get(source, property, receiver) as AppDb[keyof AppDb];
        return <T>(body: (tx: never) => Promise<T>): Promise<T> =>
          session.db.transaction(async (tx) => {
            const result = await body(tx as never);
            if (!held && (await matches(tx))) {
              held = true;
              entered.release();
              await release.wait;
            }
            return result;
          });
      },
    }) as AppDb;
    return {
      db,
      entered: entered.wait,
      release: () => {
        release.release();
      },
    };
  }

  it("keeps a comment whose three quick tries all met a reconnecting runtime's account keys", async () => {
    const admitted = await admitLateOriginal();
    const load = () =>
      seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, admitted.id));
    const lockRouting = remoteRouting.lockRemoteRouting;
    const codes: (string | undefined)[] = [];
    // The runtime commits right after the last try, before the outcome is recorded.
    const locking = vi
      .spyOn(remoteRouting, "lockRemoteRouting")
      .mockImplementation(async (...args) => {
        if (codes.length === 3) await second.query("rollback");
        try {
          return await lockRouting(...args);
        } catch (error) {
          codes.push(describeDbError(error)?.code);
          throw error;
        }
      });
    await second.query("begin");
    try {
      expect(
        await second.query("select id from account_keys where account_id=$1 for update", [
          fixture.accountId,
        ]),
      ).not.toHaveLength(0);
      await processStagedForgeDelivery(first.db, admitted.id);
      expect(codes).toEqual(["55P03", "55P03", "55P03"]);
    } finally {
      locking.mockRestore();
      await second.query("rollback");
    }
    expect(await load()).toMatchObject([
      {
        status: "pending",
        decision: null,
        claimToken: null,
        retryLastError: "deferred:delivery_deferred",
        routingTrace: [{ step: "deferred", reason: "routing_locks_busy" }],
      },
    ]);
    await seed.query(
      "update integration_inbox_deliveries set due_at=to_timestamp(1), retry_not_before=null where id=$1",
      [admitted.id],
    );
    await processStagedForgeDelivery(first.db, admitted.id);
    const [settled] = await load();
    expect(settled).toMatchObject({ status: "settled", decision: "created" });
    const [task] = await seed.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, must(settled?.taskId, "created task")));
    expect(task?.content).toContain("original content");
  });

  it.each([false, true])(
    "staging rechecks committed repository changes after external permission lookup, reconnect=%s",
    async (reconnectDuringLookup) => {
      const admitted = await admitUnknownMutation();
      const lookup = barrier();
      const resume = barrier();
      client.getCollaboratorPermission.mockImplementationOnce(async () => {
        lookup.release();
        await resume.wait;
        return { permission: "write", userId: "77" };
      });
      const processing = processStagedForgeDelivery(first.db, admitted.id);
      const observed = Promise.allSettled([processing]);
      try {
        await Promise.race([
          lookup.wait,
          processing.then(() => {
            throw Error("Edit settled before writer lookup");
          }),
        ]);
        expect(client.getCollaboratorPermission).toHaveBeenCalledWith({
          userId: "77",
          login: "writer",
          expectedRepositoryId: fixture.project.forgeRepoId,
        });
        await assertSessionConnectionFree(first);
        await changeRepository(second.db, "https://github.com/other/moved", "999");
        if (reconnectDuringLookup) {
          await changeRepository(second.db, fixture.project.repoUrl, "123");
          await reconnectStagingProject();
        }
        expect(await env.readCommitted("SELECT * FROM integration_subjects")).toEqual([]);
      } finally {
        resume.release();
      }
      expect((await observed)[0].status).toBe("fulfilled");
      expect((await seed.db.select().from(integrationInboxDeliveries))[0]).toMatchObject({
        decision: "ignored",
        reason: "forge_automation_not_configured",
      });
      expect(await env.readCommitted("SELECT * FROM integration_subjects")).toEqual([]);
      await changeRepository(seed.db, fixture.project.repoUrl, "123");
      await reconnectStagingProject();
      const original = await admitLateOriginal();
      await processStagedForgeDelivery(first.db, original.id);
      const [settled] = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, original.id));
      const [task] = await seed.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, settled?.taskId ?? ""));
      expect(task?.content).toContain("original content");
      expect(task?.content).not.toContain("obsolete edit");
    },
  );

  it("staging holds destination authority through commit and reconnect invalidates its marker", async () => {
    const admitted = await admitUnknownMutation();
    const gate = holdSettlement(first, admitted.id, "followup");
    const processing = processStagedForgeDelivery(gate.db, admitted.id);
    const observed = Promise.allSettled([processing]);
    await Promise.race([gate.entered, processing]);
    const changing = changeRepository(second.db, "https://github.com/other/moved", "999");
    const changed = Promise.allSettled([changing]);
    try {
      expect(await env.waitUntilBlocked(second, { operation: changing })).toContain(first.pid);
      expect(await env.readCommitted("SELECT * FROM integration_subjects")).toEqual([]);
    } finally {
      gate.release();
    }
    expect((await observed)[0].status).toBe("fulfilled");
    expect((await changed)[0].status).toBe("fulfilled");
    const [staged] = await seed.db.select().from(integrationSubjects);
    expect(staged?.winningContent?.stagingAuthority).toBeTruthy();
    await changeRepository(seed.db, fixture.project.repoUrl, "123");
    await reconnectStagingProject();
    const original = await admitLateOriginal();
    await processStagedForgeDelivery(first.db, original.id);
    const [settled] = await seed.db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, original.id));
    const [task] = await seed.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, settled?.taskId ?? ""));
    expect(task?.content).toContain("original content");
    expect(task?.content).not.toContain("obsolete edit");
  });

  it("staged-content consumption holds activation authority until its task commits", async () => {
    const admitted = await admitUnknownMutation();
    await processStagedForgeDelivery(first.db, admitted.id);
    const original = await admitLateOriginal();
    const gate = holdSettlement(first, original.id, "created");
    const processing = processStagedForgeDelivery(gate.db, original.id);
    const observed = Promise.allSettled([processing]);
    await Promise.race([gate.entered, processing]);
    const reconnecting = reconnectStagingProject(second.db);
    const reconnected = Promise.allSettled([reconnecting]);
    try {
      expect(await env.waitUntilBlocked(second, { operation: reconnecting })).toContain(first.pid);
      expect(
        await env.readCommitted("SELECT id FROM tasks WHERE id <> $1", [fixture.taskId]),
      ).toEqual([]);
    } finally {
      gate.release();
    }
    expect((await observed)[0].status).toBe("fulfilled");
    expect((await reconnected)[0].status).toBe("fulfilled");
    const [settled] = await seed.db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, original.id));
    const [task] = await seed.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, settled?.taskId ?? ""));
    expect(task?.content).toContain("obsolete edit");
    expect(task?.content).not.toContain("original content");
  });

  it.each([
    "unconnected",
    "revoked before materialization",
    "create before unconnected follow-up",
    "unconnected follow-up before create",
    "unconnected default without loops",
    "activated default without enabled loops",
    "single project without loops",
    "unconnected default without match",
    "activated default without match",
    "unconnected default with failed conditions",
    "unconnected default with disabled loop",
  ] as const)("checks only the selected App destination: %s", async (mode) => {
    const other = await seedCommentCommandProject(seed.db, {
      accountId: fixture.accountId,
      userId: fixture.userId,
    });
    const repoUrl = "https://github.com/acme/shared";
    const integrationId = ulid();
    await seed.db.insert(accountIntegrations).values({
      id: integrationId,
      accountId: fixture.accountId,
      provider: "github_app",
      displayName: "Shared App",
      externalId: "42",
      accessMode: "all_projects",
      config: {
        targetLogin: "acme",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: fixture.userId,
        coverageSyncedAt: new Date().toISOString(),
        capabilities: {
          checkedAt: new Date().toISOString(),
          events: ["issues", "issue_comment", "pull_request", "deployment"],
          permissions: {
            contents: "write",
            workflows: "write",
            metadata: "read",
            issues: "read",
            pull_requests: "read",
            deployments: "read",
          },
          appPermissions: null,
        },
      },
      coverage: [{ repoId: "123", fullName: "acme/shared", key: "acme/shared" }],
      createdBy: fixture.userId,
    });
    for (const f of [fixture, other]) {
      await changeRepository(seed.db, repoUrl, "123", f);
      await seed.db
        .update(projectGitRemotes)
        .set({ forgeAutomation: null })
        .where(eq(projectGitRemotes.id, f.remote.id));
    }
    const choices = await forgeAutomationChoices(seed.db, fixture);
    await connect(seed.db, fixture, choices);
    const caller = loopRouter.createCaller(context);
    await setDefault(fixture);
    const createDeploymentLoop = (projectId: string) =>
      caller.create({
        projectId,
        name: "Deployment follow-up",
        action: "follow_up",
        runAsUserId: fixture.userId,
        trigger: {
          provider: "github",
          eventTypes: ["github.deployment"],
          authorityConfig: {
            via: "installation",
            integrationId,
            repository: { host: "github.com", id: "123" },
          },
        },
        config: {
          ownerResolver: FORGE_OWNER_RESOLVER,
          channelReplies: "{event.text}",
          messages: { "github.deployment": "{event.text}" },
          attachAsChannel: false,
          afterClose: { mode: "stop", ttlDays: 7 },
        },
      });
    const followUp = await createDeploymentLoop(other.projectId);
    const catalogCase =
      mode.includes("default without") ||
      mode.startsWith("single project") ||
      mode.includes("default with");
    const activatedDefault = mode.startsWith("activated default");
    const otherChoices =
      catalogCase || mode === "revoked before materialization"
        ? await forgeAutomationChoices(seed.db, other)
        : null;
    if (mode === "revoked before materialization" || catalogCase) {
      await connect(seed.db, other, must(otherChoices, "Missing B choices"));
    }
    const createWins = mode === "create before unconnected follow-up";
    let preferredCreateId: string | null = null;
    if (createWins || mode === "unconnected follow-up before create") {
      const create = await caller.create({
        projectId: fixture.projectId,
        name: "Deployment create in connected A",
        action: "create",
        runAsUserId: fixture.userId,
        workflowId: choices.implementWorkflowId,
        runtimeId: choices.runtimeId,
        trigger: {
          provider: "github",
          eventTypes: ["github.deployment"],
          authorityConfig: {
            via: "installation",
            integrationId,
            repository: { host: "github.com", id: "123" },
          },
        },
        config: { title: "Deployment work", product: "other" },
      });
      preferredCreateId = create.id;
      if (createWins) {
        const earlier = await caller.create({
          projectId: other.projectId,
          name: "Earlier nonmatching release policy in B",
          action: "follow_up",
          runAsUserId: fixture.userId,
          trigger: {
            provider: "github",
            eventTypes: ["github.release"],
            authorityConfig: {
              via: "installation",
              integrationId,
              repository: { host: "github.com", id: "123" },
            },
          },
          config: {
            ownerResolver: FORGE_OWNER_RESOLVER,
            messages: { "github.release": "Release" },
          },
        });
        await caller.reorder({
          projectId: other.projectId,
          orderedLoopIds: [earlier.id, followUp.id],
        });
      }
      const inA = await caller.list({ projectId: fixture.projectId });
      const others = inA.filter((loop) => loop.id !== create.id).map((t) => t.id);
      await caller.reorder({
        projectId: fixture.projectId,
        orderedLoopIds: createWins
          ? [create.id, ...others]
          : [must(others[0], "Missing existing A loop"), create.id, ...others.slice(1)],
      });
    }
    if (catalogCase) {
      for (const loop of await caller.list({ projectId: other.projectId })) {
        if (loop.systemKey) await caller.setEnabled({ loopId: loop.id, enabled: false });
        else await caller.delete({ loopId: loop.id });
      }
      const remaining = await caller.list({ projectId: other.projectId });
      expect(remaining.filter((loop) => loop.enabled)).toHaveLength(0);
      if (mode === "single project without loops") {
        await changeRepository(seed.db, "https://github.com/acme/elsewhere", "456");
      } else {
        await setDefault(other);
      }
      if (!mode.endsWith("loops")) {
        const bChoices = must(otherChoices, "Missing B choices");
        const nonmatching = await caller.create({
          projectId: other.projectId,
          name: "B deployment policy",
          action: "create",
          runAsUserId: fixture.userId,
          workflowId: other.workflowId,
          runtimeId: bChoices.runtimeId,
          trigger: {
            provider: "github",
            eventTypes: ["github.deployment"],
            authorityConfig: {
              via: "installation",
              integrationId,
              repository: { host: "github.com", id: "123" },
            },
            ...(mode.endsWith("without match")
              ? { filter: { subject: { environment: "staging" } } }
              : {}),
            ...(mode.endsWith("failed conditions")
              ? {
                  conditions: [
                    { path: "payload.environment", op: "eq" as const, value: "staging" },
                  ],
                }
              : {}),
          },
          config: { title: "B deployment work", product: "other" },
        });
        if (mode.endsWith("disabled loop"))
          await caller.setEnabled({ loopId: nonmatching.id, enabled: false });
      }
    }
    if (catalogCase && !activatedDefault)
      await seed.db
        .update(projectGitRemotes)
        .set({ forgeAutomation: null, forgeAutomationEpoch: randomUUID() })
        .where(eq(projectGitRemotes.id, other.remote.id));
    const sha = "d".repeat(40);
    if (!catalogCase && !createWins)
      await seed.db.insert(codeOwnershipRecords).values({
        accountId: fixture.accountId,
        host: "github.com",
        forgeRepoId: "123",
        commitSha: sha,
        kind: "merge",
        taskId: other.taskId,
        evidenceRef: "confirmed-terminal-receipt",
      });
    const body = JSON.stringify({
      installation: { id: 42 },
      repository: { id: 123, full_name: "acme/shared", html_url: repoUrl },
      sender: { id: 99, login: "deploy[bot]", type: "Bot" },
      deployment: { id: 10, sha, ref: "main", environment: "production" },
      deployment_status: { id: 20, state: "success", created_at: new Date().toISOString() },
    });
    vi.mocked(sendRuntimeCommand).mockClear();
    const response = await handleGithubAppWebhook(
      new Request("https://unc.test/api/webhooks/github-app", {
        method: "POST",
        body,
        headers: {
          "x-github-event": "deployment_status",
          "x-github-delivery": ulid(),
          "x-hub-signature-256": `sha256=${createHmac("sha256", "webhook-secret").update(body).digest("hex")}`,
        },
      }),
      { db: seed.db, loadCredentials: () => Promise.resolve(FAKE_GITHUB_APP_CREDENTIALS) },
    );
    expect(response.status).toBe(200);
    const deliveries = await seed.db
      .select({ delivery: integrationInboxDeliveries, access: integrationInbox.accessTarget })
      .from(integrationInboxDeliveries)
      .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
      .where(eq(integrationInbox.eventType, "github.deployment"));
    const single = mode === "single project without loops";
    expect(deliveries).toHaveLength(single ? 1 : 2);
    const copies = deliveries.map(({ delivery, access }) => ({
      delivery,
      authority: forgeRoutingEvidenceSchema.parse(access.frozen).authority,
    }));
    expect(copies.map((c) => c.authority.anchor.remoteId).sort()).toEqual(
      (single ? [other.remote.id] : [fixture.remote.id, other.remote.id]).sort(),
    );
    const delivery = must(
      copies.find((c) => c.authority.anchor.remoteId === (createWins ? fixture : other).remote.id)
        ?.delivery,
      "selected copy",
    );
    for (const { delivery: copy } of copies) {
      expect(copy.candidates.some((c) => c.loopId === followUp.id)).toBe(
        mode === "revoked before materialization",
      );
      if (catalogCase) {
        expect(copy.createProjectId).toBe(activatedDefault ? other.projectId : null);
        if (!activatedDefault)
          expect(copy.routingTrace).toContainEqual({
            step: "project_selection",
            reason: "forge_automation_not_configured",
          });
      }
    }
    async function checkRefusalEvents(status: "pending" | "settled") {
      const outcome =
        status === "pending"
          ? { status, decision: null, reason: null }
          : { status, decision: "ignored", reason: "forge_automation_not_configured" };
      for (const { authority, delivery: local } of copies) {
        const projectId = authority.anchor.projectId;
        const expected = {
          id: local.id,
          inboxId: local.inboxId,
          receiptId: local.receiptId,
          ...outcome,
        };
        const { events } = await caller.listProjectForgeEvents({ projectId });
        expect(events).toMatchObject([expected]);
        expect(events[0]?.candidates).toEqual(
          local.candidates.filter((c) => c.projectId === projectId),
        );
        if (projectId === fixture.projectId) {
          const candidate = must(local.candidates[0], "missing A deployment candidate");
          const history = await caller.listEvents({ loopId: candidate.loopId });
          expect(history.events).toMatchObject([expected]);
          expect(history.events[0]?.candidates).toEqual(local.candidates);
          expect(JSON.stringify(history.events)).not.toContain(other.projectId);
        } else {
          const unrelated = must((await caller.list({ projectId }))[0], "missing B loop");
          expect((await caller.listEvents({ loopId: unrelated.id })).events).toEqual([]);
        }
        if (!single) {
          expect(local.candidates.length).toBeGreaterThan(0);
          expect(local.candidates.every((c) => c.projectId === fixture.projectId)).toBe(true);
          expect(JSON.stringify(events)).not.toContain(
            projectId === fixture.projectId ? other.projectId : fixture.projectId,
          );
        }
      }
    }
    if (catalogCase && !activatedDefault) {
      for (const { access } of deliveries) {
        expect(forgeRoutingEvidenceSchema.parse(access.frozen).routing.projectRefusal).toBe(
          "forge_automation_not_configured",
        );
      }
      await checkRefusalEvents("pending");
    }
    if (preferredCreateId) {
      const heads = await seed.db.select().from(projectLoops);
      const create = must(
        heads.find((l) => l.id === preferredCreateId),
        "create",
      );
      const follow = must(
        heads.find((l) => l.id === followUp.id),
        "follow",
      );
      expect(
        createWins ? create.priority < follow.priority : follow.priority < create.priority,
      ).toBe(true);
      expect(delivery.candidates.some((c) => c.loopId === preferredCreateId)).toBe(createWins);
    }
    const tasksBefore = await seed.db.select({ id: tasks.id }).from(tasks);
    if (mode === "revoked before materialization") {
      const authority = getAuthorityKind("github_repository");
      const lock = authority.lockForDestination.bind(authority);
      const entered = barrier(),
        release = barrier();
      vi.spyOn(authority, "lockForDestination").mockImplementation(async (tx, input) => {
        if (input.projectId === other.projectId) {
          entered.release();
          await release.wait;
        }
        return lock(tx, input);
      });
      const processing = processStagedForgeDelivery(first.db, delivery.id);
      void processing.catch(() => undefined);
      try {
        await Promise.race([
          entered.wait,
          processing.then(() => {
            throw new Error("Delivery did not reach destination fence");
          }),
        ]);
        await second.db
          .update(projectGitRemotes)
          .set({ forgeAutomation: null, forgeAutomationEpoch: randomUUID() })
          .where(eq(projectGitRemotes.id, other.remote.id));
      } finally {
        release.release();
      }
      await processing;
    } else await processStagedForgeDelivery(first.db, delivery.id);
    await drain();
    const results = await seed.db.select().from(integrationInboxDeliveries);
    expect(results.map((d) => d.id).sort()).toEqual(copies.map((c) => c.delivery.id).sort());
    expect(results.every((d) => d.status === "settled")).toBe(true);
    const settled = must(
      results.find((d) => d.id === delivery.id),
      "settled selected copy",
    );
    const tasksAfter = await seed.db.select().from(tasks);
    if (createWins) {
      expect(settled).toMatchObject({
        decision: "created",
        destinationProjectId: fixture.projectId,
        selectedLoopId: preferredCreateId,
      });
      expect(results.filter((d) => d.id !== delivery.id)).toMatchObject([
        { decision: "deduped", reason: "forge_semantic_duplicate", taskId: null },
      ]);
      expect(settled.taskId).toBeTruthy();
      expect(tasksAfter).toHaveLength(tasksBefore.length + 1);
      expect(tasksAfter.find((task) => task.id === settled.taskId)?.projectId).toBe(
        fixture.projectId,
      );
    } else {
      const deniedOwner = mode === "unconnected" || mode === "unconnected follow-up before create";
      for (const result of results)
        expect(result).toMatchObject({
          decision: deniedOwner ? "refused" : "ignored",
          reason: deniedOwner
            ? "owner_unauthorized"
            : activatedDefault
              ? mode.endsWith("loops")
                ? "no_loop"
                : "no_match"
              : "forge_automation_not_configured",
          taskId: null,
        });
      expect(tasksAfter.map((task) => task.id).sort()).toEqual(
        tasksBefore.map((task) => task.id).sort(),
      );
      expect(await seed.db.select().from(integrationOutbox)).toEqual([]);
    }
    if (catalogCase) {
      const event = (
        await caller.listProjectForgeEvents({ projectId: other.projectId })
      ).events.find((item) => item.id === delivery.id);
      expect(event).toMatchObject({ decision: "ignored", reason: settled.reason });
      if (!activatedDefault) {
        const noCopy = single
          ? fixture
          : await seedCommentCommandProject(seed.db, {
              accountId: fixture.accountId,
              userId: fixture.userId,
            });
        // An identical subscription added after admission has no signed receipt.
        if (!single) await changeRepository(seed.db, repoUrl, "123", noCopy);
        const noCopyLoop = single
          ? must((await caller.list({ projectId: noCopy.projectId }))[0], "missing A loop")
          : await createDeploymentLoop(noCopy.projectId);
        expect((await caller.listEvents({ loopId: noCopyLoop.id })).events).toEqual([]);
        expect(
          (await caller.listProjectForgeEvents({ projectId: noCopy.projectId })).events,
        ).toEqual([]);
        await checkRefusalEvents("settled");
        expect(loopReasonLabel(must(event?.reason, "Missing Events reason"))).toBe(
          "Forge automation isn't connected for this project. Connect it in Project Settings → Repository & Git.",
        );
      }
    }
    expect(tasksAfter.filter((task) => task.projectId === other.projectId)).toHaveLength(1);
    expect(await seed.db.select().from(taskInputMailbox)).toEqual([]);
    expect(await seed.db.select().from(pendingAgentInputs)).toEqual([]);
    if (createWins) {
      const taskId = must(settled.taskId, "created deployment task");
      const projectId = fixture.projectId;
      expect(tasksAfter.find((t) => t.id === taskId)).toMatchObject({
        autoStartRequestedAt: null,
        createdBy: fixture.userId,
        runtimeId: choices.runtimeId,
      });
      const selectedAgents = () =>
        seed.db.select().from(agents).where(eq(agents.taskId, taskId)).orderBy(agents.wireName);
      const spawns = () =>
        seed.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, taskId))
          .then((rows) => rows.filter((row) => row.effectKind === "runtime_spawn"));
      expect(await spawns()).toEqual([]);
      expect(await selectedAgents()).toEqual([]);
      expect(
        vi.mocked(sendRuntimeCommand).mock.calls.filter(([, cmd]) => cmd.type === "SpawnAgent"),
      ).toEqual([]);
      const browser = taskRouter.createCaller(context);
      const { cardChangeSeq } = await browser.repositorySetup({ projectId, taskId });
      const started = await browser.startTask({
        projectId,
        taskId,
        expectedCardChangeSeq: cardChangeSeq,
        commandId: randomUUID(),
        runtimeId: choices.runtimeId,
        adapterType: "claude",
        model: "sonnet",
        action: { kind: "start_task", ownerKind: "task", ownerId: null },
      });
      expect(started.commandOutcome).toMatchObject({ state: "accepted", replayed: false });
      expect(await spawns()).toMatchObject([{ agentId: String(started.agentId) }]);
      expect(await seed.db.select().from(pendingAgentInputs)).toMatchObject([
        { taskId, kind: "task_assignment", targetAgentId: started.agentId },
      ]);
      expect(await selectedAgents()).toMatchObject([
        { id: started.agentId, runtimeId: choices.runtimeId, wireName: "coordinator" },
        { wireName: "dev", runtimeId: null },
      ]);
    }
    expect(
      vi.mocked(sendRuntimeCommand).mock.calls.filter((c) => c[1].type === "SendInput"),
    ).toEqual([]);
    const activation = (
      await seed.db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, other.remote.id))
    )[0]?.forgeAutomation;
    if (activatedDefault) expect(activation).not.toBeNull();
    else expect(activation).toBeNull();
  });

  async function state() {
    return {
      inbox: await env.readCommitted("SELECT id FROM integration_inbox"),
      deliveries: await env.readCommitted<{
        status: string;
        decision: string;
        reason: string;
        task_id: string;
      }>(
        "SELECT status,decision,reason,task_id FROM integration_inbox_deliveries ORDER BY admitted_at,id",
      ),
      tasks: await env.readCommitted("SELECT id FROM tasks WHERE id <> $1", [fixture.taskId]),
      channels: await env.readCommitted("SELECT id FROM task_channels"),
      mailbox: await env.readCommitted("SELECT id FROM task_input_mailbox"),
      receipts: await env.readCommitted<{ status: string }>(
        "SELECT status FROM webhook_deliveries",
      ),
    };
  }
  async function drain(db: AppDb = seed.db) {
    for (const item of await db.select().from(integrationInboxDeliveries))
      if (item.status === "pending") await processStagedForgeDelivery(db, item.id);
  }
  it.each(["same-delivery", "different-delivery"] as const)(
    "converges concurrent %s webhook copies before routing once",
    async (mode) => {
      const input = issueCommentInput(fixture.project, { deliveryId: "first" });
      const gate = gateBeforeCommit(first, [], "claimed");
      const winning = ingestForgeFixture(gate.db, input);
      const observed = Promise.allSettled([winning]);
      await Promise.race([gate.entered, winning]);
      const waiting = ingestForgeFixture(second.db, {
        ...input,
        deliveryId: mode === "same-delivery" ? "first" : "second",
      });
      const waitingObserved = Promise.allSettled([waiting]);
      try {
        expect(await env.waitUntilBlocked(second, { operation: waiting })).toContain(first.pid);
        expect((await state()).inbox).toHaveLength(0);
      } finally {
        gate.release();
      }
      expect((await observed)[0].status).toBe("fulfilled");
      expect((await waitingObserved)[0].status).toBe("fulfilled");
      await drain();
      const result = await state();
      expect(result.inbox).toHaveLength(mode === "same-delivery" ? 1 : 2);
      expect(result.deliveries.filter((row) => row.decision === "created")).toEqual([
        expect.objectContaining({ status: "settled" }),
      ]);
      expect(result.deliveries.every((row) => row.status === "settled")).toBe(true);
      expect(result.tasks).toHaveLength(1);
      expect(result.channels).toHaveLength(1);
      expect(result.receipts.every((item) => item.status === "done")).toBe(true);
    },
  );
  type RevocationKind =
    | "unlink"
    | "member"
    | "bot-remove"
    | "bot-revoke"
    | "bot-disable"
    | "bot-revision"
    | "pat-rotate"
    | "pat-remove";

  async function botProject() {
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "fixture-client");
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "fixture-secret");
    const repoUrl = "https://gitlab.com/team/app";
    await changeRepository(seed.db, repoUrl, "123");
    fixture.project = { ...fixture.project, repoUrl, gitProvider: "gitlab" };
    await seed.db.insert(credentialAccounts).values({
      id: ulid(),
      providerId: "gitlab",
      accountId: "77",
      userId: fixture.userId,
    });
    botIntegrationId = await seedGitlabBot(seed.db, {
      accountId: fixture.accountId,
      host: "gitlab.com",
      memberships: [{ kind: "group", path: "team", accessLevel: 30, membershipExpiresAt: null }],
    });
    const [slot] = await seed.db
      .select({ secretId: secrets.id, updatedAt: patSecretTimestamp() })
      .from(secrets)
      .where(eq(secrets.scopeId, botIntegrationId));
    const [bot] = await seed.db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, botIntegrationId));
    const config = must(parseGitlabBotConfig(bot?.config ?? null), "bot configuration");
    await seed.db
      .update(accountIntegrations)
      .set({ config: { ...config, writeEvidence: { ...must(slot, "bot secret"), canPush: true } } })
      .where(eq(accountIntegrations.id, botIntegrationId));
    await seed.db
      .update(projectGitRemotes)
      .set({
        webhookSecret: encryptAppSecret(
          {
            table: "project_git_remotes",
            column: "webhook_secret_ciphertext",
            rowId: fixture.remote.id,
          },
          "whsec_" + Buffer.alloc(32, 9).toString("base64"),
        ),
      })
      .where(eq(projectGitRemotes.id, fixture.remote.id));
    await seedRouting("gitlab");
    return botIntegrationId;
  }

  async function revoker(kind: RevocationKind, db: AppDb = second.db) {
    if (kind.startsWith("bot-")) {
      const botId = await botProject();
      if (kind === "bot-remove") return () => removeGitlabBot(db, botId);
      if (kind === "bot-disable" || kind === "bot-revision")
        return () =>
          db.transaction(async (tx) => {
            await tx
              .select({ id: accountIntegrations.id })
              .from(accountIntegrations)
              .where(eq(accountIntegrations.id, botId))
              .for("update");
            await tx
              .update(accountIntegrations)
              .set({
                lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
                ...(kind === "bot-disable"
                  ? { disabledAt: new Date(), disabledReason: "disconnected" as const }
                  : {}),
              })
              .where(eq(accountIntegrations.id, botId));
          });
      return () =>
        directoryRouter.createCaller({ ...context, db }).setIntegrationAccess({
          accountIntegrationId: botId,
          mode: "selected_projects",
          projects: [],
          accessRevision: 0,
        });
    }
    if (kind === "pat-rotate" || kind === "pat-remove") {
      const { frozen } = await connection();
      const anchor = frozen.anchor;
      const pat = {
        accountId: fixture.accountId,
        actorUserId: fixture.userId,
        integrationId: anchor.integrationId,
        lifecycleRevision: anchor.lifecycleRevision,
        accessRevision: anchor.accessRevision,
      };
      if (kind === "pat-remove") return () => removeGitPat(db, pat);
      const token = await sealTestSecret(
        seed.db,
        fixture.accountId,
        "rotated-token",
        gitTokenBinding(frozen.repository.url),
      );
      return () => replaceGitPat(db, { ...pat, token });
    }
    if (kind === "unlink")
      return () =>
        linkedAccountsRouter.createCaller({ ...context, db }).unlink({ providerId: "github" });
    const adminId = ulid();
    await seed.db
      .insert(users)
      .values({ id: adminId, name: "admin", email: `${adminId}@example.test` });
    await seed.db.insert(members).values({
      id: ulid(),
      organizationId: fixture.accountId,
      userId: adminId,
      role: "admin",
      createdAt: new Date(),
    });
    await seed.db
      .update(members)
      .set({ role: "member" })
      .where(eq(members.id, fixture.membershipId));
    const session = must(context.session, "Comment session missing");
    return () =>
      memberRouter
        .createCaller({
          ...context,
          db,
          session: {
            ...session,
            user: { ...session.user, id: adminId },
            session: { ...session.session, userId: adminId },
          },
        })
        .remove({ accountId: fixture.accountId, memberId: fixture.membershipId });
  }

  function input(id = 100, confidential = false) {
    const event = issueCommentInput(fixture.project, { id });
    if (fixture.project.gitProvider !== "gitlab") return event;
    const payload = {
      object_kind: "note",
      project: { id: 123 },
      object_attributes: {
        id,
        noteable_type: "Issue",
        note: "@unc implement fix broken tests",
        author_id: 77,
        updated_at: "2026-10-20T10:00:00Z",
      },
      user: { id: 77, username: "writer" },
      issue: { iid: 42, title: "Issue title", description: "Issue details", confidential },
    };
    return {
      ...event,
      event: "Note Hook",
      payload,
      payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    };
  }
  it.each(["pat-rotate", "pat-remove"] as const)(
    "%s locks the account PAT before changing its secret",
    async (kind) => {
      const write = await revoker(kind);
      const { anchor } = (await connection()).frozen;
      const slot = must(anchor.slot, "PAT slot");
      await first.query("BEGIN");
      await first.query("SELECT id FROM account_integrations WHERE id = $1 FOR NO KEY UPDATE", [
        anchor.integrationId,
      ]);
      const writing = write();
      void writing.catch(() => undefined);
      try {
        expect(await env.waitUntilBlocked(second, { operation: writing })).toContain(first.pid);
        // A secret-first writer would hold a conflicting lock while it waits.
        expect(
          await seed.query(
            "SELECT id FROM secrets WHERE scope = 'account' AND scope_id = $1 FOR SHARE NOWAIT",
            [anchor.integrationId],
          ),
        ).toEqual([{ id: slot.secretId }]);
      } finally {
        await first.query("ROLLBACK");
      }
      await writing;
    },
  );

  it("refuses directory disconnect for GitLab bot coverage providers", async () => {
    const botId = await botProject();
    const snapshot = () =>
      env.readCommitted(
        `
      SELECT to_jsonb(ai) AS integration,
        (SELECT jsonb_agg(s) FROM secrets s WHERE s.scope = 'account' AND s.scope_id = ai.id) AS secrets,
        (SELECT jsonb_agg(g) FROM account_integration_projects g WHERE g.account_integration_id = ai.id) AS grants,
        (SELECT jsonb_agg(e) FROM integration_change_events e WHERE e.integration_id = ai.id) AS changes
      FROM account_integrations ai WHERE ai.id = $1
    `,
        [botId],
      );
    const before = await snapshot();
    await expect(
      directoryRouter.createCaller({ ...context, db: second.db }).disconnectIntegration({
        accountIntegrationId: botId,
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "GitLab bot integrations have no credentials or Slack settings to manage here",
    });
    expect(await snapshot()).toEqual(before);
  });

  const revocationCases = [
    "unlink",
    "member",
    "bot-remove",
    "bot-revoke",
    "bot-disable",
    "bot-revision",
    "pat-rotate",
    "pat-remove",
  ] as const;
  const targets = revocationCases.flatMap((kind) => [
    { kind, existing: false },
    { kind, existing: true },
  ]);
  async function admitTarget(existing: boolean) {
    if (existing) {
      await ingestForgeFixture(seed.db, input());
      await drain();
      expect(await seed.db.select().from(integrationInboxDeliveries)).toMatchObject([
        { status: "settled", decision: "created", taskId: expect.any(String) as string },
      ]);
    }
    const before = await seed.db.select().from(integrationInboxDeliveries);
    await ingestForgeFixture(seed.db, input(existing ? 101 : 100));
    const copies = (await seed.db.select().from(integrationInboxDeliveries)).filter(
      (d) => !before.some((old) => old.id === d.id),
    );
    expect(copies).toMatchObject([{ status: "pending" }]);
    return must(copies[0], "missing signed delivery");
  }

  // Remote coverage takes NOWAIT locks. Hold the first real collision after rollback,
  // then let the processor retry the same prepared evidence after the writer commits.
  function coverageConflict(session: PostgresSession) {
    const entered = barrier(),
      resume = barrier();
    const db = new Proxy(session.db, {
      get(source, property, receiver): AppDb[keyof AppDb] {
        if (property !== "transaction")
          return Reflect.get(source, property, receiver) as AppDb[keyof AppDb];
        return async <T>(body: (tx: never) => Promise<T>) => {
          try {
            return await session.db.transaction((tx) => body(tx as never));
          } catch (error) {
            if (describeDbError(error)?.code === "55P03") {
              entered.release();
              await resume.wait;
            }
            throw error;
          }
        };
      },
    }) as AppDb;
    return {
      db,
      entered: entered.wait,
      resume: () => {
        resume.release();
      },
    };
  }
  it.each(targets)(
    "revalidates $kind after prepared writer evidence waits for mutation commit; continuation=$existing",
    async ({ kind, existing }) => {
      const pat = kind.startsWith("pat-") ? (await connection()).frozen.anchor : null;
      const gate = holdCommit(second, async (tx) => {
        if (!pat) return true;
        const [current] = await tx
          .select()
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, pat.integrationId));
        return kind === "pat-remove"
          ? !current
          : current?.lifecycleRevision === pat.lifecycleRevision + 1;
      });
      const remove = await revoker(kind, gate.db);
      const delivery = await admitTarget(existing);

      const provider = getIntegrationProvider(
        must(fixture.project.gitProvider, "missing provider"),
      );
      const original = provider.permissionWitness?.bind(provider);
      if (!original) throw new Error("missing writer witness");
      const prepared = barrier(),
        resume = barrier();
      provider.permissionWitness = async (...args) => {
        const witness = await original(...args);
        expect(witness).not.toBeNull();
        prepared.release();
        await resume.wait;
        return witness;
      };
      const collision = kind.startsWith("bot-") || pat ? coverageConflict(first) : null;
      const running = processStagedForgeDelivery(collision?.db ?? first.db, delivery.id);
      const observed = Promise.allSettled([running]);
      await Promise.race([
        prepared.wait,
        running.then(() => {
          throw Error("No prepared writer");
        }),
      ]);
      const deleting = remove();
      const deleted = Promise.allSettled([deleting]);
      await Promise.race([
        gate.entered,
        deleting.then(() => {
          throw Error("Mutation not held");
        }),
      ]);
      resume.release();
      try {
        if (collision)
          await Promise.race([
            collision.entered,
            running.then(() => {
              throw Error("no NOWAIT conflict");
            }),
          ]);
        else
          expect(await env.waitUntilBlocked(first, { operation: running })).toContain(second.pid);
      } finally {
        gate.release();
        await deleted;
        collision?.resume();
      }
      expect((await deleted)[0].status).toBe("fulfilled");
      expect((await observed)[0].status).toBe("fulfilled");
      expect((await state()).tasks).toHaveLength(existing ? 1 : 0);
      expect((await state()).mailbox).toHaveLength(0);
      const [settled] = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, delivery.id));
      const ineligible = kind === "member" && !existing;
      expect(settled).toMatchObject({
        status: "settled",
        decision: ineligible ? "refused" : "ignored",
        reason: ineligible
          ? "run_as_ineligible"
          : kind === "member" || kind === "unlink"
            ? "context_only"
            : "forge_automation_not_configured",
      });
      expect(
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.integrationDeliveryId, delivery.id)),
      ).toEqual([]);
    },
  );
  it("converges confidential first attachments from two independently linked writers", async () => {
    await botProject();
    const otherUser = ulid();
    await seed.db
      .insert(users)
      .values({ id: otherUser, name: "second writer", email: `${otherUser}@example.test` });
    await seed.db.insert(members).values({
      id: ulid(),
      organizationId: fixture.accountId,
      userId: otherUser,
      role: "member",
      createdAt: new Date(),
    });
    await seed.db
      .insert(credentialAccounts)
      .values({ id: ulid(), providerId: "gitlab", accountId: "78", userId: otherUser });
    const one = input(100, true);
    const two = input(101, true);
    if (two.event !== "Note Hook") throw new Error("missing note");
    two.payload = {
      ...two.payload,
      user: { id: 78, username: "second" },
      object_attributes: {
        ...(two.payload.object_attributes as import("@/lib/json-value").JsonObject),
        author_id: 78,
      },
    };
    two.payloadHash = (await import("node:crypto"))
      .createHash("sha256")
      .update(JSON.stringify(two.payload))
      .digest("hex");
    await ingestForgeFixture(seed.db, one);
    await ingestForgeFixture(seed.db, two);
    const deliveries = await seed.db
      .select()
      .from(integrationInboxDeliveries)
      .orderBy(integrationInboxDeliveries.admittedAt, integrationInboxDeliveries.id);
    expect(deliveries).toHaveLength(2);
    const keeper = await env.session("confidential attachment barrier");
    await keeper.query(
      `CREATE FUNCTION hold_forge_channel() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(46371440); RETURN NEW; END $$; CREATE TRIGGER hold_forge_channel BEFORE INSERT ON task_channels FOR EACH ROW EXECUTE FUNCTION hold_forge_channel()`,
    );
    await keeper.query("BEGIN");
    await keeper.query("SELECT pg_advisory_xact_lock(46371440)");
    const attaching = processStagedForgeDelivery(
      first.db,
      must(deliveries[0], "first delivery missing").id,
    );
    const observed = Promise.allSettled([attaching]);
    await env.waitUntilBlocked(first, { operation: attaching });
    const competing = processStagedForgeDelivery(
      second.db,
      must(deliveries[1], "second delivery missing").id,
    );
    const competingObserved = Promise.allSettled([competing]);
    try {
      expect(await env.waitUntilBlocked(second, { operation: competing })).toContain(first.pid);
      expect((await state()).channels).toHaveLength(0);
    } finally {
      await keeper.query("COMMIT");
    }
    expect((await observed)[0].status).toBe("fulfilled");
    expect((await competingObserved)[0].status).toBe("fulfilled");
    const result = await state();
    expect(
      result.deliveries.map((item) => ({ decision: item.decision, reason: item.reason })),
    ).toEqual(expect.arrayContaining([expect.objectContaining({ decision: "created" })]));
    expect(result.tasks).toHaveLength(1);
    expect(result.channels).toHaveLength(1);
    expect(
      result.deliveries.map((item) => ({ decision: item.decision, reason: item.reason })),
    ).toEqual(expect.arrayContaining([expect.objectContaining({ decision: "followup" })]));
    const followupInputs = await env.readCommitted<{ delivery_id: string }>(`
      SELECT delivery_id::text FROM task_input_mailbox
      WHERE drained_at IS NULL AND delivery_id IN (
        SELECT id FROM integration_inbox_deliveries WHERE decision = 'followup'
      )
      UNION ALL
      SELECT integration_delivery_id::text AS delivery_id FROM pending_agent_inputs
      WHERE integration_delivery_id IN (
        SELECT id FROM integration_inbox_deliveries WHERE decision = 'followup'
      )
    `);
    expect(followupInputs).toHaveLength(1);
    const [followup] = await seed.db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.decision, "followup"));
    expect(followupInputs[0]?.delivery_id).toBe(followup?.id);
    expect(result.deliveries.map((item) => item.decision).sort()).toEqual(["created", "followup"]);
  });
  it("concurrent first Connect publishes only the winning explicit defaults", async () => {
    const { forgeAutomationChoices } = await import("../helpers/forge-routing");
    const unconfigured = await seedCommentCommandProject(seed.db, {
      accountId: fixture.accountId,
      userId: fixture.userId,
    });
    const choices = await Promise.all([
      forgeAutomationChoices(seed.db, unconfigured),
      forgeAutomationChoices(seed.db, unconfigured),
    ]);
    const current = await connection(unconfigured);
    const inputs = choices.map((choice) => ({ ...current.fence, ...choice }));
    // A holds the project while it waits on the keeper's workflow row. A rival
    // Connect must queue at the project, not be admitted FOR SHARE: two holders
    // that each UPDATE the project row afterwards deadlock.
    const keeper = await env.session("first Connect workflow keeper");
    const beforeDeadlocks = await deadlockCount(env, [first, second]);
    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM workflows WHERE id = $1 FOR UPDATE", [
      must(inputs[0], "First Connect input missing").implementWorkflowId,
    ]);
    const connectingA = connectRemoteForgeAutomation(
      first.db,
      must(inputs[0], "First Connect input missing"),
      fixture.userId,
    );
    const observedA = Promise.allSettled([connectingA]);
    let observedB:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof connectRemoteForgeAutomation>>>[]>
      | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: connectingA })).toContain(keeper.pid);
      const connectingB = connectRemoteForgeAutomation(
        second.db,
        must(inputs[1], "Second Connect input missing"),
        fixture.userId,
      );
      observedB = Promise.allSettled([connectingB]);
      expect(await env.waitUntilBlocked(second, { operation: connectingB })).toEqual([first.pid]);
    } finally {
      await keeper.query("COMMIT");
    }
    expect((await observedA)[0].status).toBe("fulfilled");
    const [rival] = await must(observedB, "Second Connect missing");
    if (rival?.status !== "rejected") throw new Error("Second Connect was not refused");
    expect(String(rival.reason)).toContain("Repository or automation changed");
    expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
    const winning = must(inputs[0], "Winning Connect input missing");
    const [saved] = await seed.db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, unconfigured.remote.id));
    expect(saved?.forgeAutomation).toMatchObject(
      must(choices[inputs.indexOf(winning)], "Winning choices missing"),
    );
    const { loopRouter } = await import("@/server/trpc/routers/loop");
    const published = await loopRouter
      .createCaller(context)
      .list({ projectId: unconfigured.projectId });
    expect(published).toHaveLength(15);
    for (const loop of published) {
      expect(loop.revision?.runAsUserId).toBe(winning.runAsUserId);
      if (loop.action === "create") {
        expect(loop.revision?.runtimeId).toBe(winning.runtimeId);
        expect(loop.revision?.workflowId).toBe(
          loop.systemKey?.endsWith(":converse")
            ? winning.converseWorkflowId
            : winning.implementWorkflowId,
        );
      }
    }
  });
  it.each(["runtime", "workflow", "member", "connection"] as const)(
    "Connect refuses a %s invalidation that commits while publication waits",
    async (kind) => {
      const { forgeAutomationChoices } = await import("../helpers/forge-routing");
      const choices = await forgeAutomationChoices(seed.db, fixture);
      await seed.db
        .update(projectGitRemotes)
        .set({ forgeAutomation: null })
        .where(eq(projectGitRemotes.id, fixture.remote.id));
      const current = await connection();
      const before = await seed.db
        .select()
        .from(projectLoops)
        .where(eq(projectLoops.projectId, fixture.projectId))
        .orderBy(projectLoops.id);
      const held = barrier(),
        release = barrier();
      const writer = second.db.transaction(async (tx) => {
        if (kind === "runtime")
          await tx
            .update(runtimes)
            .set({ availableAdapters: [] })
            .where(eq(runtimes.id, choices.runtimeId));
        else if (kind === "workflow")
          await tx
            .update(workflows)
            .set({ deletedAt: new Date() })
            .where(eq(workflows.id, choices.implementWorkflowId));
        else if (kind === "member")
          await tx.delete(members).where(eq(members.userId, choices.runAsUserId));
        else
          await tx
            .update(projectGitRemotes)
            .set({
              ...repositoryCoordinates("https://github.com/o/rebound"),
              forgeRepoId: "124",
              forgeAutomationEpoch: randomUUID(),
            })
            .where(eq(projectGitRemotes.id, fixture.remote.id));
        held.release();
        await release.wait;
      });
      await held.wait;
      const connecting = connectRemoteForgeAutomation(
        first.db,
        { ...current.fence, ...choices },
        fixture.userId,
      );
      const observed = Promise.allSettled([connecting]);
      try {
        if (kind === "connection")
          await expect(connecting).rejects.toBeInstanceOf(LockContentionBusyError);
        else
          expect(await env.waitUntilBlocked(first, { operation: connecting })).toContain(
            second.pid,
          );
      } finally {
        release.release();
      }
      await writer;
      expect((await observed)[0].status).toBe("rejected");
      if (kind === "connection")
        await expect(
          connectRemoteForgeAutomation(first.db, { ...current.fence, ...choices }, fixture.userId),
        ).rejects.toThrow("Repository or automation changed");
      expect(
        (
          await seed.db
            .select()
            .from(projectGitRemotes)
            .where(eq(projectGitRemotes.id, fixture.remote.id))
        )[0]?.forgeAutomation,
      ).toBeNull();
      expect(
        await seed.db
          .select()
          .from(projectLoops)
          .where(eq(projectLoops.projectId, fixture.projectId))
          .orderBy(projectLoops.id),
      ).toEqual(before);
    },
  );
});
