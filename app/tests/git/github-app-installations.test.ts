import { accountIntegrations, githubAppInstallationReconciles } from "@/server/db/schema";
import { runForgeDueUnit, forgeDueCall } from "@/server/git/forge-retry";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import { FORGE_OPERATION_TYPES } from "../helpers/forge-routing";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "@/server/git/github-app/operation-permissions";
import {
  GITHUB_APP_DEFAULT_EVENTS,
  GITHUB_APP_DEFAULT_PERMISSIONS,
} from "@/server/git/github-app/manifest";
import {
  githubAppEventAvailability,
  missingGithubAppCapabilities,
  githubAppIdentity,
} from "@/server/git/github-app/capabilities";
import { githubAppPublicFields } from "@/server/git/github-app/projection";
import type { GithubAppCapabilities } from "@/server/db/json-types";
import { parseGithubAppInstallation } from "@/server/git/github-app/client";
import { GITLAB_HOST_OPERATION_TYPES } from "@/server/runtime/protocol";
import { githubAppCapabilitiesSchema, githubAppCoverageEntrySchema } from "@/server/db/json-types";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  COVERAGE_TOKEN_PERMISSIONS,
  GithubOperationFailedError,
  GithubUserTokenRejectedError,
  getGithubInstallation,
  listInstallationRepositories,
  listUserInstallationIds,
  normalizeCoverage,
} from "@/server/git/github-app/installations";
import { createFakeGithubApp, type FakeGithubPermissions } from "../helpers/fake-github-app";
import {
  createFakeGithubProvider,
  FAKE_GITHUB_SHA,
  FAKE_GITHUB_HOOK_EVENTS,
} from "../helpers/fake-github-provider";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { sealTestSecret, seedAccount } from "../helpers/secrets";
import { providerOperationSchema, type ProviderOperation } from "@/server/runtime/protocol";
import { wireCommandId } from "@/server/runtime/command-id";
import {
  FAKE_GITHUB_ROUTED_EVENTS,
  FAKE_GITLAB_ROUTED_EVENTS,
  githubWebhookPayload,
  gitlabWebhookPayload,
  signGithubWebhook,
  signGitlabWebhook,
} from "../helpers/fake-forge-webhooks";

async function verifyGitHubSignature(body: string, secret: string, signature: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    "HMAC",
    key,
    Buffer.from(signature.slice(7), "hex"),
    new TextEncoder().encode(body),
  );
}

describe("GitHub App installation REST", () => {
  // https://docs.github.com/en/rest/apps/apps#get-an-installation-for-the-authenticated-app
  it("retains the installation permissions needed to diagnose branch-protection access", () => {
    expect(
      parseGithubAppInstallation({
        id: 42,
        account: { login: "acme", type: "Organization" },
        repository_selection: "all",
        permissions: { metadata: "read", administration: "read" },
      }),
    ).toMatchObject({
      permissions: { metadata: "read", administration: "read" },
    });
  });
  it("finds an installation on page 3 of /user/installations", async () => {
    const github = createFakeGithubApp();
    github.setPageSize(2);
    for (const id of [1, 2, 3, 4, 5]) github.install(id);
    github.userTokens.set("gho_user", [1, 2, 3, 4, 5]);
    const ids = await listUserInstallationIds("gho_user", github.deps);
    expect([...ids].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(
      github.requests
        .filter((r) => r.path === "/user/installations")
        .map((r) => r.search.get("page")),
    ).toEqual([null, "2", "3"]);
  });

  it("raises GithubUserTokenRejectedError on a 401 for the user token", async () => {
    const github = createFakeGithubApp();
    await expect(listUserInstallationIds("gho_revoked", github.deps)).rejects.toBeInstanceOf(
      GithubUserTokenRejectedError,
    );
  });

  it("stores all 250 repositories and mints with exactly the metadata-only permission map", async () => {
    const github = createFakeGithubApp();
    github.install(9, {
      repos: Array.from({ length: 250 }, (_, index) => ({
        id: index + 1,
        fullName: `acme/repo-${String(index + 1).padStart(3, "0")}`,
      })),
    });
    const coverage = await listInstallationRepositories(9, github.deps);
    expect(coverage).toHaveLength(250);
    expect(coverage[0]).toEqual({ repoId: "1", fullName: "acme/repo-001", key: "acme/repo-001" });
    expect(github.mintBodies).toEqual([
      { installationId: 9, body: { permissions: { metadata: "read" } } },
    ]);
    expect(COVERAGE_TOKEN_PERMISSIONS).toEqual({ metadata: "read" });
  });

  it("fails the operation at the total deadline without returning a partial list", async () => {
    const github = createFakeGithubApp();
    github.setPageSize(1);
    github.install(9, {
      repos: [
        { id: 1, fullName: "acme/a" },
        { id: 2, fullName: "acme/b" },
      ],
    });
    const controller = new AbortController();
    github.setIntercept((request) => {
      if (request.search.get("page") === "2") controller.abort();
      return undefined;
    });
    const error = await listInstallationRepositories(9, {
      ...github.deps,
      signal: controller.signal,
    }).catch((failure: Error) => failure);
    expect(error).toBeInstanceOf(GithubOperationFailedError);
    expect((error as GithubOperationFailedError).reason).toBe("deadline");
  });

  it("fails at the total deadline while the coverage token mint is still pending", async () => {
    const github = createFakeGithubApp();
    github.install(9, { repos: [{ id: 1, fullName: "acme/a" }] });
    const controller = new AbortController();
    let release: () => void = () => undefined;
    const held = new Promise<undefined>((resolve) => {
      release = () => {
        resolve(undefined);
      };
    });
    github.setIntercept((request) => {
      if (!request.path.endsWith("/access_tokens")) return undefined;
      controller.abort();
      return held;
    });
    try {
      const error = await listInstallationRepositories(9, {
        ...github.deps,
        signal: controller.signal,
      }).catch((failure: Error) => failure);
      expect(error).toBeInstanceOf(GithubOperationFailedError);
      expect((error as GithubOperationFailedError).reason).toBe("deadline");
    } finally {
      release();
    }
  });

  it("returns null for a deleted installation and keeps tokens out of errors", async () => {
    const github = createFakeGithubApp();
    expect(await getGithubInstallation(77, github.deps)).toBeNull();
    github.install(78, { repos: [{ id: 1, fullName: "acme/a" }] });
    github.setIntercept((request) =>
      request.path === "/installation/repositories"
        ? new Response("{}", { status: 500 })
        : undefined,
    );
    const failure = listInstallationRepositories(78, github.deps);
    await expect(failure).rejects.toThrow(/^GitHub installation repositories failed: http 500$/);
    await expect(failure).rejects.not.toThrow(/ghs_/);
  });

  it("refuses a next link on another origin", async () => {
    const github = createFakeGithubApp();
    github.userTokens.set("gho_user", [1]);
    github.install(1);
    github.setIntercept((request) =>
      request.path === "/user/installations"
        ? new Response(JSON.stringify({ installations: [{ id: 1 }] }), {
            status: 200,
            headers: { link: '<https://evil.test/user/installations?page=2>; rel="next"' },
          })
        : undefined,
    );
    await expect(listUserInstallationIds("gho_user", github.deps)).rejects.toMatchObject({
      reason: "invalid_response",
    });
  });
});

describe("installation coverage keys", () => {
  it("keeps provider names and derives a strict lowercase lookup key", () => {
    const [entry] = normalizeCoverage([{ repoId: "17", fullName: "Acme/Platform" }]);
    expect(entry).toEqual({ repoId: "17", fullName: "Acme/Platform", key: "acme/platform" });
    expect(githubAppCoverageEntrySchema.parse(entry)).toEqual(entry);
    expect(
      githubAppCoverageEntrySchema.safeParse({ repoId: "17", fullName: "Acme/Platform" }).success,
    ).toBe(false);
    expect(githubAppCoverageEntrySchema.safeParse({ ...entry, secret: "token" }).success).toBe(
      false,
    );
  });
});

const PAT_PROOF_OP = {
  type: "verifyGitPatRepository",
  expectedRepositoryId: "7",
} as const satisfies ProviderOperation;

const OPERATION_CASES: {
  op: ProviderOperation;
  permissions: FakeGithubPermissions;
  endpoints: string[];
}[] = [
  {
    op: { type: "resolveUser", login: "reviewer" },
    permissions: { metadata: "read" },
    endpoints: ["GET /users/reviewer"],
  },
  {
    op: { type: "checkUserPushAccess", userId: "17", login: "reviewer" },
    permissions: { metadata: "read" },
    endpoints: ["GET /collaborators/reviewer/permission"],
  },
  {
    op: {
      type: "request_reviewers",
      expectedRepositoryId: "7",
      number: 1,
      userId: "17",
      login: "reviewer",
    },
    permissions: { pull_requests: "write" },
    endpoints: [
      "GET /pulls/1",
      "GET /user",
      "GET /pulls/1/reviews",
      "GET /users/reviewer",
      "POST /pulls/1/requested_reviewers",
    ],
  },
  {
    op: { type: "branch_rules", branch: "main" },
    permissions: { metadata: "read" },
    endpoints: ["GET /rules/branches/main", "GET /branches/main/protection/required_signatures"],
  },
  { op: { type: "probe" }, permissions: { metadata: "read" }, endpoints: ["GET "] },
  {
    op: { type: "getCollaboratorPermission", userId: "1", login: "alice" },
    permissions: { metadata: "read" },
    endpoints: ["GET /collaborators/alice/permission"],
  },
  {
    op: { type: "validateCredentials", defaultBranch: "main" },
    permissions: { contents: "read" },
    endpoints: ["GET ", "GET /branches/main", "GET /user"],
  },
  {
    op: { type: "checkBranch", branch: "main" },
    permissions: { contents: "read" },
    endpoints: ["GET /branches/main"],
  },
  {
    op: { type: "pushBranch", branchName: "new", baseShaOrRef: "main" },
    permissions: { contents: "write" },
    endpoints: ["GET /git/ref/heads/main", "POST /git/refs"],
  },
  {
    op: { type: "registerWebhook", webhookUrl: "https://unc.test/hook", secret: "secret" },
    permissions: { repository_hooks: "write" },
    endpoints: ["POST /hooks"],
  },
  {
    op: {
      type: "updateWebhookEvents",
      webhookId: "1",
      webhookUrl: "https://unc.test/hook",
      secret: "stored-secret",
    },
    permissions: { repository_hooks: "write" },
    endpoints: ["PATCH /hooks/1"],
  },
  {
    op: { type: "deleteWebhook", webhookId: "1" },
    permissions: { repository_hooks: "write" },
    endpoints: ["DELETE /hooks/1"],
  },
  {
    op: { type: "listRepoFiles", ref: "main" },
    permissions: { contents: "read" },
    endpoints: ["GET /git/ref/heads/main", `GET /git/trees/${FAKE_GITHUB_SHA}`],
  },
  {
    op: {
      type: "findPullRequests",
      expectedRepositoryId: "7",
      headBranch: "feature/test",
      baseBranch: "main",
    },
    permissions: { pull_requests: "read" },
    endpoints: ["GET /pulls"],
  },
  {
    op: {
      type: "createPullRequest",
      expectedRepositoryId: "7",
      headBranch: "feature/test",
      baseBranch: "main",
      title: "New PR",
    },
    permissions: { pull_requests: "write", contents: "read" },
    endpoints: ["POST /pulls"],
  },
  {
    op: { type: "updatePullRequest", expectedRepositoryId: "7", number: 1, title: "Updated" },
    permissions: { pull_requests: "write" },
    endpoints: ["PATCH /pulls/1"],
  },
  {
    op: { type: "getPullRequest", number: 1, expectedRepositoryId: "7" },
    permissions: { pull_requests: "read" },
    endpoints: ["GET /pulls/1"],
  },
  {
    op: {
      type: "mergePullRequest",
      number: 1,
      expectedHeadSha: FAKE_GITHUB_SHA,
      expectedBaseBranch: "main",
    },
    permissions: { pull_requests: "read", contents: "write" },
    endpoints: ["GET /pulls/1", "PUT /pulls/1/merge"],
  },
  { op: { type: "listOpenMergeRequests", targetBranch: "main" }, permissions: {}, endpoints: [] },
  {
    op: { type: "readCommitChecks", expectedRepositoryId: "7", sha: FAKE_GITHUB_SHA },
    permissions: { checks: "read" },
    endpoints: [`GET /commits/${FAKE_GITHUB_SHA}/check-runs`],
  },
  {
    op: { type: "listCiJobArtifacts", id: "201", expectedRepositoryId: "7" },
    permissions: { checks: "read", actions: "read" },
    endpoints: ["GET /check-runs/201", "GET /actions/runs/301/artifacts"],
  },
  {
    op: {
      type: "uploadCiArtifacts",
      id: "201",
      expectedRepositoryId: "7",
      scope: "run:301",
      artifactIds: ["501"],
      uploadUrl: "https://control.example/api/ci-artifact-upload/a?token=t",
      filename: "ci-artifacts-run-301.zip",
      maxBytes: 1024,
    },
    permissions: { actions: "read" },
    endpoints: ["GET /actions/artifacts/501", "GET /actions/artifacts/501/zip"],
  },
  {
    op: { type: "readFailedJobDetails", id: "201", expectedRepositoryId: "7" },
    permissions: { checks: "read", actions: "read" },
    endpoints: [
      "GET /check-runs/201/annotations",
      "GET /check-runs/201",
      "GET /actions/jobs/401/logs",
    ],
  },
];

// These exercise the command-level fake independently of production permission selection.
describe("fake GitHub ProviderOp backend", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    await seedAccount(db, { id: "fake-github-account", slug: "fake-github-account" });
  });
  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("reuses nested installation admissions only for the reached operations", async () => {
    await db.insert(accountIntegrations).values({
      id: "budget-installation",
      accountId: "fake-github-account",
      provider: "github_app",
      externalId: "424242",
      displayName: "Budget",
      coverage: [],
      config: {
        targetLogin: "acme",
        targetType: "Organization",
        repositorySelection: "all",
        boundByUserId: null,
        suspendedAt: null,
        coverageSyncedAt: null,
      },
    });
    await db.insert(githubAppInstallationReconciles).values({ installationId: "424242" });
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    try {
      const run = async () => {
        await forgeDueCall(() => Promise.resolve(true), undefined, undefined, "getInstallation");
        return { next: null };
      };
      await counter.run(
        {
          key: JSON.stringify([
            "fake-github-account",
            "github",
            "integration:budget-installation",
            "github_app_installation:getInstallation",
            "app:budget-installation",
          ]),
          lease: JSON.stringify(["unclaimed", "", [0, 0]]),
        },
        () =>
          runForgeDueUnit(db, "github_app_installation_reconciles", "424242", async () => {
            await runForgeDueUnit(db, "github_app_installation_reconciles", "424242", run);
            return run();
          }),
      );
      expect(counter.counts()).toMatchObject({ statements: 1, reads: 1, writes: 0, locks: 0 });
    } finally {
      restore();
    }
  });

  function fixture() {
    let now = Date.now();
    const github = createFakeGithubApp({ now: () => now });
    github.install(42, {
      repos: [
        { id: 7, fullName: "acme/api" },
        { id: 8, fullName: "acme/other" },
      ],
    });
    const backend = createFakeGithubProvider({ github, db, accountId: "fake-github-account" });
    const repo = backend.seedRepository(7, "acme/api");
    backend.seedRepository(8, "acme/other");
    backend.users.set("reviewer", "17");
    repo.collaborators.set("reviewer", { id: "17", permission: "write" });
    repo.branches.set("feature/test", FAKE_GITHUB_SHA);
    repo.hooks.set("1", {
      url: "https://unc.test/hook",
      secret: "hook-secret",
      events: ["custom"],
    });
    repo.pullRequests.set(1, {
      id: "501",
      number: 1,
      state: "open",
      webUrl: "https://github.com/acme/api/pull/1",
      mergeable: true,
      targetBranch: "main",
      headBranch: "feature/test",
      headSha: FAKE_GITHUB_SHA,
      mergeCommitSha: null,
      mergedAt: null,
      title: "PR",
      body: "description",
      author: "alice",
    });
    repo.ciArtifacts.set("201", {
      scope: "run:301",
      artifacts: [{ id: "501", name: "report", sizeBytes: 10, expired: false }],
      totalCount: 1,
      truncated: false,
    });
    repo.jobDetails.set("201", {
      annotations: [{ path: "index.ts", line: 1, message: "failed" }],
      logText: "failed test",
      actionsJobId: 401,
    });
    const command = async (
      op: ProviderOperation,
      permissions: FakeGithubPermissions,
      repoUrl = "https://github.com/acme/api",
    ) => {
      const minted = await github.minter.mintInstallationToken(42, {
        repositoryIds: [7],
        permissions,
      });
      const { envelope } = await sealTestSecret(db, "fake-github-account", minted.token);
      return {
        type: "ProviderOp" as const,
        provider: "github" as const,
        authScheme: "github_token" as const,
        repoUrl,
        token: envelope,
        deadlineMs: 20_000,
        op,
      };
    };
    return {
      github,
      backend,
      repo,
      command,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  const pinnedStart = {
    type: "checkStartBranch",
    expectedRepositoryId: "7",
    branch: "main",
  } as const;
  it("requires a dedicated fixture for pinned Start instead of using a legacy App operation", async () => {
    const f = fixture();
    expect(GITHUB_APP_OPERATION_PERMISSIONS[pinnedStart.type]).toBeNull();
    f.backend.registerPat("ghp_fake", [7]);
    const { envelope } = await sealTestSecret(db, "fake-github-account", "ghp_fake");
    await expect(
      f.backend.execute({
        type: "ProviderOp",
        provider: "github",
        authScheme: "github_token",
        repoUrl: "https://github.com/acme/api",
        token: envelope,
        deadlineMs: 20000,
        op: pinnedStart,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { message: "Pinned Start requires an explicit runtime result fixture" },
    });
  });

  it("enumerates implemented legacy GitHub operations; receipt-bearing ops use the injected forge client", () => {
    const covered = [
      ...OPERATION_CASES.map((entry) => entry.op.type),
      PAT_PROOF_OP.type,
      pinnedStart.type,
    ];
    expect(covered.sort()).toEqual(
      providerOperationSchema.options
        .filter(
          (schema) =>
            !FORGE_OPERATION_TYPES.some((type) => type === schema.shape.type.value) &&
            schema.shape.type.value !== "getMemberAccessLevel" &&
            schema.shape.type.value !== "findWebhookRegistration" &&
            !GITLAB_HOST_OPERATION_TYPES.some((type) => type === schema.shape.type.value),
        )
        .map((schema) => schema.shape.type.value)
        .sort(),
    );
  });

  it("returns an unverified PAT proof without using an installation token", async () => {
    const f = fixture();
    expect(GITHUB_APP_OPERATION_PERMISSIONS[PAT_PROOF_OP.type]).toBeNull();
    f.backend.registerPat("ghp_fake", [7]);
    const { envelope } = await sealTestSecret(db, "fake-github-account", "ghp_fake");
    const result = await f.backend.execute({
      type: "ProviderOp",
      provider: "github",
      authScheme: "github_token",
      repoUrl: "https://github.com/acme/api",
      token: envelope,
      deadlineMs: 20_000,
      op: PAT_PROOF_OP,
    });
    expect(result).toEqual({ ok: true, value: { denied: "unverified" } });
    expect(f.backend.calls).toEqual([]);
    expect(f.github.mintBodies).toEqual([]);
  });

  it("resolves canonical users at the host root and reports missing identities", async () => {
    const f = fixture();
    const command = await f.command(
      { type: "resolveUser", login: "ReViewer" },
      { metadata: "read" },
    );
    expect(await f.backend.execute(command)).toEqual({
      ok: true,
      value: { userId: "17", login: "reviewer" },
    });
    expect(f.backend.calls.at(-1)?.path).toBe("/users/ReViewer");
    expect(
      await f.backend.execute({ ...command, op: { type: "resolveUser", login: "missing" } }),
    ).toMatchObject({ ok: false, error: { class: "not_found", httpStatus: 404 } });
  });

  it.each(OPERATION_CASES)(
    "checks the sealed credential and endpoint sequence for $op.type",
    async ({ op, permissions, endpoints }) => {
      const f = fixture();
      const command = await f.command(op, permissions);
      const order: string[] = [];
      f.backend.setBeforeRequest(() => {
        order.push("endpoint");
      });
      const send = f.backend.commandMock();
      const ack = await send(
        "fake-runtime",
        command,
        undefined,
        undefined,
        wireCommandId("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
        () => {
          order.push("before");
          return Promise.resolve();
        },
        (dispatch) => {
          order.push("fence");
          dispatch();
          order.push("commit");
          return Promise.resolve();
        },
      );
      expect(ack).toMatchObject({
        accepted: true,
        commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        result: { ok: true },
      });
      expect(order.slice(0, 3)).toEqual(["before", "fence", "commit"]);
      expect(f.backend.calls.map((call) => `${call.method} ${call.path}`)).toEqual(
        endpoints.map((path) =>
          path.includes(" /user")
            ? path
            : path.endsWith(" ")
              ? `${path}/repos/acme/api`
              : path.replace(" /", " /repos/acme/api/"),
        ),
      );
      expect(
        f.backend.calls
          .filter(
            (call) =>
              call.path !== "/user" &&
              !(
                op.type === "branch_rules" && call.path.endsWith("/protection/required_signatures")
              ),
          )
          .every((call) => call.status === 200),
      ).toBe(true);
      expect([...f.github.mintedTokens.values()][0]).toMatchObject({
        repositoryIds: [7],
        permissions: { ...permissions, metadata: "read" },
      });
    },
  );

  it.each(
    OPERATION_CASES.filter(({ permissions }) =>
      Object.keys(permissions).some((key) => key !== "metadata"),
    ),
  )("rejects insufficient endpoint permissions for $op.type", async ({ op }) => {
    const f = fixture();
    expect(await f.backend.execute(await f.command(op, { metadata: "read" }))).toMatchObject({
      ok: false,
      error: { class: "forbidden", httpStatus: 403 },
    });
    expect(f.backend.calls.at(-1)?.status).toBe(403);
  });

  it.each([
    { kind: "issue", scope: "issue", ok: true },
    { kind: "pr", scope: "pr", ok: true },
    { kind: "pr", scope: "issue", ok: false },
  ] as const)(
    "reads a $kind conversation with the $scope readConversation scope (ok: $ok)",
    async ({ kind, scope, ok }) => {
      const f = fixture();
      const result = await f.backend.execute(
        await f.command(
          { type: "readConversation", expectedRepositoryId: "7", target: { kind, number: 1 } },
          GITHUB_APP_OPERATION_PERMISSIONS.readConversation[scope],
        ),
      );
      expect(result).toMatchObject(
        ok ? { ok: true } : { ok: false, error: { class: "forbidden", httpStatus: 403 } },
      );
      expect(f.backend.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
        "GET /repos/acme/api/issues/1/comments",
      ]);
    },
  );

  it("reads commit CI without pull-request permission when no PR witness is requested", async () => {
    const f = fixture();
    const result = await f.backend.execute(
      await f.command(
        {
          type: "readCommitChecks",
          expectedRepositoryId: "7",
          sha: FAKE_GITHUB_SHA,
        },
        { checks: "read" },
      ),
    );
    expect(result.ok).toBe(true);
    expect(f.backend.calls.some((call) => call.status === 403)).toBe(false);
    expect(f.backend.calls.some((call) => call.path.includes("/pulls/"))).toBe(false);
  });

  it.each(
    OPERATION_CASES.flatMap((entry) =>
      Object.keys(entry.permissions)
        .filter((permission) => permission !== "metadata")
        .map((permission) => ({ ...entry, missing: permission })),
    ),
  )("checks $op.type when only $missing is missing", async ({ op, permissions, missing }) => {
    const f = fixture();
    const narrowed: FakeGithubPermissions = Object.fromEntries(
      Object.entries(permissions).filter(([permission]) => permission !== missing),
    );
    const result = await f.backend.execute(await f.command(op, narrowed));
    expect(f.backend.calls.some((call) => call.status === 403 && missing in call.required)).toBe(
      true,
    );
    // Actions logs are optional; Rust retains annotations when log access fails.
    expect(result.ok).toBe(op.type === "readFailedJobDetails" && missing === "actions");
  });

  it.each(
    OPERATION_CASES.filter(({ permissions }) => Object.values(permissions).includes("write")),
  )("refuses read-only credentials for the $op.type mutation", async ({ op, permissions }) => {
    const f = fixture();
    const readOnly: Record<string, "read" | "write"> = {};
    for (const permission of Object.keys(permissions)) readOnly[permission] = "read";
    expect(await f.backend.execute(await f.command(op, readOnly))).toMatchObject({
      ok: false,
      error: { class: op.type === "mergePullRequest" ? "merge_refused" : "forbidden" },
    });
  });

  it.each([
    ["write", "17", true],
    ["admin", "17", true],
    ["maintain", "17", true],
    ["read", "17", false],
    ["triage", "17", false],
    ["write", "99", false],
    [null, "17", false],
  ] as const)(
    "checks collaborator permission %s and immutable identity %s",
    async (permission, id, allowed) => {
      const f = fixture();
      if (permission) f.repo.collaborators.set("reviewer", { id, permission });
      else f.repo.collaborators.delete("reviewer");
      expect(
        await f.backend.execute(
          await f.command(
            { type: "checkUserPushAccess", userId: "17", login: "reviewer" },
            { metadata: "read" },
          ),
        ),
      ).toEqual({ ok: true, value: { allowed } });
    },
  );

  it("treats a collaborator 404 as denied and preserves other endpoint failures", async () => {
    const f = fixture();
    const op = { type: "checkUserPushAccess" as const, userId: "17", login: "reviewer" };
    for (const status of [404, 403, 500]) {
      f.backend.failNext("GET", "/repos/acme/api/collaborators/reviewer/permission", status);
      const result = await f.backend.execute(await f.command(op, { metadata: "read" }));
      expect(result).toMatchObject(
        status === 404
          ? { ok: true, value: { allowed: false } }
          : { ok: false, error: { httpStatus: status } },
      );
    }
  });

  it.each(["author", "closed", "requested", "reviewed", "renamed"] as const)(
    "does not request a reviewer for %s",
    async (reason) => {
      const f = fixture();
      const pr = f.repo.pullRequests.get(1);
      if (!pr) throw new Error("Missing seeded pull request");
      if (reason === "author") pr.authorId = "17";
      if (reason === "closed") pr.state = "closed";
      if (reason === "requested") f.repo.requestedReviewers.set(1, new Set(["17"]));
      if (reason === "reviewed") f.repo.reviews.set(1, [...Array<string>(100).fill("other"), "17"]);
      if (reason === "renamed") f.backend.users.set("reviewer", "99");
      expect(
        await f.backend.execute(
          await f.command(
            {
              type: "request_reviewers",
              expectedRepositoryId: "7",
              number: 1,
              userId: "17",
              login: "reviewer",
            },
            { pull_requests: "write" },
          ),
        ),
      ).toEqual({ ok: true, value: null });
      expect(f.backend.calls.some((call) => call.method === "POST")).toBe(false);
      if (reason === "reviewed")
        expect(
          f.backend.calls
            .filter((call) => call.path.endsWith("/reviews"))
            .map((call) => call.query.page),
        ).toEqual(["1", "2"]);
    },
  );

  it("skips a PAT owner's self-review and deduplicates a successful App request", async () => {
    const f = fixture();
    f.backend.registerPat("reviewer-token", [7], "reviewer", "17");
    const { envelope } = await sealTestSecret(db, "fake-github-account", "reviewer-token");
    const command = await f.command(
      {
        type: "request_reviewers",
        expectedRepositoryId: "7",
        number: 1,
        userId: "17",
        login: "reviewer",
      },
      { pull_requests: "write" },
    );
    expect(await f.backend.execute({ ...command, token: envelope })).toEqual({
      ok: true,
      value: null,
    });
    expect(f.backend.calls.map((call) => call.path)).toEqual(["/repos/acme/api/pulls/1", "/user"]);
    f.backend.calls.length = 0;
    for (let n = 0; n < 2; n++)
      expect(await f.backend.execute(command)).toEqual({ ok: true, value: null });
    expect(f.backend.calls.filter((call) => call.method === "POST")).toMatchObject([
      {
        path: "/repos/acme/api/pulls/1/requested_reviewers",
        body: { reviewers: ["reviewer"] },
        required: { pull_requests: "write" },
      },
    ]);
  });

  it("reads CI with PR/checks read and no Actions permission", async () => {
    const f = fixture();
    expect(
      await f.backend.execute(
        await f.command(
          { type: "readCommitChecks", expectedRepositoryId: "7", sha: FAKE_GITHUB_SHA },
          { pull_requests: "read", checks: "read" },
        ),
      ),
    ).toMatchObject({ ok: true });
    expect(f.backend.calls.some((call) => call.path.includes("/actions/"))).toBe(false);
    const command = await f.command(
      { type: "readFailedJobDetails", id: "201", expectedRepositoryId: "7" },
      { checks: "read" },
    );
    expect(await f.backend.execute(command)).toEqual({
      ok: true,
      value: { annotations: [{ path: "index.ts", line: 1, message: "failed" }] },
    });
    expect(f.backend.calls.at(-1)).toMatchObject({ status: 403, required: { actions: "read" } });
  });

  it("enforces expiry, repository scope, installation state and origin/account binding", async () => {
    const f = fixture();
    f.github.setTokenLifetimeMs(1000);
    const command = await f.command({ type: "checkBranch", branch: "main" }, { contents: "read" });
    expect(
      await f.backend.execute({ ...command, repoUrl: "https://github.com/acme/other" }),
    ).toMatchObject({ ok: false, error: { class: "not_found" } });
    await expect(
      f.backend.execute({ ...command, repoUrl: "https://gitlab.test/acme/api" }),
    ).rejects.toThrow("origin mismatch");
    const otherBackend = createFakeGithubProvider({
      github: f.github,
      db,
      accountId: "missing-account",
    });
    otherBackend.seedRepository(7, "acme/api");
    await expect(otherBackend.execute(command)).rejects.toThrow();
    f.advance(1000);
    expect(await f.backend.execute(command)).toMatchObject({
      ok: false,
      error: { class: "unauthorized" },
    });
    const fresh = await f.command(command.op, { contents: "read" });
    expect(await f.backend.execute(fresh)).toMatchObject({ ok: true });
    const installation = f.github.installations.get(42);
    if (!installation) throw new Error("fake installation missing");
    installation.suspendedAt = new Date().toISOString();
    expect(await f.backend.execute(fresh)).toMatchObject({
      ok: false,
      error: { class: "forbidden" },
    });
    f.github.installations.delete(42);
    expect(await f.backend.execute(fresh)).toMatchObject({
      ok: false,
      error: { class: "forbidden" },
    });
  });

  it("records real mint scope and expiry and refuses an uncovered repository", async () => {
    const f = fixture();
    f.github.setTokenLifetimeMs(123_000);
    const before = Date.now();
    const minted = await f.github.minter.mintInstallationToken(42, {
      repositoryIds: [7],
      permissions: { pull_requests: "write" },
    });
    expect(minted.repositoryIds).toEqual([7]);
    expect(minted.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 122_000);
    expect(f.github.mintBodies).toEqual([
      {
        installationId: 42,
        body: { repository_ids: [7], permissions: { pull_requests: "write" } },
      },
    ]);
    await expect(
      f.github.minter.mintInstallationToken(42, { repositoryIds: [999] }),
    ).rejects.toThrow();
    expect(f.github.mintedTokens.size).toBe(1);
  });

  it("retains hook secret on update, creates bot PR/comments, and uses PAT for hook cleanup", async () => {
    const f = fixture();
    const create = await f.command(
      {
        type: "createPullRequest",
        expectedRepositoryId: "7",
        headBranch: "feature/test",
        baseBranch: "main",
        title: "Bot PR",
      },
      { pull_requests: "write", contents: "read" },
    );
    expect(await f.backend.execute(create)).toMatchObject({ ok: true, value: { number: 2 } });
    expect(f.repo.pullRequests.get(2)?.author).toBe("unc-test[bot]");
    expect(
      await f.backend.execute(
        await f.command(
          {
            type: "postComment",
            expectedRepositoryId: "7",
            target: { kind: "pr", number: 2 },
            body: "reply",
          },
          { pull_requests: "write" },
        ),
      ),
    ).toMatchObject({ ok: true });
    expect(f.repo.comments).toEqual([
      { id: 1, prNumber: 2, body: "reply", author: "unc-test[bot]" },
    ]);
    f.backend.registerPat("ghp_fake", [7]);
    const { envelope } = await sealTestSecret(db, "fake-github-account", "ghp_fake");
    expect(
      await f.backend.execute({
        ...create,
        token: envelope,
        op: {
          type: "updateWebhookEvents",
          webhookId: "1",
          webhookUrl: "https://different.test",
          secret: "stored-secret",
        },
      }),
    ).toMatchObject({ ok: true });
    expect(f.repo.hooks.get("1")).toMatchObject({
      secret: "hook-secret",
      url: "https://unc.test/hook",
      events: ["custom", ...FAKE_GITHUB_HOOK_EVENTS],
    });
    f.backend.failNext("DELETE", "/repos/acme/api/hooks/1", 503);
    const deletion = {
      ...create,
      token: envelope,
      op: { type: "deleteWebhook" as const, webhookId: "1" },
    };
    expect(await f.backend.execute(deletion)).toMatchObject({
      ok: false,
      error: { class: "transient" },
    });
    expect(f.repo.hooks.has("1")).toBe(true);
    expect(await f.backend.execute(deletion)).toMatchObject({ ok: true });
    expect(f.repo.hooks.has("1")).toBe(false);
    expect(
      await f.backend.execute({
        ...deletion,
        op: { type: "registerWebhook", webhookUrl: "https://unc.test/new", secret: "new-secret" },
      }),
    ).toMatchObject({ ok: true, value: { id: "2" } });
  });

  it("retains delete 404 evidence and maps HTTP/transport failures", async () => {
    const f = fixture();
    f.backend.registerPat("ghp_cleanup", [7]);
    const template = await f.command({ type: "deleteWebhook", webhookId: "missing" }, {});
    const { envelope } = await sealTestSecret(db, "fake-github-account", "ghp_cleanup");
    const command = { ...template, token: envelope };
    expect(await f.backend.execute(command)).toEqual({ ok: true, value: { notFound: true } });
    const existing = { ...command, op: { type: "deleteWebhook" as const, webhookId: "1" } };
    f.backend.failNext("DELETE", "/repos/acme/api/hooks/1", 404);
    expect(await f.backend.execute(existing)).toEqual({ ok: true, value: { notFound: true } });
    for (const [status, classification] of [
      [401, "unauthorized"],
      [403, "forbidden"],
      [429, "rate_limited"],
      [503, "transient"],
    ] as const) {
      f.backend.failNext("DELETE", "/repos/acme/api/hooks/1", status);
      expect(await f.backend.execute(existing)).toMatchObject({
        ok: false,
        error: { class: classification, httpStatus: status },
      });
    }
    f.backend.failTransportNext("DELETE", "/repos/acme/api/hooks/1");
    expect(await f.backend.execute(existing)).toEqual({
      ok: false,
      error: { class: "ambiguous", message: "Fake GitHub transport failed" },
    });
    f.backend.failTransportNext("GET", "/repos/acme/api/pulls/1");
    expect(
      await f.backend.execute({
        ...command,
        op: { type: "getPullRequest", number: 1, expectedRepositoryId: "7" },
      }),
    ).toMatchObject({ ok: false, error: { class: "transient" } });
  });

  it("refuses before producing remote effects when a send fence rejects", async () => {
    const f = fixture();
    const command = await f.command(
      {
        type: "postComment",
        expectedRepositoryId: "7",
        target: { kind: "pr", number: 1 },
        body: "forbidden",
      },
      { pull_requests: "write" },
    );
    await expect(
      f.backend.commandMock()(
        "fake-runtime",
        command,
        undefined,
        undefined,
        undefined,
        undefined,
        () => Promise.reject(new Error("grant revoked")),
      ),
    ).rejects.toThrow("grant revoked");
    expect(f.backend.calls).toEqual([]);
    expect(f.repo.comments).toEqual([]);
  });
});

describe("forge webhook fixture signing", () => {
  it.each(FAKE_GITHUB_ROUTED_EVENTS)(
    "signs both route copies of %s with stable identity and independent delivery ids",
    async (event) => {
      const payload = githubWebhookPayload(event);
      const app = signGithubWebhook({ event, payload });
      const project = signGithubWebhook({
        event,
        payload,
        projectId: "project",
        secret: "project-secret",
      });
      expect(await app.request().text()).toBe(await project.request().text());
      expect(app.payloadHash).toBe(project.payloadHash);
      expect(app.deliveryId).not.toBe(project.deliveryId);
      expect(await verifyGitHubSignature(app.body, "webhook-secret", app.signature)).toBe(true);
      expect(await verifyGitHubSignature(project.body, "project-secret", project.signature)).toBe(
        true,
      );
      expect(
        await verifyGitHubSignature(project.body + " ", "project-secret", project.signature),
      ).toBe(false);
      expect(project.request().url).toBe("https://unc.test/api/webhooks/project");
    },
  );
  it("builds queued, running, failed and cleared check payloads", () => {
    expect(githubWebhookPayload("check_run", { action: "created" })).toMatchObject({
      check_run: { status: "queued", conclusion: null },
    });
    expect(githubWebhookPayload("workflow_job", { action: "in_progress" })).toMatchObject({
      workflow_job: { status: "in_progress", conclusion: null },
    });
    expect(githubWebhookPayload("check_run", { conclusion: "failure" })).toMatchObject({
      check_run: { status: "completed", conclusion: "failure" },
    });
    expect(githubWebhookPayload("check_run", { conclusion: "cancelled" })).toMatchObject({
      check_run: { conclusion: "cancelled" },
    });
    expect(gitlabWebhookPayload("Pipeline Hook", { status: "failed" })).toMatchObject({
      object_attributes: { status: "failed" },
      builds: [{ status: "failed" }],
    });
    expect(gitlabWebhookPayload("Job Hook", { status: "running" })).toMatchObject({
      build_status: "running",
    });
  });

  it.each(["synchronize", "closed", "reopened"])("builds complete PR transition %s", (action) => {
    expect(githubWebhookPayload("pull_request", { action })).toMatchObject({
      action,
      repository: { id: 7 },
      pull_request: { id: 501, number: 1, head: { sha: FAKE_GITHUB_SHA } },
    });
  });
  it.each(FAKE_GITLAB_ROUTED_EVENTS)(
    "authenticates per-project %s without a GitHub signature",
    async (event) => {
      const payload = gitlabWebhookPayload(event);
      const signed = signGitlabWebhook({
        event,
        payload,
        projectId: "project",
        secret: "gitlab-secret",
      });
      expect(signed.headers.get("x-gitlab-event")).toBe(event);
      expect(signed.headers.get("x-gitlab-token")).toBe("gitlab-secret");
      expect(signed.headers.has("x-hub-signature-256")).toBe(false);
      expect(signed.headers.get("x-gitlab-event-uuid")).toBe(signed.deliveryId);
      expect(await signed.request().json()).toEqual(payload);
    },
  );
});

describe("unrestricted installation token reuse", () => {
  it("lists current installation repositories with a reused unrestricted token", async () => {
    const github = createFakeGithubApp();
    github.install(42, { repos: [{ id: 7, fullName: "Acme/First" }] });
    expect(await listInstallationRepositories(42, github.deps)).toHaveLength(1);
    const installation = github.installations.get(42);
    if (!installation) throw new Error("Installation missing");
    installation.repos.push({ id: 9, fullName: "Acme/Second" });
    expect(
      (await listInstallationRepositories(42, github.deps)).map((repo) => repo.repoId),
    ).toEqual(["7", "9"]);
    expect(github.mintBodies).toHaveLength(1);
  });
});

describe("forge least-privilege and event diagnostics", () => {
  it("reads issue conversations with issues read and PR conversations with pull_requests read", () => {
    expect(GITHUB_APP_OPERATION_PERMISSIONS.readConversation).toEqual({
      issue: { issues: "read", metadata: "read" },
      pr: { pull_requests: "read", metadata: "read" },
    });
  });
  it("creates pull requests with contents read while other PR writes keep pull_requests write only", () => {
    expect(GITHUB_APP_OPERATION_PERMISSIONS.createPullRequest).toEqual({
      pull_requests: "write",
      contents: "read",
      metadata: "read",
    });
    for (const op of ["updatePullRequest", "request_reviewers"] as const)
      expect(GITHUB_APP_OPERATION_PERMISSIONS[op]).toEqual({
        pull_requests: "write",
        metadata: "read",
      });
  });
  it.each([
    "getCommentTarget",
    "postComment",
    "updateComment",
    "deleteComment",
    "addReaction",
    "removeReaction",
    "findCommentByMarker",
  ] as const)("scopes %s to exactly the target kind", (op) => {
    const level = op === "getCommentTarget" || op === "findCommentByMarker" ? "read" : "write";
    expect(GITHUB_APP_OPERATION_PERMISSIONS[op]).toEqual({
      issue: { issues: level, metadata: "read" },
      pr: { pull_requests: level, metadata: "read" },
    });
    expect(GITHUB_APP_OPERATION_PERMISSIONS[op].pr).not.toHaveProperty("issues");
    expect(GITHUB_APP_OPERATION_PERMISSIONS[op].issue).not.toHaveProperty("pull_requests");
  });
  it("uses metadata-only identity reads and read-only head/tag discovery", () => {
    expect(GITHUB_APP_OPERATION_PERMISSIONS.getPostingIdentity).toEqual({ metadata: "read" });
    expect(GITHUB_APP_OPERATION_PERMISSIONS.getPullRequestTarget).toEqual({
      pull_requests: "read",
      metadata: "read",
    });
    expect(GITHUB_APP_OPERATION_PERMISSIONS.listOpenPullRequestsByHead).toEqual({
      pull_requests: "read",
      metadata: "read",
    });
    expect(GITHUB_APP_OPERATION_PERMISSIONS.resolveTagCommit).toEqual({
      contents: "read",
      metadata: "read",
    });
  });
  function capabilities(): GithubAppCapabilities {
    return {
      events: [...GITHUB_APP_DEFAULT_EVENTS],
      permissions: { ...GITHUB_APP_DEFAULT_PERMISSIONS },
      appPermissions: { emails: "read" },
      checkedAt: new Date().toISOString(),
    };
  }
  function config(value: GithubAppCapabilities) {
    return {
      config: {
        targetLogin: "acme",
        targetType: "Organization" as const,
        repositorySelection: "all" as const,
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: null,
        capabilities: value,
      },
    };
  }
  it("separates App user-email permissions from installation grant levels", () => {
    const value = capabilities();
    expect(missingGithubAppCapabilities(value)).toEqual({ events: [], permissions: [] });
    value.appPermissions = {};
    value.permissions = { ...value.permissions, emails: "write", issues: "read" };
    value.events = ["push"];
    const missing = missingGithubAppCapabilities(value);
    expect(missing.permissions).toEqual(["emails:read", "issues:write"]);
    expect(missing.events).toEqual([...missing.events].sort());
  });
  it("projects the snapshot's App identity so the client can link its permissions page", () => {
    const app = githubAppIdentity({
      id: 1,
      slug: "unc-app",
      name: "unc",
      html_url: "https://github.com/apps/unc-app",
      owner: { login: "acme", type: "Organization" },
      permissions: {},
      events: [],
    });
    expect(app).toEqual({ slug: "unc-app", ownerLogin: "acme", ownerType: "Organization" });
    const value = { ...capabilities(), events: ["push"], app };
    expect(githubAppCapabilitiesSchema.parse(value)).toEqual(value);
    const fields = githubAppPublicFields({ ...config(value), externalId: "42", coverage: null });
    expect(fields).toMatchObject({
      appSlug: "unc-app",
      appOwnerLogin: "acme",
      appOwnerType: "Organization",
    });
    expect(fields?.missingCapabilities?.events.length).toBeGreaterThan(0);
    // Older snapshots carry no identity and still parse; unknown stays null.
    const legacy = githubAppPublicFields({
      ...config(capabilities()),
      externalId: "42",
      coverage: null,
    });
    expect(legacy).toMatchObject({ appSlug: null, appOwnerLogin: null, appOwnerType: null });
    expect(githubAppIdentity(null)).toBeNull();
    expect(
      githubAppIdentity({
        id: 1,
        slug: "unc-app",
        name: "unc",
        html_url: "https://github.com/apps/unc-app",
        owner: null,
        permissions: {},
        events: [],
      }),
    ).toBeNull();
  });
  it("distinguishes missing event, missing grant, unknown/stale metadata and healthy availability", () => {
    const value = capabilities();
    expect(githubAppEventAvailability(config(value), "issues").state).toBe("available");
    expect(githubAppEventAvailability(config({ ...value, events: [] }), "issues")).toMatchObject({
      state: "unavailable",
      reasonCode: "github_app_event_missing",
    });
    expect(
      githubAppEventAvailability(config({ ...value, permissions: { issues: "read" } }), "issues"),
    ).toMatchObject({ state: "unavailable", reasonCode: "github_app_permission_missing" });
    for (const change of [
      { events: null },
      { permissions: null },
      { checkedAt: new Date(Date.now() - 86400001).toISOString() },
      { checkedAt: new Date(Date.now() + 100000).toISOString() },
    ])
      expect(githubAppEventAvailability(config({ ...value, ...change }), "issues").state).toBe(
        "unknown",
      );
    expect(githubAppEventAvailability({ config: null }, "issues").state).toBe("unknown");
  });
});
