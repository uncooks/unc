import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  mcpOAuthRefreshResultSchema,
  rewrapAccountSecretsCommandSchema,
  rewrapAccountSecretsResultSchema,
  runtimeStoreReportSchema,
  commandAckSchema,
  fetchRepoResultSchema,
  providerOperationSchema,
  providerOpErrorSchema,
  providerOpResultSchemas,
  providerOperationCapability,
  REPOSITORY_BOUND_BRANCHES_CAPABILITY,
  REPOSITORY_EDITOR_READS_CAPABILITY,
  REPOSITORY_BOUND_HOOKS_CAPABILITY,
  HOOK_CALLBACK_MISMATCH,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_SIGNAL_EXECUTION_IDENTITY,
  RUNTIME_SIGNAL_PROJECTION_STREAM,
  runtimeCommandBodySchema,
  gitPushStatusResultSchema,
  runtimeSignalSchema,
  type ProviderOperation,
  type ProviderOperationType,
  type ProviderOpResult,
} from "@/server/runtime/protocol";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "@/server/git/github-app/operation-permissions";
import { spawnAgentCommand, CommandAckRejectedError } from "@/server/runtime/commands";

const sha = "a".repeat(40);
const pr = {
  id: "provider-pr-1",
  number: 1,
  state: "open",
  webUrl: "https://github.com/o/r/pull/1",
  mergeable: null,
  targetBranch: "main",
  headBranch: "topic",
  headSha: sha,
  mergeCommitSha: null,
  mergedAt: null,
} as const;
const target = { kind: "pr", number: 1 } as const;
const receipt = {
  commentId: "19",
  url: "https://github.com/o/r/pull/1#issuecomment-19",
  authorId: "42",
};
const forgeItem = {
  targetKind: "pr" as const,
  number: 1,
  title: "Read me",
  state: "open" as const,
  author: { id: "42", login: "author", bot: false },
  labels: [],
  updatedAt: "2026-11-05T00:00:00Z",
  url: pr.webUrl,
};
const readForgeItem = {
  item: {
    ...forgeItem,
    confidential: false,
    body: "Description",
    createdAt: forgeItem.updatedAt,
  },
  conversation: [],
  truncated: false,
};
const samples = {
  listForgeItems: [
    { type: "listForgeItems", expectedRepositoryId: "7", targetKind: "pr", state: "open" },
    { items: [forgeItem] },
  ],
  readForgeItem: [
    {
      type: "readForgeItem",
      expectedRepositoryId: "7",
      targetKind: "pr",
      number: 1,
      includeConversation: true,
      allowConfidential: false,
    },
    readForgeItem,
  ],
  resolveUser: [
    { type: "resolveUser", login: "dependabot[bot]" },
    { userId: "42", login: "dependabot[bot]" },
  ],
  readConversation: [
    { type: "readConversation", expectedRepositoryId: "7", target },
    {
      messages: [
        {
          id: "19",
          authorId: "42",
          authorName: "person",
          body: "Comment",
          createdAt: "2026-11-05T00:00:00Z",
          url: null,
          isBot: false,
        },
      ],
      truncated: false,
    },
  ],
  getPostingIdentity: [
    { type: "getPostingIdentity", expectedRepositoryId: "7", appSlug: "unc-forge" },
    { authorId: "42", login: "unc-forge[bot]" },
  ],
  getCommentTarget: [
    { type: "getCommentTarget", expectedRepositoryId: "7", target },
    { exists: true, confidential: false, state: "open", locked: false },
  ],
  postComment: [
    { type: "postComment", expectedRepositoryId: "7", target, body: "Comment" },
    receipt,
  ],
  updateComment: [
    { type: "updateComment", expectedRepositoryId: "7", target, commentId: "19", body: "Updated" },
    receipt,
  ],
  deleteComment: [
    { type: "deleteComment", expectedRepositoryId: "7", target, commentId: "19" },
    { status: "deleted" },
  ],
  addReaction: [
    {
      type: "addReaction",
      expectedRepositoryId: "7",
      target,
      commentId: "19",
      reaction: "+1",
      authorId: "42",
    },
    { reactionId: "23" },
  ],
  removeReaction: [
    {
      type: "removeReaction",
      expectedRepositoryId: "7",
      target,
      commentId: "19",
      reactionId: "23",
    },
    { status: "alreadyAbsent" },
  ],
  findCommentByMarker: [
    {
      type: "findCommentByMarker",
      expectedRepositoryId: "7",
      target,
      marker: "<!-- unc:outbox:123 -->",
      authorId: "42",
    },
    { status: "found", comment: receipt },
  ],
  resolveTagCommit: [
    { type: "resolveTagCommit", expectedRepositoryId: "7", tag: "v1.0" },
    { sha, annotated: true },
  ],
  listOpenPullRequestsByHead: [
    { type: "listOpenPullRequestsByHead", expectedRepositoryId: "7", headBranch: "topic" },
    {
      pullRequests: [{ number: 1, headSha: sha, headRepository: { id: "8", fullPath: "o/r" } }],
      truncated: false,
    },
  ],
  getPullRequestTarget: [
    { type: "getPullRequestTarget", expectedRepositoryId: "7", number: 1 },
    { ...pr, headRepository: { id: "8", fullPath: "o/r" } },
  ],
  checkUserPushAccess: [
    { type: "checkUserPushAccess", userId: "42", login: "actor" },
    { allowed: true },
  ],
  request_reviewers: [
    {
      type: "request_reviewers",
      expectedRepositoryId: "7",
      number: 1,
      userId: "42",
      login: "actor",
    },
    null,
  ],
  probe: [{ type: "probe" }, { gitProvider: "github", defaultBranch: "main" }],
  validateCredentials: [
    { type: "validateCredentials", defaultBranch: "main" },
    { login: null, email: null },
  ],
  verifyGitPatRepository: [
    { type: "verifyGitPatRepository", expectedRepositoryId: "7" },
    {
      gitProvider: "github",
      repoId: "7",
      repoUrl: "https://github.com/o/r",
      owner: { userId: "42", login: "octocat", email: null },
      expiresAt: null,
      membershipExpiresAt: null,
    },
  ],
  checkBranch: [{ type: "checkBranch", branch: "main" }, { exists: true }],
  checkStartBranch: [
    { type: "checkStartBranch", branch: "main", expectedRepositoryId: "7" },
    {
      signing: { ok: true, value: { requiresSignedCommits: true, credentialRejected: true } },
      existence: { ok: true, value: { exists: false } },
    },
  ],
  pushBranch: [
    { type: "pushBranch", branchName: "topic", baseShaOrRef: "main" },
    { branchName: "topic", tipSha: sha },
  ],
  findWebhookRegistration: [
    {
      type: "findWebhookRegistration",
      registrationId: "00000000-0000-4000-8000-000000000001",
      webhookUrl: "https://cp.test/hook",
    },
    { id: null },
  ],
  registerWebhook: [
    {
      type: "registerWebhook",
      webhookUrl: "https://unc.example.test/hook",
      secret: "app-owned-hook-secret",
    },
    { id: "hook-1" },
  ],
  updateWebhookEvents: [
    {
      type: "updateWebhookEvents",
      webhookId: "1",
      webhookUrl: "https://unc.test/hook",
      secret: "stored-secret",
    },
    null,
  ],
  deleteWebhook: [{ type: "deleteWebhook", webhookId: "hook-1" }, null],
  listRepoFiles: [
    { type: "listRepoFiles", ref: "main" },
    { files: [{ path: "src/index.ts", type: "blob" }], truncated: false },
  ],
  findPullRequests: [
    {
      type: "findPullRequests",
      expectedRepositoryId: "7",
      headBranch: "topic",
      baseBranch: "main",
    },
    [pr],
  ],
  createPullRequest: [
    {
      type: "createPullRequest",
      expectedRepositoryId: "7",
      headBranch: "topic",
      baseBranch: "main",
      title: "Synthetic PR",
      body: null,
    },
    { id: pr.id, number: pr.number, webUrl: pr.webUrl, headSha: sha },
  ],
  updatePullRequest: [
    {
      type: "updatePullRequest",
      expectedRepositoryId: "7",
      number: 1,
      title: "Updated",
      body: null,
    },
    null,
  ],
  getPullRequest: [{ type: "getPullRequest", number: 1, expectedRepositoryId: "7" }, pr],
  mergePullRequest: [
    { type: "mergePullRequest", number: 1, expectedHeadSha: sha, expectedBaseBranch: "main" },
    pr,
  ],
  listOpenMergeRequests: [
    { type: "listOpenMergeRequests", targetBranch: "main" },
    [{ number: 1, targetBranch: "main", mergeStatus: "checking" }],
  ],
  readCommitChecks: [
    { type: "readCommitChecks", expectedRepositoryId: "7", sha },
    {
      status: "ok",
      items: [],
      failedJobs: [],
      settlements: [
        { kind: "running", running: ["test"] },
        {
          kind: "completed",
          succeeded: [],
          failed: ["test"],
          failedJobs: [{ id: "1", name: "test" }],
          cleared: [],
          errorByCheck: { test: "failed" },
          outputSummary: "failure",
        },
        { kind: "cleared", cleared: ["lint"] },
      ],
    },
  ],
  listCiJobArtifacts: [
    { type: "listCiJobArtifacts", id: "job-1", expectedRepositoryId: "7" },
    {
      scope: "run:4",
      artifacts: [{ id: "5", name: "playwright-report", sizeBytes: 2048, expired: false }],
      totalCount: 101,
      truncated: true,
    },
  ],
  uploadCiArtifacts: [
    {
      type: "uploadCiArtifacts",
      id: "job-1",
      expectedRepositoryId: "7",
      scope: "run:4",
      artifactIds: ["5", "6"],
      uploadUrl: "https://control.example/api/ci-artifact-upload/a?token=t",
      filename: "ci-artifacts-run-4.zip",
      maxBytes: 104_857_600,
    },
    { sizeBytes: 1536, included: ["5"], omitted: [{ id: "6", name: "old", reason: "expired" }] },
  ],
  readFailedJobDetails: [
    { type: "readFailedJobDetails", id: "job-1", expectedRepositoryId: "7" },
    {
      annotations: [{ path: "src/index.ts", line: 1, message: "failed" }],
      logText: "log tail",
      logTruncated: true,
      annotationsTruncated: true,
      failedStep: { command: null, logText: "step" },
      failedTests: [
        { name: "test", suite: "suite", file: "test.ts", message: "assertion", suiteJobCount: 2 },
      ],
    },
  ],
  gitlabBotIdentity: [
    { type: "gitlabBotIdentity" },
    { userId: "7", username: "group_1_bot_x", bot: true, tokenExpiresAt: "2027-01-01" },
  ],
  gitlabBotCoverage: [
    { type: "gitlabBotCoverage", userId: "7" },
    {
      memberships: [
        { kind: "group", path: "team", accessLevel: 30 },
        { kind: "project", path: "other/app", accessLevel: 40, projectId: "42" },
      ],
    },
  ],
  gitlabBotProjects: [
    {
      type: "gitlabBotProjects",
      coverage: [{ kind: "group", path: "team" }],
      cursor: { gitlabPage: 2, skip: 1 },
      pageSize: 50,
    },
    {
      projects: [
        {
          id: "42",
          pathWithNamespace: "team/app",
          httpUrlToRepo: "https://gitlab.example/team/app.git",
          defaultBranch: "main",
        },
      ],
      nextCursor: null,
    },
  ],
  branch_rules: [{ type: "branch_rules", branch: "main" }, { requiresSignedCommits: true }],
  getCollaboratorPermission: [
    { type: "getCollaboratorPermission", login: "writer", userId: "7" },
    { permission: "write", userId: "7" },
  ],
  getMemberAccessLevel: [{ type: "getMemberAccessLevel", userId: "7" }, { accessLevel: 30 }],
  gitlabProjectLookup: [
    { type: "gitlabProjectLookup", path: "team/app" },
    { id: "42", pathWithNamespace: "team/app", defaultBranch: null },
  ],
} satisfies {
  [K in ProviderOperationType]: [
    Extract<ProviderOperation, { type: K }>,
    Extract<ProviderOpResult<K>, { ok: true }>["value"],
  ];
};

function providerCommand(op: ProviderOperation) {
  return {
    authScheme: "github_token",
    type: "ProviderOp",
    provider: "github",
    repoUrl: "https://github.com/o/r",
    token: TEST_SEALED_ENVELOPE,
    deadlineMs: 20_000,
    op,
  } as const;
}

const gitHubOwner = {
  provider: "github",
  forgeOrigin: "https://github.com",
  repositoryId: "42",
} as const;

describe("secret-consuming runtime operation schemas", () => {
  it("decodes v31 failure diagnostics and FetchRepo warnings without dropping typed facts", () => {
    const error = {
      class: "forbidden",
      message: "original provider message",
      httpStatus: 403,
      diagnostic: "sanitized component error",
      publicCode: "permission_denied",
    };
    const rejected = { ok: false, error };
    expect(providerOpResultSchemas.readFailedJobDetails.parse(rejected)).toEqual(rejected);
    expect(
      providerOpErrorSchema.safeParse({ ...error, diagnostic: "é".repeat(1025) }).success,
    ).toBe(false);
    const partial = {
      ok: true,
      value: {
        annotations: [],
        componentErrors: [{ component: "testReport", publicCode: "provider_unavailable" }],
      },
    };
    expect(providerOpResultSchemas.readFailedJobDetails.parse(partial)).toEqual(partial);
    const fetch = { warnings: [{ substep: "origin_head", cause: "git_command_failed" }] };
    expect(fetchRepoResultSchema.parse(fetch)).toEqual(fetch);
    expect(
      fetchRepoResultSchema.safeParse({ warnings: [{ ...fetch.warnings[0], unexpected: true }] })
        .success,
    ).toBe(false);
    expect(
      commandAckSchema.parse({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        accepted: false,
        errorClass: "worktree_git_failed",
      }).errorClass,
    ).toBe("worktree_git_failed");
  });

  it("accepts every flattened provider operation and its strict success result", () => {
    expect(Object.keys(samples).sort()).toEqual(Object.keys(providerOpResultSchemas).sort());
    for (const [op, value] of Object.values(samples)) {
      expect(providerOperationSchema.parse(op)).toEqual(op);
      expect(runtimeCommandBodySchema.parse(providerCommand(op))).toEqual(providerCommand(op));
      expect(providerOpResultSchemas[op.type].parse({ ok: true, value })).toEqual({
        ok: true,
        value,
      });
      expect(providerOperationSchema.safeParse({ ...op, unexpected: true }).success).toBe(false);
      expect(
        providerOpResultSchemas[op.type].safeParse({ ok: true, value, unexpected: true }).success,
      ).toBe(false);
    }
  });

  it("requires exact PAT verification discriminants and sealed operation inputs", () => {
    const [op, value] = samples.verifyGitPatRepository;
    const result = providerOpResultSchemas.verifyGitPatRepository;
    expect(providerOperationSchema.parse({ type: op.type })).toEqual({ type: op.type });
    const command = providerCommand(op);
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, repoUrl: "http://github.com/o/r" }).success,
    ).toBe(false);
    expect(
      runtimeCommandBodySchema.safeParse({
        ...command,
        provider: "gitlab",
        repoUrl: "https://gitlab.example/o/r",
        authScheme: "gitlab_oauth",
      }).success,
    ).toBe(false);
    for (const id of [null, 7, "0", "7".repeat(21)])
      expect(providerOperationSchema.safeParse({ ...op, expectedRepositoryId: id }).success).toBe(
        false,
      );
    for (const denied of [
      "credential_rejected",
      "repository_identity_mismatch",
      "write_denied",
      "public_write_unverified",
      "unverified",
      "transient",
    ]) {
      expect(result.parse({ ok: true, value: { denied } })).toEqual({
        ok: true,
        value: { denied },
      });
      expect(result.safeParse({ ok: true, value: { denied, ...value } }).success).toBe(false);
    }
    for (const invalid of [
      { denied: "forbidden" },
      { ...value, repoId: 7 },
      { ...value, owner: { ...value.owner, userId: "0" } },
      { ...value, owner: { ...value.owner, token: "unexpected" } },
      { ...value, expiresAt: "2026-12-17" },
      { ...value, expiresAt: undefined },
    ]) {
      expect(result.safeParse({ ok: true, value: invalid }).success).toBe(false);
    }
  });

  it("requires a nullable UTC membership deadline separate from PAT expiry", () => {
    const [, github] = samples.verifyGitPatRepository;
    const result = providerOpResultSchemas.verifyGitPatRepository;
    const gitlab = {
      ...github,
      gitProvider: "gitlab",
      repoUrl: "https://gitlab.example/o/r",
      expiresAt: "2030-01-01T00:00:00Z",
      membershipExpiresAt: "2029-12-01T00:00:00Z",
    };
    expect(result.parse({ ok: true, value: gitlab })).toEqual({ ok: true, value: gitlab });
    expect(
      result.safeParse({ ok: true, value: { ...gitlab, membershipExpiresAt: null } }).success,
    ).toBe(true);
    for (const membershipExpiresAt of [undefined, "2029-12-01", "2029-12-01T00:00:00+00:00", 0]) {
      expect(
        result.safeParse({ ok: true, value: { ...gitlab, membershipExpiresAt } }).success,
      ).toBe(false);
    }
    expect(
      result.safeParse({
        ok: true,
        value: { ...github, membershipExpiresAt: gitlab.membershipExpiresAt },
      }).success,
    ).toBe(false);
  });

  it("requires repository identity and a UTC deadline for a membership expiry denial", () => {
    const result = providerOpResultSchemas.verifyGitPatRepository;
    const value = {
      denied: "membership_expired",
      repoId: "17",
      membershipExpiresAt: "2020-12-01T00:00:00Z",
    };
    expect(result.parse({ ok: true, value })).toEqual({ ok: true, value });
    for (const invalid of [
      { denied: value.denied },
      { ...value, repoId: undefined },
      { ...value, repoId: "0" },
      { ...value, membershipExpiresAt: undefined },
      { ...value, membershipExpiresAt: null },
      { ...value, membershipExpiresAt: "2020-12-01" },
      { ...value, membershipExpiresAt: "2020-12-01T00:00:00+00:00" },
      { ...value, diagnostic: "unexpected" },
      { ...value, denied: "write_denied" },
    ])
      expect(result.safeParse({ ok: true, value: invalid }).success).toBe(false);
  });

  it("preserves exact repository observations on PAT denials without granting write access", () => {
    const schema = providerOpResultSchemas.verifyGitPatRepository;
    const repositoryObservation = {
      gitProvider: "gitlab",
      repoId: "18",
      repoUrl: "https://gitlab.example:8443/Team/Nested/Repo",
    };
    for (const denial of [
      { denied: "write_denied" },
      { denied: "repository_identity_mismatch" },
      { denied: "transient" },
      { denied: "membership_expired", repoId: "18", membershipExpiresAt: "2020-12-01T00:00:00Z" },
    ]) {
      const value = { ...denial, repositoryObservation };
      expect(schema.parse({ ok: true, value })).toEqual({ ok: true, value });
    }
    for (const malformed of [
      { ...repositoryObservation, token: "unexpected" },
      { ...repositoryObservation, gitProvider: "other" },
      { ...repositoryObservation, repoId: "0" },
      { ...repositoryObservation, repoUrl: "é".repeat(2049) },
      { ...repositoryObservation, repoUrl: undefined },
    ]) {
      expect(
        schema.safeParse({
          ok: true,
          value: { denied: "repository_identity_mismatch", repositoryObservation: malformed },
        }).success,
      ).toBe(false);
    }
  });

  it("distinguishes an attested probe, a denied probe and a bare provider error", () => {
    const schema = providerOpResultSchemas.probe;
    const route = { gitProvider: "github", repoUrl: "https://github.com/Owner/Repo", repoId: "18" };
    const allowed = { ...route, repoId: "17", defaultBranch: "main" };
    const denied = { denied: "repository_identity_mismatch", repositoryObservation: route };
    for (const value of [allowed, denied, { denied: "transient" }, { denied: "unverified" }])
      expect(schema.parse({ ok: true, value })).toEqual({ ok: true, value });
    expect(schema.safeParse({ ok: true, value: { ...allowed, repoId: null } }).success).toBe(false);
    expect(schema.safeParse({ ok: true, value: { ...allowed, ...denied } }).success).toBe(false);
    expect(
      schema.safeParse({
        ok: false,
        error: {
          class: "repository_identity_mismatch",
          message: "Repository identity mismatch",
          repositoryObservation: route,
        },
      }).success,
    ).toBe(false);
  });

  it("keeps denied bot inventories separate from complete coverage", () => {
    const schema = providerOpResultSchemas.gitlabBotCoverage;
    const observation = {
      gitProvider: "gitlab",
      repoId: "18",
      repoUrl: "https://gitlab.example/Team/Repo",
    };
    const repositoryObservations = [observation];
    const allowed = { ...samples.gitlabBotCoverage[1], repositoryObservations };
    const denied = { denied: "transient", repositoryObservations };
    for (const value of [allowed, denied, { ...denied, denied: "unverified" }])
      expect(schema.parse({ ok: true, value })).toEqual({ ok: true, value });
    for (const value of [
      { ...denied, memberships: [] },
      { ...denied, writeEvidence: { canPush: true, tokenExpiresAt: null } },
      { ...denied, repositoryObservations: [] },
      { ...denied, repositoryObservations: undefined },
      { ...denied, repositoryObservations: [{ ...observation, gitProvider: "github" }] },
      { ...denied, repositoryObservations: Array.from({ length: 10_001 }, () => observation) },
      {
        ...denied,
        repositoryObservations: Array.from({ length: 1050 }, () => ({
          ...observation,
          repoUrl: observation.repoUrl.padEnd(4096, "a"),
        })),
      },
    ])
      expect(schema.safeParse({ ok: true, value }).success).toBe(false);
  });

  it("requires an immutable repository id for publication operations", () => {
    for (const type of ["findPullRequests", "createPullRequest", "updatePullRequest"] as const) {
      const [op] = samples[type];
      const { expectedRepositoryId, ...unbound } = op;
      expect(expectedRepositoryId).toBe("7");
      expect(providerOperationSchema.safeParse(unbound).success).toBe(false);
      expect(providerOperationSchema.safeParse({ ...op, expectedRepositoryId: "" }).success).toBe(
        false,
      );
    }
  });

  it("rejects malformed comment permission results and numeric author ids", () => {
    expect(
      providerOperationSchema.safeParse({ type: "getMemberAccessLevel", userId: 42 }).success,
    ).toBe(false);
    expect(
      providerOperationSchema.safeParse({
        type: "getCollaboratorPermission",
        login: "writer",
        userId: "0",
      }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.getCollaboratorPermission.safeParse({
        ok: true,
        value: { permission: "write" },
      }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.getCollaboratorPermission.safeParse({
        ok: true,
        value: { permission: "owner", userId: "42" },
      }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.getMemberAccessLevel.safeParse({
        ok: true,
        value: { accessLevel: "30" },
      }).success,
    ).toBe(false);
  });

  it("preserves CI progress on every settlement kind", () => {
    const progress = {
      pipelineId: 7,
      jobs: [
        {
          key: "test",
          id: 12,
          name: "test",
          status: "running",
          startedAt: "2026-10-18T11:00:00.000Z",
        },
      ],
    };
    for (const settlement of [
      { kind: "running", running: ["test"] },
      { kind: "completed", succeeded: ["test"], failed: [], failedJobs: [], cleared: [] },
      { kind: "cleared", cleared: ["test"] },
    ]) {
      const result = {
        ok: true,
        value: {
          status: "ok",
          items: [],
          failedJobs: [],
          settlements: [{ ...settlement, progress }],
        },
      };
      expect(providerOpResultSchemas.readCommitChecks.parse(result)).toEqual(result);
    }
  });

  it("accepts every provider error class and rejects unknown classes and extra fields", () => {
    for (const errorClass of providerOpErrorSchema.shape.class.options) {
      const result = {
        ok: false,
        error: { class: errorClass, message: "safe failure", httpStatus: 503 },
      };
      for (const schema of Object.values(providerOpResultSchemas))
        expect(schema.parse(result)).toEqual(result);
    }
    expect(
      providerOpResultSchemas.probe.safeParse({
        ok: false,
        error: { class: "unknown", message: "bad" },
      }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.probe.safeParse({
        ok: false,
        error: { class: "transient", message: "safe", body: "raw" },
      }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.checkBranch.safeParse({
        ok: true,
        value: { exists: true, raw: "response" },
      }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.checkBranch.safeParse({ ok: true, value: samples.probe[1] }).success,
    ).toBe(false);
  });

  it("requires v2 provider tokens and keeps operation deadlines outside the nested op", () => {
    const { v, bind, ...v1 } = TEST_SEALED_ENVELOPE;
    expect(v).toBe(2);
    expect(bind.purpose).toBe("git-token");
    const command = providerCommand({ type: "probe" });
    expect(runtimeCommandBodySchema.safeParse({ ...command, token: null }).success).toBe(false);
    expect(runtimeCommandBodySchema.safeParse({ ...command, token: v1 }).success).toBe(false);
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, op: { type: "probe", deadlineAt: 1000 } })
        .success,
    ).toBe(false);
    expect(runtimeCommandBodySchema.safeParse({ ...command, deadlineMs: -1 }).success).toBe(false);
  });

  it("allows an extra sealed credential only for a split GitHub Start check", () => {
    const command = providerCommand(samples.checkStartBranch[0]);
    const split = { ...command, op: { ...samples.checkStartBranch[0], credentialMode: "split" } };
    const pair = { ...split, existenceToken: TEST_SEALED_ENVELOPE };
    expect(runtimeCommandBodySchema.parse(pair)).toEqual(pair);
    for (const invalid of [
      split,
      { ...pair, provider: "gitlab", authScheme: "gitlab_private_token" },
      { ...pair, op: samples.checkStartBranch[0] },
      { ...pair, op: { ...split.op, credentialMode: "signingOnly" } },
      { ...command, op: { ...samples.checkStartBranch[0], expectedRepositoryId: undefined } },
      { ...command, op: { ...samples.checkStartBranch[0], branch: "bad branch" } },
    ])
      expect(runtimeCommandBodySchema.safeParse(invalid).success).toBe(false);
  });

  it.each([
    [samples.mergePullRequest[0], "pinned-merge-v1"],
    [samples.checkBranch[0], REPOSITORY_BOUND_BRANCHES_CAPABILITY],
    [samples.pushBranch[0], REPOSITORY_BOUND_BRANCHES_CAPABILITY],
    [samples.listRepoFiles[0], REPOSITORY_EDITOR_READS_CAPABILITY],
  ] as const)(
    "keeps %j legacy omission distinct from an explicit repository ID",
    (op, capability) => {
      const command = providerCommand(op);
      expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
      expect(providerOperationCapability(op)).toBeUndefined();

      const bound = { ...op, expectedRepositoryId: "12345678901234567890" };
      expect(runtimeCommandBodySchema.parse({ ...command, op: bound })).toEqual({
        ...command,
        op: bound,
      });
      expect(providerOperationCapability(bound)).toBe(capability);

      for (const id of [null, 1, "", "0", "01", "-1", "1\n", "1".repeat(21)]) {
        expect(
          runtimeCommandBodySchema.safeParse({
            ...command,
            op: { ...op, expectedRepositoryId: id },
          }).success,
        ).toBe(false);
      }
    },
  );

  it("accepts every GitHub branch-policy fixture output and its exact installation permissions", () => {
    const policy = JSON.parse(
      readFileSync(
        new URL("../../../runtime/tests/fixtures/github_branch_policy.json", import.meta.url),
        "utf8",
      ),
    ) as {
      tokens: Record<string, { installation?: ProviderOperationType; permissions?: object }>;
      cases: {
        name: string;
        branch: string;
        checkBranch: { exists: boolean };
        runs: {
          evidence: "installation" | "account" | null;
          value?: { requiresSignedCommits: boolean | null; branchPolicy?: object };
          error?: string;
        }[];
      }[];
    };
    const installations = Object.values(policy.tokens).filter((token) => token.installation);
    expect(installations.length).toBeGreaterThan(0);
    for (const token of installations)
      expect(token.permissions).toEqual(
        GITHUB_APP_OPERATION_PERMISSIONS[
          token.installation as keyof typeof GITHUB_APP_OPERATION_PERMISSIONS
        ],
      );
    for (const policyCase of policy.cases) {
      expect(
        providerOpResultSchemas.checkBranch.parse({ ok: true, value: policyCase.checkBranch }),
      ).toEqual({ ok: true, value: policyCase.checkBranch });
      for (const run of policyCase.runs) {
        const op = {
          type: "branch_rules",
          branch: policyCase.branch,
          expectedRepositoryId: "18",
          ...(run.evidence ? { branchPolicyEvidence: run.evidence } : {}),
        };
        expect(providerOperationSchema.parse(op)).toEqual(op);
        if (run.error === undefined)
          expect(
            providerOpResultSchemas.branch_rules.parse({ ok: true, value: run.value }),
          ).toEqual({ ok: true, value: run.value });
        else
          expect(
            providerOpErrorSchema.parse({ class: run.error, message: "Provider operation failed" }),
          ).toMatchObject({ class: run.error });
        // The unflagged answer never carries the evidence.
        if (!run.evidence && run.value) expect(run.value).not.toHaveProperty("branchPolicy");
      }
    }
    expect(
      providerOpResultSchemas.branch_rules.safeParse({
        ok: true,
        value: { requiresSignedCommits: null, branchPolicy: { requiresSignedCommits: null } },
      }).success,
    ).toBe(false);
    expect(
      providerOperationSchema.safeParse({
        type: "branch_rules",
        branch: "main",
        branchPolicyEvidence: "bot",
      }).success,
    ).toBe(false);
  });

  it("allows only a bounded exact request-head fetch", () => {
    const requestHead = { number: 3, sha: "a".repeat(40) };
    const command = {
      type: "FetchRepo",
      agentId: "1",
      repoUrl: "https://github.com/o/r",
      verifiedOwner: gitHubOwner,
      gitToken: null,
      authScheme: null,
      deadlineMs: 1000,
      requestHead,
    };
    expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
    for (const override of [
      { branch: "main" },
      { deadlineMs: undefined },
      { requestHead: { ...requestHead, number: 0 } },
      { requestHead: { ...requestHead, sha: "a".repeat(39) } },
      { requestHead: { ...requestHead, ref: "other" } },
    ])
      expect(runtimeCommandBodySchema.safeParse({ ...command, ...override }).success).toBe(false);
  });

  it("admits a full-length literal branch ref only with an immutable repository ID", () => {
    const source = `refs/heads/${"a".repeat(256)}`;
    const op = { ...samples.pushBranch[0], baseShaOrRef: source };
    expect(providerOperationSchema.safeParse(op).success).toBe(false);
    expect(providerOperationSchema.safeParse({ ...op, expectedRepositoryId: "7" }).success).toBe(
      true,
    );
    expect(
      providerOperationSchema.safeParse({
        ...op,
        expectedRepositoryId: "7",
        baseShaOrRef: "b".repeat(267),
      }).success,
    ).toBe(false);
  });

  it("validates OAuth refresh envelopes and bounded result classes", () => {
    const accessToken = {
      ...TEST_SEALED_ENVELOPE,
      bind: { purpose: "mcp-oauth-access", target: "https://mcp.example.test/api", label: "" },
    } as const;
    const refreshToken = {
      ...accessToken,
      bind: { ...accessToken.bind, purpose: "mcp-oauth-refresh" },
    } as const;
    const command = {
      type: "McpOAuthRefresh",
      integrationId: "integration",
      serverUrl: "https://mcp.example.test/api",
      clientId: "client",
      refreshToken,
    };
    expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
    const result = {
      ok: true,
      value: { accessToken, refreshToken: null, expiresAt: "2026-10-18T12:00:00Z" },
    };
    expect(mcpOAuthRefreshResultSchema.parse(result)).toEqual(result);
    expect(
      mcpOAuthRefreshResultSchema.safeParse({
        ok: true,
        value: { ...result.value, accessToken: "plaintext" },
      }).success,
    ).toBe(false);
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, resource: "https://other.example.test" })
        .success,
    ).toBe(false);
    for (const errorClass of ["invalid_grant", "transient", "discovery", "invalid"])
      expect(
        mcpOAuthRefreshResultSchema.safeParse({
          ok: false,
          error: { class: errorClass, message: "safe refresh failure" },
        }).success,
      ).toBe(true);
  });

  it("carries direct MCP auth and required full-set revisions on spawn and updates", () => {
    const bearer = {
      ...TEST_SEALED_ENVELOPE,
      bind: { purpose: "mcp-bearer", target: "https://mcp.example.test/api", label: "" },
    } as const;
    const servers = {
      custom: {
        url: "https://mcp.example.test/api",
        integrationId: "integration",
        auth: {
          bearer,
          headers: {
            "X-Token": {
              ...bearer,
              bind: { ...bearer.bind, purpose: "mcp-header", label: "x-token" },
            },
          },
          oauthExpiresAt: null,
          credentialRevision: 3,
        },
      },
    } as const;
    const update = {
      type: "UpdateMcpServers",
      agentId: "1",
      executionGeneration: 2,
      spawnIncarnationId: "11111111-1111-4111-8111-111111111111",
      mcpConfigRevision: 42,
      servers,
    };
    expect(runtimeCommandBodySchema.parse(update)).toEqual(update);
    expect(
      runtimeCommandBodySchema.safeParse({ ...update, mcpConfigRevision: undefined }).success,
    ).toBe(false);
    const spawn = spawnAgentCommand({
      agentId: "1",
      taskId: "1",
      adapterType: "claude",
      config: {
        model: "sonnet",
        extraArgs: [],
        env: {},
        sealedEnv: {},
        inactivityIdleSecs: 120,
        autoCompactTokens: 300_000,
      },
      mcpConfig: { mcpConfigRevision: 41, servers },
      files: [],
      projectSlug: "project",
    });
    expect(runtimeCommandBodySchema.safeParse(spawn).success).toBe(true);
    expect(runtimeCommandBodySchema.safeParse({ ...spawn, mcpConfig: { servers } }).success).toBe(
      false,
    );
    for (const token of [null, undefined, TEST_SEALED_ENVELOPE]) {
      expect(
        runtimeCommandBodySchema.safeParse({
          ...spawn,
          gitConfig: {
            authScheme: token == null ? null : "github_token",
            repoUrl: "https://github.com/o/r",
            verifiedOwner: gitHubOwner,
            gitToken: token,
            worktree: { type: "Detached", parentBranch: "main" },
          },
          linkedRepos: [
            {
              authScheme: token == null ? null : "github_token",
              dirName: "linked",
              repoUrl: "https://github.com/o/linked",
              verifiedOwner: { ...gitHubOwner, repositoryId: "43" },
              defaultBranch: "main",
              gitToken: token,
            },
          ],
        }).success,
      ).toBe(true);
      for (const type of ["GitPush", "FetchRepo", "RefreshWorktree"]) {
        const fields =
          type === "GitPush"
            ? {
                branch: "main",
                pushId: "push-1",
                prePushHookTimeoutSecs: 30,
                credentialExpiresAt: null,
              }
            : type === "RefreshWorktree"
              ? { defaultBranch: "main" }
              : {};
        expect(
          runtimeCommandBodySchema.safeParse({
            type,
            agentId: "1",
            repoUrl: "https://github.com/o/r",
            verifiedOwner: gitHubOwner,
            gitToken: token,
            authScheme: token == null ? null : "github_token",
            ...fields,
          }).success,
        ).toBe(true);
      }
    }
  });

  it("fences both durable MCP signals to an execution and keeps them outside the projection stream", () => {
    const identity = {
      agentId: "1",
      executionGeneration: 2,
      spawnIncarnationId: "11111111-1111-4111-8111-111111111111",
      alias: "custom",
      integrationId: "integration",
    };
    const call = {
      type: "ExternalMcpCall",
      ...identity,
      invocationId: "22222222-2222-4222-8222-222222222222",
      method: "tools/call",
      tool: "search",
      status: "ok",
      httpStatus: 200,
      latencyMs: 12,
    };
    const stale = {
      type: "McpCredentialsStale",
      ...identity,
      credentialRevision: 3,
      reason: "unauthorized",
    };
    expect(runtimeSignalSchema.parse(call)).toEqual(call);
    expect(runtimeSignalSchema.parse(stale)).toEqual(stale);
    expect(runtimeSignalSchema.safeParse({ ...call, invocationId: "invalid" }).success).toBe(false);
    expect(
      runtimeSignalSchema.safeParse({ ...stale, executionGeneration: undefined }).success,
    ).toBe(false);
    for (const type of ["ExternalMcpCall", "McpCredentialsStale"] as const) {
      expect(RUNTIME_SIGNAL_EXECUTION_IDENTITY[type]).toBe("process");
      expect(RUNTIME_SIGNAL_PROJECTION_STREAM[type]).toBe("signal_id_only");
    }
    expect(RUNTIME_PROTOCOL_VERSION).toBe(37);
  });
});

describe("installation credential protocol compatibility", () => {
  it.each(["probe", "validateCredentials"] as const)(
    "accepts optional repository identity for %s",
    (operation) => {
      const value = samples[operation][1];
      for (const repoId of [undefined, null, "123"]) {
        expect(
          providerOpResultSchemas[operation].safeParse({ ok: true, value: { ...value, repoId } })
            .success,
        ).toBe(true);
      }
      for (const repoId of [0, "0", "12x", "", -1])
        expect(
          providerOpResultSchemas[operation].safeParse({ ok: true, value: { ...value, repoId } })
            .success,
        ).toBe(false);
      expect(
        providerOpResultSchemas[operation].safeParse({
          ok: true,
          value: { ...value, token: "secret" },
        }).success,
      ).toBe(false);
    },
  );
  it("accepts optional close timestamps without weakening PR status validation", () => {
    for (const closedAt of [undefined, null, "2026-10-19T00:00:00Z"])
      expect(
        providerOpResultSchemas.getPullRequest.safeParse({ ok: true, value: { ...pr, closedAt } })
          .success,
      ).toBe(true);
    expect(
      providerOpResultSchemas.getPullRequest.safeParse({
        ok: true,
        value: { ...pr, closedAt: "today" },
      }).success,
    ).toBe(false);
  });
  it("parses a failed repository witness and rejects unrelated signal fields", () => {
    const signal = {
      type: "SpawnFailed",
      agentId: "1",
      error: "clone rejected",
      errorClass: "auth_rejected",
    };
    expect(runtimeSignalSchema.safeParse(signal).success).toBe(true);
    expect(
      runtimeSignalSchema.safeParse({ ...signal, failedRepoUrl: "https://github.com/o/r" }).success,
    ).toBe(true);
    expect(runtimeSignalSchema.safeParse({ ...signal, failedRepoUrl: null }).success).toBe(false);
    expect(runtimeSignalSchema.safeParse({ ...signal, accessToken: "secret" }).success).toBe(false);
  });
});

describe("credential failure and fork capture protocol", () => {
  it("preserves optional ACK failure classes", () => {
    const base = {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: "01K7WQMZ2ZHG9YEKVXVZ4MPWKA",
      accepted: false,
    };
    for (const errorClass of [undefined, "auth_rejected", "transient", "permanent"]) {
      const ack = commandAckSchema.parse({ ...base, errorClass });
      const error = new CommandAckRejectedError(
        ack.commandId,
        "fetch failed",
        ack.errorCode,
        ack.errorClass,
      );
      expect(error.errorClass).toBe(errorClass);
    }
    for (const errorClass of [null, "unauthorized", 1])
      expect(commandAckSchema.safeParse({ ...base, errorClass }).success).toBe(false);
  });
  it("accepts fork capture references and the advertised capability", () => {
    const command = spawnAgentCommand({
      agentId: "1",
      taskId: "1",
      adapterType: "claude",
      config: {
        model: "sonnet",
        extraArgs: [],
        env: {},
        sealedEnv: {},
        inactivityIdleSecs: 120,
        autoCompactTokens: 300_000,
      },
      mcpConfig: { mcpConfigRevision: 1, servers: {} },
      projectSlug: "project",
      files: [],
    });
    const forkFrom = {
      sessionId: "session",
      agentId: "2",
      attemptId: "11111111-1111-4111-8111-111111111111",
    };
    expect(runtimeCommandBodySchema.safeParse({ ...command, forkFrom }).success).toBe(true);
    expect(
      runtimeCommandBodySchema.safeParse({
        ...command,
        forkFrom: { ...forkFrom, captureId: forkFrom.attemptId, reuseCapture: true },
      }).success,
    ).toBe(true);
    for (const extra of [
      { captureId: null },
      { captureId: "bad" },
      { reuseCapture: null },
      { reuseCapture: "true" },
      { token: "secret" },
    ])
      expect(
        runtimeCommandBodySchema.safeParse({ ...command, forkFrom: { ...forkFrom, ...extra } })
          .success,
      ).toBe(false);
    expect(
      runtimeSignalSchema.safeParse({
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        connectionId: forkFrom.attemptId,
        runtimeId: "01K7WQMZ2ZHG9YEKVXVZ4MPWKA",
        admission: {
          kind: "local",
          admissionToken: "test-token",
          runtimePublicKey: TEST_SEALED_ENVELOPE.enc,
        },

        version: "test",
        availableAdapters: [],
        capabilities: [],
      }).success,
    ).toBe(true);
  });
});

describe("repository-bound webhook protocol", () => {
  const url = "https://unc.example.test/api/webhooks/project/remote";

  it.each([
    samples.registerWebhook[0],
    samples.findWebhookRegistration[0],
    samples.updateWebhookEvents[0],
    samples.deleteWebhook[0],
  ])("validates the repository ID and gates only the bound $type", (legacy) => {
    const op = {
      ...legacy,
      expectedRepositoryId: "12345678901234567890",
      ...(legacy.type === "deleteWebhook" ? { url } : {}),
    };
    expect(providerOperationSchema.parse(op)).toEqual(op);
    expect(providerOperationCapability(providerOperationSchema.parse(op))).toBe(
      REPOSITORY_BOUND_HOOKS_CAPABILITY,
    );
    expect(providerOperationSchema.parse(legacy)).toEqual(legacy);
    expect(providerOperationCapability(legacy)).toBeUndefined();
    for (const id of ["", "0", "01", "-1", "1/path", "1\n", "1".repeat(21), 1, null])
      expect(providerOperationSchema.safeParse({ ...op, expectedRepositoryId: id }).success).toBe(
        false,
      );
  });

  it("requires the frozen callback for bound deletes", () => {
    for (const callback of [undefined, null, "", "not a URL"])
      expect(
        runtimeCommandBodySchema.safeParse({
          type: "ProviderOp",
          provider: "github",
          repoUrl: "https://github.com/o/r",
          token: TEST_SEALED_ENVELOPE,
          authScheme: "github_token",
          deadlineMs: 10000,
          op: {
            ...samples.deleteWebhook[0],
            expectedRepositoryId: "7",
            url: callback,
          },
        }).success,
      ).toBe(false);
  });

  it("preserves stable manual outcomes and distinguishes pre-mutation timeouts", () => {
    for (const error of [
      { class: "invalid", message: HOOK_CALLBACK_MISMATCH, unsent: true },
      { class: "invalid", message: HOOK_CALLBACK_MISMATCH },
      { class: "deadline", message: "Repository binding deadline elapsed", unsent: true },
      { class: "ambiguous", message: "Hook mutation outcome is unconfirmed" },
    ]) {
      const result = { ok: false, error };
      expect(providerOpResultSchemas.registerWebhook.parse(result)).toEqual(result);
      expect(providerOpResultSchemas.updateWebhookEvents.parse(result)).toEqual(result);
      expect(providerOpResultSchemas.deleteWebhook.parse(result)).toEqual(result);
    }
  });

  it("accepts legacy null and the provider's missing-hook marker", () => {
    for (const value of [null, {}, { notFound: true }, { notFound: false }])
      expect(providerOpResultSchemas.deleteWebhook.parse({ ok: true, value })).toEqual({
        ok: true,
        value,
      });
    for (const value of [{ notFound: null }, { notFound: "true" }, { unexpected: true }])
      expect(providerOpResultSchemas.deleteWebhook.safeParse({ ok: true, value }).success).toBe(
        false,
      );
  });
});

describe("push renewal refusal protocol", () => {
  it("accepts only token-free exact job identities", () => {
    const command = {
      type: "RefuseGitPushCredentialRenewal",
      pushId: "push",
      renewalId: "00000000-0000-4000-8000-00000000c004",
      repoUrl: "https://github.com/o/r",
    };
    expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
    for (const extra of [
      { gitToken: TEST_SEALED_ENVELOPE },
      { error: "provider detail" },
      { renewalId: "bad" },
    ])
      expect(runtimeCommandBodySchema.safeParse({ ...command, ...extra }).success).toBe(false);
  });
});

describe("push job status protocol", () => {
  it("accepts only token-free job identities and strict presence results", () => {
    const command = { type: "GetGitPushStatus", agentId: "42", pushId: "push" };
    expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, gitToken: TEST_SEALED_ENVELOPE }).success,
    ).toBe(false);
    for (const running of [true, false])
      expect(gitPushStatusResultSchema.parse({ pushId: "push", running })).toEqual({
        pushId: "push",
        running,
      });
    for (const invalid of [
      { pushId: "push" },
      { pushId: "push", running: "false" },
      { pushId: "push", running: false, extra: true },
    ])
      expect(gitPushStatusResultSchema.safeParse(invalid).success).toBe(false);
  });
});

describe("receipt-bearing forge wire bounds", () => {
  it.each([
    "readConversation",
    "getPostingIdentity",
    "getCommentTarget",
    "postComment",
    "updateComment",
    "deleteComment",
    "addReaction",
    "removeReaction",
    "findCommentByMarker",
    "resolveTagCommit",
    "listOpenPullRequestsByHead",
    "getPullRequestTarget",
  ])("requires a frozen immutable repository id for %s", (operation) => {
    const sample = samples[operation as keyof typeof samples][0];
    for (const expectedRepositoryId of [undefined, null, "", "0", "01", "1".repeat(21), 7])
      expect(providerOperationSchema.safeParse({ ...sample, expectedRepositoryId }).success).toBe(
        false,
      );
  });
  it.each(["getCollaboratorPermission", "getMemberAccessLevel"] as const)(
    "keeps legacy %s optional but strictly validates a supplied immutable id",
    (operation) => {
      const sample = samples[operation][0];
      expect(providerOperationSchema.safeParse(sample).success).toBe(true);
      expect(
        providerOperationSchema.safeParse({ ...sample, expectedRepositoryId: "7" }).success,
      ).toBe(true);
      for (const expectedRepositoryId of [null, "", "0", "01", "1".repeat(21), 7])
        expect(providerOperationSchema.safeParse({ ...sample, expectedRepositoryId }).success).toBe(
          false,
        );
    },
  );
  it("accepts typed repository mismatch failures without an HTTP status", () => {
    expect(
      providerOpErrorSchema.parse({
        class: "repository_identity_mismatch",
        message: "Repository identity changed",
      }),
    ).toEqual({ class: "repository_identity_mismatch", message: "Repository identity changed" });
  });

  it.each(["0", "01", "-1", "1.5", "1e2", "1".repeat(21), 42, ""])(
    "rejects malformed decimal id %s",
    (commentId) => {
      expect(
        providerOperationSchema.safeParse({
          type: "deleteComment",
          expectedRepositoryId: "7",
          target,
          commentId,
        }).success,
      ).toBe(false);
      expect(
        providerOpResultSchemas.postComment.safeParse({
          ok: true,
          value: { ...receipt, authorId: commentId },
        }).success,
      ).toBe(false);
    },
  );
  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"])(
    "rejects unsafe conversation number %s",
    (number) => {
      expect(
        providerOperationSchema.safeParse({
          type: "getCommentTarget",
          expectedRepositoryId: "7",
          target: { kind: "issue", number },
        }).success,
      ).toBe(false);
    },
  );
  it("enforces UTF-8 body bounds", () => {
    const operation = {
      type: "postComment",
      expectedRepositoryId: "7",
      target,
      body: "é".repeat(32768),
    };
    expect(providerOperationSchema.safeParse(operation).success).toBe(true);
    for (const body of ["", "é".repeat(32769)])
      expect(providerOperationSchema.safeParse({ ...operation, body }).success).toBe(false);
  });
  it("bounds refs, excludes controls and requires exactly one immutable tag input", () => {
    expect(
      providerOperationSchema.safeParse({
        type: "resolveTagCommit",
        expectedRepositoryId: "7",
        objectSha: sha,
      }).success,
    ).toBe(true);
    for (const input of [{}, { tag: "v1", objectSha: sha }, { objectSha: "main" }])
      expect(
        providerOperationSchema.safeParse({
          type: "resolveTagCommit",
          expectedRepositoryId: "7",
          ...input,
        }).success,
      ).toBe(false);
    expect(
      providerOperationSchema.safeParse({
        type: "listOpenPullRequestsByHead",
        expectedRepositoryId: "7",
        headBranch: "é".repeat(256),
      }).success,
    ).toBe(true);
    for (const headBranch of ["", "é".repeat(257), "a\nb", "a\0b", "a\x7fb"])
      expect(
        providerOperationSchema.safeParse({
          type: "listOpenPullRequestsByHead",
          expectedRepositoryId: "7",
          headBranch,
        }).success,
      ).toBe(false);
  });
  it.each(["thumbsup", "👍", "", "LIKE"])("rejects nonportable reaction %s", (reaction) => {
    expect(providerOperationSchema.safeParse({ ...samples.addReaction[0], reaction }).success).toBe(
      false,
    );
  });
  it.each([
    "",
    "<!-- unc: -->",
    "<!-- unc:hello world -->",
    "<!-- unc:é -->",
    `<!-- unc:${"x".repeat(244)} -->`,
  ])("rejects malformed marker %s", (marker) => {
    expect(
      providerOperationSchema.safeParse({ ...samples.findCommentByMarker[0], marker }).success,
    ).toBe(false);
  });
  it("requires authored receipts and explicit nullable head repositories", () => {
    const missingAuthor = { commentId: receipt.commentId, url: receipt.url };
    expect(
      providerOpResultSchemas.postComment.safeParse({ ok: true, value: missingAuthor }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.findCommentByMarker.safeParse({
        ok: true,
        value: { status: "found", comment: missingAuthor },
      }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.getPullRequestTarget.safeParse({ ok: true, value: pr }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.getPullRequestTarget.parse({
        ok: true,
        value: { ...pr, headRepository: null },
      }),
    ).toEqual({ ok: true, value: { ...pr, headRepository: null } });
    expect(
      providerOpResultSchemas.getCommentTarget.safeParse({
        ok: true,
        value: { exists: false, confidential: false, state: "open" },
      }).success,
    ).toBe(false);
  });
  it("accepts only bounded ASCII App slugs and control-free identity logins", () => {
    for (const appSlug of ["a", "a".repeat(100), "My-App-1"])
      expect(
        providerOperationSchema.safeParse({
          type: "getPostingIdentity",
          expectedRepositoryId: "7",
          appSlug,
        }).success,
      ).toBe(true);
    for (const appSlug of ["", "a".repeat(101), "-a", "a-", "a_b", "é", "a\nb"])
      expect(
        providerOperationSchema.safeParse({
          type: "getPostingIdentity",
          expectedRepositoryId: "7",
          appSlug,
        }).success,
      ).toBe(false);
    for (const login of ["", "é".repeat(129), "a\nb", "a\0b", "a\x7fb"])
      expect(
        providerOpResultSchemas.getPostingIdentity.safeParse({
          ok: true,
          value: { authorId: "42", login },
        }).success,
      ).toBe(false);
    expect(
      providerOpResultSchemas.getPostingIdentity.safeParse({
        ok: true,
        value: { authorId: "42", login: "é".repeat(128) },
      }).success,
    ).toBe(true);
  });
});

describe("conversation result bounds", () => {
  it("rejects oversized bodies and excess messages", () => {
    const value = samples.readConversation[1];
    const message = value.messages[0];
    expect(providerOpResultSchemas.readConversation.safeParse({ ok: true, value }).success).toBe(
      true,
    );
    expect(
      providerOpResultSchemas.readConversation.safeParse({
        ok: true,
        value: { ...value, messages: [{ ...message, body: "é".repeat(2049) }] },
      }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.readConversation.safeParse({
        ok: true,
        value: { ...value, messages: Array(101).fill(message) },
      }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.readConversation.safeParse({
        ok: true,
        value: { ...value, messages: Array(17).fill({ ...message, body: "x".repeat(4096) }) },
      }).success,
    ).toBe(false);
    expect(
      providerOpResultSchemas.readConversation.safeParse({
        ok: true,
        value: { ...value, messages: [{ ...message, createdAt: "invalid" }] },
      }).success,
    ).toBe(false);
  });
});

describe("account key rewrap wire contract", () => {
  const command = {
    type: "RewrapAccountSecrets" as const,
    accountId: "account",
    targetKid: "next",
    secrets: [{ id: "secret", envelope: TEST_SEALED_ENVELOPE }],
  };
  it("requires bounded unique batches and accepts a single maximum envelope", () => {
    expect(runtimeCommandBodySchema.safeParse(command).success).toBe(true);
    expect(rewrapAccountSecretsCommandSchema.safeParse({ ...command, secrets: [] }).success).toBe(
      false,
    );
    expect(
      rewrapAccountSecretsCommandSchema.safeParse({
        ...command,
        secrets: [command.secrets[0], command.secrets[0]],
      }).success,
    ).toBe(false);
    const max = {
      id: "max",
      envelope: { ...TEST_SEALED_ENVELOPE, ct: Buffer.alloc(262156, 3).toString("base64url") },
    };
    expect(
      rewrapAccountSecretsCommandSchema.safeParse({ ...command, secrets: [max] }).success,
    ).toBe(true);
    expect(
      rewrapAccountSecretsCommandSchema.safeParse({
        ...command,
        secrets: [max, { ...max, id: "second" }],
      }).success,
    ).toBe(false);
    expect(
      rewrapAccountSecretsCommandSchema.safeParse({ ...command, unexpected: true }).success,
    ).toBe(false);
    expect(
      rewrapAccountSecretsCommandSchema.safeParse({ ...command, accountId: "é".repeat(513) })
        .success,
    ).toBe(false);
  });
  it("validates result envelopes, failures and strict store reports", () => {
    expect(
      rewrapAccountSecretsResultSchema.safeParse({
        secrets: command.secrets,
        failures: [{ id: "other", code: "binding_invalid" }],
      }).success,
    ).toBe(true);
    expect(
      rewrapAccountSecretsResultSchema.safeParse({
        secrets: [],
        failures: [{ id: "x", code: "plaintext" }],
      }).success,
    ).toBe(false);
    for (const store of [
      { encrypted: false, tokenKid: null },
      { encrypted: true, tokenKid: "é".repeat(512) },
    ])
      expect(runtimeStoreReportSchema.safeParse(store).success).toBe(true);
    for (const store of [
      { encrypted: true },
      { encrypted: true, tokenKid: null },
      { encrypted: false, tokenKid: "old" },
      { encrypted: true, tokenKid: "é".repeat(513) },
    ])
      expect(runtimeStoreReportSchema.safeParse(store).success).toBe(false);
  });
});
