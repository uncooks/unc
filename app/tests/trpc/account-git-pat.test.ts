import { recoverHookJournals, createRemoteHookCleanup } from "@/server/git/remote-hook-cleanup";
import { remoteHookDelivery } from "@/server/git/remote-hook-delivery";
import { remoteHookDispatch } from "@/server/git/remote-hook-dispatch";
import * as userSignals from "@/server/engine/user-signals";
import { projectRemotesRouter } from "@/server/trpc/routers/project-remotes";
import { remoteSurfaces } from "@/server/trpc/routers/remote-cutover";
import { onboardingDraftSchema } from "@/lib/onboarding";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { createTRPCClient, httpLink } from "@trpc/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import { gitTokenBinding, runtimeEnvBinding } from "@/lib/sealed-secret";
import { getAuth } from "@/server/auth/auth";
import { gitPatConfigSchema } from "@/server/db/json-types";
import {
  accountIntegrationProjects,
  accountIntegrations,
  integrationChangeEvents,
  members,
  projects,
  projectGitRemotes,
  tasks,
  onboardingProgress,
  projectWebhookReconciles,
  remoteHookReconciles,
  projectWebhookRegistrations,
  projectHookCleanups,
  secrets,
} from "@/server/db/schema";
import { resolveTargetConnection } from "@/server/git/connection";
import { readEligibleAccountPats } from "@/server/git/pat-eligibility";
import { insertVerifiedPat, prepareVerifiedPat } from "@/server/git/pat-lifecycle";
import { verifiedPatCoverage } from "@/server/git/pat-storage";
import { insertProjectRemote } from "@/server/git/project-remotes";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { getEnvelopeWithIdentity, putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import * as commands from "@/server/runtime/commands";
import {
  registerStubRuntimeSocket,
  sendCommandWithAck,
  sendCommandWithAckLocal,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { type providerOpResultSchemas } from "@/server/runtime/protocol";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter, type AppRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import {
  acceptRuntimeCommand,
  checkedSpyOn,
  wireEnvelopeOf,
} from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { sealTestSecret, seedAccount } from "../helpers/secrets";
import type { z } from "zod";

type Verification = Extract<
  z.infer<typeof providerOpResultSchemas.verifyGitPatRepository>,
  { ok: true }
>["value"];
type Denial = Exclude<Extract<Verification, { denied: string }>["denied"], "membership_expired">;
type Proof = Exclude<Verification, { denied: string }>;
type Provider = Proof["gitProvider"];

const owner = { userId: "81", login: "forge-owner", email: "private-owner@example.test" };
const origin = "https://github.com";
const gitlabOrigin = "https://gitlab.example.test:8443";
const alpha = `${origin}/team/alpha`;
const beta = `${origin}/team/beta`;
const gamma = `${origin}/team/gamma`;
const nested = `${gitlabOrigin}/Team/Subgroup/Alpha`;
const firstToken = "synthetic-private-account-token-1111";
const secondToken = "synthetic-private-account-token-2222";
const p1 = "granted";
const p2 = "ungranted";
const p3 = "closing";
const p4 = "foreign-project";
const foreignAccountId = "foreign-account";

function proof(repoUrl: string, repoId: string, gitProvider: Provider = "github"): Proof {
  return { repoUrl, repoId, gitProvider, owner, expiresAt: null, membershipExpiresAt: null };
}

function slot(integrationId: string) {
  return { scope: "account" as const, scopeId: integrationId, name: SECRET_NAMES.gitPatToken };
}

function expectNoEnvelope(value: object, envelope: { enc: string; ct: string; kid: string }) {
  const serialized = JSON.stringify(value);
  for (const hidden of [envelope.enc, envelope.ct, envelope.kid, firstToken, secondToken]) {
    expect(serialized).not.toContain(hidden);
  }
  expect(serialized).not.toMatch(/"(envelope|ciphertext|bindTarget|verifiedSecret|userId)"/);
}

describe("account Git PAT administration", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let ctx: Awaited<ReturnType<typeof createTRPCContext>>;
  let caller: ReturnType<typeof appRouter.createCaller>;
  let accountId: string;
  let actorUserId: string;
  let send: Mock<typeof commands.sendRuntimeCommand>;
  let probeId: string | undefined;
  let evidence: Map<string, Verification>;

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    const signed = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "admin@example.test",
      password: "password12345",
      handle: "pat-admin",
      organizationHandle: "pat-org",
    });
    accountId = signed.organizationId;
    actorUserId = signed.userId;
    ctx = await createTRPCContext(signed.headers);
    caller = appRouter.createCaller(ctx);
    probeId = undefined;
    evidence = new Map([
      [alpha, proof(alpha, "42")],
      [beta, proof(beta, "43")],
      [gamma, proof(gamma, "44")],
      [nested, proof(nested, "45", "gitlab")],
    ]);
    send = checkedSpyOn(commands, "sendRuntimeCommand");
    send.mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type === "ProviderOp" && command.op.type === "checkBranch") {
        const exists =
          command.op.branch ===
          (command.op.expectedRepositoryId === "42" ? "only/on-a" : "stable/v2");
        return {
          ...(await acceptRuntimeCommand(...args)),
          result: { ok: true, value: { exists } },
        };
      }
      if (command.type === "ProviderOp" && command.op.type === "probe") {
        const reply = evidence.get(command.repoUrl);
        return {
          ...(await acceptRuntimeCommand(...args)),
          result: {
            ok: true,
            value: {
              gitProvider: command.provider,
              defaultBranch: "main",
              repoId: probeId ?? (reply && "repoId" in reply ? reply.repoId : "42"),
            },
          },
        };
      }
      if (command.type !== "ProviderOp" || command.op.type !== "verifyGitPatRepository") {
        throw new Error(`Unexpected runtime command: ${command.type}`);
      }
      const result = evidence.get(command.repoUrl);
      if (!result) throw new Error("Missing verification fixture");
      expect(command.token).toMatchObject({ v: 2, bind: gitTokenBinding(command.repoUrl) });
      return { ...(await acceptRuntimeCommand(...args)), result: { ok: true, value: result } };
    });
  });

  afterEach(async () => {
    send.mockRestore();
    vi.unstubAllEnvs();
    resetRuntimeConnectionsForTests();
    await destroyTestDatabase(pglite);
  });

  async function connect(org = accountId) {
    const { runtimeId } = await createTestRuntime(db, { accountId: org });
    const session = registerStubRuntimeSocket(runtimeId, []);
    await connectTestRuntime(db, runtimeId, { session });
    return runtimeId;
  }

  async function token(value = firstToken, target = origin) {
    return sealTestSecret(db, accountId, value, gitTokenBinding(target));
  }

  async function input(repoUrls = [alpha], gitProvider: Provider = "github") {
    return {
      accountId,
      repoUrls,
      gitProvider,
      token: await token(firstToken, gitProvider === "github" ? origin : gitlabOrigin),
    };
  }

  function detail(integrationId: string) {
    return caller.accountGitPat.get({ accountId, integrationId });
  }

  async function baseline(integrationId: string) {
    const { lifecycleRevision, accessRevision } = await detail(integrationId);
    return { accountId, integrationId, lifecycleRevision, accessRevision };
  }

  function rows() {
    return db.select().from(accountIntegrations).where(eq(accountIntegrations.provider, "git_pat"));
  }

  function slots() {
    return db.select().from(secrets).where(eq(secrets.name, SECRET_NAMES.gitPatToken));
  }

  function grants(integrationId: string) {
    return db
      .select({ projectId: accountIntegrationProjects.projectId })
      .from(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.accountIntegrationId, integrationId))
      .orderBy(accountIntegrationProjects.projectId);
  }

  function assertEmpty() {
    return Promise.all([
      expect(rows()).resolves.toEqual([]),
      expect(slots()).resolves.toEqual([]),
      expect(db.select().from(accountIntegrationProjects)).resolves.toEqual([]),
    ]);
  }

  function eligible(projectId: string | null, forgeRepoId = "42", expectedOrigin = origin) {
    return readEligibleAccountPats(db, {
      accountId,
      projectId,
      provider: "github",
      origin: expectedOrigin,
      forgeRepoId,
    });
  }

  async function seedProject(id: string, org = accountId, slug = id) {
    await db.insert(projects).values({ id, slug, accountId: org });
  }

  function attach(projectId: string, forgeRepoId: string, repoUrl = alpha, org = accountId) {
    return db.transaction((tx) =>
      insertProjectRemote(tx, {
        accountId: org,
        projectId,
        gitProvider: "github",
        origin,
        repoUrl,
        forgeRepoId,
        defaultBranch: "main",
        state: "attached",
      }),
    );
  }

  async function otherActor(inOrg = false) {
    const user = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "viewer@example.test",
      password: "password12345",
      handle: "viewer",
      organizationHandle: "viewer-org",
    });
    if (inOrg) {
      await db.insert(members).values({
        id: "ordinary-member",
        organizationId: accountId,
        userId: user.userId,
        role: "member",
        createdAt: new Date(),
      });
    }
    return {
      caller: appRouter.createCaller(await createTRPCContext(user.headers)),
      remotes: projectRemotesRouter.createCaller(await createTRPCContext(user.headers)),
      organizationId: user.organizationId,
    };
  }

  it("signals only projects losing PAT access after grant changes and removal", async () => {
    await connect();
    await seedProject(p1);
    await seedProject(p2);
    const api = caller.accountGitPat;
    const { integrationId } = await api.create({
      ...(await input()),
      access: { mode: "all_projects" },
    });
    const signal = vi.spyOn(userSignals, "publishProjectChanged");
    const select = async (...projectIds: string[]) =>
      api.setAccess({
        ...(await baseline(integrationId)),
        access: { mode: "selected_projects", projectIds },
      });
    try {
      await select(p1);
      expect(signal.mock.calls.map(([, id]) => id)).toEqual([p2]);
      signal.mockClear();
      await select(p1);
      await select(p1, p2);
      expect(signal).not.toHaveBeenCalled();
      await select(p2);
      expect(signal.mock.calls.map(([, id]) => id)).toEqual([p1]);
      signal.mockClear();
      await api.remove(await baseline(integrationId));
      expect(signal.mock.calls.map(([, id]) => id)).toEqual([p2]);
    } finally {
      signal.mockRestore();
    }
  });

  it("uses only All on ordinary create, rejects credential fields and projects safe pinned defaults", async () => {
    const api = projectRemotesRouter.createCaller(ctx);
    const target = { accountId, repoUrl: alpha };
    const request = { accountId, slug: "example" };
    const withToken = { ...request, gitToken: await token() };
    const withChoice = { ...target, connection: { kind: "pat" } };
    await expect(api.createForAccount(withToken)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(api.probe(withChoice)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(api.probe(target)).rejects.toThrow(/Integrations/);
    await connect();
    const pat = await input();
    const { integrationId } = await caller.accountGitPat.create(pat);
    await expect(api.probe(target)).rejects.toThrow(/Integrations/);
    await caller.accountGitPat.setAccess({
      ...(await baseline(integrationId)),
      access: { mode: "all_projects" },
    });
    expect(await api.coverage(target)).toMatchObject({ ready: true, kind: "pat", integrationId });
    const preview = await api.probe(target);
    const created = await api.createForAccount({ ...request, preview });
    const view = await api.get({ accountId, projectId: created.id });
    expect(view.remotes).toMatchObject([
      {
        name: "origin",
        isDefault: true,
        forgeRepoId: "42",
        connection: { integrationId, ready: true },
      },
    ]);
    expectNoEnvelope(view, pat.token.envelope);
    expect(await api.list({ accountId })).toContainEqual(view);
    const seeded = await db.select().from(tasks).where(eq(tasks.projectId, created.id));
    expect(seeded.length).toBeGreaterThan(0);
    expect(
      seeded.every((t) => t.remoteId === view.defaultRemoteId && t.baseBranch === "main"),
    ).toBe(true);
    await caller.accountGitPat.create({ ...(await input()), access: { mode: "all_projects" } });
    await expect(api.probe(target)).rejects.toThrow(/More than one integration.*integrations/i);
    await expect(api.createForAccount({ ...request, slug: "tied", preview })).rejects.toThrow(
      /More than one/,
    );
    expect(await api.list({ accountId })).toHaveLength(1);
  });

  it("rejects a preview moved across GitLab origins even with identical immutable IDs", async () => {
    await connect();
    const api = projectRemotesRouter.createCaller(ctx);
    const second = "https://another.gitlab.test/Team/Subgroup/Alpha";
    evidence.set(second, proof(second, "45", "gitlab"));
    for (const repo of [nested, second]) {
      await caller.accountGitPat.create({
        accountId,
        gitProvider: "gitlab",
        repoUrls: [repo],
        token: await token(firstToken, repo),
        access: { mode: "all_projects" },
      });
    }
    const preview = await api.probe({ accountId, repoUrl: nested });
    const other = await api.probe({ accountId, repoUrl: second });
    expect(other.forgeRepoId).toBe(preview.forgeRepoId);
    await expect(
      api.createForAccount({ accountId, slug: "stale", preview: { ...preview, repoUrl: second } }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await api.list({ accountId })).toEqual([]);
  });

  it("permits no Git without a runtime, consumes skip once and leaves seeds unpinned", async () => {
    const api = projectRemotesRouter.createCaller(ctx);
    await api.createForAccount({ accountId, slug: "notes" });
    await db.insert(onboardingProgress).values({
      userId: actorUserId,
      accountId,
      step: "project",
      revision: 4,
      draft: onboardingDraftSchema.parse({ connectRepository: false }),
    });
    const request = { accountId, slug: "skip", revision: 4 };
    await expect(api.createOnboarding({ ...request, gitToken: await token() })).rejects.toThrow();
    await api.createOnboarding(request);
    await expect(api.createOnboarding({ ...request, slug: "duplicate" })).rejects.toThrow();
    expect((await db.select().from(onboardingProgress))[0]?.completedAt).toBeTruthy();
    expect((await api.list({ accountId })).map((v) => v.defaultRemoteId)).toEqual([null, null]);
    const seeded = await db.select().from(tasks);
    expect(seeded.length).toBeGreaterThan(0);
    expect(seeded.every((t) => t.remoteId === null)).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it("honors flushed Skip → Back draft, distinguishes runtime and PAT failures, and binds both verifications to preview", async () => {
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    const api = projectRemotesRouter.createCaller(ctx);
    const gitToken = await token();
    const draft = onboardingDraftSchema.parse({
      source: "pat",
      repoUrl: alpha,
      connectRepository: false,
    });
    await db.insert(onboardingProgress).values({
      userId: actorUserId,
      accountId,
      step: "git",
      revision: 6,
      draft,
      sources: { github: false, gitlab: false, pat: true },
    });
    const git = { accountId, gitToken, step: "git" as const, repoUrl: alpha, revision: 6 };
    await expect(api.probeOnboarding({ ...git, revision: 5 })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(api.probeOnboarding(git)).rejects.toMatchObject({
      message: "repository_runtime_required",
    });
    await connect();
    evidence.set(alpha, { denied: "write_denied" });
    await expect(api.probeOnboarding(git)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "write_denied",
    });
    evidence.set(alpha, proof(alpha, "42"));
    const chosen = await api.probeOnboarding(git);
    await db
      .update(onboardingProgress)
      .set({ step: "project", revision: 7, draft: { ...draft, connectRepository: true } });
    const preview = await api.probeOnboarding({ ...git, revision: 7, step: "project" });
    expect(preview).toEqual(chosen);
    const save = { accountId, revision: 7, slug: "first", gitToken, preview };
    send.mockClear();
    await expect(
      api.createOnboarding({ ...save, preview: { ...preview, repoUrl: beta, forgeRepoId: "43" } }),
    ).rejects.toThrow();
    await expect(
      api.probeOnboarding({ ...git, revision: 7, step: "project", repoUrl: beta }),
    ).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    evidence.set(alpha, proof(alpha, "99"));
    await expect(api.createOnboarding(save)).rejects.toThrow();
    probeId = "42";
    await expect(api.createOnboarding(save)).rejects.toThrow("git_pat_changed");
    await assertEmpty();
    expect(await api.list({ accountId })).toEqual([]);
    expect((await db.select().from(onboardingProgress))[0]).toMatchObject({
      revision: 7,
      completedAt: null,
    });
    evidence.set(alpha, proof(alpha, "42"));
    await db.execute(
      sql`alter table account_integration_projects add constraint block_grant check(false)`,
    );
    await expect(api.createOnboarding(save)).rejects.toThrow();
    await db.execute(sql`alter table account_integration_projects drop constraint block_grant`);
    await assertEmpty();
    expect(await api.list({ accountId })).toEqual([]);
    expect((await db.select().from(onboardingProgress))[0]).toMatchObject({
      revision: 7,
      completedAt: null,
    });
    expect(await db.select().from(remoteHookReconciles)).toEqual([]);
    const created = await api.createOnboarding(save);
    expect(await db.select().from(remoteHookReconciles)).toMatchObject([
      { projectId: created.id, demandGeneration: 1 },
    ]);
    const [integration] = await rows();
    expect(integration).toMatchObject({
      accessMode: "selected_projects",
      coverage: [{ repoUrl: alpha, forgeRepoId: "42" }],
    });
    expect(await grants(integration?.id ?? "")).toEqual([{ projectId: created.id }]);
    expect((await db.select().from(onboardingProgress))[0]?.completedAt).toBeTruthy();
    expect((await db.select().from(secrets)).filter((s) => s.scope === "project")).toEqual([]);
    expectNoEnvelope(await api.list({ accountId }), gitToken.envelope);
    await expect(api.createOnboarding(save)).rejects.toThrow();
  });

  it("isolates pending compensation, known cleanup and GitHub registration placeholders", async () => {
    await seedProject(p1);
    await seedProject(p2);
    const a = await attach(p1, "42"),
      b = await attach(p2, "42");
    const api = projectRemotesRouter.createCaller(ctx);
    const ref = { accountId, projectId: p1, remoteId: a.id };
    const id = crypto.randomUUID();
    const generation = crypto.randomUUID();
    const base = {
      ...ref,
      remoteProjectId: p1,
      id,
      repoUrl: alpha,
      provider: "github" as const,
      hookId: "known",
      forgeRepoId: "42",
      callbackUrl: "https://unc.test/api/webhooks/private-callback",
      credentialWitness: {
        kind: "git_pat" as const,
        integrationId: "exact-registrar",
        accessRevision: 1,
        lifecycleRevision: 1,
        slot: { secretId: "private-slot", updatedAt: new Date().toISOString(), kid: "private-key" },
      },
    };
    await db.insert(projectHookCleanups).values(base);
    expect((await api.hookStatus(ref)).registrationPending).toBe(true);
    expect(
      (await api.hookStatus({ accountId, projectId: p2, remoteId: b.id })).registrationPending,
    ).toBe(false);
    await db.update(projectHookCleanups).set({ installedGeneration: crypto.randomUUID() });
    expect((await api.hookStatus(ref)).registrationPending).toBe(false);
    await db
      .update(projectHookCleanups)
      .set({ installedGeneration: null, completedAt: new Date(), outcome: "deleted" });
    expect((await api.hookStatus(ref)).registrationPending).toBe(false);
    await db.delete(projectHookCleanups);
    await db.insert(projectHookCleanups).values({
      ...base,
      registrationId: id,
      hookId: id,
      manualBlock: { generation, code: "registration_unconfirmed" },
    });
    const { recovery, version } = await api.hookStatus(ref);
    expect(recovery).toMatchObject({
      hookId: null,
      marker: null,
      integrationId: "exact-registrar",
    });
    const request = {
      ...ref,
      version,
      owner: { kind: "cleanup" as const, cleanupId: id },
      generation,
      evidence: "admin note",
    };
    const before = await db.select().from(projectHookCleanups);
    await expect(api.acknowledgeHook(request)).rejects.toThrow();
    expect(await db.select().from(projectHookCleanups)).toEqual(before);
    expect(await db.select().from(remoteHookReconciles)).toEqual([]);
    await db.update(projectHookCleanups).set({ registrationId: null, hookId: "known" });
    const until = new Date("2099-01-02T03:04:05.000Z");
    await db.update(projectHookCleanups).set({
      manualBlock: { generation, code: "callback_changed" },
      providerDispatchLeaseUntil: until,
    });
    expect((await api.hookStatus(ref)).recovery).toMatchObject({
      hookId: "known",
      canRetry: false,
      canAcknowledge: false,
      notBefore: until,
    });
    await expect(api.acknowledgeHook(request)).rejects.toThrow();
    await db.update(projectHookCleanups).set({ providerDispatchLeaseUntil: new Date(1) });
    expect((await api.hookStatus(ref)).recovery).toMatchObject({
      canRetry: false,
      canAcknowledge: true,
      notBefore: null,
    });
    expect((await api.hookStatus(ref)).recovery?.hookId).toBe("known");
    expect(await api.acknowledgeHook(request)).toEqual({ resolved: true });
  });

  it.each([null, "9821"])(
    "requires operator proof only for unknown GitHub creates: %s",
    async (webhookId) => {
      await seedProject(p1);
      const remote = await attach(p1, "42");
      const api = projectRemotesRouter.createCaller(ctx);
      const viewer = (await otherActor(true)).remotes;
      const ref = { accountId, projectId: p1, remoteId: remote.id };
      const id = crypto.randomUUID();
      const generation = crypto.randomUUID();
      await db.insert(projectWebhookRegistrations).values({
        id,
        projectId: p1,
        remoteId: remote.id,
        provider: "github",
        repoUrl: alpha,
        forgeRepoId: "42",
        state: "unknown",
        webhookId,
        credentialWitness: {
          kind: "git_pat",
          integrationId: "original-pat",
          lifecycleRevision: 0,
          accessRevision: 0,
          slot: {
            secretId: "private-slot",
            updatedAt: new Date().toISOString(),
            kid: "private-key",
          },
        },
        callbackUrl: "https://unc.test/api/webhooks/private-callback",
        manualBlock: { generation, code: "registration_unconfirmed" },
      });
      const status = await api.hookStatus(ref);
      expect(status.recovery).toMatchObject({
        integrationId: "original-pat",
        repositoryId: "42",
        hookId: webhookId,
        marker: null,
      });
      expect(JSON.stringify(status)).not.toContain("private-");
      expect(await viewer.hookStatus(ref)).toMatchObject({
        manualBlock: null,
        recovery: null,
        canManage: false,
        canRegister: false,
      });
      const owner = { kind: "registration" as const, attemptId: id };
      const request = { ...ref, owner, version: status.version, generation, evidence: "verified" };
      const snapshot = async () =>
        Promise.all([
          db.select().from(projectWebhookRegistrations),
          db.select().from(remoteHookReconciles),
          db.select().from(projectGitRemotes),
        ]);
      const before = await snapshot();
      await expect(viewer.acknowledgeHook(request)).rejects.toThrow();
      await expect(
        api.acknowledgeHook({ ...request, generation: crypto.randomUUID() }),
      ).rejects.toThrow();
      if (!webhookId) await expect(api.acknowledgeHook(request)).rejects.toThrow();
      expect(await snapshot()).toEqual(before);
      if (webhookId) await api.acknowledgeHook(request);
      else {
        const { registration } = await import("@/server/git/remote-lifecycle");
        const verified = {
          ...ref,
          ...owner,
          actorUserId,
          generation,
          evidence: "provider audit 421: original-pat creation rejected before creation",
        };
        expect(
          await registration.acknowledgeManualResolution(db, {
            ...verified,
            generation: crypto.randomUUID(),
          }),
        ).toBe(false);
        expect(await registration.acknowledgeManualResolution(db, verified)).toBe(true);
      }
      expect(await db.select().from(projectWebhookRegistrations)).toMatchObject([
        { state: "retired", manualResolution: { generation, actorUserId } },
      ]);
      expect(await db.select().from(remoteHookReconciles)).toMatchObject([
        { remoteId: remote.id, demandGeneration: 1 },
      ]);
    },
  );

  it.each(["tie", "missing", "unsent"])(
    "recovers an idle GitLab registration journal after restart: %s",
    async (mode) => {
      await connect();
      const api = projectRemotesRouter.createCaller(ctx);
      const pat = {
        ...(await input([nested], "gitlab")),
        access: { mode: "all_projects" as const },
      };
      await caller.accountGitPat.create(pat);
      const preview = await api.probe({ accountId, repoUrl: nested });
      const projectId = p1;
      await seedProject(projectId);
      await api.add({
        accountId,
        projectId,
        preview,
        version: (await api.get({ accountId, projectId })).version,
      });
      const view = await api.get({ accountId, projectId });
      const remoteId = view.defaultRemoteId ?? "";
      const ref = { accountId, projectId, remoteId };
      const { credentialWitness, target } = await remoteHookDispatch.prepare(db, ref);
      await db.update(remoteHookReconciles).set({ dueAt: null });
      const id = crypto.randomUUID();
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
      const entered = Promise.withResolvers<boolean>();
      const interrupted = Promise.withResolvers<never>();
      const dispatch = vi
        .spyOn(remoteHookDispatch, "send")
        .mockImplementationOnce(async (_db, command) => {
          if (
            command.fence.kind !== "registration" ||
            command.fence.settings?.version !== view.version
          )
            throw new Error("Missing browser authority");
          await db
            .update(projectWebhookRegistrations)
            .set({
              providerDispatchStartedAt: new Date(2),
              providerDispatchLeaseUntil: new Date(3),
            })
            .where(eq(projectWebhookRegistrations.id, command.fence.attemptId));
          entered.resolve(true);
          return interrupted.promise;
        });
      const sending =
        mode === "unsent"
          ? null
          : api.registerHook({ ...ref, version: view.version }).catch(() => null);
      if (sending)
        await Promise.race([
          entered.promise,
          sending.then(() => {
            throw new Error("Dispatch expected");
          }),
        ]);
      else
        await db.insert(projectWebhookRegistrations).values({
          id,
          projectId,
          remoteId,
          provider: "gitlab",
          repoUrl: nested,
          forgeRepoId: target.forgeRepoId,
          state: "creating",
          credentialWitness,
          callbackUrl: "https://unc.test/api/webhooks/" + projectId + "/" + remoteId,
          createdAt: new Date(1),
        });
      const [journal] = await db.select().from(projectWebhookRegistrations);
      expect(await api.hookStatus(ref)).toMatchObject({
        registrationPending: true,
        canRegister: false,
      });
      if (mode === "missing")
        await db
          .update(accountIntegrations)
          .set({ disabledAt: new Date(), disabledReason: "revoked" });
      if (mode === "tie")
        await caller.accountGitPat.create({
          ...pat,
          token: await token("second-token", gitlabOrigin),
        });
      expect(await recoverHookJournals(db, 1)).toBe(true);
      expect(await recoverHookJournals(db, 1)).toBe(false);
      if (mode === "missing") {
        const { manualBlock } = await api.hookStatus(ref);
        if (!manualBlock) throw new Error("Missing manual recovery");
        const retry = {
          ...ref,
          owner: manualBlock.owner,
          generation: manualBlock.generation,
          version: view.version,
        };
        await expect(api.retryHook(retry)).rejects.toThrow();
        expect((await api.remove({ ...ref, version: view.version })).retirement?.kind).toBe(
          "manual",
        );
        await db
          .update(accountIntegrations)
          .set({ disabledAt: null, disabledReason: null, accessRevision: 2 });
        const { version } = await api.hookStatus(ref);
        await api.retryHook({ ...retry, version });
        await expect(api.retryHook({ ...retry, version })).rejects.toThrow();
      }
      dispatch.mockRestore();
      if (sending) {
        interrupted.reject(new Error("lost acknowledgement"));
        await sending;
      }
      const work = await db.select().from(projectHookCleanups);
      if (mode === "unsent") expect(work).toEqual([]);
      else
        expect(work).toMatchObject([
          {
            registrationId: journal?.id,
            credentialWitness: { integrationId: credentialWitness.integrationId },
          },
        ]);
      if (mode === "tie")
        expect(await api.hookStatus(ref)).toMatchObject({
          registrationPending: true,
          canRegister: false,
          manualBlock: null,
        });
      if (mode === "unsent")
        expect(await api.hookStatus(ref)).toMatchObject({ registrationPending: false });
      if (mode === "tie") await expect(remoteHookDispatch.prepare(db, ref)).rejects.toThrow();
      if (mode === "missing") {
        const generation = crypto.randomUUID();
        const claimUntil = new Date("2099-01-02T03:04:05.000Z");
        const leaseUntil = new Date("2099-01-02T03:04:06.000Z");
        const { version } = await api.hookStatus(ref);
        const request = {
          ...ref,
          version,
          generation,
          owner: { kind: "cleanup" as const, cleanupId: work[0]?.id ?? "" },
        };
        await db.update(projectHookCleanups).set({
          manualBlock: { generation, code: "credential_unavailable" },
          claimToken: crypto.randomUUID(),
          claimUntil,
          providerDispatchLeaseUntil: leaseUntil,
        });
        const preflight = async () => (await api.removalPreflight({ ...ref, version })).retirement;
        const blocked = { canRetry: false, canAcknowledge: false, notBefore: leaseUntil };
        expect(await preflight()).toMatchObject({
          kind: "manual",
          owner: request.owner,
          recovery: blocked,
        });
        expect((await api.hookStatus(ref)).recovery).toMatchObject(blocked);
        await expect(api.retryHook(request)).rejects.toThrow();
        await expect(api.acknowledgeHook({ ...request, evidence: "Too early" })).rejects.toThrow();
        await db.update(projectHookCleanups).set({ providerDispatchLeaseUntil: new Date(1) });
        expect(await preflight()).toMatchObject({
          recovery: { ...blocked, notBefore: claimUntil },
        });
        await db.update(projectHookCleanups).set({ claimUntil: new Date(1) });
        expect(await preflight()).toMatchObject({
          recovery: { canRetry: true, canAcknowledge: true, notBefore: null },
        });
        await expect(api.retryHook(request)).resolves.toEqual({ queued: true });
        const { createRemoteAutomation } = await import("@/server/git/remote-automation");
        const { jobs } = createRemoteAutomation(db, {
          pending: () => Promise.resolve(false),
          claim: () => Promise.resolve(null),
          reconcile: () => Promise.resolve(null),
          settle: () => Promise.resolve({ kind: "settled" as const }),
          settled: () => Promise.resolve(true),
        });
        using resumed = vi
          .spyOn(remoteHookDispatch, "send")
          .mockResolvedValueOnce({ id: "27" })
          .mockResolvedValueOnce(null);
        for (const type of ["findWebhookRegistration", "deleteWebhook"]) {
          const [claim] = await jobs.cleanup.claim(db, { limit: 1 });
          if (!claim) throw new Error("Missing resumed cleanup");
          await jobs.cleanup.complete(claim, await jobs.cleanup.run(claim));
          expect(resumed.mock.lastCall?.[1].operation).toMatchObject({
            type,
            ...(type === "deleteWebhook" ? { webhookId: "27" } : { registrationId: journal?.id }),
          });
        }
        expect(
          (await api.remove({ ...ref, version: (await api.get({ accountId, projectId })).version }))
            .retirement?.kind,
        ).toBe("settled");
        expect((await api.get({ accountId, projectId })).remotes).toEqual([]);
        expect(await jobs.reconcile.claim(db, { limit: 1 })).toEqual([]);
      }
    },
  );

  it.each(["github", "gitlab"] as const)(
    "checks only the selected %s branch and preserves task pins",
    async (gitProvider) => {
      const api = projectRemotesRouter.createCaller(ctx);
      const [a, b] =
        gitProvider === "github" ? ([alpha, beta] as const) : ([nested, nested + "-b"] as const);
      evidence.set(a, proof(a, "42", gitProvider));
      evidence.set(b, proof(b, "43", gitProvider));
      const runtimeId = await connect();
      const reconnect = async (caps: string[]) =>
        connectTestRuntime(db, runtimeId, {
          session: registerStubRuntimeSocket(runtimeId, caps),
        });
      const editor = ["repository-editor-reads-v1"];
      const bound = ["repository-bound-branches-v1"];
      const proofCaps = ["settings-branch-proof-v1"];
      const upgraded = [...bound, ...proofCaps];
      await reconnect(editor);
      await caller.accountGitPat.create({
        ...(await input([a, b], gitProvider)),
        access: { mode: "all_projects" },
      });
      const preview = await api.probe({ accountId, repoUrl: a });
      const { id: projectId } = await api.createForAccount({
        accountId,
        slug: "branch-test",
        preview,
      });
      const target = { accountId, projectId };
      const current = async () => ({ ...target, version: (await api.get(target)).version });
      const { remoteId } = await api.add({
        ...(await current()),
        name: "second",
        preview: await api.probe({ ...target, repoUrl: b }),
      });
      await api.setDefault({ ...(await current()), remoteId });
      const createTask = (slug: string) =>
        caller.task.create({ projectId, slug, title: slug, content: slug, deliverable: "code" });
      const old = await createTask("before");
      const edit = { ...(await current()), remoteId, defaultBranch: "stable/v2" };
      const signal = vi.spyOn(userSignals, "publishProjectChanged");
      try {
        send.mockClear();
        for (const partial of [editor, bound, proofCaps]) {
          await reconnect(partial);
          await expect(api.updateBranch(edit)).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
          });
        }
        expect(send).not.toHaveBeenCalled();
        await reconnect(upgraded);
        const outsider = await otherActor();
        await expect(outsider.remotes.updateBranch(edit)).rejects.toThrow();
        await expect(api.updateBranch({ ...edit, version: "stale" })).rejects.toMatchObject({
          code: "CONFLICT",
        });
        expect(send).not.toHaveBeenCalled();
        await expect(api.updateBranch({ ...edit, defaultBranch: "only/on-a" })).rejects.toThrow(
          "Branch not found",
        );
        const call = send.mock.lastCall;
        if (!call) throw new Error("Missing branch check");
        expect(call[1]).toMatchObject({
          provider: gitProvider,
          repoUrl: b,
          op: { type: "checkBranch", expectedRepositoryId: "43", branch: "only/on-a" },
        });
        expect(call[7]).toBe("settings-branch-proof-v1");
        // Branch lookup support alone cannot authorize a settings proof on reconnect.
        await reconnect(bound);
        const capabilities = [...bound, call[7] ?? ""];
        for (const dispatch of [sendCommandWithAck, sendCommandWithAckLocal]) {
          await expect(
            dispatch(runtimeId, wireEnvelopeOf(call), 1000, capabilities),
          ).rejects.toMatchObject({ missingCapabilities: ["settings-branch-proof-v1"] });
        }
        await expect(api.updateBranch(edit)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        expect(send).toHaveBeenCalledOnce();
        await reconnect(upgraded);
        for (const [kind, message] of [
          ["not_found", "hidden"],
          ["forbidden", "denied"],
          ["repository_identity_mismatch", "replaced"],
          ["invalid", "login"],
          ["invalid", "non-branch"],
          ["invalid", "wrong name"],
        ] as const) {
          send.mockImplementationOnce(async (...args) => ({
            ...(await acceptRuntimeCommand(...args)),
            result: { ok: false, error: { class: kind, message } },
          }));
          await expect(api.updateBranch(edit)).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
            message:
              "Could not verify the branch. Check repository access and runtime availability.",
          });
        }
        expect(await current()).toMatchObject({ version: edit.version });
        expect(signal).not.toHaveBeenCalled();
        await api.updateBranch({ ...edit, defaultBranch: " stable/v2 " });
        expect(signal).toHaveBeenCalledExactlyOnceWith(db, projectId);
        await api.updateBranch({ ...edit, ...(await current()) });
        expect(signal).toHaveBeenCalledOnce();
      } finally {
        signal.mockRestore();
      }
      const next = await createTask("after");
      const read = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0];
      expect(await read(old.id)).toMatchObject({ remoteId, baseBranch: "main" });
      expect(await read(next.id)).toMatchObject({ remoteId, baseBranch: "stable/v2" });
      expect((await api.get(target)).remotes.find((r) => r.id !== remoteId)?.defaultBranch).toBe(
        "main",
      );
      expect((await db.select().from(projects).where(eq(projects.id, projectId)))[0]).toMatchObject(
        { defaultBranch: null, repoUrl: null, forgeAutomation: null },
      );
    },
  );

  it("adds same-branch remotes with stale, access and identity fences, then removes to zero and reuses origin", async () => {
    const api = projectRemotesRouter.createCaller(ctx);
    const target = { accountId, projectId: p1 };
    await seedProject(p1);
    await seedAccount(db, { id: foreignAccountId, slug: "foreign" });
    await seedProject(p4, foreignAccountId);
    const runtimeId = await connect();
    await connectTestRuntime(db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, [
        "repository-bound-branches-v1",
        "settings-branch-proof-v1",
      ]),
    });
    await caller.accountGitPat.create({
      ...(await input([alpha, beta])),
      access: { mode: "selected_projects", projectIds: [p1] },
    });
    const first = await api.probe({ ...target, repoUrl: alpha });
    const version = (await api.get(target)).version;
    const add = { ...target, version, preview: first };
    send.mockClear();
    const outsider = await otherActor();
    await expect(outsider.remotes.probe({ ...target, repoUrl: alpha })).rejects.toThrow();
    await expect(outsider.remotes.add(add)).rejects.toThrow();
    await expect(api.add({ ...add, projectId: p4 })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    await expect(
      api.add({ ...add, preview: { ...first, origin: gitlabOrigin } }),
    ).rejects.toThrow();
    const a = await api.add(add);
    const preview = await api.probe({ ...target, repoUrl: beta });
    await expect(api.add({ ...add, preview, name: "dev" })).rejects.toThrow();
    const b = await api.add({
      ...target,
      preview,
      name: "DEV",
      version: (await api.get(target)).version,
    });
    const two = await api.get(target);
    expect(two.remotes.map((r) => r.defaultBranch)).toEqual(["main", "main"]);
    const edit = { ...target, version: two.version };
    await expect(api.remove({ ...edit, ...a })).rejects.toThrow(/another default/);
    await api.setDefault({ ...edit, ...b });
    await expect(api.remove({ ...edit, ...a })).rejects.toThrow(/changed/);
    const current = async () => ({ ...target, version: (await api.get(target)).version });
    await api.updateBranch({ ...(await current()), ...b, defaultBranch: "stable/v2" });
    expect((await api.get(target)).remotes.find((r) => r.id === a.remoteId)?.defaultBranch).toBe(
      "main",
    );
    await api.remove({ ...(await current()), ...a });
    // Installed hook cleanup outlives the initiating call. A read of settled
    // cleanup does not finalize the row: only an explicit current remove can.
    await db
      .update(projectGitRemotes)
      .set({
        webhookId: "17",
        webhookSecret: "opaque-test-cipher",
        webhookCallbackUrl: `https://unc.test/api/webhooks/${p1}/${b.remoteId}`,
        webhookRegistrarKind: "git_pat",
        webhookIntegrationId: "exact-registrar",
        webhookInstalledGeneration: crypto.randomUUID(),
        webhookCredentialWitness: {
          kind: "git_pat",
          integrationId: "exact-registrar",
          accessRevision: 0,
          lifecycleRevision: 0,
          slot: { secretId: "slot", updatedAt: new Date().toISOString(), kid: "key" },
        },
      })
      .where(eq(projectGitRemotes.id, b.remoteId));
    const safe = await api.hookStatus({ ...target, ...b });
    expect(safe).toMatchObject({ source: "remote", registrarKind: "git_pat", isSet: true });
    expect(JSON.stringify(safe)).not.toMatch(/opaque-test-cipher|exact-registrar|api\/webhooks/);
    await expect(outsider.remotes.hookStatus({ ...target, ...b })).rejects.toThrow();
    const { createRemoteAutomation } = await import("@/server/git/remote-automation");
    const { jobs } = createRemoteAutomation(db, {
      pending: () => Promise.resolve(false),
      claim: () => Promise.resolve(null),
      reconcile: () => Promise.resolve(null),
      settle: () => Promise.resolve({ kind: "settled" as const }),
      settled: () => Promise.resolve(true),
    });
    await db.insert(accountIntegrations).values({
      id: "idle-app",
      provider: "github_app",
      displayName: "Idle App",
      config: {
        targetLogin: "team",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: null,
      },
      externalId: "12345",
      accountId,
      coverage: [],
    });
    expect(await jobs.permissions.claim(db, { limit: 1 })).toEqual({ worked: true });
    expect(await jobs.permissions.claim(db, { limit: 1 })).toEqual({ worked: false });
    const initial = { ...(await current()), ...b };
    expect((await api.remove(initial)).retirement?.kind).toBe("pending");
    await expect(api.remove(initial)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await api.removalPreflight({ ...(await current()), ...b })).retirement?.kind).toBe(
      "pending",
    );
    const [claimed] = await db
      .update(projectHookCleanups)
      .set({
        claimToken: crypto.randomUUID(),
        claimUntil: sql`clock_timestamp() + interval '3 minutes'`,
      })
      .where(eq(projectHookCleanups.remoteId, b.remoteId))
      .returning();
    if (!claimed) throw new Error("Missing installed hook cleanup");
    const cleanup = createRemoteHookCleanup({
      dispatch: remoteHookDispatch,
      admission: remoteHookDelivery,
    });
    await cleanup.worker.complete(db, claimed, { next: null }, new Date());
    const finish = { ...(await current()), ...b };
    expect((await api.removalPreflight(finish)).retirement?.kind).toBe("settled");
    expect((await api.get(target)).remotes).toMatchObject([{ id: b.remoteId, state: "retiring" }]);
    expect((await api.remove(finish)).retirement?.kind).toBe("settled");
    expect(await api.get(target)).toMatchObject({ remotes: [], defaultRemoteId: null });
    await expect(api.add(add)).rejects.toMatchObject({ code: "CONFLICT" });
    await db.execute(
      sql`insert into project_hook_reconciles(project_id,due_at) values (${p1},date_trunc('milliseconds', now()))`,
    );
    await expect(api.add({ ...(await current()), preview: first })).rejects.toThrow(
      /hook reconcile/,
    );
    await db.execute(sql`delete from project_hook_reconciles where project_id=${p1}`);
    const replacement = await api.add({ ...(await current()), preview: first });
    expect(replacement.remoteId).not.toBe(a.remoteId);
    expect(
      (await db.select().from(projectGitRemotes)).filter((r) => r.state === "retired"),
    ).toHaveLength(2);
  });

  it.each([
    { gitProvider: "github", repoUrls: [alpha, beta], repoIds: ["42", "43"] },
    { gitProvider: "gitlab", repoUrls: [nested], repoIds: ["45"] },
  ] as const)(
    "previews and saves exact $gitProvider coverage using the sealed account runtime",
    async ({ gitProvider, repoUrls, repoIds }) => {
      const runtimeId = await connect();
      const request = await input([...repoUrls], gitProvider);
      const preview = await caller.accountGitPat.probe(request);
      expect(preview.owner).toEqual({ login: owner.login, email: owner.email });
      expect(
        preview.coverage.map(({ repoUrl, forgeRepoId }) => ({ repoUrl, forgeRepoId })),
      ).toEqual(repoUrls.map((repoUrl, i) => ({ repoUrl, forgeRepoId: repoIds[i] })));
      expectNoEnvelope(preview, request.token.envelope);
      await assertEmpty();

      const { integrationId } = await caller.accountGitPat.create(request);
      expect(send.mock.calls).toHaveLength(2 * repoUrls.length);
      for (const [id, body] of send.mock.calls) {
        expect(id).toBe(runtimeId);
        expect(body).toMatchObject({
          provider: gitProvider,
          token: request.token.envelope,
          op: { type: "verifyGitPatRepository" },
        });
      }
      const saved = await detail(integrationId);
      expect(saved).toMatchObject({
        gitProvider,
        owner: preview.owner,
        accessMode: "selected_projects",
        grantedProjectIds: [],
        secretLast4: "1111",
      });
      expectNoEnvelope(saved, request.token.envelope);
      expect(await grants(integrationId)).toEqual([]);
      const stored = await getEnvelopeWithIdentity(db, slot(integrationId));
      expect(stored?.envelope).toEqual(request.token.envelope);
      const config = gitPatConfigSchema.parse((await rows())[0]?.config);
      expect(config.verifiedSecret).toEqual({
        id: stored?.secretId,
        updatedAt: stored?.secretUpdatedAt,
      });
      expect(saved.coverage).toEqual(
        (await verifiedPatCoverage(db, accountId, integrationId)).map((entry) => ({
          ...entry,
          membershipExpired: false,
        })),
      );
      expect(await slots()).toMatchObject([
        {
          accountId,
          scope: "account",
          scopeId: integrationId,
          ciphertext: `${request.token.envelope.enc}.${request.token.envelope.ct}`,
        },
      ]);
      send.mockClear();
      await caller.accountGitPat.refresh(await baseline(integrationId));
      expect(send.mock.calls).toHaveLength(repoUrls.length);
      const refreshed = send.mock.calls.map((call) => call[1]);
      for (const [i, repoUrl] of repoUrls.entries()) {
        expect(refreshed).toContainEqual(
          expect.objectContaining({
            repoUrl,
            op: { type: "verifyGitPatRepository", expectedRepositoryId: repoIds[i] },
          }),
        );
      }
    },
  );

  it("verifies again on create and does not publish a partially verified list", async () => {
    await connect();
    const request = await input([alpha, beta]);
    await caller.accountGitPat.probe(request);
    evidence.set(beta, { denied: "write_denied" });
    await expect(caller.accountGitPat.create(request)).rejects.toMatchObject({
      message: "write_denied",
    });
    await assertEmpty();
  });

  it("does not coalesce multiple secrets owned by the same provider user", async () => {
    await connect();
    const request = await input();
    const first = await caller.accountGitPat.create(request);
    const replacement = await token(secondToken);
    const second = await caller.accountGitPat.create({ ...request, token: replacement });
    expect(second.integrationId).not.toBe(first.integrationId);
    expect((await rows()).map((row) => row.externalId)).toEqual([null, null]);
    expect((await detail(first.integrationId)).owner).toEqual(
      (await detail(second.integrationId)).owner,
    );
    await caller.accountGitPat.remove(await baseline(first.integrationId));
    expect(await slots()).toMatchObject([{ scopeId: second.integrationId }]);
    expect((await getEnvelopeWithIdentity(db, slot(second.integrationId)))?.envelope).toEqual(
      replacement.envelope,
    );
  });

  it.each([
    { scenario: "empty", repoUrls: [] },
    {
      scenario: "too many entries",
      repoUrls: Array.from({ length: 51 }, (_, i) => `${origin}/team/repo-${i}`),
    },
    { scenario: "mixed origins", repoUrls: [alpha, nested] },
    { scenario: "duplicate url keys", repoUrls: [alpha, `${origin}/TEAM/Alpha.git`] },
    { scenario: "query data", repoUrls: [`${alpha}?access=private`] },
    { scenario: "repository page", repoUrls: [`${alpha}/tree/main`] },
  ])("rejects $scenario before verification", async ({ repoUrls }) => {
    await connect();
    await expect(caller.accountGitPat.create(await input(repoUrls))).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(send).not.toHaveBeenCalled();
    await assertEmpty();
  });

  it("rejects matching HTTP-bound credentials before dispatch, and rejects foreign or wrong-purpose envelopes", async () => {
    await connect();
    await seedAccount(db, { id: foreignAccountId, slug: "foreign" });
    const http = "http://gitlab.example.test:8080";
    const httpInput = {
      accountId,
      gitProvider: "gitlab" as const,
      repoUrls: [`${http}/team/repo`],
      token: await token(firstToken, http),
    };
    const request = await input();
    const foreign = await sealTestSecret(db, foreignAccountId, firstToken, gitTokenBinding(alpha));
    const wrongPurpose = await sealTestSecret(
      db,
      accountId,
      firstToken,
      runtimeEnvBinding("PRIVATE_TOKEN"),
    );
    for (const mutation of [
      httpInput,
      { ...request, token: foreign },
      { ...request, token: wrongPurpose },
      { ...request, token: await token(firstToken, gitlabOrigin) },
    ]) {
      await expect(caller.accountGitPat.create(mutation)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    }
    expect(send).not.toHaveBeenCalled();
    await assertEmpty();
  });

  it("fails safely when only another account has a serving runtime", async () => {
    await seedAccount(db, { id: foreignAccountId, slug: "foreign" });
    await connect(foreignAccountId);
    await expect(caller.accountGitPat.create(await input())).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "git_pat_runtime_required",
    });
    expect(send).not.toHaveBeenCalled();
    await assertEmpty();
  });

  it.each([
    { reason: "a different path", forged: proof(gamma, "43") },
    { reason: "a duplicate immutable ID", forged: proof(beta, "42") },
    {
      reason: "a different owner",
      forged: { ...proof(beta, "43"), owner: { ...owner, userId: "999" } },
    },
    {
      reason: "an elapsed expiry",
      forged: { ...proof(beta, "43"), expiresAt: "2000-01-01T00:00:00Z" },
    },
  ])("refuses a list response with $reason", async ({ forged }) => {
    await connect();
    evidence.set(beta, forged);
    await expect(caller.accountGitPat.create(await input([alpha, beta]))).rejects.toThrow();
    await assertEmpty();
  });

  it("does not collapse case-distinct GitLab path evidence to a storage key", async () => {
    await connect();
    evidence.set(nested, proof(`${gitlabOrigin}/team/subgroup/alpha`, "45", "gitlab"));
    await expect(caller.accountGitPat.create(await input([nested], "gitlab"))).rejects.toThrow();
    await assertEmpty();
  });

  it("fences edits and replacement by ID and revisions; supports refresh, grant change and removal", async () => {
    await connect();
    await seedProject(p1);
    const created = await caller.accountGitPat.create({
      ...(await input([alpha, beta])),
      access: { mode: "selected_projects", projectIds: [p1] },
    });
    const { integrationId } = created;
    const starting = await baseline(integrationId);
    const original = await getEnvelopeWithIdentity(db, slot(integrationId));
    const oldDetail = await detail(integrationId);

    evidence.set(alpha, proof(alpha, "789"));
    await expect(
      caller.accountGitPat.editRepositories({ ...starting, repoUrls: [alpha, gamma] }),
    ).rejects.toThrow();
    expect(await detail(integrationId)).toEqual(oldDetail);
    expect(send.mock.calls.map((call) => call[1])).toContainEqual(
      expect.objectContaining({
        repoUrl: alpha,
        op: { type: "verifyGitPatRepository", expectedRepositoryId: "42" },
      }),
    );

    evidence.set(alpha, proof(alpha, "42"));
    await caller.accountGitPat.editRepositories({ ...starting, repoUrls: [alpha, gamma] });
    expect(await detail(integrationId)).toMatchObject({
      lifecycleRevision: starting.lifecycleRevision + 1,
      accessRevision: starting.accessRevision,
      coverage: [
        expect.objectContaining({ forgeRepoId: "42" }),
        expect.objectContaining({ forgeRepoId: "44" }),
      ],
    });
    await expect(caller.accountGitPat.refresh(starting)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await caller.accountGitPat.refresh(await baseline(integrationId));
    const postRefresh = await detail(integrationId);

    const newToken = await token(secondToken);
    evidence.set(gamma, { denied: "credential_rejected" });
    await expect(
      caller.accountGitPat.replace({ ...(await baseline(integrationId)), token: newToken }),
    ).rejects.toMatchObject({
      message: "credential_rejected",
    });
    expect(await detail(integrationId)).toEqual(postRefresh);
    expect(await getEnvelopeWithIdentity(db, slot(integrationId))).toEqual(original);

    evidence.set(gamma, proof(gamma, "44"));
    await caller.accountGitPat.replace({ ...(await baseline(integrationId)), token: newToken });
    const stored = await getEnvelopeWithIdentity(db, slot(integrationId));
    expect(stored?.envelope).toEqual(newToken.envelope);
    expect(stored?.secretUpdatedAt).not.toBe(original?.secretUpdatedAt);
    expect(await verifiedPatCoverage(db, accountId, integrationId)).toHaveLength(2);

    const beforeAccess = await baseline(integrationId);
    await caller.accountGitPat.setAccess({ ...beforeAccess, access: { mode: "all_projects" } });
    expect(await detail(integrationId)).toMatchObject({
      accessMode: "all_projects",
      grantedProjectIds: [],
      accessRevision: beforeAccess.accessRevision + 1,
      lifecycleRevision: beforeAccess.lifecycleRevision,
    });
    await expect(
      caller.accountGitPat.setAccess({
        ...beforeAccess,
        access: { mode: "selected_projects", projectIds: [p1] },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const beforeRemove = await baseline(integrationId);
    send.mockClear();
    await caller.accountGitPat.remove(beforeRemove);
    expect(send).not.toHaveBeenCalled();
    await assertEmpty();
  });

  it.each<{ gitProvider: Provider; denied: Denial; unhealthy: boolean }>([
    { gitProvider: "github", denied: "credential_rejected", unhealthy: true },
    { gitProvider: "github", denied: "repository_identity_mismatch", unhealthy: true },
    { gitProvider: "github", denied: "write_denied", unhealthy: true },
    { gitProvider: "github", denied: "public_write_unverified", unhealthy: true },
    { gitProvider: "github", denied: "unverified", unhealthy: false },
    { gitProvider: "github", denied: "transient", unhealthy: false },
    { gitProvider: "gitlab", denied: "write_denied", unhealthy: true },
  ])(
    "settles $gitProvider $denied without publishing a verification result",
    async ({ gitProvider, denied, unhealthy }) => {
      await connect();
      await seedProject(p1);
      const repo = gitProvider === "gitlab" ? proof(nested, "45", gitProvider) : proof(alpha, "42");
      const candidates = () =>
        readEligibleAccountPats(db, {
          accountId,
          projectId: p1,
          provider: gitProvider,
          origin: gitTokenBinding(repo.repoUrl).target,
          forgeRepoId: repo.repoId,
        });
      const { integrationId } = await caller.accountGitPat.create({
        ...(await input([repo.repoUrl], gitProvider)),
        access: { mode: "selected_projects", projectIds: [p1] },
      });
      const starting = await baseline(integrationId);
      const oldCoverage = await verifiedPatCoverage(db, accountId, integrationId);
      expect(await candidates()).toMatchObject([{ integrationId }]);
      evidence.set(repo.repoUrl, { denied });
      await expect(caller.accountGitPat.refresh(starting)).rejects.toMatchObject({
        message: denied,
      });
      const [row] = await rows();
      expect(row?.healthError).toBe(unhealthy ? denied : null);
      expect(row?.disabledAt).toBeNull();
      expect(row?.lifecycleRevision).toBe(starting.lifecycleRevision + (unhealthy ? 1 : 0));
      expect(await verifiedPatCoverage(db, accountId, integrationId)).toEqual(oldCoverage);
      if (!unhealthy) expect(await candidates()).toMatchObject([{ integrationId }]);
      if (unhealthy) {
        expect(await candidates()).toEqual([]);
        evidence.set(repo.repoUrl, repo);
        await caller.accountGitPat.refresh(await baseline(integrationId));
        expect(await candidates()).toMatchObject([{ integrationId }]);
      }
    },
  );

  it("fences confirmed write loss even when an earlier repository in the same verification batch is transient", async () => {
    await connect();
    await seedProject(p1);
    const { integrationId } = await caller.accountGitPat.create({
      ...(await input([alpha, beta])),
      access: { mode: "selected_projects", projectIds: [p1] },
    });
    const revisions = await baseline(integrationId);
    const coverage = await verifiedPatCoverage(db, accountId, integrationId);
    expect(await eligible(p1)).toMatchObject([{ integrationId }]);
    expect(await eligible(p1, "43")).toMatchObject([{ integrationId }]);

    send.mockClear();
    evidence.set(alpha, { denied: "transient" });
    evidence.set(beta, { denied: "write_denied" });
    await expect(caller.accountGitPat.refresh(revisions)).rejects.toMatchObject({
      message: "write_denied",
    });
    expect(send.mock.calls.map((call) => call[1])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          repoUrl: alpha,
          op: { type: "verifyGitPatRepository", expectedRepositoryId: "42" },
        }),
        expect.objectContaining({
          repoUrl: beta,
          op: { type: "verifyGitPatRepository", expectedRepositoryId: "43" },
        }),
      ]),
    );
    expect(await rows()).toMatchObject([
      {
        healthError: "write_denied",
        lifecycleRevision: revisions.lifecycleRevision + 1,
        accessRevision: revisions.accessRevision,
      },
    ]);
    expect(await verifiedPatCoverage(db, accountId, integrationId)).toEqual(coverage);
    expect(await eligible(p1)).toEqual([]);
    expect(await eligible(p1, "43")).toEqual([]);
  });

  it("marks a verified generation ineligible when refresh proves it has expired", async () => {
    await connect();
    await seedProject(p1);
    const { integrationId } = await caller.accountGitPat.create({
      ...(await input()),
      access: { mode: "selected_projects", projectIds: [p1] },
    });
    const revisions = await baseline(integrationId);
    expect(await eligible(p1)).toMatchObject([{ integrationId }]);
    const expired = "2000-01-01T00:00:00Z";
    evidence.set(alpha, { ...proof(alpha, "42"), expiresAt: expired });
    await expect(caller.accountGitPat.refresh(revisions)).rejects.toMatchObject({
      message: "git_pat_expired",
    });
    const saved = await detail(integrationId);
    expect(saved).toMatchObject({
      status: "expired",
      lifecycleRevision: revisions.lifecycleRevision + 1,
      accessRevision: revisions.accessRevision,
      grantedProjectIds: [p1],
    });
    expect(saved.expiresAt).toBe(expired);
    expect(await eligible(p1)).toEqual([]);
  });

  it("fences each GitLab membership deadline independently and restores access on same-token refresh", async () => {
    await connect();
    await seedProject(p1);
    const siblingUrl = `${gitlabOrigin}/Team/Subgroup/Beta`;
    const tokenExpiresAt = "2099-06-01T00:00:00Z";
    const originalDeadline = "2098-06-01T00:00:00Z";
    const earlierDeadline = "2097-06-01T00:00:00Z";
    const siblingDeadline = "2100-06-01T00:00:00Z";
    const first = {
      ...proof(nested, "45", "gitlab"),
      expiresAt: tokenExpiresAt,
      membershipExpiresAt: originalDeadline,
    };
    const sibling = {
      ...proof(siblingUrl, "46", "gitlab"),
      expiresAt: tokenExpiresAt,
      membershipExpiresAt: siblingDeadline,
    };
    evidence.set(nested, first);
    evidence.set(siblingUrl, sibling);
    const [firstRemote, siblingRemote] = await db.transaction(async (tx) => {
      const firstRemote = await insertProjectRemote(tx, {
        ...repositoryCoordinates(nested),
        accountId,
        projectId: p1,
        forgeRepoId: first.repoId,
        defaultBranch: "main",
        state: "attached",
      });
      const siblingRemote = await insertProjectRemote(tx, {
        ...repositoryCoordinates(siblingUrl),
        accountId,
        projectId: p1,
        name: "sibling",
        forgeRepoId: sibling.repoId,
        defaultBranch: "main",
        state: "attached",
      });
      return [firstRemote, siblingRemote] as const;
    });
    const request = await input([nested, siblingUrl], "gitlab");
    const { integrationId } = await caller.accountGitPat.create({
      ...request,
      access: { mode: "all_projects" },
    });
    const originalSecret = await getEnvelopeWithIdentity(db, slot(integrationId));
    const scope = { accountId, provider: "gitlab" as const, origin: gitlabOrigin };
    const pinned = (forgeRepoId: string) =>
      readEligibleAccountPats(db, { ...scope, projectId: p1, forgeRepoId });
    const setup = (repoUrl: string) =>
      readEligibleAccountPats(db, {
        ...scope,
        projectId: null,
        repoUrlKey: repositoryCoordinates(repoUrl).repoUrlKey,
      });
    const projectMatches = () => caller.accountGitPat.listForProject({ projectId: p1 });
    const original = await detail(integrationId);
    expect(original).toMatchObject({
      status: "verified",
      expiresAt: tokenExpiresAt,
      coverage: [
        { forgeRepoId: "45", membershipExpiresAt: originalDeadline, membershipExpired: false },
        { forgeRepoId: "46", membershipExpiresAt: siblingDeadline, membershipExpired: false },
      ],
    });
    expect(await pinned("45")).toMatchObject([{ integrationId, expiresAt: originalDeadline }]);
    expect(await pinned("46")).toMatchObject([{ integrationId, expiresAt: tokenExpiresAt }]);
    expect(await projectMatches()).toEqual([
      {
        id: integrationId,
        gitProvider: "gitlab",
        remoteIds: [firstRemote.id, siblingRemote.id].sort(),
      },
    ]);

    evidence.set(nested, { ...first, membershipExpiresAt: earlierDeadline });
    evidence.set(siblingUrl, { denied: "transient" });
    await expect(caller.accountGitPat.refresh(await baseline(integrationId))).rejects.toMatchObject(
      {
        message: "transient",
      },
    );
    const narrowed = await verifiedPatCoverage(db, accountId, integrationId);
    expect(narrowed).toMatchObject([
      { forgeRepoId: "45", membershipExpiresAt: earlierDeadline },
      { forgeRepoId: "46", membershipExpiresAt: siblingDeadline },
    ]);
    expect(await detail(integrationId)).toMatchObject({
      status: "verified",
      lifecycleRevision: original.lifecycleRevision + 1,
      accessRevision: original.accessRevision,
    });
    expect(await setup(nested)).toMatchObject([{ integrationId, expiresAt: earlierDeadline }]);

    // Cross the membership deadline relative to the database clock without waiting.
    const elapsed = "2000-01-01T00:00:00Z";
    const expiredCoverage = narrowed.map((entry) =>
      entry.forgeRepoId === "45" ? { ...entry, membershipExpiresAt: elapsed } : entry,
    );
    await db
      .update(accountIntegrations)
      .set({ coverage: expiredCoverage })
      .where(eq(accountIntegrations.id, integrationId));
    evidence.set(nested, { denied: "unverified" });
    evidence.set(siblingUrl, sibling);
    await expect(caller.accountGitPat.refresh(await baseline(integrationId))).rejects.toMatchObject(
      {
        message: "unverified",
      },
    );
    expect(await verifiedPatCoverage(db, accountId, integrationId)).toEqual(expiredCoverage);
    expect(await detail(integrationId)).toMatchObject({
      status: "partially_verified",
      expiresAt: tokenExpiresAt,
      lifecycleRevision: original.lifecycleRevision + 1,
      coverage: [
        { forgeRepoId: "45", membershipExpiresAt: elapsed, membershipExpired: true },
        { forgeRepoId: "46", membershipExpiresAt: siblingDeadline, membershipExpired: false },
      ],
      impact: [{ remoteId: siblingRemote.id }],
    });
    expect(await pinned("45")).toEqual([]);
    expect(await setup(nested)).toEqual([]);
    expect(await pinned("46")).toMatchObject([{ integrationId, expiresAt: tokenExpiresAt }]);
    expect(await setup(siblingUrl)).toMatchObject([{ integrationId, expiresAt: tokenExpiresAt }]);
    expect(await projectMatches()).toEqual([
      {
        id: integrationId,
        gitProvider: "gitlab",
        remoteIds: [siblingRemote.id],
      },
    ]);

    evidence.set(nested, { ...first, membershipExpiresAt: null });
    await caller.accountGitPat.refresh(await baseline(integrationId));
    expect(await getEnvelopeWithIdentity(db, slot(integrationId))).toEqual(originalSecret);
    expect(await detail(integrationId)).toMatchObject({
      status: "verified",
      coverage: [
        { forgeRepoId: "45", membershipExpiresAt: null, membershipExpired: false },
        { forgeRepoId: "46", membershipExpiresAt: siblingDeadline, membershipExpired: false },
      ],
    });
    expect(await pinned("45")).toMatchObject([{ integrationId, expiresAt: tokenExpiresAt }]);
    expect(await setup(nested)).toMatchObject([{ integrationId, expiresAt: tokenExpiresAt }]);
    expect(await projectMatches()).toEqual([
      {
        id: integrationId,
        gitProvider: "gitlab",
        remoteIds: [firstRemote.id, siblingRemote.id].sort(),
      },
    ]);
    const beforeExplicitExpiry = await baseline(integrationId);
    const { healthCheckedAt } = await detail(integrationId);
    evidence.set(nested, {
      denied: "membership_expired",
      repoId: first.repoId,
      membershipExpiresAt: elapsed,
    });
    evidence.set(siblingUrl, { denied: "transient" });
    await expect(caller.accountGitPat.refresh(beforeExplicitExpiry)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "git_pat_membership_expired",
    });
    expect(await rows()).toMatchObject([
      {
        healthError: null,
        healthCheckedAt,
        lifecycleRevision: beforeExplicitExpiry.lifecycleRevision + 1,
        accessRevision: beforeExplicitExpiry.accessRevision,
      },
    ]);
    expect(await detail(integrationId)).toMatchObject({
      status: "partially_verified",
      coverage: [
        { forgeRepoId: "45", membershipExpiresAt: elapsed, membershipExpired: true },
        { forgeRepoId: "46", membershipExpiresAt: siblingDeadline, membershipExpired: false },
      ],
    });
    expect(await pinned("45")).toEqual([]);
    expect(await pinned("46")).toMatchObject([{ integrationId, expiresAt: tokenExpiresAt }]);
    expect(await projectMatches()).toEqual([
      {
        id: integrationId,
        gitProvider: "gitlab",
        remoteIds: [siblingRemote.id],
      },
    ]);

    evidence.set(nested, first);
    evidence.set(siblingUrl, sibling);
    await caller.accountGitPat.refresh(await baseline(integrationId));
    expect(await pinned("45")).toMatchObject([{ integrationId, expiresAt: originalDeadline }]);
    expect(await pinned("46")).toMatchObject([{ integrationId, expiresAt: tokenExpiresAt }]);
    expect(await getEnvelopeWithIdentity(db, slot(integrationId))).toEqual(originalSecret);
  });

  it.each([
    { scenario: "five undated memberships expire", count: 5, mixed: false },
    {
      scenario: "early expiry and transient checks precede a later stronger denial",
      count: 6,
      mixed: true,
    },
  ])("checks every GitLab repository on refresh when $scenario", async ({ count, mixed }) => {
    await connect();
    await seedProject(p1);
    const tokenExpiresAt = "2099-06-01T00:00:00Z";
    const retainedDeadline = "2098-06-01T00:00:00Z";
    const elapsed = "2000-01-01T00:00:00Z";
    const repos = Array.from({ length: count }, (_, i) => ({
      ...proof(`${gitlabOrigin}/Team/Group/Repo-${i}`, String(61 + i), "gitlab"),
      expiresAt: tokenExpiresAt,
      membershipExpiresAt: mixed && i === 1 ? retainedDeadline : null,
    }));
    for (const repo of repos) evidence.set(repo.repoUrl, repo);
    const { integrationId } = await caller.accountGitPat.create({
      ...(await input(
        repos.map((repo) => repo.repoUrl),
        "gitlab",
      )),
      access: { mode: "all_projects" },
    });
    const before = await detail(integrationId);
    const secret = await getEnvelopeWithIdentity(db, slot(integrationId));
    const previousCoverage = await verifiedPatCoverage(db, accountId, integrationId);
    expect(previousCoverage.map((entry) => entry.membershipExpiresAt)).toEqual(
      repos.map((repo) => repo.membershipExpiresAt),
    );
    const read = (forgeRepoId: string) =>
      readEligibleAccountPats(db, {
        accountId,
        projectId: p1,
        provider: "gitlab",
        origin: gitlabOrigin,
        forgeRepoId,
      });
    for (const repo of repos) expect(await read(repo.repoId)).toMatchObject([{ integrationId }]);

    const expiredIds = new Set(
      repos.filter((_, i) => !mixed || i === 0 || i === 4).map((repo) => repo.repoId),
    );
    for (const [i, repo] of repos.entries()) {
      if (expiredIds.has(repo.repoId)) {
        evidence.set(repo.repoUrl, {
          denied: "membership_expired",
          repoId: repo.repoId,
          membershipExpiresAt: elapsed,
        });
      } else if (i === 1) {
        evidence.set(repo.repoUrl, { ...repo, membershipExpiresAt: null });
      } else if (i === 2) {
        evidence.set(repo.repoUrl, { denied: "transient" });
      } else if (i === 5) {
        evidence.set(repo.repoUrl, { denied: "credential_rejected" });
      }
    }

    send.mockClear();
    const expectedDenial = mixed ? "credential_rejected" : "git_pat_membership_expired";
    await expect(caller.accountGitPat.refresh(await baseline(integrationId))).rejects.toMatchObject(
      {
        code: "PRECONDITION_FAILED",
        message: expectedDenial,
      },
    );
    const checked = send.mock.calls.map(([, command]) => {
      if (command.type !== "ProviderOp" || command.op.type !== "verifyGitPatRepository") {
        throw new Error("Unexpected refresh command");
      }
      return { repoUrl: command.repoUrl, repoId: command.op.expectedRepositoryId };
    });
    expect(checked.sort((a, b) => a.repoUrl.localeCompare(b.repoUrl))).toEqual(
      repos.map(({ repoUrl, repoId }) => ({ repoUrl, repoId })),
    );
    expect(await verifiedPatCoverage(db, accountId, integrationId)).toEqual(
      previousCoverage.map((entry) =>
        expiredIds.has(entry.forgeRepoId) ? { ...entry, membershipExpiresAt: elapsed } : entry,
      ),
    );
    expect(await rows()).toMatchObject([
      {
        healthError: mixed ? expectedDenial : null,
        lifecycleRevision: before.lifecycleRevision + 1,
        accessRevision: before.accessRevision,
      },
    ]);
    expect(await detail(integrationId)).toMatchObject({
      status: mixed ? "unhealthy" : "membership_expired",
      expiresAt: tokenExpiresAt,
    });
    for (const repo of repos) expect(await read(repo.repoId)).toEqual([]);

    for (const repo of repos) evidence.set(repo.repoUrl, { ...repo, membershipExpiresAt: null });
    await caller.accountGitPat.refresh(await baseline(integrationId));
    expect(await getEnvelopeWithIdentity(db, slot(integrationId))).toEqual(secret);
    expect(await rows()).toMatchObject([{ healthError: null }]);
    expect(
      (await verifiedPatCoverage(db, accountId, integrationId)).map((entry) => ({
        forgeRepoId: entry.forgeRepoId,
        membershipExpiresAt: entry.membershipExpiresAt,
      })),
    ).toEqual(repos.map((repo) => ({ forgeRepoId: repo.repoId, membershipExpiresAt: null })));
    for (const repo of repos) {
      expect(await read(repo.repoId)).toMatchObject([{ integrationId, expiresAt: tokenExpiresAt }]);
    }
  });

  it.each([
    {
      scenario: "a GitHub credential is rejected across a fifty-repository list",
      mode: "rejected",
      count: 50,
      checked: 4,
    },
    {
      scenario: "GitLab reports a token expiry after other denials in the same batch",
      mode: "expired",
      count: 5,
      checked: 4,
    },
    {
      scenario: "GitHub repository-specific losses precede a later credential rejection",
      mode: "scoped",
      count: 6,
      checked: 6,
    },
  ] as const)("settles Git PAT refresh when $scenario", async ({ mode, count, checked }) => {
    await connect();
    const gitProvider = mode === "expired" ? "gitlab" : "github";
    const repoOrigin = gitProvider === "gitlab" ? gitlabOrigin : origin;
    const elapsed = "2000-01-01T00:00:00Z";
    const repos = Array.from({ length: count }, (_, i) =>
      proof(
        `${repoOrigin}/Team/Terminal-${String(i).padStart(2, "0")}`,
        String(100 + i),
        gitProvider,
      ),
    );
    for (const repo of repos) evidence.set(repo.repoUrl, repo);
    const { integrationId } = await caller.accountGitPat.create({
      ...(await input(
        repos.map((repo) => repo.repoUrl),
        gitProvider,
      )),
      access: { mode: "all_projects" },
    });
    const starting = await baseline(integrationId);
    const stored = await verifiedPatCoverage(db, accountId, integrationId);
    const last = repos.at(-1);
    if (!last) throw new Error("Missing Git PAT last repository fixture");
    const lastCandidate = () =>
      readEligibleAccountPats(db, {
        accountId,
        provider: gitProvider,
        origin: repoOrigin,
        projectId: null,
        repoUrlKey: repositoryCoordinates(last.repoUrl).repoUrlKey,
      });
    expect(await lastCandidate()).toMatchObject([{ integrationId }]);

    for (const [i, repo] of repos.entries()) {
      if (mode === "expired") {
        if (i === 0) evidence.set(repo.repoUrl, { denied: "credential_rejected" });
        if (i === 1)
          evidence.set(repo.repoUrl, {
            denied: "membership_expired",
            repoId: repo.repoId,
            membershipExpiresAt: elapsed,
          });
        if (i === 3) evidence.set(repo.repoUrl, { ...repo, expiresAt: elapsed });
      } else {
        const denied =
          i === 0
            ? "public_write_unverified"
            : i === 1 && mode === "scoped"
              ? "write_denied"
              : i === 2
                ? "repository_identity_mismatch"
                : i === 3
                  ? "transient"
                  : "credential_rejected";
        evidence.set(repo.repoUrl, { denied });
      }
    }

    send.mockClear();
    const expectedDenial = mode === "expired" ? "git_pat_expired" : "credential_rejected";
    await expect(caller.accountGitPat.refresh(starting)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expectedDenial,
    });
    const requests = send.mock.calls.map(([, command]) => {
      if (command.type !== "ProviderOp" || command.op.type !== "verifyGitPatRepository") {
        throw new Error("Unexpected refresh command");
      }
      return { repoUrl: command.repoUrl, repoId: command.op.expectedRepositoryId };
    });
    expect(requests.sort((a, b) => a.repoUrl.localeCompare(b.repoUrl))).toEqual(
      repos.slice(0, checked).map(({ repoUrl, repoId }) => ({ repoUrl, repoId })),
    );
    expect(await rows()).toMatchObject([
      {
        healthError: expectedDenial,
        lifecycleRevision: starting.lifecycleRevision + 1,
        accessRevision: starting.accessRevision,
      },
    ]);
    expect(await detail(integrationId)).toMatchObject(
      mode === "expired"
        ? { status: "expired", expiresAt: elapsed }
        : { status: "unhealthy", expiresAt: null },
    );
    expect(await verifiedPatCoverage(db, accountId, integrationId)).toEqual(
      stored.map((entry) =>
        mode === "expired" && entry.forgeRepoId === "101"
          ? { ...entry, membershipExpiresAt: elapsed }
          : entry,
      ),
    );
    expect(await lastCandidate()).toEqual([]);
  });

  it.each([4, 5])(
    "uses the estimated token deadline only to schedule another batch (%i repositories)",
    async (count) => {
      await connect();
      const { rows: clocks } = await db.execute<{ deadline: string }>(
        sql`SELECT (clock_timestamp() + interval '60 seconds')::text AS deadline`,
      );
      const deadline = clocks[0]?.deadline;
      if (!deadline) throw new Error("Missing database deadline fixture");
      const expiresAt = new Date(deadline).toISOString();
      const repos = Array.from({ length: count }, (_, i) =>
        proof(`${origin}/team/scheduling-${i}`, String(200 + i)),
      );
      for (const repo of repos) evidence.set(repo.repoUrl, { ...repo, expiresAt });
      const { integrationId } = await caller.accountGitPat.create(
        await input(repos.map((repo) => repo.repoUrl)),
      );
      const before = await detail(integrationId);
      expect(before).toMatchObject({ status: "verified", expiresAt });
      const starting = await baseline(integrationId);
      for (const repo of repos) evidence.set(repo.repoUrl, repo);
      const fifth = repos[4];
      if (fifth) evidence.set(fifth.repoUrl, { denied: "credential_rejected" });

      send.mockClear();
      const respond = send.getMockImplementation();
      if (!respond) throw new Error("Missing runtime response fixture");
      let monotonic = performance.now();
      let completed = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => monotonic);
      try {
        await send.withImplementation(
          async (...args) => {
            const ack = await respond(...args);
            if (++completed === 4) monotonic += 75_000;
            return ack;
          },
          async () => {
            const refresh = caller.accountGitPat.refresh(starting);
            if (count === 4) await expect(refresh).resolves.toEqual({ integrationId });
            else
              await expect(refresh).rejects.toMatchObject({
                code: "PRECONDITION_FAILED",
                message: "transient",
              });
          },
        );
      } finally {
        clock.mockRestore();
      }

      expect(completed).toBe(4);
      expect(send.mock.calls).toHaveLength(4);
      const after = await detail(integrationId);
      if (count === 5) expect(after).toEqual(before);
      else
        expect(after).toMatchObject({
          status: "verified",
          expiresAt,
          lifecycleRevision: starting.lifecycleRevision + 1,
          accessRevision: starting.accessRevision,
        });
    },
  );

  it("stops starting GitLab refresh batches at the budget and settles completed evidence", async () => {
    await connect();
    const repos = Array.from({ length: 5 }, (_, i) =>
      proof(`${gitlabOrigin}/Team/Group/Budget-${i}`, String(71 + i), "gitlab"),
    );
    for (const repo of repos) evidence.set(repo.repoUrl, repo);
    const { integrationId } = await caller.accountGitPat.create({
      ...(await input(
        repos.map((repo) => repo.repoUrl),
        "gitlab",
      )),
      access: { mode: "all_projects" },
    });
    const starting = await baseline(integrationId);
    const stored = await verifiedPatCoverage(db, accountId, integrationId);
    const elapsed = "2000-01-01T00:00:00Z";
    const [expired, transient, , , unprobed] = repos;
    if (!expired || !transient || !unprobed) throw new Error("Missing GitLab budget fixture");
    evidence.set(expired.repoUrl, {
      denied: "membership_expired",
      repoId: expired.repoId,
      membershipExpiresAt: elapsed,
    });
    evidence.set(transient.repoUrl, { denied: "transient" });
    evidence.set(unprobed.repoUrl, { denied: "credential_rejected" });

    send.mockClear();
    const respond = send.getMockImplementation();
    if (!respond) throw new Error("Missing runtime response fixture");
    let monotonic = performance.now();
    let completed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    try {
      await send.withImplementation(
        async (...args) => {
          const ack = await respond(...args);
          if (++completed === 4) monotonic += 90_001;
          return ack;
        },
        async () => {
          await expect(caller.accountGitPat.refresh(starting)).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
            message: "git_pat_membership_expired",
          });
        },
      );
    } finally {
      clock.mockRestore();
    }

    expect(completed).toBe(4);
    expect(
      send.mock.calls
        .map(([, command]) => {
          if (command.type !== "ProviderOp") throw new Error("Unexpected refresh command");
          return command.repoUrl;
        })
        .sort(),
    ).toEqual(repos.slice(0, 4).map((repo) => repo.repoUrl));
    expect(await verifiedPatCoverage(db, accountId, integrationId)).toEqual(
      stored.map((entry) =>
        entry.forgeRepoId === expired.repoId ? { ...entry, membershipExpiresAt: elapsed } : entry,
      ),
    );
    expect(await rows()).toMatchObject([
      {
        healthError: null,
        lifecycleRevision: starting.lifecycleRevision + 1,
        accessRevision: starting.accessRevision,
      },
    ]);
    expect(await detail(integrationId)).toMatchObject({ status: "partially_verified" });
  });

  it("keeps a legacy GitLab coverage entry with no membership deadline eligible", async () => {
    await connect();
    await seedProject(p1);
    const { integrationId } = await caller.accountGitPat.create({
      ...(await input([nested], "gitlab")),
      access: { mode: "all_projects" },
    });
    const [entry] = await verifiedPatCoverage(db, accountId, integrationId);
    if (!entry) throw new Error("Missing verified coverage fixture");
    const { forgeRepoId, repoUrl, repoUrlKey, verifiedAt } = entry;
    const legacy = { forgeRepoId, repoUrl, repoUrlKey, verifiedAt };
    await db
      .update(accountIntegrations)
      .set({ coverage: [legacy] })
      .where(eq(accountIntegrations.id, integrationId));

    expect(await verifiedPatCoverage(db, accountId, integrationId)).toEqual([legacy]);
    expect(await detail(integrationId)).toMatchObject({
      status: "verified",
      coverage: [{ ...legacy, membershipExpired: false }],
    });
    expect(
      await readEligibleAccountPats(db, {
        accountId,
        projectId: p1,
        provider: "gitlab",
        origin: gitlabOrigin,
        forgeRepoId,
      }),
    ).toMatchObject([{ integrationId, expiresAt: null, coverage: legacy }]);
    expect(
      await readEligibleAccountPats(db, {
        accountId,
        projectId: null,
        provider: "gitlab",
        origin: gitlabOrigin,
        repoUrlKey,
      }),
    ).toMatchObject([{ integrationId, expiresAt: null, coverage: legacy }]);
    expect(await verifiedPatCoverage(db, accountId, integrationId)).toEqual([legacy]);
  });

  it("preserves the earliest known expiry and refuses verification for disabled and expired rows", async () => {
    await connect();
    const earlier = "2098-04-04T00:00:00Z";
    const later = "2099-04-04T00:00:00Z";
    evidence.set(alpha, { ...proof(alpha, "42"), expiresAt: later });
    evidence.set(beta, { ...proof(beta, "43"), expiresAt: earlier });
    const { integrationId } = await caller.accountGitPat.create(await input([alpha, beta]));
    expect(new Date((await detail(integrationId)).expiresAt ?? "").toISOString()).toBe(
      new Date(earlier).toISOString(),
    );
    evidence.set(alpha, proof(alpha, "42"));
    evidence.set(beta, proof(beta, "43"));
    await caller.accountGitPat.refresh(await baseline(integrationId));
    expect(new Date((await detail(integrationId)).expiresAt ?? "").toISOString()).toBe(
      new Date(earlier).toISOString(),
    );

    const config = gitPatConfigSchema.parse((await rows())[0]?.config);
    await db
      .update(accountIntegrations)
      .set({ config: { ...config, expiresAt: "2000-01-01T00:00:00Z" } })
      .where(eq(accountIntegrations.id, integrationId));
    send.mockClear();
    await expect(caller.accountGitPat.refresh(await baseline(integrationId))).rejects.toMatchObject(
      { message: "git_pat_expired" },
    );
    expect(send).not.toHaveBeenCalled();
    await caller.accountGitPat.replace({
      ...(await baseline(integrationId)),
      token: await token(secondToken),
    });
    expect((await detail(integrationId)).expiresAt).toBeNull();

    await db
      .update(accountIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "revoked" })
      .where(eq(accountIntegrations.id, integrationId));
    send.mockClear();
    await expect(caller.accountGitPat.refresh(await baseline(integrationId))).rejects.toMatchObject(
      { message: "git_pat_disabled" },
    );
    expect(send).not.toHaveBeenCalled();
    await caller.accountGitPat.remove(await baseline(integrationId));
    await assertEmpty();
  });

  it("rejects foreign, missing, deleting, repeated and excessive project grants", async () => {
    await connect();
    await seedAccount(db, { id: foreignAccountId, slug: "foreign" });
    await seedProject(p1);
    await seedProject(p3);
    await seedProject(p4, foreignAccountId);
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, p3));
    const request = await input();
    for (const projectIds of [
      [p4],
      ["missing-project"],
      [p3],
      [p1, p1],
      Array.from({ length: 1_001 }, (_, i) => `project-${i}`),
    ]) {
      await expect(
        caller.accountGitPat.create({
          ...request,
          access: { mode: "selected_projects", projectIds },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await assertEmpty();
    const { integrationId } = await caller.accountGitPat.create(request);
    const original = await baseline(integrationId);
    await expect(
      caller.accountGitPat.setAccess({
        ...original,
        access: { mode: "selected_projects", projectIds: [p4] },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await baseline(integrationId)).toEqual(original);
    expect(await grants(integrationId)).toEqual([]);
  });

  it("reports grants of deleting projects separately and repairs them through revision-fenced setAccess", async () => {
    await connect();
    const { caller: viewer } = await otherActor(true);
    await seedProject(p1);
    await seedProject(p3, accountId, "closing-site");
    const { integrationId } = await caller.accountGitPat.create({
      ...(await input([alpha, beta])),
      access: { mode: "selected_projects", projectIds: [p1, p3] },
    });
    const pair = (read: { lifecycleRevision: number; accessRevision: number }) => ({
      accountId,
      integrationId,
      lifecycleRevision: read.lifecycleRevision,
      accessRevision: read.accessRevision,
    });
    const stale = await baseline(integrationId);
    expect(await detail(integrationId)).toMatchObject({
      grantedProjectIds: [p3, p1],
      unavailableGrants: [],
    });
    await caller.accountGitPat.refresh(stale);

    const live = await detail(integrationId);
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, p3));
    const blocked = await detail(integrationId);
    expect(blocked).toEqual({
      ...live,
      grantedProjectIds: [p1],
      unavailableGrants: [{ projectId: p3, projectSlug: "closing-site" }],
    });
    expect(pair(blocked)).toEqual({ ...stale, lifecycleRevision: stale.lifecycleRevision + 1 });
    await expect(viewer.accountGitPat.get({ accountId, integrationId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await viewer.accountGitPat.list({ accountId })).toEqual([
      { id: integrationId, gitProvider: "github", status: "verified" },
    ]);

    const invalidGrants = { code: "BAD_REQUEST", message: "git_pat_invalid_grants" };
    await expect(caller.accountGitPat.refresh(pair(blocked))).rejects.toMatchObject(invalidGrants);
    await expect(
      caller.accountGitPat.editRepositories({ ...pair(blocked), repoUrls: [alpha, gamma] }),
    ).rejects.toMatchObject(invalidGrants);
    await expect(
      caller.accountGitPat.setAccess({
        ...stale,
        access: { mode: "selected_projects", projectIds: [p1] },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: "git_pat_changed" });
    expect(await detail(integrationId)).toEqual(blocked);
    expect(await grants(integrationId)).toEqual([{ projectId: p3 }, { projectId: p1 }]);

    await caller.accountGitPat.setAccess({
      ...pair(blocked),
      access: { mode: "selected_projects", projectIds: [p1] },
    });
    const repaired = await detail(integrationId);
    expect(repaired).toMatchObject({
      accessMode: "selected_projects",
      grantedProjectIds: [p1],
      unavailableGrants: [],
      lifecycleRevision: blocked.lifecycleRevision,
      accessRevision: blocked.accessRevision + 1,
    });
    expect(await grants(integrationId)).toEqual([{ projectId: p1 }]);
    await expect(caller.accountGitPat.refresh(pair(repaired))).resolves.toEqual({ integrationId });

    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, p1));
    const sole = await detail(integrationId);
    expect(sole).toMatchObject({
      accessMode: "selected_projects",
      grantedProjectIds: [],
      unavailableGrants: [{ projectId: p1, projectSlug: p1 }],
    });
    await expect(caller.accountGitPat.refresh(pair(sole))).rejects.toMatchObject(invalidGrants);
    await caller.accountGitPat.setAccess({
      ...pair(sole),
      access: { mode: "selected_projects", projectIds: [] },
    });
    expect(await detail(integrationId)).toMatchObject({
      accessMode: "selected_projects",
      grantedProjectIds: [],
      unavailableGrants: [],
      lifecycleRevision: sole.lifecycleRevision,
      accessRevision: sole.accessRevision + 1,
    });
    expect(await grants(integrationId)).toEqual([]);

    await caller.accountGitPat.setAccess({
      ...(await baseline(integrationId)),
      access: { mode: "all_projects" },
    });
    expect(await detail(integrationId)).toMatchObject({
      accessMode: "all_projects",
      grantedProjectIds: [],
      unavailableGrants: [],
    });
  });

  it("lets a member see coarse inventory and project-scoped matches, not admin details or writes", async () => {
    await connect();
    const { caller: viewer } = await otherActor(true);
    await seedProject(p1);
    await seedProject(p2);
    const matched = await attach(p1, "42");
    await attach(p2, "42");
    const request = await input();
    const { integrationId } = await caller.accountGitPat.create({
      ...request,
      access: { mode: "selected_projects", projectIds: [p1] },
    });
    const mutation = await baseline(integrationId);
    const inventory = await viewer.accountGitPat.list({ accountId });
    expect(inventory).toEqual([{ id: integrationId, gitProvider: "github", status: "verified" }]);
    expect(await viewer.accountGitPat.listForProject({ projectId: p1 })).toEqual([
      { id: integrationId, gitProvider: "github", remoteIds: [matched.id] },
    ]);
    expect(await viewer.accountGitPat.listForProject({ projectId: p2 })).toEqual([]);

    send.mockClear();
    const denied = [
      viewer.accountGitPat.probe(request),
      viewer.accountGitPat.create(request),
      viewer.accountGitPat.editRepositories({ ...mutation, repoUrls: [beta] }),
      viewer.accountGitPat.refresh(mutation),
      viewer.accountGitPat.replace({ ...mutation, token: request.token }),
      viewer.accountGitPat.setAccess({ ...mutation, access: { mode: "all_projects" } }),
      viewer.accountGitPat.remove(mutation),
      viewer.accountGitPat.get({ accountId, integrationId }),
      viewer.accountGitPat.previewImpact({ accountId, integrationId }),
    ];
    await Promise.all(
      denied.map((call) => expect(call).rejects.toMatchObject({ code: "FORBIDDEN" })),
    );
    expect(send).not.toHaveBeenCalled();
    expect(await baseline(integrationId)).toEqual(mutation);
    expect(await grants(integrationId)).toEqual([{ projectId: p1 }]);
  });

  it("rejects cross-account writes, lookup-by-ID and project discovery", async () => {
    await connect();
    const { caller: outsider, organizationId } = await otherActor();
    await seedProject(p1);
    await attach(p1, "42");
    const request = await input();
    const { integrationId } = await caller.accountGitPat.create({
      ...request,
      access: { mode: "all_projects" },
    });
    send.mockClear();
    await expect(outsider.accountGitPat.probe(request)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      outsider.accountGitPat.replace({ ...(await baseline(integrationId)), token: request.token }),
    ).rejects.toThrow();
    await expect(outsider.accountGitPat.list({ accountId })).rejects.toThrow();
    await expect(outsider.accountGitPat.get({ accountId, integrationId })).rejects.toThrow();
    await expect(outsider.accountGitPat.listForProject({ projectId: p1 })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      outsider.accountGitPat.get({ accountId: organizationId, integrationId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      outsider.accountGitPat.remove({
        ...(await baseline(integrationId)),
        accountId: organizationId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(send).not.toHaveBeenCalled();
    expect(await rows()).toMatchObject([{ id: integrationId }]);
  });

  it("projects impact only for granted attached repository identities and previews narrowing without writing", async () => {
    await connect();
    await seedProject(p1);
    await seedProject(p2);
    await seedProject(p3);
    const matched = await attach(p1, "42");
    await attach(p2, "512");
    await attach(p3, "42");
    const { integrationId } = await caller.accountGitPat.create({
      ...(await input([alpha, beta])),
      access: { mode: "selected_projects", projectIds: [p1, p2] },
    });
    const saved = await detail(integrationId);
    const expectedImpact = [{ projectId: p1, remoteId: matched.id, repoUrl: alpha }];
    expect(saved.impact).toMatchObject(expectedImpact);
    const preview = await caller.accountGitPat.previewImpact({
      accountId,
      integrationId,
      repoUrls: [beta, gamma],
    });
    expect(preview).toMatchObject({
      current: expectedImpact,
      proposed: [],
      lost: expectedImpact,
      lifecycleRevision: saved.lifecycleRevision,
      accessRevision: saved.accessRevision,
    });
    const grantPreview = await caller.accountGitPat.previewImpact({
      accountId,
      integrationId,
      access: { mode: "selected_projects", projectIds: [p2] },
    });
    expect(grantPreview).toMatchObject({
      current: expectedImpact,
      proposed: [],
      lost: expectedImpact,
    });
    expect(await detail(integrationId)).toEqual(saved);
  });

  it("binds discovery to project liveness, grant, ID and current generation without activating legacy Git", async () => {
    await connect();
    await seedAccount(db, { id: foreignAccountId, slug: "foreign" });
    await seedProject(p1);
    await seedProject(p2);
    await seedProject(p3);
    await seedProject(p4, foreignAccountId);
    await attach(p1, "42");
    await attach(p2, "222");
    await attach(p3, "42");
    await attach(p4, "42", alpha, foreignAccountId);
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, p3));
    const request = await input();
    const { integrationId } = await caller.accountGitPat.create({
      ...request,
      access: { mode: "selected_projects", projectIds: [p1] },
    });
    const setup = () =>
      readEligibleAccountPats(db, {
        accountId,
        projectId: null,
        provider: "github",
        origin,
        repoUrlKey: "github.com/team/alpha",
      });
    expect(await setup()).toEqual([]);
    expect(await eligible(p1)).toMatchObject([{ integrationId, envelope: request.token.envelope }]);
    expect(await eligible(p2)).toEqual([]);
    expect(await eligible(p1, "222")).toEqual([]);
    expect(
      await readEligibleAccountPats(db, {
        accountId,
        projectId: p1,
        provider: "github",
        origin,
        repoUrlKey: "github.com/team/alpha",
      } as never),
    ).toEqual([]);
    expect(await eligible(p1, "42", gitlabOrigin)).toEqual([]);
    for (const id of [p3, p4, "missing-project"]) expect(await eligible(id)).toEqual([]);
    await caller.accountGitPat.setAccess({
      ...(await baseline(integrationId)),
      access: { mode: "all_projects" },
    });
    expect(await setup()).toMatchObject([{ integrationId }]);
    expect(await eligible(p2, "222")).toEqual([]);
    expect(await caller.accountGitPat.listForProject({ projectId: p2 })).toEqual([]);
    for (const id of [p3, p4, "missing-project"]) expect(await eligible(id)).toEqual([]);

    await db.insert(accountIntegrations).values({
      id: "native-slack",
      accountId,
      provider: "slack",
      displayName: "Native Slack",
    });
    const nativeDirectory = await caller.directory.listAccountIntegrations({ accountId });
    expect(nativeDirectory.map((entry) => entry.id)).toEqual(["native-slack"]);
    const projectDirectory = await caller.directory.listProjectIntegrations({ projectId: p1 });
    expect(projectDirectory.integrations.some((entry) => entry.id === integrationId)).toBe(false);
    await expect(caller.directory.getAccountIntegration({ id: integrationId })).rejects.toThrow();
    expect(
      await resolveTargetConnection(
        db,
        { accountId, projectId: p1, provider: "github", repoUrl: alpha, forgeRepoId: "42" },
        { hasPat: false },
      ),
    ).toMatchObject({ candidates: [], connection: { ready: false } });
    expect(
      await db.select().from(integrationChangeEvents).orderBy(integrationChangeEvents.id),
    ).toMatchObject([
      {
        accountId,
        integrationId,
        provider: "git_pat",
        kind: "bound",
        lifecycleRevision: 0,
        accessRevision: 0,
        consumedAt: null,
      },
      {
        accountId,
        integrationId,
        provider: "git_pat",
        kind: "access_changed",
        lifecycleRevision: 0,
        accessRevision: 1,
        consumedAt: null,
      },
    ]);
    expect(await db.select().from(projectWebhookReconciles)).toEqual([]);

    await putSealedSecret(db, { accountId, ...slot(integrationId), ...(await token(secondToken)) });
    expect(await verifiedPatCoverage(db, accountId, integrationId)).toEqual([]);
    expect(await setup()).toEqual([]);
    expect(await eligible(p1)).toEqual([]);
    expect(await caller.accountGitPat.listForProject({ projectId: p1 })).toEqual([]);
  });

  it("keeps the project remotes contract typed but unserved until the cutover", async () => {
    expect(
      Object.keys(appRouter._def.procedures).filter((path) => path.startsWith("projectRemotes.")),
    ).toEqual([]);
    expect(await caller.remoteCutover.surfaces()).toEqual({
      remotes: false,
      removal: false,
      recovery: false,
      branchEditing: false,
      hooks: false,
      forge: false,
    });
    // A fully mounted contract reports every group; a partial mount reports only whole groups.
    const mounted = Object.fromEntries(
      Object.keys(projectRemotesRouter._def.procedures).map((name) => [
        `projectRemotes.${name}`,
        {},
      ]),
    );
    expect(remoteSurfaces(mounted)).toEqual({
      remotes: true,
      removal: true,
      recovery: true,
      branchEditing: true,
      hooks: true,
      forge: true,
    });
    const withoutRecovery = Object.fromEntries(
      Object.entries(mounted).filter(([path]) => path !== "projectRemotes.reverify"),
    );
    expect(remoteSurfaces(withoutRecovery)).toEqual({
      remotes: true,
      removal: true,
      recovery: false,
      branchEditing: true,
      hooks: true,
      forge: true,
    });
    const partial = Object.fromEntries(
      Object.entries(mounted).filter(([path]) => path !== "projectRemotes.remove"),
    );
    expect(remoteSurfaces(partial)).toEqual({
      remotes: true,
      removal: false,
      recovery: true,
      branchEditing: true,
      hooks: true,
      forge: true,
    });
    const statuses: number[] = [];
    const client = createTRPCClient<AppRouter>({
      links: [
        httpLink({
          url: "http://test.local/trpc",
          transformer: superjson,
          fetch: async (url, init) => {
            const response = await fetchRequestHandler({
              endpoint: "/trpc",
              req: new Request(url, init),
              router: appRouter,
              createContext: () => ctx,
            });
            statuses.push(response.status);
            return response;
          },
        }),
      ],
    });
    await expect(client.projectRemotes.list.query({ accountId })).rejects.toMatchObject({
      data: { code: "NOT_FOUND" },
    });
    await expect(
      client.projectRemotes.coverage.query({ accountId, repoUrl: alpha }),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
    expect(statuses).toEqual([404, 404]);
  });

  it("returns no secret or raw diagnostic through the HTTP error formatter", async () => {
    await connect();
    const request = await input();
    const sentinel = "provider-authorization-url-secret";
    send.mockImplementation(async (...args) => ({
      ...(await acceptRuntimeCommand(...args)),
      result: {
        ok: false,
        error: {
          class: "forbidden",
          message: sentinel,
          diagnostic: `https://forge.example.test/${sentinel}`,
        },
      },
    }));
    const responses: string[] = [];
    const client = createTRPCClient<AppRouter>({
      links: [
        httpLink({
          url: "http://test.local/trpc",
          transformer: superjson,
          fetch: async (url, init) => {
            const response = await fetchRequestHandler({
              endpoint: "/trpc",
              req: new Request(url, init),
              router: appRouter,
              createContext: () => ctx,
            });
            responses.push(await response.clone().text());
            return response;
          },
        }),
      ],
    });
    await expect(client.accountGitPat.create.mutate(request)).rejects.toThrow();
    expect(responses).toHaveLength(1);
    expect(responses[0]).not.toContain(sentinel);
    expectNoEnvelope(responses, request.token.envelope);
    await assertEmpty();
  });

  it("prepares outside the transaction and rolls back a verified insert with the caller's work", async () => {
    await connect();
    await seedProject(p1);
    const request = await input();
    const witness = await prepareVerifiedPat(db, { ...request, actorUserId });
    await assertEmpty();
    const rollback = new Error("cancel onboarding transaction");
    await expect(
      db.transaction(async (tx) => {
        const { integrationId } = await insertVerifiedPat(tx, witness, {
          actorUserId,
          requireOwner: true,
          access: { mode: "selected_projects", projectIds: [p1] },
        });
        expect(await verifiedPatCoverage(tx, accountId, integrationId)).toMatchObject([
          { forgeRepoId: "42" },
        ]);
        const [grant] = await tx
          .select()
          .from(accountIntegrationProjects)
          .where(
            and(
              eq(accountIntegrationProjects.accountIntegrationId, integrationId),
              eq(accountIntegrationProjects.projectId, p1),
            ),
          );
        expect(grant).toBeDefined();
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(send).toHaveBeenCalledTimes(1);
    await assertEmpty();
  });
});
