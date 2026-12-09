import { z } from "zod";

export const DEPLOY_MODES_V1 = Object.freeze(["compose", "k8s", "unknown"] as const);
export const RUNTIME_OWNER_TYPES_V1 = Object.freeze(["account", "user", "other"] as const);
export const ADAPTERS_V1 = Object.freeze(["claude", "codex", "opencode", "other"] as const);
export const INTEGRATION_PROVIDERS_V1 = Object.freeze([
  "slack",
  "mcp",
  "gitlab_instance",
  "github_app",
  "gitlab_bot",
  "other",
] as const);
export const TASK_KINDS_V1 = Object.freeze([
  "regular",
  "manager",
  "goal",
  "collab",
  "other",
] as const);
export const TASK_SOURCES_V1 = Object.freeze([
  "user",
  "slack",
  "github",
  "gitlab",
  "api",
  "webhook",
  "schedule",
  "other",
] as const);

/** SemVer 2.0.0 pattern from semver.org. */
export const SEMVER_V1_REGEX =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** @public Maximum serialized heartbeat size in bytes. */
export const MAX_BODY_BYTES = 256 * 1024;
/** @public Version emitted by the heartbeat sender. */
export const TELEMETRY_SCHEMA_VERSION = 1;

const count = z.number().int().nonnegative();

const accountV1 = z
  .object({
    account_tid: z.uuid(),
    active_users_7d: count,
    tasks_created_7d: count,
    launched_agents_7d_by_adapter: z
      .object({ claude: count, codex: count, opencode: count, other: count })
      .strict(),
    integrations_connected_by_provider: z
      .object({
        slack: count,
        mcp: count,
        gitlab_instance: count,
        github_app: count,
        gitlab_bot: count,
        other: count,
      })
      .strict(),
    tasks_with_worker_7d: count,
    tasks_without_worker_7d: count,
    tasks_validated_7d: count,
    tasks_by_kind_7d: z
      .object({ regular: count, manager: count, goal: count, collab: count, other: count })
      .strict(),
    tasks_by_source_7d: z
      .object({
        user: count,
        slack: count,
        github: count,
        gitlab: count,
        api: count,
        webhook: count,
        schedule: count,
        other: count,
      })
      .strict(),
    projects_memory_on: count,
    projects_memory_off: count,
    projects_with_repo: count,
    projects_without_repo: count,
    projects_retention_on: count,
    projects_retention_off: count,
    users_with_push_subscription: count,
    loops_enabled: count,
    schedules_enabled: count,
    documents_created_7d: count,
  })
  .strict();

export const heartbeatSchemaV1 = z
  .object({
    schema_version: z.literal(1),
    instance_id: z.uuid(),
    app_version: z.string().regex(SEMVER_V1_REGEX),
    deploy_mode: z.enum(DEPLOY_MODES_V1),
    accounts_count: count,
    accounts_truncated: z.boolean(),
    runtimes_connected_7d: count,
    runtimes_connected_7d_by_owner_type: z
      .object({ account: count, user: count, other: count })
      .strict(),
    auth_password: z.boolean(),
    auth_github: z.boolean(),
    auth_gitlab_com: z.boolean(),
    auth_gitlab_self_hosted: z.boolean(),
    github_app_configured: z.boolean(),
    accounts: z.array(accountV1).max(100),
  })
  .strict();

/** @public The V1 account record. */
export type HeartbeatAccountV1 = z.infer<typeof accountV1>;
/** @public The V1 heartbeat payload. */
export type HeartbeatV1 = z.infer<typeof heartbeatSchemaV1>;

/** @public Append-only once released; never replace a shipped schema. */
export const SHIPPED_SCHEMAS = { 1: heartbeatSchemaV1 } as const;
