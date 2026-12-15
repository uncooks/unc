import { collectNotices } from "@/server/notices/collect";
import {
  captureWebhookSetupAttempt,
  recordWebhookSetupFailure,
} from "@/server/git/webhook-setup-failure";
import {
  assertWebhookRegistrationFence,
  beginWebhookUpdate,
  claimWebhookRegistration,
  restoreDeniedWebhook,
} from "@/server/git/webhook-registration";
import { WebhookRegistrationChangedError } from "@/server/git/errors";
import { runForgeDueUnit } from "@/server/git/forge-retry";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import { armProjectWebhookReconciles } from "@/server/git/gitlab-bot/webhook-reconcile";
import { classifyExternalFailure } from "@/server/external-failure/classify";
import {
  deleteHookThroughCleanup,
  NoHookCredentialError,
  recordHookCleanupTarget,
} from "@/server/git/hook-cleanup";
import { externalCauseGate, repositoryScopeKey } from "@/server/external-failure";
import { externalFailureCauses, externalFailureBlockedWork } from "@/server/db/schema";
import { projectLoops } from "@/server/db/schema";
import { reconcileIntegrationLoopSeeds } from "@/server/integrations/routing/loop-seeds";
import { drainForgeStateFacts } from "../helpers/forge-routing";
import { ulid } from "ulid";
import type { PullRequestStatus } from "@/server/git/provider-types";
import { createHmac } from "node:crypto";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets";
import { POST as postProjectWebhookTransport } from "@/app/api/webhooks/[projectId]/route";
import {
  armProjectHookReconcile,
  consumeGithubAppCutovers,
  createProjectHookReconcileJob,
  createProjectHookCleanupJob,
  loadProjectHookMode,
} from "@/server/git/github-app/project-cutover";
import { deleteSecrets, putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  integrationChangeEvents,
  projectBranchRules,
  projectHookCleanups,
  projectWebhookRegistrations,
  projectHookReconciles,
} from "@/server/db/schema";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import {
  type SealedEnvelope,
  type SealedSecretInput,
  gitTokenBinding,
  gitTransportTokenBinding,
  runtimeEnvBinding,
} from "@/lib/sealed-secret";
import {
  AMBIGUOUS_COVERAGE_MESSAGE,
  NO_CREDENTIAL_MESSAGE,
  UNCOVERED_REPOSITORY_MESSAGE,
} from "@/lib/connection-label";
import { sealTestSecret, seedAccount, unverifiedPat } from "../helpers/secrets";
import { readProjectPat, setGitCredentialResolverForTests } from "@/server/git/credentials";
import type { ConnectionInput } from "@/server/git/select-validation-credential";
import {
  coverRepository,
  grantFakeIntegration,
  installFakeCoverage,
  revokeFakeCoverage,
  seedFakeIntegration,
  uninstallFakeCoverage,
  type FakeCoverage,
} from "../helpers/fake-coverage";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { projectRepoSelection } from "@/server/engine/repo";
import {
  artifacts,
  taskStates,
  projects,
  runtimes,
  webhookDeliveries,
  prReconciles,
  accountIntegrations,
  projectWebhookReconciles,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import {
  setupProjectWebhook,
  upgradeProjectWebhookEvents,
  WEBHOOK_EVENTS_VERSION,
  WebhookTargetChangedError,
} from "@/server/git/webhook-setup";
import { hasRuntimeDueWork } from "@/server/runtime/idle";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { drainDueJob } from "../helpers/drain-due-job";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { providerOpResultSchemas } from "@/server/runtime/protocol";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import { fakeBotUser, installFakeGitlabHost, seedGitlabBot } from "../helpers/fake-gitlab-bot";
import {
  GITLAB_BOT_WEBHOOK_DENIED_MESSAGE,
  GITLAB_BOT_WEBHOOK_DENIED_WARNING,
} from "@/lib/gitlab-bot";
import {
  GITLAB_BOT_REPOSITORY_UNRESOLVED,
  loadGitlabBotEnvelope,
} from "@/server/git/gitlab-bot/coverage";
import { setGitlabHostOpsForTests } from "@/server/git/gitlab-bot/host-ops";
import {
  consumeGitlabBotChanges,
  reconcileProjectWebhook,
} from "@/server/git/project-webhook-reconcile";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";

/**
 * Re-pointing a project at a different repository must unregister the hook on
 * the OLD repository (old URL + old token) and must never leave the row naming
 * a hook id that lives somewhere else. The two webhook writers —
 * `project.update` and `setupProjectWebhook` — also have to serialize against
 * each other, so an overlapping registration cannot restore a live secret for
 * a repository the project no longer tracks.
 */

/** Shared with the hoisted `vi.mock` factory below. */
const hooks = vi.hoisted(() => ({
  /** Every provider client built, in order, by the repo it was built against. */
  built: [] as { repoUrl: string | null; gitToken: SealedEnvelope }[],
  /** Ordered trace of the side effects a re-point fans out. */
  events: [] as string[],
  deleted: [] as { repoUrl: string | null; id: string }[],
  created: [] as { repoUrl: string | null }[],
  updated: [] as {
    repoUrl: string | null;
    webhookId: string;
    webhookUrl: string;
    secret: string;
  }[],
  onUpdate: null as null | (() => Promise<void>),
  /** Per-test overrides; both may await nested tRPC calls to force interleavings. */
  onDelete: null as null | ((repoUrl: string | null, id: string) => Promise<void>),
  onCreate: null as null | ((repoUrl: string | null) => Promise<void>),
  registerRefusal: null as null | (() => Promise<"transient" | "forbidden">),
  nextHookId: "hook-new",
  recoveredId: null as string | null,
  prStatus: null as PullRequestStatus | null,
  deleteNotFound: false,
  /** Runs inside `project.update`, between its read and its write. */
  onValidate: null as null | (() => Promise<void>),
  /** Each validation's credential: "pat" or the issuing source kind. */
  validations: [] as string[],
  /** Ciphertexts of PATs the forge refuses. */
  rejected: new Set<string>(),
  /** Owner the forge reports per PAT ciphertext. */
  owners: new Map<string, { login: string | null; email: string | null; repoId?: string | null }>(),
  /** Every GitlabProjectLookup dispatched, with its send-gate capability. */
  lookups: [] as { runtimeId: string; path: string; capability: string | string[] | undefined }[],
  /** Token ciphertext of every registerWebhook, in order. */
  registrars: [] as string[],
  /** Token ciphertexts GitLab answers 403 on hook administration. */
  forbidden: new Set<string>(),
  /** registerWebhook answers a transient failure while set. */
  failCreate: false,
  unauthorized: false,
  /** deleteWebhook answers a transient failure while set. */
  failDelete: false,
  signingSupported: false,
  signedCommits: null as boolean | null,
}));

vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

vi.mock("@/server/engine/agent-execution-repo", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/agent-execution-repo")>(
    "@/server/engine/agent-execution-repo",
  );
  return {
    ...actual,
    invalidateAgentExecutionTargets: vi.fn(() => {
      hooks.events.push("fence");
      return Promise.resolve();
    }),
  };
});

vi.mock("@/server/git/validate-project-credentials", async () => {
  const actual = await vi.importActual<typeof import("@/server/git/validate-project-credentials")>(
    "@/server/git/validate-project-credentials",
  );
  return {
    ...actual,
    // Returns a GitTokenOwner, matching the real signature — the router reads
    // the result to cache who the token is.
    validateProjectGitCredentials: vi.fn(
      async (input: { gitToken?: SealedEnvelope; credential?: { principal: string } }) => {
        if (hooks.onValidate) await hooks.onValidate();
        hooks.validations.push(input.gitToken ? "pat" : (input.credential?.principal ?? "none"));
        if (input.gitToken && hooks.rejected.has(input.gitToken.ct)) {
          const { GitProviderError } = await import("@/server/git/errors");
          throw new GitProviderError("Bad credentials", 401);
        }
        return (
          (input.gitToken && hooks.owners.get(input.gitToken.ct)) ?? {
            login: null,
            email: null,
          }
        );
      },
    ),
  };
});

const OLD_REPO = "https://github.com/o/old-repo";
const NEW_REPO = "https://github.com/o/new-repo";
const OLD_TOKEN = "token-old";

/** Registration attempts still in flight or awaiting recovery; settled attempts are retired. */
const liveRegistrationsOf = (projectId: string) =>
  and(
    eq(projectWebhookRegistrations.projectId, projectId),
    ne(projectWebhookRegistrations.state, "retired"),
  );

describe("repo re-point unregisters the old repository's webhook", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let caller: ReturnType<typeof appRouter.createCaller>;
  let accountId: string;
  let userId: string;
  let seq = 0;

  async function postProjectWebhook(...args: Parameters<typeof postProjectWebhookTransport>) {
    const response = await postProjectWebhookTransport(...args);
    await drainForgeStateFacts(db);
    return response;
  }

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    const owner = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "repo-change-webhook@example.com",
      password: "password12345",
      handle: "repo-change-webhook",
      organizationHandle: "repo-change-webhook-org",
    });
    accountId = owner.organizationId;
    userId = owner.userId;
    await createTestRuntime(db, {
      id: "webhook-runtime",
      accountId: accountId,
    });
    await connectTestRuntime(db, "webhook-runtime", {
      session: registerStubRuntimeSocket("webhook-runtime", []),
    });
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      const command = args[1];
      if (command.type !== "ProviderOp") throw new Error("Expected ProviderOp");
      if (command.op.type === "branch_rules")
        return {
          ...ack,
          result: { ok: true, value: { requiresSignedCommits: hooks.signedCommits } },
        };
      if (command.op.type === "checkBranch")
        return { ...ack, result: { ok: true, value: { exists: true } } };
      if (command.op.type === "probe")
        return {
          ...ack,
          result: providerOpResultSchemas.probe.parse({
            ok: true,
            value: { gitProvider: command.provider, defaultBranch: "main", repoId: "7" },
          }),
        };
      hooks.built.push({ repoUrl: command.repoUrl, gitToken: command.token });
      if (command.op.type === "findWebhookRegistration") {
        return {
          ...ack,
          result: providerOpResultSchemas.findWebhookRegistration.parse({
            ok: true,
            value: { id: hooks.recoveredId },
          }),
        };
      }
      const isHookAdmin =
        command.op.type === "deleteWebhook" || command.op.type === "registerWebhook";
      if (isHookAdmin && hooks.forbidden.has(command.token.ct)) {
        if (command.op.type === "registerWebhook") hooks.registrars.push(command.token.ct);
        return {
          ...ack,
          result: providerOpResultSchemas.registerWebhook.parse({
            ok: false,
            error: { class: "forbidden", message: "403 Forbidden", httpStatus: 403 },
          }),
        };
      }
      if (command.op.type === "deleteWebhook") {
        hooks.deleted.push({ repoUrl: command.repoUrl, id: command.op.webhookId });
        hooks.events.push("delete");
        if (hooks.onDelete) await hooks.onDelete(command.repoUrl, command.op.webhookId);
        if (hooks.failDelete)
          return {
            ...ack,
            result: providerOpResultSchemas.deleteWebhook.parse({
              ok: false,
              error: { class: "transient", message: "503 Service Unavailable", httpStatus: 503 },
            }),
          };
        return {
          ...ack,
          result: providerOpResultSchemas.deleteWebhook.parse({
            ok: true,
            value: hooks.deleteNotFound ? { notFound: true } : null,
          }),
        };
      }
      if (command.op.type === "registerWebhook") {
        hooks.registrars.push(command.token.ct);
        if (hooks.registerRefusal) {
          const refusal = await hooks.registerRefusal();
          return {
            ...ack,
            result: providerOpResultSchemas.registerWebhook.parse({
              ok: false,
              error:
                refusal === "transient"
                  ? { class: "transient", message: "502 Bad Gateway", httpStatus: 502 }
                  : { class: "forbidden", message: "403 Forbidden", httpStatus: 403 },
            }),
          };
        }
        if (hooks.unauthorized)
          return {
            ...ack,
            result: providerOpResultSchemas.registerWebhook.parse({
              ok: false,
              error: { class: "unauthorized", message: "private provider detail", httpStatus: 401 },
            }),
          };
        if (hooks.failCreate)
          return {
            ...ack,
            result: providerOpResultSchemas.registerWebhook.parse({
              ok: false,
              error: { class: "transient", message: "502 Bad Gateway", httpStatus: 502 },
            }),
          };
        hooks.created.push({ repoUrl: command.repoUrl });
        if (hooks.onCreate) await hooks.onCreate(command.repoUrl);
        return {
          ...ack,
          result: providerOpResultSchemas.registerWebhook.parse({
            ok: true,
            value: {
              id: hooks.nextHookId,
              ...(command.op.signingSecret ? { signed: hooks.signingSupported } : {}),
              ...(command.op.deferActivation ? { pendingActivation: true } : {}),
            },
          }),
        };
      }
      if (command.op.type === "updateWebhookEvents") {
        hooks.updated.push({
          repoUrl: command.repoUrl,
          webhookId: command.op.webhookId,
          webhookUrl: command.op.webhookUrl,
          secret: command.op.secret,
        });
        if (hooks.onUpdate) await hooks.onUpdate();
        return {
          ...ack,
          result: providerOpResultSchemas.updateWebhookEvents.parse({ ok: true, value: null }),
        };
      }
      if (command.op.type === "getPullRequest" && hooks.prStatus)
        return {
          ...ack,
          result: providerOpResultSchemas.getPullRequest.parse({ ok: true, value: hooks.prStatus }),
        };
      if (command.op.type === "gitlabProjectLookup") {
        hooks.lookups.push({ runtimeId: args[0], path: command.op.path, capability: args[7] });
        return {
          ...ack,
          result: providerOpResultSchemas.gitlabProjectLookup.parse({
            ok: true,
            value: {
              id: String(4200 + hooks.lookups.length),
              pathWithNamespace: command.op.path,
              defaultBranch: "main",
            },
          }),
        };
      }
      throw new Error("Unexpected provider operation");
    });
    const ctx = await createTRPCContext(owner.headers);
    ctx.db = db;
    caller = appRouter.createCaller(ctx);
  });

  afterAll(async () => destroyTestDatabase(pglite));

  beforeEach(async () => {
    await connectTestRuntime(db, "webhook-runtime", {
      session: registerStubRuntimeSocket("webhook-runtime", []),
    });
    hooks.events.length = 0;
    hooks.built.length = 0;
    hooks.deleted.length = 0;
    hooks.created.length = 0;
    hooks.onDelete = null;
    hooks.onCreate = null;
    hooks.registerRefusal = null;
    hooks.onUpdate = null;
    hooks.updated.length = 0;
    hooks.onValidate = null;
    hooks.nextHookId = "hook-new";
    hooks.recoveredId = null;
    hooks.deleteNotFound = false;
    hooks.prStatus = null;
    hooks.registrars.length = 0;
    hooks.forbidden.clear();
    hooks.failCreate = false;
    hooks.unauthorized = false;
    hooks.failDelete = false;
    hooks.signingSupported = false;
  });

  afterEach(() => {
    delete process.env.UNC_PUBLIC_URL;
    setGitCredentialResolverForTests(null);
  });

  it.each(["github", "gitlab"] as const)(
    "PAT %s create, attach and replacement never activate forge automation",
    async (provider) => {
      const id = await seedRegisteredProject(provider);
      const repoUrl = provider === "github" ? OLD_REPO : "https://gitlab.com/o/old-repo";
      const assertUnconfigured = async (projectId: string) => {
        expect((await row(projectId))?.forgeAutomation).toBeNull();
        expect(
          await db.select().from(projectLoops).where(eq(projectLoops.projectId, projectId)),
        ).toHaveLength(0);
      };
      await assertUnconfigured(id);
      await caller.project.update({
        id,
        gitToken: await sealTestSecret(db, accountId, "replacement-pat", gitTokenBinding(repoUrl)),
      });
      await assertUnconfigured(id);
      const bare = await caller.project.createForAccount({ accountId, slug: `bare-${provider}` });
      if (!bare) throw new Error("missing project");
      await caller.project.update({
        id: bare.id,
        repoUrl,
        defaultBranch: "main",
        gitToken: await sealTestSecret(db, accountId, OLD_TOKEN, gitTokenBinding(repoUrl)),
      });
      await assertUnconfigured(bare.id);
      await reconcileIntegrationLoopSeeds(db);
      await assertUnconfigured(id);
      await assertUnconfigured(bare.id);
    },
  );

  /** A project carrying a version-0 per-project webhook. */
  async function seedRegisteredProject(provider: "github" | "gitlab" = "github"): Promise<string> {
    seq += 1;
    const repoUrl = provider === "github" ? OLD_REPO : "https://gitlab.com/o/old-repo";
    const created = await caller.project.createForAccount({
      accountId,
      slug: `repo-change-${String(seq)}`,
      repoUrl,
      defaultBranch: "main",
      gitProvider: provider,
      gitToken: await sealTestSecret(db, accountId, OLD_TOKEN, gitTokenBinding(repoUrl)),
    });
    const id = created?.id ?? "";
    await db
      .update(projects)
      .set({ webhookId: "hook-old", webhookSecret: "secret-old", webhookEventsVersion: 0 })
      .where(eq(projects.id, id));
    hooks.built.length = 0;
    hooks.deleted.length = 0;
    hooks.created.length = 0;
    hooks.events.length = 0;
    hooks.updated.length = 0;
    return id;
  }

  async function row(id: string) {
    return (await db.select().from(projects).where(eq(projects.id, id)).limit(1))[0];
  }

  async function repoRow(id: string) {
    const found = (
      await db.select(projectRepoSelection()).from(projects).where(eq(projects.id, id)).limit(1)
    )[0];
    if (!found) throw new Error(`project ${id} missing`);
    return found;
  }

  describe("durable webhook setup failure", () => {
    async function hookless() {
      const id = await seedRegisteredProject();
      await db
        .update(projects)
        .set({ webhookId: null, webhookSecret: null })
        .where(eq(projects.id, id));
      return id;
    }

    it("records a 401 during create without failing the project", async () => {
      hooks.unauthorized = true;
      const project = await caller.project.createForAccount({
        accountId,
        slug: "create-hook-refused",
        gitProvider: "github",
        repoUrl: OLD_REPO,
        defaultBranch: "main",
        gitToken: await sealTestSecret(db, accountId, OLD_TOKEN, gitTokenBinding(OLD_REPO)),
      });
      if (!project) throw new Error("Missing created project");
      const stored = await row(project.id);
      expect(stored?.webhookId).toBeNull();
      expect(stored?.webhookSetupFailure?.code).toBe("token_invalid");
      expect(typeof stored?.webhookSetupFailure?.at).toBe("string");
      expect(JSON.stringify(stored?.webhookSetupFailure)).not.toContain("private provider detail");
    });

    it("records a PAT 403 and a token save arms a successful retry", async () => {
      const id = await hookless();
      const token = await readProjectPat(db, id);
      if (!token) throw new Error("Missing PAT");
      hooks.forbidden.add(token.envelope.ct);
      await expect(caller.project.setupWebhook({ id })).rejects.toThrow();
      expect((await row(id))?.webhookSetupFailure).toMatchObject({ code: "token_permission" });
      await caller.project.update({ id, defaultBranch: "other" });
      const demand = () =>
        db
          .select()
          .from(projectWebhookReconciles)
          .where(eq(projectWebhookReconciles.projectId, id));
      expect(await demand()).toEqual([]);
      await caller.project.update({
        id,
        gitToken: await sealTestSecret(db, accountId, "with-hook-scope", gitTokenBinding(OLD_REPO)),
      });
      expect((await demand())[0]?.dueAt).toBeInstanceOf(Date);
      await expect(reconcileProjectWebhook(db, id)).resolves.toMatchObject({ next: null });
      expect(await row(id)).toMatchObject({ webhookId: "hook-new", webhookSetupFailure: null });
    });

    it("attaches a repository and arms its first registration", async () => {
      const project = await caller.project.createForAccount({
        accountId,
        slug: "attach-first-hook",
      });
      if (!project) throw new Error("Missing created project");
      await caller.project.update({
        id: project.id,
        repoUrl: NEW_REPO,
        defaultBranch: "main",
        gitToken: await sealTestSecret(db, accountId, OLD_TOKEN, gitTokenBinding(NEW_REPO)),
      });
      const [demand] = await db
        .select()
        .from(projectWebhookReconciles)
        .where(eq(projectWebhookReconciles.projectId, project.id));
      expect(demand?.dueAt).toBeInstanceOf(Date);
      expect((await row(project.id))?.webhookId).toBeNull();
      await reconcileProjectWebhook(db, project.id);
      expect((await row(project.id))?.webhookId).toBe("hook-new");
    });

    it("records an absent runtime before exhaustion and clears after a successful retry", async () => {
      const id = await hookless();
      await db.update(runtimes).set({
        status: "disconnected",
        activeConnectionId: null,
        activeConnectionSeq: null,
        connectionLeaseAt: null,
      });
      expect(await reconcileProjectWebhook(db, id)).toHaveProperty("retryable");
      expect((await row(id))?.webhookSetupFailure).toMatchObject({ code: "runtime_unavailable" });
      await connectTestRuntime(db, "webhook-runtime", {
        session: registerStubRuntimeSocket("webhook-runtime", []),
      });
      await expect(reconcileProjectWebhook(db, id)).resolves.toMatchObject({ next: null });
      expect(await row(id)).toMatchObject({ webhookId: "hook-new", webhookSetupFailure: null });
    });

    it("diagnoses missing credentials and incomplete repository metadata separately", async () => {
      const missing = await hookless();
      await db.transaction((tx) => deleteSecrets(tx, "project", missing, [SECRET_NAMES.gitToken]));
      await reconcileProjectWebhook(db, missing);
      expect((await row(missing))?.webhookSetupFailure).toMatchObject({ code: "token_missing" });
      const incomplete = await hookless();
      await db.update(projects).set({ defaultBranch: null }).where(eq(projects.id, incomplete));
      await reconcileProjectWebhook(db, incomplete);
      expect((await row(incomplete))?.webhookSetupFailure).toMatchObject({
        code: "connection_problem",
      });
    });

    it.each(["background", "manual"] as const)(
      "keeps the newer manual 403 when the %s attempt finishes first",
      async (finishesFirst) => {
        const id = await hookless();
        hooks.registrars.length = 0;
        const started = {
          background: Promise.withResolvers<undefined>(),
          manual: Promise.withResolvers<undefined>(),
        };
        const release = {
          background: Promise.withResolvers<"transient">(),
          manual: Promise.withResolvers<"forbidden">(),
        };
        let calls = 0;
        hooks.registerRefusal = () => {
          const kind = ++calls === 1 ? "background" : "manual";
          started[kind].resolve(undefined);
          return release[kind].promise;
        };
        const background = reconcileProjectWebhook(db, id);
        await started.background.promise;
        const manual = caller.project.setupWebhook({ id });
        try {
          await started.manual.promise;
          if (finishesFirst === "background") {
            release.background.resolve("transient");
            await expect(background).resolves.toMatchObject({ retryable: "transient" });
            expect((await row(id))?.webhookSetupFailure?.code).toBe("unknown");
            release.manual.resolve("forbidden");
            await expect(manual).rejects.toThrow("403 Forbidden");
          } else {
            release.manual.resolve("forbidden");
            await expect(manual).rejects.toThrow("403 Forbidden");
            expect((await row(id))?.webhookSetupFailure?.code).toBe("token_permission");
            release.background.resolve("transient");
            await expect(background).resolves.toMatchObject({ retryable: "transient" });
          }
        } finally {
          release.background.resolve("transient");
          release.manual.resolve("forbidden");
          await Promise.allSettled([background, manual]);
        }
        expect(hooks.registrars).toHaveLength(2);
        expect(new Set(hooks.registrars).size).toBe(1);
        expect(await row(id)).toMatchObject({
          webhookId: null,
          webhookSetupFailure: { code: "token_permission" },
        });
      },
    );

    it("rejects older outcomes and attempts for a replaced target or token", async () => {
      const id = await hookless();
      const old = await captureWebhookSetupAttempt(db, await repoRow(id));
      const newer = await captureWebhookSetupAttempt(db, await repoRow(id));
      await recordWebhookSetupFailure(db, newer, "token_invalid");
      const latest = (await row(id))?.webhookSetupFailure;
      expect(latest).toMatchObject({ code: "token_invalid" });
      await recordWebhookSetupFailure(db, old, "public_origin");
      await recordWebhookSetupFailure(db, newer, "public_origin"); // Equal start time keeps the first result.
      expect((await row(id))?.webhookSetupFailure).toEqual(latest);

      const beforeTokenSave = await captureWebhookSetupAttempt(db, await repoRow(id));
      const replacementToken = await sealTestSecret(
        db,
        accountId,
        "rotation",
        gitTokenBinding(OLD_REPO),
      );
      await caller.project.update({ id, gitToken: replacementToken });
      await recordWebhookSetupFailure(db, beforeTokenSave, "public_origin");
      expect((await row(id))?.webhookSetupFailure).toEqual(latest);

      const beforeRepoint = await captureWebhookSetupAttempt(db, await repoRow(id));
      await caller.project.update({ id, repoUrl: NEW_REPO });
      expect((await row(id))?.webhookSetupFailure).toBeNull();
      await recordWebhookSetupFailure(db, beforeRepoint, "public_origin");
      expect((await row(id))?.webhookSetupFailure).toBeNull();
    });
  });

  describe("webhook family SQL admission budgets", () => {
    it("classifies a missing hook credential as access-permanent", () => {
      expect(classifyExternalFailure(new NoHookCredentialError())).toMatchObject({
        disposition: "access",
        errorClass: "forbidden",
      });
    });
    it("folds project and cleanup producer observations into baseline statements", async () => {
      const id = await seedRegisteredProject();
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        await db.transaction((tx) => armProjectHookReconcile(tx, [id]));
        expect(counter.counts()).toMatchObject({
          statements: 4,
          reads: 1,
          writes: 1,
          locks: 1,
          transactions: 1,
          commits: 1,
          savepoints: 0,
        });
        counter.reset();
        await db.transaction((tx) => armProjectWebhookReconciles(tx, [id]));
        expect(counter.counts()).toMatchObject({
          statements: 3,
          reads: 0,
          writes: 1,
          locks: 0,
          transactions: 1,
          commits: 1,
          savepoints: 0,
        });
        counter.reset();
        await db.transaction((tx) =>
          recordHookCleanupTarget(tx, {
            accountId,
            projectId: id,
            repoUrl: OLD_REPO,
            provider: "github",
            hookId: "budget-old",
          }),
        );
        expect(counter.counts()).toMatchObject({
          statements: 4,
          reads: 1,
          writes: 1,
          locks: 0,
          transactions: 1,
          commits: 1,
          savepoints: 0,
        });
      } finally {
        restore();
      }
    });
    it("reuses due assertion, factory and real client observations per reached operation", async () => {
      process.env.UNC_PUBLIC_URL = "https://unc.test";
      const id = await seedRegisteredProject();
      await db.transaction((tx) => armProjectWebhookReconciles(tx, [id]));
      const project = await repoRow(id);
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        const outcome = await runForgeDueUnit(db, "project_webhook_reconciles", id, async () => {
          await setupProjectWebhook(db, project);
          return { next: null };
        });
        expect(outcome).toHaveProperty("next", null);
        expect(hooks.created).toHaveLength(1);
        expect(hooks.deleted).toHaveLength(1);
        const admissionCounter = createSqlStatementCounter();
        for (const query of counter.queries)
          if (query.sql.includes("WITH external_key AS")) admissionCounter.record(query.sql);
        expect(admissionCounter.counts()).toMatchObject({
          statements: 2,
          reads: 2,
          writes: 0,
          locks: 0,
          transactions: 0,
          commits: 0,
          savepoints: 0,
          releases: 0,
        });
      } finally {
        restore();
      }
    });
    it.each([
      { tombstone: false, adHoc: false },
      { tombstone: true, adHoc: false },
      { tombstone: false, adHoc: true },
    ])(
      "inline cleanup uses one fresh observation, including credential selection (reset=$tombstone, adHoc=$adHoc)",
      async ({ tombstone, adHoc }) => {
        const id = await seedRegisteredProject();
        const project = await repoRow(id);
        const credential = await readProjectPat(db, id);
        if (!credential?.authority) throw new Error("missing credential");
        if (tombstone) {
          const admission = await externalCauseGate(db, {
            accountId,
            system: "github",
            scopeKey: repositoryScopeKey({
              provider: "github",
              repoUrl: OLD_REPO,
              repoId: project.forgeRepoId,
            }),
            credentialKey: `pat:${credential.authority.kind === "pat" ? credential.authority.secretId : ""}`,
            workKind: "forge_hook_cleanup:deleteWebhook",
          });
          await db.insert(externalFailureCauses).values({
            id: ulid(),
            ...admission.key,
            episode: 2,
            failureRevision: 3,
            resetAt: new Date(Date.now() - 60_000),
          });
        }
        const counter = createSqlStatementCounter();
        const restore = instrumentPgliteStatements(pglite, counter);
        try {
          expect(
            await deleteHookThroughCleanup(
              db,
              {
                accountId,
                projectId: id,
                repoUrl: OLD_REPO,
                provider: "github",
                hookId: "hook-old",
              },
              adHoc ? { ...credential, authority: null, userFence: null } : credential,
              null,
            ),
          ).toBe("deleted");
          const admissionCounter = createSqlStatementCounter();
          for (const query of counter.queries)
            if (query.sql.includes("WITH external_key AS")) admissionCounter.record(query.sql);
          expect(admissionCounter.counts()).toMatchObject({
            statements: 1,
            reads: 1,
            writes: 0,
            locks: 0,
            transactions: 0,
            commits: 0,
            savepoints: 0,
            releases: 0,
          });
          expect(counter.counts()).toMatchObject({
            statements: 47,
            reads: 34,
            writes: 5,
            locks: 15,
            transactions: 4,
            commits: 4,
            savepoints: 0,
            releases: 0,
          });
        } finally {
          restore();
        }
      },
    );
    it.each([false, true])(
      "upgrade events uses one fresh observation and no healthy clear (reset=%s)",
      async (tombstone) => {
        process.env.UNC_PUBLIC_URL = "https://unc.test";
        const id = await seedRegisteredProject();
        const project = await repoRow(id);
        if (tombstone) {
          const pat = await readProjectPat(db, id);
          if (!pat?.authority || pat.authority.kind !== "pat")
            throw new Error("missing PAT authority");
          const admission = await externalCauseGate(db, {
            accountId,
            system: "github",
            scopeKey: repositoryScopeKey({
              provider: "github",
              repoId: project.forgeRepoId,
              repoUrl: OLD_REPO,
            }),
            credentialKey: `pat:${pat.authority.secretId}`,
            workKind: "forge_webhook_admin:updateWebhookEvents",
          });
          await db.insert(externalFailureCauses).values({
            id: ulid(),
            ...admission.key,
            episode: 2,
            failureRevision: 3,
            resetAt: new Date(Date.now() - 60_000),
          });
        }
        const counter = createSqlStatementCounter();
        const restore = instrumentPgliteStatements(pglite, counter);
        try {
          await upgradeProjectWebhookEvents(db, project);
          expect(hooks.updated).toHaveLength(1);
          expect(counter.counts()).toMatchObject({
            statements: 46,
            reads: 32,
            writes: 6,
            locks: 13,
            transactions: 4,
            commits: 4,
            savepoints: 0,
            releases: 0,
          });
          const admissionCounter = createSqlStatementCounter();
          for (const query of counter.queries)
            if (query.sql.includes("WITH external_key AS")) admissionCounter.record(query.sql);
          expect(admissionCounter.counts()).toMatchObject({
            statements: 1,
            reads: 1,
            writes: 0,
            locks: 0,
            transactions: 0,
            commits: 0,
            savepoints: 0,
            releases: 0,
          });
          expect(counter.counts().savepoints).toBe(0);
        } finally {
          restore();
        }
      },
    );
  });

  async function ownedGitlab() {
    const id = await seedRegisteredProject("gitlab");
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    await db
      .update(projects)
      .set({ webhookId: null, webhookSecret: null })
      .where(eq(projects.id, id));
    await connectTestRuntime(db, "webhook-runtime", {
      session: registerStubRuntimeSocket("webhook-runtime", []),
    });
    hooks.signingSupported = true;
    return { id, captured: await repoRow(id) };
  }

  it("preserves the preceding secret until its remote deletion is confirmed", async () => {
    const id = await seedRegisteredProject("gitlab");
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    const captured = await repoRow(id);
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      hooks.onDelete = () => Promise.reject(new Error("Deletion outcome unknown"));
      hooks.failCreate = true;
      await expect(setupProjectWebhook(db, captured)).rejects.toThrow("502");
      expect(await row(id)).toMatchObject({
        webhookId: null,
        webhookSecret: captured.webhookSecret,
      });
      const attempts = await db
        .select()
        .from(projectWebhookRegistrations)
        .where(liveRegistrationsOf(id));
      expect(attempts).toContainEqual(
        expect.objectContaining({ state: "failed", webhookId: "hook-old" }),
      );
      hooks.onDelete = null;
      hooks.failCreate = false;
      hooks.onCreate = async () => {
        expect((await row(id))?.webhookSecret).toBeNull();
      };
      await db
        .update(projectHookCleanups)
        .set({ retryNotBefore: new Date(0) })
        .where(eq(projectHookCleanups.projectId, id));
      await setupProjectWebhook(db, await repoRow(id));
      expect((await row(id))?.webhookId).toBe("hook-new");
    } finally {
      report.mockRestore();
    }
  });

  it("records ownership before creation and before either configuration step", async () => {
    const { id, captured } = await ownedGitlab();
    hooks.onCreate = async () => {
      const attempts = await db
        .select()
        .from(projectWebhookRegistrations)
        .where(liveRegistrationsOf(id));
      expect(attempts).toEqual([expect.objectContaining({ state: "creating", webhookId: null })]);
    };
    hooks.onUpdate = async () => {
      const attempts = await db
        .select()
        .from(projectWebhookRegistrations)
        .where(liveRegistrationsOf(id));
      expect(attempts).toEqual([
        expect.objectContaining({ state: "ready", webhookId: "hook-new" }),
      ]);
      expect((await row(id))?.webhookId).toBeNull();
    };
    await setupProjectWebhook(db, captured);
    expect(hooks.updated).toHaveLength(2);
    expect(
      await db.select().from(projectWebhookRegistrations).where(liveRegistrationsOf(id)),
    ).toEqual([]);
  });

  it("reuses the winner when both callers capture null and A commits before B claims", async () => {
    const { id, captured } = await ownedGitlab();
    const other = await repoRow(id);
    await setupProjectWebhook(db, captured);
    const winner = await row(id);
    await setupProjectWebhook(db, other);
    expect((await row(id))?.webhookId).toBe(winner?.webhookId);
    expect((await row(id))?.webhookSecret).toBe(winner?.webhookSecret);
    expect(hooks.created).toHaveLength(1);
    expect(hooks.deleted).toEqual([]);
  });

  it("compensates only B's candidate when A commits during B's create", async () => {
    const { id, captured } = await ownedGitlab();
    const other = await repoRow(id);
    hooks.onCreate = async () => {
      hooks.onCreate = null;
      hooks.nextHookId = "winner";
      await setupProjectWebhook(db, other);
      hooks.nextHookId = "loser";
    };
    await setupProjectWebhook(db, captured);
    expect((await row(id))?.webhookId).toBe("winner");
    expect(hooks.deleted.map((entry) => entry.id)).toEqual(["loser"]);
    expect(
      await db.select().from(projectWebhookRegistrations).where(liveRegistrationsOf(id)),
    ).toEqual([]);
  });

  it("retains unknown creates without deleting any hook by URL on retry", async () => {
    const { id, captured } = await ownedGitlab();
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      hooks.failCreate = true;
      await expect(setupProjectWebhook(db, captured)).rejects.toThrow("502");
      const unknown = await db
        .select()
        .from(projectWebhookRegistrations)
        .where(liveRegistrationsOf(id));
      expect(unknown).toEqual([expect.objectContaining({ state: "unknown", webhookId: null })]);
      expect(report).toHaveBeenCalledWith(
        expect.stringContaining("unknown, registration attempt"),
        expect.any(Error),
      );
      hooks.failCreate = false;
      await setupProjectWebhook(db, await repoRow(id));
      expect(hooks.deleted).toEqual([]);
      expect(
        await db.select().from(projectWebhookRegistrations).where(liveRegistrationsOf(id)),
      ).toEqual(
        // The recovery lookup leases the unknown attempt it searches for.
        unknown.map((row) => ({
          ...row,
          providerDispatchStartedAt: expect.any(Date) as Date,
          providerDispatchLeaseUntil: expect.any(Date) as Date,
        })),
      );
    } finally {
      report.mockRestore();
    }
  });

  it("records a marker-matched unknown id before guarded cleanup", async () => {
    const { id, captured } = await ownedGitlab();
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      hooks.failCreate = true;
      await expect(setupProjectWebhook(db, captured)).rejects.toThrow("502");
      hooks.failCreate = false;
      hooks.recoveredId = "recovered-owned-hook";
      hooks.onDelete = async (_repo, hookId) => {
        if (hookId !== "recovered-owned-hook") throw new Error("Unexpected cleanup target");
        expect(
          await db.select().from(projectWebhookRegistrations).where(liveRegistrationsOf(id)),
        ).toContainEqual(expect.objectContaining({ state: "failed", webhookId: hookId }));
        expect((await row(id))?.webhookId).toBeNull();
      };
      await setupProjectWebhook(db, await repoRow(id));
      expect(hooks.deleted.map((entry) => entry.id)).toEqual(["recovered-owned-hook"]);
      expect(
        await db.select().from(projectWebhookRegistrations).where(liveRegistrationsOf(id)),
      ).toEqual([]);
    } finally {
      report.mockRestore();
    }
  });

  it("retries only the recorded owned id after cleanup fails", async () => {
    const { id, captured } = await ownedGitlab();
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      hooks.onUpdate = () => Promise.reject(new Error("Configuration timeout"));
      hooks.onDelete = () => Promise.reject(new Error("Cleanup timeout"));
      await expect(setupProjectWebhook(db, captured)).rejects.toThrow("Configuration timeout");
      expect(
        await db.select().from(projectWebhookRegistrations).where(liveRegistrationsOf(id)),
      ).toEqual([expect.objectContaining({ state: "failed", webhookId: "hook-new" })]);
      hooks.onUpdate = null;
      hooks.onDelete = null;
      hooks.nextHookId = "retried-hook";
      await db
        .update(projectHookCleanups)
        .set({ retryNotBefore: new Date(0) })
        .where(eq(projectHookCleanups.projectId, id));
      await setupProjectWebhook(db, await repoRow(id));
      expect(hooks.deleted.map((entry) => entry.id)).toEqual(["hook-new", "hook-new"]);
      expect((await row(id))?.webhookId).toBe("retried-hook");
      expect(
        await db.select().from(projectWebhookRegistrations).where(liveRegistrationsOf(id)),
      ).toEqual([]);
    } finally {
      report.mockRestore();
    }
  });

  it.each([true, false])(
    "stores the selected encrypted GitLab hook secret and verifies delivery, signed=%s",
    async (signed) => {
      const id = await seedRegisteredProject("gitlab");
      process.env.UNC_PUBLIC_URL = "https://unc.test";
      await connectTestRuntime(db, "webhook-runtime", {
        session: registerStubRuntimeSocket("webhook-runtime", []),
      });
      hooks.signingSupported = signed;
      await caller.project.setupWebhook({ id });
      const stored = await row(id);
      if (!stored?.webhookSecret) throw new Error("Missing encrypted hook secret");
      const secret = decryptAppSecret(
        { table: "projects", column: "webhook_secret_ciphertext", rowId: id },
        stored.webhookSecret,
      );
      const registration = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map((call) => call[1])
        .findLast(
          (command) => command.type === "ProviderOp" && command.op.type === "registerWebhook",
        );
      if (registration?.type !== "ProviderOp" || registration.op.type !== "registerWebhook")
        throw new Error("Missing registration");
      expect(secret).toBe(signed ? registration.op.signingSecret : registration.op.secret);
      expect(stored.webhookSecret).not.toContain(secret);
      if (signed) expect(Buffer.from(secret.slice(6), "base64")).toHaveLength(32);
      expect(await caller.project.getWebhookStatus({ id })).toEqual({
        isSet: true,
        source: "project",
        authentication: signed ? "signed" : "secret_token",
      });
      const browser = await caller.project.get({ id });
      expect(browser).not.toHaveProperty("webhookSecret");
      expect(JSON.stringify(browser)).not.toContain(secret);
      const body = JSON.stringify({
        project: { id: Number(stored.forgeRepoId ?? "7") },
        object_attributes: { iid: 42, action: "open", state: "opened" },
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const messageId = `registration-${id}`;
      const headers: Record<string, string> = {
        "x-gitlab-event": "Merge Request Hook",
        "webhook-id": messageId,
      };
      if (signed) {
        headers["webhook-timestamp"] = timestamp;
        headers["webhook-signature"] = `v1,${createHmac(
          "sha256",
          Buffer.from(secret.slice(6), "base64"),
        )
          .update(`${messageId}.${timestamp}.${body}`)
          .digest("base64")}`;
      } else headers["x-gitlab-token"] = secret;
      const response = await postProjectWebhook(
        new Request(`https://unc.test/api/webhooks/${id}`, { method: "POST", headers, body }),
        { params: Promise.resolve({ projectId: id }) },
      );
      expect(response.status).toBe(200);
      expect(
        await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.projectId, id)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.connectionKey, `pat:${id}`)),
      ).toEqual([]);
      const facts = await db
        .select()
        .from(integrationReceipts)
        .where(eq(integrationReceipts.connectionKey, `pat:${id}`));
      expect(facts).toMatchObject([
        {
          accountId,
          provider: "gitlab",
          eventClass: "provider_state_fact",
          occurrenceId: expect.stringContaining('"core:Merge Request Hook"') as string,
          decision: "action",
          reason: "state_fact_recorded",
        },
      ]);
      expect(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(
            inArray(
              integrationInboxDeliveries.receiptId,
              facts.map((fact) => fact.id),
            ),
          ),
      ).toEqual([]);
      await db.update(projects).set({ webhookEventsVersion: 0 }).where(eq(projects.id, id));
      await upgradeProjectWebhookEvents(db, await repoRow(id));
      expect(hooks.updated.at(-1)?.secret).toBe(secret);
    },
  );

  it("refuses a URL that names no repository as a repoUrl input error and keeps coverage null", async () => {
    const message = "GitHub repo URL must include owner and repository";
    await expect(
      caller.project.probeRepository({ accountId, repoUrl: "https://github.com/acme" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message,
      cause: { fields: { repoUrl: message } },
    });
    expect(
      await caller.project.repositoryCoverage({ accountId, repoUrl: "https://github.com/acme" }),
    ).toBeNull();
  });

  it("maps a missing runtime to PRECONDITION_FAILED", async () => {
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    await db.update(runtimes).set({ status: "disconnected" });
    try {
      await expect(
        caller.project.probeRepository({
          accountId,
          repoUrl: OLD_REPO,
          gitToken: await sealTestSecret(db, accountId, OLD_TOKEN),
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "Connect a runtime to reach the repository.",
      });
      expect(await caller.runtime.repositoryStatus({ accountId })).toEqual({ connected: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("requires a replacement token for another repository origin", async () => {
    const id = await seedRegisteredProject();
    const before = await row(id);
    await expect(
      caller.project.update({ id, repoUrl: "https://gitlab.example.test/o/r" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Re-enter the repository token when changing its origin",
    });
    expect(await row(id)).toEqual(before);
    expect(hooks.deleted).toEqual([]);
    await caller.project.update({
      id,
      repoUrl: "https://gitlab.example.test/o/r",
      gitToken: await sealTestSecret(
        db,
        accountId,
        "replacement-token",
        gitTokenBinding("https://gitlab.example.test/o/r"),
      ),
    });
    expect(await row(id)).toMatchObject({ repoUrl: "https://gitlab.example.test/o/r" });
  });

  it("rejects an envelope for another use before probing or updating", async () => {
    const id = await seedRegisteredProject();
    const value = await sealTestSecret(
      db,
      accountId,
      "synthetic-env-token",
      runtimeEnvBinding("TOKEN"),
    );
    await expect(
      caller.project.probeRepository({ accountId, repoUrl: OLD_REPO, gitToken: value }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.project.update({ id, gitToken: value })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(hooks.deleted).toEqual([]);
  });

  it("deletes the old hook through the old repo's client and arms registration on the new repo", async () => {
    const id = await seedRegisteredProject();

    await caller.project.update({ id, repoUrl: NEW_REPO });

    expect(hooks.deleted).toEqual([{ repoUrl: OLD_REPO, id: "hook-old" }]);
    expect(hooks.built).toHaveLength(1);
    expect(hooks.built[0]?.repoUrl).toBe(OLD_REPO);
    expect(hooks.built[0]?.gitToken.bind).toEqual(gitTokenBinding(OLD_REPO));
    expect(JSON.stringify(hooks.built)).not.toContain(OLD_TOKEN);
    const after = await row(id);
    expect(after?.repoUrl).toBe(NEW_REPO);
    expect(after?.webhookId).toBeNull();
    expect(after?.webhookSecret).toBeNull();
    const [demand] = await db
      .select()
      .from(projectWebhookReconciles)
      .where(eq(projectWebhookReconciles.projectId, id));
    expect(demand?.dueAt).toBeInstanceOf(Date);
    await reconcileProjectWebhook(db, id);
    expect((await row(id))?.webhookId).toBe("hook-new");
  });

  it("still clears the columns when the old hook cannot be deleted", async () => {
    const id = await seedRegisteredProject();
    hooks.onDelete = () => Promise.reject(new Error("404 hook not found"));

    await expect(caller.project.update({ id, repoUrl: NEW_REPO })).resolves.toBeTruthy();

    expect(hooks.deleted).toHaveLength(1);
    const after = await row(id);
    expect(after?.repoUrl).toBe(NEW_REPO);
    expect(after?.webhookId).toBeNull();
    expect(after?.webhookSecret).toBeNull();
    const [demand] = await db
      .select()
      .from(projectWebhookReconciles)
      .where(eq(projectWebhookReconciles.projectId, id));
    expect(demand?.dueAt).toBeInstanceOf(Date);
    await reconcileProjectWebhook(db, id);
    expect((await row(id))?.webhookId).toBe("hook-new");
  });

  it("leaves the webhook alone for a token-only update and for an identical repoUrl", async () => {
    const id = await seedRegisteredProject();

    await caller.project.update({ id, gitToken: await sealTestSecret(db, accountId, "token-new") });
    expect(hooks.built).toEqual([]);
    expect(hooks.deleted).toEqual([]);
    let after = await row(id);
    expect(after?.webhookId).toBe("hook-old");
    expect(after?.webhookSecret).toBe("secret-old");

    await caller.project.update({ id, repoUrl: OLD_REPO });
    expect(hooks.built).toEqual([]);
    expect(hooks.deleted).toEqual([]);
    after = await row(id);
    expect(after?.repoUrl).toBe(OLD_REPO);
    expect(after?.webhookId).toBe("hook-old");
    expect(after?.webhookSecret).toBe("secret-old");
  });

  it("fences agents only when the repository identity changes", async () => {
    const id = await seedRegisteredProject();

    // A default-branch edit, an unchanged URL and both together are not a repoint.
    await caller.project.update({ id, defaultBranch: "develop" });
    await caller.project.update({ id, repoUrl: OLD_REPO });
    await caller.project.update({ id, repoUrl: OLD_REPO, defaultBranch: "main" });
    expect(hooks.events).toEqual([]);
    expect((await row(id))?.defaultBranch).toBe("main");

    // A token for the same forge repository leaves the agents alone…
    await db.update(projects).set({ forgeRepoId: "11" }).where(eq(projects.id, id));
    const sameRepo = await sealTestSecret(db, accountId, "token-same", gitTokenBinding(OLD_REPO));
    hooks.owners.set(sameRepo.envelope.ct, { login: null, email: null, repoId: "11" });
    await caller.project.update({ id, gitToken: sameRepo });
    expect(hooks.events).toEqual([]);

    // …while the same URL resolving to another forge repository is a repoint.
    const recreated = await sealTestSecret(
      db,
      accountId,
      "token-recreated",
      gitTokenBinding(OLD_REPO),
    );
    hooks.owners.set(recreated.envelope.ct, { login: null, email: null, repoId: "22" });
    await caller.project.update({ id, gitToken: recreated });
    expect(hooks.events).toEqual(["fence"]);
    expect((await row(id))?.forgeRepoId).toBe("22");
  });

  it("unregisters nothing when the row write itself fails", async () => {
    const taken = await seedRegisteredProject();
    const takenSlug = (await row(taken))?.slug ?? "";
    const id = await seedRegisteredProject();

    await expect(
      caller.project.update({ id, repoUrl: NEW_REPO, slug: takenSlug }),
    ).rejects.toThrow();

    expect(hooks.deleted).toEqual([]);
    const after = await row(id);
    expect(after?.repoUrl).toBe(OLD_REPO);
    expect(after?.webhookId).toBe("hook-old");
    expect(after?.webhookSecret).toBe("secret-old");
  });

  it("fences old-repo agents before the provider round-trip, not after it", async () => {
    const id = await seedRegisteredProject();
    // A hung/slow delete must not stretch the window in which an un-fenced
    // coordinator holding an OLD-repo worktree can push into the NEW repo.
    hooks.onDelete = () => {
      expect(hooks.events).toContain("fence");
      return new Promise<void>((resolve) => setTimeout(resolve, 25));
    };

    await caller.project.update({ id, repoUrl: NEW_REPO });

    expect(hooks.events).toEqual(["fence", "delete"]);
  });

  it("never logs credentials embedded in the old repo URL when the delete fails", async () => {
    const id = await seedRegisteredProject();
    const secretUrl = "https://x-access-token:super-secret-pat@github.com/o/old-repo";
    await db.update(projects).set({ repoUrl: secretUrl }).where(eq(projects.id, id));
    hooks.onDelete = () => Promise.reject(new Error("401 unauthorized"));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await caller.project.update({
        id,
        repoUrl: NEW_REPO,
        gitToken: await sealTestSecret(db, accountId, "replacement-token"),
      });
      expect(error).toHaveBeenCalled();
      const logged = error.mock.calls
        .flat()
        .map((a) => String(a))
        .join(" ");
      expect(logged).not.toContain("super-secret-pat");
      expect(logged).not.toContain("x-access-token");
      expect(logged).toContain("github.com/o/old-repo");
    } finally {
      error.mockRestore();
    }
  });

  it("reports the hook it could not compensate, with repo and id, instead of swallowing it", async () => {
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    const id = await seedRegisteredProject();
    hooks.nextHookId = "hook-racing";
    hooks.onCreate = async () => {
      hooks.onCreate = null;
      await caller.project.update({ id, repoUrl: NEW_REPO });
    };
    // The compensating delete of the hook created on the old repo fails too:
    // the row is already clean, so nothing but this log remembers the hook.
    hooks.onDelete = (_repoUrl, deletedId) =>
      deletedId === "hook-racing"
        ? Promise.reject(new Error("500 provider unavailable"))
        : Promise.resolve();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(caller.project.setupWebhook({ id })).rejects.toMatchObject({ code: "CONFLICT" });

      const logged = error.mock.calls
        .flat()
        .map((a) => String(a))
        .join(" ");
      // Recorded as an UNCONFIRMED outcome — a failed delete never proves the
      // hook survived, and over-asserting would be its own kind of lie.
      expect(logged).toContain("ORPHANED HOOK (UNCONFIRMED)");
      expect(logged).toContain("hook-racing");
      expect(logged).toContain(OLD_REPO);
      expect(logged).toContain(id);
    } finally {
      error.mockRestore();
    }
    // The row is still clean — reporting the residue is not the same as
    // keeping a claim on it.
    const after = await row(id);
    expect(after?.webhookId).toBeNull();
    expect(after?.webhookSecret).toBeNull();
  });

  it("an overlapping replacement keeps the hook the inner setup registered", async () => {
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    const id = await seedRegisteredProject();
    // While the outer setup deletes hook-old, an inner setup replaces it
    // completely. The inner replacement delete finds the outer's live cleanup
    // claim and leaves hook-old to it; the outer delete then finds no hook and
    // its registration loses to the inner hook before creating anything.
    hooks.onDelete = async () => {
      hooks.onDelete = null;
      hooks.nextHookId = "hook-inner";
      await caller.project.setupWebhook({ id });
      hooks.nextHookId = "hook-outer";
      throw new Error("404 hook not found");
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(caller.project.setupWebhook({ id })).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      error.mockRestore();
    }
    expect((await row(id))?.webhookId).toBe("hook-inner");
    expect(hooks.deleted.map((hook) => hook.id)).toEqual(["hook-old"]);
    expect(hooks.created).toHaveLength(1);
  });

  it("rejects a repoint committed before provider construction without remote side effects", async () => {
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    const id = await seedRegisteredProject();
    const snapshot = await repoRow(id);
    await caller.project.update({ id, repoUrl: NEW_REPO });
    hooks.built.length = 0;
    hooks.deleted.length = 0;
    hooks.events.length = 0;

    await expect(setupProjectWebhook(db, snapshot)).rejects.toBeInstanceOf(
      WebhookTargetChangedError,
    );

    expect(hooks.created).toEqual([]);
    expect(hooks.deleted).toEqual([]);
    expect(hooks.built).toEqual([]);
    expect(await row(id)).toMatchObject({
      repoUrl: NEW_REPO,
      webhookId: null,
      webhookSecret: null,
    });
  });

  it("compensates a late registration with its exact credential after an origin and provider change", async () => {
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    const id = await seedRegisteredProject();
    const nextRepo = "https://gitlab.example.test/o/new-repo";
    const nextToken = await sealTestSecret(
      db,
      accountId,
      "repointed-token",
      gitTokenBinding(nextRepo),
    );
    const resolver = vi.fn(() =>
      Promise.reject(new Error("Cleanup must retain the registration credential")),
    );
    const firstCall = vi.mocked(sendRuntimeCommand).mock.calls.length;
    hooks.nextHookId = "hook-racing";
    hooks.onCreate = async () => {
      hooks.onCreate = null;
      await caller.project.update({
        id,
        repoUrl: nextRepo,
        gitToken: nextToken,
      });
      setGitCredentialResolverForTests(resolver);
    };

    await expect(caller.project.setupWebhook({ id })).rejects.toMatchObject({ code: "CONFLICT" });

    const after = await row(id);
    expect(after).toMatchObject({
      repoUrl: nextRepo,
      gitProvider: "gitlab",
      webhookId: null,
      webhookSecret: null,
    });
    const commands = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.slice(firstCall)
      .map(([, command]) => command);
    const registration = commands.find(
      (command) => command.type === "ProviderOp" && command.op.type === "registerWebhook",
    );
    const cleanup = commands.find(
      (command) =>
        command.type === "ProviderOp" &&
        command.op.type === "deleteWebhook" &&
        command.op.webhookId === "hook-racing",
    );
    if (registration?.type !== "ProviderOp") throw new Error("Missing registration command");
    expect(cleanup).toMatchObject({
      type: "ProviderOp",
      provider: "github",
      repoUrl: OLD_REPO,
      token: registration.token,
    });
    expect(registration.token).not.toEqual(nextToken.envelope);
    expect(hooks.deleted).toContainEqual({ repoUrl: OLD_REPO, id: "hook-racing" });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("a registration that commits mid-repoint is cleaned up by the re-point", async () => {
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    const id = await seedRegisteredProject();
    hooks.nextHookId = "hook-racing";
    // Registration commits H2 on the OLD repo between the re-point's read and
    // its write.
    hooks.onValidate = async () => {
      hooks.onValidate = null;
      await caller.project.setupWebhook({ id });
    };

    await caller.project.update({ id, repoUrl: NEW_REPO });

    const after = await row(id);
    expect(after?.repoUrl).toBe(NEW_REPO);
    expect(after?.webhookId).toBeNull();
    expect(after?.webhookSecret).toBeNull();
    expect(hooks.deleted).toContainEqual({ repoUrl: OLD_REPO, id: "hook-racing" });
    expect(hooks.built.every((b) => b.repoUrl === OLD_REPO)).toBe(true);
  });

  describe("verified per-project hook subscription upgrades", () => {
    async function deliver(id: string, provider: "github" | "gitlab", valid = true) {
      const secret = "upgrade-webhook-secret";
      await db
        .update(projects)
        .set({
          webhookSecret: encryptAppSecret(
            { table: "projects", column: "webhook_secret_ciphertext", rowId: id },
            secret,
          ),
        })
        .where(eq(projects.id, id));
      const repositoryId = Number((await row(id))?.forgeRepoId ?? "7");
      const body = JSON.stringify(
        provider === "github"
          ? { repository: { id: repositoryId }, action: "opened", pull_request: { number: 42 } }
          : {
              project: { id: repositoryId },
              object_attributes: { iid: 42, action: "open", state: "opened" },
            },
      );
      const verificationSecret = valid ? secret : "wrong-secret";
      const headers: Record<string, string> =
        provider === "github"
          ? {
              "x-github-event": "pull_request",
              "x-github-delivery": `upgrade-${id}`,
              "x-hub-signature-256": `sha256=${createHmac("sha256", verificationSecret).update(body).digest("hex")}`,
            }
          : {
              "x-gitlab-event": "Merge Request Hook",
              "x-gitlab-event-uuid": `upgrade-${id}`,
              "x-gitlab-token": verificationSecret,
            };
      return postProjectWebhook(
        new Request(`https://unc.test/api/webhooks/${id}`, { method: "POST", headers, body }),
        { params: Promise.resolve({ projectId: id }) },
      );
    }

    async function expectIngested(id: string) {
      expect(
        await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.projectId, id)),
      ).toEqual([]);
      expect(
        await db.select().from(prReconciles).where(eq(prReconciles.projectId, id)),
      ).toMatchObject([{ prNumber: 42, generation: 1 }]);
    }

    it.each(["github", "gitlab"] as const)(
      "upgrades a version-0 %s PAT hook and ingests the verified delivery",
      async (provider) => {
        process.env.UNC_PUBLIC_URL = "https://unc.test";
        const id = await seedRegisteredProject(provider);
        expect((await deliver(id, provider)).status).toBe(200);
        expect(hooks.updated).toEqual([
          {
            repoUrl: (await row(id))?.repoUrl,
            webhookId: "hook-old",
            webhookUrl: `https://unc.test/api/webhooks/${id}`,
            secret: provider === "gitlab" ? "upgrade-webhook-secret" : "",
          },
        ]);
        expect((await row(id))?.webhookEventsVersion).toBe(WEBHOOK_EVENTS_VERSION);
        await expectIngested(id);
      },
    );

    it.each(["github", "gitlab"] as const)(
      "ingests the verified %s delivery when its hook upgrade fails",
      async (provider) => {
        process.env.UNC_PUBLIC_URL = "https://unc.test";
        const id = await seedRegisteredProject(provider);
        hooks.onUpdate = () => Promise.reject(new Error("403 missing hook scope"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
          const response = await deliver(id, provider);
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual({ ok: true });
          expect(hooks.updated).toHaveLength(1);
          expect((await row(id))?.webhookEventsVersion).toBe(0);
          await expectIngested(id);
        } finally {
          warn.mockRestore();
        }
      },
    );

    it.each(["github", "gitlab"] as const)(
      "rejects an unverified %s delivery before upgrading the hook",
      async (provider) => {
        process.env.UNC_PUBLIC_URL = "https://unc.test";
        const id = await seedRegisteredProject(provider);
        expect((await deliver(id, provider, false)).status).toBe(401);
        expect(hooks.updated).toEqual([]);
        expect(
          await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.projectId, id)),
        ).toEqual([]);
      },
    );
  });

  it("adds the CI progress events to a hook registered before them, once", async () => {
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    const id = await seedRegisteredProject();
    const before = await repoRow(id);
    expect(before.webhookEventsVersion).toBe(0);

    await upgradeProjectWebhookEvents(db, before);

    expect(hooks.updated).toEqual([
      {
        repoUrl: OLD_REPO,
        webhookId: "hook-old",
        webhookUrl: `https://unc.test/api/webhooks/${id}`,
        secret: "",
      },
    ]);
    const after = await repoRow(id);
    expect(after.webhookEventsVersion).toBe(WEBHOOK_EVENTS_VERSION);
    await upgradeProjectWebhookEvents(db, after);
    expect(hooks.updated).toHaveLength(1);
  });

  // Two callers with their own captured rows stand in for two replicas over one database.
  describe("event upgrades across replicas", () => {
    const HOUR = 60 * 60_000;
    const backdateFailure = (id: string) =>
      db
        .update(projectWebhookRegistrations)
        .set({ failedAt: sql`clock_timestamp() - interval '61 minutes'` })
        .where(eq(projectWebhookRegistrations.projectId, id));

    it("sends one upgrade when two callers captured the old version (audit F19)", async () => {
      process.env.UNC_PUBLIC_URL = "https://unc.test";
      const id = await seedRegisteredProject();
      const a = await repoRow(id);
      const b = await repoRow(id);
      await upgradeProjectWebhookEvents(db, a);
      expect((await repoRow(id)).webhookEventsVersion).toBe(WEBHOOK_EVENTS_VERSION);
      await upgradeProjectWebhookEvents(db, b);
      expect(hooks.updated).toHaveLength(1);
      expect(
        await db.select().from(projectWebhookRegistrations).where(liveRegistrationsOf(id)),
      ).toEqual([]);
    });

    it("sends nothing while another caller's upgrade awaits its outcome", async () => {
      process.env.UNC_PUBLIC_URL = "https://unc.test";
      const id = await seedRegisteredProject();
      const b = await repoRow(id);
      hooks.onUpdate = async () => {
        hooks.onUpdate = null;
        // A's request is out; its outcome and version write are still pending.
        await upgradeProjectWebhookEvents(db, b);
      };
      await upgradeProjectWebhookEvents(db, await repoRow(id));
      expect(hooks.updated).toHaveLength(1);
      expect((await repoRow(id)).webhookEventsVersion).toBe(WEBHOOK_EVENTS_VERSION);
    });

    it("gates an unconfirmed upgrade for an hour on every replica", async () => {
      process.env.UNC_PUBLIC_URL = "https://unc.test";
      const id = await seedRegisteredProject();
      const project = await repoRow(id);
      // Sent, then the outcome is lost.
      hooks.onUpdate = () => Promise.reject(new Error("runtime reply lost"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const t0 = 10_000_000;
        await upgradeProjectWebhookEvents(db, project, t0);
        expect(hooks.updated).toHaveLength(1);
        expect(
          await db.select().from(projectWebhookRegistrations).where(liveRegistrationsOf(id)),
        ).toEqual([]);
        hooks.onUpdate = null;
        // `now` is past this process's local gate; the database's `failed_at` is still recent.
        await upgradeProjectWebhookEvents(db, project, t0 + 2 * HOUR);
        expect(hooks.updated).toHaveLength(1);
        await backdateFailure(id);
        await upgradeProjectWebhookEvents(db, project, t0 + 2 * HOUR);
        expect(hooks.updated).toHaveLength(2);
        expect((await repoRow(id)).webhookEventsVersion).toBe(WEBHOOK_EVENTS_VERSION);
      } finally {
        warn.mockRestore();
      }
    });

    it("gates only the failed target version", async () => {
      process.env.UNC_PUBLIC_URL = "https://unc.test";
      const id = await seedRegisteredProject();
      const project = await repoRow(id);
      await db.insert(projectWebhookRegistrations).values({
        id: `failed-${id}`,
        projectId: id,
        repoUrl: project.repoUrl ?? "",
        provider: "github",
        purpose: "update",
        expectedWebhookId: "hook-old",
        webhookId: "hook-old",
        targetEventsVersion: WEBHOOK_EVENTS_VERSION,
        state: "retired",
        failedAt: sql`clock_timestamp()`,
      });
      await upgradeProjectWebhookEvents(db, project, Date.now() + 2 * HOUR);
      expect(hooks.updated).toHaveLength(0);
      expect(await beginWebhookUpdate(db, project, WEBHOOK_EVENTS_VERSION)).toBeNull();
      const next = await beginWebhookUpdate(db, project, WEBHOOK_EVENTS_VERSION + 1);
      expect(next).toMatchObject({ eventsVersion: WEBHOOK_EVENTS_VERSION + 1 });
    });

    it("refuses dispatch of an upgrade whose version the project already has", async () => {
      process.env.UNC_PUBLIC_URL = "https://unc.test";
      const id = await seedRegisteredProject();
      const project = await repoRow(id);
      const fence = await beginWebhookUpdate(db, project, WEBHOOK_EVENTS_VERSION);
      if (!fence) throw new Error("expected a fence");
      await db
        .update(projects)
        .set({ webhookEventsVersion: WEBHOOK_EVENTS_VERSION })
        .where(eq(projects.id, id));
      await expect(
        db.transaction((tx) =>
          assertWebhookRegistrationFence(
            tx,
            fence,
            { accountId, repoUrl: project.repoUrl ?? "" },
            {
              type: "updateWebhookEvents",
              webhookId: "hook-old",
              webhookUrl: `https://unc.test/api/webhooks/${id}`,
              secret: "",
            },
          ),
        ),
      ).rejects.toBeInstanceOf(WebhookRegistrationChangedError);
    });

    it("keeps an upgrade applied while a GitLab replacement detached and then restored the hook", async () => {
      process.env.UNC_PUBLIC_URL = "https://unc.test";
      const id = await seedRegisteredProject("gitlab");
      await db
        .update(projects)
        .set({
          webhookSecret: encryptAppSecret(
            { table: "projects", column: "webhook_secret_ciphertext", rowId: id },
            "restored-secret",
          ),
        })
        .where(eq(projects.id, id));
      const captured = await repoRow(id);
      let replacement = "";
      hooks.onUpdate = async () => {
        hooks.onUpdate = null;
        // The update is out; a replacement detaches the hook before the outcome lands.
        const claim = await claimWebhookRegistration(db, captured);
        if (claim.kind !== "create") throw new Error("expected a replacement attempt");
        replacement = claim.attemptId;
      };
      await upgradeProjectWebhookEvents(db, captured);
      expect(hooks.updated).toHaveLength(1);
      expect(await repoRow(id)).toMatchObject({ webhookId: null });
      // The replacement's delete of the old hook is denied, so the old hook is restored.
      expect(await restoreDeniedWebhook(db, captured, replacement)).not.toBeNull();
      const restored = await repoRow(id);
      expect(restored).toMatchObject({
        webhookId: "hook-old",
        webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
      });
      await upgradeProjectWebhookEvents(db, restored);
      expect(hooks.updated).toHaveLength(1);
    });

    it("leaves no hook ownership behind a failed upgrade for a later re-point", async () => {
      process.env.UNC_PUBLIC_URL = "https://unc.test";
      const id = await seedRegisteredProject();
      hooks.onUpdate = () => Promise.reject(new Error("403 missing admin:repo_hook"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await upgradeProjectWebhookEvents(db, await repoRow(id));
      } finally {
        warn.mockRestore();
      }
      hooks.onUpdate = null;
      await caller.project.update({ id, repoUrl: NEW_REPO });
      expect(hooks.deleted).toEqual([{ repoUrl: OLD_REPO, id: "hook-old" }]);
      // Hard deletion arms cleanup from non-retired attempts only.
      expect(
        await db
          .select()
          .from(projectWebhookRegistrations)
          .where(
            and(liveRegistrationsOf(id), eq(projectWebhookRegistrations.webhookId, "hook-old")),
          ),
      ).toEqual([]);
    });
  });

  // https://docs.gitlab.com/api/project_webhooks/#edit-a-project-webhook
  it("refuses a GitLab event upgrade without a stored secret", async () => {
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    const id = await seedRegisteredProject("gitlab");
    await db.update(projects).set({ webhookSecret: null }).where(eq(projects.id, id));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await upgradeProjectWebhookEvents(db, await repoRow(id));
      expect(hooks.updated).toEqual([]);
      expect((await row(id))?.webhookEventsVersion).toBe(0);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("waits an hour before retrying a failed event upgrade", async () => {
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    const id = await seedRegisteredProject();
    const project = await repoRow(id);
    hooks.onUpdate = () => Promise.reject(new Error("403 missing admin:repo_hook"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const t0 = 1_000_000;
      await upgradeProjectWebhookEvents(db, project, t0);
      await upgradeProjectWebhookEvents(db, project, t0 + 59 * 60_000);
      expect(hooks.updated).toHaveLength(1);
      expect((await row(id))?.webhookEventsVersion).toBe(0);

      hooks.onUpdate = null;
      await db
        .update(projectWebhookRegistrations)
        .set({ failedAt: sql`clock_timestamp() - interval '61 minutes'` })
        .where(eq(projectWebhookRegistrations.projectId, id));
      await upgradeProjectWebhookEvents(db, project, t0 + 61 * 60_000);
      expect(hooks.updated).toHaveLength(2);
      expect((await row(id))?.webhookEventsVersion).toBe(WEBHOOK_EVENTS_VERSION);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not stamp the version onto a hook a re-point replaced mid-upgrade", async () => {
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    const id = await seedRegisteredProject();
    const project = await repoRow(id);
    hooks.onUpdate = async () => {
      hooks.onUpdate = null;
      await caller.project.update({ id, repoUrl: NEW_REPO });
    };

    await upgradeProjectWebhookEvents(db, project);

    const after = await row(id);
    expect(after?.webhookId).toBeNull();
    expect(after?.webhookEventsVersion).toBe(0);
  });

  describe("GitLab bot forge repository id", () => {
    const BOT_HOST = "gitlab.example";
    let botSeq = 0;
    const createBotCovered = async (path: string) => {
      botSeq += 1;
      return caller.project.createForAccount({
        accountId,
        slug: `bot-${String(botSeq)}`,
        repoUrl: `https://${BOT_HOST}/${path}`,
        defaultBranch: "main",
        gitProvider: "gitlab",
      });
    };
    const reconnect = (capabilities: string[]) =>
      connectTestRuntime(db, "webhook-runtime", {
        session: registerStubRuntimeSocket("webhook-runtime", capabilities),
      });

    beforeAll(async () => {
      await seedGitlabBot(db, {
        accountId,
        botLogin: "group_1_bot_ci",
        memberships: [{ kind: "group", path: "bots", accessLevel: 30 }],
      });
    });

    beforeEach(() => {
      hooks.lookups.length = 0;
      hooks.validations.length = 0;
    });

    afterAll(async () => {
      await reconnect([]);
    });

    it("persists the host lookup id on create, probe and repoint through a capable runtime", async () => {
      await reconnect([]);
      const created = await createBotCovered("bots/Team/App");
      const id = created?.id ?? "";
      expect(hooks.lookups).toEqual([
        {
          runtimeId: "webhook-runtime",
          path: "bots/Team/App",
          capability: undefined,
        },
      ]);
      expect(hooks.validations).toEqual(["gitlab_bot"]);
      expect(await row(id)).toMatchObject({ forgeRepoId: "4201", gitTokenLogin: null });
      expect((await caller.project.get({ id })).connection).toMatchObject({
        kind: "gitlab_bot",
        label: "GitLab bot · @group_1_bot_ci (group bots)",
        ready: true,
      });
      const probe = await caller.project.probeRepository({
        accountId,
        repoUrl: `https://${BOT_HOST}/bots/probe`,
      });
      expect(probe).toMatchObject({ forgeRepoId: "4202", connection: { kind: "gitlab_bot" } });
      await caller.project.update({ id, repoUrl: `https://${BOT_HOST}/bots/moved` });
      expect(await row(id)).toMatchObject({
        repoUrl: `https://${BOT_HOST}/bots/moved`,
        forgeRepoId: "4203",
      });
    });

    it.each([
      ["a literal dot segment", "bots/../secret/repo"],
      ["a percent-encoded dot segment", "bots/%2e%2e/secret/repo"],
    ])("refuses %s on probe, create and repoint before any lookup", async (_name, path) => {
      await reconnect([]);
      const repoUrl = `https://${BOT_HOST}/${path}`;
      await expect(caller.project.probeRepository({ accountId, repoUrl })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await expect(createBotCovered(path)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const created = await createBotCovered("bots/dots");
      await expect(caller.project.update({ id: created?.id ?? "", repoUrl })).rejects.toMatchObject(
        { code: "BAD_REQUEST" },
      );
      expect(hooks.lookups.map((lookup) => lookup.path)).toEqual(["bots/dots"]);
      expect(await row(created?.id ?? "")).toMatchObject({
        repoUrl: `https://${BOT_HOST}/bots/dots`,
      });
    });

    it("PAT validation keeps the resolved id; a repoint within bot coverage looks it up", async () => {
      await reconnect([]);
      const created = await createBotCovered("bots/keep");
      const id = created?.id ?? "";
      const resolved = (await row(id))?.forgeRepoId;
      expect(resolved).toEqual(expect.any(String));
      await reconnect([]);
      const pat = (path: string) =>
        sealTestSecret(
          db,
          accountId,
          `pat-${path}`,
          gitTokenBinding(`https://${BOT_HOST}/${path}`),
        );
      await caller.project.update({
        id,
        gitToken: await pat("bots/keep"),
        connection: { kind: "pat" },
      });
      expect(await row(id)).toMatchObject({ forgeRepoId: resolved });
      const lookedUp = hooks.lookups.length;
      await reconnect([]);
      await caller.project.update({
        id,
        repoUrl: `https://${BOT_HOST}/bots/kept`,
        gitToken: await pat("bots/kept"),
        connection: { kind: "pat" },
      });
      expect(hooks.lookups.slice(lookedUp).map((lookup) => lookup.path)).toEqual(["bots/kept"]);
      const moved = await row(id);
      expect(moved?.forgeRepoId).toEqual(expect.any(String));
      expect(moved?.forgeRepoId).not.toBe(resolved);
    });
  });

  describe("GitLab bot hook registrar", () => {
    const BOT_HOST = "gitlab.example";
    let hookSeq = 0;
    const reconnect = (capabilities: string[]) =>
      connectTestRuntime(db, "webhook-runtime", {
        session: registerStubRuntimeSocket("webhook-runtime", capabilities),
      });

    beforeEach(async () => {
      process.env.UNC_PUBLIC_URL = "https://unc.example";
      await reconnect([]);
    });

    afterEach(() => {
      setGitlabHostOpsForTests(null);
    });

    afterAll(async () => {
      await reconnect([]);
    });

    /** A Developer bot covering a fresh group and a project under it, plus the token ciphertexts. */
    async function botProject(input: { pat: boolean; forbidBot?: boolean }) {
      hookSeq += 1;
      const userId = String(910 + hookSeq);
      const groupPath = `hooks${String(hookSeq)}`;
      const botId = await seedGitlabBot(db, {
        accountId,
        botUserId: userId,
        botLogin: `group_${userId}_bot_h`,
        memberships: [{ kind: "group", path: groupPath, accessLevel: 30 }],
      });
      const botCt = (await loadGitlabBotEnvelope(db, botId))?.ct ?? "";
      if (input.forbidBot) hooks.forbidden.add(botCt);
      const repoUrl = `https://${BOT_HOST}/${groupPath}/app`;
      const pat = input.pat
        ? await sealTestSecret(db, accountId, `pat-${groupPath}`, gitTokenBinding(repoUrl))
        : null;
      const created = await caller.project.createForAccount({
        accountId,
        slug: `hook-${String(hookSeq)}`,
        repoUrl,
        defaultBranch: "main",
        gitProvider: "gitlab",
        ...(pat ? { gitToken: pat } : {}),
      });
      return {
        id: created?.id ?? "",
        botId,
        userId,
        groupPath,
        botCt,
        patCt: pat?.envelope.ct ?? null,
        repoUrl,
      };
    }

    const hookCleanupsOf = (projectId: string) =>
      db
        .select({
          hookId: projectHookCleanups.hookId,
          outcome: projectHookCleanups.outcome,
          dueAt: projectHookCleanups.dueAt,
        })
        .from(projectHookCleanups)
        .where(eq(projectHookCleanups.projectId, projectId));

    async function botRevisions(botId: string) {
      const [bot] = await db
        .select({
          lifecycleRevision: accountIntegrations.lifecycleRevision,
          accessRevision: accountIntegrations.accessRevision,
        })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, botId));
      if (!bot) throw new Error(`bot ${botId} missing`);
      return bot;
    }

    /** Moves the bot to selected access with only this project granted. */
    async function grantOnly(botId: string, projectId: string) {
      await caller.directory.setIntegrationAccess({
        accountIntegrationId: botId,
        mode: "selected_projects",
        projects: [{ projectId, runtimeId: null, workflowId: null }],
        accessRevision: (await botRevisions(botId)).accessRevision,
      });
    }

    async function loseBot(how: "removed" | "revoked", botId: string, projectId: string) {
      if (how === "removed") await caller.accountGitlabBot.remove({ integrationId: botId });
      else
        await caller.directory.revokeProjectAccess({
          accountIntegrationId: botId,
          projectId,
          accessRevision: (await botRevisions(botId)).accessRevision,
        });
    }

    async function reconcileDue(projectId: string) {
      const [due] = await db
        .select({ dueAt: projectWebhookReconciles.dueAt })
        .from(projectWebhookReconciles)
        .where(eq(projectWebhookReconciles.projectId, projectId));
      return due?.dueAt ?? null;
    }

    it("registers with the covering bot, records it, and a reconcile then makes no call", async () => {
      const bot = await botProject({ pat: false });
      expect(hooks.registrars).toEqual([bot.botCt]);
      expect(await row(bot.id)).toMatchObject({
        webhookId: "hook-new",
        webhookIntegrationId: bot.botId,
        webhookReplacementPendingAt: null,
        webhookBotDenied: null,
      });
      hooks.built.length = 0;
      expect(await reconcileProjectWebhook(db, bot.id)).toMatchObject({ next: null });
      expect(hooks.built).toEqual([]);
    });

    it("a bot 403 records the denial and the project PAT registers the hook", async () => {
      const bot = await botProject({ pat: true, forbidBot: true });
      expect(hooks.registrars).toEqual([bot.botCt, bot.patCt]);
      expect(await row(bot.id)).toMatchObject({
        webhookId: "hook-new",
        webhookIntegrationId: null,
        webhookBotDenied: {
          integrationId: bot.botId,
          lifecycleRevision: (await botRevisions(bot.botId)).lifecycleRevision,
        },
      });
      expect((await caller.project.get({ id: bot.id })).connection?.warnings).toEqual([]);
      hooks.built.length = 0;
      await caller.project.setupWebhook({ id: bot.id });
      expect(hooks.registrars.slice(2)).toEqual([bot.patCt]);
      expect(await row(bot.id)).toMatchObject({ webhookIntegrationId: null });
      hooks.built.length = 0;
      expect(await reconcileProjectWebhook(db, bot.id)).toMatchObject({ next: null });
      expect(hooks.built).toEqual([]);
    });

    it("keeps the preceding authenticated hook when bot deletion is denied without a PAT", async () => {
      const bot = await botProject({ pat: false });
      const preceding = await row(bot.id);
      hooks.forbidden.add(bot.botCt);
      await expect(caller.project.setupWebhook({ id: bot.id })).rejects.toThrow(
        GITLAB_BOT_WEBHOOK_DENIED_MESSAGE,
      );
      expect(await row(bot.id)).toMatchObject({
        webhookId: preceding?.webhookId,
        webhookSecret: preceding?.webhookSecret,
        webhookBotDenied: { integrationId: bot.botId },
        webhookSetupFailure: null,
      });
      expect(hooks.deleted).toEqual([]);
      expect(
        await db.select().from(projectWebhookRegistrations).where(liveRegistrationsOf(bot.id)),
      ).toEqual([]);
      // The restored hook's cleanup row is cancelled, so no later job deletes it.
      expect(await hookCleanupsOf(bot.id)).toEqual([
        { hookId: preceding?.webhookId, outcome: "cancelled", dueAt: null },
      ]);
      // The drain also settles cleanup rows earlier cases left due on other repositories.
      await drainDueJob(db, "project-hook-cleanup", new Date(Date.now() + 3_600_000));
      expect(hooks.deleted.filter((hook) => hook.repoUrl === bot.repoUrl)).toEqual([]);
      expect(await row(bot.id)).toMatchObject({ webhookId: preceding?.webhookId });
    });

    it("a bot 403 on replacing a hook falls back to the PAT", async () => {
      const bot = await botProject({ pat: true });
      expect(await row(bot.id)).toMatchObject({ webhookIntegrationId: bot.botId });
      hooks.forbidden.add(bot.botCt);
      hooks.registrars.length = 0;
      hooks.nextHookId = "hook-pat";
      await caller.project.setupWebhook({ id: bot.id });
      // The bot's delete is refused, so the PAT deletes and registers.
      expect(hooks.deleted).toEqual([{ repoUrl: bot.repoUrl, id: "hook-new" }]);
      expect(hooks.registrars).toEqual([bot.patCt]);
      expect(await row(bot.id)).toMatchObject({
        webhookId: "hook-pat",
        webhookIntegrationId: null,
        webhookReplacementPendingAt: null,
        webhookBotDenied: { integrationId: bot.botId },
      });
      // The PAT's delete settled the preceding hook's cleanup row; the job has nothing left.
      expect(await hookCleanupsOf(bot.id)).toEqual([
        { hookId: "hook-new", outcome: "deleted", dueAt: null },
      ]);
      await drainDueJob(db, "project-hook-cleanup", new Date(Date.now() + 3_600_000));
      expect(hooks.deleted.filter((hook) => hook.repoUrl === bot.repoUrl)).toEqual([
        { repoUrl: bot.repoUrl, id: "hook-new" },
      ]);
      expect(await row(bot.id)).toMatchObject({ webhookId: "hook-pat" });
    });

    it.each(["removed", "revoked"] as const)(
      "hookless denial, then a PAT, then the bot %s: the PAT registers the hook",
      async (how) => {
        const bot = await botProject({ pat: false, forbidBot: true });
        if (how === "revoked") await grantOnly(bot.botId, bot.id);
        expect(await row(bot.id)).toMatchObject({
          webhookId: null,
          webhookBotDenied: { integrationId: bot.botId },
        });
        expect((await caller.project.get({ id: bot.id })).connection?.warnings).toEqual([
          { code: GITLAB_BOT_WEBHOOK_DENIED_WARNING, message: GITLAB_BOT_WEBHOOK_DENIED_MESSAGE },
        ]);
        hooks.built.length = 0;
        await expect(caller.project.setupWebhook({ id: bot.id })).rejects.toThrow(
          GITLAB_BOT_WEBHOOK_DENIED_MESSAGE,
        );
        expect(await reconcileProjectWebhook(db, bot.id)).toMatchObject({ next: null });
        expect(hooks.built).toEqual([]);

        const pat = await sealTestSecret(
          db,
          accountId,
          `pat-late-${how}`,
          gitTokenBinding(bot.repoUrl),
        );
        await caller.project.update({ id: bot.id, gitToken: pat });
        hooks.registrars.length = 0;
        await loseBot(how, bot.botId, bot.id);
        expect(await consumeGitlabBotChanges(db)).toBeGreaterThan(0);
        expect(await reconcileDue(bot.id)).toBeInstanceOf(Date);
        expect(await reconcileProjectWebhook(db, bot.id)).toMatchObject({ next: null });
        expect(hooks.registrars).toEqual([pat.envelope.ct]);
        expect(await row(bot.id)).toMatchObject({
          webhookId: "hook-new",
          webhookIntegrationId: null,
          webhookReplacementPendingAt: null,
          webhookBotDenied: null,
        });
        expect((await caller.project.get({ id: bot.id })).connection?.warnings).toEqual([]);
        hooks.built.length = 0;
        expect(await reconcileProjectWebhook(db, bot.id)).toMatchObject({ next: null });
        expect(hooks.built).toEqual([]);
      },
    );

    it.each(["removed", "revoked"] as const)(
      "a replacement that fails after the delete stays pending until a reconcile registers (bot %s)",
      async (how) => {
        const bot = await botProject({ pat: true });
        if (how === "revoked") await grantOnly(bot.botId, bot.id);
        expect(await row(bot.id)).toMatchObject({ webhookIntegrationId: bot.botId });
        await loseBot(how, bot.botId, bot.id);
        await consumeGitlabBotChanges(db);
        hooks.failCreate = true;
        hooks.deleted.length = 0;
        expect(await reconcileProjectWebhook(db, bot.id)).toMatchObject({ retryable: "transient" });
        expect(hooks.deleted).toEqual([{ repoUrl: bot.repoUrl, id: "hook-new" }]);
        const pending = await row(bot.id);
        expect(pending).toMatchObject({ webhookId: null, webhookIntegrationId: null });
        expect(pending?.webhookReplacementPendingAt).toBeInstanceOf(Date);

        hooks.failCreate = false;
        hooks.registrars.length = 0;
        hooks.nextHookId = `hook-pat-${how}`;
        expect(await reconcileProjectWebhook(db, bot.id)).toMatchObject({ next: null });
        expect(hooks.registrars).toEqual([bot.patCt]);
        expect(await row(bot.id)).toMatchObject({
          webhookId: `hook-pat-${how}`,
          webhookIntegrationId: null,
          webhookReplacementPendingAt: null,
        });
      },
    );

    it("a promoted bot still needs Refresh before Register clears the failure", async () => {
      const bot = await botProject({ pat: false, forbidBot: true });
      expect(await row(bot.id)).toMatchObject({
        webhookBotDenied: { integrationId: bot.botId },
        webhookSetupFailure: { code: "bot_denied" },
      });
      installFakeGitlabHost(
        fakeBotUser({
          userId: bot.userId,
          username: `group_${bot.userId}_bot_h`,
          memberships: [{ kind: "group", path: bot.groupPath, accessLevel: 40 }],
        }),
      );
      hooks.forbidden.delete(bot.botCt);
      hooks.registrars.length = 0;
      await expect(caller.project.setupWebhook({ id: bot.id })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: GITLAB_BOT_WEBHOOK_DENIED_MESSAGE,
      });
      expect(hooks.registrars).toEqual([]);
      expect(await row(bot.id)).toMatchObject({
        webhookId: null,
        webhookSetupFailure: { code: "bot_denied" },
      });

      await db
        .delete(projectWebhookReconciles)
        .where(eq(projectWebhookReconciles.projectId, bot.id));
      expect(await caller.accountGitlabBot.refresh({ integrationId: bot.botId })).toMatchObject({
        changed: true,
      });
      // The consumer never runs: the refresh itself arms the reconcile.
      expect(await row(bot.id)).toMatchObject({ webhookBotDenied: null });
      expect(await reconcileDue(bot.id)).toBeInstanceOf(Date);
      await expect(caller.project.setupWebhook({ id: bot.id })).resolves.toEqual({ status: "ok" });
      expect(hooks.registrars).toEqual([bot.botCt]);
      expect(await row(bot.id)).toMatchObject({
        webhookId: "hook-new",
        webhookIntegrationId: bot.botId,
        webhookSetupFailure: null,
      });
      await expect(reconcileProjectWebhook(db, bot.id)).resolves.toMatchObject({ next: null });
      expect(hooks.registrars).toEqual([bot.botCt]);
      expect((await caller.project.get({ id: bot.id })).connection?.warnings).toEqual([]);
    });

    /** A PAT project whose PAT registered the hook, then a Developer bot that covers it. */
    async function patThenBot() {
      hookSeq += 1;
      const userId = String(910 + hookSeq);
      const groupPath = `adopt${String(hookSeq)}`;
      const repoUrl = `https://${BOT_HOST}/${groupPath}/app`;
      const pat = await sealTestSecret(db, accountId, `pat-${groupPath}`, gitTokenBinding(repoUrl));
      const created = await caller.project.createForAccount({
        accountId,
        slug: `adopt-${String(hookSeq)}`,
        repoUrl,
        defaultBranch: "main",
        gitProvider: "gitlab",
        gitToken: pat,
      });
      const id = created?.id ?? "";
      // Exercise a stored project awaiting immutable identity repair.
      await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, id));
      expect(await row(id)).toMatchObject({
        webhookId: "hook-new",
        webhookIntegrationId: null,
        forgeRepoId: null,
      });
      const botId = await seedGitlabBot(db, {
        accountId,
        botUserId: userId,
        botLogin: `group_${userId}_bot_a`,
        memberships: [{ kind: "group", path: groupPath, accessLevel: 40 }],
      });
      await db.insert(integrationChangeEvents).values({
        accountId,
        integrationId: botId,
        provider: "gitlab_bot",
        kind: "bound",
        lifecycleRevision: 0,
        accessRevision: 0,
      });
      const botCt = (await loadGitlabBotEnvelope(db, botId))?.ct ?? "";
      return { id, botId, botCt, patCt: pat.envelope.ct, repoUrl };
    }

    it("a bot that adopts a PAT project is not ready until the reconcile resolves its id", async () => {
      const adopted = await patThenBot();
      await reconnect([]);
      const before = (await caller.project.get({ id: adopted.id })).connection;
      expect(before).toMatchObject({ kind: "gitlab_bot", ready: false });
      expect(before?.problems.map((problem) => problem.code)).toEqual([
        GITLAB_BOT_REPOSITORY_UNRESOLVED,
      ]);
      expect(await consumeGitlabBotChanges(db)).toBeGreaterThan(0);
      hooks.lookups.length = 0;
      hooks.registrars.length = 0;
      await reconnect([]);
      expect(await reconcileProjectWebhook(db, adopted.id)).toMatchObject({ next: null });
      expect(hooks.lookups.map((lookup) => lookup.path)).toEqual([
        adopted.repoUrl.replace(`https://${BOT_HOST}/`, ""),
      ]);
      expect(hooks.registrars).toEqual([adopted.botCt]);
      expect(await row(adopted.id)).toMatchObject({
        forgeRepoId: expect.any(String) as string,
        webhookIntegrationId: adopted.botId,
      });
      expect((await caller.project.get({ id: adopted.id })).connection).toMatchObject({
        kind: "gitlab_bot",
        ready: true,
        problems: [],
      });
    });

    it.each(["removed", "revoked"] as const)(
      "a PAT-to-bot replacement that fails after the delete, then the bot %s: the PAT registers",
      async (how) => {
        const adopted = await patThenBot();
        if (how === "revoked") await grantOnly(adopted.botId, adopted.id);
        await consumeGitlabBotChanges(db);
        hooks.failCreate = true;
        hooks.deleted.length = 0;
        hooks.registrars.length = 0;
        expect(await reconcileProjectWebhook(db, adopted.id)).toMatchObject({
          retryable: "transient",
        });
        expect(hooks.deleted).toEqual([{ repoUrl: adopted.repoUrl, id: "hook-new" }]);
        expect(hooks.registrars).toEqual([adopted.botCt]);
        const pending = await row(adopted.id);
        expect(pending).toMatchObject({ webhookId: null, webhookIntegrationId: null });
        expect(pending?.webhookReplacementPendingAt).toBeInstanceOf(Date);

        hooks.failCreate = false;
        await loseBot(how, adopted.botId, adopted.id);
        expect(await consumeGitlabBotChanges(db)).toBeGreaterThan(0);
        expect(await reconcileDue(adopted.id)).toBeInstanceOf(Date);
        hooks.registrars.length = 0;
        hooks.nextHookId = `hook-adopt-${how}`;
        expect(await reconcileProjectWebhook(db, adopted.id)).toMatchObject({ next: null });
        expect(hooks.registrars).toEqual([adopted.patCt]);
        expect(await row(adopted.id)).toMatchObject({
          webhookId: `hook-adopt-${how}`,
          webhookIntegrationId: null,
          webhookReplacementPendingAt: null,
        });
        hooks.built.length = 0;
        expect(await reconcileProjectWebhook(db, adopted.id)).toMatchObject({ next: null });
        expect(hooks.built).toEqual([]);
      },
    );

    it("the consumer arms only GitLab projects with a hook, a pending replacement or a denial", async () => {
      const hooked = await botProject({ pat: false });
      const hookless = await botProject({ pat: false });
      await db
        .update(projects)
        .set({ webhookId: null, webhookSecret: null, webhookIntegrationId: null })
        .where(eq(projects.id, hookless.id));
      await db.delete(projectWebhookReconciles);
      await caller.accountGitlabBot.remove({ integrationId: hooked.botId });
      expect(await consumeGitlabBotChanges(db)).toBeGreaterThan(0);
      expect(await reconcileDue(hooked.id)).toBeInstanceOf(Date);
      expect(await reconcileDue(hookless.id)).toBeNull();
      expect(await consumeGitlabBotChanges(db)).toBe(0);
    });
  });

  describe("connection selection and coverage", () => {
    let fake: FakeCoverage;
    let n = 0;
    const repo = (host = "github.com") => {
      n += 1;
      return `https://${host}/cov/repo-${String(n)}`;
    };
    const pat = (value: string, repoUrl: string) =>
      sealTestSecret(db, accountId, value, gitTokenBinding(repoUrl));
    const fresh = async (slug: string) => {
      const created = await caller.project.createForAccount({ accountId, slug });
      if (!created) throw new Error("project not created");
      return created.id;
    };
    const create = async (input: {
      repoUrl: string;
      gitToken?: SealedSecretInput;
      connection?: ConnectionInput;
    }) => {
      n += 1;
      const created = await caller.project.createForAccount({
        accountId,
        slug: `cov-${String(n)}`,
        defaultBranch: "main",
        gitProvider: input.repoUrl.includes("gitlab") ? "gitlab" : "github",
        ...input,
      });
      if (!created) throw new Error("project not created");
      return created.id;
    };
    const cover = async (
      repoUrl: string,
      opts: Partial<Parameters<typeof coverRepository>[1]> & {
        accessMode?: "all_projects" | "selected_projects";
      } = {},
    ) => {
      const integrationId = await seedFakeIntegration(db, {
        accountId,
        accessMode: opts.accessMode,
      });
      const [stored] = await db
        .select({ id: projects.forgeRepoId })
        .from(projects)
        .where(and(eq(projects.accountId, accountId), eq(projects.repoUrl, repoUrl)));
      const { forgeRepoId } = await coverRepository(db, {
        integrationId,
        accountId,
        repoUrl,
        ...(stored?.id ? { forgeRepoId: stored.id } : {}),
        ...opts,
      });
      return { integrationId, forgeRepoId };
    };

    /** Credentials issued to validate a repository, without post-create webhook setup. */
    const reads = () => fake.issued.filter((issue) => issue.op === "provider_read");

    beforeEach(async () => {
      fake = await installFakeCoverage(db);
      await db.execute(sql`DELETE FROM fake_coverage`);
      hooks.validations.length = 0;
      hooks.rejected.clear();
      hooks.owners.clear();
    });

    afterEach(() => {
      uninstallFakeCoverage();
    });

    it("validates a new PAT once when nothing covers the repository", async () => {
      const repoUrl = repo();
      const gitToken = await pat("token-plain", repoUrl);
      const probe = await caller.project.probeRepository({ accountId, repoUrl, gitToken });
      expect(probe).toMatchObject({ connection: { kind: "pat", ready: true }, forgeRepoId: null });
      const id = await create({ repoUrl, gitToken });
      expect(hooks.validations).toEqual(["pat"]);
      expect(fake.issued).toEqual([]);
      expect(await row(id)).toMatchObject({ forgeRepoId: "7" });
      expect((await caller.project.get({ id })).connection).toMatchObject({
        kind: "pat",
        ready: true,
      });
    });

    it("refreshes signed-commit readiness on create, base save, repoint and Refresh", async () => {
      vi.stubEnv("UNC_E2E_REAL_GIT", "1");
      await connectTestRuntime(db, "webhook-runtime", {
        session: registerStubRuntimeSocket("webhook-runtime", []),
      });
      const repoUrl = repo();
      const gitToken = await pat("signed-commits", repoUrl);
      try {
        hooks.signedCommits = true;
        const id = await create({ repoUrl, gitToken });
        expect((await caller.project.get({ id })).connection).toMatchObject({
          ready: false,
          problems: [{ code: "signed_commits_required" }],
        });
        hooks.signedCommits = false;
        await caller.project.refreshBranchRules({ projectId: id });
        expect((await caller.project.get({ id })).connection).toMatchObject({ ready: true });
        hooks.signedCommits = true;
        await caller.project.update({ id, defaultBranch: "release" });
        expect((await caller.project.get({ id })).connection?.ready).toBe(false);
        hooks.signedCommits = false;
        await caller.project.update({ id, repoUrl: repo() });
        expect((await caller.project.get({ id })).connection?.ready).toBe(true);
      } finally {
        hooks.signedCommits = null;
        vi.unstubAllEnvs();
      }
    });

    it("repoints every observed custom base and Refresh reports unreadable rules", async () => {
      vi.stubEnv("UNC_E2E_REAL_GIT", "1");
      await connectTestRuntime(db, "webhook-runtime", {
        session: registerStubRuntimeSocket("webhook-runtime", []),
      });
      try {
        hooks.signedCommits = false;
        const repoUrl = repo();
        const id = await create({ repoUrl, gitToken: await pat("repoint-custom", repoUrl) });
        await caller.project.checkBranchExists({ projectId: id, branch: "release" });
        hooks.signedCommits = true;
        const next = repo();
        await caller.project.update({ id, repoUrl: next });
        expect(
          await db
            .select({
              branch: projectBranchRules.branch,
              repoUrl: projectBranchRules.repoUrl,
              required: projectBranchRules.requiresSignedCommits,
            })
            .from(projectBranchRules)
            .where(eq(projectBranchRules.projectId, id))
            .orderBy(projectBranchRules.branch),
        ).toEqual([
          { branch: "main", repoUrl: next, required: true },
          { branch: "release", repoUrl: next, required: true },
        ]);
        await expect(
          caller.project.checkBranchExists({ projectId: id, branch: "release" }),
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: 'Branch "release" requires signed commits. unc cannot push to it.',
        });
        hooks.signedCommits = null;
        await caller.project.refreshBranchRules({ projectId: id });
        expect((await caller.project.get({ id })).connection).toMatchObject({
          ready: true,
          problems: [],
          warnings: [
            {
              code: "branch_rules_unchecked",
              message:
                "Couldn't read branch rules for main with this credential. Signed-commit requirements are unchecked.",
            },
          ],
        });
        expect(
          (
            await db.select().from(projectBranchRules).where(eq(projectBranchRules.projectId, id))
          ).every((fact) => fact.requiresSignedCommits === null),
        ).toBe(true);
      } finally {
        hooks.signedCommits = null;
        vi.unstubAllEnvs();
      }
    });

    it("stores and rotates only TLS-bound PATs for an HTTP project alias", async () => {
      const repoUrl = repo("gitlab.com").replace("https://gitlab.com", "http://gitlab.com:80");
      const legacy = await pat("old-http", repoUrl);
      const tls = gitTransportTokenBinding(repoUrl);
      const gitToken = await sealTestSecret(db, accountId, "https-pat", tls);
      hooks.owners.set(gitToken.envelope.ct, { login: "alice", email: null, repoId: "301" });
      await expect(create({ repoUrl, gitToken: legacy })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      const id = await create({ repoUrl, gitToken });
      expect(await row(id)).toMatchObject({ repoUrl, forgeRepoId: "301", gitProvider: "gitlab" });
      expect((await readProjectPat(db, id))?.envelope).toEqual(gitToken.envelope);
      await expect(caller.project.update({ id, gitToken: legacy })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect((await readProjectPat(db, id))?.envelope).toEqual(gitToken.envelope);
      const replacement = await sealTestSecret(db, accountId, "https-replacement", tls);
      hooks.owners.set(replacement.envelope.ct, { login: "alice", email: null, repoId: "301" });
      await caller.project.update({ id, gitToken: replacement });
      expect((await readProjectPat(db, id))?.envelope).toEqual(replacement.envelope);
    });

    it("stores GitLab PAT repository ids on creation, probe and repoint", async () => {
      const repoUrl = repo("gitlab.com");
      const gitToken = await pat("gitlab-repo-id", repoUrl);
      hooks.owners.set(gitToken.envelope.ct, { login: "alice", email: null, repoId: "301" });
      const id = await create({ repoUrl, gitToken });
      expect(await row(id)).toMatchObject({ repoUrl, forgeRepoId: "301", gitProvider: "gitlab" });
      const next = repo("gitlab.com");
      hooks.owners.set(gitToken.envelope.ct, { login: "alice", email: null, repoId: "302" });
      await caller.project.update({ id, repoUrl: next });
      expect(await row(id)).toMatchObject({ repoUrl: next, forgeRepoId: "302" });
    });

    it("stores the PAT-validated repository id on create, attach and repoint and normalizes www writes", async () => {
      const repoUrl = repo();
      const gitToken = await pat("token-repo-id", repoUrl);
      hooks.owners.set(gitToken.envelope.ct, { login: "alice", email: null, repoId: "101" });
      const www = repoUrl.replace("github.com", "www.github.com");
      const id = await create({ repoUrl: www, gitToken });
      expect(await row(id)).toMatchObject({ repoUrl, forgeRepoId: "101" });
      const attached = await fresh(`pat-attach-${String(++n)}`);
      await caller.project.update({
        id: attached,
        repoUrl: www,
        defaultBranch: "main",
        gitToken,
      });
      expect(await row(attached)).toMatchObject({ repoUrl, forgeRepoId: "101" });
      hooks.owners.set(gitToken.envelope.ct, { login: "alice", email: null, repoId: "102" });
      const next = repo();
      await caller.project.update({ id, repoUrl: next.replace("github.com", "www.github.com") });
      expect(await row(id)).toMatchObject({ repoUrl: next, forgeRepoId: "102" });
      // An unrelated save preserves a stored legacy URL.
      await db.update(projects).set({ repoUrl: www }).where(eq(projects.id, attached));
      await caller.project.update({ id: attached, description: "context" });
      expect((await row(attached))?.repoUrl).toBe(www);
    });

    it("needs a PAT or coverage, and coverage alone is enough", async () => {
      const repoUrl = repo();
      await expect(create({ repoUrl })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: UNCOVERED_REPOSITORY_MESSAGE,
      });
      const { integrationId, forgeRepoId } = await cover(repoUrl);
      const id = await create({ repoUrl });
      expect(hooks.validations).toEqual(["github_app"]);
      expect(reads()).toMatchObject([{ integrationId, kind: "github_app" }]);
      expect(await row(id)).toMatchObject({ forgeRepoId, gitTokenLogin: null });
      expect(await readProjectPat(db, id)).toBeNull();
      expect((await caller.project.get({ id })).connection).toEqual({
        kind: "github_app",
        integrationId,
        label: "GitHub App · installation acme",
        ready: true,
        problems: [],
        warnings: [],
      });
    });

    it("does not distinguish an account PAT from an unknown installation on probe", async () => {
      const dormant = unverifiedPat(accountId);
      await db.insert(accountIntegrations).values(dormant);
      const repoUrl = repo();
      for (const integrationId of [dormant.id, crypto.randomUUID()]) {
        await expect(
          caller.project.probeRepository({
            accountId,
            repoUrl,
            connection: { kind: "github_app", integrationId },
          }),
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: "The selected integration does not cover this repository.",
        });
      }
      expect(fake.issued).toEqual([]);
    });

    it("honours an integration assertion only when that integration covers the repository", async () => {
      const repoUrl = repo();
      const group = await cover(repoUrl, { specificity: 1 });
      await cover(repoUrl, { specificity: 2 });
      const stranger = await seedFakeIntegration(db, {
        accountId,
        displayName: "Unrelated App",
      });
      await expect(
        create({ repoUrl, connection: { kind: "github_app", integrationId: stranger } }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: '"Unrelated App" does not cover this repository.',
      });
      expect(fake.issued).toEqual([]);
      const id = await create({
        repoUrl,
        connection: { kind: "github_app", integrationId: group.integrationId },
      });
      expect(reads().map((issue) => issue.integrationId)).toEqual([group.integrationId]);
      expect(await row(id)).toMatchObject({ forgeRepoId: group.forgeRepoId });
    });

    it("a PAT assertion never consults coverage", async () => {
      const repoUrl = repo();
      await expect(create({ repoUrl, connection: { kind: "pat" } })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Enter a personal access token for this repository.",
      });
      const stored = await pat("token-stored", repoUrl);
      const id = await create({ repoUrl, gitToken: stored });
      await cover(repoUrl);
      hooks.rejected.add(stored.envelope.ct);
      hooks.validations.length = 0;
      await expect(
        caller.project.update({ id, connection: { kind: "pat" } }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Bad credentials" });
      expect(hooks.validations).toEqual(["pat"]);
      expect(fake.issued).toEqual([]);
    });

    it("refuses a rejected replacement PAT under a ready integration and keeps the old one", async () => {
      const repoUrl = repo();
      const alice = await pat("token-alice", repoUrl);
      hooks.owners.set(alice.envelope.ct, { login: "alice", email: "alice@example.com" });
      const id = await create({ repoUrl, gitToken: alice });
      await cover(repoUrl);
      const bob = await pat("token-bob", repoUrl);
      hooks.rejected.add(bob.envelope.ct);
      await expect(caller.project.update({ id, gitToken: bob })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Bad credentials",
      });
      expect((await readProjectPat(db, id))?.envelope.ct).toBe(alice.envelope.ct);
      expect(await row(id)).toMatchObject({
        gitTokenLogin: "alice",
        gitTokenEmail: "alice@example.com",
      });
      await expect(create({ repoUrl, gitToken: bob })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Bad credentials",
      });
    });

    it("a covered PAT replacement stores the new owner and keeps the source", async () => {
      const repoUrl = repo();
      const alice = await pat("token-alice", repoUrl);
      hooks.owners.set(alice.envelope.ct, { login: "alice", email: "alice@example.com" });
      const id = await create({ repoUrl, gitToken: alice });
      const { integrationId } = await cover(repoUrl);
      const bob = await pat("token-bob", repoUrl);
      hooks.owners.set(bob.envelope.ct, { login: "bob", email: "Bob@example.com" });
      await caller.project.update({ id, gitToken: bob });
      expect((await readProjectPat(db, id))?.envelope.ct).toBe(bob.envelope.ct);
      expect(await row(id)).toMatchObject({
        gitTokenLogin: "bob",
        gitTokenEmail: "bob@example.com",
      });
      expect((await caller.project.get({ id })).connection).toMatchObject({
        kind: "github_app",
        integrationId,
      });
    });

    it("selected access covers only the granted project", async () => {
      const repoUrl = repo();
      const granted = await fresh("cov-granted");
      const other = await fresh("cov-other");
      const { integrationId, forgeRepoId } = await cover(repoUrl, {
        accessMode: "selected_projects",
      });
      await grantFakeIntegration(db, { integrationId, accountId, projectId: granted });

      expect(
        await caller.project.repositoryCoverage({ accountId, repoUrl, projectId: granted }),
      ).toEqual({ kind: "github_app", label: "GitHub App · installation acme", integrationId });
      expect(
        await caller.project.repositoryCoverage({ accountId, repoUrl, projectId: other }),
      ).toBeNull();
      expect(await caller.project.repositoryCoverage({ accountId, repoUrl })).toBeNull();
      expect(
        await caller.project.probeRepository({ accountId, repoUrl, projectId: granted }),
      ).toMatchObject({ connection: { kind: "github_app", ready: true }, forgeRepoId });

      await caller.project.update({ id: granted, repoUrl, defaultBranch: "main" });
      expect(await row(granted)).toMatchObject({ repoUrl, forgeRepoId });
      await expect(
        caller.project.update({ id: other, repoUrl, defaultBranch: "main" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: UNCOVERED_REPOSITORY_MESSAGE });
      await expect(create({ repoUrl })).rejects.toMatchObject({
        message: UNCOVERED_REPOSITORY_MESSAGE,
      });

      const foreign = await seedAccount(db, { slug: `cov-foreign-${String(n)}` });
      const foreignProject = `cov-foreign-project-${String(n)}`;
      await db
        .insert(projects)
        .values({ id: foreignProject, slug: foreignProject, accountId: foreign.id });
      await expect(
        caller.project.probeRepository({ accountId, repoUrl, projectId: foreignProject }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller.project.repositoryCoverage({ accountId, repoUrl, projectId: foreignProject }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("get, list and listForAccount carry each project's connection", async () => {
      const patRepo = repo();
      const patId = await create({ repoUrl: patRepo, gitToken: await pat("token-a", patRepo) });
      const appRepo = repo();
      const app = await cover(appRepo);
      const appId = await create({ repoUrl: appRepo });
      const botRepo = repo("gitlab.com");
      const bot = await cover(botRepo, { kind: "gitlab_bot" });
      const botId = await create({ repoUrl: botRepo });
      const ambiguousRepo = repo();
      const ambiguousId = await create({
        repoUrl: ambiguousRepo,
        gitToken: await pat("token-b", ambiguousRepo),
      });
      await cover(ambiguousRepo);
      await cover(ambiguousRepo);
      const lostRepo = repo();
      const lost = await cover(lostRepo);
      const lostId = await create({ repoUrl: lostRepo });
      await revokeFakeCoverage(db, { integrationId: lost.integrationId });

      const expected = {
        [patId]: { kind: "pat", label: "Personal access token (fallback)", ready: true },
        [appId]: { kind: "github_app", integrationId: app.integrationId, ready: true },
        [botId]: {
          kind: "gitlab_bot",
          integrationId: bot.integrationId,
          label: "GitLab bot · @unc-bot (group acme/platform)",
          ready: true,
        },
        [ambiguousId]: {
          kind: null,
          ready: false,
          problems: [{ code: "ambiguous_coverage", message: AMBIGUOUS_COVERAGE_MESSAGE }],
        },
        [lostId]: {
          kind: null,
          label: "Not connected",
          ready: false,
          problems: [{ code: "no_credential", message: NO_CREDENTIAL_MESSAGE }],
        },
      };
      const list = await caller.project.list();
      const forAccount = await caller.project.listForAccount({ accountId });
      for (const [id, connection] of Object.entries(expected)) {
        expect((await caller.project.get({ id })).connection).toMatchObject(connection);
        expect(list.find((p) => p.id === id)?.connection).toMatchObject(connection);
        expect(forAccount.find((p) => p.id === id)?.connection).toMatchObject(connection);
      }
    });

    it("repoints a project whose coverage is gone and reports the hook it cannot reach", async () => {
      const startRepo = repo();
      const start = await cover(startRepo);
      const id = await create({ repoUrl: startRepo });
      await db
        .update(projects)
        .set({ webhookId: "hook-lost", webhookSecret: "secret-lost" })
        .where(eq(projects.id, id));
      await revokeFakeCoverage(db, { integrationId: start.integrationId });
      const next = repo();
      const covered = await cover(next);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await caller.project.update({ id, repoUrl: next });
        expect(await row(id)).toMatchObject({
          repoUrl: next,
          forgeRepoId: covered.forgeRepoId,
          webhookId: null,
        });
        const viaPat = repo();
        await db
          .update(projects)
          .set({ webhookId: "hook-second", webhookSecret: "secret-second" })
          .where(eq(projects.id, id));
        await revokeFakeCoverage(db, { integrationId: covered.integrationId });
        await caller.project.update({
          id,
          repoUrl: viaPat,
          gitToken: await pat("token-recover", viaPat),
        });
        expect(await row(id)).toMatchObject({ repoUrl: viaPat, forgeRepoId: null });
        const logged = error.mock.calls
          .flat()
          .map((a) => String(a))
          .join(" ");
        expect(logged).toContain("ORPHANED HOOK (UNCONFIRMED)");
        expect(logged).toContain("hook-lost");
        expect(logged).toContain("hook-second");
        expect(hooks.deleted).toEqual([]);
      } finally {
        error.mockRestore();
      }
    });

    it("refuses a settings save that validated a repository a repoint replaced", async () => {
      const first = repo();
      await cover(first);
      const id = await create({ repoUrl: first });
      const second = repo();
      const replacement = await cover(second);
      // Another administrator completes a repoint while this save validates
      // the first repository.
      fake.afterIssue = async () => {
        fake.afterIssue = null;
        await caller.project.update({ id, repoUrl: second });
      };
      await expect(caller.project.update({ id, defaultBranch: "main" })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(await row(id)).toMatchObject({
        repoUrl: second,
        forgeRepoId: replacement.forgeRepoId,
      });
    });

    it("records the covering repository id on every repoint and drops a stale PAT across origins", async () => {
      const first = repo();
      const alice = await pat("token-alice", first);
      hooks.owners.set(alice.envelope.ct, { login: "alice", email: "alice@example.com" });
      const id = await create({ repoUrl: first, gitToken: alice });
      expect(await row(id)).toMatchObject({ forgeRepoId: "7", gitTokenLogin: "alice" });

      const sameOrigin = repo();
      const same = await cover(sameOrigin);
      await caller.project.update({ id, repoUrl: sameOrigin });
      expect(await row(id)).toMatchObject({ repoUrl: sameOrigin, forgeRepoId: same.forgeRepoId });
      expect((await readProjectPat(db, id))?.envelope.ct).toBe(alice.envelope.ct);

      const uncoveredOtherOrigin = repo("gitlab.com");
      await expect(
        caller.project.update({ id, repoUrl: uncoveredOtherOrigin }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Re-enter the repository token when changing its origin",
      });

      const otherOrigin = repo("gitlab.com");
      const across = await cover(otherOrigin, { kind: "gitlab_bot" });
      await caller.project.update({ id, repoUrl: otherOrigin });
      expect(await row(id)).toMatchObject({
        repoUrl: otherOrigin,
        gitProvider: "gitlab",
        forgeRepoId: across.forgeRepoId,
        gitTokenLogin: null,
        gitTokenEmail: null,
      });
      expect(await readProjectPat(db, id)).toBeNull();
    });

    describe("App webhook cutover", () => {
      let clock = new Date("2035-01-01T00:00:00Z");
      const tick = () => {
        clock = new Date(clock.getTime() + 600_000);
        return clock;
      };
      async function reconcile(id: string) {
        const job = createProjectHookReconcileJob(db);
        const item = (await job.claim(db, { limit: 1000, now: tick() })).find(
          (item) => item.row.projectId === id,
        );
        if (!item) throw new Error("Project hook reconcile was not armed");
        let outcome;
        try {
          outcome = await job.run(item);
        } catch (error) {
          outcome = { retryable: error instanceof Error ? error.message : String(error) };
        }
        await job.complete(item, outcome);
        return outcome;
      }
      async function cleanup(id: string) {
        const job = createProjectHookCleanupJob(db);
        const item = (await job.claim(db, { limit: 1000, now: tick() })).find(
          (item) => item.row.projectId === id,
        );
        if (!item) throw new Error("Project hook cleanup was not armed");
        const outcome = await job.run(item);
        await job.complete(item, outcome);
        return outcome;
      }
      async function cutover(withPat = true) {
        const repoUrl = repo();
        const id = await create({ repoUrl, gitToken: await pat("cleanup-pat", repoUrl) });
        await db
          .update(projects)
          .set({ webhookId: "legacy-hook", webhookSecret: "legacy-secret" })
          .where(eq(projects.id, id));
        if (!withPat)
          await db.transaction((tx) => deleteSecrets(tx, "project", id, [SECRET_NAMES.gitToken]));
        const covered = await cover(repoUrl);
        await reconcile(id);
        return { id, repoUrl, ...covered };
      }
      const cleanupRows = (id: string) =>
        db.select().from(projectHookCleanups).where(eq(projectHookCleanups.projectId, id));

      it("reconciles a signed PAT close after App cutover discovers the repository id", async () => {
        const s = await scaffoldTask(db, { accountId, userId, withWorker: false });
        const repoUrl = repo();
        const secret = "pending-close-secret";
        await db
          .update(projects)
          .set({
            repoUrl,
            forgeRepoId: null,
            webhookId: "pending-close-hook",
            webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
            webhookSecret: encryptAppSecret(
              { table: "projects", column: "webhook_secret_ciphertext", rowId: s.projectId },
              secret,
            ),
          })
          .where(eq(projects.id, s.projectId));
        const headSha = "a".repeat(40);
        const closedAt = new Date(Date.now() + 1000).toISOString();
        await db.insert(artifacts).values({
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "pr",
          prNumber: 42,
          prUrl: `${repoUrl}/pull/42`,
          // The PR's creator froze the repository id the provider returned.
          refData: {
            providerId: "501",
            headSha,
            headBranch: "feature/test",
            repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
          },
        });
        hooks.prStatus = {
          id: "501",
          number: 42,
          state: "closed",
          webUrl: `${repoUrl}/pull/42`,
          headSha,
          headBranch: "feature/test",
          targetBranch: "main",
          mergeable: null,
          mergeCommitSha: null,
          mergedAt: null,
        };
        const body = JSON.stringify({
          repository: { id: 7 },
          action: "closed",
          pull_request: { number: 42, closed_at: closedAt },
        });
        const response = await postProjectWebhook(
          new Request(`https://unc.test/api/webhooks/${s.projectId}`, {
            method: "POST",
            body,
            headers: {
              "x-github-event": "pull_request",
              "x-github-delivery": "pat-close-before-cutover",
              "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
            },
          }),
          { params: Promise.resolve({ projectId: s.projectId }) },
        );
        expect(response.status).toBe(200);
        expect(
          (await db.select().from(prReconciles).where(eq(prReconciles.projectId, s.projectId)))[0],
        ).toMatchObject({ repoId: repoUrl, generation: 1, hintClosedAt: new Date(closedAt) });
        const { forgeRepoId, integrationId } = await cover(repoUrl, { forgeRepoId: "7" });
        await db
          .update(accountIntegrations)
          .set({
            provider: "github_app",
            externalId: "4242",
            coverage: [],
            config: {
              targetLogin: "acme",
              targetType: "Organization",
              repositorySelection: "selected",
              suspendedAt: null,
              boundByUserId: null,
              coverageSyncedAt: new Date().toISOString(),
            },
          })
          .where(eq(accountIntegrations.id, integrationId));
        await db.transaction((tx) => armProjectHookReconcile(tx, [s.projectId]));
        await reconcile(s.projectId);
        expect(await row(s.projectId)).toMatchObject({ forgeRepoId });
        const { createPrReconcileJob } = await import("@/server/scheduler/due-work-jobs");
        const job = createPrReconcileJob(db);
        const item = (await job.claim(db, { limit: 1000, now: tick() })).find(
          (item) => item.row.projectId === s.projectId,
        );
        if (!item) throw new Error("pending close demand missing");
        await job.complete(item, await job.run(item));
        expect(
          (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.phase,
        ).toBe("closed");
        expect(
          (await db.select().from(prReconciles).where(eq(prReconciles.projectId, s.projectId)))[0],
        ).toMatchObject({ reconciledGeneration: 1, dueAt: null });
      });

      it("keeps the legacy secret until confirmed deletion and records the selected App", async () => {
        const { id, integrationId, forgeRepoId } = await cutover();
        expect(await row(id)).toMatchObject({
          webhookCutoverIntegrationId: integrationId,
          forgeRepoId,
          webhookId: "legacy-hook",
          webhookSecret: "legacy-secret",
        });
        expect(await caller.project.getWebhookStatus({ id })).toEqual({
          isSet: true,
          source: "github_app",
        });
        await expect(caller.project.setupWebhook({ id })).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: "The GitHub App delivers this project's events",
        });
        expect(hooks.deleted).toEqual([]);
        expect(await cleanup(id)).toMatchObject({ next: null });
        expect(hooks.deleted).toEqual([{ repoUrl: (await row(id))?.repoUrl, id: "legacy-hook" }]);
        expect(await row(id)).toMatchObject({
          webhookId: null,
          webhookSecret: null,
          webhookEventsVersion: 0,
        });
        expect((await cleanupRows(id))[0]?.completedAt).not.toBeNull();
        await db.transaction((tx) => armProjectHookReconcile(tx, [id]));
        await reconcile(id);
        expect(await cleanupRows(id)).toHaveLength(1);
      });

      it("bounds ambiguous 404 cleanup by elapsed time, not eight attempts", async () => {
        const { id } = await cutover();
        const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
        hooks.deleteNotFound = true;
        try {
          for (let attempt = 1; attempt <= 8; attempt++) {
            expect(await cleanup(id)).toHaveProperty("retryable");
            const [state] = await cleanupRows(id);
            expect(state?.retryAttempts).toBe(attempt);
            expect(state?.completedAt).toBeNull();
            expect((await row(id))?.webhookSecret).toBe("legacy-secret");
          }
          expect(report).toHaveBeenCalledTimes(8);
          clock = new Date(clock.getTime() + 86400000);
          const calls = hooks.deleted.length;
          expect(
            (await createProjectHookCleanupJob(db).claim(db, { limit: 1000, now: clock })).filter(
              (item) => item.row.projectId === id,
            ),
          ).toEqual([]);
          expect(hooks.deleted).toHaveLength(calls);
          expect((await cleanupRows(id))[0]?.retryGaveUpAt).not.toBeNull();
          expect((await row(id))?.webhookSecret).toBeNull();
          expect(hooks.deleted).toHaveLength(8);
        } finally {
          report.mockRestore();
        }
      });

      it.each(["provider", "no-pat"])(
        "settles missing credentials and retries temporary %s cleanup failures",
        async (reason) => {
          const { id } = await cutover(reason !== "no-pat");
          const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
          if (reason !== "no-pat")
            hooks.onDelete = () => Promise.reject(new Error("provider unavailable"));
          try {
            expect(await cleanup(id)).toHaveProperty("retryable");
            expect(await row(id)).toMatchObject({
              webhookId: reason === "no-pat" ? null : "legacy-hook",
              webhookSecret: reason === "no-pat" ? null : "legacy-secret",
            });
            expect((await cleanupRows(id))[0]).toMatchObject({
              retryAttempts: 1,
            });
          } finally {
            report.mockRestore();
          }
        },
      );

      it("waits for an absent runtime without a retry charge, then deletes the hook", async () => {
        const { id } = await cutover();
        const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
        hooks.onDelete = () => Promise.reject(new RuntimeRequiredError());
        try {
          const before = clock;
          const outcome = await cleanup(id);
          expect(outcome).toEqual({
            next: new Date(before.getTime() + 600_000 + 5000),
            preserveRetry: true,
          });
          expect(report).not.toHaveBeenCalled();
          expect(await row(id)).toMatchObject({
            webhookId: "legacy-hook",
            webhookSecret: "legacy-secret",
          });
          expect((await cleanupRows(id))[0]).toMatchObject({
            retryAttempts: 0,
            retryFirstFailedAt: null,
            retryNotBefore: null,
            completedAt: null,
            outcome: null,
            claimToken: null,
            claimUntil: null,
            orphanReportedAt: null,
            dueAt: "next" in outcome ? outcome.next : null,
          });
          hooks.onDelete = null;
          expect(await cleanup(id)).toMatchObject({ next: null });
          expect(hooks.deleted).toHaveLength(2);
          expect(await row(id)).toMatchObject({ webhookId: null, webhookSecret: null });
          expect((await cleanupRows(id))[0]).toMatchObject({
            outcome: "deleted",
            retryAttempts: 0,
          });
        } finally {
          report.mockRestore();
        }
      });

      it("seeds a provider cause from its own failure, not an earlier runtime wait", async () => {
        const { id } = await cutover();
        const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await db.update(runtimes).set({
          status: "disconnected",
          activeConnectionId: null,
          activeConnectionSeq: null,
          connectionLeaseAt: null,
        });
        hooks.onDelete = () => Promise.reject(new RuntimeRequiredError());
        try {
          expect(await cleanup(id)).toHaveProperty("retryable");
          const waitedAt = clock;
          expect((await cleanupRows(id))[0]).toMatchObject({
            retryAttempts: 0,
            retryFirstFailedAt: waitedAt,
          });
          // The runtime returns late in the episode and the provider itself fails.
          clock = new Date(waitedAt.getTime() + 20 * 60 * 60 * 1000);
          await connectTestRuntime(db, "webhook-runtime", {
            session: registerStubRuntimeSocket("webhook-runtime", []),
          });
          hooks.onDelete = null;
          hooks.failDelete = true;
          expect(await cleanup(id)).toHaveProperty("retryable");
          const failedAt = clock;
          const causes = await db
            .select()
            .from(externalFailureCauses)
            .where(
              and(
                eq(externalFailureCauses.projectId, id),
                eq(externalFailureCauses.workKind, "forge_hook_cleanup:deleteWebhook"),
              ),
            );
          expect(causes).toEqual([
            expect.objectContaining({ firstFailedAt: failedAt, blockedAt: null }),
          ]);
          expect((await cleanupRows(id))[0]).toMatchObject({
            retryAttempts: 1,
            retryFirstFailedAt: waitedAt,
          });
        } finally {
          report.mockRestore();
        }
      });

      it("cleanup CAS preserves a replacement hook", async () => {
        const { id } = await cutover();
        hooks.onDelete = async () => {
          await db
            .update(projects)
            .set({ webhookId: "replacement", webhookSecret: "replacement-secret" })
            .where(eq(projects.id, id));
        };
        await cleanup(id);
        expect(await row(id)).toMatchObject({
          webhookId: "replacement",
          webhookSecret: "replacement-secret",
        });
      });

      it("skips App delivery and records a refused PAT restore until a new token succeeds", async () => {
        const { id, repoUrl, integrationId } = await cutover();
        await cleanup(id);
        await db
          .update(projects)
          .set({ webhookSetupFailure: { code: "public_origin", at: new Date().toISOString() } })
          .where(eq(projects.id, id));
        hooks.registrars.length = 0;
        expect(await reconcileProjectWebhook(db, id)).toMatchObject({ next: null });
        expect(hooks.registrars).toEqual([]);
        expect((await row(id))?.webhookSetupFailure).toBeNull();

        await revokeFakeCoverage(db, { integrationId });
        await db.transaction((tx) => armProjectHookReconcile(tx, [id]));
        process.env.UNC_PUBLIC_URL = "https://unc.test";
        const token = await readProjectPat(db, id);
        if (!token) throw new Error("Missing restore PAT");
        hooks.forbidden.add(token.envelope.ct);
        expect(await reconcile(id)).toHaveProperty("retryable");
        expect((await loadProjectHookMode(db, id))?.mode).toBe("restore");
        expect((await row(id))?.webhookSetupFailure).toMatchObject({ code: "token_permission" });
        const notices = () => collectNotices({ db, accountId, userId, now: new Date() });
        expect(await notices()).toContainEqual(
          expect.objectContaining({
            key: `webhookRegistrationFailed:${accountId}:${id}`,
            fingerprint: "token_permission",
          }),
        );

        await caller.project.update({
          id,
          gitToken: await pat("restore-hook-permission", repoUrl),
        });
        expect(await reconcile(id)).toMatchObject({ next: null });
        expect(await row(id)).toMatchObject({
          webhookId: "hook-new",
          webhookCutoverIntegrationId: null,
          webhookSetupFailure: null,
        });
        expect((await notices()).find(({ key }) => key.endsWith(`:${id}`))).toBeUndefined();
      });

      it("records a manual refusal during restore even without a scheduler claim", async () => {
        const { id, integrationId } = await cutover();
        await cleanup(id);
        await revokeFakeCoverage(db, { integrationId });
        await db.transaction((tx) => armProjectHookReconcile(tx, [id]));
        process.env.UNC_PUBLIC_URL = "https://unc.test";
        await db.update(runtimes).set({
          status: "disconnected",
          activeConnectionId: null,
          activeConnectionSeq: null,
          connectionLeaseAt: null,
        });
        expect(await reconcile(id)).toHaveProperty("retryable");
        expect((await loadProjectHookMode(db, id))?.mode).toBe("restore");
        expect(await row(id)).toMatchObject({
          webhookId: null,
          webhookSetupFailure: { code: "runtime_unavailable" },
        });

        await connectTestRuntime(db, "webhook-runtime", {
          session: registerStubRuntimeSocket("webhook-runtime", []),
        });
        const token = await readProjectPat(db, id);
        if (!token) throw new Error("Missing restore PAT");
        hooks.forbidden.add(token.envelope.ct);
        expect(await reconcileProjectWebhook(db, id)).toMatchObject({ next: null });
        expect((await row(id))?.webhookSetupFailure?.code).toBe("runtime_unavailable");

        await expect(caller.project.setupWebhook({ id })).rejects.toThrow("403 Forbidden");
        expect(await row(id)).toMatchObject({
          webhookId: null,
          webhookSetupFailure: { code: "token_permission" },
          webhookCutoverIntegrationId: integrationId,
        });
      });

      it("waits without a PAT, then restores with the PAT after coverage ends", async () => {
        const { id, repoUrl, integrationId } = await cutover(false);
        await revokeFakeCoverage(db, { integrationId });
        await db.transaction((tx) => armProjectHookReconcile(tx, [id]));
        expect((await loadProjectHookMode(db, id))?.mode).toBe("waiting");
        await reconcile(id);
        expect((await row(id))?.webhookCutoverIntegrationId).toBe(integrationId);
        const gitToken = await pat("arriving-pat", repoUrl);
        await db.transaction((tx) =>
          putSealedSecret(tx, {
            accountId,
            scope: "project",
            scopeId: id,
            name: SECRET_NAMES.gitToken,
            ...gitToken,
          }),
        );
        expect((await loadProjectHookMode(db, id))?.mode).toBe("restore");
        process.env.UNC_PUBLIC_URL = "https://unc.test";
        hooks.built.length = 0;
        expect(await reconcile(id)).toMatchObject({ next: null });
        expect(await row(id)).toMatchObject({
          webhookId: "hook-new",
          webhookCutoverIntegrationId: null,
        });
        expect(hooks.built.every((call) => call.gitToken.ct === gitToken.envelope.ct)).toBe(true);
        expect(await caller.project.getWebhookStatus({ id })).toEqual({
          isSet: true,
          source: "project",
        });
      });

      it("runs App-mode reconciles but holds a restore while the only serving runtime sleeps", async () => {
        const sleep = () =>
          db
            .update(runtimes)
            .set({
              status: "idle",
              activeConnectionId: null,
              activeConnectionSeq: null,
              connectionLeaseAt: null,
            })
            .where(eq(runtimes.id, "webhook-runtime"));
        const repoUrl = repo();
        const id = await create({ repoUrl, gitToken: await pat("sleeping-pat", repoUrl) });
        await db
          .update(projects)
          .set({ webhookId: "legacy-hook", webhookSecret: "legacy-secret" })
          .where(eq(projects.id, id));
        const { integrationId } = await cover(repoUrl);
        await sleep();
        expect(await reconcile(id)).toMatchObject({ next: null });
        expect((await row(id))?.webhookCutoverIntegrationId).toBe(integrationId);
        await db.transaction((tx) => armProjectHookReconcile(tx, [id]));
        expect(await reconcile(id)).toMatchObject({ next: null });
        await revokeFakeCoverage(db, { integrationId });
        await db.transaction((tx) => armProjectHookReconcile(tx, [id]));
        expect((await loadProjectHookMode(db, id))?.mode).toBe("restore");
        process.env.UNC_PUBLIC_URL = "https://unc.test";
        hooks.created.length = 0;
        const held = await reconcile(id);
        expect(held).toEqual({ next: new Date(clock.getTime() + 10_000), preserveRetry: true });
        expect(hooks.created).toEqual([]);
        const demand = async () =>
          (
            await db
              .select()
              .from(projectHookReconciles)
              .where(eq(projectHookReconciles.projectId, id))
          )[0];
        expect(await demand()).toMatchObject({
          retryAttempts: 0,
          retryNotBefore: null,
          claimToken: null,
          dueAt: "next" in held ? held.next : null,
        });
        expect(await hasRuntimeDueWork(db, "webhook-runtime")).toBe(true);
        await connectTestRuntime(db, "webhook-runtime", {
          session: registerStubRuntimeSocket("webhook-runtime", []),
        });
        expect(await reconcile(id)).toMatchObject({ next: null });
        expect(await row(id)).toMatchObject({
          webhookId: "hook-new",
          webhookCutoverIntegrationId: null,
        });
      });

      it("compensates a restore when demand changes during provider I/O", async () => {
        const { id, integrationId } = await cutover();
        await revokeFakeCoverage(db, { integrationId });
        await db.transaction((tx) => armProjectHookReconcile(tx, [id]));
        process.env.UNC_PUBLIC_URL = "https://unc.test";
        hooks.onCreate = () => db.transaction((tx) => armProjectHookReconcile(tx, [id]));
        expect(await reconcile(id)).toHaveProperty("retryable");
        expect(hooks.deleted.some((call) => call.id === "hook-new")).toBe(true);
        expect((await row(id))?.webhookCutoverIntegrationId).toBe(integrationId);
        const [demand] = await db
          .select()
          .from(projectHookReconciles)
          .where(eq(projectHookReconciles.projectId, id));
        expect(demand).toMatchObject({ claimToken: null, retryAttempts: 0, retryGaveUpAt: null });
        expect(demand?.dueAt).not.toBeNull();
        hooks.onCreate = null;
        expect(await reconcile(id)).toMatchObject({ next: null });
      });

      it("discards an expired restore lease and compensates its created hook", async () => {
        const { id, integrationId } = await cutover();
        await revokeFakeCoverage(db, { integrationId });
        await db.transaction((tx) => armProjectHookReconcile(tx, [id]));
        process.env.UNC_PUBLIC_URL = "https://unc.test";
        hooks.onCreate = async () => {
          await db
            .update(projectHookReconciles)
            .set({ claimUntil: new Date("2000-01-01") })
            .where(eq(projectHookReconciles.projectId, id));
        };
        expect(await reconcile(id)).toHaveProperty("retryable");
        expect(hooks.deleted.some((call) => call.id === "hook-new")).toBe(true);
        expect((await row(id))?.webhookCutoverIntegrationId).toBe(integrationId);
      });

      it("consumes integration changes and arms project demand atomically with a fresh retry episode", async () => {
        const { id, integrationId } = await cutover();
        await db
          .update(projectHookReconciles)
          .set({ dueAt: null, retryAttempts: 3, retryGaveUpAt: tick() })
          .where(eq(projectHookReconciles.projectId, id));
        await db.insert(integrationChangeEvents).values({
          accountId,
          integrationId,
          provider: "github_app",
          kind: "synced",
          lifecycleRevision: 0,
        });
        expect(await consumeGithubAppCutovers(db)).toBeGreaterThan(0);
        const [demand] = await db
          .select()
          .from(projectHookReconciles)
          .where(eq(projectHookReconciles.projectId, id));
        expect(demand).toMatchObject({ retryAttempts: 0, retryGaveUpAt: null });
        expect(demand?.dueAt).not.toBeNull();
        expect(
          (
            await db
              .select()
              .from(integrationChangeEvents)
              .where(eq(integrationChangeEvents.integrationId, integrationId))
          ).every((event) => event.consumedAt !== null),
        ).toBe(true);
      });

      it("preserves the marker across App to PAT and App to App repoints", async () => {
        const { id, integrationId } = await cutover();
        const uncovered = repo();
        await caller.project.update({ id, repoUrl: uncovered });
        expect(await row(id)).toMatchObject({ webhookCutoverIntegrationId: integrationId });
        expect((await loadProjectHookMode(db, id))?.mode).toBe("restore");
        const next = repo();
        const nextApp = await cover(next);
        await caller.project.update({ id, repoUrl: next });
        expect((await loadProjectHookMode(db, id))?.mode).toBe("app");
        await reconcile(id);
        expect((await row(id))?.webhookCutoverIntegrationId).toBe(nextApp.integrationId);
      });

      it("cuts over a PAT project after repointing into App coverage", async () => {
        const initial = repo();
        const id = await create({ repoUrl: initial, gitToken: await pat("repoint-pat", initial) });
        expect((await loadProjectHookMode(db, id))?.mode).toBe("none");
        const target = repo();
        const { integrationId } = await cover(target);
        await caller.project.update({ id, repoUrl: target });
        await reconcile(id);
        expect(await row(id)).toMatchObject({
          repoUrl: target,
          webhookCutoverIntegrationId: integrationId,
        });
      });

      it("finishes an exhausted expired cleanup lease under its reclaimed token", async () => {
        const { id } = await cutover();
        const job = createProjectHookCleanupJob(db);
        const first = (await job.claim(db, { limit: 1000, now: tick() })).find(
          (item) => item.row.projectId === id,
        );
        if (!first) throw new Error("Cleanup claim missing");
        await db
          .update(projectHookCleanups)
          .set({
            retryAttempts: 7,
            retryFirstFailedAt: new Date(clock.getTime() - 86400000),
            claimUntil: new Date(clock.getTime() - 1),
          })
          .where(eq(projectHookCleanups.id, first.row.id));
        const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
        try {
          expect(
            (await createProjectHookCleanupJob(db).claim(db, { limit: 1000, now: clock })).filter(
              (item) => item.row.projectId === id,
            ),
          ).toEqual([]);
          expect((await cleanupRows(id))[0]).toMatchObject({ retryAttempts: 8, claimToken: null });
          expect((await cleanupRows(id))[0]?.completedAt).not.toBeNull();
          expect((await row(id))?.webhookSecret).toBeNull();
          expect(hooks.deleted).toEqual([]);
          // Repository causes can be shared; project association and owner links isolate this cleanup.
          expect(
            await db
              .select()
              .from(externalFailureCauses)
              .where(
                and(
                  eq(externalFailureCauses.accountId, first.row.accountId),
                  eq(externalFailureCauses.system, first.row.provider),
                  eq(externalFailureCauses.projectId, id),
                  sql`${externalFailureCauses.workKind} LIKE 'forge_hook_cleanup:%'`,
                ),
              ),
          ).toEqual([]);
          expect(
            await db
              .select()
              .from(externalFailureBlockedWork)
              .where(
                and(
                  eq(externalFailureBlockedWork.workKind, "project_hook_cleanups"),
                  eq(externalFailureBlockedWork.workId, first.row.id),
                ),
              ),
          ).toEqual([]);
        } finally {
          report.mockRestore();
        }
      });

      it("skips create-time hooks in App mode and leaves ordinary PAT projects alone", async () => {
        process.env.UNC_PUBLIC_URL = "https://unc.test";
        const repoUrl = repo();
        const { integrationId } = await cover(repoUrl);
        const id = await create({ repoUrl });
        expect(hooks.created).toEqual([]);
        expect(await caller.project.getWebhookStatus({ id })).toEqual({
          isSet: true,
          source: "github_app",
        });
        await reconcile(id);
        expect((await row(id))?.webhookCutoverIntegrationId).toBe(integrationId);
        const plain = repo();
        const patId = await create({ repoUrl: plain, gitToken: await pat("plain-pat", plain) });
        expect((await loadProjectHookMode(db, patId))?.mode).toBe("none");
        expect(await caller.project.getWebhookStatus({ id: patId })).toEqual({
          isSet: true,
          source: "project",
        });
        const creates = hooks.created.length;
        await reconcile(patId);
        expect(hooks.created).toHaveLength(creates);
      });
    });
  });
});
