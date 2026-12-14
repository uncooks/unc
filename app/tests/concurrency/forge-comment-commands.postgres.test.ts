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
  codeOwnershipRecords,
  taskInputMailbox,
  pendingAgentInputs,
  integrationInbox,
  integrationSubjects,
  integrationOutbox,
  tasks,
  agents,
  credentialAccounts,
  members,
  projects,
  runtimes,
  users,
  projectLoops,
  workflows,
} from "@/server/db/schema";
import { ingestProjectWebhook } from "@/server/git/webhook-ingest";
import { object } from "@/server/integrations/forge/normalize";
import { createForgeRoutingProvider } from "@/server/integrations/forge/routing-provider";
import { createForgeOutbound } from "@/server/integrations/forge/outbox-handlers";
import { createForgeChannelKinds } from "@/server/integrations/forge/channel-kinds";
import { createForgePrivateAccess } from "@/server/integrations/forge/private-access";
import { createPreparedForgeSeedLoops as createForgeSeedLoops } from "../helpers/forge-routing";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { getIntegrationProvider, getAuthorityKind } from "@/server/integrations/routing/registry";
import {
  connectForgeAutomation,
  currentForgeConnection,
} from "@/server/integrations/forge/automation";
import { forgeAutomationChoices } from "../helpers/forge-routing";
import { FORGE_OWNER_RESOLVER } from "@/server/integrations/forge/routing-types";
import { handleGithubAppWebhook } from "@/server/git/github-app/app-webhook";
import { FAKE_GITHUB_APP_CREDENTIALS, stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import { loopRouter } from "@/server/trpc/routers/loop";
import { deleteSecrets } from "@/server/kbs/secrets-store";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { integrationInboxDeliveries } from "@/server/db/schema";
import { fakeForgeClient } from "../helpers/forge-routing";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { linkedAccountsRouter } from "@/server/trpc/routers/linked-accounts";
import { directoryRouter } from "@/server/trpc/routers/directory";
import { removeGitlabBot } from "@/server/git/gitlab-bot/lifecycle";
import { projectRepoSelection } from "@/server/engine/repo";
import { putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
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

vi.mock("@/server/runtime/connection", async (original) => {
  const actual = await original<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, {
    runtimeHasCapability: vi.fn(() => false),
  });
});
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
    const [project] = await seed.db
      .select()
      .from(projects)
      .where(eq(projects.id, fixture.projectId));
    if (!project?.repoUrl || !project.forgeRepoId) throw new Error("Missing repository");
    await seed.db
      .update(projects)
      .set({
        forgeAutomation: {
          provider,
          host: new URL(project.repoUrl).host,
          repositoryId: project.forgeRepoId,
          connectionKey:
            provider === "github" ? `pat:${fixture.projectId}` : `gitlab_bot:${botIntegrationId}`,
          runtimeId: fixture.runtimeId,
          implementWorkflowId: fixture.workflowId,
          converseWorkflowId,
          runAsUserId: fixture.userId,
        },
      })
      .where(eq(projects.id, fixture.projectId));
    await seed.db.transaction((tx) =>
      createForgeSeedLoops(provider)(tx, {
        projectId: fixture.projectId,
        createdBy: fixture.userId,
        connection: {
          accountId: fixture.accountId,
          provider,
          connectionKey:
            provider === "github" ? `pat:${fixture.projectId}` : `gitlab_bot:${botIntegrationId}`,
        },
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
    await ingestProjectWebhook(seed.db, {
      ...input,
      payload,
      payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    });
    return must((await seed.db.select().from(integrationInboxDeliveries))[0], "Missing edit");
  }

  async function reconnectStagingProject() {
    const current = must(
      await currentForgeConnection(seed.db, fixture.projectId),
      "Missing connection",
    );
    const saved = must(current.project.forgeAutomation, "Missing activation");
    await connectForgeAutomation(
      seed.db,
      {
        projectId: fixture.projectId,
        connectionKey: current.connectionKey,
        host: current.host,
        repositoryId: must(current.repositoryId, "Missing repository"),
        runtimeId: must(saved.runtimeId, "Missing runtime"),
        implementWorkflowId: saved.implementWorkflowId,
        converseWorkflowId: saved.converseWorkflowId,
        runAsUserId: saved.runAsUserId,
      },
      fixture.userId,
    );
  }

  async function admitLateOriginal() {
    await ingestProjectWebhook(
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
            const [delivery] = await tx
              .select()
              .from(integrationInboxDeliveries)
              .where(eq(integrationInboxDeliveries.id, deliveryId));
            if (!held && delivery?.status === "settled" && delivery.decision === decision) {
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
      const processing = processIntegrationDelivery(first.db, admitted.id);
      const observed = Promise.allSettled([processing]);
      await Promise.race([lookup.wait, processing]);
      try {
        await assertSessionConnectionFree(first);
        await second.db
          .update(projects)
          .set({
            repoUrl: "https://github.com/other/moved",
            forgeRepoId: "999",
            forgeAutomationEpoch: randomUUID(),
          })
          .where(eq(projects.id, fixture.projectId));
        if (reconnectDuringLookup) {
          await second.db
            .update(projects)
            .set({
              repoUrl: fixture.project.repoUrl,
              forgeRepoId: "123",
              forgeAutomationEpoch: randomUUID(),
            })
            .where(eq(projects.id, fixture.projectId));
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
      await seed.db
        .update(projects)
        .set({
          repoUrl: fixture.project.repoUrl,
          forgeRepoId: "123",
          forgeAutomationEpoch: randomUUID(),
        })
        .where(eq(projects.id, fixture.projectId));
      await reconnectStagingProject();
      const original = await admitLateOriginal();
      await processIntegrationDelivery(first.db, original.id);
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
    const processing = processIntegrationDelivery(gate.db, admitted.id);
    const observed = Promise.allSettled([processing]);
    await Promise.race([gate.entered, processing]);
    const changing = second.db
      .update(projects)
      .set({
        repoUrl: "https://github.com/other/moved",
        forgeRepoId: "999",
        forgeAutomationEpoch: randomUUID(),
      })
      .where(eq(projects.id, fixture.projectId))
      .then(() => undefined);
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
    await seed.db
      .update(projects)
      .set({
        repoUrl: fixture.project.repoUrl,
        forgeRepoId: "123",
        forgeAutomationEpoch: randomUUID(),
      })
      .where(eq(projects.id, fixture.projectId));
    await reconnectStagingProject();
    const original = await admitLateOriginal();
    await processIntegrationDelivery(first.db, original.id);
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
    await processIntegrationDelivery(first.db, admitted.id);
    const original = await admitLateOriginal();
    const gate = holdSettlement(first, original.id, "created");
    const processing = processIntegrationDelivery(gate.db, original.id);
    const observed = Promise.allSettled([processing]);
    await Promise.race([gate.entered, processing]);
    const current = must(
      await currentForgeConnection(seed.db, fixture.projectId),
      "Missing connection",
    );
    const saved = must(current.project.forgeAutomation, "Missing activation");
    const reconnecting = connectForgeAutomation(
      second.db,
      {
        projectId: fixture.projectId,
        connectionKey: current.connectionKey,
        host: current.host,
        repositoryId: must(current.repositoryId, "Missing repository"),
        runtimeId: must(saved.runtimeId, "Missing runtime"),
        implementWorkflowId: saved.implementWorkflowId,
        converseWorkflowId: saved.converseWorkflowId,
        runAsUserId: saved.runAsUserId,
      },
      fixture.userId,
    );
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
      },
      coverage: [{ repoId: "123", fullName: "acme/shared", key: "acme/shared" }],
      createdBy: fixture.userId,
    });
    for (const projectId of [fixture.projectId, other.projectId]) {
      await seed.db
        .update(projects)
        .set({ repoUrl, forgeRepoId: "123", forgeAutomation: null })
        .where(eq(projects.id, projectId));
      await seed.db.transaction((tx) =>
        deleteSecrets(tx, "project", projectId, [SECRET_NAMES.gitToken]),
      );
    }
    const choices = await forgeAutomationChoices(seed.db, fixture);
    const current = await currentForgeConnection(seed.db, fixture.projectId);
    if (!current) throw new Error("Missing App authority");
    await connectForgeAutomation(
      seed.db,
      {
        projectId: fixture.projectId,
        connectionKey: current.connectionKey,
        host: current.host,
        repositoryId: "123",
        ...choices,
      },
      fixture.userId,
    );
    const caller = loopRouter.createCaller(context);
    await caller.setConnectionDefaultProject({
      projectId: fixture.projectId,
      provider: "github",
      connectionKey: current.connectionKey,
    });
    const followUp = await caller.create({
      projectId: other.projectId,
      name: "Deployment for B",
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
    const catalogCase =
      mode.includes("default without") ||
      mode.startsWith("single project") ||
      mode.includes("default with");
    const activatedDefault = mode.startsWith("activated default");
    const otherChoices =
      catalogCase || mode === "revoked before materialization"
        ? await forgeAutomationChoices(seed.db, other)
        : null;
    if (mode === "revoked before materialization" || activatedDefault) {
      await connectForgeAutomation(
        seed.db,
        {
          projectId: other.projectId,
          connectionKey: current.connectionKey,
          host: current.host,
          repositoryId: "123",
          ...must(otherChoices, "Missing B choices"),
        },
        other.userId,
      );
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
      expect(activatedDefault ? remaining.filter((loop) => loop.enabled) : remaining).toHaveLength(
        0,
      );
      if (mode === "single project without loops") {
        await seed.db
          .update(projects)
          .set({
            repoUrl: "https://github.com/acme/elsewhere",
            forgeRepoId: "456",
          })
          .where(eq(projects.id, fixture.projectId));
      } else {
        await caller.setConnectionDefaultProject({
          projectId: other.projectId,
          provider: "github",
          connectionKey: current.connectionKey,
        });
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
    const sha = "d".repeat(40);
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
      .select({ delivery: integrationInboxDeliveries })
      .from(integrationInboxDeliveries)
      .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
      .where(eq(integrationInbox.eventType, "github.deployment"));
    expect(deliveries).toHaveLength(1);
    const delivery = must(deliveries[0]?.delivery, "Missing deployment delivery");
    expect(delivery.candidates.some((c) => c.loopId === followUp.id)).toBe(!catalogCase);
    if (catalogCase) expect(delivery.createProjectId).toBe(other.projectId);
    if (preferredCreateId) {
      const createIndex = delivery.candidates.findIndex((c) => c.loopId === preferredCreateId);
      const followUpIndex = delivery.candidates.findIndex((c) => c.loopId === followUp.id);
      expect(createIndex).toBeGreaterThanOrEqual(0);
      expect(createWins ? createIndex < followUpIndex : followUpIndex < createIndex).toBe(true);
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
      const processing = processIntegrationDelivery(first.db, delivery.id);
      void processing.catch(() => undefined);
      try {
        await Promise.race([
          entered.wait,
          processing.then(() => {
            throw new Error("Delivery did not reach destination fence");
          }),
        ]);
        await second.db
          .update(projects)
          .set({ forgeAutomation: null })
          .where(eq(projects.id, other.projectId));
      } finally {
        release.release();
      }
      await processing;
    } else await processIntegrationDelivery(first.db, delivery.id);
    const [settled] = await seed.db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, delivery.id));
    const tasksAfter = await seed.db.select().from(tasks);
    if (createWins) {
      expect(settled).toMatchObject({
        decision: "created",
        destinationProjectId: fixture.projectId,
        selectedLoopId: preferredCreateId,
      });
      expect(settled?.taskId).toBeTruthy();
      expect(tasksAfter).toHaveLength(tasksBefore.length + 1);
      expect(tasksAfter.find((task) => task.id === settled?.taskId)?.projectId).toBe(
        fixture.projectId,
      );
    } else {
      expect(settled).toMatchObject({
        decision: "ignored",
        reason: activatedDefault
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
      expect(event).toMatchObject({ decision: "ignored", reason: settled?.reason });
      if (!activatedDefault)
        expect(loopReasonLabel(must(event?.reason, "Missing Events reason"))).toBe(
          "Forge automation isn't connected for this project. Connect it in Project Settings → Repository & Git.",
        );
    }
    expect(tasksAfter.filter((task) => task.projectId === other.projectId)).toHaveLength(1);
    expect(await seed.db.select().from(taskInputMailbox)).toEqual([]);
    const initialInputs = await seed.db.select().from(pendingAgentInputs);
    expect(initialInputs.map(({ taskId, kind }) => ({ taskId, kind }))).toEqual(
      createWins ? [{ taskId: settled?.taskId, kind: "task_assignment" }] : [],
    );
    expect(
      vi.mocked(sendRuntimeCommand).mock.calls.filter((c) => c[1].type === "SendInput"),
    ).toEqual([]);
    const activation = (
      await seed.db.select().from(projects).where(eq(projects.id, other.projectId))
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
      if (item.status === "pending") await processIntegrationDelivery(db, item.id);
  }
  it.each(["same-delivery", "different-delivery"] as const)(
    "converges concurrent %s webhook copies before routing once",
    async (mode) => {
      const input = issueCommentInput(fixture.project, { deliveryId: "first" });
      const gate = gateBeforeCommit(first, [], "outcome");
      const winning = ingestProjectWebhook(gate.db, input);
      const observed = Promise.allSettled([winning]);
      await Promise.race([gate.entered, winning]);
      const waiting = ingestProjectWebhook(second.db, {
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
      expect(result.inbox).toHaveLength(1);
      expect(result.deliveries).toEqual([
        expect.objectContaining({ status: "settled", decision: "created" }),
      ]);
      expect(result.tasks).toHaveLength(1);
      expect(result.channels).toHaveLength(1);
      expect(result.deliveries).toEqual([
        expect.objectContaining({ status: "settled", decision: "created" }),
      ]);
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
    await seed.db
      .update(projects)
      .set({
        gitProvider: "gitlab",
        repoUrl: "https://gitlab.com/team/app",
      })
      .where(eq(projects.id, fixture.projectId));
    const [project] = await seed.db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, fixture.projectId));
    fixture.project = must(project, "GitLab project missing");
    await seed.db.insert(credentialAccounts).values({
      id: ulid(),
      providerId: "gitlab",
      accountId: "77",
      userId: fixture.userId,
    });
    botIntegrationId = await seedGitlabBot(seed.db, {
      accountId: fixture.accountId,
      host: "gitlab.com",
      memberships: [{ kind: "group", path: "team", accessLevel: 30 }],
    });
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
      if (kind === "pat-remove")
        return () =>
          db.transaction((tx) =>
            deleteSecrets(tx, "project", fixture.projectId, [SECRET_NAMES.gitToken]),
          );
      const replacement = await sealTestSecret(
        seed.db,
        fixture.accountId,
        "rotated-token",
        gitTokenBinding(fixture.project.repoUrl ?? ""),
      );
      return () =>
        db.transaction((tx) =>
          putSealedSecret(tx, {
            accountId: fixture.accountId,
            scope: "project",
            scopeId: fixture.projectId,
            name: SECRET_NAMES.gitToken,
            ...replacement,
          }),
        );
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
    "%s locks the project before changing the secret",
    async (kind) => {
      const write = await revoker(kind);
      await first.query("BEGIN");
      await first.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [
        fixture.projectId,
      ]);
      const writing = write();
      try {
        expect(await env.waitUntilBlocked(second)).toContain(first.pid);
        // A secret-first writer would hold a conflicting lock while it waits.
        await seed.query(
          "SELECT id FROM secrets WHERE scope = 'project' AND scope_id = $1 FOR SHARE NOWAIT",
          [fixture.projectId],
        );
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
      await ingestProjectWebhook(seed.db, input());
      await drain();
    }
    const event = input(existing ? 101 : 100);
    await ingestProjectWebhook(seed.db, event);
    return (await seed.db.select().from(integrationInboxDeliveries)).find(
      (item) => item.status === "pending",
    );
  }
  it.each(targets)(
    "revalidates $kind after prepared writer evidence waits for mutation commit; continuation=$existing",
    async ({ kind, existing }) => {
      const gate = gateBeforeCommit(second);
      const remove = await revoker(kind, gate.db);
      const delivery = await admitTarget(existing);
      if (!delivery) throw new Error("missing admitted delivery");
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
      const running = processIntegrationDelivery(first.db, delivery.id);
      const observed = Promise.allSettled([running]);
      await Promise.race([prepared.wait, running]);
      const deleting = remove();
      const deleted = Promise.allSettled([deleting]);
      await Promise.race([gate.entered, deleting]);
      resume.release();
      try {
        expect(await env.waitUntilBlocked(first, { operation: running })).toContain(second.pid);
      } finally {
        gate.release();
      }
      expect((await deleted)[0].status).toBe("fulfilled");
      expect((await observed)[0].status).toBe("fulfilled");
      expect((await state()).tasks).toHaveLength(existing ? 1 : 0);
      expect((await state()).mailbox).toHaveLength(0);
      const [settled] = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, delivery.id));
      expect(settled?.decision).not.toBe("created");
      expect(settled?.decision).not.toBe("followup");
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
    await ingestProjectWebhook(seed.db, one);
    await ingestProjectWebhook(seed.db, two);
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
    const attaching = processIntegrationDelivery(
      first.db,
      must(deliveries[0], "first delivery missing").id,
    );
    const observed = Promise.allSettled([attaching]);
    await env.waitUntilBlocked(first, { operation: attaching });
    const competing = processIntegrationDelivery(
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
    const { connectForgeAutomation, currentForgeConnection } =
      await import("@/server/integrations/forge/automation");
    const unconfigured = await seedCommentCommandProject(seed.db, {
      accountId: fixture.accountId,
      userId: fixture.userId,
    });
    const choices = await Promise.all([
      forgeAutomationChoices(seed.db, unconfigured),
      forgeAutomationChoices(seed.db, unconfigured),
    ]);
    const current = await currentForgeConnection(seed.db, unconfigured.projectId);
    if (!current?.repositoryId) throw new Error("Missing Connect authority");
    const inputs = choices.map((choice) => ({
      projectId: unconfigured.projectId,
      ...choice,
      connectionKey: current.connectionKey,
      host: current.host,
      repositoryId: current.repositoryId ?? "",
    }));
    // A holds the project while it waits on the keeper's workflow row. A rival
    // Connect must queue at the project, not be admitted FOR SHARE: two holders
    // that each UPDATE the project row afterwards deadlock.
    const keeper = await env.session("first Connect workflow keeper");
    const beforeDeadlocks = await deadlockCount(env, [first, second]);
    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM workflows WHERE id = $1 FOR UPDATE", [
      must(inputs[0], "First Connect input missing").implementWorkflowId,
    ]);
    const connectingA = connectForgeAutomation(
      first.db,
      must(inputs[0], "First Connect input missing"),
      fixture.userId,
    );
    const observedA = Promise.allSettled([connectingA]);
    let observedB: Promise<PromiseSettledResult<{ configured: true }>[]> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: connectingA })).toContain(keeper.pid);
      const connectingB = connectForgeAutomation(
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
    expect(String(rival.reason)).toContain("Automation is already configured");
    expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
    const winning = must(inputs[0], "Winning Connect input missing");
    const [saved] = await seed.db
      .select()
      .from(projects)
      .where(eq(projects.id, unconfigured.projectId));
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
      const { connectForgeAutomation, currentForgeConnection } =
        await import("@/server/integrations/forge/automation");
      const choices = await forgeAutomationChoices(seed.db, fixture);
      await seed.db
        .update(projects)
        .set({ forgeAutomation: null })
        .where(eq(projects.id, fixture.projectId));
      const current = await currentForgeConnection(seed.db, fixture.projectId);
      if (!current?.repositoryId) throw new Error("Missing Connect authority");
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
            .update(projects)
            .set({ repoUrl: "https://github.com/o/rebound", forgeRepoId: "124" })
            .where(eq(projects.id, fixture.projectId));
        held.release();
        await release.wait;
      });
      await held.wait;
      const connecting = connectForgeAutomation(
        first.db,
        {
          projectId: fixture.projectId,
          ...choices,
          connectionKey: current.connectionKey,
          host: current.host,
          repositoryId: current.repositoryId,
        },
        fixture.userId,
      );
      const observed = Promise.allSettled([connecting]);
      try {
        expect(await env.waitUntilBlocked(first, { operation: connecting })).toContain(second.pid);
      } finally {
        release.release();
      }
      await writer;
      expect((await observed)[0].status).toBe("rejected");
      expect(
        (await seed.db.select().from(projects).where(eq(projects.id, fixture.projectId)))[0]
          ?.forgeAutomation,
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
