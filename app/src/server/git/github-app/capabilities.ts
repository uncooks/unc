import { hasPushPermissions } from "./operation-permissions";
import type {
  AccountIntegrationConfig,
  GithubAppCapabilities,
  GithubAppIdentity,
} from "@/server/db/json-types";
import { githubAppInstallationConfigSchema } from "@/server/db/json-types";
import type { accountIntegrations } from "@/server/db/schema";
import type { GithubAppMetadata } from "./client";
import { GITHUB_APP_DEFAULT_EVENTS, GITHUB_APP_DEFAULT_PERMISSIONS } from "./manifest";

export const GITHUB_APP_CAPABILITY_TTL_MS = 24 * 60 * 60_000;
export interface GithubAppMissingCapabilities {
  events: string[];
  permissions: string[];
}
/** App-level user permissions are not included in installation permissions. */
const USER_PERMISSIONS = new Set(["emails"]);
export function missingGithubAppCapabilities(
  capabilities: GithubAppCapabilities,
): GithubAppMissingCapabilities {
  const events =
    capabilities.events === null
      ? []
      : GITHUB_APP_DEFAULT_EVENTS.filter((event) => !capabilities.events?.includes(event));
  const permissions = Object.entries(GITHUB_APP_DEFAULT_PERMISSIONS).flatMap(
    ([permission, required]) => {
      const granted = USER_PERMISSIONS.has(permission)
        ? capabilities.appPermissions
        : capabilities.permissions;
      if (granted === null) return [];
      const level = granted[permission];
      return level === "write" || (required === "read" && level === "read")
        ? []
        : [`${permission}:${required}`];
    },
  );
  return { events: [...events].sort(), permissions: permissions.sort() };
}
/** Snapshot identity of the App that `metadata` describes; null without a User/Organization owner. */
export function githubAppIdentity(metadata: GithubAppMetadata | null): GithubAppIdentity | null {
  const owner = metadata?.owner;
  if (!metadata || !owner || (owner.type !== "User" && owner.type !== "Organization")) return null;
  return { slug: metadata.slug, ownerLogin: owner.login, ownerType: owner.type };
}

/**
 * The snapshot a writer stores after a pre-read CAS held: the candidate, except
 * that a candidate without App metadata never replaces known App metadata.
 */
export function nextCapabilitySnapshot(
  stored: GithubAppCapabilities | null | undefined,
  candidate: GithubAppCapabilities,
): GithubAppCapabilities {
  if (!stored || candidate.events !== null || stored.events === null) return candidate;
  return {
    events: stored.events,
    appPermissions: stored.appPermissions,
    permissions: candidate.permissions,
    permissionsCheckedAt: candidate.permissionsCheckedAt ?? candidate.checkedAt,
    ...(stored.app !== undefined ? { app: stored.app } : {}),
    checkedAt: stored.checkedAt,
  };
}

const EVENT_PERMISSIONS: Readonly<Record<string, string>> = {
  issues: "issues",
  issue_comment: "issues",
  pull_request: "pull_requests",
  pull_request_review: "pull_requests",
  pull_request_review_comment: "pull_requests",
  push: "contents",
  release: "contents",
  create: "contents",
  deployment: "deployments",
  deployment_status: "deployments",
  status: "statuses",
  check_run: "checks",
  check_suite: "checks",
  workflow_job: "actions",
  workflow_run: "actions",
};

export interface GithubAppEventAvailability {
  state: "available" | "unavailable" | "unknown";
  reasonCode: string | null;
  message: string | null;
  checkedAt: string | null;
}
/** A missing or old diagnostic snapshot is unknown, never a connectivity health failure. */
export function githubAppEventAvailability(
  connection: Pick<typeof accountIntegrations.$inferSelect, "config">,
  eventName: string,
): GithubAppEventAvailability {
  const parsed = githubAppInstallationConfigSchema.safeParse(connection.config);
  const capabilities = parsed.success ? parsed.data.capabilities : undefined;
  const checkedAt = capabilities?.checkedAt ?? null;
  const age = checkedAt ? Date.now() - Date.parse(checkedAt) : Infinity;
  if (
    !capabilities ||
    capabilities.events === null ||
    age < 0 ||
    age > GITHUB_APP_CAPABILITY_TTL_MS
  )
    return {
      state: "unknown",
      reasonCode: "capabilities_unchecked",
      message: "GitHub App event capabilities have not been checked recently.",
      checkedAt,
    };
  if (!capabilities.events.includes(eventName))
    return {
      state: "unavailable",
      reasonCode: "github_app_event_missing",
      message: `Update your GitHub App: add event ${eventName}.`,
      checkedAt,
    };
  const permission = EVENT_PERMISSIONS[eventName];
  if (permission && capabilities.permissions === null)
    return {
      state: "unknown",
      reasonCode: "capabilities_unchecked",
      message: "GitHub installation permissions have not been checked.",
      checkedAt,
    };
  const required = permission ? GITHUB_APP_DEFAULT_PERMISSIONS[permission] : undefined;
  const granted = permission ? capabilities.permissions?.[permission] : undefined;
  if (permission && required && granted !== "write" && !(required === "read" && granted === "read"))
    return {
      state: "unavailable",
      reasonCode: "github_app_permission_missing",
      message: `Update your GitHub App: add permission ${permission}:${required}.`,
      checkedAt,
    };
  return { state: "available", reasonCode: null, message: null, checkedAt };
}

export function pushAdmissionChanged(
  before: GithubAppCapabilities | undefined,
  after: GithubAppCapabilities | undefined,
) {
  // An open form may still show a grant observed before its snapshot expired.
  if (hasPushPermissions(before?.permissions) && !hasPushPermissions(after?.permissions))
    return true;
  const now = Date.now();
  return (
    hasPushPermissions(freshInstallationPermissions(before, now)) !==
    hasPushPermissions(freshInstallationPermissions(after, now))
  );
}

export function freshInstallationPermissions(
  capabilities: GithubAppCapabilities | undefined,
  nowMs: number,
): Record<string, string> | null {
  if (!capabilities?.permissions) return null;
  const age = nowMs - Date.parse(capabilities.permissionsCheckedAt ?? capabilities.checkedAt);
  return age >= 0 && age <= GITHUB_APP_CAPABILITY_TTL_MS ? capabilities.permissions : null;
}

/**
 * Installation permissions `required` lacks, from a fresh snapshot only. Null when
 * the snapshot is missing, unchecked or older than `GITHUB_APP_CAPABILITY_TTL_MS`.
 */
export function missingInstallationPermissions(
  config: AccountIntegrationConfig | null,
  required: Readonly<Record<string, string>>,
  now: Date,
): string[] | null {
  const parsed = githubAppInstallationConfigSchema.safeParse(config);
  const capabilities = parsed.success ? parsed.data.capabilities : undefined;
  const granted = freshInstallationPermissions(capabilities, now.getTime());
  if (!granted) return null;
  return Object.entries(required)
    .filter(([permission, level]) => {
      const have = granted[permission];
      return have !== "write" && !(level === "read" && have === "read");
    })
    .map(([permission, level]) => `${permission}:${level}`)
    .sort();
}
