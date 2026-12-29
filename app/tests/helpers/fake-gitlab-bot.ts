import { sql } from "drizzle-orm";
import { gitTokenBinding } from "@/lib/sealed-secret";
import type { GitlabBotMembership } from "@/server/db/json-types";
import { accountIntegrationProjects, accountIntegrations } from "@/server/db/schema";
import {
  coverageFromMemberships,
  gitlabBotExternalId,
  gitlabBotTokenKind,
} from "@/server/git/gitlab-bot/config";
import {
  setGitlabHostOpsForTests,
  type GitlabBotIdentity,
  type GitlabBotProject,
  type GitlabHostOps,
  type GitlabHostOpsInput,
} from "@/server/git/gitlab-bot/host-ops";
import { GitProviderError } from "@/server/git/errors";
import { SECRET_NAMES } from "@/server/kbs/secrets-store";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { sealTestSecret, seedSecret } from "./secrets";

/** One GitLab bot user as the fake host reports it. */
export interface FakeGitlabBotUser {
  identity: GitlabBotIdentity;
  memberships: GitlabBotMembership[];
  projects: GitlabBotProject[];
}

export interface FakeGitlabHost {
  /** The user every call answers for; null answers 401. */
  user: FakeGitlabBotUser | null;
  /** Fail the next calls of these ops with this error. */
  fail: Partial<Record<keyof GitlabHostOps, Error>>;
  calls: { op: keyof GitlabHostOps; input: GitlabHostOpsInput }[];
  /** Runs inside each call before it answers. */
  canPush?: boolean;
  beforeAnswer: ((op: keyof GitlabHostOps) => Promise<void>) | null;
}

export function unauthorizedGitlabError(): GitProviderError {
  return new GitProviderError("GitLab rejected the token", 401, "unauthorized");
}

export function fakeBotUser(
  input: Partial<GitlabBotIdentity> & {
    memberships?: GitlabBotMembership[];
    projects?: GitlabBotProject[];
  } = {},
): FakeGitlabBotUser {
  return {
    identity: {
      userId: input.userId ?? "901",
      username: input.username ?? "group_7_bot_abc",
      bot: input.bot ?? true,
      tokenExpiresAt: input.tokenExpiresAt ?? null,
    },
    memberships: input.memberships ?? [],
    projects: input.projects ?? [],
  };
}

function covered(
  coverage: readonly { kind: "group" | "project"; path: string }[],
  path: string,
): boolean {
  const lower = path.toLowerCase();
  return coverage.some((entry) =>
    entry.kind === "project" ? entry.path === lower : lower.startsWith(`${entry.path}/`),
  );
}

/** Installs a fake GitLab behind every bot host call. Restore with `setGitlabHostOpsForTests(null)`. */
export function installFakeGitlabHost(
  user: FakeGitlabBotUser | null = fakeBotUser(),
): FakeGitlabHost {
  const host: FakeGitlabHost = { user, fail: {}, calls: [], beforeAnswer: null };
  setGitlabHostOpsForTests((input) => {
    const answer = async <T>(op: keyof GitlabHostOps, value: (bot: FakeGitlabBotUser) => T) => {
      host.calls.push({ op, input });
      await host.beforeAnswer?.(op);
      const failure = host.fail[op];
      if (failure) throw failure;
      if (!host.user) throw unauthorizedGitlabError();
      return value(host.user);
    };
    return {
      identity: () => answer("identity", (bot) => bot.identity),
      coverage: () =>
        answer("coverage", (bot) => ({
          memberships: bot.memberships,
          ...(host.canPush === undefined
            ? {}
            : {
                writeEvidence: {
                  canPush: host.canPush,
                  tokenExpiresAt: bot.identity.tokenExpiresAt,
                },
              }),
        })),
      projects: (request) =>
        answer("projects", (bot) => {
          const kept = bot.projects
            .filter((project) => covered(request.coverage, project.pathWithNamespace))
            .sort((a, b) => Number(a.id) - Number(b.id));
          const start = request.cursor?.skip ?? 0;
          const size = request.pageSize ?? 100;
          const page = kept.slice(start, start + size);
          return {
            projects: page,
            nextCursor: start + size < kept.length ? { gitlabPage: 1, skip: start + size } : null,
          };
        }),
      lookup: (path) =>
        answer("lookup", (bot) => {
          const project = bot.projects.find(
            (entry) => entry.pathWithNamespace.toLowerCase() === path.toLowerCase(),
          );
          if (!project) throw new GitProviderError("Project not found", 404, "not_found");
          return {
            id: project.id,
            pathWithNamespace: project.pathWithNamespace,
            defaultBranch: project.defaultBranch,
          };
        }),
    };
  });
  return host;
}

/** A browser-sealed bot token bound to the host origin. */
export function sealBotToken(
  db: AppDbOrTx,
  accountId: string,
  host = "gitlab.example",
  token = "glpat-bot-token",
) {
  return sealTestSecret(db, accountId, token, gitTokenBinding(`https://${host}`));
}

/** Record that the current token of the bot can push, as a refresh of its coverage does. */
export async function proveBotWriteAccess(db: AppDbOrTx, botId: string): Promise<void> {
  await db.execute(sql`update account_integrations i
    set config = i.config || jsonb_build_object('writeEvidence', jsonb_build_object(
      'canPush', true, 'secretId', s.id,
      'updatedAt', to_char(s.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
    from secrets s where i.id = ${botId} and s.scope_id = i.id`);
}

/** Inserts a stored bot row and its sealed token, as `accountGitlabBot.create` writes them. */
export async function seedGitlabBot(
  db: AppDbOrTx,
  input: {
    accountId: string;
    host?: string;
    botUserId?: string;
    botLogin?: string;
    memberships: GitlabBotMembership[];
    tokenExpiresAt?: string | null;
    healthError?: string | null;
    grants?: string[];
  },
): Promise<string> {
  const host = input.host ?? "gitlab.example";
  const botUserId = input.botUserId ?? "901";
  const botLogin = input.botLogin ?? `group_${botUserId}_bot_x`;
  const id = `bot-${botUserId}-${host}`;
  await db.insert(accountIntegrations).values({
    id,
    accountId: input.accountId,
    provider: "gitlab_bot",
    externalId: gitlabBotExternalId(host, botUserId),
    config: {
      host,
      botUserId,
      botLogin,
      tokenKind: gitlabBotTokenKind(botLogin),
      tokenExpiresAt: input.tokenExpiresAt ?? null,
      coverageRefreshedAt: new Date().toISOString(),
      refreshSeq: 0,
      namespaces: input.memberships,
    },
    coverage: coverageFromMemberships(input.memberships),
    accessMode: input.grants ? "selected_projects" : "all_projects",
    displayName: `@${botLogin}`,
    healthError: input.healthError ?? null,
  });
  if (input.grants?.length)
    await db.insert(accountIntegrationProjects).values(
      input.grants.map((projectId) => ({
        accountId: input.accountId,
        accountIntegrationId: id,
        projectId,
      })),
    );
  await seedSecret(db, {
    accountId: input.accountId,
    scope: "account",
    scopeId: id,
    name: SECRET_NAMES.gitlabBotToken,
    plaintext: `glpat-${botUserId}`,
  });
  return id;
}
