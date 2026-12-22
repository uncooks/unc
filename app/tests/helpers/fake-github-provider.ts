import { bindingMatches, gitTokenBinding } from "@/lib/sealed-secret";
import type { JsonValue } from "@/lib/json-value";
import { pullRequestStatusSchema, type PullRequestStatus } from "@/server/git/schemas";
import type { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  providerOpResultSchemas,
  type ProviderOperation,
  type ProviderOpResult,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  FAKE_GITHUB_APP_CREDENTIALS,
  FakeGithubAuthError,
  type FakeGithubApp,
  type FakeGithubPermissions,
} from "./fake-github-app";
import {
  acceptRuntimeCommand,
  checkedRuntimeCommandMock,
  wireEnvelopeOf,
} from "./runtime-command-mocks";
import { openTestSecret } from "./secrets";

export type FakeGithubProviderResult = ProviderOpResult | { ok: true; value: { notFound: true } };
class FakeGithubTransportError extends Error {}
class FakeGithubMergeRefusedError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

type ProviderCommand = Extract<RuntimeCommandBody, { type: "ProviderOp" }>;
type Value<T extends ProviderOperation["type"]> = Extract<
  ProviderOpResult<T>,
  { ok: true }
>["value"];
export const FAKE_GITHUB_SHA = "a".repeat(40);
export const FAKE_GITHUB_HOOK_EVENTS = [
  "pull_request",
  "issue_comment",
  "check_run",
  "workflow_job",
  "push",
];

export interface FakeGithubRepository {
  id: number;
  fullName: string;
  defaultBranch: string;
  branches: Map<string, string>;
  hooks: Map<string, { url: string; secret: string; events: string[] }>;
  pullRequests: Map<
    number,
    PullRequestStatus & { title: string; body: string; author: string; authorId?: string }
  >;
  collaborators: Map<string, { id: string; permission: string }>;
  requestedReviewers: Map<number, Set<string>>;
  reviews: Map<number, string[]>;
  comments: { id: number; prNumber: number; body: string; author: string }[];
  issueComments: { id: number; issueNumber: number; body: string; author: string }[];
  collaboratorPermissions: Map<string, Value<"getCollaboratorPermission">>;
  checks: Map<string, Extract<Value<"readCommitChecks">, { status: "ok" }>["settlements"]>;
  jobDetails: Map<string, Value<"readFailedJobDetails"> & { actionsJobId?: number }>;
  /** Artifacts listed for a check-run id; checks without an entry have none. */
  ciArtifacts: Map<string, Value<"listCiJobArtifacts">>;
  files: Value<"listRepoFiles">;
}

export interface FakeGithubEndpointCall {
  operation: ProviderOperation["type"];
  method: string;
  path: string;
  query: Record<string, string>;
  body: JsonValue | null;
  required: FakeGithubPermissions;
  principal: "github_app" | "pat";
  status: number;
}

/** Independent endpoint permission oracle. */
function endpointPermissions(
  method: string,
  suffix: string,
  operation: ProviderOperation,
): FakeGithubPermissions {
  if (suffix === "/user" || suffix.startsWith("/users/")) return {};
  if (/^\/pulls\/\d+\/reviews$/.test(suffix)) return { pull_requests: "read" };
  if (suffix.startsWith("/rules/branches/")) return { metadata: "read" };
  if (suffix.endsWith("/protection/required_signatures")) return { administration: "read" };
  if (/^\/hooks(?:\/[^/]+)?$/.test(suffix)) return { repository_hooks: "write" };
  if (/^\/pulls\/\d+\/merge$/.test(suffix)) return { contents: "write" };
  if (/^\/pulls\/\d+\/requested_reviewers$/.test(suffix)) return { pull_requests: "write" };
  // PR creation must read both refs, so GitHub requires contents read as well.
  if (method === "POST" && suffix === "/pulls") return { pull_requests: "write", contents: "read" };
  if (/^\/pulls(?:\/\d+)?$/.test(suffix))
    return { pull_requests: method === "GET" ? "read" : "write" };
  // A PR conversation read through the issues endpoint is gated on pull_requests, not issues.
  if (method === "GET" && /^\/issues\/\d+\/comments$/.test(suffix))
    return "target" in operation && operation.target.kind === "issue"
      ? { issues: "read" }
      : { pull_requests: "read" };
  // GitHub accepts pull_requests write for issue comments attached to a PR.
  if (/^\/issues\/\d+\/comments$/.test(suffix))
    return "target" in operation && operation.target.kind === "issue"
      ? { issues: "write" }
      : { pull_requests: "write" };
  if (/^\/collaborators\/[^/]+\/permission$/.test(suffix)) return { metadata: "read" };
  if (/^\/commits\/[^/]+\/check-runs$/.test(suffix) || suffix.startsWith("/check-runs/"))
    return { checks: "read" };
  if (/^\/actions\/jobs\/[^/]+\/logs$/.test(suffix)) return { actions: "read" };
  if (/^\/actions\/(?:runs\/\d+\/artifacts|artifacts\/[^/]+(?:\/zip)?)$/.test(suffix))
    return { actions: "read" };
  if (suffix === "/git/refs") return { contents: "write" };
  if (/^\/(branches|git\/ref|git\/trees|contents|compare)\//.test(suffix))
    return { contents: "read" };
  if (suffix === "") return { metadata: "read" };
  throw new Error(`Unmapped fake GitHub endpoint ${method} ${suffix}`);
}

const segment = encodeURIComponent;
const segments = (value: string) => value.split("/").map(segment).join("/");

/**
 * Stateful command-level GitHub stand-in. It opens the sealed command token and
 * checks each REST endpoint's scope. Rust tests own HTTP/JSON transport parity.
 */
export function createFakeGithubProvider(input: {
  github: FakeGithubApp;
  db: AppDbOrTx;
  accountId: string;
}) {
  const repositories = new Map<string, FakeGithubRepository>();
  const calls: FakeGithubEndpointCall[] = [];
  const pats = new Map<string, { repoIds: number[]; login: string; userId: string }>();
  const users = new Map<string, string>();
  const failures: { method: string; path: string; outcome: number | "transport" }[] = [];
  const hookSequences = new Map<number, number>();
  const prSequences = new Map<number, number>();
  let beforeRequest: ((call: FakeGithubEndpointCall) => Promise<void> | void) | null = null;

  function repository(repoUrl: string) {
    const url = new URL(repoUrl);
    if (
      url.protocol !== "https:" ||
      !["github.com", "www.github.com"].includes(url.hostname) ||
      url.port
    ) {
      throw new Error("Unexpected fake GitHub repository origin");
    }
    const fullName = url.pathname
      .replace(/^\//, "")
      .replace(/\/$/, "")
      .replace(/\.git$/i, "");
    const repo = repositories.get(fullName.toLowerCase());
    if (!repo) throw new Error(`Unseeded fake GitHub repository ${fullName}`);
    return repo;
  }

  async function execute(command: ProviderCommand): Promise<FakeGithubProviderResult> {
    if (command.provider !== "github" || command.authScheme !== "github_token")
      throw new Error("Expected GitHub ProviderOp");
    if (!bindingMatches(command.token.bind, gitTokenBinding(command.repoUrl)))
      throw new Error("Fake GitHub token origin mismatch");
    const repo = repository(command.repoUrl);
    const token = await openTestSecret(input.db, input.accountId, command.token);
    const pat = pats.get(token);
    const principal = pat ? ("pat" as const) : ("github_app" as const);
    const author = pat?.login ?? `${FAKE_GITHUB_APP_CREDENTIALS.slug}[bot]`;
    const op = command.op;
    const request = async (
      method: string,
      suffix: string,
      body: JsonValue | null = null,
      query: Record<string, string> = {},
    ) => {
      const required = endpointPermissions(method, suffix, op);
      const path =
        suffix === "/user" || suffix.startsWith("/users/")
          ? suffix
          : `/repos/${repo.fullName.split("/").map(segment).join("/")}${suffix}`;
      const call: FakeGithubEndpointCall = {
        operation: op.type,
        method,
        path,
        query,
        body,
        required,
        principal,
        status: 200,
      };
      calls.push(call);
      await beforeRequest?.(call);
      try {
        if (pat) {
          if (!pat.repoIds.includes(repo.id))
            throw new FakeGithubAuthError(404, "PAT repository denied");
        } else {
          input.github.authorizeRepositoryToken(token, repo.id, required);
          if (suffix === "/user")
            throw new FakeGithubAuthError(403, "installation tokens have no user identity");
        }
        const index = failures.findIndex(
          (failure) => failure.method === method && failure.path === path,
        );
        if (index >= 0) {
          const [failure] = failures.splice(index, 1);
          if (failure) {
            if (failure.outcome === "transport") {
              call.status = 0;
              throw new FakeGithubTransportError("Fake GitHub transport failed");
            }
            call.status = failure.outcome;
            throw new Error(`Fake GitHub HTTP ${String(failure.outcome)}`);
          }
        }
      } catch (error) {
        if (error instanceof FakeGithubAuthError) call.status = error.status;
        throw error;
      }
    };
    const getPr = async (number: number) => {
      await request("GET", `/pulls/${String(number)}`);
      const pr = repo.pullRequests.get(number);
      if (!pr) throw new FakeGithubAuthError(404, "pull request missing");
      return pullRequestStatusSchema
        .strip()
        .parse({ sourceRepositoryId: String(repo.id), targetRepositoryId: String(repo.id), ...pr });
    };
    const resolve = async (ref: string) => {
      if (/^[a-f\d]{40}$/i.test(ref)) return ref;
      await request(
        "GET",
        `/git/ref/${segments(ref.startsWith("refs/") ? ref.slice(5) : `heads/${ref}`)}`,
      );
      const sha = repo.branches.get(ref.replace(/^refs\/heads\//, ""));
      if (!sha) throw new FakeGithubAuthError(404, "ref missing");
      return sha;
    };
    const result = async (): Promise<Value<ProviderOperation["type"]> | { notFound: true }> => {
      switch (op.type) {
        case "probe":
          await request("GET", "");
          return {
            gitProvider: "github",
            defaultBranch: repo.defaultBranch,
            repoId: String(repo.id),
          };
        case "validateCredentials":
          await request("GET", "");
          await request("GET", `/branches/${segment(op.defaultBranch)}`);
          if (!repo.branches.has(op.defaultBranch))
            throw new FakeGithubAuthError(404, "branch missing");
          try {
            await request("GET", "/user");
          } catch (error) {
            if (!(error instanceof FakeGithubAuthError)) throw error;
            return { login: null, email: null, repoId: String(repo.id) };
          }
          return { login: pat?.login ?? null, email: null, repoId: String(repo.id) };
        case "branch_rules": {
          let readable = true;
          try {
            await request("GET", `/rules/branches/${segment(op.branch)}`);
          } catch {
            readable = false;
          }
          try {
            await request("GET", `/branches/${segment(op.branch)}/protection/required_signatures`);
          } catch {
            readable = false;
          }
          return { requiresSignedCommits: readable ? false : null };
        }
        case "checkBranch":
          await request("GET", `/branches/${segment(op.branch)}`);
          return { exists: repo.branches.has(op.branch) };
        case "pushBranch": {
          const sha = await resolve(op.baseShaOrRef);
          await request("POST", "/git/refs", { ref: `refs/heads/${op.branchName}`, sha });
          repo.branches.set(op.branchName, sha);
          return { branchName: op.branchName, tipSha: sha };
        }
        case "registerWebhook": {
          await request("POST", "/hooks", {
            config: { url: op.webhookUrl, content_type: "json", secret: op.secret },
            events: FAKE_GITHUB_HOOK_EVENTS,
            active: true,
          });
          const sequence =
            1 + Math.max(hookSequences.get(repo.id) ?? 0, ...[...repo.hooks.keys()].map(Number));
          hookSequences.set(repo.id, sequence);
          const id = String(sequence);
          repo.hooks.set(id, {
            url: op.webhookUrl,
            secret: op.secret,
            events: [...FAKE_GITHUB_HOOK_EVENTS],
          });
          return { id };
        }
        case "updateWebhookEvents": {
          await request("PATCH", `/hooks/${segment(op.webhookId)}`, {
            add_events: FAKE_GITHUB_HOOK_EVENTS,
          });
          const hook = repo.hooks.get(op.webhookId);
          if (!hook) throw new FakeGithubAuthError(404, "hook missing");
          hook.events = [...new Set([...hook.events, ...FAKE_GITHUB_HOOK_EVENTS])];
          return null;
        }
        case "deleteWebhook": {
          try {
            await request("DELETE", `/hooks/${segment(op.webhookId)}`);
          } catch (error) {
            const status =
              error instanceof FakeGithubAuthError ? error.status : calls.at(-1)?.status;
            if (status === 404) return { notFound: true };
            throw error;
          }
          hookSequences.set(
            repo.id,
            Math.max(hookSequences.get(repo.id) ?? 0, ...[...repo.hooks.keys()].map(Number)),
          );
          if (!repo.hooks.delete(op.webhookId)) return { notFound: true };
          return null;
        }
        case "listRepoFiles": {
          const sha = await resolve(op.ref);
          await request("GET", `/git/trees/${segment(sha)}`, null, { recursive: "true" });
          return repo.files;
        }
        case "findPullRequests": {
          await request("GET", "/pulls", null, {
            state: "all",
            head: `${repo.fullName.split("/")[0]}:${op.headBranch}`,
            base: op.baseBranch,
            per_page: "100",
            page: "1",
          });
          return [...repo.pullRequests.values()]
            .filter((pr) => pr.headBranch === op.headBranch && pr.targetBranch === op.baseBranch)
            .map((pr) =>
              pullRequestStatusSchema.strip().parse({
                sourceRepositoryId: String(repo.id),
                targetRepositoryId: String(repo.id),
                ...pr,
              }),
            );
        }
        case "createPullRequest": {
          await request("POST", "/pulls", {
            head: op.headBranch,
            base: op.baseBranch,
            title: op.title,
            ...(op.body == null ? {} : { body: op.body }),
          });
          const headSha = repo.branches.get(op.headBranch);
          if (!headSha || !repo.branches.has(op.baseBranch))
            throw new Error("Fake PR branch missing");
          const number = 1 + Math.max(prSequences.get(repo.id) ?? 0, ...repo.pullRequests.keys());
          prSequences.set(repo.id, number);
          const pr = {
            id: String(number),
            number,
            state: "open" as const,
            webUrl: `https://github.com/${repo.fullName}/pull/${String(number)}`,
            mergeable: true,
            targetBranch: op.baseBranch,
            headBranch: op.headBranch,
            headSha,
            mergeCommitSha: null,
            mergedAt: null,
            title: op.title,
            body: op.body ?? "",
            author,
          };
          repo.pullRequests.set(number, pr);
          return {
            id: pr.id,
            number,
            webUrl: pr.webUrl,
            headSha,
            sourceRepositoryId: String(repo.id),
            targetRepositoryId: String(repo.id),
          };
        }
        case "updatePullRequest": {
          await request("PATCH", `/pulls/${String(op.number)}`, {
            ...(op.title == null ? {} : { title: op.title }),
            ...(op.body == null ? {} : { body: op.body }),
            ...(op.state == null ? {} : { state: op.state }),
          });
          const pr = repo.pullRequests.get(op.number);
          if (!pr) throw new FakeGithubAuthError(404, "pull request missing");
          if (op.title != null) pr.title = op.title;
          if (op.body != null) pr.body = op.body;
          if (op.state === "closed" && pr.state === "open") {
            pr.state = "closed";
            pr.closedAt = new Date().toISOString();
          }
          return null;
        }
        case "getPullRequest":
          return getPr(op.number);
        case "mergePullRequest": {
          const before = await getPr(op.number);
          await request("PUT", `/pulls/${String(op.number)}/merge`, { sha: op.expectedHeadSha });
          if (before.headSha !== op.expectedHeadSha)
            throw new FakeGithubMergeRefusedError("Fake merge refused: reviewed head differs", 409);
          if (before.mergeable !== true)
            throw new FakeGithubMergeRefusedError(
              "Fake merge refused: pull request conflicts",
              405,
            );
          const merged = { ...before, state: "merged" as const, mergeCommitSha: before.headSha };
          const stored = repo.pullRequests.get(op.number);
          if (stored) Object.assign(stored, merged);
          repo.branches.set(before.targetBranch, before.headSha);
          return merged;
        }
        case "listOpenMergeRequests":
          return [];
        case "getCollaboratorPermission":
          await request("GET", `/collaborators/${segment(op.login)}/permission`);
          return (
            repo.collaboratorPermissions.get(op.login) ?? { permission: "none", userId: op.userId }
          );
        case "readConversation": {
          await request("GET", `/issues/${String(op.target.number)}/comments`);
          const comments =
            op.target.kind === "issue"
              ? repo.issueComments.filter((c) => c.issueNumber === op.target.number)
              : repo.comments.filter((c) => c.prNumber === op.target.number);
          return {
            messages: comments.slice(-100).map((c) => ({
              id: String(c.id),
              authorId: null,
              authorName: c.author,
              body: c.body,
              createdAt: "2026-01-01T00:00:00Z",
              url: null,
              isBot: false,
            })),
            truncated: comments.length > 100,
          };
        }
        case "postComment": {
          await request("POST", `/issues/${String(op.target.number)}/comments`, { body: op.body });
          const id =
            op.target.kind === "issue" ? repo.issueComments.length + 1 : repo.comments.length + 1;
          if (op.target.kind === "issue")
            repo.issueComments.push({ id, issueNumber: op.target.number, body: op.body, author });
          else {
            if (!repo.pullRequests.has(op.target.number))
              throw new FakeGithubAuthError(404, "pull request missing");
            repo.comments.push({ id, prNumber: op.target.number, body: op.body, author });
          }
          return {
            commentId: String(id),
            authorId: "42",
            url: `https://github.com/${repo.fullName}/issues/${String(op.target.number)}#issuecomment-${String(id)}`,
          };
        }
        case "readCommitChecks": {
          await request("GET", `/commits/${segment(op.sha)}/check-runs`, null, {
            filter: "latest",
            per_page: "100",
            page: "1",
          });
          return {
            status: "ok",
            items: [],
            failedJobs: [],
            settlements: repo.checks.get(op.sha) ?? [],
          };
        }
        case "readFailedJobDetails": {
          await request("GET", `/check-runs/${segment(op.id)}/annotations`);
          await request("GET", `/check-runs/${segment(op.id)}`);
          const details = repo.jobDetails.get(op.id) ?? { annotations: [] };
          const { actionsJobId, ...value } = details;
          if (actionsJobId !== undefined) {
            try {
              await request("GET", `/actions/jobs/${String(actionsJobId)}/logs`);
            } catch {
              return { annotations: value.annotations };
            }
          }
          return value;
        }
        case "listCiJobArtifacts": {
          await request("GET", `/check-runs/${segment(op.id)}`);
          const listed = repo.ciArtifacts.get(op.id);
          if (!listed)
            return { scope: `check:${op.id}`, artifacts: [], totalCount: 0, truncated: false };
          await request(
            "GET",
            `/actions/runs/${listed.scope.slice("run:".length)}/artifacts`,
            null,
            {
              per_page: "100",
              page: "1",
            },
          );
          return listed;
        }
        case "uploadCiArtifacts": {
          // Byte transfer is the runtime's (Rust tests); this models scopes and permissions.
          const included: string[] = [];
          const omitted: Value<"uploadCiArtifacts">["omitted"] = [];
          for (const id of op.artifactIds) {
            await request("GET", `/actions/artifacts/${segment(id)}`);
            try {
              await request("GET", `/actions/artifacts/${segment(id)}/zip`);
              included.push(id);
            } catch {
              omitted.push({ id, name: id, reason: "download_failed" });
            }
          }
          return { sizeBytes: included.length ? 1 : 0, included, omitted };
        }
        case "checkUserPushAccess": {
          try {
            await request("GET", `/collaborators/${segment(op.login)}/permission`);
          } catch (error) {
            if (calls.at(-1)?.status === 404) return { allowed: false };
            throw error;
          }
          const collaborator = repo.collaborators.get(op.login);
          if (!collaborator) {
            const call = calls.at(-1);
            if (call) call.status = 404;
          }
          return {
            allowed:
              collaborator?.id === op.userId &&
              ["write", "admin", "maintain"].includes(collaborator.permission),
          };
        }
        case "request_reviewers": {
          await getPr(op.number);
          const pr = repo.pullRequests.get(op.number);
          if (!pr) throw new FakeGithubAuthError(404, "pull request missing");
          if ((pr.authorId ?? pr.author) === op.userId || pr.state !== "open") return null;
          try {
            await request("GET", "/user");
            if (pat?.userId === op.userId) return null;
          } catch (error) {
            if (calls.at(-1)?.status !== 403) throw error;
          }
          if (repo.requestedReviewers.get(op.number)?.has(op.userId)) return null;
          const reviews = repo.reviews.get(op.number) ?? [];
          for (let page = 1; ; page++) {
            await request("GET", `/pulls/${String(op.number)}/reviews`, null, {
              per_page: "100",
              page: String(page),
            });
            const batch = reviews.slice((page - 1) * 100, page * 100);
            if (batch.includes(op.userId)) return null;
            if (batch.length < 100) break;
            if (page === 100) throw new Error("review history exceeds page limit");
          }
          await request("GET", `/users/${segment(op.login)}`);
          const reviewerId = users.get(op.login);
          if (!reviewerId) throw new FakeGithubAuthError(404, "reviewer missing");
          if (reviewerId !== op.userId) return null;
          await request("POST", `/pulls/${String(op.number)}/requested_reviewers`, {
            reviewers: [op.login],
          });
          const requested = repo.requestedReviewers.get(op.number) ?? new Set<string>();
          requested.add(op.userId);
          repo.requestedReviewers.set(op.number, requested);
          return null;
        }
        case "resolveUser": {
          await request("GET", `/users/${segment(op.login)}`);
          const identity = [...users].find(
            ([login]) => login.toLowerCase() === op.login.toLowerCase(),
          );
          if (!identity) throw new FakeGithubAuthError(404, "user missing");
          return { userId: identity[1], login: identity[0] };
        }
        case "verifyGitPatRepository":
          return { denied: "unverified" };
        case "checkStartBranch":
          throw new Error("Pinned Start requires an explicit runtime result fixture");
        case "listForgeItems":
        case "readForgeItem":
        case "getPostingIdentity":
        case "getCommentTarget":
        case "updateComment":
        case "deleteComment":
        case "addReaction":
        case "removeReaction":
        case "findCommentByMarker":
        case "resolveTagCommit":
        case "listOpenPullRequestsByHead":
        case "getPullRequestTarget":
          throw new Error("Forge routing operations require an explicit runtime result fixture");
        case "getMemberAccessLevel":
        case "findWebhookRegistration":
        case "gitlabBotIdentity":
        case "gitlabBotCoverage":
        case "gitlabBotProjects":
        case "gitlabProjectLookup":
          throw new Error("GitLab host operations require a GitLab provider");
        default: {
          const exhaustive: never = op;
          throw new Error(`Unmapped operation ${String(exhaustive)}`);
        }
      }
    };
    try {
      const value = await result();
      return providerOpResultSchemas[op.type].parse({ ok: true, value });
    } catch (error) {
      const status =
        error instanceof FakeGithubAuthError
          ? error.status
          : error instanceof FakeGithubMergeRefusedError
            ? error.status
            : (calls.at(-1)?.status ?? 500);
      return providerOpResultSchemas[op.type].parse({
        ok: false,
        error: {
          class:
            error instanceof FakeGithubTransportError
              ? calls.at(-1)?.method === "GET"
                ? "transient"
                : "ambiguous"
              : error instanceof FakeGithubMergeRefusedError ||
                  (op.type === "mergePullRequest" &&
                    calls.at(-1)?.path.endsWith("/merge") &&
                    [401, 403, 404, 405, 409, 422].includes(status))
                ? "merge_refused"
                : status === 401
                  ? "unauthorized"
                  : status === 403
                    ? "forbidden"
                    : status === 404
                      ? "not_found"
                      : status === 429
                        ? "rate_limited"
                        : status >= 500
                          ? "transient"
                          : "invalid",
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof FakeGithubTransportError
            ? {}
            : { httpStatus: status >= 400 ? status : 422 }),
        },
      });
    }
  }

  const send: typeof sendRuntimeCommand = async (...args) => {
    // The acceptance helper executes both durable callbacks before fake I/O.
    const ack = await acceptRuntimeCommand(...args);
    if (args[1].type !== "ProviderOp") return ack;
    return { ...ack, commandId: wireEnvelopeOf(args).commandId, result: await execute(args[1]) };
  };

  return {
    repositories,
    users,
    calls,
    execute,
    send,
    commandMock: () => checkedRuntimeCommandMock(send),
    registerPat(token: string, repoIds: number[], login = "pat-user", userId = login) {
      pats.set(token, { repoIds, login, userId });
      users.set(login, userId);
    },
    failNext(method: string, path: string, status: number) {
      failures.push({ method, path, outcome: status });
    },
    failTransportNext(method: string, path: string) {
      failures.push({ method, path, outcome: "transport" });
    },
    setBeforeRequest(next: typeof beforeRequest) {
      beforeRequest = next;
    },
    seedRepository(id: number, fullName: string, defaultBranch = "main") {
      const repo: FakeGithubRepository = {
        id,
        fullName,
        defaultBranch,
        branches: new Map([[defaultBranch, FAKE_GITHUB_SHA]]),
        hooks: new Map(),
        pullRequests: new Map(),
        collaborators: new Map(),
        requestedReviewers: new Map(),
        reviews: new Map(),
        comments: [],
        issueComments: [],
        collaboratorPermissions: new Map(),
        checks: new Map(),
        jobDetails: new Map(),
        ciArtifacts: new Map(),
        files: { files: [], truncated: false },
      };
      repositories.set(fullName.toLowerCase(), repo);
      return repo;
    },
  };
}
