import { maxRecordKeys } from "@/lib/record-key-count";
import { z } from "zod";

import { RUNTIME_ADAPTER_IDS, type RuntimeAdapterType } from "@/lib/adapter-types";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";

const utf8Length = (value: string): number => new TextEncoder().encode(value).length;
const jsonUtf8Length = (value: object): number => utf8Length(JSON.stringify(value));

const MAX_HARNESS_ENV_KEYS = 64;
const MAX_HARNESS_NATIVE_KEYS = 128;

const envKeySchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .max(128);
const envSchema = z
  .record(
    envKeySchema,
    z.string().refine((value) => utf8Length(value) <= 4096, "Value exceeds 4096 UTF-8 bytes"),
  )
  .check(maxRecordKeys(MAX_HARNESS_ENV_KEYS));
const argsSchema = z
  .array(
    z
      .string()
      .min(1)
      .refine((value) => utf8Length(value) <= 1024, "Argument exceeds 1024 UTF-8 bytes"),
  )
  .max(64);
const nativeSchema = z
  .record(
    z
      .string()
      .min(1)
      .refine((value) => utf8Length(value) <= 128, "Key exceeds 128 UTF-8 bytes"),
    jsonValueSchema,
  )
  .check(maxRecordKeys(MAX_HARNESS_NATIVE_KEYS));

/** Claude and OpenCode output style, rendered into the agent prompt. */
export const OUTPUT_STYLES = ["default", "concise", "explanatory"] as const;
export type OutputStyle = (typeof OUTPUT_STYLES)[number];

/** Codex `model_verbosity`; `default` leaves the model's own default. */
export const CODEX_VERBOSITIES = ["default", "low", "medium", "high"] as const;

const commonFields = {
  env: envSchema.optional(),
  args: argsSchema.optional(),
  native: nativeSchema.optional(),
};

const claudeSchema = z
  .object({
    ...commonFields,
    workflows: z.boolean().optional(),
    artifacts: z.boolean().optional(),
    gitInstructions: z.boolean().optional(),
    promptSuggestions: z.boolean().optional(),
    terminalTitle: z.boolean().optional(),
    autoUpdate: z.boolean().optional(),
    commitAttribution: z.boolean().optional(),
    askUserQuestion: z.boolean().optional(),
    bundledSkills: z.boolean().optional(),
    claudeAiSync: z.boolean().optional(),
    sessionTools: z.boolean().optional(),
    outputStyle: z.enum(OUTPUT_STYLES).optional(),
  })
  .strict();
const codexSchema = z
  .object({
    ...commonFields,
    startupUpdateCheck: z.boolean().optional(),
    multiAgent: z.boolean().optional(),
    apps: z.boolean().optional(),
    bundledSkills: z.boolean().optional(),
    verbosity: z.enum(CODEX_VERBOSITIES).optional(),
  })
  .strict();
const opencodeSchema = z
  .object({
    ...commonFields,
    outputStyle: z.enum(OUTPUT_STYLES).optional(),
    snapshots: z.boolean().optional(),
    autoUpdate: z.boolean().optional(),
    externalSkills: z.boolean().optional(),
  })
  .strict();

const rawHarnessSettingsSchema = z
  .object({
    version: z.literal(1),
    claude: claudeSchema.optional(),
    codex: codexSchema.optional(),
    opencode: opencodeSchema.optional(),
  })
  .strict();

const PROTECTED_ENV = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "HOME",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "LD_PRELOAD",
  "NODE_OPTIONS",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "PATH",
  "OPENCODE_API_KEY",
  "OPENCODE_AUTH_CONTENT",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_DISABLE_PROJECT_CONFIG",
  "OPENCODE_PERMISSION",
  "OPENCODE_AUTO_SHARE",
  "OPENCODE_DISABLE_SHARE",
  "OPENCODE_DISABLE_AUTOCOMPACT",
  "OPENCODE_DISABLE_AUTOUPDATE",
  "OPENCODE_ROUTE",
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_SERVER_USERNAME",
  "OPENCODE_TEST_MANAGED_CONFIG_DIR",
  "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_DISABLE_REMOTE_CONTROL",
  "CLAUDE_CODE_DISABLE_AGENT_VIEW",
  "CLAUDE_CODE_DISABLE_WORKFLOWS",
  "CLAUDE_CODE_DISABLE_ARTIFACT",
  "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS",
  "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION",
  "CLAUDE_CODE_DISABLE_TERMINAL_TITLE",
  "DISABLE_AUTOUPDATER",
]);
const PROTECTED_ARGS = [
  "--model",
  "--session-id",
  "--resume",
  "--settings",
  "--mcp-config",
  "--strict-mcp-config",
  "--permission-mode",
  "--dangerously-skip-permissions",
  "--sandbox",
  "--config",
  "--share",
  "--port",
  "--hostname",
  "--listen",
  "--effort",
  "--system-prompt-file",
  "--setting-sources",
  "--disallowed-tools",
  "--bare",
  "--safe-mode",
  "-c",
];
const PROTECTED_NATIVE: Record<RuntimeAdapterType, ReadonlySet<string>> = {
  claude: new Set([
    "disableRemoteControl",
    "disableAgentView",
    "disableAllHooks",
    "allowManagedHooksOnly",
    "mcpServers",
    "permissions",
    "hooks",
    "model",
    "apiKeyHelper",
    "env",
  ]),
  codex: new Set([
    "mcp_servers",
    "model",
    "model_provider",
    "model_providers",
    "profile",
    "profiles",
    "sandbox_mode",
    "approval_policy",
    "model_auto_compact_token_limit",
    "check_for_update_on_startup",
    "memories",
  ]),
  opencode: new Set([
    "share",
    "autoshare",
    "mcp",
    "permission",
    "model",
    "provider",
    "agent",
    "snapshot",
    "autoupdate",
  ]),
};

function isProtectedArg(arg: string): boolean {
  return (
    arg.startsWith("-c") ||
    PROTECTED_ARGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`))
  );
}

function containsNull(value: JsonValue): boolean {
  if (value === null) return true;
  if (Array.isArray(value)) return value.some(containsNull);
  if (typeof value === "object") return Object.values(value).some(containsNull);
  return false;
}

function validateAdapterSettings(
  adapter: RuntimeAdapterType,
  value: { env?: Record<string, string>; args?: string[]; native?: Record<string, JsonValue> },
  ctx: z.RefinementCtx,
): void {
  for (const key of Object.keys(value.env ?? {})) {
    if (key.startsWith("UNC_") || key.startsWith("GIT_") || PROTECTED_ENV.has(key)) {
      ctx.addIssue({
        code: "custom",
        path: [adapter, "env", key],
        message: "Runtime-owned variable",
      });
    }
  }
  for (const [index, arg] of (value.args ?? []).entries()) {
    if (isProtectedArg(arg)) {
      ctx.addIssue({
        code: "custom",
        path: [adapter, "args", index],
        message: "Runtime-owned flag",
      });
    }
  }
  for (const key of Object.keys(value.native ?? {})) {
    if (PROTECTED_NATIVE[adapter].has(key)) {
      ctx.addIssue({
        code: "custom",
        path: [adapter, "native", key],
        message: "Runtime-owned setting",
      });
    }
  }
  if (adapter === "codex") {
    const features = value.native?.features;
    if (
      features &&
      typeof features === "object" &&
      !Array.isArray(features) &&
      "memories" in features
    ) {
      ctx.addIssue({
        code: "custom",
        path: [adapter, "native", "features", "memories"],
        message: "Runtime-owned setting",
      });
    }
    if (Object.values(value.native ?? {}).some(containsNull)) {
      ctx.addIssue({
        code: "custom",
        path: [adapter, "native"],
        message: "Codex native settings cannot contain null",
      });
    }
  }
}

export const harnessSettingsSchema = rawHarnessSettingsSchema.superRefine((value, ctx) => {
  if (jsonUtf8Length(value) > 32_768) {
    ctx.addIssue({ code: "custom", message: "Harness settings exceed 32 KiB" });
  }
  for (const adapter of RUNTIME_ADAPTER_IDS) {
    const settings = value[adapter];
    if (settings) validateAdapterSettings(adapter, settings, ctx);
    if (jsonUtf8Length(resolveParsedHarnessSettings(value, adapter)) > 32_768) {
      ctx.addIssue({
        code: "custom",
        path: [adapter],
        message: "Resolved harness settings exceed 32 KiB",
      });
    }
  }
});

export type ProjectHarnessSettings = z.infer<typeof rawHarnessSettingsSchema>;

export type ResolvedHarnessSettings = Readonly<{
  env: Record<string, string>;
  args: string[];
  native: Record<string, JsonValue>;
  options: Record<string, boolean>;
}>;

export const resolvedHarnessSettingsSchema = z
  .object({
    env: envSchema,
    args: argsSchema,
    native: nativeSchema,
    options: z.record(z.string().min(1).max(128), z.boolean()),
  })
  .strict();

/**
 * Options that default off are sent only when enabled: absent means off on the
 * runtime, and a runtime that predates an option rejects its key.
 */
function enabledOptions<S extends object, K extends keyof S & string>(
  settings: S | undefined,
  keys: readonly K[],
): Partial<Record<K, true>> {
  return Object.fromEntries(
    keys.filter((key) => settings?.[key] === true).map((key) => [key, true]),
  ) as Partial<Record<K, true>>;
}

function resolveParsedHarnessSettings(
  parsed: ProjectHarnessSettings,
  adapter: RuntimeAdapterType,
): ResolvedHarnessSettings {
  const settings = parsed[adapter];
  const common = {
    env: settings?.env ?? {},
    args: settings?.args ?? [],
    native: settings?.native ?? {},
  };
  switch (adapter) {
    case "claude": {
      const claude = parsed.claude;
      return {
        ...common,
        options: {
          autoMemory: false,
          remoteControl: false,
          agentView: false,
          workflows: claude?.workflows ?? false,
          artifacts: claude?.artifacts ?? false,
          gitInstructions: claude?.gitInstructions ?? false,
          promptSuggestions: claude?.promptSuggestions ?? false,
          terminalTitle: claude?.terminalTitle ?? false,
          autoUpdate: claude?.autoUpdate ?? false,
          commitAttribution: claude?.commitAttribution ?? true,
          ...enabledOptions(claude, [
            "askUserQuestion",
            "bundledSkills",
            "claudeAiSync",
            "sessionTools",
          ]),
        },
      };
    }
    case "codex": {
      const verbosity = parsed.codex?.verbosity ?? "default";
      return {
        ...common,
        // The named option wins over an Advanced native `model_verbosity`.
        native:
          verbosity === "default"
            ? common.native
            : { ...common.native, model_verbosity: verbosity },
        options: {
          memory: false,
          startupUpdateCheck: parsed.codex?.startupUpdateCheck ?? false,
          ...enabledOptions(parsed.codex, ["multiAgent", "apps", "bundledSkills"]),
        },
      };
    }
    case "opencode":
      return {
        ...common,
        options: {
          sharing: false,
          snapshots: parsed.opencode?.snapshots ?? false,
          autoUpdate: parsed.opencode?.autoUpdate ?? false,
          ...enabledOptions(parsed.opencode, ["externalSkills"]),
        },
      };
  }
}

/**
 * The output style the agent prompt renders for the selected adapter. Codex
 * has native verbosity instead, so it never gets a prompt style.
 */
export function resolvePromptOutputStyle(
  stored: ProjectHarnessSettings | null,
  adapter: RuntimeAdapterType,
): OutputStyle {
  if (adapter === "codex") return "default";
  return harnessSettingsSchema.parse(stored ?? { version: 1 })[adapter]?.outputStyle ?? "default";
}

/** Resolves a project's validated settings for the selected launch adapter. */
export function resolveHarnessSettings(
  stored: ProjectHarnessSettings | null,
  adapter: RuntimeAdapterType,
): ResolvedHarnessSettings {
  return resolveParsedHarnessSettings(
    harnessSettingsSchema.parse(stored ?? { version: 1 }),
    adapter,
  );
}
