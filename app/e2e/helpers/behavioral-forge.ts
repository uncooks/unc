/**
 * Reusable running-app forge fixture, no Vitest imports.
 * connectForge(client, origin, {projectId, workflowId, provider, unique})
 * seeds the gated
 * CP fixture, starts loopback provider REST and connects a schema-checked fake runtime or a supplied real execution runtime. All ingress goes through the real signed HTTP routes. API:
 * issue/comment/pr/push/pipeline build mutable provider payloads; deliver signs and
 * posts exact bytes; inspect returns task/channel/outbox facts; route drains pending
 * deliveries; rest.comments/rest.requests expose provider evidence. close owns its REST server and any runtime it created. REST supports immutable repository identity, comment CRUD/list+markers,
 * PR lookup and per-user write access. rest.setPermission(userId, level),
 * setConfidential(bool), setRepositoryId(id), setPullRequests(numbers), setHead(...)
 * configure live reads. seed exposes repo/id/signing facts; writerId is the mapped
 * human and runtime exposes the connected fake. The runtime is bound
 * for immediate routed-task start; real execution fixtures order scripts at the bridge.
 * The fake runtime bridges wire operations to REST; it does not exercise Rust HTTP.
 * Playwright sets UNC_FORGE_FAKE=1 with E2E_DB=pglite|postgres. A manually started app
 * needs both flags; UNC_FORGE_FAKE=0 is the negative control (seeding is refused).
 */
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { z } from "zod";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import {
  PINNED_GITLAB_CI,
  PINNED_PUBLICATION_CAPABILITY,
  readCommitChecksValueSchema,
  providerOpResultSchemas,
  type ProviderOpResult,
} from "@/server/runtime/protocol";
import type { PullRequestStatus } from "@/server/git/schemas";
import { forgeOperationValueSchemas } from "@/server/git/forge-schemas";
import type { RuntimeProviderBridge } from "../harness/runtime-provider-bridge";
import { connectFakeRuntime, type FakeRuntime, type FakeProviderOpResults } from "./fake-runtime";
import type { createTrpcClient } from "./trpc-client";

export const FORGE_SHA = "a".repeat(40);
const object = (value: JsonValue | undefined): JsonObject =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};
const scalar = (value: JsonValue | undefined): string => {
  if (typeof value !== "string" && typeof value !== "number")
    throw new Error("Expected forge scalar");
  return String(value);
};

interface Comment {
  targetNumber: number;
  targetKind: "issue" | "pr";
  id: number;
  body: string;
  user: { id: number; login: string; username: string };
  html_url: string;
  web_url: string;
}
interface RequestRecord {
  method: string;
  path: string;
  body: JsonObject;
}

export async function startForgeRest(
  provider: "github" | "gitlab",
  repoPath: string,
  initialRepositoryId = 7,
) {
  const comments: Comment[] = [];
  let nextCommentId = 1000;
  const requests: RequestRecord[] = [];
  const permissions = new Map<string, number>([
    ["1", 40],
    ["2", 40],
    ["3", 40],
  ]);
  const repoUrl = `https://${provider === "github" ? "github.com" : "gitlab.com"}/${repoPath}`;
  let confidential = false;
  let botLogin = "unc-e2e-forge[bot]";
  let repositoryId = initialRepositoryId;
  let pullRequests: number[] = [];
  const issueNumbers = new Set<number>();
  let headSha = FORGE_SHA;
  let headBranch = "feature/test";
  let targetBranch = "main";
  let prState: PullRequestStatus["state"] = "open";
  let mergeable: boolean | null = true;
  let mergeCommitSha: string | null = null;
  let terminalAt: string | null = null;
  let prTitle = "Fixture PR";
  let prBody = "Fixture PR";
  let branchHeadReader: ((branch: string) => string | null) | undefined;
  const refreshHead = () => {
    if (!branchHeadReader) return true;
    const current = branchHeadReader(headBranch);
    if (!current) return false;
    if (!/^[a-f0-9]{40}$/.test(current)) throw new Error("Invalid backing repository ref");
    headSha = current;
    return true;
  };
  let inventory = readCommitChecksValueSchema.parse({
    status: "ok",
    items: [],
    settlements: [],
    failedJobs: [],
  });
  const headInventories = new Map<string, z.output<typeof readCommitChecksValueSchema>>();
  const logs = new Map<string, string>();
  const tags = new Map<string, string>([["fixture", FORGE_SHA]]);
  const boundOperations: {
    type: string;
    host: string;
    expectedRepositoryId: string;
    refused: boolean;
  }[] = [];
  const pr = (number: number) => ({
    id: 501,
    iid: number,
    number,
    state: prState,
    html_url: `${repoUrl}/pull/${String(number)}`,
    web_url: `${repoUrl}/-/merge_requests/${String(number)}`,
    title: prTitle,
    body: prBody,
    description: prBody,
    mergeable,
    mergeable_state: mergeable === null ? "unknown" : mergeable ? "clean" : "dirty",
    merge_status:
      mergeable === null ? "checking" : mergeable ? "can_be_merged" : "cannot_be_merged",
    detailed_merge_status: mergeable === null ? "checking" : mergeable ? "mergeable" : "conflict",
    target_branch: targetBranch,
    source_branch: headBranch,
    sha: headSha,
    source_project_id: repositoryId,
    target_project_id: repositoryId,
    head: { ref: headBranch, sha: headSha, repo: { id: repositoryId, full_name: repoPath } },
    base: { ref: targetBranch, repo: { id: repositoryId, full_name: repoPath } },
    merged_at: prState === "merged" ? terminalAt : null,
    closed_at: prState === "closed" ? terminalAt : null,
    merge_commit_sha: mergeCommitSha,
  });
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString();
      const body = raw ? object(JSON.parse(raw) as JsonValue) : {};
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const path = decodeURIComponent(url.pathname);
      const method = request.method ?? "GET";
      requests.push({ method, path: url.pathname + url.search, body });
      const json = (status: number, value: JsonValue) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (/^\/app\/installations\/\d+\/access_tokens$/.test(path)) {
        json(201, {
          token: `forge-e2e-installation-token-${path.split("/")[3] ?? "0"}`,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: object(body.permissions),
          repository_selection: "selected",
          repositories: [{ id: repositoryId }],
        });
        return;
      }
      const appPermissions = {
        contents: "write",
        metadata: "read",
        issues: "write",
        pull_requests: "write",
        administration: "read",
        actions: "read",
        checks: "read",
        workflows: "write",
        statuses: "read",
        deployments: "read",
        emails: "read",
      };
      if (path === "/app") {
        json(200, {
          id: 4701,
          slug: botLogin.replace(/\[bot\]$/, ""),
          name: "Forge fixture",
          html_url: "https://github.com/apps/unc-e2e-forge",
          owner: { login: "e2e", type: "Organization" },
          permissions: appPermissions,
          events: [
            "issues",
            "issue_comment",
            "pull_request",
            "pull_request_review",
            "pull_request_review_comment",
            "push",
            "check_run",
            "check_suite",
            "workflow_run",
            "workflow_job",
            "release",
            "create",
            "deployment",
            "deployment_status",
            "status",
          ],
        });
        return;
      }
      const installation = /^\/app\/installations\/(\d+)$/.exec(path);
      if (installation) {
        json(200, {
          id: Number(installation[1]),
          account: { login: "e2e", type: "Organization" },
          repository_selection: "selected",
          suspended_at: null,
          permissions: appPermissions,
        });
        return;
      }
      if (path === "/installation/repositories") {
        json(200, {
          total_count: 1,
          repositories: [
            {
              id: repositoryId,
              full_name: repoPath,
              name: repoPath.split("/")[1] ?? "forge",
              private: false,
              default_branch: "main",
            },
          ],
        });
        return;
      }
      const base = provider === "github" ? `/repos/${repoPath}` : `/api/v4/projects/`;
      const githubById = `/repositories/${String(initialRepositoryId)}`;
      let suffix: string;
      if (provider === "github")
        suffix = path.startsWith(base)
          ? path.slice(base.length)
          : path === githubById || path.startsWith(`${githubById}/`)
            ? path.slice(githubById.length)
            : path;
      else {
        const project = [repoPath, String(initialRepositoryId)].find(
          (id) => path === base + id || path.startsWith(`${base}${id}/`),
        );
        suffix = project ? path.slice((base + project).length) : path;
      }
      if (suffix === "") {
        json(200, {
          id: repositoryId,
          full_name: repoPath,
          path_with_namespace: repoPath,
          html_url: repoUrl,
          web_url: repoUrl,
          default_branch: "main",
        });
        return;
      }
      if (/\/(collaborators\/[^/]+\/permission|members\/all\/\d+)$/.test(suffix)) {
        const id =
          suffix.split("/").at(-1) === "permission"
            ? (url.searchParams.get("userId") ?? "1")
            : (suffix.split("/").at(-1) ?? "1");
        const access = permissions.get(id) ?? 0;
        json(200, {
          permission: access >= 30 ? "write" : "read",
          user: { id: Number(id) },
          access_level: access,
        });
        return;
      }
      if (path === "/user" || path === "/api/v4/user" || path.startsWith("/users/")) {
        json(200, { id: 42, login: botLogin, username: "unc-e2e-forge", type: "Bot" });
        return;
      }
      const target = /^\/(issues|pulls|merge_requests)\/(\d+)$/.exec(suffix);
      if (target) {
        if (target[1] !== "issues" && !refreshHead()) {
          json(404, { message: "Backing pull request head is missing" });
          return;
        }
        if (target[1] !== "issues" && (method === "PATCH" || method === "PUT")) {
          if (body.state === "closed" || body.state_event === "close") {
            if (prState === "open") {
              prState = "closed";
              terminalAt = new Date().toISOString();
            }
          }
          if (typeof body.title === "string") prTitle = body.title;
          if (typeof (body.body ?? body.description) === "string")
            prBody = scalar(body.body ?? body.description);
        }
        json(
          200,
          target[1] === "issues"
            ? {
                id: 100,
                iid: Number(target[2]),
                number: Number(target[2]),
                state: "open",
                confidential: confidential && Number(target[2]) === 1,
                locked: false,
                title: "Fixture issue",
              }
            : pr(Number(target[2])),
        );
        return;
      }
      if (suffix === "/pulls" || suffix === "/merge_requests") {
        if (method === "POST") {
          const number = Math.max(0, ...pullRequests, ...issueNumbers) + 1;
          const nextBranch = scalar(body.head ?? body.source_branch);
          const observedHead = branchHeadReader?.(nextBranch);
          if (branchHeadReader && !observedHead) {
            json(422, { message: "Backing source branch is missing" });
            return;
          }
          if (observedHead && !/^[a-f0-9]{40}$/.test(observedHead))
            throw new Error("Invalid backing repository ref");
          prTitle = scalar(body.title);
          prBody = scalar(body.body ?? body.description ?? "");
          headBranch = nextBranch;
          targetBranch = scalar(body.base ?? body.target_branch);
          headSha = observedHead ?? headSha;
          pullRequests.push(number);
          json(201, pr(number));
          return;
        }
        if (pullRequests.length && !refreshHead()) {
          json(404, { message: "Backing pull request head is missing" });
          return;
        }
        json(200, pullRequests.map(pr));
        return;
      }
      const collection = /\/(issues\/\d+\/comments|(?:issues|merge_requests)\/\d+\/notes)$/.test(
        suffix,
      );
      const member = /\/(?:issues\/comments|(?:issues|merge_requests)\/\d+\/notes)\/(\d+)$/.exec(
        suffix,
      );
      const targetNumber = Number(/\/(?:issues|merge_requests)\/(\d+)/.exec(suffix)?.[1] ?? 1);
      if (collection && method === "GET") {
        json(
          200,
          comments
            .filter((comment) => comment.targetNumber === targetNumber)
            .map((comment) => ({ ...comment, author: comment.user })),
        );
        return;
      }
      if (collection && method === "POST") {
        const id = nextCommentId++;
        const comment: Comment = {
          targetNumber,
          targetKind:
            suffix.startsWith("/merge_requests") ||
            (provider === "github" && pullRequests.includes(targetNumber))
              ? "pr"
              : "issue",
          id,
          body: scalar(body.body ?? ""),
          user: { id: 42, login: botLogin, username: "unc-e2e-forge" },
          html_url: `${repoUrl}/issues/${String(targetNumber)}#issuecomment-${String(id)}`,
          web_url: `${repoUrl}/-/issues/${String(targetNumber)}#note_${String(id)}`,
        };
        comments.push(comment);
        json(201, { ...comment, author: comment.user });
        return;
      }
      if (member) {
        const comment = comments.find((row) => row.id === Number(member[1]));
        if (!comment) {
          json(404, { message: "Not found" });
          return;
        }
        if (method === "DELETE") {
          comments.splice(comments.indexOf(comment), 1);
          response.writeHead(204);
          response.end();
          return;
        }
        if (method === "PATCH" || method === "PUT") comment.body = scalar(body.body ?? "");
        json(200, { ...comment, author: comment.user });
        return;
      }
      if (suffix.includes("/reactions") || suffix.includes("/award_emoji")) {
        if (method === "DELETE") {
          response.writeHead(204);
          response.end();
          return;
        }
        if (method === "GET") {
          json(200, []);
          return;
        }
        json(201, {
          id: 23,
          content: body.content ?? "+1",
          name: body.name ?? "thumbsup",
          user: { id: 42 },
        });
        return;
      }
      if (suffix.startsWith("/git/ref/tags/")) {
        const sha = tags.get(suffix.split("/").at(-1) ?? "");
        if (!sha) {
          json(404, { message: "Unknown tag" });
          return;
        }
        json(200, { ref: "refs/tags/fixture", object: { type: "commit", sha } });
        return;
      }
      if (suffix.startsWith("/git/tags/")) {
        json(200, { object: { type: "commit", sha: FORGE_SHA } });
        return;
      }
      if (suffix.startsWith("/repository/tags/")) {
        const sha = tags.get(suffix.split("/").at(-1) ?? "");
        if (!sha) {
          json(404, { message: "Unknown tag" });
          return;
        }
        json(200, { name: "fixture", message: "Fixture annotation", commit: { id: sha } });
        return;
      }
      if (suffix.endsWith("/hooks") || /\/hooks\/\d+$/.test(suffix)) {
        json(200, { id: 9 });
        return;
      }
      json(404, { message: "Unscripted forge REST request" });
    })().catch(() => {
      response.writeHead(500);
      response.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    repoUrl,
    repoPath,
    repositoryId: initialRepositoryId,
    provider,
    requests,
    comments,
    boundOperations,
    hasBranch(branch: string) {
      if (!branchHeadReader) return branch === "main";
      return branchHeadReader(branch) !== null;
    },
    setBranchHeadReader(read: (branch: string) => string | null) {
      branchHeadReader = read;
    },
    getInventory: (sha?: string) =>
      (sha ? headInventories.get(sha.toLowerCase()) : undefined) ?? inventory,
    getLog: (id: string) => logs.get(id) ?? "No scripted log",
    getPullRequest: (number: number): PullRequestStatus => ({
      id: "501",
      number,
      state: prState,
      webUrl:
        provider === "github"
          ? `${repoUrl}/pull/${String(number)}`
          : `${repoUrl}/-/merge_requests/${String(number)}`,
      mergeable,
      sourceRepositoryId: String(initialRepositoryId),
      targetRepositoryId: String(initialRepositoryId),
      headBranch,
      headSha,
      targetBranch,
      mergeCommitSha,
      mergedAt: prState === "merged" ? terminalAt : null,
      closedAt: prState === "closed" ? terminalAt : null,
    }),
    getPullRequests: () => [...pullRequests],
    reserveIssueNumber(number: number) {
      if (!Number.isSafeInteger(number) || number < 1 || pullRequests.includes(number))
        throw new Error("Invalid or occupied fixture issue number");
      issueNumbers.add(number);
    },
    setPullRequestState(input: {
      state?: PullRequestStatus["state"];
      mergeable?: boolean | null;
      mergeCommitSha?: string;
      occurredAt?: string;
    }) {
      if (input.state && input.state !== prState)
        terminalAt = input.state === "open" ? null : new Date().toISOString();
      if (input.occurredAt) terminalAt = input.occurredAt;
      prState = input.state ?? prState;
      if ("mergeable" in input) mergeable = input.mergeable ?? null;
      mergeCommitSha = input.mergeCommitSha ?? mergeCommitSha;
    },
    getPullRequestText: () => ({ title: prTitle, body: prBody }),
    setChecks(value: z.input<typeof readCommitChecksValueSchema>, sha?: string) {
      const parsed = readCommitChecksValueSchema.parse(value);
      if (sha !== undefined) {
        if (!/^[a-f0-9]{40}$/i.test(sha)) throw new Error("Invalid check inventory head");
        headInventories.set(sha.toLowerCase(), parsed);
      } else inventory = parsed;
    },
    setJobLog(id: string, text: string) {
      logs.set(id, text);
    },
    setTag(tag: string, sha: string) {
      tags.set(tag, sha);
    },
    setBotLogin(value: string) {
      botLogin = value;
    },
    setConfidential(value: boolean) {
      confidential = value;
    },
    setRepositoryId(value: number) {
      repositoryId = value;
    },
    setPermission(userId: string, access: number) {
      permissions.set(userId, access);
    },
    setPullRequests(numbers: number[]) {
      pullRequests = numbers;
    },
    setHead(input: { sha: string; branch?: string; targetBranch?: string }) {
      headSha = input.sha;
      headBranch = input.branch ?? headBranch;
      targetBranch = input.targetBranch ?? targetBranch;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    },
  };
}

type ForgeRest = Awaited<ReturnType<typeof startForgeRest>>;
/** Checked fake-runtime transport that performs REST reads/writes, including the immutable id read. */
export function forgeRuntimeResults(rest: ForgeRest): FakeProviderOpResults {
  const base =
    rest.provider === "github"
      ? `/repos/${rest.repoPath}`
      : `/api/v4/projects/${encodeURIComponent(rest.repoPath)}`;
  async function request(path: string, method = "GET", body?: object): Promise<JsonObject> {
    const response = await fetch(rest.origin + path, {
      method,
      ...(body
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    if (!response.ok) throw new Error(`Forge fake returned ${String(response.status)} for ${path}`);
    if (response.status === 204) return {};
    return object((await response.json()) as JsonValue);
  }
  const identity = async (expectedRepositoryId = String(rest.repositoryId)) => {
    const row = await request(base);
    return scalar(row.id) === expectedRepositoryId;
  };
  const mismatch = {
    ok: false,
    error: { class: "repository_identity_mismatch", message: "Repository identity mismatch" },
  } as const;
  const targetPath = (target: { kind: "issue" | "pr"; number: number }) =>
    `${base}/${rest.provider === "github" ? "issues" : target.kind === "pr" ? "merge_requests" : "issues"}/${String(target.number)}`;
  const commentsPath = (target: { kind: "issue" | "pr"; number: number }) =>
    `${targetPath(target)}/${rest.provider === "github" ? "comments" : "notes"}`;
  const receipt = (row: JsonObject) => ({
    commentId: scalar(row.id),
    authorId: scalar(object(row.user ?? row.author).id),
    url: scalar(rest.provider === "github" ? row.html_url : row.web_url),
  });
  async function list(path: string) {
    const response = await fetch(rest.origin + path);
    if (!response.ok) throw new Error("Forge fake list failed");
    return z.array(z.record(z.string(), z.json())).parse(await response.json());
  }
  const results: FakeProviderOpResults = {
    probe: async () => ({
      ok: true,
      value: {
        gitProvider: rest.provider,
        defaultBranch: "main",
        repoId: scalar((await request(base)).id),
      },
    }),
    checkUserPushAccess: () => ({ ok: true, value: { allowed: true } }),
    branch_rules: () => ({ ok: true, value: { requiresSignedCommits: null } }),
    checkBranch: () => ({ ok: true, value: { exists: true } }),
    validateCredentials: async () => ({
      ok: true,
      value: {
        login: "alice",
        email: "alice@example.test",
        repoId: scalar((await request(base)).id),
      },
    }),
    getPostingIdentity: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const row = await request(
        rest.provider === "github"
          ? `/users/${op.appSlug ?? "unc-e2e-forge"}[bot]`
          : "/api/v4/user",
      );
      return {
        ok: true,
        value: { authorId: scalar(row.id), login: scalar(row.login ?? row.username) },
      };
    },
    getCommentTarget: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const row = await request(targetPath(op.target));
      return {
        ok: true,
        value: {
          exists: true,
          confidential: row.confidential === true,
          state: "open",
          locked: false,
        },
      };
    },
    postComment: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      return {
        ok: true,
        value: receipt(await request(commentsPath(op.target), "POST", { body: op.body })),
      };
    },
    updateComment: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const path =
        rest.provider === "github"
          ? `${base}/issues/comments/${op.commentId}`
          : `${commentsPath(op.target)}/${op.commentId}`;
      return {
        ok: true,
        value: receipt(
          await request(path, rest.provider === "github" ? "PATCH" : "PUT", { body: op.body }),
        ),
      };
    },
    deleteComment: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      await request(
        rest.provider === "github"
          ? `${base}/issues/comments/${op.commentId}`
          : `${commentsPath(op.target)}/${op.commentId}`,
        "DELETE",
      );
      return { ok: true, value: { status: "deleted" } };
    },
    addReaction: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const row = await request(
        rest.provider === "github"
          ? `${base}/issues/comments/${op.commentId}/reactions`
          : `${commentsPath(op.target)}/${op.commentId}/award_emoji`,
        "POST",
        { content: op.reaction, name: "thumbsup" },
      );
      return { ok: true, value: { reactionId: scalar(row.id) } };
    },
    removeReaction: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      await request(
        rest.provider === "github"
          ? `${base}/reactions/${op.reactionId}`
          : `${commentsPath(op.target)}/${op.commentId}/award_emoji/${op.reactionId}`,
        "DELETE",
      );
      return { ok: true, value: { status: "deleted" } };
    },
    resolveTagCommit: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const row = await request(
        rest.provider === "github"
          ? op.tag
            ? `${base}/git/ref/tags/${encodeURIComponent(op.tag)}`
            : `${base}/git/tags/${op.objectSha ?? FORGE_SHA}`
          : `${base}/repository/tags/${encodeURIComponent(op.tag ?? "fixture")}`,
      );
      if (rest.provider === "github") {
        const objectRow = object(row.object);
        if (objectRow.type === "tag") {
          const tag = await request(`${base}/git/tags/${scalar(objectRow.sha)}`);
          return { ok: true, value: { sha: scalar(object(tag.object).sha), annotated: true } };
        }
        return { ok: true, value: { sha: scalar(objectRow.sha), annotated: true } };
      }
      return { ok: true, value: { sha: scalar(object(row.commit).id), annotated: true } };
    },
    findCommentByMarker: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const rows = await list(commentsPath(op.target));
      const matches = rows.filter(
        (row) =>
          typeof row.body === "string" &&
          row.body.includes(op.marker) &&
          scalar(object(row.user ?? row.author).id) === op.authorId,
      );
      return {
        ok: true,
        value:
          matches.length === 1 && matches[0]
            ? { status: "found", comment: receipt(matches[0]) }
            : { status: matches.length ? "ambiguous" : "notFound" },
      };
    },
    getCollaboratorPermission: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const row = await request(`${base}/collaborators/${op.login}/permission?userId=${op.userId}`);
      return {
        ok: true,
        value: {
          permission: row.permission === "write" ? "write" : "read",
          userId: scalar(object(row.user).id),
        },
      };
    },
    getMemberAccessLevel: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const row = await request(`${base}/members/all/${op.userId}`);
      return { ok: true, value: { accessLevel: Number(row.access_level) } };
    },
    getPullRequestTarget: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const row = await request(
        `${base}/${rest.provider === "github" ? "pulls" : "merge_requests"}/${String(op.number)}`,
      );
      const head = object(row.head);
      return {
        ok: true,
        value: forgeOperationValueSchemas.getPullRequestTarget.parse({
          id: scalar(row.id),
          number: op.number,
          state: rest.getPullRequest(op.number).state,
          webUrl: rest.provider === "github" ? row.html_url : row.web_url,
          mergeable: rest.getPullRequest(op.number).mergeable,
          mergeabilityState:
            rest.getPullRequest(op.number).mergeable === null ? "checking" : "settled",
          targetBranch: object(row.base).ref ?? row.target_branch,
          headBranch: head.ref ?? row.source_branch,
          headSha: head.sha ?? row.sha,
          headRepository: { id: String(rest.repositoryId), fullPath: rest.repoPath },
          mergeCommitSha: rest.getPullRequest(op.number).mergeCommitSha,
          mergedAt: rest.getPullRequest(op.number).mergedAt,
        }),
      };
    },
    listOpenPullRequestsByHead: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const rows = await list(
        `${base}/${rest.provider === "github" ? "pulls" : "merge_requests"}?state=open`,
      );
      return {
        ok: true,
        value: {
          pullRequests: rows.map((row) => ({
            number: Number(row.number ?? row.iid),
            headSha: scalar(object(row.head).sha ?? row.sha),
            headRepository: { id: String(rest.repositoryId), fullPath: rest.repoPath },
          })),
          truncated: false,
        },
      };
    },
    findPullRequests: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      await list(`${base}/${rest.provider === "github" ? "pulls" : "merge_requests"}?state=open`);
      return {
        ok: true,
        value: rest
          .getPullRequests()
          .map(rest.getPullRequest)
          .filter((pr) => pr.headBranch === op.headBranch && pr.targetBranch === op.baseBranch),
      };
    },
    createPullRequest: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const row = await request(
        `${base}/${rest.provider === "github" ? "pulls" : "merge_requests"}`,
        "POST",
        rest.provider === "github"
          ? { title: op.title, body: op.body ?? "", head: op.headBranch, base: op.baseBranch }
          : {
              title: op.title,
              description: op.body ?? "",
              source_branch: op.headBranch,
              target_branch: op.baseBranch,
            },
      );
      const pr = rest.getPullRequest(Number(row.number ?? row.iid));
      return {
        ok: true,
        value: {
          id: pr.id,
          number: pr.number,
          webUrl: pr.webUrl,
          headSha: pr.headSha,
          sourceRepositoryId: String(rest.repositoryId),
          targetRepositoryId: String(rest.repositoryId),
        },
      };
    },
    updatePullRequest: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      await request(
        `${base}/${rest.provider === "github" ? "pulls" : "merge_requests"}/${String(op.number)}`,
        rest.provider === "github" ? "PATCH" : "PUT",
        {
          title: op.title ?? rest.getPullRequestText().title,
          body: op.body ?? rest.getPullRequestText().body,
          ...(op.state === "closed"
            ? rest.provider === "github"
              ? { state: "closed" }
              : { state_event: "close" }
            : {}),
        },
      );
      return { ok: true, value: null };
    },
    getPullRequest: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      await request(
        `${base}/${rest.provider === "github" ? "pulls" : "merge_requests"}/${String(op.number)}`,
      );
      const status = rest.getPullRequest(op.number);
      return {
        ok: true,
        value: { ...status, mergeabilityState: status.mergeable === null ? "checking" : "settled" },
      };
    },
    readCommitChecks: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      const value = rest.getInventory(op.sha);
      // A scoped merge request read names its head pipeline, or proves that it has none.
      const scoped = value.status === "ok" && value.commonPipelineIds && op.pullRequestNumber;
      return { ok: true, value: scoped ? { mrPipelineId: null, ...value } : value };
    },
    readFailedJobDetails: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      return { ok: true, value: { annotations: [], logText: rest.getLog(op.id) } };
    },
    listCiJobArtifacts: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      return {
        ok: true,
        value: { scope: `check:${op.id}`, artifacts: [], totalCount: 0, truncated: false },
      };
    },
    uploadCiArtifacts: async ({ op }) => {
      if (!(await identity(op.expectedRepositoryId))) return mismatch;
      return {
        ok: true,
        value: {
          sizeBytes: 0,
          included: [],
          omitted: op.artifactIds.map((id) => ({ id, name: id, reason: "download_failed" })),
        },
      };
    },
    request_reviewers: () => ({ ok: true, value: null }),
    registerWebhook: () => ({ ok: true, value: { id: "9" } }),
    updateWebhookEvents: () => ({ ok: true, value: null }),
    deleteWebhook: () => ({ ok: true, value: null }),
  };
  // The fake applies the wire's host fence before even the identity REST read.
  // Each operation's result remains validated by the shared runtime schema.
  return Object.fromEntries(
    Object.entries(results).map(([type, build]) => [
      type,
      async (command: Parameters<NonNullable<FakeProviderOpResults["getPullRequest"]>>[0]) => {
        const op = command.op;
        if ("expectedRepositoryId" in op) {
          const refused =
            new URL(command.repoUrl).host !== new URL(rest.repoUrl).host ||
            !(await identity(op.expectedRepositoryId));
          rest.boundOperations.push({
            type,
            host: new URL(command.repoUrl).host,
            expectedRepositoryId: op.expectedRepositoryId,
            refused,
          });
          if (refused) return mismatch;
        }
        const invoke = build as (
          input: typeof command,
        ) => ProviderOpResult | Promise<ProviderOpResult>;
        return providerOpResultSchemas[type as keyof typeof providerOpResultSchemas].parse(
          await invoke(command),
        );
      },
    ]),
  );
}

interface ForgeExecutionRuntime {
  runtimeId: string;
  providerBridge: RuntimeProviderBridge;
  backingRepoUrl: string;
  readBranchHead: (branch: string) => string | null;
}

export async function connectForge<T extends ForgeExecutionRuntime | undefined = undefined>(
  client: ReturnType<typeof createTrpcClient>,
  origin: string,
  input: {
    projectId: string;
    workflowId: string;
    provider: "github" | "gitlab";
    auth?: "app" | "pat";
    unique: string;
    repositoryId?: number;
    executionRuntime?: T;
    activateAutomation?: boolean;
    /** Serve ProviderOps independently while the execution runtime is disconnected. */
    separateProviderRuntime?: boolean;
  },
) {
  const repoPath = `e2e/forge-${input.unique.replaceAll(/[^a-zA-Z0-9]/g, "")}`;
  if (input.executionRuntime && (input.provider !== "github" || (input.auth ?? "pat") !== "pat")) {
    throw new Error("Borrowed execution runtime requires the GitHub PAT fixture");
  }
  const rest = await startForgeRest(input.provider, repoPath, input.repositoryId);
  let ownedRuntime: FakeRuntime | undefined;
  const runtime =
    (!input.separateProviderRuntime ? input.executionRuntime : undefined) ??
    (ownedRuntime = await connectFakeRuntime(client, origin, {
      ackCommands: true,
      capabilities: [
        "repository-bound-reads-v1",
        "repository-bound-branches-v1",
        PINNED_PUBLICATION_CAPABILITY,
        ...PINNED_GITLAB_CI,
      ],
      results: {
        ProviderOp: forgeRuntimeResults(rest),
        RemoveCheckout: () => ({ done: true }),
        InspectGitMergeability: (command) => ({
          headSha: command.expectedHeadSha,
          baseSha: "b".repeat(40),
          mergeable: rest.getPullRequest(1).mergeable !== false,
        }),
        AttachUploads: (command) => ({
          files: command.files.map((file) => ({
            uploadId: file.uploadId,
            path: `/repos/agents/${command.agentId}/${command.projectSlug}/upload/${String(command.taskNumber)}/${file.uploadId}/${file.filename}`,
          })),
        }),
      },
    }));
  if (input.executionRuntime) {
    rest.setBranchHeadReader(input.executionRuntime.readBranchHead);
    input.executionRuntime.providerBridge.setResults(forgeRuntimeResults(rest));
    input.executionRuntime.providerBridge.bindRepository(
      rest.repoUrl,
      input.executionRuntime.backingRepoUrl,
      rest.origin,
    );
  }
  const installationId = Math.floor(Math.random() * 1_000_000_000) + 1;
  const writerId = installationId * 10 + 1;
  rest.setPermission(String(writerId), 40);
  const seed = await client.e2e.seedForgeConnection
    .mutate({
      projectId: input.projectId,
      workflowId: input.workflowId,
      runtimeId: input.executionRuntime?.runtimeId ?? runtime.runtimeId,
      provider: input.provider,
      auth: input.auth,
      linkedGithubPush: input.provider === "github" && input.executionRuntime ? true : undefined,
      installationId,
      fixtureOrigin: rest.origin,
      repoPath,
      repositoryId: String(rest.repositoryId),
      providerUserId: String(writerId),
    })
    .catch(async (error: Error) => {
      try {
        await ownedRuntime?.close();
      } finally {
        await rest.close();
      }
      throw error;
    });
  const codeWorkflow = await client.workflow.get.query({
    projectId: input.projectId,
    id: input.workflowId,
  });
  const converse = await client.workflow.create.mutate({
    projectId: input.projectId,
    name: `Forge-conversation-${input.unique}`,
    coordinatorRoleId: codeWorkflow?.coordinatorRoleId ?? "",
    roleIds: [],
    isCollabWorkflow: true,
  });
  const self = await client.user.getSelf.query();
  const { accountId } = await client.project.get.query({ id: input.projectId });
  const automationRef = { accountId, projectId: input.projectId, remoteId: seed.remoteId };
  const readAutomation = () => client.projectRemotes.forgeAutomation.query(automationRef);
  const { status } = await readAutomation();
  if (!converse || !self || !status.connectionKey || !status.repositoryId)
    throw new Error("Forge automation prerequisites missing");
  const automationInput = {
    connectionKey: status.connectionKey,
    host: status.host,
    repositoryId: status.repositoryId,
  };
  const connectAutomation = async (expectedAuthorityVersion?: string) => {
    const { status: current } = await readAutomation();
    const version = expectedAuthorityVersion ?? current.authorityVersion;
    if (!version) throw new Error("Forge automation authority unavailable");
    return client.projectRemotes.connectForgeAutomation.mutate({
      ...automationRef,
      expectedEpoch: current.epoch,
      expectedAuthorityVersion: version,
      runtimeId: input.executionRuntime?.runtimeId ?? runtime.runtimeId,
      implementWorkflowId: input.workflowId,
      converseWorkflowId: converse.id,
      runAsUserId: self.id,
    });
  };
  if (input.activateAutomation !== false) await connectAutomation();
  if (seed.appSlug) rest.setBotLogin(`${seed.appSlug}[bot]`);
  const actor = (id = writerId): JsonObject =>
    input.provider === "github"
      ? { id, login: id === writerId ? "alice" : `writer${String(id)}`, type: "User" }
      : { id, username: id === writerId ? "alice" : `writer${String(id)}` };
  const repository = {
    id: rest.repositoryId,
    full_name: repoPath,
    html_url: rest.repoUrl,
    default_branch: "main",
    owner: { login: "e2e" },
    name: repoPath.split("/")[1] ?? "forge",
  };
  const project = {
    id: rest.repositoryId,
    path_with_namespace: repoPath,
    web_url: rest.repoUrl,
    git_http_url: `${rest.repoUrl}.git`,
    default_branch: "main",
  };
  const issue = (
    body = "@unc implement this issue",
    userId = writerId,
    confidential = false,
  ): JsonObject =>
    input.provider === "github"
      ? {
          installation: { id: seed.installationId },
          repository,
          sender: actor(userId),
          action: "opened",
          issue: {
            id: 100,
            number: 1,
            title: "Forge fixture issue",
            body,
            state: "open",
            html_url: `${rest.repoUrl}/issues/1`,
            updated_at: new Date().toISOString(),
            user: actor(userId),
            labels: [],
          },
        }
      : {
          object_kind: "issue",
          event_type: "issue",
          project,
          user: actor(userId),
          object_attributes: {
            id: 100,
            iid: 1,
            title: "Forge fixture issue",
            description: body,
            confidential,
            state: "opened",
            action: "open",
            updated_at: new Date().toISOString(),
            author_id: userId,
            url: `${rest.repoUrl}/-/issues/1`,
          },
          labels: [],
        };
  const comment = (
    body = "@unc implement this comment",
    userId = writerId,
    confidential = false,
  ): JsonObject =>
    input.provider === "github"
      ? {
          ...issue("", userId),
          action: "created",
          comment: {
            id: 200 + userId,
            body,
            user: actor(userId),
            updated_at: new Date().toISOString(),
          },
        }
      : {
          object_kind: "note",
          event_type: "note",
          project,
          user: actor(userId),
          issue: { id: 100, iid: 1, title: "Fixture", confidential },
          object_attributes: {
            id: 200 + userId,
            note: body,
            noteable_type: "Issue",
            noteable_id: 100,
            author_id: userId,
            action: "create",
            updated_at: new Date().toISOString(),
          },
        };
  const push = (): JsonObject =>
    input.provider === "github"
      ? {
          installation: { id: seed.installationId },
          repository,
          sender: actor(),
          ref: "refs/heads/feature/test",
          after: FORGE_SHA,
          before: "b".repeat(40),
          deleted: false,
          commits: [{ id: FORGE_SHA }],
        }
      : {
          object_kind: "push",
          checkout_sha: FORGE_SHA,
          project,
          user_id: writerId,
          user_username: "alice",
          ref: "refs/heads/feature/test",
          after: FORGE_SHA,
          before: "b".repeat(40),
          commits: [{ id: FORGE_SHA }],
          total_commits_count: 1,
        };
  return {
    automationInput,
    connectAutomation,
    readAutomation,
    seed,
    rest,
    runtime: (input.executionRuntime ?? runtime) as T extends undefined
      ? FakeRuntime
      : ForgeExecutionRuntime,
    writerId,
    issue,
    comment,
    push,
    prComment: (body: string, number = 1): JsonObject =>
      input.provider === "github"
        ? {
            ...comment(body),
            issue: {
              ...object(issue("").issue),
              number,
              pull_request: { url: `${rest.repoUrl}/pull/${String(number)}` },
              title: "Fixture PR",
              state: "open",
            },
          }
        : {
            ...comment(body),
            issue: null,
            merge_request: {
              iid: number,
              title: "Fixture MR",
              source_branch: "feature/test",
              target_branch: "main",
              last_commit: { id: FORGE_SHA },
            },
            object_attributes: {
              ...object(comment(body).object_attributes),
              noteable_type: "MergeRequest",
            },
          },
    pr: (number = 1): JsonObject =>
      input.provider === "github"
        ? {
            installation: { id: seed.installationId },
            repository,
            sender: actor(),
            action: rest.getPullRequest(number).state === "open" ? "synchronize" : "closed",
            number,
            pull_request: {
              id: 501,
              number,
              title: rest.getPullRequestText().title,
              body: rest.getPullRequestText().body,
              state: rest.getPullRequest(number).state === "open" ? "open" : "closed",
              merged: rest.getPullRequest(number).state === "merged",
              mergeable: rest.getPullRequest(number).mergeable,
              merge_commit_sha: rest.getPullRequest(number).mergeCommitSha,
              merged_at: rest.getPullRequest(number).mergedAt,
              closed_at: rest.getPullRequest(number).closedAt ?? null,
              html_url: `${rest.repoUrl}/pull/${String(number)}`,
              updated_at: new Date().toISOString(),
              head: {
                ref: rest.getPullRequest(number).headBranch,
                sha: rest.getPullRequest(number).headSha,
                repo: repository,
              },
              base: { ref: "main" },
              user: actor(),
            },
          }
        : {
            object_kind: "merge_request",
            project,
            user: actor(),
            object_attributes: {
              id: 501,
              iid: number,
              title: rest.getPullRequestText().title,
              description: rest.getPullRequestText().body,
              state:
                rest.getPullRequest(number).state === "open"
                  ? "opened"
                  : rest.getPullRequest(number).state,
              action:
                rest.getPullRequest(number).state === "merged"
                  ? "merge"
                  : rest.getPullRequest(number).state === "closed"
                    ? "close"
                    : "update",
              merge_status:
                rest.getPullRequest(number).mergeable === null
                  ? "checking"
                  : rest.getPullRequest(number).mergeable
                    ? "can_be_merged"
                    : "cannot_be_merged",
              merge_commit_sha: rest.getPullRequest(number).mergeCommitSha,
              merged_at: rest.getPullRequest(number).mergedAt,
              closed_at: rest.getPullRequest(number).closedAt ?? null,
              source_branch: rest.getPullRequest(number).headBranch,
              target_branch: rest.getPullRequest(number).targetBranch,
              source_project_id: rest.repositoryId,
              last_commit: { id: rest.getPullRequest(number).headSha },
              updated_at: new Date().toISOString(),
              url: `${rest.repoUrl}/-/merge_requests/${String(number)}`,
            },
          },
    tag: (tag = "fixture", sha = FORGE_SHA): JsonObject =>
      input.provider === "github"
        ? {
            installation: { id: seed.installationId },
            repository,
            sender: actor(),
            ref: `refs/tags/${tag}`,
            after: sha,
            before: "0".repeat(40),
            created: true,
            deleted: false,
            commits: [],
          }
        : {
            object_kind: "tag_push",
            project,
            user_id: writerId,
            user_username: "alice",
            ref: `refs/tags/${tag}`,
            after: sha,
            before: "0".repeat(40),
            checkout_sha: sha,
            commits: [],
          },
    deployment: (sha = FORGE_SHA): JsonObject =>
      input.provider === "github"
        ? {
            installation: { id: seed.installationId },
            repository,
            sender: actor(),
            deployment: { id: 401, sha, ref: "main", environment: "production" },
            deployment_status: { id: 402, state: "success" },
          }
        : {
            object_kind: "deployment",
            project,
            user: actor(),
            deployment_id: 401,
            status: "success",
            commit_sha: sha,
            ref: "main",
            environment: "production",
          },
    pipeline: (
      options: {
        kind?: "check_run" | "check_suite" | "workflow_run" | "workflow_job";
        conclusion?: "success" | "failure";
        id?: number;
        sha?: string;
        branch?: string;
      } = {},
    ): JsonObject =>
      input.provider === "github"
        ? {
            installation: { id: seed.installationId },
            repository,
            sender: { id: 42, login: "ci[bot]", type: "Bot" },
            action: "completed",
            [options.kind ?? "check_run"]: {
              id: options.id ?? 201,
              name: "tests",
              status: "completed",
              conclusion: options.conclusion ?? "success",
              head_sha: options.sha ?? FORGE_SHA,
              head_branch: options.branch ?? "feature/test",
              started_at: new Date().toISOString(),
              completed_at: new Date().toISOString(),
              check_suite: {
                id: 301,
                head_sha: options.sha ?? FORGE_SHA,
                pull_requests: [{ number: 1 }],
              },
            },
          }
        : options.kind === "workflow_job"
          ? {
              object_kind: "build",
              project,
              user: actor(),
              build_id: options.id ?? 201,
              build_name: "tests",
              build_stage: "test",
              build_status: options.conclusion === "failure" ? "failed" : "success",
              sha: options.sha ?? FORGE_SHA,
              commit: { id: options.sha ?? FORGE_SHA },
              ref: options.branch ?? "feature/test",
              pipeline_id: 201,
            }
          : {
              object_kind: "pipeline",
              project,
              user: actor(),
              object_attributes: {
                id: options.id ?? 201,
                iid: options.id ?? 201,
                status: options.conclusion === "failure" ? "failed" : "success",
                ref: options.branch ?? "feature/test",
                sha: options.sha ?? FORGE_SHA,
                created_at: new Date().toISOString(),
                finished_at: new Date().toISOString(),
              },
              builds: [],
            },
    deliver: async (event: string, payload: JsonObject, deliveryId = randomUUID()) => {
      const body = JSON.stringify(payload);
      const response = await fetch(
        input.provider === "github" && seed.integrationId
          ? `${origin}/api/webhooks/github-app`
          : `${origin}${seed.callbackPath}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(input.provider === "github"
              ? {
                  "x-github-event": event,
                  "x-github-delivery": deliveryId,
                  "x-hub-signature-256": `sha256=${createHmac("sha256", seed.signingSecret).update(body).digest("hex")}`,
                }
              : {
                  "x-gitlab-event": event,
                  "x-gitlab-event-uuid": deliveryId,
                  "x-gitlab-token": seed.signingSecret,
                }),
          },
          body,
        },
      );
      return {
        status: response.status,
        body: await response.text(),
        deliveryId,
        requestBody: body,
      };
    },
    inspect: (signal?: AbortSignal) =>
      client.e2e.inspectForge.query({ projectId: input.projectId }, { signal }),
    route: () => client.e2e.runForgeRouting.mutate({ projectId: input.projectId }),
    close: async () => {
      try {
        await ownedRuntime?.close();
      } finally {
        await rest.close();
      }
    },
  };
}
