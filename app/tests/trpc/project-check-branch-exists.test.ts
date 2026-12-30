import * as userSignals from "@/server/engine/user-signals";
import { GITHUB_APP_ADMINISTRATION_READ_MESSAGE } from "@/lib/connection-label";
import { stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import * as providerModule from "@/server/git/provider";
import * as credentials from "@/server/git/remote-credentials";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { useFakeContentionClock, LOCK_TIMEOUT_POLICY_ATTEMPTS } from "../helpers/contention-clock";
import { sealTestSecret } from "../helpers/secrets";
/**
 * Tests for `project.checkBranchExists`, which loop settings use to validate a
 * typed base branch before saving, and for the branch policy that guards
 * creating a missing base. The first group covers the router's own wiring:
 * ownership enforcement and GitProviderError → BAD_REQUEST mapping (via the
 * shared `rethrowListFilesError`, mirroring `listRepoFiles`). The branch-policy
 * cases run through the real provider wrapper and credential resolution,
 * answering from the GitHub branch-policy corpus the runtime adapter is proven
 * against.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { readFileSync } from "node:fs";
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { attachFixtureRepository, signUpAndCreateOrganization } from "../helpers/fixtures";
import { GitProviderError, SignedCommitsRequiredError } from "@/server/git/errors";
import { settleSelectedMissingBranchPolicy } from "@/server/git/remote-branch-rules";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { readTaskRepositoryIdentity } from "@/server/git/task-repository";
import {
  accountIntegrationProjects,
  accountIntegrations,
  accounts,
  members,
  projects,
  projectBranchRules,
  projectGitRemotes,
  tasks,
} from "@/server/db/schema";
import { insertProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import { CONNECTION_CHANGED_MESSAGE } from "@/server/git/coverage-changed-error";
import {
  GithubAppApiError,
  type InstallationToken,
  type InstallationTokenOptions,
} from "@/server/git/github-app/client";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { must } from "../helpers/assert";
import { getForgeTokenMinter, type ForgeTokenMinter } from "@/server/git/forge-token-minter";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { getEnvelopeWithIdentity, putSealedSecret } from "@/server/kbs/secrets-store";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { registerStubRuntimeSocket, sendCommandWithAckLocal } from "@/server/runtime/connection";
import {
  GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY,
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
  providerOpResultSchemas,
  type ProviderOperation,
  type ProviderOpResult,
} from "@/server/runtime/protocol";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { unverifiedPat } from "../helpers/secrets";
import { acceptRuntimeCommand, wireEnvelopeOf } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

const checkBranch = vi.fn<providerModule.RuntimeGitProvider["checkBranch"]>();
const listFiles = vi.fn<providerModule.RuntimeGitProvider["listFiles"]>();
async function scopedProject(
  db: TestDb,
  caller: ReturnType<typeof appRouter.createCaller>,
  accountId: string,
  slug: string,
) {
  const project = await caller.projectRemotes.createForAccount({ accountId, slug });
  const remote = await attachFixtureRepository(
    db,
    { accountId, projectId: project.id },
    {
      repoUrl: "https://github.com/o/r",
      defaultBranch: "main",
      forgeRepoId: "42",
    },
  );
  return { ...project, remote };
}

describe("project.checkBranchExists", () => {
  let createProvider: MockInstance<typeof credentials.createRemoteProvider>;
  beforeEach(() => {
    checkBranch.mockReset();
    listFiles.mockReset();
    createProvider = vi.spyOn(credentials, "createRemoteProvider").mockImplementation((db, ref) => {
      const provider = new providerModule.RuntimeGitProvider(db, {
        accountId: ref.accountId,
        provider: "github",
        repoUrl: "https://github.com/o/r",
        resolve: () => Promise.reject(new Error("Unexpected provider operation")),
      });
      return Promise.resolve(
        Object.assign(provider, {
          checkBranch,
          listFiles,
          branchRules: () => Promise.resolve({ requiresSignedCommits: null }),
        }),
      );
    });
  });
  afterEach(() => {
    createProvider.mockRestore();
  });

  it.each(["branch", "files"] as const)(
    "retries raw and relayed unsent contention for %s, maps exhaustion to CONFLICT",
    async (operation) => {
      const { db, pglite } = await createTestDatabase();
      const clock = useFakeContentionClock();
      try {
        const auth = await getAuth();
        const { headers, organizationId } = await signUpAndCreateOrganization({
          auth,
          email: `contention-${operation}@example.com`,
          password: "password12345",
          handle: `contention-${operation}`,
          organizationHandle: `contention-${operation}-org`,
        });
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);
        const project = await scopedProject(db, caller, organizationId, `contention-${operation}`);
        const check = operation === "branch" ? checkBranch : listFiles;
        const invoke = (ref: string) =>
          operation === "branch"
            ? caller.project.checkBranchExists({ projectId: project.id, branch: ref })
            : caller.project.listRepoFiles({ projectId: project.id, ref });
        const proof = new UnsentDispatchContentionError("provider dispatch fence", "55P03");
        const files = { files: [{ path: "README.md", type: "blob" }] } as const;
        const result = operation === "branch" ? { exists: true } : files;
        check
          .mockRejectedValueOnce(Object.assign(new Error("lock timeout"), { code: "55P03" }))
          .mockRejectedValueOnce(proof)
          .mockResolvedValue(result as never);
        await expect(invoke("eventual")).resolves.toMatchObject({
          ...result,
          remoteId: project.remote.id,
          baseBranch: "eventual",
        });
        expect(check).toHaveBeenCalledTimes(3);
        check.mockClear().mockRejectedValue(proof);
        await expect(invoke("busy")).rejects.toMatchObject({
          code: "CONFLICT",
          message: "busy, try again",
        });
        expect(check).toHaveBeenCalledTimes(LOCK_TIMEOUT_POLICY_ATTEMPTS);
      } finally {
        clock.restore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("returns {exists:true} when the branch check resolves true", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "cbe1@example.com",
        password: "password12345",
        handle: "cbe1",
        organizationHandle: "cbe1-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = await scopedProject(db, caller, organizationId, "cbe-p1");

      checkBranch.mockResolvedValue({ exists: true });

      const result = await caller.project.checkBranchExists({
        projectId: project.id,
        branch: "feature-base",
      });
      expect(result).toMatchObject({
        exists: true,
        remoteId: project.remote.id,
        baseBranch: "feature-base",
      });
      expect(checkBranch).toHaveBeenCalledExactlyOnceWith("feature-base");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns {exists:false} when the branch check resolves false", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "cbe2@example.com",
        password: "password12345",
        handle: "cbe2",
        organizationHandle: "cbe2-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = await scopedProject(db, caller, organizationId, "cbe-p2");

      checkBranch.mockResolvedValue({ exists: false });

      const result = await caller.project.checkBranchExists({
        projectId: project.id,
        branch: "no-such-branch",
      });
      expect(result).toMatchObject({
        exists: false,
        remoteId: project.remote.id,
        baseBranch: "no-such-branch",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("maps a GitProviderError (auth/network failure) to BAD_REQUEST", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "cbe3@example.com",
        password: "password12345",
        handle: "cbe3",
        organizationHandle: "cbe3-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = await scopedProject(db, caller, organizationId, "cbe-p3");

      checkBranch.mockRejectedValue(
        new GitProviderError("GitHub rejected the token or it cannot access this repository.", 401),
      );

      await expect(
        caller.project.checkBranchExists({ projectId: project.id, branch: "feature-base" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects with NOT_FOUND when the caller does not own the project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers: ownerHeaders, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "cbe4-owner@example.com",
        password: "password12345",
        handle: "cbe4-owner",
        organizationHandle: "cbe4-owner-org",
      });
      const ctxOwner = await createTRPCContext(ownerHeaders);
      ctxOwner.db = db;
      const callerOwner = appRouter.createCaller(ctxOwner);
      const project = await scopedProject(db, callerOwner, organizationId, "cbe-p4");

      const { headers: outsiderHeaders } = await signUpAndCreateOrganization({
        auth,
        email: "cbe4-b@example.com",
        password: "password12345",
        handle: "cbe4-b",
        organizationHandle: "cbe4-b-org",
      });
      const ctxB = await createTRPCContext(outsiderHeaders);
      ctxB.db = db;
      const callerB = appRouter.createCaller(ctxB);

      await expect(
        callerB.project.checkBranchExists({ projectId: project.id, branch: "feature-base" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(createProvider).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/** The GitHub branch-policy corpus the runtime adapter is proven against. */
interface PolicyRun {
  token: string;
  evidence: "installation" | "account" | null;
  value?: {
    requiresSignedCommits: boolean | null;
    branchPolicy?: { requiresSignedCommits: boolean };
  };
  error?: string;
}
interface PolicyCase {
  name: string;
  branch: string;
  checkBranch: { exists: boolean };
  runs: PolicyRun[];
}
const POLICY = JSON.parse(
  readFileSync(
    new URL("../../../runtime/tests/fixtures/github_branch_policy.json", import.meta.url),
    "utf8",
  ),
) as { cases: PolicyCase[] };

type Authority = "installation" | "account";
/** The corpus token each remote's credential stands for: the App's rules mint, an admin PAT. */
const AUTHORITY_TOKEN = { installation: "ghs_branch_rules", account: "ghp_admin" } as const;

function policyCase(name: string): PolicyCase {
  const found = POLICY.cases.find((c) => c.name === name);
  if (!found) throw new Error(`No branch-policy corpus case ${name}`);
  return found;
}

/** One corpus output, as the runtime would answer it. */
function corpusAnswer(
  name: string,
  evidence: Authority | null,
  token: string,
): ProviderOpResult<"branch_rules"> {
  const run = policyCase(name).runs.find((r) => r.token === token && r.evidence === evidence);
  if (!run) throw new Error(`No ${name} run for ${token} with evidence ${String(evidence)}`);
  return providerOpResultSchemas.branch_rules.parse(
    run.error === undefined
      ? { ok: true, value: run.value }
      : { ok: false, error: { class: run.error, message: "Provider operation failed" } },
  );
}

type Answer = ProviderOpResult | Promise<ProviderOpResult>;
interface FakeRuntime {
  /** Every provider operation sent, in order. */
  sent: ProviderOperation[];
  ordinary: (op: ProviderOperation) => Answer;
  check: (op: ProviderOperation) => Answer;
  flagged: (op: ProviderOperation) => Answer;
  /** The flagged command meets an older socket after a capable one was selected. */
  refuseFlagged: boolean;
}

let installationIds = 1800;
const CAPABLE = [
  ...REPOSITORY_BOUND_PROVISION_CAPABILITIES,
  "branch-rule-credentials-v1",
  GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY,
];
const OLD = [...REPOSITORY_BOUND_PROVISION_CAPABILITIES];

/**
 * A goal pinned to B (`feat/x-y`, B's default `develop`) next to the
 * project's default A, with B readable through one GitHub App installation
 * or one account PAT, and one connected runtime answering corpus outputs.
 */
async function policyFixture(db: TestDb, authority: Authority, opts: { gitlab?: true } = {}) {
  const handle = `policy-${ulid().slice(-10).toLowerCase()}`;
  const auth = await getAuth();
  const {
    headers,
    organizationId: accountId,
    userId,
  } = await signUpAndCreateOrganization({
    auth,
    email: `${handle}@example.com`,
    password: "password12345",
    handle,
    organizationHandle: `${handle}-org`,
  });
  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    slug: `p-${handle}`,
    accountId,
  });
  const host = opts.gitlab ? "https://gitlab.com" : "https://github.com";
  const forgeRepoId = authority === "installation" ? "18" : "29";
  const [, b] = await db.transaction(async (tx) => [
    await insertProjectRemote(tx, {
      accountId,
      projectId,
      state: "attached",
      gitProvider: "github",
      origin: "https://github.com",
      repoUrl: "https://github.com/org/a",
      forgeRepoId: "17",
      defaultBranch: "main",
    }),
    await insertProjectRemote(tx, {
      accountId,
      projectId,
      name: "b",
      state: "attached",
      gitProvider: opts.gitlab ? "gitlab" : "github",
      origin: host,
      repoUrl: `${host}/org/b`,
      forgeRepoId,
      defaultBranch: "develop",
    }),
  ]);
  if (authority === "installation") {
    await db.insert(accountIntegrations).values({
      id: `app-${handle}`,
      accountId,
      provider: "github_app",
      externalId: String(++installationIds),
      displayName: "Branch policy App",
      config: {
        targetLogin: "org",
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
      coverage: [{ repoId: forgeRepoId, key: "org/b", fullName: "org/b" }],
    });
  } else {
    const pat = unverifiedPat(accountId);
    const config = {
      ...pat.config,
      provider: opts.gitlab ? ("gitlab" as const) : ("github" as const),
      origin: host,
    };
    await db.insert(accountIntegrations).values({ ...pat, config });
    await db
      .insert(accountIntegrationProjects)
      .values({ accountId, projectId, accountIntegrationId: pat.id });
    const slot = {
      accountId,
      scope: "account" as const,
      scopeId: pat.id,
      name: SECRET_NAMES.gitPatToken,
    };
    await putSealedSecret(db, {
      ...slot,
      ...(await sealTestSecret(db, accountId, "policy-pat", gitTokenBinding(host))),
    });
    const stored = await getEnvelopeWithIdentity(db, slot);
    if (!stored) throw new Error("PAT not stored");
    await db
      .update(accountIntegrations)
      .set({
        config: {
          ...config,
          verifiedSecret: { id: stored.secretId, updatedAt: stored.secretUpdatedAt },
        },
        coverage: [
          {
            repoUrl: b.repoUrl,
            forgeRepoId,
            repoUrlKey: repositoryCoordinates(b.repoUrl).repoUrlKey,
            verifiedAt: new Date().toISOString(),
          },
        ],
      })
      .where(eq(accountIntegrations.id, pat.id));
  }
  const { runtimeId } = await createTestRuntime(db, { accountId });
  const connect = (capabilities: string[]) =>
    connectTestRuntime(db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, capabilities),
    });
  await connect(CAPABLE);

  const taskId = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId,
      number: 1,
      kind: "goal",
      slug: "goal",
      title: "Goal",
      content: "",
      createdBy: userId,
      remoteId: b.id,
      baseBranch: "feat/x-y",
      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: `test:policy:${taskId}`,
    ingress: "browser",
    receipt: { scope: "project", scopeId: projectId },
  });
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  const caller = appRouter.createCaller(ctx);

  const token = AUTHORITY_TOKEN[authority];
  const runtime: FakeRuntime = {
    sent: [],
    ordinary: () => corpusAnswer("no_rules", null, token),
    check: () => ({ ok: true, value: { exists: false } }),
    flagged: () => corpusAnswer("no_rules", authority, token),
    refuseFlagged: false,
  };
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    const command = args[1];
    if (command.type !== "ProviderOp") throw new Error(`Unexpected ${command.type}`);
    const { op } = command;
    if (runtime.refuseFlagged && op.type === "branch_rules" && op.branchPolicyEvidence) {
      await connect(OLD);
      try {
        return await sendCommandWithAckLocal(
          args[0],
          wireEnvelopeOf(args),
          args[2],
          undefined,
          args[3],
          undefined,
          args[6],
        );
      } finally {
        await connect(CAPABLE);
      }
    }
    const ack = await acceptRuntimeCommand(...args);
    runtime.sent.push(op);
    const answer =
      op.type === "checkBranch"
        ? runtime.check(op)
        : op.type === "branch_rules"
          ? op.branchPolicyEvidence === undefined
            ? runtime.ordinary(op)
            : runtime.flagged(op)
          : null;
    if (answer === null) throw new Error(`Unexpected provider operation ${op.type}`);
    return { ...ack, result: providerOpResultSchemas[op.type].parse(await answer) };
  });
  /** Serve one corpus case: its ordinary read, existence and flagged output. */
  const serve = (name: string) => {
    runtime.ordinary = () => corpusAnswer(name, null, token);
    runtime.check = () => ({ ok: true, value: policyCase(name).checkBranch });
    runtime.flagged = () => corpusAnswer(name, authority, token);
  };

  /** The guard before creating the goal's missing base, with its real provider. */
  const settle = async () => {
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    const selected = await readTaskRepositoryIdentity(db, must(task, "goal"));
    const target = await credentials.createSelectedBranchProvider(db, selected);
    return settleSelectedMissingBranchPolicy(db, target, selected.baseBranch);
  };
  /** The signing rule recorded for that base. */
  const stored = async () => {
    const [row] = await db
      .select({ required: projectBranchRules.requiresSignedCommits })
      .from(projectBranchRules)
      .where(and(eq(projectBranchRules.remoteId, b.id), eq(projectBranchRules.branch, "feat/x-y")));
    return row?.required ?? null;
  };
  return {
    accountId,
    projectId,
    userId,
    b,
    forgeRepoId,
    caller,
    runtime,
    serve,
    settle,
    stored,
    connect,
  };
}

/** A token granting exactly what the mint asked for. */
function installationToken(options: InstallationTokenOptions | undefined): InstallationToken {
  return {
    token: "ghs_scoped",
    expiresAt: new Date(Date.now() + 600_000),
    permissions: { ...options?.permissions },
    repositoryIds: options?.repositoryIds ? [...options.repositoryIds] : null,
    repositorySelection: "selected",
  };
}

/** The provider operations sent, as the order and binding a test asserts. */
function sentShape(runtime: FakeRuntime) {
  return runtime.sent.map((op) =>
    op.type === "branch_rules"
      ? {
          type: op.type,
          branch: op.branch,
          expectedRepositoryId: op.expectedRepositoryId,
          flagged: op.branchPolicyEvidence ?? null,
        }
      : {
          type: op.type,
          branch: "branch" in op ? op.branch : null,
          expectedRepositoryId: "expectedRepositoryId" in op ? op.expectedRepositoryId : undefined,
        },
  );
}

describe("branch policy through the real provider", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let mint: MockInstance<ForgeTokenMinter["mintInstallationToken"]>;
  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });
  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockReset();
    mint = vi
      .spyOn(getForgeTokenMinter(), "mintInstallationToken")
      .mockImplementation((_id, options) => Promise.resolve(installationToken(options)));
  });
  afterEach(() => {
    mint.mockRestore();
  });

  const rulesMint = { metadata: "read", administration: "read" };
  const mintedPermissions = () => mint.mock.calls.map(([, options]) => options?.permissions);
  const TRANSIENT = {
    errorClass: "transient",
    message: "The branch's signing policy could not be confirmed yet.",
  };

  it.each(["installation", "account"] as const)(
    "lets a missing base be created once no signing rule covers it, with %s access",
    async (authority) => {
      const f = await policyFixture(db, authority);
      const read = {
        type: "branch_rules",
        branch: "feat/x-y",
        expectedRepositoryId: f.forgeRepoId,
      };
      for (const name of ["no_rules", "unrelated_literal_signing"]) {
        await db.delete(projectBranchRules).where(eq(projectBranchRules.remoteId, f.b.id));
        f.serve(name);
        f.runtime.sent = [];
        mint.mockClear();
        await expect(f.settle(), name).resolves.toBeUndefined();
        expect(sentShape(f.runtime), name).toEqual([
          { ...read, flagged: null },
          { ...read, flagged: authority },
        ]);
        expect(mintedPermissions(), name).toEqual(
          authority === "installation" ? [rulesMint, rulesMint] : [],
        );
        expect(await f.stored(), name).toBe(false);
      }
    },
  );

  it.each(["installation", "account"] as const)(
    "refuses to create a missing base a signing rule would cover, with %s access",
    async (authority) => {
      const f = await policyFixture(db, authority);
      f.serve("applicable_literal_signing");
      await expect(f.settle()).rejects.toBeInstanceOf(SignedCommitsRequiredError);
      expect(f.runtime.sent.map((op) => op.type)).toEqual(["branch_rules", "branch_rules"]);
      expect(await f.stored()).toBe(true);

      // A ruleset answers in the ordinary read: nothing more is sent.
      f.serve("ruleset_signing");
      f.runtime.sent = [];
      await expect(f.settle()).rejects.toBeInstanceOf(SignedCommitsRequiredError);
      expect(sentShape(f.runtime)).toEqual([
        {
          type: "branch_rules",
          branch: "feat/x-y",
          expectedRepositoryId: f.forgeRepoId,
          flagged: null,
        },
      ]);
    },
  );

  it.each(["installation", "account"] as const)(
    "creates nothing while the policy is undecided, with %s access",
    async (authority) => {
      const f = await policyFixture(db, authority);
      const token = AUTHORITY_TOKEN[authority];
      const flaggedSent = () =>
        f.runtime.sent.filter((op) => op.type === "branch_rules" && op.branchPolicyEvidence).length;
      for (const name of [
        "ambiguous_signing_wildcard",
        "ambiguous_signing_other_wildcard",
        "ambiguous_signing_case",
        "incomplete_pages",
        "incomplete_count",
        "missing_database_id",
        "graphql_errors",
        "ruleset_forbidden",
        "hidden_repository",
        "held_inventory",
      ]) {
        f.serve(name);
        f.runtime.sent = [];
        await expect(f.settle(), name).rejects.toMatchObject(TRANSIENT);
        expect(flaggedSent(), name).toBe(1);
      }

      // Refused evidence: a credential without Administration, a non-admin PAT.
      const refusals =
        authority === "installation"
          ? ["ghs_check_branch"]
          : ["ghp_reader", "github_pat_fine_grained"];
      f.serve("no_rules");
      for (const refused of refusals) {
        f.runtime.flagged = () => corpusAnswer("no_rules", authority, refused);
        await expect(f.settle(), refused).rejects.toMatchObject(TRANSIENT);
      }

      // A held flagged reply that ends in a deadline error.
      f.serve("no_rules");
      const held = Promise.withResolvers<ProviderOpResult>();
      const dispatched = Promise.withResolvers<undefined>();
      f.runtime.flagged = () => {
        dispatched.resolve(undefined);
        return held.promise;
      };
      const pending = f.settle();
      await dispatched.promise;
      held.resolve(corpusAnswer("held_ruleset", authority, token));
      await expect(pending).rejects.toMatchObject(TRANSIENT);

      // Selected capable, but the socket that takes the flagged command is older.
      f.serve("no_rules");
      f.runtime.refuseFlagged = true;
      f.runtime.sent = [];
      vi.mocked(sendRuntimeCommand).mockClear();
      await expect(f.settle()).rejects.toBeInstanceOf(RuntimeRequiredError);
      // The flagged command reached the send path; the older socket refused it.
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
      expect(sentShape(f.runtime).map((op) => op.flagged)).toEqual([null]);
      f.runtime.refuseFlagged = false;

      // Only an older runtime: no flagged command at all.
      await f.connect(OLD);
      f.runtime.sent = [];
      await expect(f.settle()).rejects.toBeInstanceOf(RuntimeRequiredError);
      expect(sentShape(f.runtime).map((op) => op.flagged)).toEqual([null]);
      await f.connect(CAPABLE);

      if (authority === "installation") {
        // The App lacks Administration read: the rules mints are refused, so
        // neither rules read is sent.
        const installation = vi.spyOn(getForgeTokenMinter(), "getInstallation").mockResolvedValue({
          id: installationIds,
          targetLogin: "org",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          permissions: { contents: "write", metadata: "read" },
        });
        try {
          mint.mockRejectedValue(new GithubAppApiError("installation token", 422));
          f.runtime.sent = [];
          mint.mockClear();
          await expect(f.settle()).rejects.toMatchObject(TRANSIENT);
          expect(f.runtime.sent).toEqual([]);
          expect(mintedPermissions()).toEqual([rulesMint, rulesMint]);
        } finally {
          installation.mockRestore();
        }
      }
      expect(await f.stored()).toBeNull();
    },
  );

  it.each(["installation", "account"] as const)(
    "creates nothing for a remote that lost coverage, names another repository, or rejects the credential, with %s access",
    async (authority) => {
      const f = await policyFixture(db, authority);
      const token = AUTHORITY_TOKEN[authority];
      // The covering credential is removed while the evidence read is out.
      const [integration] = await db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.accountId, f.accountId));
      if (!integration) throw new Error("Expected B's credential");
      f.runtime.flagged = async () => {
        await db
          .update(accountIntegrations)
          .set({ coverage: [] })
          .where(eq(accountIntegrations.id, integration.id));
        return corpusAnswer("no_rules", authority, token);
      };
      await expect(f.settle()).rejects.toThrow(CONNECTION_CHANGED_MESSAGE);
      expect(await f.stored()).toBeNull();

      // Coverage restored: the same read decides.
      await db
        .update(accountIntegrations)
        .set({ coverage: integration.coverage })
        .where(eq(accountIntegrations.id, integration.id));
      f.serve("no_rules");
      await expect(f.settle()).resolves.toBeUndefined();

      for (const [name, errorClass] of [
        ["inventory_other_repository", "repository_identity_mismatch"],
        ["credential_rejected", "unauthorized"],
      ] as const) {
        f.serve(name);
        f.runtime.ordinary = () => corpusAnswer("no_rules", null, token);
        await expect(f.settle(), name).rejects.toMatchObject({ errorClass });
      }

      // One rules endpoint requires signatures while the other rejects the
      // credential: the rule is recorded and the credential is the error.
      f.runtime.ordinary = () => ({
        ok: true,
        value: { requiresSignedCommits: true, credentialRejected: true },
      });
      await expect(f.settle()).rejects.toMatchObject({ errorClass: "unauthorized" });
      expect(await f.stored()).toBe(true);
    },
  );

  it("asks GitLab for its ordinary rule only", async () => {
    const f = await policyFixture(db, "account", { gitlab: true });
    f.runtime.ordinary = () => ({ ok: true, value: { requiresSignedCommits: null } });
    await expect(f.settle()).rejects.toMatchObject(TRANSIENT);
    f.runtime.ordinary = () => ({ ok: true, value: { requiresSignedCommits: false } });
    await expect(f.settle()).resolves.toBeUndefined();
    expect(sentShape(f.runtime).map((op) => op.flagged)).toEqual([null, null]);
  });

  it("answers a branch check whose rules read was refused with no verdict and no error", async () => {
    const f = await policyFixture(db, "installation");
    await db.transaction((tx) =>
      setDefaultProjectRemote(tx, {
        accountId: f.accountId,
        projectId: f.projectId,
        id: f.b.id,
      }),
    );
    f.runtime.ordinary = () => ({
      ok: false,
      error: { class: "forbidden", message: "Resource not accessible by integration" },
    });
    const reply = await f.caller.project.checkBranchExists({
      projectId: f.projectId,
      branch: "feat/x-y",
    });
    expect(reply).toStrictEqual({
      exists: false,
      remoteId: f.b.id,
      baseBranch: "feat/x-y",
      requiresSignedCommits: null,
    });
    expect(f.runtime.sent.map((op) => op.type)).toEqual(["branch_rules", "checkBranch"]);
  });

  it("refuses a branch check on a signing rule reported alongside a credential rejection", async () => {
    const f = await policyFixture(db, "installation");
    await db.transaction((tx) =>
      setDefaultProjectRemote(tx, { accountId: f.accountId, projectId: f.projectId, id: f.b.id }),
    );
    f.runtime.ordinary = () => ({
      ok: true,
      value: { requiresSignedCommits: true, credentialRejected: true },
    });
    await expect(
      f.caller.project.checkBranchExists({ projectId: f.projectId, branch: "feat/x-y" }),
    ).rejects.toThrow(/requires signed commits/);
  });

  describe("refreshing saved branch rules from Settings", () => {
    const SETTINGS = [...CAPABLE, "settings-branch-proof-v1"];
    const UNKNOWN = { ok: true, value: { requiresSignedCommits: null } } as const;
    const REFUSED = {
      ok: false,
      error: { class: "unauthorized", message: "Bad credentials" },
    } as const;
    let published: MockInstance<typeof userSignals.publishProjectChanged>;
    beforeEach(() => {
      stubFakeGithubAppEnv(vi.stubEnv);
      published = vi.spyOn(userSignals, "publishProjectChanged");
    });
    afterEach(() => {
      published.mockRestore();
      vi.unstubAllEnvs();
    });

    /** Two saved signing rules on B, whose default is `develop`, and one on A. */
    async function settingsFixture(authority: Authority, opts: { gitlab?: true } = {}) {
      const f = await policyFixture(db, authority, opts);
      await f.connect(SETTINGS);
      f.serve("no_rules");
      const remotes = await db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.projectId, f.projectId));
      const a = must(
        remotes.find((remote) => remote.id !== f.b.id),
        "remote A",
      );
      const rule = (remote: typeof a, branch: string) => ({
        projectId: f.projectId,
        remoteId: remote.id,
        repoUrl: remote.repoUrl,
        gitProvider: remote.gitProvider,
        branch,
        requiresSignedCommits: true,
        checkedAt: new Date("2026-01-01T00:00:00Z"),
      });
      await db
        .insert(projectBranchRules)
        .values([rule(f.b, "develop"), rule(f.b, "feat/x-y"), rule(a, "main")]);
      const owner = { accountId: f.accountId, projectId: f.projectId };
      return {
        ...f,
        owner,
        a,
        refresh: () => f.caller.projectRemotes.refreshBranchRules({ ...owner, remoteId: f.b.id }),
        connection: async () => {
          const view = await f.caller.projectRemotes.get(owner);
          return must(view.remotes.find((remote) => remote.id === f.b.id)?.connection, "B");
        },
        /** B's saved rules by branch. */
        rules: async () =>
          Object.fromEntries(
            (
              await db
                .select()
                .from(projectBranchRules)
                .where(eq(projectBranchRules.remoteId, f.b.id))
            ).map((row) => [row.branch, row.requiresSignedCommits]),
          ),
        reads: () => sentShape(f.runtime).map((op) => [op.branch, op.flagged]),
        removeMember: () => db.delete(members).where(eq(members.organizationId, f.accountId)),
      };
    }
    type SettingsFixture = Awaited<ReturnType<typeof settingsFixture>>;
    /** Answer `develop` as unprotected, and `feat/x-y` with `answer`. */
    function serveSecond(f: SettingsFixture, answer: () => Answer) {
      f.runtime.ordinary = (op) =>
        op.type === "branch_rules" && op.branch === "feat/x-y"
          ? answer()
          : { ok: true, value: { requiresSignedCommits: false } };
    }
    const KEPT = { develop: true, "feat/x-y": true };
    const DEFAULT_CLEARED = { develop: false, "feat/x-y": true };

    it.each(["installation", "account"] as const)(
      "clears lifted rules of the default and other saved branches of one remote, with %s access",
      async (authority) => {
        const f = await settingsFixture(authority);
        expect(await f.connection()).toMatchObject({
          ready: false,
          problems: [{ code: "signed_commits_required" }],
        });
        await expect(f.refresh()).resolves.toEqual({ unread: [], stopped: null });
        expect(f.reads()).toEqual([
          ["develop", null],
          ["develop", authority],
          ["feat/x-y", null],
          ["feat/x-y", authority],
        ]);
        expect(f.runtime.sent.every((op) => "expectedRepositoryId" in op)).toBe(true);
        expect(await f.rules()).toEqual({ develop: false, "feat/x-y": false });
        expect(await f.connection()).toMatchObject({ ready: true, problems: [] });
        const [other] = await db
          .select()
          .from(projectBranchRules)
          .where(eq(projectBranchRules.remoteId, f.a.id));
        expect(other?.requiresSignedCommits).toBe(true);
        expect(published).toHaveBeenCalledWith(db, f.projectId);
      },
    );

    it("keeps undecided rules, names their branches and updates the App permission warning", async () => {
      const f = await settingsFixture("installation");
      const installation = vi.spyOn(getForgeTokenMinter(), "getInstallation").mockResolvedValue({
        id: installationIds,
        targetLogin: "org",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        permissions: { contents: "write", metadata: "read" },
      });
      try {
        mint.mockRejectedValue(new GithubAppApiError("installation token", 422));
        await expect(f.refresh()).resolves.toEqual({
          unread: ["develop", "feat/x-y"],
          stopped: null,
        });
      } finally {
        installation.mockRestore();
      }
      expect(f.runtime.sent).toEqual([]);
      expect(await f.rules()).toEqual(KEPT);
      expect(await f.connection()).toMatchObject({
        ready: false,
        warnings: [{ message: GITHUB_APP_ADMINISTRATION_READ_MESSAGE }],
      });
    });

    it.each(["member", "conflict"] as const)(
      "saves nothing from a held read and sends no other once the %s changes",
      async (change) => {
        const f = await settingsFixture("installation");
        f.runtime.ordinary = async () => {
          if (change === "member") await f.removeMember();
          else
            await db
              .update(projectGitRemotes)
              .set({ repositoryConflictRevision: crypto.randomUUID() })
              .where(eq(projectGitRemotes.id, f.b.id));
          return UNKNOWN;
        };
        await expect(f.refresh()).resolves.toEqual({
          unread: [],
          stopped: change === "member" ? "member" : "changed",
        });
        expect(f.reads()).toEqual([["develop", null]]);
        expect(await f.rules()).toEqual(KEPT);
      },
    );

    it("saves a confirmed rule before stopping on the credential rejected beside it", async () => {
      const f = await settingsFixture("account");
      await db
        .update(projectBranchRules)
        .set({ requiresSignedCommits: false })
        .where(eq(projectBranchRules.remoteId, f.b.id));
      f.runtime.ordinary = () => ({
        ok: true,
        value: { requiresSignedCommits: true, credentialRejected: true },
      });
      await expect(f.refresh()).resolves.toEqual({ unread: [], stopped: "access" });
      expect(f.reads()).toEqual([["develop", null]]);
      expect(await f.rules()).toEqual({ develop: true, "feat/x-y": false });
    });

    it("keeps the default cleared when a later read is refused", async () => {
      const f = await settingsFixture("account");
      serveSecond(f, () => REFUSED);
      await expect(f.refresh()).resolves.toEqual({ unread: [], stopped: "access" });
      expect(await f.rules()).toEqual(DEFAULT_CLEARED);
      expect(published).toHaveBeenCalledWith(db, f.projectId);
    });

    it.each(["project", "account"] as const)(
      "keeps the default cleared when %s deletion starts during a later read",
      async (deleted) => {
        const f = await settingsFixture("account");
        serveSecond(f, async () => {
          if (deleted === "project")
            await db
              .update(projects)
              .set({ canvasDeletionStartedAt: new Date() })
              .where(eq(projects.id, f.projectId));
          else
            await db
              .update(accounts)
              .set({ deletionStartedAt: new Date() })
              .where(eq(accounts.id, f.accountId));
          return { ok: true, value: { requiresSignedCommits: false } };
        });
        await expect(f.refresh()).resolves.toEqual({ unread: [], stopped: "changed" });
        expect(await f.rules()).toEqual(DEFAULT_CLEARED);
      },
    );

    it("lists a required rule superseded before it was stored, and reads the next branch", async () => {
      const f = await settingsFixture("account");
      await db
        .update(projectBranchRules)
        .set({ requiresSignedCommits: false })
        .where(eq(projectBranchRules.remoteId, f.b.id));
      f.runtime.ordinary = async (op) => {
        if (op.type === "branch_rules" && op.branch === "develop")
          await db
            .update(projectBranchRules)
            .set({ checkedAt: sql`clock_timestamp()` })
            .where(
              and(
                eq(projectBranchRules.remoteId, f.b.id),
                eq(projectBranchRules.branch, "develop"),
              ),
            );
        return { ok: true, value: { requiresSignedCommits: true } };
      };
      await expect(f.refresh()).resolves.toEqual({ unread: ["develop"], stopped: null });
      expect(await f.rules()).toEqual({ develop: false, "feat/x-y": true });
    });

    it("refuses outsiders, another project's remote and a conflicted remote before any read", async () => {
      const f = await settingsFixture("account");
      const other = await settingsFixture("account");
      const input = { ...f.owner, remoteId: f.b.id };
      await expect(other.caller.projectRemotes.refreshBranchRules(input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        f.caller.projectRemotes.refreshBranchRules({ ...input, remoteId: other.b.id }),
      ).rejects.toBeInstanceOf(TRPCError);
      await expect(
        f.caller.projectRemotes.refreshBranchRules({ ...input, projectId: other.projectId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await db
        .update(projectGitRemotes)
        .set({ repositoryConflictRevision: crypto.randomUUID() })
        .where(eq(projectGitRemotes.id, f.b.id));
      await expect(f.refresh()).rejects.toMatchObject({ code: "CONFLICT" });
      expect([...f.runtime.sent, ...other.runtime.sent]).toEqual([]);
      expect(published).not.toHaveBeenCalled();
      expect(await f.rules()).toEqual(KEPT);
    });

    it("sends no read to a GitHub runtime that cannot report a rejected credential", async () => {
      const f = await settingsFixture("account");
      await f.connect(SETTINGS.filter((name) => name !== "branch-rule-credentials-v1"));
      await expect(f.refresh()).resolves.toEqual({
        unread: ["develop", "feat/x-y"],
        stopped: null,
      });
      expect(f.runtime.sent).toEqual([]);
      expect(await f.rules()).toEqual(KEPT);
    });

    it("keeps an unknown GitLab rule, then stops when the next identity check is refused", async () => {
      const f = await settingsFixture("account", { gitlab: true });
      await f.connect([...OLD, "settings-branch-proof-v1"]);
      f.runtime.ordinary = (op) =>
        op.type === "branch_rules" && op.branch === "develop" ? UNKNOWN : REFUSED;
      await expect(f.refresh()).resolves.toEqual({ unread: ["develop"], stopped: "access" });
      expect(f.reads()).toEqual([
        ["develop", null],
        ["feat/x-y", null],
      ]);
      expect(await f.rules()).toEqual(KEPT);
    });
  });
});
