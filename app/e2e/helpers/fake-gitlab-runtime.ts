import { z } from "zod";
import { FAKE_GITLAB_BOT_TOKEN, type FakeGitLabProvider } from "./fake-gitlab";
import type { JsonValue } from "@/lib/json-value";
import type { FakeProviderOpResults } from "./fake-runtime";

/**
 * Capabilities a fake runtime answering GitLab bot operations advertises: a
 * bot probe asks for coverage with write evidence, which the server only
 * dispatches to a runtime serving repository-bound reads.
 */
export const FAKE_GITLAB_RUNTIME_CAPABILITIES = ["repository-bound-reads-v1"];

/** Checked operations used by browser fixtures. Customer tokens stay sealed in commands. */
export function fakeGitLabRuntimeResults(provider: FakeGitLabProvider): FakeProviderOpResults {
  const origin = new URL(provider.repoUrl).origin;
  const projectPath = "/api/v4/projects/fixture%2Frepository";
  async function request(repoUrl: string, method: string, path: string, body?: object) {
    if (repoUrl !== provider.repoUrl)
      throw new Error(`Unexpected fake-runtime repository: ${repoUrl}`);
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        "PRIVATE-TOKEN": "loopback-fixture-token",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok)
      throw new Error(`Fake GitLab ${method} ${path} returned ${String(response.status)}`);
    return response;
  }
  /** A bot read against the bare host; null on 404. */
  async function botGet(repoUrl: string, path: string): Promise<JsonValue> {
    if (repoUrl !== origin) throw new Error(`Unexpected fake-runtime host: ${repoUrl}`);
    const response = await fetch(`${origin}/api/v4${path}`, {
      headers: { "PRIVATE-TOKEN": FAKE_GITLAB_BOT_TOKEN },
    });
    if (response.status === 404) return null;
    if (!response.ok)
      throw new Error(`Fake GitLab GET ${path} returned ${String(response.status)}`);
    return (await response.json()) as JsonValue;
  }
  const covered = (coverage: readonly { kind: string; path: string }[], path: string) =>
    coverage.some((entry) =>
      entry.kind === "project" ? entry.path === path : path.startsWith(`${entry.path}/`),
    );
  const projectRow = z.object({
    id: z.number().int().positive(),
    path_with_namespace: z.string(),
    http_url_to_repo: z.string(),
    default_branch: z.string().nullable(),
    permissions: z
      .object({ project_access: z.object({ access_level: z.number() }).nullable() })
      .optional(),
  });
  const hookBody = (url: string, secret: string, disabled = false) => ({
    url,
    [secret.startsWith("whsec_") ? "signing_token" : "token"]: secret,
    merge_requests_events: !disabled,
    note_events: !disabled,
    pipeline_events: !disabled,
    job_events: !disabled,
    push_events: !disabled,
    issues_events: !disabled,
    confidential_issues_events: !disabled,
    confidential_note_events: !disabled,
    releases_events: !disabled,
    tag_push_events: !disabled,
    deployment_events: !disabled,
  });
  return {
    gitlabBotIdentity: async (command) => {
      const user = z
        .object({ id: z.number(), username: z.string(), bot: z.boolean() })
        .parse(await botGet(command.repoUrl, "/user"));
      const token = z
        .object({ expires_at: z.string().nullable() })
        .nullable()
        .parse(await botGet(command.repoUrl, "/personal_access_tokens/self"));
      return {
        ok: true,
        value: {
          userId: String(user.id),
          username: user.username,
          bot: user.bot,
          tokenExpiresAt: token?.expires_at ?? null,
        },
      };
    },
    gitlabBotCoverage: async (command) => {
      const evidence = command.op.includeEvidence === true;
      const groups = z
        .array(z.object({ id: z.number(), full_path: z.string() }))
        .parse(await botGet(command.repoUrl, "/groups?min_access_level=10"));
      const memberships: {
        kind: "group" | "project";
        path: string;
        accessLevel: number;
        membershipExpiresAt?: string | null;
        projectId?: string;
      }[] = [];
      // With evidence, like the runtime: active direct members only, each
      // with its membership deadline.
      const memberRow = z
        .object({
          access_level: z.number(),
          state: z.string().optional(),
          expires_at: z.string().nullable().optional(),
        })
        .nullable();
      const evidenced = (member: z.infer<typeof memberRow>) =>
        !member || !evidence
          ? member && { accessLevel: member.access_level }
          : member.state === "active"
            ? { accessLevel: member.access_level, membershipExpiresAt: member.expires_at ?? null }
            : null;
      for (const group of groups) {
        const member = evidenced(
          memberRow.parse(
            await botGet(
              command.repoUrl,
              `/groups/${String(group.id)}/members/${command.op.userId}`,
            ),
          ),
        );
        if (member)
          memberships.push({ kind: "group", path: group.full_path.toLowerCase(), ...member });
      }
      const projects = z
        .array(projectRow)
        .parse(await botGet(command.repoUrl, "/projects?membership=true&simple=false"));
      for (const project of projects) {
        const direct = project.permissions?.project_access;
        if (!direct) continue;
        const member = evidence
          ? evidenced(
              memberRow.parse(
                await botGet(
                  command.repoUrl,
                  `/projects/${String(project.id)}/members/${command.op.userId}`,
                ),
              ),
            )
          : { accessLevel: direct.access_level };
        if (member)
          memberships.push({
            kind: "project",
            path: project.path_with_namespace.toLowerCase(),
            projectId: String(project.id),
            ...member,
          });
      }
      memberships.sort((a, b) => a.path.localeCompare(b.path) || a.kind.localeCompare(b.kind));
      if (!evidence) return { ok: true, value: { memberships } };
      // Write evidence: the token's expiry and whether its scopes can push.
      const token = z
        .object({ expires_at: z.string().nullable(), scopes: z.array(z.string()) })
        .parse(await botGet(command.repoUrl, "/personal_access_tokens/self"));
      const scoped = (scope: string) => token.scopes.includes(scope);
      return {
        ok: true,
        value: {
          memberships,
          writeEvidence: {
            canPush: scoped("api") || (scoped("read_api") && scoped("write_repository")),
            tokenExpiresAt: token.expires_at,
          },
        },
      };
    },
    gitlabBotProjects: async (command) => {
      const rows = z
        .array(projectRow)
        .parse(await botGet(command.repoUrl, "/projects?membership=true&min_access_level=30"))
        .filter((row) => covered(command.op.coverage, row.path_with_namespace.toLowerCase()));
      const start = command.op.cursor?.skip ?? 0;
      const size = command.op.pageSize ?? 100;
      return {
        ok: true,
        value: {
          projects: rows.slice(start, start + size).map((row) => ({
            id: String(row.id),
            pathWithNamespace: row.path_with_namespace,
            httpUrlToRepo: row.http_url_to_repo,
            defaultBranch: row.default_branch,
          })),
          nextCursor: start + size < rows.length ? { gitlabPage: 1, skip: start + size } : null,
        },
      };
    },
    gitlabProjectLookup: async (command) => {
      const found = await botGet(
        command.repoUrl,
        `/projects/${encodeURIComponent(command.op.path)}`,
      );
      if (!found)
        return {
          ok: false,
          error: { class: "not_found", message: "404 Project Not Found", httpStatus: 404 },
        };
      const project = projectRow.omit({ http_url_to_repo: true }).parse(found);
      return {
        ok: true,
        value: {
          id: String(project.id),
          pathWithNamespace: project.path_with_namespace,
          defaultBranch: project.default_branch,
        },
      };
    },
    probe: () => ({
      ok: true,
      value: { gitProvider: "gitlab", defaultBranch: "main", repoId: "1" },
    }),
    verifyGitPatRepository: async ({ repoUrl, op }) => {
      const repository = projectRow.parse(
        await (await request(repoUrl, "GET", projectPath)).json(),
      );
      const owner = z
        .object({ id: z.number(), username: z.string() })
        .parse(await (await request(repoUrl, "GET", "/api/v4/user")).json());
      const repoId = String(repository.id);
      if (op.expectedRepositoryId && op.expectedRepositoryId !== repoId) {
        return {
          ok: true,
          value: {
            denied: "repository_identity_mismatch",
            repositoryObservation: { repoUrl, repoId, gitProvider: "gitlab" },
          },
        };
      }
      return {
        ok: true,
        value: {
          gitProvider: "gitlab",
          repoUrl,
          repoId,
          owner: { userId: String(owner.id), login: owner.username, email: null },
          expiresAt: null,
          membershipExpiresAt: null,
        },
      };
    },
    validateCredentials: () => ({
      ok: true,
      value: { login: "fixture-owner", email: "fixture-owner@unc.invalid", repoId: "1" },
    }),
    checkBranch: () => ({ ok: true, value: { exists: true } }),
    checkStartBranch: ({ op }) =>
      op.expectedRepositoryId === "1"
        ? {
            ok: true,
            value: {
              signing: { ok: true, value: { requiresSignedCommits: null } },
              existence: { ok: true, value: { exists: true } },
            },
          }
        : {
            ok: false,
            error: {
              class: "repository_identity_mismatch",
              message: "Repository identity mismatch",
            },
          },
    registerWebhook: async (command) => {
      const op = command.op;
      const body = hookBody(
        op.webhookUrl,
        op.signingSecret ?? op.secret,
        Boolean(op.signingSecret),
      );
      const response = await request(command.repoUrl, "POST", `${projectPath}/hooks`, {
        ...body,
        ...(op.registrationId ? { name: `unc-registration:${op.registrationId}` } : {}),
      });
      const value = z
        .object({
          id: z.number().int().positive(),
          signing_token_present: z.boolean().optional(),
        })
        .parse(await response.json());
      const id = String(value.id);
      if (!op.signingSecret) return { ok: true, value: { id } };
      const signed = value.signing_token_present === true;
      if (op.deferActivation) return { ok: true, value: { id, signed, pendingActivation: true } };
      const secret = signed ? op.signingSecret : op.secret;
      if (!signed)
        await request(
          command.repoUrl,
          "PUT",
          `${projectPath}/hooks/${id}`,
          hookBody(op.webhookUrl, secret, true),
        );
      await request(
        command.repoUrl,
        "PUT",
        `${projectPath}/hooks/${id}`,
        hookBody(op.webhookUrl, secret),
      );
      return { ok: true, value: { id, signed } };
    },
    findWebhookRegistration: async (command) => {
      const response = await request(command.repoUrl, "GET", `${projectPath}/hooks?per_page=100`);
      const hooks = z
        .array(
          z.object({
            id: z.number().int().positive(),
            name: z.string().optional(),
            url: z.string(),
          }),
        )
        .parse(await response.json());
      const owned = hooks.filter(
        (hook) =>
          hook.name === `unc-registration:${command.op.registrationId}` &&
          hook.url === command.op.webhookUrl,
      );
      if (owned.length > 1) throw new Error("Multiple hooks claim registration ownership");
      return { ok: true, value: { id: owned[0] ? String(owned[0].id) : null } };
    },
    updateWebhookEvents: async (command) => {
      const hookPath = `${projectPath}/hooks/${encodeURIComponent(command.op.webhookId)}`;
      const hook = z
        .object({ url: z.string() })
        .parse(await (await request(command.repoUrl, "GET", hookPath)).json());
      await request(
        command.repoUrl,
        "PUT",
        hookPath,
        hookBody(hook.url, command.op.secret, command.op.disabled),
      );
      return { ok: true, value: null };
    },
    deleteWebhook: async (command) => {
      await request(
        command.repoUrl,
        "DELETE",
        `${projectPath}/hooks/${encodeURIComponent(command.op.webhookId)}`,
      );
      return { ok: true, value: null };
    },
    listRepoFiles: async (command) => {
      const response = await request(
        command.repoUrl,
        "GET",
        `${projectPath}/repository/tree?ref=${encodeURIComponent(command.op.ref)}&recursive=true&per_page=100&page=1`,
      );
      const files = z
        .array(z.object({ path: z.string(), type: z.enum(["blob", "tree"]) }))
        .parse(await response.json());
      return { ok: true, value: { files, truncated: false } };
    },
    getPullRequest: async (command) => {
      const mr = z
        .object({
          id: z.number(),
          iid: z.number(),
          state: z.enum(["opened", "closed", "merged"]),
          web_url: z.string(),
          sha: z.string(),
          source_branch: z.string(),
          target_branch: z.string(),
          merge_commit_sha: z.string().nullable(),
          merged_at: z.string().nullable(),
          detailed_merge_status: z.string(),
        })
        .parse(
          await (
            await request(
              command.repoUrl,
              "GET",
              `${projectPath}/merge_requests/${command.op.number}?with_merge_status_recheck=true`,
            )
          ).json(),
        );
      const mergeable =
        mr.detailed_merge_status === "mergeable"
          ? true
          : mr.detailed_merge_status === "conflict"
            ? false
            : null;
      return {
        ok: true,
        value: {
          id: String(mr.id),
          number: mr.iid,
          state: mr.state === "opened" ? "open" : mr.state,
          webUrl: mr.web_url,
          headSha: mr.sha,
          headBranch: mr.source_branch,
          targetBranch: mr.target_branch,
          mergeCommitSha: mr.merge_commit_sha,
          mergedAt: mr.merged_at,
          mergeable,
          mergeabilityState:
            mr.detailed_merge_status === "checking"
              ? "checking"
              : mergeable === null
                ? "unknown"
                : "settled",
        },
      };
    },
    findPullRequests: () => ({ ok: true, value: [] }),
    listOpenMergeRequests: () => ({ ok: true, value: [] }),
  };
}
