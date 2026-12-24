import { createServer } from "node:http";
import { forgeRuntimeResults, startForgeRest } from "../../e2e/helpers/behavioral-forge";
import { describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { ulid } from "ulid";
import * as hpkeNode from "@/server/kbs/hpke-node";
import { ADMISSION_POP_INFO } from "@/lib/sealed-secret";
import {
  buildFakeRuntimeResult,
  connectFakeRuntime,
  type FakeProviderOpResults,
  type FakeRuntimeResults,
} from "../../e2e/helpers/fake-runtime";
import {
  providerOperationSchema,
  signalEnvelopeSchema,
  admissionProofSchema,
  commandAckSchema,
  RUNTIME_PROTOCOL_VERSION,
  type CommandAckMessage,
  type ProviderOperation,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";

const sha = "a".repeat(40);
const pr = {
  id: "pr-1",
  number: 1,
  state: "open",
  webUrl: "https://github.com/o/r/pull/1",
  sourceRepositoryId: "8",
  targetRepositoryId: "8",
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
const operations: ProviderOperation[] = [
  { type: "listForgeItems", expectedRepositoryId: "7", targetKind: "pr", state: "open" },
  {
    type: "readForgeItem",
    expectedRepositoryId: "7",
    targetKind: "pr",
    number: 1,
    includeConversation: true,
    allowConfidential: false,
  },
  { type: "resolveUser", login: "dependabot[bot]" },
  { type: "readConversation", expectedRepositoryId: "7", target: { kind: "pr", number: 1 } },
  { type: "getPostingIdentity", expectedRepositoryId: "7", appSlug: "unc-forge" },
  { type: "getCommentTarget", expectedRepositoryId: "7", target },
  { type: "postComment", expectedRepositoryId: "7", target, body: "Comment" },
  { type: "updateComment", expectedRepositoryId: "7", target, commentId: "19", body: "Updated" },
  { type: "deleteComment", expectedRepositoryId: "7", target, commentId: "19" },
  {
    type: "addReaction",
    expectedRepositoryId: "7",
    target,
    commentId: "19",
    reaction: "+1",
    authorId: "42",
  },
  { type: "removeReaction", expectedRepositoryId: "7", target, commentId: "19", reactionId: "23" },
  {
    type: "findCommentByMarker",
    expectedRepositoryId: "7",
    target,
    marker: "<!-- unc:outbox:123 -->",
    authorId: "42",
  },
  { type: "resolveTagCommit", expectedRepositoryId: "7", tag: "v1.0" },
  { type: "listOpenPullRequestsByHead", expectedRepositoryId: "7", headBranch: "topic" },
  { type: "getPullRequestTarget", expectedRepositoryId: "7", number: 1 },
  {
    type: "findWebhookRegistration",
    registrationId: "00000000-0000-4000-8000-000000000001",
    webhookUrl: "https://control.example/hook",
  },
  { type: "branch_rules", branch: "main" },
  { type: "checkUserPushAccess", userId: "42", login: "actor" },
  { type: "request_reviewers", expectedRepositoryId: "7", number: 1, userId: "42", login: "actor" },
  { type: "probe" },
  { type: "validateCredentials", defaultBranch: "main" },
  { type: "verifyGitPatRepository" },
  { type: "checkBranch", branch: "main" },
  { type: "checkStartBranch", branch: "main", expectedRepositoryId: "7" },
  { type: "pushBranch", branchName: "topic", baseShaOrRef: "main" },
  { type: "registerWebhook", webhookUrl: "https://control.example/hook", secret: "app-secret" },
  {
    type: "updateWebhookEvents",
    webhookId: "hook-1",
    webhookUrl: "https://control.example/hook",
    secret: "stored-secret",
  },
  { type: "deleteWebhook", webhookId: "hook-1" },
  { type: "listRepoFiles", ref: "main" },
  { type: "findPullRequests", expectedRepositoryId: "7", headBranch: "topic", baseBranch: "main" },
  {
    type: "createPullRequest",
    expectedRepositoryId: "7",
    headBranch: "topic",
    baseBranch: "main",
    title: "PR",
  },
  { type: "updatePullRequest", expectedRepositoryId: "7", number: 1, title: "Updated" },
  { type: "getPullRequest", number: 1, expectedRepositoryId: "7" },
  { type: "mergePullRequest", number: 1, expectedHeadSha: sha, expectedBaseBranch: "main" },
  { type: "listOpenMergeRequests", targetBranch: "main" },
  { type: "getCollaboratorPermission", login: "writer", userId: "7" },
  { type: "getMemberAccessLevel", userId: "7" },
  { type: "readCommitChecks", expectedRepositoryId: "7", sha },
  { type: "readFailedJobDetails", id: "job-1", expectedRepositoryId: "7" },
  { type: "listCiJobArtifacts", id: "job-1", expectedRepositoryId: "7" },
  {
    type: "uploadCiArtifacts",
    id: "job-1",
    expectedRepositoryId: "7",
    scope: "run:4",
    artifactIds: ["5"],
    uploadUrl: "https://control.example/api/ci-artifact-upload/a?token=t",
    filename: "ci-artifacts-run-4.zip",
    maxBytes: 1024,
  },
  { type: "gitlabBotIdentity" },
  { type: "gitlabBotCoverage", userId: "7" },
  { type: "gitlabBotProjects", coverage: [{ kind: "group", path: "team" }] },
  { type: "gitlabProjectLookup", path: "team/app" },
];
const builders = {
  listForgeItems: () => ({ ok: true, value: { items: [forgeItem] } }),
  readForgeItem: () => ({ ok: true, value: readForgeItem }),
  resolveUser: (command) => ({ ok: true, value: { userId: "42", login: command.op.login } }),
  readConversation: () => ({ ok: true, value: { messages: [], truncated: false } }),
  getPostingIdentity: () => ({ ok: true, value: { authorId: "42", login: "unc-forge[bot]" } }),
  getCommentTarget: () => ({
    ok: true,
    value: { exists: true, confidential: false, state: "open", locked: false },
  }),
  postComment: () => ({ ok: true, value: receipt }),
  updateComment: (command) => ({
    ok: true,
    value: { ...receipt, commentId: command.op.commentId },
  }),
  deleteComment: () => ({ ok: true, value: { status: "deleted" } }),
  addReaction: () => ({ ok: true, value: { reactionId: "23" } }),
  removeReaction: () => ({ ok: true, value: { status: "alreadyAbsent" } }),
  findCommentByMarker: () => ({ ok: true, value: { status: "found", comment: receipt } }),
  resolveTagCommit: () => ({ ok: true, value: { sha, annotated: true } }),
  listOpenPullRequestsByHead: () => ({
    ok: true,
    value: {
      pullRequests: [{ number: 1, headSha: sha, headRepository: { id: "8", fullPath: "o/r" } }],
      truncated: false,
    },
  }),
  getPullRequestTarget: () => ({ ok: true, value: { ...pr, headRepository: null } }),
  probe: (command) => ({
    ok: true,
    value: { gitProvider: command.provider, defaultBranch: "main" },
  }),
  validateCredentials: () => ({ ok: true, value: { login: null, email: null } }),
  verifyGitPatRepository: () => ({ ok: true, value: { denied: "unverified" } }),
  checkBranch: (command) => ({ ok: true, value: { exists: command.op.branch === "main" } }),
  pushBranch: (command) => ({
    ok: true,
    value: { branchName: command.op.branchName, tipSha: sha },
  }),
  findWebhookRegistration: () => ({ ok: true, value: { id: null } }),
  registerWebhook: () => ({ ok: true, value: { id: "hook-1" } }),
  updateWebhookEvents: () => ({ ok: true, value: null }),
  deleteWebhook: () => ({ ok: true, value: null }),
  listRepoFiles: () => ({ ok: true, value: { files: [], truncated: false } }),
  findPullRequests: () => ({ ok: true, value: [pr] }),
  createPullRequest: () => ({
    ok: true,
    value: {
      id: pr.id,
      number: 1,
      webUrl: pr.webUrl,
      headSha: sha,
      sourceRepositoryId: pr.sourceRepositoryId,
      targetRepositoryId: pr.targetRepositoryId,
    },
  }),
  updatePullRequest: () => ({ ok: true, value: null }),
  getPullRequest: () => ({ ok: true, value: pr }),
  mergePullRequest: () => ({ ok: true, value: pr }),
  listOpenMergeRequests: () => ({ ok: true, value: [] }),
  getCollaboratorPermission: (command) => ({
    ok: true,
    value: { permission: "write", userId: command.op.userId },
  }),
  getMemberAccessLevel: () => ({ ok: true, value: { accessLevel: 30 } }),
  readCommitChecks: () => ({
    ok: true,
    value: { status: "ok", items: [], settlements: [], failedJobs: [] },
  }),
  readFailedJobDetails: () => ({ ok: true, value: { annotations: [] } }),
  listCiJobArtifacts: () => ({
    ok: true,
    value: { scope: "run:4", artifacts: [], totalCount: 0, truncated: false },
  }),
  uploadCiArtifacts: () => ({ ok: true, value: { sizeBytes: 0, included: [], omitted: [] } }),
  gitlabBotIdentity: () => ({
    ok: true,
    value: { userId: "7", username: "group_1_bot_x", bot: true, tokenExpiresAt: null },
  }),
  gitlabBotCoverage: () => ({ ok: true, value: { memberships: [] } }),
  gitlabBotProjects: () => ({ ok: true, value: { projects: [], nextCursor: null } }),
  gitlabProjectLookup: (command) => ({
    ok: true,
    value: { id: "42", pathWithNamespace: command.op.path, defaultBranch: "main" },
  }),
  checkUserPushAccess: () => ({ ok: true, value: { allowed: true } }),
  branch_rules: () => ({ ok: true, value: { requiresSignedCommits: null } }),
  checkStartBranch: () => ({
    ok: true,
    value: {
      signing: { ok: true, value: { requiresSignedCommits: null } },
      existence: { ok: true, value: { exists: true } },
    },
  }),
  request_reviewers: () => ({ ok: true, value: null }),
} satisfies Required<FakeProviderOpResults>;
function provider(op: ProviderOperation): Extract<RuntimeCommandBody, { type: "ProviderOp" }> {
  return {
    authScheme: "github_token",
    type: "ProviderOp",
    provider: "github",
    repoUrl: "https://github.com/o/r",
    token: TEST_SEALED_ENVELOPE,
    deadlineMs: 20_000,
    op,
  };
}
const refresh: Extract<RuntimeCommandBody, { type: "McpOAuthRefresh" }> = {
  type: "McpOAuthRefresh",
  integrationId: "integration",
  serverUrl: "https://customer.example/mcp",
  clientId: "client",
  refreshToken: {
    ...TEST_SEALED_ENVELOPE,
    bind: { purpose: "mcp-oauth-refresh", target: "https://customer.example/mcp", label: "" },
  },
};

describe("checked fake runtime results", () => {
  it("binds real-runtime publication REST to observed backing repository refs", async () => {
    const rest = await startForgeRest("github", "o/r");
    try {
      const refs = new Map<string, string>();
      rest.setBranchHeadReader((branch) => refs.get(branch) ?? null);
      const create = () =>
        fetch(`${rest.origin}/repos/o/r/pulls`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Real branch", head: "topic", base: "main" }),
        });
      expect((await create()).status).toBe(422);
      expect(rest.getPullRequests()).toEqual([]);
      rest.reserveIssueNumber(1);
      refs.set("topic", sha);
      const created = await create();
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({ number: 2, head: { ref: "topic", sha } });
      const missing = await fetch(`${rest.origin}/repos/o/r/pulls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Missing ref", head: "missing", base: "release" }),
      });
      expect(missing.status).toBe(422);
      expect(rest.getPullRequests()).toEqual([2]);
      expect(rest.getPullRequest(2)).toMatchObject({ headBranch: "topic", targetBranch: "main" });
      expect(rest.getPullRequestText()).toMatchObject({ title: "Real branch" });
      refs.set("topic", "b".repeat(40));
      const results = { ProviderOp: forgeRuntimeResults(rest) };
      expect(
        await buildFakeRuntimeResult(
          provider({ type: "getPullRequestTarget", number: 2, expectedRepositoryId: "7" }),
          results,
        ),
      ).toMatchObject({
        ok: true,
        value: { headSha: "b".repeat(40), headRepository: { id: "7", fullPath: "o/r" } },
      });
      const succeeded = {
        status: "ok" as const,
        items: [],
        failedJobs: [],
        settlements: [
          {
            kind: "completed" as const,
            succeeded: ["tests"],
            failed: [],
            failedJobs: [],
            cleared: [],
          },
        ],
      };
      rest.setChecks(succeeded, sha);
      rest.setChecks(
        {
          ...succeeded,
          settlements: [
            { kind: "completed", succeeded: [], failed: ["tests"], failedJobs: [], cleared: [] },
          ],
        },
        "b".repeat(40),
      );
      rest.setChecks({ status: "unknown" });
      expect(
        await buildFakeRuntimeResult(
          provider({ type: "readCommitChecks", expectedRepositoryId: "7", sha }),
          results,
        ),
      ).toMatchObject({ ok: true, value: { settlements: [{ succeeded: ["tests"], failed: [] }] } });
      expect(
        await buildFakeRuntimeResult(
          provider({ type: "readCommitChecks", expectedRepositoryId: "7", sha: "b".repeat(40) }),
          results,
        ),
      ).toMatchObject({ ok: true, value: { settlements: [{ succeeded: [], failed: ["tests"] }] } });
      expect(
        await buildFakeRuntimeResult(
          provider({ type: "readCommitChecks", expectedRepositoryId: "7", sha: "c".repeat(40) }),
          results,
        ),
      ).toMatchObject({ ok: true, value: { status: "unknown" } });
      expect(() => {
        rest.setChecks(succeeded, "not-a-head");
      }).toThrow("Invalid check inventory head");
      rest.setRepositoryId(8);
      expect(
        await buildFakeRuntimeResult(
          provider({ type: "getPullRequestTarget", number: 2, expectedRepositoryId: "7" }),
          results,
        ),
      ).toMatchObject({ ok: false, error: { class: "repository_identity_mismatch" } });
      refs.delete("topic");
      expect((await fetch(`${rest.origin}/repos/o/r/pulls/2`)).status).toBe(404);
    } finally {
      await rest.close();
    }
  });

  it("covers every provider operation with an operation-specific builder", () => {
    expect(operations.map((op) => op.type).sort()).toEqual(
      providerOperationSchema.options.map((schema) => schema.shape.type.value).sort(),
    );
    expect(Object.keys(builders).sort()).toEqual(operations.map((op) => op.type).sort());
    for (const op of operations) {
      expect(buildFakeRuntimeResult(provider(op), { ProviderOp: builders })).toMatchObject({
        ok: true,
      });
    }
    expect(
      buildFakeRuntimeResult(provider({ type: "checkBranch", branch: "missing" }), {
        ProviderOp: builders,
      }),
    ).toEqual({ ok: true, value: { exists: false } });
  });

  it.each(operations)("requires an explicit builder for ProviderOp.$type", (op) => {
    expect(() => buildFakeRuntimeResult(provider(op))).toThrow(
      `ProviderOp.${op.type} result builder`,
    );
    expect(() => buildFakeRuntimeResult(provider(op), { ProviderOp: {} })).toThrow(
      `ProviderOp.${op.type} result builder`,
    );
  });

  it("refuses an undefined builder result and a result for another operation", () => {
    expect(() =>
      buildFakeRuntimeResult(provider({ type: "probe" }), {
        ProviderOp: { probe: () => undefined },
      }),
    ).toThrow("ProviderOp.probe result builder");
    // Invalid wire data reaches the decoder without a static result type.
    const wrong: object = { ProviderOp: { probe: () => ({ ok: true, value: { exists: true } }) } };
    expect(() =>
      buildFakeRuntimeResult(provider({ type: "probe" }), wrong as FakeRuntimeResults),
    ).toThrow();
  });

  it("awaits and validates asynchronous provider fixture responses", async () => {
    await expect(
      buildFakeRuntimeResult(provider({ type: "probe" }), {
        ProviderOp: {
          probe: () =>
            Promise.resolve({ ok: true, value: { gitProvider: "gitlab", defaultBranch: "main" } }),
        },
      }),
    ).resolves.toEqual({ ok: true, value: { gitProvider: "gitlab", defaultBranch: "main" } });
    const invalid: object = {
      ProviderOp: { probe: () => Promise.resolve({ ok: true, value: { exists: true } }) },
    };
    await expect(
      buildFakeRuntimeResult(provider({ type: "probe" }), invalid as FakeRuntimeResults),
    ).rejects.toThrow();
    await expect(
      buildFakeRuntimeResult(provider({ type: "probe" }), {
        ProviderOp: { probe: () => Promise.resolve(undefined) },
      }),
    ).rejects.toThrow("result builder");
  });

  it("preserves checked provider failures", () => {
    expect(
      buildFakeRuntimeResult(
        provider({ type: "getPullRequest", number: 1, expectedRepositoryId: "7" }),
        {
          ProviderOp: {
            getPullRequest: () => ({
              ok: false,
              error: { class: "unauthorized", message: "Rejected", httpStatus: 401 },
            }),
          },
        },
      ),
    ).toEqual({
      ok: false,
      error: { class: "unauthorized", message: "Rejected", httpStatus: 401 },
    });
  });

  it("requires a refresh builder and validates its sealed success and failure results", () => {
    expect(() => buildFakeRuntimeResult(refresh)).toThrow("McpOAuthRefresh result builder");
    expect(() => buildFakeRuntimeResult(refresh, { McpOAuthRefresh: () => undefined })).toThrow(
      "McpOAuthRefresh result builder",
    );
    const accessToken = {
      ...TEST_SEALED_ENVELOPE,
      bind: { purpose: "mcp-oauth-access" as const, target: refresh.serverUrl, label: "" },
    };
    const result = {
      ok: true as const,
      value: { accessToken, refreshToken: null, expiresAt: null },
    };
    expect(buildFakeRuntimeResult(refresh, { McpOAuthRefresh: () => result })).toEqual(result);
    const failed = {
      ok: false as const,
      error: { class: "invalid_grant" as const, message: "Reconnect" },
    };
    expect(buildFakeRuntimeResult(refresh, { McpOAuthRefresh: () => failed })).toEqual(failed);
    const unsealed: object = {
      McpOAuthRefresh: () => ({
        ok: true,
        value: { accessToken: "plaintext", refreshToken: null, expiresAt: null },
      }),
    };
    expect(() => buildFakeRuntimeResult(refresh, unsealed as FakeRuntimeResults)).toThrow();
  });

  it("keeps plain ACKs available to commands without required results", () => {
    expect(
      buildFakeRuntimeResult({ type: "ListWorktrees", checkPaths: ["/workspace"] }),
    ).toBeUndefined();
  });
});

async function connectResultFixture(results?: FakeRuntimeResults, ackCommands = true) {
  const kbsRequests: string[] = [];
  const http = createServer((request, response) => {
    kbsRequests.push(request.url ?? "");
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/api/kbs/v0/auth") {
      response.setHeader(
        "Set-Cookie",
        "kbs-session-id=fixture-session; Path=/api/kbs/v0; HttpOnly",
      );
      response.end(
        JSON.stringify({ nonce: Buffer.alloc(32, 7).toString("base64url"), "extra-params": "" }),
      );
    } else if (request.url === "/api/kbs/v0/attest") {
      response.end(
        JSON.stringify({
          token: "synthetic-token",
          accountId: "fixture-account",
        }),
      );
    } else if (request.url === "/api/kbs/v0/resource/fixture-account/account-key/current") {
      response.end(JSON.stringify({ accountId: "fixture-account", keys: [] }));
    } else response.writeHead(404).end();
  });
  const server = new WebSocketServer({ server: http });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Runtime fixture did not bind");
  let connected = false;
  let peer: WebSocket | undefined;
  const acknowledgements = new Map<string, CommandAckMessage>();
  const serverErrors: string[] = [];
  server.on("connection", (socket) => {
    peer = socket;
    socket.on("message", (raw) => {
      void (async () => {
        const text = Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.from(raw).toString("utf8");
        const json: object = JSON.parse(text) as object;
        const signal = signalEnvelopeSchema.safeParse(json);
        if (signal.success && signal.data.signal.type === "Handshake") {
          const handshake = signal.data.signal;
          if (handshake.admission.kind !== "local") throw new Error("Expected local admission");
          expect(handshake.admission.admissionToken).toBe("synthetic-token");
          expect(handshake).not.toHaveProperty("apiKey");
          const popChallenge = await hpkeNode.sealBytes(
            handshake.admission.runtimePublicKey,
            new Uint8Array(32).fill(7),
            ADMISSION_POP_INFO,
            handshake.connectionId,
          );
          socket.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "handshakeAck",
              maxAgentFileBytes: 1073741824,
              connectionId: handshake.connectionId,
              popChallenge,
            }),
          );
        } else if (admissionProofSchema.safeParse(json).success) {
          expect(admissionProofSchema.parse(json)).toMatchObject({
            admissionToken: "synthetic-token",
            pop: Buffer.alloc(32, 7).toString("base64url"),
          });
          connected = true;
        } else {
          const ack = commandAckSchema.safeParse(json);
          if (ack.success) acknowledgements.set(ack.data.commandId, ack.data);
        }
      })().catch((error) => {
        serverErrors.push(String(error));
        socket.close();
      });
    });
  });
  const runtimeId = ulid();
  const runtime = await connectFakeRuntime(
    {
      account: { get: { query: () => Promise.resolve({ id: "fixture-account" }) } },
      runtime: {
        create: { mutate: () => Promise.resolve({ id: runtimeId, apiKey: "synthetic-key" }) },
        list: { query: () => Promise.resolve([{ id: runtimeId, socketConnected: connected }]) },
        repositoryStatus: { query: () => Promise.resolve({ connected: true }) },
      },
    },
    `http://127.0.0.1:${String(address.port)}`,
    { results, ackCommands },
  );
  expect(kbsRequests).toEqual([
    "/api/kbs/v0/auth",
    "/api/kbs/v0/attest",
    "/api/kbs/v0/resource/fixture-account/account-key/current",
  ]);
  return {
    runtime,
    serverErrors,
    send: async (command: RuntimeCommandBody) => {
      const commandId = ulid();
      peer?.send(
        JSON.stringify({ v: RUNTIME_PROTOCOL_VERSION, kind: "command", commandId, command }),
      );
      await expect.poll(() => acknowledgements.has(commandId), { timeout: 10_000 }).toBe(true);
      const ack = acknowledgements.get(commandId);
      if (!ack) throw new Error("Missing command ACK");
      return ack;
    },
    dispose: async () => {
      await runtime.close().catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      await new Promise<void>((resolve, reject) =>
        http.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    },
  };
}

describe("fake runtime result ACKs", () => {
  it("prepares its handshake key before opening an unauthenticated socket", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Runtime fixture did not bind");
    const entered = Promise.withResolvers<undefined>();
    const preparation =
      Promise.withResolvers<Awaited<ReturnType<typeof hpkeNode.generateAccountKeyPair>>>();
    const generate = vi.spyOn(hpkeNode, "generateAccountKeyPair").mockImplementationOnce(() => {
      entered.resolve(undefined);
      return preparation.promise;
    });
    const connecting = connectFakeRuntime(
      {
        account: { get: { query: () => Promise.resolve({ id: "fixture-account" }) } },
        runtime: {
          create: { mutate: () => Promise.resolve({ id: ulid(), apiKey: "synthetic-key" }) },
          list: { query: () => Promise.resolve([]) },
          repositoryStatus: { query: () => Promise.resolve({ connected: true }) },
        },
      },
      `http://127.0.0.1:${String(address.port)}`,
    );
    const refused = expect(connecting).rejects.toThrow("fixture key preparation failed");
    try {
      await entered.promise;
      expect(server.clients.size).toBe(0);
    } finally {
      preparation.reject(new Error("fixture key preparation failed"));
      await refused;
      generate.mockRestore();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  });
  for (const ackCommands of [true, false]) {
    it.each([provider({ type: "probe" }), refresh])(
      "rejects missing $type builders with ackCommands=" + String(ackCommands),
      async (command) => {
        const fixture = await connectResultFixture(undefined, ackCommands);
        try {
          const ack = await fixture.send(command);
          expect(ack.accepted).toBe(false);
          expect(ack.result).toBeUndefined();
          expect(ack.error).toContain("result builder");
          expect(() => {
            fixture.runtime.assertNoErrors();
          }).toThrow("result builder");
          expect(() => fixture.runtime.commands()).toThrow("result builder");
          await expect(fixture.runtime.close()).rejects.toThrow("result builder");
          expect(fixture.serverErrors).toEqual([]);
        } finally {
          await fixture.dispose();
        }
      },
    );
  }

  it("sends accepting ACKs with checked operation-specific results", async () => {
    const fixture = await connectResultFixture({
      ProviderOp: builders,
      McpOAuthRefresh: () => ({
        ok: false,
        error: { class: "invalid_grant", message: "Reconnect" },
      }),
    });
    try {
      expect(await fixture.send(provider({ type: "probe" }))).toMatchObject({
        accepted: true,
        result: { ok: true, value: { gitProvider: "github", defaultBranch: "main" } },
      });
      expect(await fixture.send(refresh)).toMatchObject({
        accepted: true,
        result: { ok: false, error: { class: "invalid_grant", message: "Reconnect" } },
      });
      fixture.runtime.assertNoErrors();
      expect(fixture.serverErrors).toEqual([]);
    } finally {
      await fixture.dispose();
    }
  });
});
