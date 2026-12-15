import type { RuntimeKind } from "@/server/runtime/ownership";
import type { RuntimeAdapterType } from "@/lib/adapter-types";
import type {
  ADAPTERS_V1,
  INTEGRATION_PROVIDERS_V1,
  RUNTIME_OWNER_TYPES_V1,
  TASK_KINDS_V1,
  TASK_SOURCES_V1,
} from "@/lib/telemetry/schema";
import type { IntegrationProvider, TaskKind, TaskSource } from "@/server/db/schema";

export const ADAPTER_MAP_V1 = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
} as const satisfies Record<RuntimeAdapterType, (typeof ADAPTERS_V1)[number]>;

export const INTEGRATION_PROVIDER_MAP_V1 = {
  slack: "slack",
  mcp: "mcp",
  gitlab_instance: "gitlab_instance",
  github_app: "github_app",
  gitlab_bot: "gitlab_bot",
  git_pat: "other",
} as const satisfies Record<IntegrationProvider, (typeof INTEGRATION_PROVIDERS_V1)[number]>;

export const RUNTIME_OWNER_TYPE_MAP_V1 = {
  shared: "account",
  dedicated: "user",
} as const satisfies Record<RuntimeKind, (typeof RUNTIME_OWNER_TYPES_V1)[number]>;

export const TASK_KIND_MAP_V1 = {
  regular: "regular",
  manager: "manager",
  goal: "goal",
  collab: "collab",
} as const satisfies Record<TaskKind, (typeof TASK_KINDS_V1)[number]>;

export const TASK_SOURCE_MAP_V1 = {
  user: "user",
  slack: "slack",
  github: "github",
  gitlab: "gitlab",
  webhook: "webhook",
  schedule: "schedule",
} as const satisfies Record<TaskSource, (typeof TASK_SOURCES_V1)[number]>;
