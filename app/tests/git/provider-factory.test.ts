import {
  forgeFailureDetail,
  forgeFailureReason,
  providerErrorCause,
} from "@/server/engine/chat-failure-copy";
import { repositoryServingRuntimeSql } from "@/server/runtime/repository-reach";
import { credentialAccountTokenRef } from "@/server/app-secrets/credential-accounts";
import * as effectProviderDispatch from "@/server/task-state/effects/provider-dispatch";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { executeDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { withProviderSendBinder } from "@/server/git/provider-send-binder";
import { resolvedCredentialIdentity } from "@/server/git/credential-identity";
import { runForgeDueUnit, forgeDueCall, forgeDueAdmission } from "@/server/git/forge-retry";
import { prReconciles } from "@/server/db/schema";
import { prepareEffectClaims } from "@/server/task-state/effects/claim";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { ExternalAdmissionSupersededError } from "@/server/external-failure";
import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import { userCredentialFence } from "@/server/git/user-credential-fence";
import {
  withExternalEffect,
  assertEffectExternalOperation,
  prepareEffectExternalOperation,
  runEffectExternalOperation,
  effectExternalFailure,
  externalEffectAdmissionSql,
  captureEffectExternalOperation,
} from "@/server/task-state/effects/external";
import {
  externalEffectKeysSql,
  externalEffectSuppressedSql,
  externalEffectCoarseObservationSql,
  externalEffectObservationSql,
} from "@/server/task-state/effects/external-selection";
import { externalCauseGate, clearExternalFailureCause } from "@/server/external-failure";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import { taskEffects } from "@/server/db/schema";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import {
  credentialKeyFor,
  repositoryScopeKey,
  externalFailureReport,
  recordExternalFailure,
} from "@/server/external-failure";

import { ulid } from "ulid";
import { setProjectProblemSourcesForTests } from "@/server/git/connection";
import { externalFailureBlockedWork, externalFailureCauses } from "@/server/db/schema";
import * as providerDispatch from "@/server/db/provider-dispatch-lease";
import { readRepositoryPullRequestStatus } from "@/server/engine/results/repository-evidence";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { randomUUID } from "node:crypto";
import { configureForgeAutomationFixture, forgeGitlabNote } from "../helpers/forge-routing";
import { normalizeGitlab } from "@/server/integrations/forge/gitlab/normalize";
import { createForgeRoutingProvider } from "@/server/integrations/forge/routing-provider";
import { createForgeSendPreparer } from "@/server/integrations/forge/send-evidence";
import { createForgePrivateAccess } from "@/server/integrations/forge/private-access";
import { defaultForgeRoutingClientFactory } from "@/server/integrations/forge/routing-provider";
import { projectLoopEvents } from "@/server/integrations/routing/event-projection";
import {
  prepareInboxAdmissionAccount,
  admitInboxOccurrence,
} from "@/server/integrations/routing/admission";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { getIntegrationProvider } from "@/server/integrations/routing/registry";
import { integrationInboxDeliveries, integrationOutbox, taskChannels } from "@/server/db/schema";
import { must } from "../helpers/assert";
import { fakeForgeClient, forgeAuthority } from "../helpers/forge-routing";
import { createForgeRuntimeProvider, type RuntimeGitProvider } from "@/server/git/provider";
import { lockForgeProjectConnection } from "@/server/integrations/forge/state-facts";
import {
  freezeForgeProjectConnection,
  freezeForgeConnection,
} from "@/server/integrations/forge/authority";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { encryptAppSecret, encryptGitlabInstanceSecret } from "@/server/app-secrets";
import { onPullRequestReady } from "@/server/git/pr-hooks";
import { findLinkedForgeActor } from "@/server/git/linked-user";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { GithubAppApiError } from "@/server/git/github-app/client";
import { WebhookAdminUnavailableError } from "@/server/git/errors";
import { bindingMatches, normalizeGitHubRepoUrl } from "@/lib/sealed-secret";
import {
  setGitCredentialResolverForTests,
  resolveGitCredential,
  currentCredentialAuthority,
  resolveOptionalGitCredential,
  resolveGitCredentialForSnapshot,
  type GitCredentialOp,
} from "@/server/git/credentials";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { gitTokenBinding, runtimeEnvBinding } from "@/lib/sealed-secret";
import { projectRepoSelection, RepoNotReadyError, RepoRequiredError } from "@/server/engine/repo";
import { selectRuntimeForProviderOp } from "@/server/engine/runtime-pinning";
import { runtimeDispatchRefusal } from "@/server/git/runtime-required";
import {
  GitProviderError,
  GitProviderMergeRacedError,
  GitProviderMergeRefusedError,
  GitProviderMergeTargetChangedError,
  GitProviderRateLimitedError,
} from "@/server/git/errors";
import {
  classifyExternalFailure,
  isTransientProviderError,
} from "@/server/external-failure/classify";
import {
  RuntimeRequiredError,
  createGitProviderForProject,
  createGitProviderForSnapshot,
  createGitlabHostProvider,
  createForgeUserLookupProvider,
} from "@/server/git/provider";
import { parseGitLabRepoUrl } from "@/server/git/repo-url";
import {
  gitReviewRequests,
  roles,
  workflows,
  credentialAccounts,
  accountIntegrations,
  githubAppInstallationReconciles,
  users,
  projects,
  members,
  secrets,
  runtimes,
  tasks,
} from "@/server/db/schema";
import {
  CommandAckLostError,
  CommandNotDispatchedError,
  registerStubRuntimeSocket,
  sendCommandWithAckLocal,
} from "@/server/runtime/connection";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  RUNTIME_PROTOCOL_VERSION,
  REPOSITORY_EDITOR_READS_CAPABILITY,
  providerOpResultSchemas,
  type ProviderOpResult,
} from "@/server/runtime/protocol";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  seedAccount,
  seedProjectGitToken,
  sealTestSecret,
  openTestSecret,
} from "../helpers/secrets";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  acceptRuntimeCommand,
  runSendBoundary,
  wireEnvelopeOf,
} from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
const ACCOUNT = "provider-account";
const PROJECT = "provider-project";
const TASK = "provider-task";
const REPO = "https://github.com/a/b";
const PIN = "runtime-z";
const FALLBACK = "runtime-a";
const DEDICATED = "runtime-0-dedicated";
let result: ProviderOpResult = { ok: true, value: { exists: true } };

beforeAll(async () => {
  ({ db, pglite } = await createTestDatabase());
  await seedAccount(db, { id: ACCOUNT, slug: ACCOUNT });
  await seedAccount(db, { id: "foreign", slug: "foreign" });
  await db.insert(projects).values({
    id: PROJECT,
    accountId: ACCOUNT,
    slug: "product",
    repoUrl: REPO,
    defaultBranch: "main",
    gitProvider: "github",
  });
  await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
  for (const id of [PIN, FALLBACK]) await createTestRuntime(db, { id, accountId: ACCOUNT });
  await createTestRuntime(db, { id: "runtime-foreign", accountId: "foreign" });
  await db
    .insert(users)
    .values({ id: "provider-user", name: "Member", email: "provider-member@example.test" });
  await createTestRuntime(db, {
    id: DEDICATED,
    accountId: ACCOUNT,
    assigneeUserId: "provider-user",
  });
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: TASK,
      projectId: PROJECT,
      number: 1,
      title: "Provider task",
      slug: "provider-task",
      content: "",
      createdBy: "provider-user",
      runtimeId: PIN,
      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: "provider-create",
    ingress: "browser",
    receipt: { scope: "project", scopeId: PROJECT },
  });
});
afterAll(async () => {
  await destroyTestDatabase(pglite);
});
afterEach(() => {
  setGitCredentialResolverForTests(null);
});
beforeEach(async () => {
  await db.delete(externalFailureCauses);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    const ack = await acceptRuntimeCommand(...args);
    if (args[1].type !== "ProviderOp") throw new Error("Expected ProviderOp");
    return { ...ack, result: providerOpResultSchemas[args[1].op.type].parse(result) };
  });
  result = { ok: true, value: { exists: true } };
  await db.update(runtimes).set({ status: "disconnected" });
  await db.update(tasks).set({ runtimeId: PIN }).where(eq(tasks.id, TASK));
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, PROJECT));
  for (const runtimeId of [PIN, FALLBACK])
    await connectTestRuntime(db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, []),
    });
});

async function snapshot(
  repoUrl = REPO,
  provider: "github" | "gitlab" = "github",
  forgeRepoId: string | null = "7",
) {
  return createGitProviderForSnapshot(db, {
    accountId: ACCOUNT,
    provider,
    repoUrl,
    forgeRepoId,
    envelope: (await sealTestSecret(db, ACCOUNT, "synthetic-token", gitTokenBinding(repoUrl)))
      .envelope,
    taskId: TASK,
    actor: null,
  });
}

/** A fresh stub socket for the runtime advertising exactly these capabilities. */
async function reconnectWith(runtimeId: string, capabilities: string[]) {
  await connectTestRuntime(db, runtimeId, {
    session: registerStubRuntimeSocket(runtimeId, capabilities),
  });
}

describe("runtime provider selection", () => {
  it("certifies runtime loss after PR lookup before CREATE and retries after reconnect", async () => {
    const git = await snapshot();
    result = { ok: true, value: [] };
    await expect(
      git.findPullRequests({ headBranch: "feature", baseBranch: "main" }),
    ).resolves.toEqual([]);
    await db.update(runtimes).set({ status: "disconnected" });
    const input = { headBranch: "feature", baseBranch: "main", title: "PR" };
    await expect(git.createPullRequest(input)).rejects.toMatchObject({
      name: "RuntimeRequiredError",
      mutationUnsent: true,
    });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    await reconnectWith(PIN, []);
    result = {
      ok: true,
      value: {
        id: "1",
        number: 1,
        webUrl: "https://github.com/o/r/pull/1",
        headSha: "a".repeat(40),
        sourceRepositoryId: "7",
        targetRepositoryId: "7",
      },
    };
    await expect(git.createPullRequest(input)).resolves.toMatchObject({ id: "1" });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
      new CommandNotDispatchedError("Socket lost"),
    );
    await expect(git.createPullRequest(input)).rejects.toMatchObject({
      name: "RuntimeRequiredError",
      mutationUnsent: true,
    });
  });

  it.each(["before socket selection", "after socket selection", "offline at fence"] as const)(
    "certifies a selected runtime refusal %s and retries CREATE",
    async (point) => {
      const git = await snapshot();
      const input = { headBranch: "feature", baseBranch: "main", title: "PR" };
      result = { ok: true, value: [] };
      await expect(git.findPullRequests(input)).resolves.toEqual([]);
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        if (point === "before socket selection") await reconnectWith(args[0], []);
        return sendCommandWithAckLocal(
          args[0],
          wireEnvelopeOf(args),
          args[2],
          undefined,
          args[3],
          async () => {
            if (point === "after socket selection") await reconnectWith(args[0], []);
            if (point === "offline at fence")
              await db
                .update(runtimes)
                .set({ status: "disconnected" })
                .where(eq(runtimes.id, args[0]));
          },
          args[6],
        );
      });
      await expect(git.createPullRequest(input)).rejects.toMatchObject({
        name: "RuntimeRequiredError",
        mutationUnsent: true,
        cause: {
          name: point === "offline at fence" ? "RuntimeRequiredError" : "SessionSupersededError",
        },
      });
      await reconnectWith(PIN, []);
      result = {
        ok: true,
        value: {
          id: "1",
          number: 1,
          webUrl: "https://github.com/o/r/pull/1",
          headSha: "a".repeat(40),
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
        },
      };
      await expect(git.createPullRequest(input)).resolves.toMatchObject({ id: "1" });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    "aborted before preparation",
    "aborted during preparation",
    "expired during preparation",
    "aborted at fence",
    "expired at fence",
    "expired at descriptor fence",
  ] as const)("certifies CREATE %s and allows a fresh admission", async (point) => {
    const credential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "provider_write",
      actor: null,
    });
    const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
    const input = { headBranch: "feature", baseBranch: "main", title: "PR" };
    result = { ok: true, value: [] };
    await expect(git.findPullRequests(input)).resolves.toEqual([]);
    await withNativeClock(async (clock) => {
      const abort = new AbortController();
      const deadlineAt = clock.now() + 20_000;
      const send = vi.fn();
      if (point === "aborted before preparation") abort.abort();
      if (point.endsWith("during preparation")) {
        setGitCredentialResolverForTests(() => {
          if (point === "aborted during preparation") abort.abort();
          else clock.advance(20_001);
          return Promise.resolve(credential);
        });
      }
      const atFence = point.endsWith("fence");
      if (atFence) {
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          if (point === "aborted at fence") abort.abort();
          else clock.advance(20_001);
          if (point === "expired at descriptor fence") {
            const authority = must(args[3], "provider authority missing");
            const policy = must(args[6]?.policy, "provider policy missing");
            await executeDispatchPolicy({ db, authority }, policy, send);
          } else await runSendBoundary(args, send);
          throw new Error("expired admission dispatched");
        });
      }
      await expect(
        git.createPullRequest(input, { deadlineAt, signal: abort.signal }),
      ).rejects.toMatchObject({
        errorClass: "deadline",
        mutationUnsent: true,
      });
      expect(send).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(atFence ? 2 : 1);
      setGitCredentialResolverForTests(null);
      result = {
        ok: true,
        value: {
          id: "1",
          number: 1,
          webUrl: "https://github.com/o/r/pull/1",
          headSha: "a".repeat(40),
          sourceRepositoryId: "7",
          targetRepositoryId: "7",
        },
      };
      await expect(git.createPullRequest(input)).resolves.toMatchObject({ id: "1" });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(atFence ? 3 : 2);
    });
  });

  it("does not certify a received CREATE deadline without provider no-send evidence", async () => {
    result = { ok: false, error: { class: "deadline", message: "timed out" } };
    const git = await snapshot();
    await expect(
      git.createPullRequest({ headBranch: "feature", baseBranch: "main", title: "PR" }),
    ).rejects.toMatchObject({
      errorClass: "deadline",
      mutationUnsent: false,
    });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      rejection: new CommandAckRejectedError("create", "secret_unavailable"),
      errorClass: "transient",
      unsent: true,
    },
    {
      rejection: new CommandAckRejectedError(
        "create",
        "runtime redaction registry is full",
        "redaction_capacity_exceeded",
      ),
      errorClass: "redaction_capacity_exceeded",
      unsent: true,
    },
    {
      rejection: new CommandAckRejectedError("create", "command handler panicked"),
      errorClass: "ambiguous",
      unsent: false,
    },
  ])(
    "certifies only known pre-execution CREATE ACK refusals ($rejection.ackError)",
    async ({ rejection, errorClass, unsent }) => {
      const git = await snapshot();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await acceptRuntimeCommand(...args);
        throw rejection;
      });
      await expect(
        git.createPullRequest({ headBranch: "feature", baseBranch: "main", title: "PR" }),
      ).rejects.toMatchObject({ errorClass, mutationUnsent: unsent });
    },
  );

  it("certifies typed credential issuance failures before the CREATE send", async () => {
    const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
    const error = new GitProviderError("Installation token request failed", 503, "transient");
    setGitCredentialResolverForTests(() => Promise.reject(error));
    await expect(
      git.createPullRequest({ headBranch: "feature", baseBranch: "main", title: "PR" }),
    ).rejects.toMatchObject({ errorClass: "transient", mutationUnsent: true });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("certifies a provider lease preparation timeout before handing a command to the runtime", async () => {
    const git = await snapshot();
    const lease = vi
      .spyOn(effectProviderDispatch, "leaseCurrentEffectProviderAttempt")
      .mockRejectedValueOnce(Object.assign(new Error("lock timeout"), { code: "55P03" }));
    try {
      await expect(git.checkBranch("main")).rejects.toMatchObject({
        name: "UnsentDispatchContentionError",
        site: "provider preparation",
        contentionKind: "55P03",
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      await expect(git.checkBranch("main")).resolves.toEqual({ exists: true });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    } finally {
      lease.mockRestore();
    }
  });

  it.each(["local", "descriptor"] as const)(
    "certifies unsent contention at the %s provider fence, not after callback invocation",
    async (mode) => {
      const git = await snapshot();
      const contention = Object.assign(new Error("lock timeout"), { code: "55P03" });
      const send = vi.fn();
      let blocked = true;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const authority = args[3];
        const fence = args[6];
        if (!authority || !fence) throw new Error("provider fence missing");
        const held = blocked
          ? vi.spyOn(authority, "assertHeld").mockRejectedValueOnce(contention)
          : undefined;
        try {
          const dispatch = () => {
            send();
            throw contention;
          };
          if (mode === "descriptor") {
            if (!fence.policy) throw new Error("provider descriptor missing");
            await executeDispatchPolicy({ db, authority }, fence.policy, dispatch);
          } else await runSendBoundary(args, dispatch);
          throw new Error("expected contention");
        } finally {
          held?.mockRestore();
        }
      });
      await expect(git.checkBranch("main")).rejects.toMatchObject({
        name: "UnsentDispatchContentionError",
        site: "provider dispatch fence",
        contentionKind: "55P03",
      });
      expect(send).not.toHaveBeenCalled();
      blocked = false;
      await expect(git.checkBranch("main")).rejects.toBe(contention);
      expect(contention).not.toBeInstanceOf(UnsentDispatchContentionError);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it("normalizes a missing GitLab registration lookup before its send binder observes it", async () => {
    await reconnectWith(PIN, []);
    const git = await snapshot("https://gitlab.com/acme/api", "gitlab");
    result = {
      ok: false,
      error: { class: "not_found", message: "Lookup resource unavailable", httpStatus: 404 },
    };
    const observed: GitProviderError["errorClass"][] = [];
    await withProviderSendBinder(
      {
        tracks: () => true,
        run: async (_input, send) => {
          try {
            return await send();
          } catch (error) {
            if (error instanceof GitProviderError) observed.push(error.errorClass);
            throw error;
          }
        },
      },
      async () => {
        await expect(
          git.findWebhookRegistration({
            registrationId: randomUUID(),
            webhookUrl: "https://unc.test/hook",
          }),
        ).rejects.toMatchObject({ errorClass: "ambiguous", statusCode: 404 });
      },
    );
    expect(observed).toEqual(["ambiguous"]);
  });

  it("never dispatches a mutation through a read-only reconciliation provider", async () => {
    const git = await createGitProviderForProject(db, {
      projectId: PROJECT,
      actor: null,
      readOnly: true,
    });
    await expect(
      git.mergePullRequest({
        number: 1,
        expectedHeadSha: "a".repeat(40),
        expectedBaseBranch: "main",
      }),
    ).rejects.toMatchObject({ errorClass: "forbidden" });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("dispatches signing fields to the pinned runtime", async () => {
    await reconnectWith(PIN, []);
    await reconnectWith(FALLBACK, []);
    result = { ok: true, value: { id: "17", signed: true } };
    const git = await snapshot("https://gitlab.example.test/team/repo", "gitlab");
    const input = {
      webhookUrl: "https://cp.test/hook",
      secret: "legacy",
      signingSecret: "signing-placeholder",
    };
    await expect(git.createWebhook(input)).resolves.toEqual({ id: "17", signed: true });
    const call = vi.mocked(sendRuntimeCommand).mock.lastCall;
    expect(call?.[0]).toBe(PIN);
    expect(call?.[1]).toMatchObject({ op: { type: "registerWebhook", ...input } });

    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
      new CommandNotDispatchedError("Socket lost"),
    );
    await expect(git.createWebhook(input)).rejects.toBeInstanceOf(RuntimeRequiredError);
    expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(2);
  });

  it("dispatches deferred registration to the pinned runtime", async () => {
    await reconnectWith(PIN, []);
    await reconnectWith(FALLBACK, []);
    result = { ok: true, value: { id: "17", signed: true, pendingActivation: true } };
    const git = await snapshot("https://gitlab.example.test/team/repo", "gitlab");
    const input = {
      webhookUrl: "https://cp.test/hook",
      secret: "legacy",
      signingSecret: "whsec_candidate",
      deferActivation: true,
    };
    await expect(git.createWebhook(input)).resolves.toEqual(result.value);
    const call = vi.mocked(sendRuntimeCommand).mock.lastCall;
    expect(call?.[0]).toBe(PIN);
    expect(call?.[1]).toMatchObject({ op: { type: "registerWebhook", ...input } });

    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
      new CommandNotDispatchedError("Socket lost"),
    );
    await expect(git.createWebhook(input)).rejects.toBeInstanceOf(RuntimeRequiredError);
  });

  it("dispatches disabled configuration with a legacy secret", async () => {
    await reconnectWith(PIN, []);
    await reconnectWith(FALLBACK, []);
    const git = await snapshot("https://gitlab.example.test/team/repo", "gitlab");
    const input = {
      webhookId: "17",
      webhookUrl: "https://cp.test/hook",
      secret: "legacy",
      disabled: true,
    };
    result = { ok: true, value: null };
    await git.updateWebhookEvents(input);
  });

  it("dispatches branch-rule reads", async () => {
    await reconnectWith(PIN, []);
    await reconnectWith(FALLBACK, []);
    result = { ok: true, value: { requiresSignedCommits: null } };
    await expect((await snapshot()).branchRules("release/next")).resolves.toEqual({
      requiresSignedCommits: null,
    });
    expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
      op: { type: "branch_rules", branch: "release/next" },
    });
  });

  it("prefers a connected account-serving pin without changing it", async () => {
    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK })).id).toBe(
      PIN,
    );
    expect((await db.select().from(tasks).where(eq(tasks.id, TASK)))[0]?.runtimeId).toBe(PIN);
  });
  it("falls back while the pin is offline and leaves the pin unchanged", async () => {
    await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, PIN));
    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK })).id).toBe(
      FALLBACK,
    );
    expect((await db.select().from(tasks).where(eq(tasks.id, TASK)))[0]?.runtimeId).toBe(PIN);
  });
  it("refuses the wrong account even when its runtime is connected and pinned", async () => {
    await db.update(runtimes).set({ status: "disconnected" });
    await connectTestRuntime(db, "runtime-foreign");
    await db.update(tasks).set({ runtimeId: "runtime-foreign" }).where(eq(tasks.id, TASK));
    await expect(
      selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK }),
    ).rejects.toBeInstanceOf(RuntimeRequiredError);
  });
  it("prefers Shared for account work and an eligible live Dedicated pin for task work", async () => {
    await connectTestRuntime(db, DEDICATED);
    const sqlElection = async (pin: string | null) => {
      const result = await db.execute<{ id: string }>(
        sql`SELECT ${repositoryServingRuntimeSql(sql`${ACCOUNT}`, pin === null ? null : sql`${pin}`)} AS id`,
      );
      return result.rows[0]?.id;
    };

    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT })).id).toBe(FALLBACK);
    expect(await sqlElection(null)).toBe(FALLBACK);

    await db.update(tasks).set({ runtimeId: DEDICATED }).where(eq(tasks.id, TASK));
    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK })).id).toBe(
      DEDICATED,
    );
    expect(await sqlElection(DEDICATED)).toBe(DEDICATED);

    await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, DEDICATED));
    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK })).id).toBe(
      FALLBACK,
    );
    expect(await sqlElection(DEDICATED)).toBe(FALLBACK);
  });
  it("falls back from a connected pin owned by another replica", async () => {
    await connectTestRuntime(db, PIN, { localReady: false });
    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK })).id).toBe(
      FALLBACK,
    );
    await connectTestRuntime(db, FALLBACK, { localReady: false });
    await expect(
      selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK }),
    ).rejects.toBeInstanceOf(RuntimeRequiredError);
  });
  it("rejects stale connection leases", async () => {
    await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
    await expect(selectRuntimeForProviderOp(db, { accountId: ACCOUNT })).rejects.toThrow(
      "Connect a runtime to reach the repository.",
    );
  });
});

describe("runtime dispatch guard", () => {
  const RT = { id: "rt-1", name: "laptop" };
  const holds = {
    connected: () => Promise.resolve(true),
    sessionReady: () => true,
    servesAccount: () => Promise.resolve(true),
  };
  it.each([
    ["removed", undefined, holds, "Runtime rt-1 was removed before the repository operation ran."],
    [
      "offline",
      RT,
      { ...holds, connected: () => Promise.resolve(false) },
      "Runtime laptop is offline. Reconnect it to reach the repository.",
    ],
    [
      "session superseded",
      RT,
      { ...holds, sessionReady: () => false },
      "Runtime laptop reconnected while the repository operation was dispatched; its session was superseded. Retry.",
    ],
    [
      "account no longer served",
      RT,
      { ...holds, servesAccount: () => Promise.resolve(false) },
      "Runtime laptop no longer serves this organization, so it cannot reach the repository.",
    ],
  ])("names the %s guard", async (_case, runtime, checks, message) => {
    const refusal = await runtimeDispatchRefusal(runtime, "rt-1", checks);
    expect(refusal).toBeInstanceOf(RuntimeRequiredError);
    expect(refusal?.message).toBe(message);
  });
  it("passes when every guard holds", async () => {
    expect(await runtimeDispatchRefusal(RT, "rt-1", holds)).toBeNull();
  });
});

describe("Forge user lookup host provider", () => {
  async function lookup(provider: "github" | "gitlab") {
    const host = provider === "github" ? "github.com" : "gitlab.example.test";
    const { envelope } = await sealTestSecret(
      db,
      ACCOUNT,
      "lookup-token",
      gitTokenBinding(`https://${host}`),
    );
    return createForgeUserLookupProvider(db, {
      accountId: ACCOUNT,
      provider,
      host,
      credential: {
        envelope,
        authScheme: provider === "github" ? "github_token" : "gitlab_private_token",
        principal: provider === "github" ? "github_app" : "gitlab_bot",
        expiresAt: null,
        coverageFence: null,
        authority: null,
      },
    });
  }
  it.each(["github", "gitlab"] as const)(
    "dispatches %s lookup without repository preflight",
    async (provider) => {
      await reconnectWith(FALLBACK, []);
      result = { ok: true, value: { userId: "42", login: "Robot[bot]" } };
      expect(await (await lookup(provider)).resolveUser("robot[bot]")).toEqual({
        userId: "42",
        login: "Robot[bot]",
      });
      const [call] = vi.mocked(sendRuntimeCommand).mock.calls;
      expect(call?.[0]).toBe(FALLBACK);
      expect(call?.[1]).toMatchObject({
        type: "ProviderOp",
        provider,
        repoUrl: provider === "github" ? "https://github.com" : "https://gitlab.example.test",
        op: { type: "resolveUser", login: "robot[bot]" },
      });

      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
    },
  );
});

describe("GitLab host provider", () => {
  async function hostProvider() {
    const { envelope } = await sealTestSecret(
      db,
      ACCOUNT,
      "bot-token",
      gitTokenBinding("https://gitlab.example.test"),
    );
    return createGitlabHostProvider(db, {
      accountId: ACCOUNT,
      host: "gitlab.example.test",
      credential: {
        envelope,
        authScheme: "gitlab_private_token",
        principal: "gitlab_bot",
        expiresAt: null,
        coverageFence: null,
        authority: null,
      },
    });
  }

  it("dispatches a host-scoped lookup", async () => {
    await reconnectWith(FALLBACK, []);
    result = {
      ok: true,
      value: { id: "42", pathWithNamespace: "team/app", defaultBranch: "main" },
    };
    await expect((await hostProvider()).gitlabProjectLookup("team/app")).resolves.toEqual({
      id: "42",
      pathWithNamespace: "team/app",
      defaultBranch: "main",
    });
    const [call] = vi.mocked(sendRuntimeCommand).mock.calls;
    expect(call?.[0]).toBe(FALLBACK);
    expect(call?.[1]).toMatchObject({
      type: "ProviderOp",
      provider: "gitlab",
      repoUrl: "https://gitlab.example.test",
      authScheme: "gitlab_private_token",
      op: { type: "gitlabProjectLookup", path: "team/app" },
    });
  });
});

describe("forge item provider operations", () => {
  it.each(["listForgeItems", "readForgeItem"] as const)(
    "dispatches forge item operation %s",
    async (op) => {
      await reconnectWith(PIN, []);
      await reconnectWith(FALLBACK, []);
      const git = await snapshot();
      const run = () =>
        op === "listForgeItems"
          ? git.listForgeItems({ targetKind: "issue", state: "open" })
          : git.readForgeItem({
              targetKind: "issue",
              number: 13,
              includeConversation: true,
              allowConfidential: false,
            });
      result =
        op === "listForgeItems"
          ? { ok: true, value: { items: [] } }
          : { ok: false, error: { class: "not_found", message: "Missing", httpStatus: 404 } };
      if (op === "listForgeItems") await expect(run()).resolves.toEqual({ items: [] });
      else await expect(run()).rejects.toMatchObject({ errorClass: "not_found" });
      const sent = vi.mocked(sendRuntimeCommand).mock.lastCall;
      expect(sent?.[0]).toBe(PIN);
      expect(sent?.[1]).toMatchObject({
        type: "ProviderOp",
        op: { type: op, expectedRepositoryId: "7" },
      });

      vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
        new CommandNotDispatchedError("Socket lost", {
          missingCapabilities: [],
        }),
      );
      await expect(run()).rejects.toMatchObject({
        name: "RuntimeRequiredError",
      });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
    },
  );
});

describe("comment command provider operations", () => {
  it("dispatches permission reads and issue replies", async () => {
    await reconnectWith(PIN, []);
    await reconnectWith(FALLBACK, []);
    const git = await snapshot();
    result = { ok: true, value: { permission: "write", userId: "42" } };
    await expect(git.getCollaboratorPermission({ login: "writer", userId: "42" })).resolves.toEqual(
      { permission: "write", userId: "42" },
    );
    result = { ok: true, value: { accessLevel: 30 } };
    await expect(git.getMemberAccessLevel({ userId: "42" })).resolves.toEqual({ accessLevel: 30 });
    result = {
      ok: true,
      value: {
        commentId: "19",
        authorId: "42",
        url: "https://github.com/a/b/issues/9#issuecomment-19",
      },
    };
    await git.postComment({ target: { kind: "issue", number: 9 }, body: "Created task" });
    expect(vi.mocked(sendRuntimeCommand).mock.calls.map((call) => [call[0]])).toEqual([
      [PIN],
      [PIN],
      [PIN],
    ]);
    expect(vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[1]).toMatchObject({
      op: {
        type: "postComment",
        expectedRepositoryId: "7",
        target: { kind: "issue", number: 9 },
        body: "Created task",
      },
    });
  });

  it("classifies lost permission ACKs as reads and lost reply ACKs as ambiguous writes", async () => {
    await reconnectWith(FALLBACK, []);
    const git = await snapshot();
    vi.mocked(sendRuntimeCommand).mockRejectedValue(
      new CommandAckLostError({
        runtimeId: FALLBACK,
        commandId: "lost",
        commandType: "ProviderOp",
        dispatchedAt: new Date(),
        message: "ACK lost",
      }),
    );
    await expect(
      git.getCollaboratorPermission({ login: "writer", userId: "42" }),
    ).rejects.toMatchObject({ errorClass: "transient" });
    await expect(git.getMemberAccessLevel({ userId: "42" })).rejects.toMatchObject({
      errorClass: "transient",
    });
    await expect(
      git.postComment({ target: { kind: "issue", number: 9 }, body: "Created task" }),
    ).rejects.toMatchObject({
      errorClass: "ambiguous",
    });
  });
});

describe("stored repository identity", () => {
  it.each([
    { repoUrl: "https://github.com/other/repo", provider: "github" as const, forgeRepoId: null },
    { repoUrl: REPO, provider: "gitlab" as const, forgeRepoId: null },
    { repoUrl: REPO, provider: "github" as const, forgeRepoId: "999" },
  ])("rejects a mismatched factory snapshot %j", async (expectedRepository) => {
    await expect(
      createGitProviderForProject(db, { projectId: PROJECT, actor: null, expectedRepository }),
    ).rejects.toThrow("Project repository changed");
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("allows a null forge id to refine, then rejects a changed known id at dispatch", async () => {
    await db.update(projects).set({ forgeRepoId: "17" }).where(eq(projects.id, PROJECT));
    try {
      const git = await createGitProviderForProject(db, {
        projectId: PROJECT,
        actor: null,
        expectedRepository: { repoUrl: REPO, provider: "github", forgeRepoId: null },
      });
      const dispatch = vi.fn();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, dispatch);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
          result: { ok: true, value: { exists: true } },
        };
      });
      await db.update(projects).set({ forgeRepoId: "18" }).where(eq(projects.id, PROJECT));
      await expect(git.checkBranch("main")).rejects.toThrow("Project repository changed");
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
    }
  });
});

describe("immutable repository identity preparation", () => {
  beforeEach(async () => {
    await db.delete(externalFailureCauses);
  });
  afterEach(async () => {
    await db.delete(externalFailureCauses);
  });
  it.each([null, ""])(
    "repairs a missing stored id (%j) once before snapshot construction",
    async (missing) => {
      await db.update(projects).set({ forgeRepoId: missing }).where(eq(projects.id, PROJECT));
      result = { ok: true, value: { gitProvider: "github", defaultBranch: "main", repoId: "7" } };
      await createGitProviderForProject(db, {
        projectId: PROJECT,
        actor: null,
        expectedRepository: { repoUrl: REPO, provider: "github", forgeRepoId: "7" },
      });
      expect(
        (await db.select().from(projects).where(eq(projects.id, PROJECT)))[0]?.forgeRepoId,
      ).toBe("7");
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expect(await db.select().from(externalFailureCauses)).toEqual([]);
      await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    },
  );
  it.each([false, true])(
    "healthy identity repair adds only one read (reset tombstone=%s)",
    async (tombstone) => {
      await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
      const credential = await resolveGitCredential(db, {
        projectId: PROJECT,
        op: "provider_read",
        actor: null,
      });
      if (tombstone)
        await db.insert(externalFailureCauses).values({
          id: ulid(),
          accountId: ACCOUNT,
          system: "github",
          scopeKey: repositoryScopeKey({ provider: "github", repoUrl: REPO }),
          credentialKey: credentialKeyFor(credential),
          workKind: "forge_repository_id_repair:probe",
          episode: 4,
        });
      result = { ok: true, value: { gitProvider: "github", defaultBranch: "main", repoId: "7" } };
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
        expect(
          counter.queries.filter((q) => /^with external_key/i.test(q.sql.trim())),
        ).toHaveLength(1);
        expect(
          counter.queries.filter((q) =>
            /(?:insert into|update|delete from) "external_failure_/i.test(q.sql),
          ),
        ).toEqual([]);
        // Provider dispatch and identity repair retain their existing business transactions.
        expect(counter.counts().transactions).toBe(2);
        expect(counter.counts().commits).toBe(2);
        expect(counter.counts().writes).toBe(1);
      } finally {
        restore();
      }
      const rows = await db.select().from(externalFailureCauses);
      expect(rows).toHaveLength(tombstone ? 1 : 0);
      if (tombstone) expect(rows[0]?.episode).toBe(4);
    },
  );

  it("resets only identity-repair siblings and promotes unrelated clocks and blocked owners", async () => {
    await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
    const credential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "provider_read",
      actor: null,
    });
    const credentialKey = credentialKeyFor(credential);
    const urlScope = repositoryScopeKey({ provider: "github", repoUrl: REPO });
    const immutableScope = repositoryScopeKey({ provider: "github", repoUrl: REPO, repoId: "7" });
    const failedAt = new Date("2026-11-01T00:00:00Z");
    const ids = {
      urlRepair: ulid(),
      immutableRepair: ulid(),
      unrelated: ulid(),
      otherCredential: ulid(),
    };
    for (const [id, scopeKey, selectedCredential, errorClass, workKind] of [
      [
        ids.urlRepair,
        urlScope,
        credentialKey,
        "repository_id_repair",
        "forge_review_request:request_reviewers",
      ],
      [
        ids.immutableRepair,
        immutableScope,
        credentialKey,
        "repository_id_repair",
        "forge_review_request:request_reviewers",
      ],
      [ids.unrelated, urlScope, credentialKey, "forbidden", "forge_publish:push"],
      [
        ids.otherCredential,
        urlScope,
        "pat:other",
        "repository_id_repair",
        "forge_review_request:request_reviewers",
      ],
    ] as const)
      await db.insert(externalFailureCauses).values({
        id,
        accountId: ACCOUNT,
        system: "github",
        scopeKey,
        credentialKey: selectedCredential,
        workKind,
        errorClass,
        firstFailedAt: failedAt,
        blockedAt: failedAt,
        failureCount: 2,
      });
    await db.insert(externalFailureBlockedWork).values({
      causeId: ids.unrelated,
      workKind: "task_effects",
      workId: "promotion-owner",
      blockedAt: failedAt,
    });
    result = { ok: true, value: { gitProvider: "github", defaultBranch: "main", repoId: "7" } };
    await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
    const rows = await db.select().from(externalFailureCauses);
    expect(rows.find((row) => row.workKind === "forge_repository_id_repair:probe")).toBeUndefined();
    for (const id of [ids.urlRepair, ids.immutableRepair])
      expect(rows.find((row) => row.id === id)?.firstFailedAt).toBeNull();
    expect(rows.find((row) => row.id === ids.otherCredential)?.firstFailedAt).toEqual(failedAt);
    expect(rows.find((row) => row.id === ids.unrelated)).toMatchObject({
      scopeKey: immutableScope,
      firstFailedAt: failedAt,
      blockedAt: failedAt,
      failureCount: 2,
    });
    expect(
      (await db.select().from(externalFailureBlockedWork)).filter(
        (link) => link.causeId === ids.unrelated,
      ),
    ).toMatchObject([{ workId: "promotion-owner", blockedAt: failedAt }]);
  });

  it.each(["failure", "rotation"] as const)(
    "rolls back identity after a concurrent %s and retries under fresh authority",
    async (change) => {
      await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
      const credential = await resolveGitCredential(db, {
        projectId: PROJECT,
        op: "provider_read",
        actor: null,
      });
      const repairKey = {
        accountId: ACCOUNT,
        system: "github" as const,
        scopeKey: repositoryScopeKey({ provider: "github", repoUrl: REPO }),
        credentialKey: credentialKeyFor(credential),
        workKind: "forge_repository_id_repair:probe",
      };
      const probeResult = {
        ok: true as const,
        value: { gitProvider: "github" as const, defaultBranch: "main", repoId: "7" },
      };
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (change === "rotation")
          await seedProjectGitToken(db, {
            accountId: ACCOUNT,
            projectId: PROJECT,
            plaintext: "rotated-during-probe",
          });
        else
          await recordExternalFailure(
            db,
            externalFailureReport(
              await externalCauseGate(db, repairKey, { projectId: PROJECT }),
              new GitProviderError("temporary", 503, "transient"),
            ),
          );
        return { ...ack, result: probeResult };
      });
      await expect(
        createGitProviderForProject(db, { projectId: PROJECT, actor: null }),
      ).rejects.toBeInstanceOf(ExternalAdmissionSupersededError);
      expect(
        (await db.select().from(projects).where(eq(projects.id, PROJECT)))[0]?.forgeRepoId,
      ).toBeNull();
      const rows = await db.select().from(externalFailureCauses);
      expect(rows).toHaveLength(change === "failure" ? 1 : 0);
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => ({
        ...(await acceptRuntimeCommand(...args)),
        result: probeResult,
      }));
      await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      expect(
        (await db.select().from(projects).where(eq(projects.id, PROJECT)))[0]?.forgeRepoId,
      ).toBe("7");
      expect(
        (await db.select().from(externalFailureCauses)).every((row) => row.firstFailedAt === null),
      ).toBe(true);
    },
  );

  it("accepts an id already committed by a matching concurrent probe", async () => {
    await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, PROJECT));
      return {
        ...ack,
        result: { ok: true, value: { gitProvider: "github", defaultBranch: "main", repoId: "7" } },
      };
    });
    await expect(
      createGitProviderForProject(db, { projectId: PROJECT, actor: null }),
    ).resolves.toBeDefined();
    expect((await db.select().from(projects).where(eq(projects.id, PROJECT)))[0]?.forgeRepoId).toBe(
      "7",
    );
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
  });

  it("reconciles immutable-only identity siblings without creating a probe tombstone", async () => {
    await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
    const credential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "provider_read",
      actor: null,
    });
    const causeId = ulid();
    await db.insert(externalFailureCauses).values({
      id: causeId,
      accountId: ACCOUNT,
      system: "github",
      scopeKey: repositoryScopeKey({ provider: "github", repoUrl: REPO, repoId: "7" }),
      credentialKey: credentialKeyFor(credential),
      workKind: "forge_review_request:request_reviewers",
      errorClass: "repository_id_repair",
      firstFailedAt: new Date(),
      blockedAt: new Date(),
    });
    result = { ok: true, value: { gitProvider: "github", defaultBranch: "main", repoId: "7" } };
    await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
    const rows = await db.select().from(externalFailureCauses);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: causeId, firstFailedAt: null, blockedAt: null });
  });

  it("reloads connection readiness after repairing identity metadata", async () => {
    await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
    setProjectProblemSourcesForTests([
      {
        code: "missing_identity",
        problemsSql: (target) =>
          sql`SELECT 'missing_identity'::text AS code, 'Identity required'::text AS message WHERE ${target.forgeRepoId} IS NULL`,
      },
    ]);
    try {
      const [before] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, PROJECT));
      expect(before?.connectionReady).toBe(false);
      result = { ok: true, value: { gitProvider: "github", defaultBranch: "main", repoId: "7" } };
      await expect(
        createGitProviderForProject(db, { projectId: PROJECT, actor: null }),
      ).resolves.toBeDefined();
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    } finally {
      setProjectProblemSourcesForTests(null);
    }
  });
  it("refuses a mismatched immutable id without populating the project", async () => {
    await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
    result = { ok: true, value: { gitProvider: "github", defaultBranch: "main", repoId: "8" } };
    await expect(
      createGitProviderForProject(db, {
        projectId: PROJECT,
        actor: null,
        expectedRepository: { repoUrl: REPO, provider: "github", forgeRepoId: "7" },
      }),
    ).rejects.toMatchObject({ repositoryPreparationFailure: true, preparationReason: "mismatch" });
    expect(
      (await db.select().from(projects).where(eq(projects.id, PROJECT)))[0]?.forgeRepoId,
    ).toBeNull();
    expect((await db.select().from(externalFailureCauses))[0]?.blockedAt).not.toBeNull();
  });
  it.each(["transient", "wait"] as const)(
    "preserves a %s repair failure for the caller's gate",
    async (disposition) => {
      await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
      if (disposition === "wait") await db.update(runtimes).set({ status: "disconnected" });
      else
        result = {
          ok: false,
          error: { class: "transient", message: "temporary", httpStatus: 503 },
        };
      let caught: Error | undefined;
      try {
        await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      } catch (error) {
        if (error instanceof Error) caught = error;
      }
      if (!caught) throw new Error("expected preparation failure");
      expect(classifyExternalFailure(caught).disposition).toBe(disposition);
      expect(classifyExternalFailure(caught).errorClass).not.toBe("repository_id_repair");
      const rows = await db.select().from(externalFailureCauses);
      if (disposition === "wait") expect(rows).toEqual([]);
      else {
        expect(rows[0]?.blockedAt).toBeNull();
        expect(rows[0]?.firstFailedAt).toBeInstanceOf(Date);
      }
    },
  );
  it("blocks a repository-level 404 repair before a fresh caller can probe again", async () => {
    await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
    result = {
      ok: false,
      error: { class: "not_found", message: "private-repository", httpStatus: 404 },
    };
    for (let i = 0; i < 2; i += 1)
      await expect(
        createGitProviderForProject(db, { projectId: PROJECT, actor: null }),
      ).rejects.toMatchObject({
        repositoryPreparationFailure: true,
        preparationDisposition: "access",
      });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    expect((await db.select().from(externalFailureCauses))[0]?.blockedAt).not.toBeNull();
  });
});

describe("git credential resolver", () => {
  it("captures the PAT row identity and observes rotation without minting or dispatch", async () => {
    const first = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "provider_read",
      actor: null,
    });
    if (first.authority?.kind !== "pat") throw new Error("PAT authority missing");
    expect(first.authority.secretId).not.toBe("");
    expect(first.authority.secretUpdatedAt).toMatch(/^\d{4}-/);
    expect(await currentCredentialAuthority(db, PROJECT)).toEqual(first.authority);
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT, plaintext: "rotated" });
    const current = await currentCredentialAuthority(db, PROJECT);
    expect(current).toMatchObject({
      kind: "pat",
      secretId: first.authority.secretId,
    });
    expect(current).not.toEqual(first.authority);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it.each([
    ["github", "https://github.com/a/b", "github_token"],
    ["gitlab", "https://gitlab.example.test/a/b", "gitlab_private_token"],
  ] as const)(
    "returns sealed %s PAT metadata for project and snapshot requests",
    async (provider, repoUrl, authScheme) => {
      const projectId = `resolver-${provider}`;
      await db.insert(projects).values({
        id: projectId,
        accountId: ACCOUNT,
        slug: projectId,
        repoUrl,
        gitProvider: provider,
      });
      const { envelope } = await seedProjectGitToken(db, { accountId: ACCOUNT, projectId });
      const [storedSecret] = await db.select().from(secrets).where(eq(secrets.scopeId, projectId));
      if (!storedSecret) throw new Error("PAT secret missing");
      for (const op of [
        "fetch",
        "push",
        "provider_read",
        "provider_write",
        "webhook_admin",
      ] as const) {
        const metadata = {
          envelope,
          authScheme,
          principal: "pat",
          expiresAt: null,
          coverageFence: null,
          authority: null,
        };
        await expect(resolveGitCredential(db, { projectId, op, actor: null })).resolves.toEqual({
          ...metadata,
          authority: {
            kind: "pat",
            secretId: storedSecret.id,
            secretUpdatedAt: storedSecret.updatedAt.toISOString(),
          },
        });
        await expect(
          resolveGitCredentialForSnapshot(db, {
            accountId: ACCOUNT,
            provider,
            repoUrl,
            envelope,
            op,
            actor: { userId: "provider-user" },
          }),
        ).resolves.toEqual(metadata);
      }
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    },
  );

  it("returns null only for optional missing credentials", async () => {
    const projectId = "resolver-no-token";
    await db.insert(projects).values({
      id: projectId,
      accountId: ACCOUNT,
      slug: projectId,
      repoUrl: REPO,
      gitProvider: "github",
    });
    for (const id of [projectId, "missing-project"]) {
      const request = { projectId: id, op: "fetch" as const, actor: null };
      await expect(resolveOptionalGitCredential(db, request)).resolves.toBeNull();
      await expect(resolveGitCredential(db, request)).rejects.toBeInstanceOf(RepoRequiredError);
    }
  });

  it.each(["account", "origin", "purpose"] as const)(
    "rejects a snapshot with the wrong %s",
    async (mismatch) => {
      const { envelope } = await sealTestSecret(
        db,
        mismatch === "account" ? "foreign" : ACCOUNT,
        "snapshot-token",
        mismatch === "purpose"
          ? runtimeEnvBinding("TOKEN")
          : gitTokenBinding(mismatch === "origin" ? "https://gitlab.example.test/a/b" : REPO),
      );
      await expect(
        resolveGitCredentialForSnapshot(db, {
          accountId: ACCOUNT,
          provider: "github",
          repoUrl: REPO,
          envelope,
          op: "provider_read",
          actor: null,
        }),
      ).rejects.toThrow(
        mismatch === "account"
          ? "Git secret key does not belong to the account"
          : "Secret binding does not match",
      );
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    },
  );

  it("passes project and snapshot policy inputs through the test seam and resets to PAT resolution", async () => {
    const credential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "fetch",
      actor: null,
    });
    const expiring = { ...credential, expiresAt: new Date(Date.now() + 60_000) };
    const resolver = vi.fn(() => Promise.resolve(expiring));
    setGitCredentialResolverForTests(resolver);
    const project = { projectId: PROJECT, op: "push" as const, actor: { userId: "provider-user" } };
    const frozen = {
      accountId: ACCOUNT,
      provider: "github" as const,
      repoUrl: REPO,
      envelope: credential.envelope,
      op: "webhook_admin" as const,
      actor: null,
    };
    await expect(resolveGitCredential(db, project)).resolves.toEqual(expiring);
    await expect(resolveGitCredentialForSnapshot(db, frozen)).resolves.toEqual(expiring);
    expect(resolver.mock.calls).toEqual([
      [db, project],
      [db, frozen],
    ]);
    setGitCredentialResolverForTests(null);
    await expect(resolveGitCredential(db, project)).resolves.toEqual(credential);
  });

  it("rejects an unavailable snapshot credential from the test seam", async () => {
    const { envelope } = await sealTestSecret(db, ACCOUNT, "snapshot-token", gitTokenBinding(REPO));
    setGitCredentialResolverForTests(() => Promise.resolve(null));
    await expect(
      resolveGitCredentialForSnapshot(db, {
        accountId: ACCOUNT,
        provider: "github",
        repoUrl: REPO,
        envelope,
        op: "webhook_admin",
        actor: null,
      }),
    ).rejects.toThrow("Repository git credential unavailable");
    await expect(
      resolveGitCredential(db, { projectId: PROJECT, op: "push", actor: null }),
    ).rejects.toBeInstanceOf(RepoNotReadyError);
  });
});

describe("RuntimeGitProvider", () => {
  beforeEach(async () => {
    await reconnectWith(PIN, []);
    await reconnectWith(FALLBACK, []);
    await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, PROJECT));
  });
  afterEach(async () => {
    await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
  });
  it.each([null, { notFound: true }, { notFound: false }, {}])(
    "returns the missing-hook marker for %j",
    async (value) => {
      result = { ok: true, value };
      const git = await snapshot(REPO, "github", "7");
      await expect(git.deleteWebhook("hook")).resolves.toEqual({
        notFound: value?.notFound ?? false,
      });
    },
  );

  it.each([
    ["github", "github_token", true],
    ["github", "gitlab_private_token", false],
    ["github", "gitlab_oauth", false],
    ["gitlab", "github_token", false],
    ["gitlab", "gitlab_private_token", true],
    ["gitlab", "gitlab_oauth", true],
  ] as const)(
    "checks %s credentials with %s before dispatch",
    async (provider, authScheme, matches) => {
      const repoUrl = provider === "github" ? REPO : "https://gitlab.example.test/a/b";
      const { envelope } = await sealTestSecret(
        db,
        ACCOUNT,
        "provider-token",
        gitTokenBinding(repoUrl),
      );
      const git = await createGitProviderForSnapshot(db, {
        accountId: ACCOUNT,
        provider,
        repoUrl,
        envelope,
        actor: null,
        credential: {
          envelope,
          authScheme,
          principal: "pat",
          expiresAt: null,
          coverageFence: null,
          authority: null,
        },
      });

      if (matches) {
        await expect(git.checkBranch("main")).resolves.toEqual({ exists: true });
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      } else {
        await expect(git.checkBranch("main")).rejects.toMatchObject({
          message: "Repository credential binding changed",
          errorClass: "invalid",
        });
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      }
    },
  );

  it("dispatches sealed credentials with a 20s budget and 25s ACK timeout", async () => {
    await withNativeClock(async () => {
      const git = await snapshot(REPO, "github", "7");
      expect(await git.checkBranch("feature")).toEqual({ exists: true });
      const [id, command] = vi.mocked(sendRuntimeCommand).mock.calls[0] ?? [];
      expect(id).toBe(PIN);
      expectProviderBudget(0, 20_000);
      expect(command).toMatchObject({
        authScheme: "github_token",
        type: "ProviderOp",
        provider: "github",
        repoUrl: REPO,
        op: { type: "checkBranch", branch: "feature" },
        token: { v: 2, bind: gitTokenBinding(REPO) },
      });
      expect(JSON.stringify(command)).not.toContain("synthetic-token");
    });
  });
  it("dispatches CI reads with a 90s budget", async () => {
    await withNativeClock(async () => {
      result = { ok: true, value: { annotations: [], logText: "failed", logTruncated: true } };
      expect(await (await snapshot(REPO, "github", "7")).getCheckRunDetails("job-1")).toMatchObject(
        {
          logTruncated: true,
        },
      );
      expectProviderBudget(0, 90_000);
    });
  });
  it("keeps a pre-repoint repository snapshot", async () => {
    const git = await snapshot(REPO, "github", "7");
    await db
      .update(projects)
      .set({ repoUrl: "https://gitlab.com/new/repo" })
      .where(eq(projects.id, PROJECT));
    try {
      await git.checkBranch("main");
      expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1]).toMatchObject({ repoUrl: REPO });
    } finally {
      await db.update(projects).set({ repoUrl: REPO }).where(eq(projects.id, PROJECT));
    }
  });
  it.each(["transient", "deadline", "rate_limited"] as const)(
    "retries %s errors without an HTTP status",
    async (errorClass) => {
      result = { ok: false, error: { class: errorClass, message: "retry later" } };
      try {
        await (await snapshot(REPO, "github", "7")).checkBranch("main");
        throw new Error("Expected provider failure");
      } catch (error) {
        expect(error).toBeInstanceOf(GitProviderError);
        expect(isTransientProviderError(error as Error)).toBe(true);
      }
    },
  );
  it("keeps ambiguous mutation outcomes separate from merge refusals", async () => {
    await withNativeClock(async () => {
      result = {
        ok: false,
        error: { class: "ambiguous", message: "response lost", httpStatus: 503 },
      };
      try {
        await (
          await snapshot(REPO, "github", "7")
        ).mergePullRequest({
          number: 1,
          expectedHeadSha: "a".repeat(40),
          expectedBaseBranch: "main",
        });
        throw new Error("Expected failure");
      } catch (error) {
        expect(error).not.toBeInstanceOf(GitProviderMergeRefusedError);
        expect(isTransientProviderError(error as Error)).toBe(false);
      }
      const flattenedBody =
        '{"errors":[{"resource":"PullRequest","field":"head","code":"invalid","message":"private detail"}]}';
      const git = await snapshot(REPO, "github", "7");
      const merge = () =>
        git.mergePullRequest({
          number: 1,
          expectedHeadSha: "a".repeat(40),
          expectedBaseBranch: "main",
        });
      for (const diagnostic of ["Merge validation failed", undefined, flattenedBody]) {
        result = {
          ok: false,
          error: {
            class: "merge_refused",
            message: flattenedBody,
            httpStatus: 422,
            publicCode: "provider_validation",
            ...(diagnostic !== undefined ? { diagnostic } : {}),
          },
        };
        const selected = diagnostic === "Merge validation failed" ? diagnostic : undefined;
        try {
          await merge();
          expect.unreachable("the forge refused the merge");
        } catch (error) {
          expect(error).toBeInstanceOf(GitProviderMergeRefusedError);
          if (!(error instanceof GitProviderMergeRefusedError)) throw error;
          expect(error).toMatchObject({
            statusCode: 422,
            providerMessage: selected ?? null,
            publicCode: "provider_validation",
          });
          expect(error.wireDetail).toEqual({
            providerClass: "merge_refused",
            httpStatus: 422,
            ...(selected !== undefined ? { message: selected } : {}),
          });
          const reason = forgeFailureReason({
            ...forgeFailureDetail(error),
            cause: providerErrorCause(error),
            operation: "merge the pull request",
          });
          expect(reason).toContain(
            selected ? "HTTP 422): Merge validation failed" : "returned HTTP 422",
          );
          expect(reason).not.toContain("private detail");
        }
      }
      expectProviderBudget(0, 90_000);
    });
  });

  it("maps merge races, retargets and unsent merge failures to their own errors", async () => {
    await withNativeClock(async () => {
      const git = await snapshot(REPO, "github", "7");
      const merge = async () => {
        try {
          await git.mergePullRequest({
            number: 1,
            expectedHeadSha: "a".repeat(40),
            expectedBaseBranch: "main",
          });
        } catch (error) {
          return error;
        }
        throw new Error("Expected merge failure");
      };
      result = {
        ok: false,
        error: {
          class: "merge_raced",
          message: "base branch moved during merge",
          httpStatus: 405,
          diagnostic: "Base branch was modified. Review and try the merge again.",
        },
      };
      const raced = await merge();
      expect(raced).toBeInstanceOf(GitProviderMergeRacedError);
      expect(raced).toBeInstanceOf(GitProviderMergeRefusedError);
      expect(raced).toMatchObject({ statusCode: 405, mutationUnsent: false });

      result = {
        ok: false,
        error: {
          class: "merge_target_changed",
          message: "pull request no longer targets the authorized base branch",
          unsent: true,
        },
      };
      const retargeted = await merge();
      expect(retargeted).toBeInstanceOf(GitProviderMergeTargetChangedError);
      expect(retargeted).not.toBeInstanceOf(GitProviderMergeRefusedError);
      expect(retargeted).toMatchObject({
        errorClass: "merge_target_changed",
        mutationUnsent: true,
      });

      result = { ok: false, error: { class: "deadline", message: "timed out", unsent: true } };
      expect(await merge()).toMatchObject({ errorClass: "deadline", mutationUnsent: true });
      result = { ok: false, error: { class: "deadline", message: "timed out" } };
      expect(await merge()).toMatchObject({ errorClass: "deadline", mutationUnsent: false });
    });
  });

  // https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit
  it.each([403, 429])(
    "preserves definitive rate-limit refusals across mutations: HTTP %s",
    async (httpStatus) => {
      await reconnectWith(FALLBACK, []);
      result = { ok: false, error: { class: "rate_limited", message: "retry later", httpStatus } };
      const git = await snapshot(REPO, "github", "7");
      const calls = [
        () =>
          git.mergePullRequest({
            number: 1,
            expectedHeadSha: "a".repeat(40),
            expectedBaseBranch: "main",
          }),
        () => git.createPullRequest({ headBranch: "feature", baseBranch: "main", title: "PR" }),
        () => git.pushBranch({ branchName: "feature", baseShaOrRef: "main" }),
        () => git.requestReviewers({ number: 1, userId: "42", login: "actor" }),
        () => git.postComment({ target: { kind: "pr", number: 1 }, body: "reply" }),
        () => git.postComment({ target: { kind: "issue", number: 1 }, body: "reply" }),
      ];
      for (const call of calls) {
        await expect(call()).rejects.toBeInstanceOf(GitProviderRateLimitedError);
        await expect(call()).rejects.toMatchObject({
          statusCode: httpStatus,
          errorClass: "rate_limited",
        });
      }
    },
  );
  it("bounds a provider read by its caller deadline", async () => {
    await withNativeClock(async () => {
      result = { ok: true, value: [] };
      await (
        await snapshot(REPO, "github", "7")
      ).findPullRequests({
        headBranch: "feature",
        baseBranch: "main",
        deadlineAt: Date.now() + 10_000,
      });
      expectProviderBudget(0, 10_000);
    });
  });
  it.each([
    ["read", 20_000],
    ["ci", 90_000],
    ["caller", 10_000],
    ["refresh", 20_000],
  ] as const)(
    "subtracts held credential work from the original %s budget",
    async (mode, budget) => {
      const credential = await resolveGitCredential(db, {
        projectId: PROJECT,
        op: "provider_read",
        actor: null,
      });
      const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      await withNativeClock(async (clock) => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let entered!: () => void;
        let rejectEntry!: (error: Error) => void;
        const entry = new Promise<void>((resolve, reject) => {
          entered = resolve;
          rejectEntry = reject;
        });
        let resolutions = 0;
        const resolver = vi.fn<NonNullable<Parameters<typeof setGitCredentialResolverForTests>[0]>>(
          async () => {
            resolutions++;
            if (mode !== "refresh" || resolutions === 2) {
              entered();
              await held;
            }
            return { ...credential, expiresAt: new Date(clock.now() + 60_000) };
          },
        );
        setGitCredentialResolverForTests(resolver);
        if (mode === "ci")
          result = { ok: true, value: { annotations: [], logText: "failed", logTruncated: true } };
        else if (mode === "caller") result = { ok: true, value: [] };
        if (mode === "refresh") {
          vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
            ...(await acceptRuntimeCommand(...args)),
            result: {
              ok: false,
              error: { class: "unauthorized", message: "expired", httpStatus: 401 },
            },
          }));
        }
        const operation =
          mode === "ci"
            ? git.getCheckRunDetails("job-1")
            : mode === "caller"
              ? git.findPullRequests({
                  headBranch: "feature",
                  baseBranch: "main",
                  deadlineAt: clock.now() + 10_000,
                })
              : git.checkBranch("feature");
        const guard = setTimeout(() => {
          release();
          rejectEntry(new Error("credential resolver did not reach its hold gate"));
        }, 30_000);
        guard.unref();
        try {
          await Promise.race([
            entry,
            operation.then(() => {
              throw new Error("operation skipped its credential gate");
            }),
          ]);
          expect(sendRuntimeCommand).toHaveBeenCalledTimes(mode === "refresh" ? 1 : 0);
          clock.advance(2_000);
          release();
          await operation;
          const call = mode === "refresh" ? 1 : 0;
          expectProviderBudget(call, budget - 2_000);
          expect(sendRuntimeCommand).toHaveBeenCalledTimes(call + 1);
          if (mode === "refresh") {
            expectProviderBudget(0, 20_000);
            expect(resolver.mock.calls[1]?.[1]).toMatchObject({ fresh: true });
          }
        } finally {
          clearTimeout(guard);
          release();
          await operation;
        }
      });
    },
  );
  it("does not dispatch an aborted read", async () => {
    await expect(
      (await snapshot(REPO, "github", "7")).findPullRequests({
        headBranch: "feature",
        baseBranch: "main",
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow("cancelled");
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });
  it("classifies lost ACKs without re-resolving an expiring credential", async () => {
    const credential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "fetch",
      actor: null,
    });
    const git = await snapshot(REPO, "github", "7");
    const resolver = vi.fn(() =>
      Promise.resolve({
        ...credential,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
    setGitCredentialResolverForTests(resolver);
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await acceptRuntimeCommand(...args);
      throw new CommandAckLostError({
        runtimeId: args[0],
        commandId: "lost",
        commandType: "ProviderOp",
        dispatchedAt: new Date(),
        message: "connection lost PRIVATE_PROVIDER_PARAMS /srv/internal.ts",
      });
    });
    await expect(git.checkBranch("main")).rejects.toMatchObject({
      errorClass: "transient",
      message: "Repository operation outcome is unconfirmed",
      cause: { message: "connection lost PRIVATE_PROVIDER_PARAMS /srv/internal.ts" },
    });
    await expect(
      git.mergePullRequest({
        number: 1,
        expectedHeadSha: "a".repeat(40),
        expectedBaseBranch: "main",
      }),
    ).rejects.toMatchObject({ errorClass: "ambiguous" });
    await expect(
      git.createPullRequest({ headBranch: "feature", baseBranch: "main", title: "PR" }),
    ).rejects.toMatchObject({
      errorClass: "ambiguous",
      mutationUnsent: false,
    });
    expect(resolver).toHaveBeenCalledTimes(3);
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(3);
  });
  it("rechecks account-serving runtime presence at the send boundary", async () => {
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, args[0]));
      return acceptRuntimeCommand(...args);
    });
    await expect((await snapshot(REPO, "github", "7")).checkBranch("main")).rejects.toBeInstanceOf(
      RuntimeRequiredError,
    );
  });
  it.each([
    {
      name: "legacy body-level merge refusal",
      fields: { httpStatus: 409, publicCode: "merge_conflict" },
      expected: "The forge refused the merge",
      noStatus: true,
    },
    {
      name: "status-less body-level merge refusal",
      fields: { diagnostic: "Merge disabled https://user:secret@example.test" },
      expected: "GitHub said: Merge disabled",
      noStatus: true,
    },
    {
      name: "real 409",
      fields: { httpStatus: 409, publicCode: "merge_conflict", diagnostic: "Head changed" },
      expected: "GitHub said (HTTP 409): Head changed",
      noStatus: false,
    },
  ] as const)(
    "uses only selected wire detail for $name",
    async ({ fields, expected, noStatus }) => {
      result = {
        ok: false,
        error: { class: "merge_refused", message: "unselected provider body", ...fields },
      };
      const git = await snapshot(REPO, "github", "7");
      try {
        await git.mergePullRequest({
          number: 1,
          expectedHeadSha: "a".repeat(40),
          expectedBaseBranch: "main",
        });
        expect.unreachable("the forge refused to merge");
      } catch (error) {
        expect(error).toMatchObject({ statusCode: 409, errorClass: null });
        if (!(error instanceof Error)) throw error;
        const reason = forgeFailureReason({
          ...forgeFailureDetail(error),
          cause: providerErrorCause(error),
          operation: "merge the pull request",
        });
        expect(reason).toContain(expected);
        expect(reason).not.toMatch(/unselected|example\.test|secret/);
        if (noStatus) expect(reason).not.toMatch(/HTTP 409|conflicts with its base/);
      }
    },
  );

  it.each([
    {
      status: 503,
      body: "<html>private proxy body</html>",
      code: "provider_unavailable",
      errorClass: "transient",
      expected: "GitHub returned HTTP 503",
    },
    {
      status: 408,
      body: '{"arbitrary": "private provider body"}',
      code: "unknown",
      errorClass: "deadline",
      expected: "GitHub returned HTTP 408 for check the branch (deadline)",
    },
  ] as const)(
    "does not expose an unselected provider body from HTTP $status",
    async ({ status, body, code, errorClass, expected }) => {
      result = {
        ok: false,
        error: { class: errorClass, message: body, httpStatus: status, publicCode: code },
      };
      try {
        await (await snapshot(REPO, "github", "7")).checkBranch("main");
        expect.unreachable("the forge refused the check");
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        const reason = forgeFailureReason({
          ...forgeFailureDetail(error),
          cause: providerErrorCause(error),
          operation: "check the branch",
        });
        expect(reason).toContain(expected);
        expect(reason).not.toContain(body);
      }
    },
  );

  it("keeps local permission classification without inventing wire detail", () => {
    const failure = new GitProviderError("local access is blocked", 403, "forbidden");
    expect(forgeFailureDetail(failure)).toBeUndefined();
    expect(classifyExternalFailure(failure).disposition).toBe("access");
  });

  it("opts into CI component detail on the ProviderOp", async () => {
    result = {
      ok: true,
      value: {
        annotations: [],
        componentErrors: [
          {
            component: "trace",
            publicCode: "unknown",
            httpStatus: 406,
            message: "No trace retained",
          },
        ],
      },
    };
    const git = await snapshot(REPO, "github", "7");
    await expect(git.getCheckRunDetails("101")).resolves.toMatchObject({
      componentErrors: [{ component: "trace", httpStatus: 406, message: "No trace retained" }],
    });
    expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
      type: "ProviderOp",
      resultFeatures: ["component_detail"],
      op: { type: "readFailedJobDetails" },
    });
  });

  it("rejects malformed ACK results", async () => {
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => ({
      ...(await acceptRuntimeCommand(...args)),
      result: { exists: true },
    }));
    await expect((await snapshot(REPO, "github", "7")).checkBranch("main")).rejects.toThrow(
      "invalid repository result",
    );
  });
  it("requires a runtime before a provider dispatch", async () => {
    await db.update(runtimes).set({ status: "disconnected" });
    await expect((await snapshot(REPO, "github", "7")).checkBranch("main")).rejects.toBeInstanceOf(
      RuntimeRequiredError,
    );
    expect(isTransientProviderError(new RuntimeRequiredError())).toBe(true);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });
  it("maps every GitProvider method to its typed ProviderOp and credential policy", async () => {
    const credential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "fetch",
      actor: null,
    });
    const policies: { op: GitCredentialOp; actor: { userId: string } | null }[] = [];
    setGitCredentialResolverForTests((_db, request) => {
      policies.push({ op: request.op, actor: request.actor });
      return Promise.resolve(credential);
    });
    await reconnectWith(PIN, []);
    const git = await snapshot(REPO, "github", "7");
    const status = {
      id: "pr",
      number: 1,
      state: "open" as const,
      webUrl: "https://github.com/a/b/pull/1",
      mergeable: true,
      targetBranch: "main",
      headBranch: "feature",
      headSha: "a".repeat(40),
      mergeCommitSha: null,
      mergedAt: null,
    };
    result = { ok: true, value: { gitProvider: "github", defaultBranch: "main" } };
    await git.probe();
    result = { ok: true, value: { login: "member", email: null } };
    await git.validateCredentials("main");
    result = { ok: true, value: { exists: true } };
    await git.checkBranch("feature");
    result = { ok: true, value: { branchName: "feature", tipSha: "a".repeat(40) } };
    await git.pushBranch({ branchName: "feature", baseShaOrRef: "main" });
    result = { ok: true, value: { id: "hook" } };
    await git.createWebhook({ webhookUrl: "https://unc.test/hook", secret: "unc-owned-secret" });
    result = { ok: true, value: null };
    await git.updateWebhookEvents({
      webhookId: "hook",
      webhookUrl: "https://unc.test/hook",
      secret: "stored-secret",
    });
    await git.deleteWebhook("hook");
    result = { ok: true, value: { files: [{ path: "README.md", type: "blob" }], truncated: true } };
    await git.listFiles({ ref: "main" });
    result = { ok: true, value: [status] };
    await git.findPullRequests({ headBranch: "feature", baseBranch: "main" });
    result = {
      ok: true,
      value: { id: "pr", number: 1, webUrl: status.webUrl, headSha: status.headSha },
    };
    await git.createPullRequest({
      headBranch: "feature",
      baseBranch: "main",
      title: "Change",
      body: "Summary",
    });
    result = { ok: true, value: null };
    await git.updatePullRequest({ number: 1 }, { body: "Updated" });
    result = { ok: true, value: status };
    await git.getPullRequestStatus({ number: 1 });
    await git.mergePullRequest({
      number: 1,
      expectedHeadSha: status.headSha,
      expectedBaseBranch: "main",
      traceId: "trace",
    });
    result = { ok: true, value: [{ number: 1, targetBranch: "main", mergeStatus: "checking" }] };
    await git.listOpenMergeRequests({ targetBranch: "main" });
    result = {
      ok: true,
      value: {
        commentId: "19",
        authorId: "42",
        url: "https://github.com/a/b/issues/9#issuecomment-19",
      },
    };
    await git.postComment({ target: { kind: "pr", number: 1 }, body: "Done" });
    result = { ok: true, value: { status: "ok", items: [], failedJobs: [], settlements: [] } };
    await git.readCommitChecks({ sha: status.headSha, pullRequestNumber: 1 });
    result = { ok: true, value: { annotations: [] } };
    await git.getCheckRunDetails("job");
    result = { ok: true, value: null };
    result = { ok: true, value: { files: [], truncated: false } };
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, command]) => (command.type === "ProviderOp" ? command.op : null)),
    ).toEqual([
      { type: "probe" },
      { type: "validateCredentials", defaultBranch: "main" },
      { type: "checkBranch", branch: "feature" },
      { type: "pushBranch", branchName: "feature", baseShaOrRef: "main" },
      { type: "registerWebhook", webhookUrl: "https://unc.test/hook", secret: "unc-owned-secret" },
      {
        type: "updateWebhookEvents",
        webhookId: "hook",
        webhookUrl: "https://unc.test/hook",
        secret: "stored-secret",
      },
      { type: "deleteWebhook", webhookId: "hook" },
      { type: "listRepoFiles", ref: "main" },
      {
        type: "findPullRequests",
        headBranch: "feature",
        baseBranch: "main",
        expectedRepositoryId: "7",
      },
      {
        type: "createPullRequest",
        expectedRepositoryId: "7",
        headBranch: "feature",
        baseBranch: "main",
        title: "Change",
        body: "Summary",
      },
      { type: "updatePullRequest", number: 1, body: "Updated", expectedRepositoryId: "7" },
      { type: "getPullRequest", number: 1, expectedRepositoryId: "7" },
      {
        type: "mergePullRequest",
        number: 1,
        expectedHeadSha: status.headSha,
        expectedBaseBranch: "main",
        traceId: "trace",
      },
      { type: "listOpenMergeRequests", targetBranch: "main" },
      {
        type: "postComment",
        expectedRepositoryId: "7",
        target: { kind: "pr", number: 1 },
        body: "Done",
      },
      {
        type: "readCommitChecks",
        expectedRepositoryId: "7",
        sha: status.headSha,
        pullRequestNumber: 1,
      },
      { type: "readFailedJobDetails", id: "job", expectedRepositoryId: "7" },
    ]);
    expect(policies).toEqual(
      [
        "provider_read",
        "provider_read",
        "provider_read",
        "provider_write",
        "webhook_admin",
        "webhook_admin",
        "webhook_admin",
        "provider_read",
        "provider_read",
        "provider_write",
        "provider_write",
        "provider_read",
        "provider_write",
        "provider_read",
        "provider_write",
        "provider_read",
        "provider_read",
      ].map((op) => ({ op, actor: null })),
    );
  });

  it("resolves each project method with its actor and operation", async () => {
    const first = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "provider_read",
      actor: null,
    });
    const next = await sealTestSecret(db, ACCOUNT, "next-operation-token", gitTokenBinding(REPO));
    const ops: GitCredentialOp[] = [];
    const actors: (string | null)[] = [];
    const git = await createGitProviderForProject(db, {
      projectId: PROJECT,
      actor: { userId: "provider-user" },
    });
    setGitCredentialResolverForTests((_db, request) => {
      ops.push(request.op);
      actors.push(request.actor?.userId ?? null);
      return Promise.resolve({
        ...first,
        envelope: ops.length === 1 ? first.envelope : next.envelope,
      });
    });
    await git.checkBranch("main");
    result = { ok: true, value: { branchName: "feature", tipSha: "a".repeat(40) } };
    await git.pushBranch({ branchName: "feature", baseShaOrRef: "main" });
    expect(ops).toEqual(["provider_read", "provider_write"]);
    expect(actors).toEqual(["provider-user", "provider-user"]);
    expect(vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[1])).toMatchObject([
      { token: first.envelope },
      { token: next.envelope },
    ]);
  });
  it("rejects a repointed project at the synchronous send fence", async () => {
    const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      await db
        .update(projects)
        .set({ repoUrl: "https://github.com/new/repo" })
        .where(eq(projects.id, PROJECT));
      return acceptRuntimeCommand(...args);
    });
    try {
      await expect(git.checkBranch("main")).rejects.toThrow("Project repository changed");
    } finally {
      await db.update(projects).set({ repoUrl: REPO }).where(eq(projects.id, PROJECT));
    }
  });
  it.each(["unauthorized", "merge_refused"] as const)(
    "renews an expiring credential once after %s 401",
    async (errorClass) => {
      const credential = await resolveGitCredential(db, {
        projectId: PROJECT,
        op: "provider_read",
        actor: null,
      });
      const fresh = await sealTestSecret(
        db,
        ACCOUNT,
        "renewed-provider-token",
        gitTokenBinding(REPO),
      );
      let resolutions = 0;
      setGitCredentialResolverForTests(() => {
        resolutions += 1;
        return Promise.resolve({
          ...credential,
          envelope: resolutions === 1 ? credential.envelope : fresh.envelope,
          expiresAt: new Date(Date.now() + 60_000),
        });
      });
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        return {
          ...ack,
          result: { ok: false, error: { class: errorClass, message: "expired", httpStatus: 401 } },
        };
      });
      const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      if (errorClass === "merge_refused") {
        result = {
          ok: true,
          value: {
            id: "pr",
            number: 1,
            state: "merged",
            webUrl: "https://github.com/a/b/pull/1",
            targetBranch: "main",
            headBranch: "feature",
            headSha: "a".repeat(40),
            mergeCommitSha: "b".repeat(40),
            mergedAt: null,
            mergeable: true,
          },
        };
        await git.mergePullRequest({
          number: 1,
          expectedHeadSha: "a".repeat(40),
          expectedBaseBranch: "main",
        });
      } else await git.checkBranch("main");
      expect(resolutions).toBe(2);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command)).toMatchObject([
        { token: credential.envelope },
        { token: fresh.envelope },
      ]);
    },
  );
  it.each([
    { errorClass: "unauthorized", httpStatus: 401, expiring: false },
    { errorClass: "forbidden", httpStatus: 403, expiring: true },
    { errorClass: "merge_refused", httpStatus: 401, expiring: false },
    { errorClass: "merge_refused", httpStatus: 403, expiring: true },
    { errorClass: "merge_refused", httpStatus: 409, expiring: true },
    { errorClass: "merge_refused", httpStatus: 422, expiring: true },
    { errorClass: "merge_refused", httpStatus: undefined, expiring: true },
    { errorClass: "ambiguous", httpStatus: 503, expiring: true },
  ] as const)(
    "keeps $errorClass $httpStatus final when expiring=$expiring",
    async ({ errorClass, httpStatus, expiring }) => {
      const credential = await resolveGitCredential(db, {
        projectId: PROJECT,
        op: "provider_write",
        actor: null,
      });
      const resolver = vi.fn(() =>
        Promise.resolve({
          ...credential,
          expiresAt: expiring ? new Date(Date.now() + 60_000) : null,
        }),
      );
      setGitCredentialResolverForTests(resolver);
      result = { ok: false, error: { class: errorClass, message: "merge refused", httpStatus } };
      const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      await expect(
        git.mergePullRequest({
          number: 1,
          expectedHeadSha: "a".repeat(40),
          expectedBaseBranch: "main",
        }),
      ).rejects.toMatchObject(
        errorClass === "merge_refused"
          ? { name: "GitProviderMergeRefusedError", statusCode: httpStatus ?? 409 }
          : { errorClass },
      );
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["unauthorized", "merge_refused"] as const)(
    "stops after the second %s 401 rejection",
    async (errorClass) => {
      const credential = await resolveGitCredential(db, {
        projectId: PROJECT,
        op: "provider_write",
        actor: null,
      });
      const resolver = vi.fn(() =>
        Promise.resolve({
          ...credential,
          expiresAt: new Date(Date.now() + 60_000),
        }),
      );
      setGitCredentialResolverForTests(resolver);
      result = {
        ok: false,
        error: { class: errorClass, message: "still rejected", httpStatus: 401 },
      };
      const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      await expect(
        git.mergePullRequest({
          number: 1,
          expectedHeadSha: "a".repeat(40),
          expectedBaseBranch: "main",
        }),
      ).rejects.toMatchObject(
        errorClass === "merge_refused"
          ? { name: "GitProviderMergeRefusedError", statusCode: 401 }
          : { errorClass },
      );
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["repoUrl", "gitProvider"] as const)(
    "rejects a changed project %s between calls",
    async (field) => {
      const dispatch = vi.fn();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, dispatch);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
          result: { ok: true, value: { exists: true } },
        };
      });
      const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      await expect(git.checkBranch("main")).resolves.toEqual({ exists: true });
      await db
        .update(projects)
        .set(
          field === "repoUrl"
            ? { repoUrl: "https://github.com/new/repo" }
            : { gitProvider: "gitlab" },
        )
        .where(eq(projects.id, PROJECT));
      try {
        await expect(git.checkBranch("main")).rejects.toThrow(
          field === "gitProvider"
            ? "Repository credential binding changed"
            : "Project repository changed",
        );
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(field === "gitProvider" ? 1 : 2);
        expect(dispatch).toHaveBeenCalledTimes(1);
      } finally {
        await db
          .update(projects)
          .set({ repoUrl: REPO, gitProvider: "github" })
          .where(eq(projects.id, PROJECT));
      }
    },
  );

  it.each(["account", "origin", "purpose"] as const)(
    "validates the resolved %s on every project call",
    async (mismatch) => {
      const credential = await resolveGitCredential(db, {
        projectId: PROJECT,
        op: "provider_read",
        actor: null,
      });
      const { envelope } = await sealTestSecret(
        db,
        mismatch === "account" ? "foreign" : ACCOUNT,
        "invalid-rotation",
        mismatch === "purpose"
          ? runtimeEnvBinding("TOKEN")
          : gitTokenBinding(mismatch === "origin" ? "https://gitlab.example.test/a/b" : REPO),
      );
      const resolver = vi
        .fn(() => Promise.resolve(credential))
        .mockResolvedValueOnce(credential)
        .mockResolvedValue({ ...credential, envelope });
      setGitCredentialResolverForTests(resolver);
      const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      await expect(git.checkBranch("main")).resolves.toEqual({ exists: true });
      await expect(git.checkBranch("main")).rejects.toThrow(
        mismatch === "account"
          ? "Git secret key does not belong to the account"
          : mismatch === "origin"
            ? "Repository credential binding changed"
            : "Secret binding does not match",
      );
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the original deadline when refreshing an expiring credential", async () => {
    const credential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "provider_read",
      actor: null,
    });
    const resolver = vi.fn(() =>
      Promise.resolve({
        ...credential,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
    setGitCredentialResolverForTests(resolver);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      clock.mockReturnValue(now + 10_001);
      return {
        ...ack,
        result: {
          ok: false,
          error: { class: "unauthorized", message: "expired", httpStatus: 401 },
        },
      };
    });
    try {
      const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      await expect(
        git.findPullRequests({
          headBranch: "feature",
          baseBranch: "main",
          deadlineAt: now + 10_000,
        }),
      ).rejects.toMatchObject({ errorClass: "deadline" });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expectProviderBudget(0, 10_000);
      expect(resolver).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("honors cancellation before an auth refresh dispatch", async () => {
    const credential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "provider_read",
      actor: null,
    });
    const resolver = vi.fn(() =>
      Promise.resolve({
        ...credential,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
    setGitCredentialResolverForTests(resolver);
    const abort = new AbortController();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      abort.abort();
      return {
        ...ack,
        result: {
          ok: false,
          error: { class: "unauthorized", message: "expired", httpStatus: 401 },
        },
      };
    });
    const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
    await expect(
      git.findPullRequests({ headBranch: "feature", baseBranch: "main", signal: abort.signal }),
    ).rejects.toMatchObject({ errorClass: "deadline" });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
  });
  it("loads project credentials from storage", async () => {
    expect(
      (await createGitProviderForProject(db, { projectId: PROJECT, actor: null }))
        .mergeMutationSemantics,
    ).toBe("state_reconciled");
  });
  it("rejects another account's key without opening it", async () => {
    const foreign = await sealTestSecret(db, "foreign", "foreign-token");
    await expect(
      createGitProviderForSnapshot(db, {
        accountId: ACCOUNT,
        provider: "github",
        repoUrl: REPO,
        envelope: foreign.envelope,
        actor: null,
      }),
    ).rejects.toThrow("Git secret key does not belong to the account");
  });
  it("rejects repo-less projects", async () => {
    await db.insert(projects).values({ id: "repo-less", accountId: ACCOUNT, slug: "repo-less" });
    await expect(
      createGitProviderForProject(db, { projectId: "repo-less", actor: null }),
    ).rejects.toBeInstanceOf(RepoRequiredError);
  });
  it("rejects git:// URLs", () => {
    expect(() => parseGitLabRepoUrl("git://gitlab.com/group/project")).toThrow(GitProviderError);
  });
});

describe("GitHub App credentials", () => {
  const binding = { accountId: ACCOUNT, integrationId: "provider-app", epoch: 0 };
  beforeEach(async () => {
    await db.insert(accountIntegrations).values({
      id: "provider-app",
      accountId: ACCOUNT,
      provider: "github_app",
      externalId: "4242",
      displayName: "Acme",
      accessMode: "all_projects",
      config: {
        targetLogin: "Acme",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: new Date().toISOString(),
      },
      coverage: [{ repoId: "17", fullName: "a/b", key: "a/b" }],
    });
    await db
      .update(projects)
      .set({ repoUrl: REPO, forgeRepoId: "17" })
      .where(eq(projects.id, PROJECT));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(accountIntegrations).where(eq(accountIntegrations.id, "provider-app"));
    await db
      .delete(githubAppInstallationReconciles)
      .where(eq(githubAppInstallationReconciles.installationId, "4242"));
    await db
      .update(projects)
      .set({ repoUrl: REPO, forgeRepoId: null })
      .where(eq(projects.id, PROJECT));
  });
  function mintToken() {
    return vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
      token: "ghs_test_installation",
      expiresAt: new Date(Date.now() + 3600_000),
      permissions: {},
      repositorySelection: "selected",
      repositoryIds: [17],
    });
  }
  it.each([null, ""])(
    "repairs a missing App project id (%j) with the selected installation",
    async (forgeRepoId) => {
      const mint = mintToken();
      await db.update(projects).set({ forgeRepoId }).where(eq(projects.id, PROJECT));
      result = { ok: true, value: { gitProvider: "github", defaultBranch: "main", repoId: "17" } };
      await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      expect(
        (await db.select().from(projects).where(eq(projects.id, PROJECT)))[0]?.forgeRepoId,
      ).toBe("17");
      expect(mint).toHaveBeenCalledWith(4242, expect.objectContaining({ repositoryIds: [17] }));
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["same-path replacement", "URL repoint"] as const)(
    "freezes coverage id for a null project id and refuses %s before dispatch and settlement",
    async (change) => {
      mintToken();
      await reconnectWith(FALLBACK, []);
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, PROJECT));
      if (!project) throw new Error("project missing");
      const frozen = await freezeForgeProjectConnection(db, project);
      if (!frozen) throw new Error("coverage freeze missing");
      expect(frozen.repository).toMatchObject({ host: "github.com", id: "17" });
      await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
      result = { ok: true, value: { gitProvider: "github", defaultBranch: "main", repoId: "17" } };
      const provider = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
      result = {
        ok: true,
        value: {
          id: "12",
          number: 1,
          state: "open",
          webUrl: `${REPO}/pull/1`,
          mergeable: true,
          targetBranch: "main",
          headBranch: "feature",
          headSha: "a".repeat(40),
          mergeCommitSha: null,
          mergedAt: null,
        },
      };
      await provider.getPullRequestStatus({ number: 1 });
      expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
        repoUrl: REPO,
        op: { type: "getPullRequest", expectedRepositoryId: "17" },
      });
      expect(
        await db.transaction((tx) => lockForgeProjectConnection(tx, frozen, PROJECT)),
      ).not.toBeNull();
      // The dispatch fence must refuse missing metadata without repairing it.
      await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
      await db
        .update(accountIntegrations)
        .set({
          coverage: [
            {
              repoId: "18",
              fullName: change === "URL repoint" ? "a/other" : "a/b",
              key: change === "URL repoint" ? "a/other" : "a/b",
            },
          ],
        })
        .where(eq(accountIntegrations.id, "provider-app"));
      if (change === "URL repoint")
        await db
          .update(projects)
          .set({ repoUrl: "https://github.com/a/other" })
          .where(eq(projects.id, PROJECT));
      vi.mocked(sendRuntimeCommand).mockClear();
      const dispatch = vi.fn();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await runSendBoundary(args, dispatch);
        throw new Error("unexpected dispatch");
      });
      await expect(provider.getPullRequestStatus({ number: 1 })).rejects.toThrow();
      expect(dispatch).not.toHaveBeenCalled();
      expect(
        await db.transaction((tx) => lockForgeProjectConnection(tx, frozen, PROJECT)),
      ).toBeNull();
    },
  );

  it.each(
    (["listForgeItems", "readForgeItem"] as const).flatMap((op) =>
      (["issue", "pr"] as const).map((targetKind) => ({ op, targetKind })),
    ),
  )(
    "mints and refreshes exact repository-scoped App permissions for $op $targetKind",
    async ({ op, targetKind }) => {
      const mint = mintToken();
      const frozen = await freezeForgeConnection(db, {
        accountId: ACCOUNT,
        projectId: PROJECT,
        provider: "github",
        repository: { ...forgeAuthority().repository, id: "17", fullPath: "a/b", url: REPO },
      });
      if (!frozen) throw new Error("missing GitHub App connection");
      expect(frozen.config).toMatchObject({ via: "installation", integrationId: "provider-app" });
      await reconnectWith(FALLBACK, []);
      const git = createForgeRuntimeProvider(db, frozen, { projectId: PROJECT });
      result =
        op === "listForgeItems"
          ? { ok: true, value: { items: [] } }
          : {
              ok: true,
              value: {
                item: {
                  targetKind,
                  number: 13,
                  title: "Test item",
                  state: "open",
                  author: { id: "1", login: "member", bot: false },
                  labels: [],
                  url: REPO + (targetKind === "issue" ? "/issues/13" : "/pull/13"),
                  body: "Item body",
                  createdAt: "2026-10-20T10:00:00.000Z",
                  updatedAt: "2026-10-20T10:00:00.000Z",
                  confidential: false,
                },
                truncated: false,
              },
            };
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
        ...(await acceptRuntimeCommand(...args)),
        result: {
          ok: false,
          error: { class: "unauthorized", message: "Expired", httpStatus: 401 },
        },
      }));
      const read =
        op === "listForgeItems"
          ? git.listForgeItems({ targetKind, state: "open" })
          : git.readForgeItem({
              targetKind,
              number: 13,
              includeConversation: true,
              allowConfidential: false,
            });
      await expect(read).resolves.toEqual(result.value);
      const permissions =
        targetKind === "issue"
          ? { issues: "read", metadata: "read" }
          : { pull_requests: "read", metadata: "read" };
      expect(mint.mock.calls).toEqual([
        [4242, { binding, repositoryIds: [17], permissions, fresh: false }],
        [4242, { binding, repositoryIds: [17], permissions, fresh: true }],
      ]);
      expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(2);
      for (const call of vi.mocked(sendRuntimeCommand).mock.calls) {
        expect(call[1]).toMatchObject({
          type: "ProviderOp",
          repoUrl: REPO,
          op: { type: op, targetKind, expectedRepositoryId: "17" },
        });
      }
    },
  );

  const permissions = [
    ["fetch", { contents: "read", metadata: "read" }],
    ["push", { contents: "write", workflows: "write", metadata: "read" }],
    ["probe", { contents: "read", metadata: "read" }],
    ["validateCredentials", { contents: "read", metadata: "read" }],
    ["checkBranch", { contents: "read", metadata: "read" }],
    ["listRepoFiles", { contents: "read", metadata: "read" }],
    ["pushBranch", { contents: "write", metadata: "read" }],
    ["findPullRequests", { pull_requests: "read", metadata: "read" }],
    ["getPullRequest", { pull_requests: "read", metadata: "read" }],
    ["listOpenMergeRequests", { pull_requests: "read", metadata: "read" }],
    ["createPullRequest", { pull_requests: "write", contents: "read", metadata: "read" }],
    ["updatePullRequest", { pull_requests: "write", metadata: "read" }],
    ["getCollaboratorPermission", { metadata: "read" }],
    ["mergePullRequest", { contents: "write", pull_requests: "read", metadata: "read" }],
    [
      "readCommitChecks",
      {
        pull_requests: "read",
        checks: "read",
        actions: "read",
        statuses: "read",
        metadata: "read",
      },
    ],
    ["readFailedJobDetails", { checks: "read", actions: "read", metadata: "read" }],
    ["listCiJobArtifacts", { checks: "read", actions: "read", metadata: "read" }],
    ["uploadCiArtifacts", { actions: "read", metadata: "read" }],
  ] as const;
  it.each(permissions)("mints a repo-scoped %s credential", async (operation, expected) => {
    const mint = mintToken();
    const authority = await currentCredentialAuthority(db, PROJECT);
    expect(authority).toMatchObject({ kind: "app", integrationId: "provider-app" });
    expect(mint).not.toHaveBeenCalled();
    const op = operation === "fetch" || operation === "push" ? operation : "provider_read";
    const credential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op,
      operation,
      actor: null,
    });
    expect(mint).toHaveBeenCalledWith(4242, {
      binding,
      repositoryIds: [17],
      permissions: expected,
      fresh: undefined,
    });
    expect(credential).toMatchObject({
      authScheme: "github_token",
      principal: "github_app",
      coverageFence: { integrationId: "provider-app", lifecycleRevision: 0, accessRevision: 0 },
      envelope: { bind: gitTokenBinding(REPO) },
    });
    expect(credential.authority).toEqual(authority);
    expect(credential.expiresAt?.getTime()).toBeGreaterThan(Date.now());
    expect(JSON.stringify(credential)).not.toContain("ghs_test_installation");
  });
  it("refuses dispatch when the real installation fence changes after issuance", async () => {
    mintToken();
    const sent = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      await db
        .update(accountIntegrations)
        .set({ accessRevision: 1 })
        .where(eq(accountIntegrations.id, "provider-app"));
      await runSendBoundary(args, sent);
      throw new Error("Stale credential dispatched");
    });
    const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
    await expect(
      git.createPullRequest({ headBranch: "feature", baseBranch: "main", title: "PR" }),
    ).rejects.toMatchObject({ name: "CoverageChangedError", mutationUnsent: true });
    expect(sent).not.toHaveBeenCalled();
  });
  it("seals a new envelope for each command", async () => {
    mintToken();
    const first = await resolveGitCredential(db, { projectId: PROJECT, op: "fetch", actor: null });
    const next = await resolveGitCredentialForSnapshot(db, {
      accountId: ACCOUNT,
      provider: "github",
      repoUrl: REPO,
      op: "fetch",
      actor: null,
    });
    expect(next.envelope).not.toEqual(first.envelope);
    expect(next.coverageFence).toEqual(first.coverageFence);
  });
  it("reissues after unauthorized with the same operation and fresh flag", async () => {
    const mint = mintToken();
    result = { ok: false, error: { class: "unauthorized", message: "expired", httpStatus: 401 } };
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      result = { ok: true, value: { exists: true } };
      return {
        ...ack,
        result: {
          ok: false,
          error: { class: "unauthorized", message: "expired", httpStatus: 401 },
        },
      };
    });
    const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
    await expect(git.checkBranch("main")).resolves.toEqual({ exists: true });
    expect(mint.mock.calls.map(([, options]) => options?.fresh)).toEqual([false, true]);
  });
  it.each([401, 403, 404, 422])(
    "marks rejected mint %s invalid and schedules installation sync",
    async (status) => {
      const mint = mintToken().mockRejectedValue(new GithubAppApiError("mint", status));
      await expect(
        resolveGitCredential(db, { projectId: PROJECT, op: "fetch", actor: null }),
      ).rejects.toMatchObject({
        message: "GitHub App installation token refused",
        errorClass: "invalid",
        statusCode: status,
      });
      const [row] = await db
        .select()
        .from(githubAppInstallationReconciles)
        .where(eq(githubAppInstallationReconciles.installationId, "4242"));
      expect(row).toMatchObject({ generation: 1, reconciledGeneration: 0 });
      expect(mint).toHaveBeenCalledTimes(1);
    },
  );
  it.each([429, 500, 503])("keeps mint %s retryable without PAT downgrade", async (status) => {
    mintToken().mockRejectedValue(new GithubAppApiError("mint", status));
    await expect(
      resolveGitCredential(db, { projectId: PROJECT, op: "fetch", actor: null }),
    ).rejects.toMatchObject({ errorClass: "transient" });
  });
  it("keeps transport failures retryable", async () => {
    mintToken().mockRejectedValue(new Error("private transport details"));
    await expect(
      resolveGitCredential(db, { projectId: PROJECT, op: "fetch", actor: null }),
    ).rejects.toMatchObject({
      message: "GitHub App installation token request failed",
      errorClass: "transient",
    });
  });
  it("uses only the PAT for webhook administration and reports its absence distinctly", async () => {
    const mint = mintToken();
    const credential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "webhook_admin",
      operation: "deleteWebhook",
      actor: null,
    });
    expect(credential.principal).toBe("pat");
    await expect(
      resolveGitCredentialForSnapshot(db, {
        accountId: ACCOUNT,
        provider: "github",
        repoUrl: REPO,
        op: "webhook_admin",
        actor: null,
      }),
    ).rejects.toBeInstanceOf(WebhookAdminUnavailableError);
    expect(mint).not.toHaveBeenCalled();
    const appCredential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "fetch",
      actor: null,
    });
    const frozen = await createGitProviderForSnapshot(db, {
      accountId: ACCOUNT,
      provider: "github",
      repoUrl: REPO,
      credential: appCredential,
      envelope: appCredential.envelope,
      actor: null,
    });
    await expect(frozen.deleteWebhook("hook")).rejects.toBeInstanceOf(WebhookAdminUnavailableError);
    const projectProvider = await createGitProviderForProject(db, {
      projectId: PROJECT,
      actor: null,
      credential: appCredential,
    });
    await expect(projectProvider.deleteWebhook("hook")).rejects.toBeInstanceOf(
      WebhookAdminUnavailableError,
    );
    expect(mint).toHaveBeenCalledTimes(1);
  });
  it("accepts legacy www-bound PAT ciphertext without rewriting authenticated bytes", async () => {
    await db.delete(accountIntegrations).where(eq(accountIntegrations.id, "provider-app"));
    const legacyBind = {
      purpose: "git-token",
      target: "https://www.github.com",
      label: "",
    } as const;
    const secret = await sealTestSecret(db, ACCOUNT, "legacy-www-token", legacyBind);
    expect(normalizeGitHubRepoUrl("https://www.github.com/a/b")).toBe(REPO);
    expect(bindingMatches(secret.envelope.bind, gitTokenBinding(REPO))).toBe(true);
    expect(
      bindingMatches(
        { ...legacyBind, target: "https://www.github.com/path" },
        gitTokenBinding(REPO),
      ),
    ).toBe(false);
    const git = await createGitProviderForSnapshot(db, {
      accountId: ACCOUNT,
      provider: "github",
      repoUrl: "https://www.github.com/a/b",
      envelope: secret.envelope,
      actor: null,
    });
    await expect(git.checkBranch("main")).resolves.toEqual({ exists: true });
    expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1]).toMatchObject({
      token: secret.envelope,
    });
    expect(secret.envelope.bind).toEqual(legacyBind);
  });
});

describe("linked-user push selection", () => {
  it.each(["relink", "revoke"])(
    "retains the permission grant and user fence after a remote check: %s",
    async (change) => {
      const { insertProjectRemote } = await import("@/server/git/project-remotes");
      const { prepareRemoteCredential, assertRemoteCredential, createRemoteProvider } =
        await import("@/server/git/remote-credentials");
      const { projectGitRemotes } = await import("@/server/db/schema");
      await link("github");
      await reconnectWith(FALLBACK, ["repository-bound-reads-v1"]);
      const row = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId: ACCOUNT,
          projectId: PROJECT,
          state: "attached",
          repoUrl: "https://github.com/o/remote",
          origin: "https://github.com",
          gitProvider: "github",
          defaultBranch: "main",
          forgeRepoId: "19",
        }),
      );
      const ref = { accountId: ACCOUNT, projectId: PROJECT, remoteId: row.id };
      const id = "remote-push-app";
      try {
        await db.insert(accountIntegrations).values({
          id,
          accountId: ACCOUNT,
          provider: "github_app",
          externalId: "1919",
          displayName: "team",
          config: {
            targetLogin: "o",
            targetType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            boundByUserId: null,
            coverageSyncedAt: null,
            capabilities: {
              events: null,
              appPermissions: null,
              permissions: { metadata: "read", contents: "write", workflows: "write" },
              checkedAt: new Date().toISOString(),
            },
          },
          coverage: [{ repoId: "19", key: "o/remote", fullName: "o/remote" }],
        });
        vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
          token: "installation-test",
          expiresAt: new Date(Date.now() + 3600000),
          permissions: { metadata: "read", contents: "read" },
          repositoryIds: [19],
          repositorySelection: "selected",
        });
        const remote = await createRemoteProvider(db, ref);
        const preferred = await selectRuntimeForProviderOp(db, { accountId: ACCOUNT });
        await reconnectWith(preferred.id, []);
        const editorRuntime = preferred.id === FALLBACK ? PIN : FALLBACK;
        await reconnectWith(editorRuntime, [
          "repository-bound-reads-v1",
          REPOSITORY_EDITOR_READS_CAPABILITY,
        ]);
        vi.mocked(sendRuntimeCommand).mockClear();
        await expect(remote.checkBranch("release/next")).rejects.toThrow(
          "Connect a runtime to reach the repository",
        );
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        await reconnectWith(editorRuntime, [
          "repository-bound-reads-v1",
          REPOSITORY_EDITOR_READS_CAPABILITY,
          "repository-bound-branches-v1",
        ]);
        result = { ok: true, value: { exists: true } };
        await remote.checkBranch("release/next");
        expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[0]).toBe(editorRuntime);
        expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
          op: { type: "checkBranch", branch: "release/next", expectedRepositoryId: "19" },
        });
        result = { ok: true, value: { files: [], truncated: false } };
        await remote.listFiles({ ref: "main" });
        expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[0]).toBe(editorRuntime);
        expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
          op: { type: "listRepoFiles", ref: "main", expectedRepositoryId: "19" },
        });
        result = { ok: true, value: [] };
        await remote.findPullRequests({ headBranch: "feature", baseBranch: "main" });
        expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[0]).toBe(preferred.id);
        result = { ok: true, value: { allowed: true } };
        const prepared = await prepareRemoteCredential(db, ref, "push", {
          userId: "provider-user",
        });
        expect(prepared.credential.principal).toBe("user:push-link");
        expect(prepared.anchor.integrationId).toBe(id);
        expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
          op: { type: "checkUserPushAccess", expectedRepositoryId: "19" },
        });
        if (change === "relink")
          await db
            .update(credentialAccounts)
            .set({ forgeLogin: "other" })
            .where(eq(credentialAccounts.id, "push-link"));
        else
          await db
            .update(accountIntegrations)
            .set({ accessMode: "selected_projects" })
            .where(eq(accountIntegrations.id, id));
        await expect(
          db.transaction((tx) => assertRemoteCredential(tx, prepared)),
        ).rejects.toThrow();
      } finally {
        await db.delete(accountIntegrations).where(eq(accountIntegrations.id, id));
        await db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, row.id));
      }
    },
  );
  beforeEach(async () => {
    await db.delete(externalFailureCauses);
    await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, PROJECT));
  });
  afterEach(async () => {
    await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
    await db.delete(credentialAccounts).where(eq(credentialAccounts.userId, "provider-user"));
    vi.restoreAllMocks();
  });
  async function link(providerId: string, id = "push-link") {
    await db.insert(credentialAccounts).values({
      id,
      userId: "provider-user",
      providerId,
      accountId: "42",
      forgeLogin: "actor",
      scope: "openid,email,read_user,write_repository",
      oauthClientId: "linked-client",
      accessToken: encryptAppSecret(
        credentialAccountTokenRef("access_token_ciphertext", {
          userId: "provider-user",
          providerId,
          accountId: "42",
        }),
        "linked-access-secret",
      ),
      accessTokenExpiresAt: new Date(Date.now() + 3600_000),
    });
    vi.spyOn(getForgeTokenMinter(), "resolveOAuthClient").mockImplementation((provider) =>
      Promise.resolve({ provider, clientId: "linked-client" }),
    );
  }
  it.each(["github", "gitlab", "self-hosted"] as const)(
    "uses a sealed %s user token only for push, probes with automation",
    async (forge) => {
      const projectId = `linked-${forge}`;
      const repoUrl =
        forge === "github"
          ? "https://github.com/o/linked"
          : forge === "gitlab"
            ? "https://gitlab.com/g/private"
            : "https://linked.private.test/g/private";
      if (forge === "self-hosted")
        await db.insert(accountIntegrations).values({
          id: "linked-self-instance",
          accountId: ACCOUNT,
          provider: "gitlab_instance",
          displayName: "Linked",
          externalId: "linked.private.test",
          config: {
            applicationId: "app",
            clientSecretCiphertext: encryptGitlabInstanceSecret(
              "linked-self-instance",
              "synthetic-secret",
            ),
          },
        });
      await db.insert(projects).values({
        id: projectId,
        accountId: ACCOUNT,
        slug: projectId,
        repoUrl,
        gitProvider: forge === "github" ? "github" : "gitlab",
        defaultBranch: "main",
        forgeRepoId: "7",
      });
      await seedProjectGitToken(db, { accountId: ACCOUNT, projectId });
      await link(forge === "self-hosted" ? "gitlab:linked-self-instance" : forge);
      await reconnectWith(FALLBACK, []);
      result = { ok: true, value: { allowed: true } };
      const credential = await resolveGitCredential(db, {
        projectId,
        op: "push",
        actor: { userId: "provider-user" },
      });
      expect(credential.principal).toBe("user:push-link");
      expect(credential.authScheme).toBe(forge === "github" ? "github_token" : "gitlab_oauth");
      expect(JSON.stringify(credential)).not.toContain("linked-access-secret");
      expect(await openTestSecret(db, ACCOUNT, credential.envelope)).toBe("linked-access-secret");
      const command = vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[1];
      expect(command).toMatchObject({
        type: "ProviderOp",
        op: { type: "checkUserPushAccess", userId: "42", login: "actor" },
      });
      if (command?.type !== "ProviderOp") throw new Error("Expected provider command");
      expect(await openTestSecret(db, ACCOUNT, command.token)).not.toBe("linked-access-secret");
      expect(
        (
          await resolveGitCredential(db, {
            projectId,
            op: "provider_write",
            actor: { userId: "provider-user" },
          })
        ).principal,
      ).toBe("pat");
      expect(
        (await resolveGitCredential(db, { projectId, op: "push", actor: null })).principal,
      ).toBe("pat");
      expect(
        (
          await resolveGitCredential(db, {
            projectId,
            op: "push",
            actor: { userId: "provider-user" },
            fresh: true,
          })
        ).principal,
      ).toBe("pat");
      result = { ok: true, value: { allowed: false } };
      expect(
        (
          await resolveGitCredential(db, {
            projectId,
            op: "push",
            actor: { userId: "provider-user" },
          })
        ).principal,
      ).toBe("pat");
    },
  );

  it("falls back after refresh failure without exposing provider errors", async () => {
    await link("github");
    await reconnectWith(FALLBACK, []);
    result = { ok: true, value: { allowed: true } };
    await db.update(credentialAccounts).set({ accessTokenExpiresAt: new Date(0) });
    expect(
      (
        await resolveGitCredential(db, {
          projectId: PROJECT,
          op: "push",
          actor: { userId: "provider-user" },
        })
      ).principal,
    ).toBe("pat");
  });
  it("binds an existing local PR reviewer retry to the frozen host and renamed repository id", async () => {
    await link("github");
    await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, PROJECT));
    await reconnectWith(FALLBACK, []);
    result = {
      ok: false,
      error: { class: "repository_identity_mismatch", message: "repository renamed" },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await onPullRequestReady(db, {
        projectId: PROJECT,
        taskId: TASK,
        actor: { userId: "provider-user" },
        expectedRepository: { repoUrl: REPO, provider: "github", forgeRepoId: "7" },
        pullRequest: { number: 1033 },
        created: false,
      });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
        repoUrl: REPO,
        op: { type: "request_reviewers", number: 1033, expectedRepositoryId: "7" },
      });
    } finally {
      warn.mockRestore();
      await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
    }
  });

  it("refuses an existing PR reviewer retry when the frozen repository no longer matches the project", async () => {
    await link("github");
    await db.update(projects).set({ forgeRepoId: "8" }).where(eq(projects.id, PROJECT));
    await reconnectWith(FALLBACK, []);
    result = { ok: true, value: null };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await onPullRequestReady(db, {
        projectId: PROJECT,
        taskId: TASK,
        actor: { userId: "provider-user" },
        expectedRepository: { repoUrl: REPO, provider: "github", forgeRepoId: "7" },
        pullRequest: { number: 1034 },
        created: false,
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(
        await db.select().from(gitReviewRequests).where(eq(gitReviewRequests.prNumber, 1034)),
      ).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([true, false])(
    "requests review once across create and adoption, first created=%s",
    async (created) => {
      await link("github");
      await reconnectWith(FALLBACK, []);
      result = { ok: true, value: null };
      const input = {
        projectId: PROJECT,
        taskId: TASK,
        actor: { userId: "provider-user" },
        pullRequest: {
          id: "pr",
          number: created ? 31 : 32,
          webUrl: `${REPO}/pull/31`,
          headSha: "a".repeat(40),
        },
        created,
      };
      await onPullRequestReady(db, input);
      await onPullRequestReady(db, { ...input, created: false });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
        op: {
          type: "request_reviewers",
          userId: "42",
          login: "actor",
          number: input.pullRequest.number,
        },
      });
      expect(
        await db
          .select()
          .from(gitReviewRequests)
          .where(eq(gitReviewRequests.prNumber, input.pullRequest.number)),
      ).toHaveLength(1);
    },
  );
  it("an explicit PAT fallback inherits its key through factory prepare despite a blocked selected App", async () => {
    await db.delete(prReconciles).where(eq(prReconciles.projectId, PROJECT));
    await db.insert(accountIntegrations).values({
      id: "due-fallback-app",
      accountId: ACCOUNT,
      provider: "github_app",
      externalId: "4243",
      displayName: "Due App",
      accessMode: "all_projects",
      config: {
        targetLogin: "Acme",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: new Date().toISOString(),
      },
      coverage: [{ repoId: "7", fullName: "a/b", key: "a/b" }],
    });
    const id = ulid();
    await db.insert(prReconciles).values({
      id,
      projectId: PROJECT,
      repoId: "7",
      prNumber: 778,
      claimToken: "fallback-budget",
      claimUntil: new Date(Date.now() + 60000),
    });
    const selected = must(await forgeDueAdmission(db, "pr_reconciles", id), "selected");
    await db
      .insert(externalFailureCauses)
      .values({ id: ulid(), ...selected.key, blockedAt: new Date(), firstFailedAt: new Date() });
    const pat = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "webhook_admin",
      actor: null,
    });
    const held = must(resolvedCredentialIdentity(pat), "held PAT");
    expect(held.key).not.toBe(selected.key.credentialKey);
    result = {
      ok: true,
      value: {
        id: "778",
        number: 778,
        state: "open",
        webUrl: `${REPO}/pull/778`,
        mergeable: true,
        targetBranch: "main",
        headBranch: "feature",
        headSha: "a".repeat(40),
        mergeCommitSha: null,
        mergedAt: null,
      },
    };
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    try {
      const outcome = await runForgeDueUnit(
        db,
        "pr_reconciles",
        id,
        async () => {
          const git = await forgeDueCall(
            () =>
              createGitProviderForProject(db, { projectId: PROJECT, actor: null, credential: pat }),
            () => false,
            undefined,
            undefined,
            undefined,
            held,
          );
          await forgeDueCall(
            () => git.getPullRequestStatus({ number: 778 }),
            undefined,
            undefined,
            undefined,
            undefined,
            held,
          );
          return { next: null };
        },
        undefined,
        { leaseToken: "fallback-budget" },
      );
      expect(outcome).toHaveProperty("next", null);
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      expect(counter.queries.filter((q) => q.sql.includes("external_failure_causes"))).toHaveLength(
        1,
      );
    } finally {
      restore();
      await db.delete(accountIntegrations).where(eq(accountIntegrations.id, "due-fallback-app"));
    }
  });
  it.each([false, true])(
    "due factory and actual provider send share one admission (reset=%s)",
    async (reset) => {
      await db.delete(prReconciles).where(eq(prReconciles.projectId, PROJECT));
      const id = ulid();
      await db.insert(prReconciles).values({
        id,
        projectId: PROJECT,
        repoId: "7",
        prNumber: 777,
        claimToken: "due-budget",
        claimUntil: new Date(Date.now() + 60_000),
      });
      if (reset) {
        const admission = must(await forgeDueAdmission(db, "pr_reconciles", id), "admission");
        await db
          .insert(externalFailureCauses)
          .values({ id: ulid(), ...admission.key, resetAt: new Date(), episode: 2 });
      }
      result = {
        ok: true,
        value: {
          id: "777",
          number: 777,
          state: "open",
          webUrl: `${REPO}/pull/777`,
          mergeable: true,
          targetBranch: "main",
          headBranch: "feature",
          headSha: "a".repeat(40),
          mergeCommitSha: null,
          mergedAt: null,
        },
      };
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        const outcome = await runForgeDueUnit(
          db,
          "pr_reconciles",
          id,
          async () => {
            const git = await forgeDueCall(
              () => createGitProviderForProject(db, { projectId: PROJECT, actor: null }),
              () => false,
            );
            await forgeDueCall(() => git.getPullRequestStatus({ number: 777 }));
            return { next: null };
          },
          undefined,
          { leaseToken: "due-budget" },
        );
        expect(outcome).toHaveProperty("next", null);
        expect(sendRuntimeCommand).toHaveBeenCalledOnce();
        const ledger = counter.queries.filter((q) => q.sql.includes("external_failure_causes"));
        expect(ledger).toHaveLength(1);
        expect(ledger[0]?.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|FOR SHARE|FOR UPDATE)\b/i);
      } finally {
        restore();
      }
    },
  );
  it.each([false, true])(
    "reviewer send adds one lock-free ledger read (reset=%s)",
    async (reset) => {
      await db.delete(gitReviewRequests).where(eq(gitReviewRequests.prNumber, 1888));
      await link("github");
      await reconnectWith(FALLBACK, []);
      result = { ok: true, value: null };
      const frozen = must(
        await freezeForgeProjectConnection(
          db,
          must(
            (
              await db.select(projectRepoSelection()).from(projects).where(eq(projects.id, PROJECT))
            )[0],
            "project",
          ),
        ),
        "authority",
      );
      if (reset)
        await db.insert(externalFailureCauses).values({
          id: ulid(),
          accountId: ACCOUNT,
          system: "github",
          scopeKey: repositoryScopeKey({
            provider: "github",
            repoUrl: REPO,
            repoId: frozen.repository.id,
          }),
          credentialKey:
            frozen.config.via === "pat"
              ? `pat:${frozen.secretId}`
              : `app:${frozen.config.integrationId}`,
          workKind: "forge_review_request:request_reviewers",
          resetAt: new Date(),
          episode: 2,
        });
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        await onPullRequestReady(db, {
          projectId: PROJECT,
          taskId: TASK,
          actor: { userId: "provider-user" },
          pullRequest: { number: 1888 },
          created: true,
        });
        await onPullRequestReady(db, {
          projectId: PROJECT,
          taskId: TASK,
          actor: { userId: "provider-user" },
          pullRequest: { number: 1888 },
          created: false,
        });
        expect(sendRuntimeCommand).toHaveBeenCalledOnce();
        const ledger = counter.queries.filter((q) => q.sql.includes("external_failure_causes"));
        expect(ledger).toHaveLength(1);
        expect(ledger[0]?.sql).toMatch(/^\s*(SELECT|WITH)/i);
        expect(ledger[0]?.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|FOR SHARE|FOR UPDATE)\b/i);
      } finally {
        restore();
      }
    },
  );
  it.each(["access", "unit", "transient"] as const)(
    "admits fresh review units according to the shared %s cause budget",
    async (failure) => {
      await link("github");
      await reconnectWith(FALLBACK, []);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      result = {
        ok: false,
        error: {
          class:
            failure === "access" ? "forbidden" : failure === "unit" ? "not_found" : "transient",
          message: "private-provider-response",
          httpStatus: failure === "access" ? 403 : failure === "unit" ? 404 : 503,
        },
      };
      const input = {
        projectId: PROJECT,
        taskId: TASK,
        actor: { userId: "provider-user" },
        pullRequest: { number: failure === "access" ? 9001 : failure === "unit" ? 9011 : 9021 },
        created: true,
      };
      await onPullRequestReady(db, input);
      await onPullRequestReady(db, {
        ...input,
        pullRequest: { number: input.pullRequest.number + 1 },
      });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(failure === "access" ? 1 : 2);
      const [cause] = await db.select().from(externalFailureCauses);
      if (failure === "unit") expect(cause).toBeUndefined();
      else expect(cause?.blockedAt !== null).toBe(failure === "access");
      if (failure === "transient") {
        if (!cause) throw new Error("review cause missing");
        await db
          .update(externalFailureCauses)
          .set({ firstFailedAt: new Date(Date.now() - 24 * 3600_000) })
          .where(eq(externalFailureCauses.id, cause.id));
        await onPullRequestReady(db, {
          ...input,
          pullRequest: { number: input.pullRequest.number + 2 },
        });
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
        expect((await db.select().from(externalFailureCauses))[0]?.blockedAt).not.toBeNull();
      }
    },
  );

  it.each(["socket loss", "rate-limited 403", "rate-limited 429"])(
    "releases a reviewer claim on %s",
    async (failure) => {
      const prNumber = failure === "socket loss" ? 35 : failure.endsWith("403") ? 36 : 37;
      await link("github");
      await reconnectWith(FALLBACK, []);
      result = { ok: true, value: null };
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      if (failure === "socket loss")
        vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
          new CommandNotDispatchedError("socket closed before dispatch"),
        );
      else
        result = {
          ok: false,
          error: {
            class: "rate_limited",
            message: "retry later",
            httpStatus: failure.endsWith("403") ? 403 : 429,
          },
        };
      const input = {
        projectId: PROJECT,
        taskId: TASK,
        actor: { userId: "provider-user" },
        pullRequest: {
          id: "pr",
          number: prNumber,
          webUrl: `${REPO}/pull/${String(prNumber)}`,
          headSha: "a".repeat(40),
        },
        created: false,
      };
      await onPullRequestReady(db, input);

      expect(
        await db.select().from(gitReviewRequests).where(eq(gitReviewRequests.prNumber, prNumber)),
      ).toHaveLength(0);
      result = { ok: true, value: null };
      await onPullRequestReady(db, input);
      expect(
        await db.select().from(gitReviewRequests).where(eq(gitReviewRequests.prNumber, prNumber)),
      ).toHaveLength(1);
    },
  );
  it("logs fixed review failure metadata and never blocks publication or retries the mutation", async () => {
    await link("github");
    await reconnectWith(FALLBACK, []);
    result = { ok: false, error: { class: "forbidden", message: "private-provider-response" } };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const input = {
      projectId: PROJECT,
      taskId: TASK,
      actor: { userId: "provider-user" },
      pullRequest: { id: "pr", number: 34, webUrl: `${REPO}/pull/34`, headSha: "a".repeat(40) },
      created: true,
    };
    await expect(onPullRequestReady(db, input)).resolves.toBeUndefined();
    await onPullRequestReady(db, input);
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-provider-response");
  });
  it("matches self-hosted links only to their account and exact HTTPS host", async () => {
    await db.insert(accountIntegrations).values({
      id: "push-instance",
      accountId: ACCOUNT,
      provider: "gitlab_instance",
      displayName: "private",
      externalId: "gitlab.private.test",
      config: {
        applicationId: "app",
        clientSecretCiphertext: encryptGitlabInstanceSecret("push-instance", "synthetic-secret"),
      },
    });
    await link("gitlab:push-instance");
    const project = {
      id: PROJECT,
      accountId: ACCOUNT,
      repoUrl: "https://gitlab.private.test/group/repo",
      gitProvider: "gitlab" as const,
    };
    const actor = { userId: "provider-user" };
    expect(await findLinkedForgeActor(db, project, actor)).toMatchObject({
      providerId: "gitlab:push-instance",
    });
    for (const repoUrl of [
      "https://gitlab.com/g/r",
      "https://other.test/g/r",
      "https://gitlab.private.test:8443/g/r",
      "http://gitlab.private.test/g/r",
    ])
      expect(await findLinkedForgeActor(db, { ...project, repoUrl }, actor)).toBeNull();
    expect(await findLinkedForgeActor(db, { ...project, accountId: "foreign" }, actor)).toBeNull();
  });
});

async function withNativeClock(
  test: (clock: { now: () => number; advance: (ms: number) => void }) => Promise<void>,
) {
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await test({
      now: () => now,
      advance: (ms) => {
        now += ms;
      },
    });
  } finally {
    clock.mockRestore();
  }
}

function expectProviderBudget(index: number, deadlineMs: number) {
  const call = vi.mocked(sendRuntimeCommand).mock.calls[index];
  expect(call?.[1]).toMatchObject({ type: "ProviderOp", deadlineMs });
  expect(call?.[2]).toBe(deadlineMs + 5_000);
}

describe("forge operation and frozen dispatch", () => {
  function requireIdentityFixture<T>(value: T | null | undefined): T {
    return must(value, "missing repository identity fixture");
  }

  const target = { kind: "pr", number: 1 } as const;
  const receipt = {
    commentId: "19",
    authorId: "42",
    url: "https://github.com/a/b/pull/1#issuecomment-19",
  };
  const cases = [
    {
      type: "getPostingIdentity",
      value: { authorId: "42", login: "unc[bot]" },
      run: (git: RuntimeGitProvider) => git.getPostingIdentity({}),
    },
    {
      type: "getCommentTarget",
      value: { exists: true, confidential: false, state: "open" },
      run: (git: RuntimeGitProvider) => git.getCommentTarget({ target }),
    },
    {
      type: "postComment",
      value: receipt,
      run: (git: RuntimeGitProvider) => git.postComment({ target, body: "hello" }),
    },
    {
      type: "updateComment",
      value: receipt,
      run: (git: RuntimeGitProvider) =>
        git.updateComment({ target, commentId: "19", body: "hello" }),
    },
    {
      type: "deleteComment",
      value: { status: "deleted" },
      run: (git: RuntimeGitProvider) => git.deleteComment({ target, commentId: "19" }),
    },
    {
      type: "addReaction",
      value: { reactionId: "23" },
      run: (git: RuntimeGitProvider) =>
        git.addReaction({ target, commentId: "19", reaction: "+1", authorId: "42" }),
    },
    {
      type: "removeReaction",
      value: { status: "alreadyAbsent" },
      run: (git: RuntimeGitProvider) =>
        git.removeReaction({ target, commentId: "19", reactionId: "23" }),
    },
    {
      type: "findCommentByMarker",
      value: { status: "notFound" },
      run: (git: RuntimeGitProvider) =>
        git.findCommentByMarker({ target, marker: "<!-- unc:test -->", authorId: "42" }),
    },
    {
      type: "getPullRequestTarget",
      value: null,
      run: (git: RuntimeGitProvider) => git.getPullRequestTarget({ number: 1 }),
    },
    {
      type: "listOpenPullRequestsByHead",
      value: { pullRequests: [], truncated: false },
      run: (git: RuntimeGitProvider) => git.listOpenPullRequestsByHead({ headBranch: "topic" }),
    },
    {
      type: "resolveTagCommit",
      value: { status: "notFound" },
      run: (git: RuntimeGitProvider) => git.resolveTagCommit({ tag: "v1" }),
    },
  ];
  it.each(cases)("dispatches $type with frozen repository identity", async (entry) => {
    await reconnectWith(PIN, []);
    await reconnectWith(FALLBACK, []);
    const git = await snapshot(REPO, "github", "7");
    const value =
      entry.type === "getPullRequestTarget"
        ? await fakeForgeClient().getPullRequestTarget({ number: 1 })
        : entry.value;
    result = providerOpResultSchemas[entry.type as keyof typeof providerOpResultSchemas].parse({
      ok: true,
      value,
    });
    await expect(entry.run(git)).resolves.toEqual(value);
    const sent = vi.mocked(sendRuntimeCommand).mock.calls.at(-1);
    expect(sent?.[0]).toBe(PIN);
    if (sent?.[1].type !== "ProviderOp") throw new Error("missing provider command");
    expect(sent[1].op).toMatchObject({ type: entry.type, expectedRepositoryId: "7" });
  });
  it.each(cases)(
    "refuses $type without a frozen immutable repository id before dispatch",
    async (entry) => {
      const git = await snapshot(REPO, "github", null);
      expect(() => entry.run(git)).toThrow("Frozen repository identity required");
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    },
  );
  it("binds GitLab Events, ingress permissions and outbound preflight to frozen id 7 after path reuse", async () => {
    const repository = {
      host: "gitlab.com",
      id: "7",
      fullPath: "acme/api",
      url: "https://gitlab.com/acme/api",
    };
    await db
      .update(projects)
      .set({ gitProvider: "gitlab", repoUrl: repository.url, forgeRepoId: "7" })
      .where(eq(projects.id, PROJECT));
    await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    await db.delete(credentialAccounts).where(eq(credentialAccounts.userId, "provider-user"));
    await db.insert(credentialAccounts).values({
      id: randomUUID(),
      accountId: "1",
      providerId: "gitlab",
      forgeLogin: "alice",
      userId: "provider-user",
    });
    const frozen = requireIdentityFixture(
      await freezeForgeConnection(db, {
        accountId: ACCOUNT,
        projectId: PROJECT,
        provider: "gitlab",
        repository,
      }),
    );
    const roleId = randomUUID();
    const workflowId = randomUUID();
    await db.insert(roles).values({
      id: roleId,
      projectId: PROJECT,
      name: "Frozen routing coordinator",
      description: "Frozen identity fixture",
      systemPrompt: "Receive routed input",
      agent: { type: "claude", model: "opus" },
    });
    await db.insert(workflows).values({
      id: workflowId,
      projectId: PROJECT,
      name: "Frozen routing code",
      coordinatorRoleId: roleId,
    });
    await db
      .insert(members)
      .values({
        id: randomUUID(),
        organizationId: ACCOUNT,
        userId: "provider-user",
        role: "admin",
        createdAt: new Date(),
      })
      .onConflictDoNothing();
    await configureForgeAutomationFixture(db, {
      projectId: PROJECT,
      accountId: ACCOUNT,
      userId: "provider-user",
      workflowId,
    });
    ensureRoutingProviders();
    const registered = getIntegrationProvider("gitlab");
    const previous = { ...registered };
    Object.assign(registered, createForgeRoutingProvider("gitlab"));
    try {
      await reconnectWith(PIN, []);
      await reconnectWith(FALLBACK, []);
      let liveRepositoryId = "7";
      let writerAccessLevel = 0;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        const command = args[1];
        if (command.type !== "ProviderOp") throw new Error("missing provider op");
        const identityMismatch =
          "expectedRepositoryId" in command.op &&
          command.op.expectedRepositoryId !== liveRepositoryId;
        const response: ProviderOpResult = identityMismatch
          ? {
              ok: false,
              error: {
                class: "repository_identity_mismatch",
                message: "Repository identity changed",
              },
            }
          : command.op.type === "getMemberAccessLevel"
            ? { ok: true, value: { accessLevel: writerAccessLevel } }
            : { ok: true, value: { exists: true, confidential: true, state: "open" } };
        return { ...ack, result: providerOpResultSchemas[command.op.type].parse(response) };
      });
      const raw = forgeGitlabNote("CONFIDENTIAL ORIGINAL REPOSITORY CONTENT");
      raw.project = { id: 7, web_url: repository.url, path_with_namespace: repository.fullPath };
      raw.issue = { iid: 13, confidential: true };
      const attributes = raw.object_attributes;
      if (!attributes || typeof attributes !== "object" || Array.isArray(attributes))
        throw new Error("missing note attributes");
      raw.object_attributes = { ...attributes, noteable_type: "Issue" };
      const occurrence = requireIdentityFixture(
        normalizeGitlab("Note Hook", raw, { authority: frozen, receivedAt: new Date() })[0],
      );
      const admitted = await db.transaction(async (tx) => {
        await prepareInboxAdmissionAccount(tx, occurrence.accountId);
        return admitInboxOccurrence(tx, occurrence);
      });
      const delivery = requireIdentityFixture(
        (
          await db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, requireIdentityFixture(admitted.deliveryId)))
        )[0],
      );
      expect(JSON.stringify(await projectLoopEvents(db, [delivery]))).toContain(
        "CONFIDENTIAL ORIGINAL REPOSITORY CONTENT",
      );
      writerAccessLevel = 30;
      expect(await registered.permissionWitness?.(db, occurrence)).toMatchObject({
        expectedRepositoryId: "7",
        canWrite: true,
      });
      const coordinates = {
        connectionKey: `pat:${PROJECT}`,
        host: repository.host,
        repoId: "7",
        repoPath: repository.fullPath,
        targetKind: "issue" as const,
        number: 13,
        confidential: true,
        authority: frozen,
      };
      const channel = requireIdentityFixture(
        (
          await db
            .insert(taskChannels)
            .values({
              taskId: TASK,
              provider: "gitlab",
              kind: "issue_comment",
              coordinates,
              logicalKey: randomUUID(),
              privacy: "private",
              ownerUserId: "provider-user",
            })
            .returning()
        )[0],
      );
      const op = requireIdentityFixture(
        (
          await db
            .insert(integrationOutbox)
            .values({
              accountId: ACCOUNT,
              projectId: PROJECT,
              taskId: TASK,
              channelId: channel.id,
              destination: {
                provider: "gitlab",
                kind: "issue_comment",
                coordinates,
                logicalKey: channel.logicalKey,
                connection: {
                  accountId: ACCOUNT,
                  provider: "gitlab",
                  connectionKey: coordinates.connectionKey,
                },
              },
              op: "post",
              payload: { op: "post", text: "Original Result" },
              idempotencyKey: randomUUID(),
            })
            .returning()
        )[0],
      );
      const input = {
        subject: "task_channel" as const,
        accountId: ACCOUNT,
        projectId: PROJECT,
        channelRow: channel,
        outboxRow: op,
      };
      const prepare = createForgeSendPreparer();
      const signal = AbortSignal.timeout(30_000);
      expect(await prepare(db, input, { signal })).toHaveProperty("evidence");
      // The broad PAT can write issue 13 in replacement repository 8 at the same path.
      liveRepositoryId = "8";
      const visible = await projectLoopEvents(db, [delivery]);
      expect(JSON.stringify(visible)).toContain("CONFIDENTIAL ORIGINAL REPOSITORY CONTENT");
      await expect(registered.permissionWitness?.(db, occurrence)).rejects.toThrow(
        "repository_identity_mismatch",
      );
      expect(await prepare(db, input, { signal })).toMatchObject({
        refused: "repository_identity_mismatch",
        providerContacted: true,
        external: {
          failure: { disposition: "access", errorClass: "repository_identity_mismatch" },
          admission: { key: { workKind: "forge_outbox:getCommentTarget" } },
        },
      });
      await processIntegrationDelivery(db, delivery.id);
      expect(
        (
          await db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, delivery.id))
        )[0],
      ).toMatchObject({
        status: "settled",
        decision: "refused",
        reason: "repository_identity_mismatch",
      });
      const calls = vi.mocked(sendRuntimeCommand).mock.calls;
      expect(calls.length).toBeGreaterThan(3);
      for (const call of calls) {
        if (call[1].type !== "ProviderOp") throw new Error("missing provider op");
        expect(call[1].op).toMatchObject({ expectedRepositoryId: "7" });

        expect(call[1].op.type).not.toBe("postComment");
      }
      const invalid = { ...frozen, repository: { ...repository, id: "" } };
      expect(() => createForgeRuntimeProvider(db, invalid)).toThrow(
        "Frozen repository identity required",
      );
      vi.mocked(sendRuntimeCommand).mockClear();
      const invalidChannel = { ...channel, coordinates: { ...coordinates, authority: invalid } };
      expect(
        await createForgePrivateAccess(defaultForgeRoutingClientFactory).prepare(db, {
          channel: invalidChannel,
          actorOrViewerUserId: "provider-user",
        }),
      ).toBeNull();
      expect(
        await registered.permissionWitness?.(db, {
          ...occurrence,
          occurrenceId: randomUUID(),
          authorityEvidence: invalid,
        }),
      ).toBeNull();
      expect(await prepare(db, { ...input, channelRow: invalidChannel }, { signal })).toEqual({
        refused: "destination_unauthorized",
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      Object.assign(registered, previous);
      await db
        .update(projects)
        .set({ gitProvider: "github", repoUrl: REPO, forgeRepoId: "7", forgeAutomation: null })
        .where(eq(projects.id, PROJECT));
      await seedProjectGitToken(db, { accountId: ACCOUNT, projectId: PROJECT });
    }
  });
  it("pins GitHub permission reads to the immutable frozen repository id", async () => {
    await db
      .update(projects)
      .set({ gitProvider: "github", repoUrl: REPO, forgeRepoId: "7", forgeAutomation: null })
      .where(eq(projects.id, PROJECT));
    const frozen = requireIdentityFixture(
      await freezeForgeConnection(db, {
        accountId: ACCOUNT,
        projectId: PROJECT,
        provider: "github",
        repository: { ...forgeAuthority().repository, fullPath: "a/b", url: REPO },
      }),
    );
    const git = createForgeRuntimeProvider(db, frozen);
    await reconnectWith(PIN, []);
    await reconnectWith(FALLBACK, []);
    result = { ok: true, value: { permission: "write", userId: "1" } };
    await expect(
      git.getCollaboratorPermission({ userId: "1", login: "alice", expectedRepositoryId: "8" }),
    ).resolves.toMatchObject({ permission: "write" });
    expect(vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[1]).toMatchObject({
      type: "ProviderOp",
      op: { type: "getCollaboratorPermission", expectedRepositoryId: "7" },
    });
    result = {
      ok: false,
      error: { class: "repository_identity_mismatch", message: "Repository identity changed" },
    };
    await expect(
      git.getCollaboratorPermission({ userId: "1", login: "alice" }),
    ).rejects.toMatchObject({ errorClass: "repository_identity_mismatch", statusCode: null });
  });
  it.each([-2_000, 2_000])(
    "uses DB lease duration for status and merge with app skew %dms",
    async (skew) => {
      const frozen = await freezeForgeConnection(db, {
        accountId: ACCOUNT,
        projectId: PROJECT,
        provider: "github",
        repository: { ...forgeAuthority().repository, fullPath: "a/b", url: REPO },
      });
      if (!frozen) throw new Error("missing frozen PAT");
      await reconnectWith(PIN, []);
      const sample = await db.execute<{
        remainingMs: number;
        deadlineAt: string;
        startedAt: string;
      }>(sql`
      WITH sample AS MATERIALIZED (SELECT clock_timestamp() AS at)
      SELECT 500::double precision AS "remainingMs",
        to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "startedAt",
        to_char((at + interval '500 milliseconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "deadlineAt"
      FROM sample
    `);
      const timing = must(sample.rows[0], "DB lease sample missing");
      let monotonic = 10_000;
      const lease: providerDispatch.ProviderDispatchLease = {
        owner: { kind: "member_merge", id: "unit-command", claimToken: "unit-claim" },
        accountId: ACCOUNT,
        projectId: PROJECT,
        startedAt: timing.startedAt,
        deadlineAt: timing.deadlineAt,
        monotonicDeadlineAt: monotonic + Math.ceil(timing.remainingMs),
      };
      const signal = vi
        .spyOn(providerDispatch, "providerDispatchSignal")
        .mockResolvedValue(new AbortController().signal);
      const authority = vi
        .spyOn(providerDispatch, "assertProviderDispatchLease")
        .mockResolvedValue({ remainingMs: 500, original: false, freshActionStep: false });
      const wall = vi.spyOn(Date, "now").mockReturnValue(Date.now() + skew);
      const clock = vi.spyOn(performance, "now").mockImplementation(() => monotonic);
      try {
        const git = createForgeRuntimeProvider(db, frozen, {
          projectId: PROJECT,
          dispatchLease: lease,
        });
        const status = {
          id: "pr",
          number: 1,
          state: "open" as const,
          webUrl: "https://github.com/a/b/pull/1",
          mergeable: true,
          targetBranch: "main",
          headBranch: "feature",
          headSha: "a".repeat(40),
          mergeCommitSha: null,
          mergedAt: null,
        };
        result = { ok: true, value: status };
        const read = () =>
          readRepositoryPullRequestStatus({
            git,
            leaseDeadlineAt: must(lease.monotonicDeadlineAt, "monotonic deadline missing"),
            context: {
              projectId: PROJECT,
              taskId: TASK,
              attemptId: "unit-attempt",
              provider: "github",
              prNumber: 1,
            },
          });
        await expect(read()).resolves.toEqual(status);
        await expect(
          git.mergePullRequest({
            number: 1,
            expectedHeadSha: status.headSha,
            expectedBaseBranch: "main",
            deadlineAt: Date.now() + 200,
          }),
        ).resolves.toEqual(status);
        for (const call of vi.mocked(sendRuntimeCommand).mock.calls) {
          if (call[1].type === "ProviderOp") expect(call[1].deadlineMs).toBeLessThanOrEqual(500);
        }
        const last = vi.mocked(sendRuntimeCommand).mock.lastCall;
        if (last?.[1].type !== "ProviderOp") throw new Error("merge dispatch missing");
        expect(last[1].deadlineMs).toBeLessThanOrEqual(200);
        const calls = vi.mocked(sendRuntimeCommand).mock.calls.length;
        await expect(
          git.mergePullRequest({
            number: 1,
            expectedHeadSha: status.headSha,
            expectedBaseBranch: "main",
            deadlineAt: Date.now() - 1,
          }),
        ).rejects.toMatchObject({ errorClass: "deadline", mutationUnsent: true });
        monotonic += 500;
        await expect(read()).rejects.toThrow();
        await expect(
          git.mergePullRequest({
            number: 1,
            expectedHeadSha: status.headSha,
            expectedBaseBranch: "main",
          }),
        ).rejects.toThrow();
        expect(vi.mocked(sendRuntimeCommand).mock.calls).toHaveLength(calls);
      } finally {
        clock.mockRestore();
        wall.mockRestore();
        authority.mockRestore();
        signal.mockRestore();
      }
    },
  );

  it("preserves explicit operation deadline/signal and refuses a rotated pinned PAT without dispatch", async () => {
    await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, PROJECT));
    const repository = { ...forgeAuthority().repository, fullPath: "a/b", url: REPO };
    const frozen = await freezeForgeConnection(db, {
      accountId: ACCOUNT,
      projectId: PROJECT,
      provider: "github",
      repository,
    });
    if (!frozen) throw new Error("missing frozen PAT");
    await reconnectWith(PIN, []);
    await reconnectWith(FALLBACK, []);
    const controller = new AbortController();
    const signal = controller.signal;
    const deadlineAt = Date.now() + 15000;
    const git = createForgeRuntimeProvider(db, frozen, { projectId: PROJECT, deadlineAt, signal });
    result = { ok: true, value: { authorId: "42", login: "unc[bot]" } };
    await expect(git.getPostingIdentity({})).resolves.toEqual(result.value);
    const sent = vi.mocked(sendRuntimeCommand).mock.calls.at(-1);
    expect(sent?.[1]).toMatchObject({
      type: "ProviderOp",
      op: { type: "getPostingIdentity" },
    });
    if (sent?.[1].type !== "ProviderOp") throw new Error("missing provider command");
    expect(sent[1].deadlineMs).toBeGreaterThan(0);
    expect(sent[1].deadlineMs).toBeLessThanOrEqual(15000);
    vi.mocked(sendRuntimeCommand).mockClear();
    controller.abort();
    await expect(git.getPostingIdentity({})).rejects.toThrow();
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    const rotated = createForgeRuntimeProvider(db, frozen, { projectId: PROJECT });
    await db
      .update(secrets)
      .set({ updatedAt: new Date(Date.now() + 1000) })
      .where(eq(secrets.id, frozen.secretId ?? ""));
    await expect(rotated.getPostingIdentity({})).rejects.toThrow();
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });
  it.each([
    ["project URL with .git, frozen web URL without", `${REPO}.git`, REPO],
    ["project URL without .git, frozen URL with", REPO, `${REPO}.git`],
  ])(
    "dispatches a project-fenced frozen authority whose repository is spelled differently (%s)",
    async (_case, projectUrl, frozenUrl) => {
      await db
        .update(projects)
        .set({ repoUrl: projectUrl, forgeRepoId: "7" })
        .where(eq(projects.id, PROJECT));
      try {
        const frozen = requireIdentityFixture(
          await freezeForgeConnection(db, {
            accountId: ACCOUNT,
            projectId: PROJECT,
            provider: "github",
            repository: { ...forgeAuthority().repository, fullPath: "a/b", url: frozenUrl },
          }),
        );
        await reconnectWith(PIN, []);
        await reconnectWith(FALLBACK, []);
        const git = createForgeRuntimeProvider(db, frozen, { projectId: PROJECT });
        result = { ok: true, value: { authorId: "42", login: "unc[bot]" } };
        await expect(git.getPostingIdentity({})).resolves.toEqual(result.value);
        expect(vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[1]).toMatchObject({
          type: "ProviderOp",
          repoUrl: frozenUrl,
          op: { type: "getPostingIdentity" },
        });
        vi.mocked(sendRuntimeCommand).mockClear();
        await db
          .update(projects)
          .set({ repoUrl: "https://github.com/a/c.git" })
          .where(eq(projects.id, PROJECT));
        await expect(git.getPostingIdentity({})).rejects.toThrow();
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } finally {
        await db.update(projects).set({ repoUrl: REPO }).where(eq(projects.id, PROJECT));
      }
    },
  );
});

describe("effect operation healthy SQL budgets", () => {
  const cases: [TaskEffectKind, string][] = [
    ["result_member_merge", "mergePullRequest"],
    ["base_branch_provision", "checkBranch"],
    ["result_publish", "createPullRequest"],
    ["provider_merge_reconcile", "getPullRequest"],
    ["repository_mergeability_probe", "VerifyMergeability"],
    ["repository_lineage_probe", "VerifyRepositoryLineage"],
    ["commit_artifact_reconcile", "ListBranchCommits"],
  ];
  async function effect(kind: TaskEffectKind) {
    const [row] = await db
      .insert(taskEffects)
      .values({
        id: randomUUID(),
        taskId: TASK,
        effectKind: kind,
        originCycle: 0,
        payload: {},
        resultPublishStage: kind === "result_publish" ? "intent" : null,
        resultPublishCallAttempts: kind === "result_publish" ? 0 : null,
        target: randomUUID(),
        state: "leased",
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 60000),
        attemptState: "claimed",
      })
      .returning();
    return must(row, "effect owner");
  }
  afterEach(async () => {
    await db.delete(taskEffects).where(eq(taskEffects.taskId, TASK));
    await db.delete(accountIntegrations).where(eq(accountIntegrations.id, "budget-app"));
    await db
      .delete(accountIntegrations)
      .where(eq(accountIntegrations.id, "bot-901-gitlab.example"));
    await db.delete(credentialAccounts).where(eq(credentialAccounts.userId, "provider-user"));
    await db
      .update(projects)
      .set({ repoUrl: REPO, gitProvider: "github" })
      .where(eq(projects.id, PROJECT));
  });
  it("charges a URL-keyed failure to its selected project when another project shares the URL", async () => {
    const otherId = randomUUID();
    await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, PROJECT));
    await db.insert(projects).values({
      id: otherId,
      accountId: ACCOUNT,
      slug: otherId,
      repoUrl: REPO,
      gitProvider: "github",
      defaultBranch: "main",
    });
    const row = await effect("provider_merge_reconcile");
    let report: Awaited<ReturnType<typeof effectExternalFailure>>;
    const counter = createSqlStatementCounter();
    const stop = instrumentPgliteStatements(pglite, counter);
    try {
      await withExternalEffect(db, row, async () => {
        const admission = await prepareEffectExternalOperation("getPullRequest");
        expect(admission?.projectId).toBe(PROJECT);
        expect(admission?.repositoryScope?.projectId).toBe(PROJECT);
        expect(admission?.key.scopeKey).toBe("repo-url:github.com/a/b");
        report = await effectExternalFailure(
          new GitProviderError("safe", 503, "transient"),
          "getPullRequest",
        );
      });
      expect(counter.counts()).toMatchObject({
        statements: 1,
        reads: 1,
        writes: 0,
        locks: 0,
        transactions: 0,
      });
      stop();

      if (!report) throw new Error("effect report missing");
      const saved = await recordExternalFailure(db, report, {
        owner: { workKind: "task_effects", workId: row.id, taskId: TASK, projectId: PROJECT },
      });
      expect(saved).toMatchObject({
        projectId: PROJECT,
        scopeKey: "repo-url:github.com/a/b",
        failureCount: 1,
        disposition: "transient",
      });
      expect(await db.select().from(externalFailureCauses)).toHaveLength(1);
    } finally {
      stop();
      await db.delete(projects).where(eq(projects.id, otherId));
    }
  });
  it.each(
    cases.flatMap(
      ([kind, op]) =>
        [
          [kind, op, false],
          [kind, op, true],
        ] as const,
    ),
  )("%s:%s admission and wrapper reuse, reset tombstone=%s", async (kind, operation, tombstone) => {
    const row = await effect(kind);
    if (tombstone) {
      const selected = await db.execute<{
        account_id: string;
        system: "git" | "github";
        scope_key: string;
        work_kind: string;
        credential_key: string;
      }>(externalEffectKeysSql(sql`${row.id}`, operation));
      const key = must(selected.rows[0], "selected key");
      await db.insert(externalFailureCauses).values({
        id: randomUUID(),
        accountId: key.account_id,
        system: key.system,
        scopeKey: key.scope_key,
        workKind: key.work_kind,
        credentialKey: key.credential_key,
        resetAt: new Date(),
        episode: 2,
      });
    }
    const credential = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "provider_read",
      actor: null,
    });
    const counter = createSqlStatementCounter();
    const stop = instrumentPgliteStatements(pglite, counter);
    try {
      await withExternalEffect(db, row, async () => {
        await Promise.all([
          assertEffectExternalOperation(operation),
          assertEffectExternalOperation(operation),
        ]);
        const admission = await prepareEffectExternalOperation(operation);
        expect(admission?.blocked).toBe(false);
        await runEffectExternalOperation(operation, credential, () => Promise.resolve("ok"));
        await runEffectExternalOperation(operation, credential, () => Promise.resolve("ok"));
        expect(
          (await effectExternalFailure(new GitProviderError("safe", 403, "forbidden"), operation))
            ?.admission,
        ).toBe(admission);
        if (admission)
          expect(await clearExternalFailureCause(db, admission)).toEqual({
            outcome: "healthy_noop",
          });
      });
      expect(counter.counts()).toMatchObject({
        statements: 1,
        reads: 1,
        writes: 0,
        locks: 0,
        transactions: 0,
        savepoints: 0,
      });
    } finally {
      stop();
    }
  });
  it.each(["github_app", "gitlab_bot", "user"] as const)(
    "binds selected %s metadata without another gate read",
    async (kind) => {
      const base = await resolveGitCredential(db, { projectId: PROJECT, op: "fetch", actor: null });
      const row = await effect(
        kind === "user" ? "result_publish" : "repository_mergeability_probe",
      );
      const operation = kind === "user" ? "push" : "VerifyMergeability";
      let credential = base;
      if (kind === "user") {
        const [link] = await db
          .insert(credentialAccounts)
          .values({
            id: randomUUID(),
            userId: "provider-user",
            providerId: "github",
            accountId: "42",
            forgeLogin: "actor",
            accessToken: "as1.synthetic",
          })
          .returning();
        credential = {
          ...base,
          principal: `user:${must(link, "linked actor").id}`,
          authority: null,
          userFence: userCredentialFence(must(link, "linked actor")),
        };
      } else if (kind === "github_app") {
        const id = "budget-app";
        await db.insert(accountIntegrations).values({
          id,
          accountId: ACCOUNT,
          provider: "github_app",
          externalId: "424242",
          displayName: "Budget",
          config: {
            targetLogin: "a",
            targetType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            boundByUserId: null,
            coverageSyncedAt: new Date().toISOString(),
          },
          coverage: [{ repoId: "7", key: "a/b", fullName: "a/b" }],
          lifecycleRevision: 4,
          accessRevision: 5,
        });
        credential = {
          ...base,
          principal: "github_app",
          authority: {
            kind: "app",
            integrationId: id,
            coverageFence: { integrationId: id, lifecycleRevision: 4, accessRevision: 5 },
          },
        };
      } else {
        await db
          .update(projects)
          .set({ repoUrl: "https://gitlab.example/g/p", gitProvider: "gitlab" })
          .where(eq(projects.id, PROJECT));
        await seedGitlabBot(db, {
          accountId: ACCOUNT,
          host: "gitlab.example",
          memberships: [{ kind: "group", path: "g", accessLevel: 40 }],
        });
        credential = await resolveGitCredential(db, {
          projectId: PROJECT,
          op: "fetch",
          actor: null,
        });
      }
      const counter = createSqlStatementCounter();
      const stop = instrumentPgliteStatements(pglite, counter);
      try {
        await withExternalEffect(db, row, async () => {
          await assertEffectExternalOperation(operation);
          await runEffectExternalOperation(operation, credential, () => Promise.resolve("ok"));
          expect((await prepareEffectExternalOperation(operation))?.key.credentialKey).toMatch(
            kind === "github_app" ? /^app:/ : kind === "gitlab_bot" ? /^gitlab_bot:/ : /^user:/,
          );
        });
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
        });
      } finally {
        stop();
      }
    },
  );
  it("re-admits a credential revision once and refuses the superseded issued authority", async () => {
    const row = await effect("provider_merge_reconcile");
    const old = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "provider_read",
      actor: null,
    });
    await withExternalEffect(db, row, async () => {
      await assertEffectExternalOperation("getPullRequest");
      await db
        .update(secrets)
        .set({ updatedAt: new Date(Date.now() + 1000) })
        .where(eq(secrets.scopeId, PROJECT));
      const fresh = await resolveGitCredential(db, {
        projectId: PROJECT,
        op: "provider_read",
        actor: null,
      });
      const counter = createSqlStatementCounter();
      const stop = instrumentPgliteStatements(pglite, counter);
      try {
        await runEffectExternalOperation("getPullRequest", fresh, () => Promise.resolve("ok"));
        await runEffectExternalOperation("getPullRequest", fresh, () => Promise.resolve("ok"));
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
        });
        await expect(
          runEffectExternalOperation("getPullRequest", old, () => Promise.resolve("must not run")),
        ).rejects.toMatchObject({ reason: "credential" });
      } finally {
        stop();
      }
    });
  });
  it("binds linked-user fallback separately from the project credential", async () => {
    const row = await effect("result_publish");
    await db.insert(credentialAccounts).values({
      id: randomUUID(),
      userId: "provider-user",
      providerId: "github",
      accountId: "42",
      forgeLogin: "actor",
      accessToken: "as1.synthetic",
    });
    const pat = await resolveGitCredential(db, { projectId: PROJECT, op: "fetch", actor: null });
    await withExternalEffect(db, row, async () => {
      const user = await prepareEffectExternalOperation("push");
      expect(user?.key.credentialKey).toMatch(/^user:/);
      const counter = createSqlStatementCounter();
      const stop = instrumentPgliteStatements(pglite, counter);
      try {
        await runEffectExternalOperation("push", pat, () => Promise.resolve("ok"));
        await runEffectExternalOperation("push", pat, () => Promise.resolve("ok"));
        expect(
          (await effectExternalFailure(new GitProviderError("safe", 403, "forbidden"), "push"))
            ?.admission.key.credentialKey,
        ).toMatch(/^pat:/);
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
        });
      } finally {
        stop();
      }
    });
  });
  it("keeps the Result push identity out of owner-wide projections", async () => {
    await db.insert(credentialAccounts).values({
      id: randomUUID(),
      userId: "provider-user",
      providerId: "github",
      accountId: "42",
      forgeLogin: "actor",
      accessToken: "as1.synthetic",
    });
    const workKinds = async (kind: TaskEffectKind) => {
      const row = await effect(kind);
      const keys = await db.execute<{ work_kind: string; credential_key: string }>(
        externalEffectKeysSql(sql`${row.id}`),
      );
      return keys.rows.map((key) => key.work_kind).sort();
    };
    expect(await workKinds("result_publish")).toEqual([
      "forge_publish:createPullRequest",
      "forge_publish:findPullRequests",
      "forge_publish:getPullRequest",
      "forge_publish:updatePullRequest",
    ]);
    expect(await workKinds("base_branch_provision")).toEqual([
      "forge_branch_write:checkBranch",
      "forge_branch_write:pushBranch",
      "forge_branch_write:pushBranch",
    ]);
  });

  it.each(["linked-user cause", "empty ledger"] as const)(
    "never seeds a Result push cause from a push-marked clock (%s)",
    async (ledger) => {
      await db.insert(credentialAccounts).values({
        id: randomUUID(),
        userId: "provider-user",
        providerId: "github",
        accountId: "42",
        forgeLogin: "actor",
        accessToken: "as1.synthetic",
      });
      const row = await effect("result_publish");
      const now = new Date();
      const failedAt = new Date(now.getTime() - 25 * 3600000);
      await db
        .update(taskEffects)
        .set({
          state: "pending",
          leaseToken: null,
          leaseExpiresAt: null,
          availableAt: now,
          retryAttempts: 3,
          retryFirstFailedAt: failedAt,
          retryLastError: "external_operation:forge_publish:push",
        })
        .where(eq(taskEffects.id, row.id));
      if (ledger === "linked-user cause") {
        const [user] = (
          await db.execute<{
            account_id: string;
            system: "github";
            scope_key: string;
            work_kind: string;
            credential_key: string;
          }>(externalEffectKeysSql(sql`${row.id}`, "push"))
        ).rows;
        const key = must(user, "linked push key");
        expect(key.credential_key).toMatch(/^user:/);
        await db.insert(externalFailureCauses).values({
          id: randomUUID(),
          accountId: key.account_id,
          system: key.system,
          scopeKey: key.scope_key,
          workKind: key.work_kind,
          credentialKey: key.credential_key,
          firstFailedAt: new Date(now.getTime() - 60000),
          failureCount: 1,
          disposition: "transient",
        });
      }
      const before = await db.select().from(externalFailureCauses);
      await prepareEffectClaims(db, { effectIds: [row.id], lane: "db", limit: 1, now });
      expect(await db.select().from(externalFailureCauses)).toEqual(before);
      expect(
        await db
          .select()
          .from(externalFailureBlockedWork)
          .where(eq(externalFailureBlockedWork.workId, row.id)),
      ).toEqual([]);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, row.id)))[0]?.state,
      ).toBe("pending");
    },
  );

  it("folds raw-runtime admission into its existing owner read", async () => {
    for (const [kind, operation] of cases.slice(4)) {
      const row = await effect(kind);
      const counter = createSqlStatementCounter();
      const stop = instrumentPgliteStatements(pglite, counter);
      try {
        await withExternalEffect(db, row, async () => {
          const [owner] = await db
            .select({ observation: externalEffectAdmissionSql(row, operation) })
            .from(tasks)
            .where(eq(tasks.id, TASK));
          await captureEffectExternalOperation(
            operation,
            must(owner, "selected owner").observation,
          );
          await assertEffectExternalOperation(operation);
          await runEffectExternalOperation(operation, null, () => Promise.resolve("ok"));
        });
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
        });
      } finally {
        stop();
      }
    }
  });

  it.each(["owner", "credential"] as const)(
    "defers %s supersession without charging the retry budget",
    async (reason) => {
      const row = await effect("provider_merge_reconcile");
      const now = new Date();
      await db
        .update(taskEffects)
        .set({ state: "pending", leaseToken: null, leaseExpiresAt: null, availableAt: now })
        .where(eq(taskEffects.id, row.id));
      const handlers = {
        ...EFFECT_HANDLERS,
        provider_merge_reconcile: vi.fn(async () => {
          const error = new ExternalAdmissionSupersededError(reason);
          if (reason === "credential")
            await effectExternalFailure(new Error("wrapped", { cause: error }), "getPullRequest");
          throw error;
        }),
      };
      const result = await runEffectSweep(db, {
        effectIds: [row.id],
        now,
        limit: 1,
        lane: "db",
        handlers,
      });
      expect(result).toMatchObject({ claimed: 1, failed: 0, lostLease: 0 });
      const saved = must(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, row.id)))[0],
        "deferred owner",
      );
      expect(saved).toMatchObject({
        state: "pending",
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryGaveUpAt: null,
        leaseToken: null,
      });
      expect(saved.availableAt.getTime()).toBe(now.getTime() + 1000);
      expect(
        await runEffectSweep(db, { effectIds: [row.id], now, limit: 1, lane: "db", handlers }),
      ).toMatchObject({ claimed: 0 });
      await db
        .update(secrets)
        .set({ updatedAt: new Date(now.getTime() + 500) })
        .where(eq(secrets.scopeId, PROJECT));
      const credential = await resolveGitCredential(db, {
        projectId: PROJECT,
        op: "provider_read",
        actor: null,
      });
      const next = {
        ...EFFECT_HANDLERS,
        provider_merge_reconcile: async (attempt: typeof row) => {
          await withExternalEffect(db, attempt, () =>
            runEffectExternalOperation("getPullRequest", credential, () => Promise.resolve("ok")),
          );
          return { outcome: "succeeded" as const };
        },
      };
      expect(
        await runEffectSweep(db, {
          effectIds: [row.id],
          now: new Date(now.getTime() + 1000),
          limit: 1,
          lane: "db",
          handlers: next,
        }),
      ).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, row.id)))[0],
      ).toMatchObject({ state: "succeeded", retryAttempts: 0, retryFirstFailedAt: null });
    },
  );
  it.each([false, true])(
    "healthy claim folds observation into baseline statements, tombstone=%s",
    async (tombstone) => {
      const row = await effect("provider_merge_reconcile");
      const now = new Date();
      await db
        .update(taskEffects)
        .set({ state: "pending", leaseToken: null, leaseExpiresAt: null, availableAt: now })
        .where(eq(taskEffects.id, row.id));
      if (tombstone) {
        const selected = await db.execute<{
          account_id: string;
          system: "github";
          scope_key: string;
          work_kind: string;
          credential_key: string;
        }>(externalEffectKeysSql(sql`${row.id}`, "getPullRequest"));
        const key = must(selected.rows[0], "claim key");
        await db.insert(externalFailureCauses).values({
          id: randomUUID(),
          accountId: key.account_id,
          system: key.system,
          scopeKey: key.scope_key,
          workKind: key.work_kind,
          credentialKey: key.credential_key,
          resetAt: now,
          episode: 2,
        });
      }
      const counter = createSqlStatementCounter();
      const stop = instrumentPgliteStatements(pglite, counter);
      try {
        const claimed = await claimEffects(db, { effectIds: [row.id], lane: "db", limit: 1, now });
        expect(claimed).toHaveLength(1);
        expect(counter.counts()).toMatchObject({
          statements: 3,
          reads: 2,
          writes: 1,
          transactions: 0,
          savepoints: 0,
        });
        expect(
          counter.queries.filter((q) => /^\s*(insert|update|delete)/i.test(q.sql)),
        ).toHaveLength(1);
      } finally {
        stop();
      }
    },
  );
  it("rebinds a provider retry to the freshly issued credential before its next send", async () => {
    const row = await effect("base_branch_provision");
    const initial = await resolveGitCredential(db, {
      projectId: PROJECT,
      op: "provider_read",
      actor: null,
    });
    let issued = { ...initial, expiresAt: new Date(Date.now() + 60000) };
    const resolver = vi.fn(() => Promise.resolve(issued));
    setGitCredentialResolverForTests(resolver);
    const refreshedAt = new Date(Date.now() + 1000);
    vi.mocked(sendRuntimeCommand)
      .mockImplementationOnce(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        await db
          .update(secrets)
          .set({ updatedAt: refreshedAt })
          .where(eq(secrets.scopeId, PROJECT));
        if (initial.authority?.kind !== "pat") throw new Error("PAT fixture expected");
        issued = {
          ...issued,
          authority: { ...initial.authority, secretUpdatedAt: refreshedAt.toISOString() },
        };
        return {
          ...ack,
          result: {
            ok: false,
            error: { class: "unauthorized", message: "expired", httpStatus: 401 },
          },
        };
      })
      .mockImplementationOnce(async (...args) => ({
        ...(await acceptRuntimeCommand(...args)),
        result: { ok: false, error: { class: "forbidden", message: "safe", httpStatus: 403 } },
      }));
    const git = await createGitProviderForProject(db, { projectId: PROJECT, actor: null });
    const counter = createSqlStatementCounter();
    const stop = instrumentPgliteStatements(pglite, counter);
    try {
      await withExternalEffect(db, row, async () => {
        try {
          await git.checkBranch("main");
          throw new Error("provider refusal expected");
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          const report = await effectExternalFailure(error, "checkBranch");
          expect(report?.admission.rowContext?.fingerprint).toEqual([
            "pat",
            null,
            null,
            null,
            initial.authority?.kind === "pat" ? initial.authority.secretId : null,
            refreshedAt.toISOString(),
          ]);
        }
      });
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(2);
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(counter.queries.filter((q) => q.sql.includes("WITH external_key AS"))).toHaveLength(2);
      expect(
        counter.queries.filter((q) => /(?:insert into|update) "external_failure/i.test(q.sql)),
      ).toHaveLength(0);
    } finally {
      stop();
    }
  });
  it("a superseded lease cannot defer or charge its replacement owner", async () => {
    const row = await effect("provider_merge_reconcile");
    const now = new Date();
    await db
      .update(taskEffects)
      .set({ state: "pending", leaseToken: null, leaseExpiresAt: null, availableAt: now })
      .where(eq(taskEffects.id, row.id));
    const nextToken = randomUUID();
    const handlers = {
      ...EFFECT_HANDLERS,
      provider_merge_reconcile: async (attempt: typeof row) => {
        await db
          .update(taskEffects)
          .set({ leaseToken: nextToken })
          .where(eq(taskEffects.id, attempt.id));
        await withExternalEffect(db, attempt, () =>
          assertEffectExternalOperation("getPullRequest"),
        );
        return { outcome: "succeeded" as const };
      },
    };
    expect(
      await runEffectSweep(db, { effectIds: [row.id], now, limit: 1, lane: "db", handlers }),
    ).toMatchObject({ claimed: 1, lostLease: 1, failed: 0 });
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, row.id)))[0],
    ).toMatchObject({
      state: "leased",
      leaseToken: nextToken,
      retryAttempts: 0,
      retryFirstFailedAt: null,
    });
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
  });
  it("unlinked exhausted causes stop all seven kinds at pre-I/O admission and then suppress their links", async () => {
    for (const [kind, operation] of cases) {
      const row = await effect(kind);
      const selected = await db.execute<{
        account_id: string;
        system: "github" | "git";
        scope_key: string;
        work_kind: string;
        credential_key: string;
      }>(externalEffectKeysSql(sql`${row.id}`, operation));
      const key = must(selected.rows[0], "suppression key");
      await db.insert(externalFailureCauses).values({
        id: randomUUID(),
        accountId: key.account_id,
        system: key.system,
        scopeKey: key.scope_key,
        workKind: key.work_kind,
        credentialKey: key.credential_key,
        firstFailedAt: new Date(Date.now() - 25 * 3600000),
        failureCount: 1,
        disposition: "transient",
      });
      const observed = await db.execute<{ suppressed: boolean; coarse: boolean }>(
        sql`SELECT ${externalEffectSuppressedSql()} AS suppressed, ${externalEffectCoarseObservationSql()} AS coarse FROM task_effects WHERE id=${row.id}`,
      );
      expect(observed.rows[0]?.suppressed, operation).toBe(false);
      expect(observed.rows[0]?.coarse, operation).toBe(true);
      const send = vi.fn(() => Promise.resolve("sent"));
      await expect(
        withExternalEffect(db, row, () => runEffectExternalOperation(operation, null, send)),
      ).rejects.toMatchObject({ name: "ExternalCauseBlockedError" });
      expect(send).not.toHaveBeenCalled();
      const linked = await db.execute<{ suppressed: boolean }>(
        sql`SELECT ${externalEffectSuppressedSql()} AS suppressed FROM task_effects WHERE id=${row.id}`,
      );
      expect(linked.rows[0]?.suppressed, operation).toBe(true);
    }
  });
  it.each(["credential", "account"] as const)(
    "a coarse %s miss does no owner locking or admission",
    async (mismatch) => {
      const row = await effect("provider_merge_reconcile");
      const now = new Date();
      await db
        .update(taskEffects)
        .set({ state: "pending", leaseToken: null, leaseExpiresAt: null, availableAt: now })
        .where(eq(taskEffects.id, row.id));
      const selected = await db.execute<{
        account_id: string;
        system: "github";
        scope_key: string;
        work_kind: string;
        credential_key: string;
      }>(externalEffectKeysSql(sql`${row.id}`, "getPullRequest"));
      const key = must(selected.rows[0], "coarse key");
      await db.insert(externalFailureCauses).values({
        id: randomUUID(),
        accountId: mismatch === "account" ? "foreign" : key.account_id,
        system: key.system,
        scopeKey: key.scope_key,
        workKind: key.work_kind,
        credentialKey: mismatch === "credential" ? "pat:other" : key.credential_key,
        firstFailedAt: new Date(now.getTime() - 25 * 3600000),
        failureCount: 1,
        disposition: "transient",
      });
      const observed = await db.execute<{ coarse: boolean; exact: boolean }>(
        sql`SELECT ${externalEffectCoarseObservationSql()} AS coarse,${externalEffectObservationSql()} AS exact FROM task_effects WHERE id=${row.id}`,
      );
      expect(observed.rows[0]).toEqual({ coarse: mismatch === "credential", exact: false });
      const counter = createSqlStatementCounter();
      const stop = instrumentPgliteStatements(pglite, counter);
      try {
        await prepareEffectClaims(db, { effectIds: [row.id], lane: "db", limit: 1, now });
        expect(counter.counts()).toMatchObject({
          statements: mismatch === "credential" ? 2 : 1,
          reads: mismatch === "credential" ? 2 : 1,
          writes: 0,
          locks: 0,
          transactions: 0,
        });
      } finally {
        stop();
      }
    },
  );
  it("the coarse probe finds a full-key exhausted owner and settles it before any lease", async () => {
    const row = await effect("provider_merge_reconcile");
    const now = new Date();
    await db
      .update(taskEffects)
      .set({ state: "pending", leaseToken: null, leaseExpiresAt: null, availableAt: now })
      .where(eq(taskEffects.id, row.id));
    const selected = await db.execute<{
      account_id: string;
      system: "github";
      scope_key: string;
      work_kind: string;
      credential_key: string;
    }>(externalEffectKeysSql(sql`${row.id}`, "getPullRequest"));
    const key = must(selected.rows[0], "settlement key");
    await db.insert(externalFailureCauses).values({
      id: randomUUID(),
      accountId: key.account_id,
      system: key.system,
      scopeKey: key.scope_key,
      workKind: key.work_kind,
      credentialKey: key.credential_key,
      firstFailedAt: new Date(now.getTime() - 25 * 3600000),
      failureCount: 1,
      disposition: "transient",
    });
    const observed = await db.execute<{ coarse: boolean; exact: boolean }>(
      sql`SELECT ${externalEffectCoarseObservationSql()} AS coarse,${externalEffectObservationSql()} AS exact FROM task_effects WHERE id=${row.id}`,
    );
    expect(observed.rows[0]).toEqual({ coarse: true, exact: true });
    expect(await claimEffects(db, { effectIds: [row.id], lane: "db", limit: 1, now })).toEqual([]);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, row.id)))[0],
    ).toMatchObject({ state: "dead", attempts: 0, retryLastError: "external_cause_blocked" });
  });
  it("suppresses every kind on a retained historical blocked link", async () => {
    for (const [kind, operation] of cases) {
      const row = await effect(kind);
      const cause = await externalCauseGate(
        db,
        {
          accountId: ACCOUNT,
          system: "github",
          scopeKey: "repo:github:github.com:historic",
          workKind: "forge_publish:push",
          credentialKey: "pat:historic",
        },
        { firstFailedAt: new Date(Date.now() - 1000) },
      );
      if (!cause.causeId) throw new Error("cause missing");
      await db.insert(externalFailureBlockedWork).values({
        causeId: cause.causeId,
        workKind: "task_effects",
        workId: row.id,
        blockedAt: new Date(),
      });
      const observed = await db.execute<{ suppressed: boolean; coarse: boolean }>(
        sql`SELECT ${externalEffectSuppressedSql()} AS suppressed, ${externalEffectCoarseObservationSql()} AS coarse FROM task_effects WHERE id=${row.id}`,
      );
      expect(observed.rows[0]?.suppressed, operation).toBe(true);
      expect(observed.rows[0]?.coarse, operation).toBe(true);
    }
  });
});

it("sends branch-policy evidence once, with the remote's authority, only to a capable runtime", async () => {
  const { insertProjectRemote, retireProjectRemote } = await import("@/server/git/project-remotes");
  const { createRemoteProvider } = await import("@/server/git/remote-credentials");
  const { GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY, REPOSITORY_BOUND_PROVISION_CAPABILITIES } =
    await import("@/server/runtime/protocol");
  const { BRANCH_POLICY_EVIDENCE_BUDGET_MS } = await import("@/server/git/provider");
  const owned = {
    accountId: ACCOUNT,
    projectId: PROJECT,
    state: "attached",
    gitProvider: "github",
    origin: "https://github.com",
    defaultBranch: "main",
  } as const;
  const [appRemote, patRemote] = await db.transaction(async (tx) => [
    await insertProjectRemote(tx, {
      ...owned,
      repoUrl: "https://github.com/o/policy-app",
      name: "policy-app",
      forgeRepoId: "23",
    }),
    await insertProjectRemote(tx, {
      ...owned,
      repoUrl: "https://github.com/o/policy-pat",
      name: "policy-pat",
      forgeRepoId: "29",
    }),
  ]);
  const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
    token: "policy-evidence-token",
    expiresAt: new Date(Date.now() + 600_000),
    permissions: { metadata: "read", administration: "read" },
    repositoryIds: [23],
    repositorySelection: "selected",
  });
  try {
    await db.insert(accountIntegrations).values({
      id: "policy-evidence-app",
      accountId: ACCOUNT,
      provider: "github_app",
      externalId: "2323",
      displayName: "Policy evidence",
      config: {
        targetLogin: "o",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: null,
        capabilities: {
          events: null,
          appPermissions: null,
          checkedAt: new Date().toISOString(),
          permissions: {
            metadata: "read",
            contents: "write",
            workflows: "write",
            administration: "read",
          },
        },
      },
      coverage: [{ repoId: "23", key: "o/policy-app", fullName: "o/policy-app" }],
    });
    // An account PAT verified for the second repository only.
    const { accountIntegrationProjects } = await import("@/server/db/schema");
    const { unverifiedPat } = await import("../helpers/secrets");
    const { getEnvelopeWithIdentity, putSealedSecret } = await import("@/server/kbs/secrets-store");
    const { SECRET_NAMES } = await import("@/server/kbs/secret-names");
    const { repositoryCoordinates } = await import("@/server/git/repo-url");
    const pat = unverifiedPat(ACCOUNT);
    const patConfig = { ...pat.config, provider: "github" as const, origin: "https://github.com" };
    await db.insert(accountIntegrations).values({ ...pat, config: patConfig });
    await db
      .insert(accountIntegrationProjects)
      .values({ accountId: ACCOUNT, projectId: PROJECT, accountIntegrationId: pat.id });
    const slot = {
      accountId: ACCOUNT,
      scope: "account" as const,
      scopeId: pat.id,
      name: SECRET_NAMES.gitPatToken,
    };
    await putSealedSecret(db, { ...slot, ...(await sealTestSecret(db, ACCOUNT, "policy-pat")) });
    const stored = must(await getEnvelopeWithIdentity(db, slot), "policy PAT");
    await db
      .update(accountIntegrations)
      .set({
        config: {
          ...patConfig,
          verifiedSecret: { id: stored.secretId, updatedAt: stored.secretUpdatedAt },
        },
        coverage: [
          {
            repoUrl: patRemote.repoUrl,
            forgeRepoId: "29",
            repoUrlKey: repositoryCoordinates(patRemote.repoUrl).repoUrlKey,
            verifiedAt: new Date().toISOString(),
          },
        ],
      })
      .where(eq(accountIntegrations.id, pat.id));
    const ref = (remoteId: string) => ({ accountId: ACCOUNT, projectId: PROJECT, remoteId });
    const capable = [
      ...REPOSITORY_BOUND_PROVISION_CAPABILITIES,
      GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY,
    ];
    const old = [...REPOSITORY_BOUND_PROVISION_CAPABILITIES];
    for (const enabled of [false, true]) {
      await reconnectWith(FALLBACK, enabled ? [...capable, "branch-rule-credentials-v1"] : old);
      result = {
        ok: true,
        value: {
          requiresSignedCommits: true,
          ...(enabled ? { credentialRejected: true as const } : {}),
        },
      };
      const provider = await createRemoteProvider(db, ref(appRemote.id));
      await expect(provider.branchRules("main")).resolves.toEqual(result.value);
      const [, command] = must(vi.mocked(sendRuntimeCommand).mock.lastCall, "rules");
      if (command.type !== "ProviderOp") throw new Error("Expected ProviderOp");
      expect(command.resultFeatures).toEqual(enabled ? ["branch_rule_credentials"] : undefined);
    }
    result = {
      ok: true,
      value: { requiresSignedCommits: null, branchPolicy: { requiresSignedCommits: false } },
    };
    await reconnectWith(FALLBACK, capable);
    for (const [remote, authority, id] of [
      [appRemote, "installation", "23"],
      [patRemote, "account", "29"],
    ] as const) {
      vi.mocked(sendRuntimeCommand).mockClear();
      const git = await createRemoteProvider(db, ref(remote.id));
      await expect(git.branchPolicyEvidence("feat/x-y")).resolves.toEqual({
        requiresSignedCommits: false,
      });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      const [runtimeId, command] = must(vi.mocked(sendRuntimeCommand).mock.lastCall, "evidence");
      expect(runtimeId).toBe(FALLBACK);
      if (command.type !== "ProviderOp") throw new Error("Expected ProviderOp");
      expect(command.op).toEqual({
        type: "branch_rules",
        branch: "feat/x-y",
        expectedRepositoryId: id,
        branchPolicyEvidence: authority,
      });
      expect(command.deadlineMs).toBeLessThanOrEqual(BRANCH_POLICY_EVIDENCE_BUDGET_MS);
    }
    // An answer without the evidence stays undecided.
    result = { ok: true, value: { requiresSignedCommits: null } };
    await expect(
      (await createRemoteProvider(db, ref(appRemote.id))).branchPolicyEvidence("feat/x-y"),
    ).resolves.toBeNull();

    // Only an older runtime: nothing is sent.
    await reconnectWith(FALLBACK, old);
    vi.mocked(sendRuntimeCommand).mockClear();
    await expect(
      (await createRemoteProvider(db, ref(appRemote.id))).branchPolicyEvidence("feat/x-y"),
    ).rejects.toMatchObject({ name: "RuntimeRequiredError" });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();

    // Selected capable, then reconnected older before dispatch: unsent, so
    // inconclusive. The older socket's own refusal of the flagged command is
    // asserted with the runtime command capabilities.
    await reconnectWith(FALLBACK, capable);
    vi.mocked(sendRuntimeCommand).mockClear();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      await reconnectWith(args[0], old);
      return sendCommandWithAckLocal(
        args[0],
        wireEnvelopeOf(args),
        args[2],
        undefined,
        args[3],
        undefined,
        args[6],
      );
    });
    await expect(
      (await createRemoteProvider(db, ref(appRemote.id))).branchPolicyEvidence("feat/x-y"),
    ).rejects.toMatchObject({ name: "RuntimeRequiredError", mutationUnsent: true });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);

    // Reconnected capable: flagged again.
    await reconnectWith(FALLBACK, capable);
    result = {
      ok: true,
      value: { requiresSignedCommits: null, branchPolicy: { requiresSignedCommits: true } },
    };
    await expect(
      (await createRemoteProvider(db, ref(appRemote.id))).branchPolicyEvidence("feat/x-y"),
    ).resolves.toEqual({ requiresSignedCommits: true });
    expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
      op: { branchPolicyEvidence: "installation" },
    });

    // GitLab: nothing to read, nothing sent.
    vi.mocked(sendRuntimeCommand).mockClear();
    await expect(
      (await snapshot("https://gitlab.com/o/r", "gitlab")).branchPolicyEvidence("feat/x-y"),
    ).resolves.toBeNull();
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  } finally {
    mint.mockRestore();
    const { projectGitRemotes } = await import("@/server/db/schema");
    await db.transaction(async (tx) => {
      for (const remote of [patRemote, appRemote])
        for (const next of ["retiring", "retired"] as const)
          await retireProjectRemote(
            tx,
            { accountId: ACCOUNT, projectId: PROJECT, id: remote.id },
            next,
          );
    });
    expect(
      (await db.select().from(projectGitRemotes)).filter((row) => row.state !== "retired"),
    ).toEqual([]);
  }
});

it("binds the selected branch provider to the repository ID and fences mutation by its effect lease", async () => {
  const { insertProjectRemote } = await import("@/server/git/project-remotes");
  const { createSelectedBranchProvider } = await import("@/server/git/remote-credentials");
  const { commitSetupTaskEdit } = await import("@/server/task-state/setup-owner-mutation");
  const { readTaskExecutionRepository } = await import("@/server/git/task-repository");
  const { readSelectedBaseProvisionIntent } =
    await import("@/server/task-state/goal-base-provision-intent");
  const { members, taskStates, projectGitRemotes, events } = await import("@/server/db/schema");
  const { REPOSITORY_BOUND_BRANCHES_CAPABILITY, REPOSITORY_BOUND_PROVISION_CAPABILITIES } =
    await import("@/server/runtime/protocol");
  const appId = "bound-branch-app";
  const memberId = ulid();
  const provisionerId = ulid();
  const effectId = ulid();
  const leaseToken = crypto.randomUUID();
  const repoUrl = "https://github.com/o/selected";
  const remote = await db.transaction((tx) =>
    insertProjectRemote(tx, {
      accountId: ACCOUNT,
      projectId: PROJECT,
      state: "attached",
      repoUrl,
      gitProvider: "github",
      origin: "https://github.com",
      defaultBranch: "main",
      forgeRepoId: "19",
    }),
  );
  const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
    token: "scoped-branch-token",
    expiresAt: new Date(Date.now() + 600_000),
    permissions: { contents: "write", metadata: "read", administration: "read" },
    repositoryIds: [19],
    repositorySelection: "selected",
  });
  vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
  try {
    await db.insert(users).values({
      id: provisionerId,
      name: "Bound branch provisioner",
      email: `${provisionerId}@example.test`,
    });
    await db.insert(members).values({
      id: memberId,
      organizationId: ACCOUNT,
      userId: provisionerId,
      role: "member",
      createdAt: new Date(),
    });
    await db.insert(accountIntegrations).values({
      id: appId,
      accountId: ACCOUNT,
      provider: "github_app",
      externalId: "1919",
      displayName: "Bound branch",
      config: {
        targetLogin: "o",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: null,
        capabilities: {
          events: null,
          appPermissions: null,
          checkedAt: new Date().toISOString(),
          permissions: {
            metadata: "read",
            contents: "write",
            workflows: "write",
            administration: "read",
          },
        },
      },
      coverage: [{ repoId: "19", key: "o/selected", fullName: "o/selected" }],
    });
    const [set] = await db
      .update(tasks)
      .set({ kind: "goal", baseBranch: "topic", remoteId: remote.id })
      .where(eq(tasks.id, TASK))
      .returning();
    const row = must(set, "bound goal");
    const selected = await readTaskExecutionRepository(db, row);
    if (selected.kind !== "pinned") throw new Error("Missing pinned repository");
    await commitSetupTaskEdit(
      db,
      {
        projectId: PROJECT,
        taskId: TASK,
        projectSupportsDeliverable: () => true,
      },
      {
        goalBaseProvision: {
          actor: { userId: provisionerId },
          request: {
            kind: "create_if_missing",
            expectedCardChangeSeq: row.cardChangeSeq,
            branch: "topic",
            repositoryOwner: selected.verifiedOwner,
            sourceRef: "main",
          },
        },
      },
    );
    const recipe = must(await readSelectedBaseProvisionIntent(db, row, selected), "frozen recipe");
    await reconnectWith(FALLBACK, [...REPOSITORY_BOUND_PROVISION_CAPABILITIES]);
    const { provider: readOnly } = await createSelectedBranchProvider(db, selected);
    await expect(readOnly.checkBranch("topic")).resolves.toEqual({ exists: true });
    expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[0]).toBe(FALLBACK);
    expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
      repoUrl,
      op: { type: "checkBranch", expectedRepositoryId: "19" },
    });
    const { provider: git } = await createSelectedBranchProvider(db, selected, recipe);
    await reconnectWith(PIN, [REPOSITORY_BOUND_BRANCHES_CAPABILITY]);
    await db
      .update(projectGitRemotes)
      .set({ defaultBranch: "different-source" })
      .where(eq(projectGitRemotes.id, remote.id));
    const input = { branchName: "topic", baseShaOrRef: "refs/heads/main" };
    vi.mocked(sendRuntimeCommand).mockClear();
    await expect(git.pushBranch(input)).rejects.toMatchObject({ name: "CoverageChangedError" });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    const [state] = await db
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, TASK));
    const [stored] = await db
      .insert(taskEffects)
      .values({
        id: effectId,
        taskId: TASK,
        effectKind: "base_branch_provision",
        originCycle: must(state, "task state").cycle,
        payload: recipe,
        target: recipe.branch,
        state: "leased",
        leaseToken,
        leaseExpiresAt: new Date(Date.now() + 60_000),
        attemptState: "claimed",
      })
      .returning();
    const effect = must(stored, "provision owner");
    const { externalEffectRecordedKeySql } =
      await import("@/server/task-state/effects/external-selection");
    const cause = await db.execute(
      externalEffectRecordedKeySql(sql`${effect.id}`, "pushBranch", `app:${appId}`),
    );
    expect(cause.rows).toMatchObject([
      {
        scope_key: repositoryScopeKey({ provider: "github", repoUrl, repoId: "19" }),
        credential_key: `app:${appId}`,
      },
    ]);
    const write = () =>
      effectProviderDispatch.withProviderEffectDispatch(db, { id: effectId, leaseToken }, () =>
        withExternalEffect(db, effect, () => git.pushBranch(input)),
      );
    result = { ok: true, value: { branchName: "topic", tipSha: "a".repeat(40) } };
    const physical = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      const authority = must(args[3], "provider authority");
      const policy = must(args[6]?.policy, "provider fence");
      await db
        .update(taskEffects)
        .set({ leaseToken: crypto.randomUUID() })
        .where(eq(taskEffects.id, effectId));
      await executeDispatchPolicy({ db, authority }, policy, physical);
      throw new Error("Lease loss unexpectedly reached the socket");
    });
    await expect(write()).rejects.toMatchObject({ name: "ProviderDispatchLeaseExpired" });
    expect(physical).not.toHaveBeenCalled();
    await db.update(taskEffects).set({ leaseToken }).where(eq(taskEffects.id, effectId));
    await expect(write()).resolves.toEqual(result.value);
    expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[0]).toBe(FALLBACK);
    expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
      repoUrl,
      op: { type: "pushBranch", ...input, expectedRepositoryId: "19" },
    });
    expect(mint).toHaveBeenLastCalledWith(
      1919,
      expect.objectContaining({
        repositoryIds: [19],
        permissions: { contents: "write", metadata: "read" },
      }),
    );
  } finally {
    mint.mockRestore();
    vi.unstubAllEnvs();
    await db.delete(taskEffects).where(eq(taskEffects.id, effectId));
    await db
      .delete(events)
      .where(and(eq(events.taskId, TASK), eq(events.eventType, "GoalBaseProvisionIntent")));
    await db
      .update(tasks)
      .set({ kind: "regular", remoteId: null, baseBranch: null })
      .where(eq(tasks.id, TASK));
    await db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, remote.id));
    await db.delete(accountIntegrations).where(eq(accountIntegrations.id, appId));
    await db.delete(members).where(eq(members.id, memberId));
    await db.delete(users).where(eq(users.id, provisionerId));
  }
});
