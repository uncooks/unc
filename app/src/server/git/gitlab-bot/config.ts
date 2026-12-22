import { GITLAB_DEVELOPER_ACCESS_LEVEL } from "@/lib/gitlab-bot";
import {
  type AccountIntegrationConfig,
  gitlabBotConfigSchema,
  type GitlabBotConfig,
  type GitlabBotMembership,
  type GitlabBotTokenKind,
} from "@/server/db/json-types";
import { canonicalizeGitlabHost } from "@/server/integrations/gitlab-instance/host";

/** Canonical bot host: lowercase https authority, default port dropped, IPv6 in brackets. */
export function canonicalGitlabBotHost(input: string): string {
  return canonicalizeGitlabHost(input);
}

export function gitlabBotExternalId(host: string, botUserId: string): string {
  return `${host}#${botUserId}`;
}

/** Display only: GitLab names access-token bots `project_<id>_bot_*` and `group_<id>_bot_*`. */
export function gitlabBotTokenKind(username: string): GitlabBotTokenKind {
  if (/^project_\d+_bot(_|$)/.test(username)) return "project_access_token";
  if (/^group_\d+_bot(_|$)/.test(username)) return "group_access_token";
  return "service_account";
}

/** The Developer+ subset of the direct memberships: what coverage matches against. */
export function coverageFromMemberships(
  memberships: readonly GitlabBotMembership[],
): GitlabBotMembership[] {
  return memberships.filter((entry) => entry.accessLevel >= GITLAB_DEVELOPER_ACCESS_LEVEL);
}

export function parseGitlabBotConfig(
  value: AccountIntegrationConfig | null | undefined,
): GitlabBotConfig | null {
  const parsed = gitlabBotConfigSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Order-insensitive equality of two membership lists, access levels included. */
export function sameMemberships(
  a: readonly GitlabBotMembership[] | null | undefined,
  b: readonly GitlabBotMembership[],
): boolean {
  const key = (entry: GitlabBotMembership) =>
    `${entry.kind}:${entry.path}:${String(entry.accessLevel)}:${entry.projectId ?? ""}:${String(entry.membershipExpiresAt)}`;
  const left = (a ?? []).map(key).sort();
  const right = b.map(key).sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
