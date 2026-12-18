import { sql } from "drizzle-orm";
import * as providerModule from "@/server/git/provider";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { useFakeContentionClock, LOCK_TIMEOUT_POLICY_ATTEMPTS } from "../helpers/contention-clock";
import { sealTestSecret } from "../helpers/secrets";
/**
 * Tests for `project.checkBranchExists` — the tRPC endpoint backing custom
 * base-branch validation in the task-setup UI (and startTask's server-side
 * guard). The git-layer `checkBranchExists()` itself is unit-tested in
 * tests/git/check-branch-exists.test.ts; here we cover the router's own
 * wiring: ownership enforcement and GitProviderError → BAD_REQUEST mapping
 * (via the shared `rethrowListFilesError`, mirroring `listRepoFiles`).
 * The scoped branch-policy cases run through the real provider wrapper and
 * credential resolution, answering from the GitHub branch-policy corpus the
 * runtime adapter is proven against.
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
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { createTRPCClient, httpLink } from "@trpc/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { QueryClient } from "@tanstack/react-query";
import superjson from "superjson";
import { repositoryAccessKey, repositoryAccessLedger } from "@/lib/repository-access-ledger";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { GitProviderError } from "@/server/git/errors";
import {
  accountIntegrationProjects,
  accountIntegrations,
  projects,
  projectBranchRules,
  tasks,
} from "@/server/db/schema";
import { insertProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import { CONNECTION_CHANGED_MESSAGE } from "@/server/git/coverage-changed-error";
import {
  GithubAppApiError,
  type InstallationToken,
  type InstallationTokenOptions,
} from "@/server/git/github-app/client";
import { signedCommitsBaseMessage } from "@/lib/connection-label";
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

vi.mock("@/server/git/validate-project-credentials", async () => {
  const actual = await vi.importActual<typeof import("@/server/git/validate-project-credentials")>(
    "@/server/git/validate-project-credentials",
  );
  return {
    ...actual,
    checkBranchExists: vi.fn(),
  };
});

import { checkBranchExists } from "@/server/git/validate-project-credentials";

beforeEach(() => {
  vi.mocked(checkBranchExists).mockReset();
});

describe("project.checkBranchExists", () => {
  it.each(["branch", "files"] as const)(
    "retries raw and relayed unsent contention for %s, maps exhaustion to CONFLICT",
    async (operation) => {
      const { db, pglite } = await createTestDatabase();
      const clock = useFakeContentionClock();
      let restoreProvider: (() => void) | undefined;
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
        const project = await caller.project.createForAccount({
          accountId: organizationId,
          slug: `contention-${operation}`,
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        });
        if (!project) throw new Error("project not created");
        const check = operation === "branch" ? vi.mocked(checkBranchExists) : vi.fn();
        if (operation === "files") {
          const provider = vi
            .spyOn(providerModule, "createGitProviderForProject")
            .mockResolvedValue({ listFiles: check } as never);
          restoreProvider = () => {
            provider.mockRestore();
          };
        }
        const invoke = (ref: string) =>
          operation === "branch"
            ? caller.project.checkBranchExists({ projectId: project.id, branch: ref })
            : caller.project.listRepoFiles({ projectId: project.id, ref });
        const proof = new UnsentDispatchContentionError("provider dispatch fence", "55P03");
        const result = operation === "branch" ? { exists: true } : { files: ["README.md"] };
        check
          .mockRejectedValueOnce(Object.assign(new Error("lock timeout"), { code: "55P03" }))
          .mockRejectedValueOnce(proof)
          .mockResolvedValue(result);
        await expect(invoke("eventual")).resolves.toEqual(result);
        expect(check).toHaveBeenCalledTimes(3);
        check.mockClear().mockRejectedValue(proof);
        await expect(invoke("busy")).rejects.toMatchObject({
          code: "CONFLICT",
          message: "busy, try again",
        });
        expect(check).toHaveBeenCalledTimes(LOCK_TIMEOUT_POLICY_ATTEMPTS);
      } finally {
        restoreProvider?.();
        clock.restore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("returns {exists:true} when the branch check resolves true", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "cbe1@example.com",
        password: "password12345",
        handle: "cbe1",
        organizationHandle: "cbe1-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const gitToken = await sealTestSecret(db, organizationId, "tok");
      const project = await caller.project.createForAccount({
        accountId: organizationId,
        slug: "cbe-p1",
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github",
        gitToken,
      });
      if (!project) throw new Error("project not created");

      vi.mocked(checkBranchExists).mockResolvedValue({ exists: true });

      const result = await caller.project.checkBranchExists({
        projectId: project.id,
        branch: "feature-base",
      });
      expect(result).toEqual({ exists: true });
      expect(checkBranchExists).toHaveBeenCalledWith(
        { projectId: project.id, actor: { userId }, branch: "feature-base" },
        db,
      );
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

      const project = await caller.project.createForAccount({
        accountId: organizationId,
        slug: "cbe-p2",
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github",
        gitToken: await sealTestSecret(db, organizationId, "tok"),
      });
      if (!project) throw new Error("project not created");

      vi.mocked(checkBranchExists).mockResolvedValue({ exists: false });

      const result = await caller.project.checkBranchExists({
        projectId: project.id,
        branch: "no-such-branch",
      });
      expect(result).toEqual({ exists: false });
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

      const project = await caller.project.createForAccount({
        accountId: organizationId,
        slug: "cbe-p3",
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github",
        gitToken: await sealTestSecret(db, organizationId, "tok"),
      });
      if (!project) throw new Error("project not created");

      vi.mocked(checkBranchExists).mockRejectedValue(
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
      const project = await callerOwner.project.createForAccount({
        accountId: organizationId,
        slug: "cbe-p4",
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github",
        gitToken: await sealTestSecret(db, organizationId, "tok"),
      });
      if (!project) throw new Error("project not created");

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
      expect(checkBranchExists).not.toHaveBeenCalled();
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
async function scopedFixture(db: TestDb, authority: Authority, opts: { gitlab?: true } = {}) {
  const handle = `scoped-${ulid().slice(-10).toLowerCase()}`;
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
    repoUrl: "https://github.com/org/a",
    defaultBranch: "main",
    gitProvider: "github",
  });
  const host = opts.gitlab ? "https://gitlab.com" : "https://github.com";
  const forgeRepoId = authority === "installation" ? "18" : "29";
  const [a, b] = await db.transaction(async (tx) => [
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
    commandId: `test:scoped:${taskId}`,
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

  const read = async (
    policyEvidence?: "missing" | "recheck",
    branch = "feat/x-y",
    draft?: { deliverable: "code"; remoteId: string; baseBranch: string },
  ) => {
    const { cardChangeSeq } = await caller.task.repositorySetup({ projectId, taskId });
    return caller.project.checkBranchExists({
      projectId,
      branch,
      scope: {
        taskId,
        expectedCardChangeSeq: cardChangeSeq,
        remoteId: b.id,
        ...(draft ? { draft } : {}),
      },
      ...(policyEvidence ? { policyEvidence } : {}),
    });
  };
  return {
    accountId,
    projectId,
    userId,
    taskId,
    a,
    b,
    forgeRepoId,
    ctx,
    caller,
    runtime,
    serve,
    read,
    connect,
    runtimeId,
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

describe("project.checkBranchExists scoped branch policy", () => {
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

  const MISSING = {
    exists: false,
    requiresSignedCommits: null,
    signingRuleObserved: false,
  } as const;
  const rulesMint = { metadata: "read", administration: "read" };
  const checkMint = { contents: "read", metadata: "read" };
  const mintedPermissions = () => mint.mock.calls.map(([, options]) => options?.permissions);

  it.each(["installation", "account"] as const)(
    "reads a missing branch's policy for a %s remote only when asked, after the ordinary reads",
    async (authority) => {
      const f = await scopedFixture(db, authority);
      const id = f.forgeRepoId;
      const ordinary = { type: "branch_rules", branch: "feat/x-y", expectedRepositoryId: id };
      const check = { type: "checkBranch", branch: "feat/x-y", expectedRepositoryId: id };
      // A reopened saved missing base, no consent: the ordinary reads only.
      await expect(f.read()).resolves.toEqual({
        ...MISSING,
        remoteId: f.b.id,
        baseBranch: "feat/x-y",
      });
      expect(sentShape(f.runtime)).toEqual([{ ...ordinary, flagged: null }, check]);
      expect(mintedPermissions()).toEqual(
        authority === "installation" ? [rulesMint, checkMint] : [],
      );

      for (const name of ["no_rules", "unrelated_literal_signing"]) {
        f.serve(name);
        f.runtime.sent = [];
        mint.mockClear();
        await expect(f.read("missing"), name).resolves.toEqual({
          exists: false,
          remoteId: f.b.id,
          baseBranch: "feat/x-y",
          requiresSignedCommits: false,
          signingRuleObserved: true,
        });
        expect(sentShape(f.runtime), name).toEqual([
          { ...ordinary, flagged: null },
          check,
          { ...ordinary, flagged: authority },
        ]);
        expect(mintedPermissions(), name).toEqual(
          authority === "installation" ? [rulesMint, checkMint, rulesMint] : [],
        );
      }
    },
  );

  it.each(["installation", "account"] as const)(
    "refuses a missing branch a signing rule would cover, for a %s remote",
    async (authority) => {
      const f = await scopedFixture(db, authority);
      const signing = { code: "BAD_REQUEST", message: signedCommitsBaseMessage("feat/x-y") };
      f.serve("applicable_literal_signing");
      await expect(f.read("missing")).rejects.toMatchObject(signing);
      expect(sentShape(f.runtime).map((op) => op.type)).toEqual([
        "branch_rules",
        "checkBranch",
        "branch_rules",
      ]);

      // A ruleset answers in the ordinary read: nothing more is sent.
      f.serve("ruleset_signing");
      f.runtime.sent = [];
      await expect(f.read("missing")).rejects.toMatchObject(signing);
      expect(sentShape(f.runtime)).toEqual([
        {
          type: "branch_rules",
          branch: "feat/x-y",
          expectedRepositoryId: f.forgeRepoId,
          flagged: null,
        },
      ]);

      // A signing rule retained for the exact branch wins over an undecided read.
      f.serve("no_rules");
      f.runtime.sent = [];
      await db.insert(projectBranchRules).values({
        projectId: f.projectId,
        remoteId: f.b.id,
        repoUrl: sql`(select repo_url from project_git_remotes where id=${f.b.id})`,
        gitProvider: sql`(select git_provider from project_git_remotes where id=${f.b.id})`,
        branch: "feat/x-y",
        requiresSignedCommits: true,
        checkedAt: new Date(),
      });
      await expect(f.read("missing")).rejects.toMatchObject(signing);
      await expect(f.read()).rejects.toMatchObject(signing);
      expect(sentShape(f.runtime).map((op) => op.type)).toEqual(["branch_rules", "branch_rules"]);
    },
  );

  it.each(["installation", "account"] as const)(
    "answers an undecided policy for a %s remote as not observed, with no error",
    async (authority) => {
      const f = await scopedFixture(db, authority);
      const token = AUTHORITY_TOKEN[authority];
      const undecided = { ...MISSING, remoteId: f.b.id, baseBranch: "feat/x-y" };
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
        await expect(f.read("missing"), name).resolves.toEqual(undecided);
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
        await expect(f.read("missing"), refused).resolves.toEqual(undecided);
      }

      // A held flagged reply that ends in a deadline error.
      f.serve("no_rules");
      const held = Promise.withResolvers<ProviderOpResult>();
      const dispatched = Promise.withResolvers<undefined>();
      f.runtime.flagged = () => {
        dispatched.resolve(undefined);
        return held.promise;
      };
      const pending = f.read("missing");
      await dispatched.promise;
      held.resolve(corpusAnswer("held_ruleset", authority, token));
      await expect(pending).resolves.toEqual(undecided);

      // Selected capable, but the socket that takes the flagged command is older.
      f.serve("no_rules");
      f.runtime.refuseFlagged = true;
      f.runtime.sent = [];
      vi.mocked(sendRuntimeCommand).mockClear();
      await expect(f.read("missing")).resolves.toEqual(undecided);
      // The flagged command reached the send path; the older socket refused it.
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(3);
      expect(f.runtime.sent.map((op) => op.type)).toEqual(["branch_rules", "checkBranch"]);
      f.runtime.refuseFlagged = false;

      // Only an older runtime: no flagged command at all.
      await f.connect(OLD);
      f.runtime.sent = [];
      await expect(f.read("missing")).resolves.toEqual(undecided);
      expect(f.runtime.sent.map((op) => op.type)).toEqual(["branch_rules", "checkBranch"]);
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
          mint.mockImplementation((_id, options) =>
            options?.permissions && "administration" in options.permissions
              ? Promise.reject(new GithubAppApiError("installation token", 422))
              : Promise.resolve(installationToken(options)),
          );
          f.runtime.sent = [];
          mint.mockClear();
          await expect(f.read("missing")).resolves.toEqual(undecided);
          expect(f.runtime.sent.map((op) => op.type)).toEqual(["checkBranch"]);
          expect(mintedPermissions()).toEqual([rulesMint, checkMint, rulesMint]);
        } finally {
          installation.mockRestore();
        }
      }
    },
  );

  it.each(["installation", "account"] as const)(
    "refuses consented evidence for a %s remote that lost coverage, names another repository, or rejects the credential",
    async (authority) => {
      const f = await scopedFixture(db, authority);
      const token = AUTHORITY_TOKEN[authority];
      const { cardChangeSeq } = await f.caller.task.repositorySetup({
        projectId: f.projectId,
        taskId: f.taskId,
      });
      await f.caller.task.update({
        projectId: f.projectId,
        taskId: f.taskId,
        expectedCardChangeSeq: cardChangeSeq,
        goalBaseProvision: { remoteId: f.b.id, branch: "feat/x-y", sourceRef: "develop" },
      });
      expect(
        (await f.caller.task.repositorySetup({ projectId: f.projectId, taskId: f.taskId }))
          .baseProvision,
      ).toMatchObject({ branch: "feat/x-y", sourceRef: "develop" });

      // The covering credential is removed while the existence check is out.
      const [integration] = await db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.accountId, f.accountId));
      if (!integration) throw new Error("Expected B's credential");
      f.runtime.check = async () => {
        await db
          .update(accountIntegrations)
          .set({ coverage: [] })
          .where(eq(accountIntegrations.id, integration.id));
        return { ok: true, value: { exists: false } };
      };
      await expect(f.read("missing")).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: CONNECTION_CHANGED_MESSAGE,
      });
      expect(f.runtime.sent.map((op) => op.type)).toEqual(["branch_rules", "checkBranch"]);

      // Coverage restored: the same read decides.
      await db
        .update(accountIntegrations)
        .set({ coverage: integration.coverage })
        .where(eq(accountIntegrations.id, integration.id));
      f.serve("no_rules");
      await expect(f.read("missing")).resolves.toEqual({
        exists: false,
        remoteId: f.b.id,
        baseBranch: "feat/x-y",
        requiresSignedCommits: false,
        signingRuleObserved: true,
      });

      f.serve("inventory_other_repository");
      f.runtime.ordinary = () => corpusAnswer("no_rules", null, token);
      await expect(f.read("missing")).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "GitHub check the branch failed (repository_identity_mismatch)",
      });

      f.serve("credential_rejected");
      f.runtime.ordinary = () => corpusAnswer("no_rules", null, token);
      await expect(f.read("missing")).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "GitHub check the branch failed (unauthorized)",
      });
    },
  );

  it("sends no third command for a typed branch that exists", async () => {
    const f = await scopedFixture(db, "installation");
    await db.update(tasks).set({ baseBranch: "develop" }).where(eq(tasks.id, f.taskId));
    f.runtime.check = () => ({ ok: true, value: { exists: true } });
    await expect(f.read("missing", "develop")).resolves.toEqual({
      exists: true,
      remoteId: f.b.id,
      baseBranch: "develop",
      requiresSignedCommits: null,
      signingRuleObserved: false,
    });
    expect(sentShape(f.runtime)).toEqual([
      { type: "branch_rules", branch: "develop", expectedRepositoryId: "18", flagged: null },
      { type: "checkBranch", branch: "develop", expectedRepositoryId: "18" },
    ]);
  });

  it("ignores the policy request for a draft, an observed rule, and GitLab", async () => {
    const f = await scopedFixture(db, "installation");
    const draft = { deliverable: "code" as const, remoteId: f.b.id, baseBranch: "feat/x-y" };
    await expect(f.read("missing", "feat/x-y", draft)).resolves.toEqual({
      ...MISSING,
      remoteId: f.b.id,
      baseBranch: "feat/x-y",
    });
    f.runtime.ordinary = () => ({ ok: true, value: { requiresSignedCommits: false } });
    await expect(f.read("missing")).resolves.toEqual({
      exists: false,
      remoteId: f.b.id,
      baseBranch: "feat/x-y",
      requiresSignedCommits: false,
      signingRuleObserved: true,
    });
    expect(f.runtime.sent.map((op) => op.type)).toEqual([
      "branch_rules",
      "checkBranch",
      "branch_rules",
      "checkBranch",
    ]);

    const gitlab = await scopedFixture(db, "account", { gitlab: true });
    gitlab.runtime.ordinary = () => ({ ok: true, value: { requiresSignedCommits: null } });
    await expect(gitlab.read("missing")).resolves.toEqual({
      ...MISSING,
      remoteId: gitlab.b.id,
      baseBranch: "feat/x-y",
    });
    expect(gitlab.runtime.sent.map((op) => op.type)).toEqual(["branch_rules", "checkBranch"]);
  });

  it("delivers a mixed rules refusal and veto through HTTP even with readable contents", async () => {
    const f = await scopedFixture(db, "installation");
    const client = createTRPCClient<typeof appRouter>({
      links: [
        httpLink({
          url: "http://test.local/trpc",
          transformer: superjson,
          fetch: (url, init) =>
            fetchRequestHandler({
              endpoint: "/trpc",
              req: new Request(url, init),
              router: appRouter,
              createContext: () => f.ctx,
            }),
        }),
      ],
    });
    const { projectId, taskId } = f;
    const { cardChangeSeq } = await f.caller.task.repositorySetup({ projectId, taskId });
    const pair = { remoteId: f.b.id, baseBranch: "feat/x-y" };
    const input = {
      projectId,
      branch: pair.baseBranch,
      scope: { taskId, expectedCardChangeSeq: cardChangeSeq, remoteId: f.b.id },
    };
    const cache = new QueryClient();
    const ledger = repositoryAccessLedger(cache);
    const key = repositoryAccessKey(projectId, taskId, pair);
    const read = (release = Promise.resolve()) =>
      cache.query({
        retry: false,
        queryKey: [["project", "checkBranchExists"], { input, type: "query" }],
        queryFn: async () => {
          await release;
          return client.project.checkBranchExists.query(input);
        },
      });
    f.runtime.check = () => ({ ok: true, value: { exists: true } });
    f.runtime.ordinary = () => ({
      ok: true,
      value: { requiresSignedCommits: null, credentialRejected: true },
    });
    await expect(f.read("recheck")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(f.runtime.sent.map((op) => op.type)).toEqual(["checkBranch", "branch_rules"]);
    f.runtime.ordinary = () => ({
      ok: true,
      value: { requiresSignedCommits: true, credentialRejected: true },
    });
    const release = Promise.withResolvers<undefined>();
    const mixed = read(release.promise);
    const tree = { projectId, ref: pair.baseBranch, scope: input.scope };
    await expect(
      cache.query({
        retry: false,
        queryKey: [["project", "listRepoFiles"], { input: tree, type: "query" }],
        queryFn: () =>
          Promise.reject(Object.assign(new Error("Denied"), { data: { code: "FORBIDDEN" } })),
      }),
    ).rejects.toThrow("Denied");
    expect(ledger.pair(key).state).toBe("denied");
    release.resolve(undefined);
    await expect(mixed).rejects.toMatchObject({
      data: { code: "BAD_REQUEST", signingVeto: true },
    });
    expect(ledger.pair(key).state).toBe("denied");
    expect(ledger.verdict(key).signing).toBe("veto");
    f.runtime.ordinary = () => ({ ok: true, value: { requiresSignedCommits: null } });
    await expect(read()).resolves.toMatchObject({ exists: true });
    expect(ledger.pair(key).state).toBe("granted");
    expect(ledger.verdict(key).signing).toBe("veto");
    f.runtime.ordinary = () => ({ ok: true, value: { requiresSignedCommits: false } });
    await read();
    expect(ledger.verdict(key).signing).toBe("clear");
    cache.clear();
  });

  it("keeps the unscoped check as it is: a rules refusal is no verdict and no error", async () => {
    const f = await scopedFixture(db, "installation");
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
    for (const policyEvidence of [undefined, "missing"] as const) {
      const reply = await f.caller.project.checkBranchExists({
        projectId: f.projectId,
        branch: "feat/x-y",
        ...(policyEvidence ? { policyEvidence } : {}),
      });
      expect(reply).toStrictEqual({
        exists: false,
        remoteId: f.b.id,
        baseBranch: "feat/x-y",
        requiresSignedCommits: null,
      });
    }
    expect(f.runtime.sent.map((op) => op.type)).toEqual([
      "branch_rules",
      "checkBranch",
      "branch_rules",
      "checkBranch",
    ]);
  });

  it("keeps a positive unscoped verdict alongside a credential rejection", async () => {
    const f = await scopedFixture(db, "installation");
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

  it("decides an ordinary scoped check from the exact branch's rule", async () => {
    const f = await scopedFixture(db, "installation");
    const pair = (branch: string) =>
      db.update(tasks).set({ baseBranch: branch }).where(eq(tasks.id, f.taskId));
    const REFUSED = {
      code: "BAD_REQUEST",
      message: "GitHub returned HTTP 401 for check the branch (unauthorized)",
    };
    const deadline = (): ProviderOpResult => ({
      ok: false,
      error: { class: "deadline", message: "Provider operation deadline exceeded" },
    });
    await db.insert(projectBranchRules).values({
      projectId: f.projectId,
      remoteId: f.b.id,
      repoUrl: sql`(select repo_url from project_git_remotes where id=${f.b.id})`,
      gitProvider: sql`(select git_provider from project_git_remotes where id=${f.b.id})`,
      branch: "main",
      requiresSignedCommits: true,
      checkedAt: new Date(),
    });

    // B/main stored signed, the lookup timing out: the stored rule refuses.
    await pair("main");
    f.runtime.ordinary = deadline;
    await expect(f.read(undefined, "main")).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: signedCommitsBaseMessage("main"),
    });
    // A refused lookup is an error, not a verdict.
    f.runtime.ordinary = () => ({
      ok: false,
      error: { class: "unauthorized", message: "Bad credentials", httpStatus: 401 },
    });
    await expect(f.read(undefined, "main")).rejects.toMatchObject(REFUSED);
    // A credential refusal earns one fresh attempt; existence is never checked.
    expect(f.runtime.sent.map((op) => op.type)).toEqual([
      "branch_rules",
      "branch_rules",
      "branch_rules",
    ]);

    // B/topic is decided by its own rule, never by main's.
    await pair("topic");
    f.runtime.ordinary = () => ({ ok: true, value: { requiresSignedCommits: false } });
    f.runtime.check = () => ({ ok: true, value: { exists: true } });
    await expect(f.read(undefined, "topic")).resolves.toEqual({
      exists: true,
      remoteId: f.b.id,
      baseBranch: "topic",
      requiresSignedCommits: false,
      signingRuleObserved: true,
    });
    for (const exists of [true, false]) {
      f.runtime.ordinary = deadline;
      f.runtime.check = () => ({ ok: true, value: { exists } });
      await expect(f.read(undefined, "topic")).resolves.toEqual({
        exists,
        remoteId: f.b.id,
        baseBranch: "topic",
        requiresSignedCommits: null,
        signingRuleObserved: false,
      });
    }

    // Two overlapping healthy checks, released in reverse: each gets its own
    // verdict and neither writes a rule.
    const overlap = async (answers: [ProviderOpResult, ProviderOpResult]) => {
      const held = [
        Promise.withResolvers<ProviderOpResult>(),
        Promise.withResolvers<ProviderOpResult>(),
      ];
      const arrived = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
      let next = 0;
      f.runtime.ordinary = () => {
        const index = next++;
        // A refused first read's fresh attempt answers as the first did.
        if (index > 1) return answers[0];
        must(arrived[index], "arrival").resolve(undefined);
        return must(held[index], "held read").promise;
      };
      f.runtime.check = () => ({ ok: true, value: { exists: true } });
      const first = f.read(undefined, "topic");
      await must(arrived[0], "first").promise;
      const second = f.read(undefined, "topic");
      await must(arrived[1], "second").promise;
      must(held[1], "second").resolve(answers[1]);
      const secondSettled = await second.then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
      must(held[0], "first").resolve(answers[0]);
      const firstSettled = await first.then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
      return [firstSettled, secondSettled] as const;
    };
    const verdict = (requiresSignedCommits: boolean | null) => ({
      value: {
        exists: true,
        remoteId: f.b.id,
        baseBranch: "topic",
        requiresSignedCommits,
        signingRuleObserved: requiresSignedCommits !== null,
      },
    });
    expect(
      await overlap([
        { ok: true, value: { requiresSignedCommits: false } },
        { ok: true, value: { requiresSignedCommits: null } },
      ]),
    ).toEqual([verdict(false), verdict(null)]);
    const [refused, healthy] = await overlap([
      { ok: false, error: { class: "unauthorized", message: "Bad credentials", httpStatus: 401 } },
      { ok: true, value: { requiresSignedCommits: false } },
    ]);
    expect(refused).toMatchObject({ error: REFUSED });
    expect(healthy).toEqual(verdict(false));
    expect(
      await db
        .select({ branch: projectBranchRules.branch })
        .from(projectBranchRules)
        .where(eq(projectBranchRules.remoteId, f.b.id)),
    ).toEqual([{ branch: "main" }]);
  });
});
