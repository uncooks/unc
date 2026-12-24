import { legacyParkSchema } from "@/server/git/verified-repository-owner";
import { agentResourceUsageSchema } from "@/lib/agent-resource-usage";
import { wireFeedbackRequestSchema } from "@/lib/feedback";
import { toolchainsErrorTailSchema } from "@/lib/toolchains-error-tail";
import {
  RUNTIME_TOOLCHAINS_MAX,
  TOOLCHAINS_RETENTION_KEYS_MAX,
  runtimeToolchainSchema,
} from "@/lib/runtime-toolchains";
import { providerPublicFailureCodes } from "@/server/engine/chat-failure-copy";
import {
  mcpStdioCommandSchema,
  mcpStdioPackageSchema,
  mcpStdioArgsSchema,
  mcpStdioEnvNameSchema,
} from "@/lib/mcp-stdio";
import { kbsTrustAnchorSchema } from "@/lib/kbs-trust-anchor";
import { ownKeyRecordSchema } from "@/lib/own-key-record";
import {
  forgeWireIdSchema,
  forgeOperationSchemas,
  forgeOperationValueSchemas,
} from "@/server/git/forge-schemas";
import {
  effectiveGitRepoUrlSchema,
  repositoryOwnerMatchesEndpoint,
  savedGitRepoUrlSchema,
  verifiedGitRepositorySchema,
  verifiedRepositoryOwnerSchema,
  type VerifiedRepositoryOwner,
} from "@/server/git/verified-repository-owner";
// DO_NOT_TRACK also opts out previews of revisions without the unc cloud access gate.
export const DIAL_OUT_OFF_PREFIX = "export UNC_CLOUD_ACCESS=none DO_NOT_TRACK=1\n";
import { base64UrlSchema, publicKeySchema, sealedEnvelopeSchema } from "@/lib/sealed-secret";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import { normalizeBranchName } from "@/lib/git-ref";
import {
  pushBranchInputSchema,
  pushBranchResultSchema,
  createPullRequestInputSchema,
  createPullRequestResultSchema,
  updatePullRequestPatchSchema,
  pullRequestStatusSchema,
} from "@/server/git/schemas";
import { RUNTIME_ADAPTER_IDS, RUNTIME_MODEL_TIERS } from "@/lib/adapter-types";
import {
  COMMAND_GUARDRAIL_NAME_MAX,
  COMMAND_GUARDRAIL_REASON_MAX,
  commandPrefixSchema,
  flattenGuardrailDisplayText,
} from "@/lib/agent-rules";
import { resolvedHarnessSettingsSchema } from "@/lib/harness-settings";
import { PROJECT_CLEANUP_COMMAND_MAX } from "@/lib/project-description";
import { MAX_AUTO_COMPACT_TOKENS, MIN_AUTO_COMPACT_TOKENS } from "@/lib/model-compaction-policy";
import { parseDocumentTaskRefSource, parseUncRef } from "@/lib/unc-ref";
/** Bounds on host display telemetry accepted from runtimes. */
export const MAX_RUNTIME_CPU_CORES = 1024;
export const MAX_RUNTIME_TOTAL_RAM_BYTES = 1024 * 2 ** 30;
export type { RuntimeAdapterType } from "@/lib/adapter-types";

export const wireSecretSchema = sealedEnvelopeSchema;
export type WireSecret = z.infer<typeof wireSecretSchema>;

/** Wire protocol version; bump when breaking JSON shape. */
export const RUNTIME_PROTOCOL_VERSION = 37 as const;

/**
 * WebSocket close code for a Handshake refused because another runtime process
 * holds this runtime id. Must match `RUNTIME_ALREADY_CONNECTED_CLOSE_CODE` in
 * runtime/src/wire.rs.
 */
export const RUNTIME_ALREADY_CONNECTED_CLOSE_CODE = 4409 as const;

/** Push ids: a ULID or a derived command id. Mirrors `validate_push_id` in
 * runtime/src/wire.rs. */
export const gitPushIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/);
/** Mirrors `MAX_PRE_PUSH_HOOK_TIMEOUT_SECS` in runtime/src/wire.rs. */
export const MAX_PRE_PUSH_HOOK_TIMEOUT_SECS = 7200;
export const prePushHookTimeoutSecsSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_PRE_PUSH_HOOK_TIMEOUT_SECS);
/** The runtime caps a push error at 32 KiB plus a truncation note. */
const MAX_GIT_PUSH_ERROR_CHARS = 33 * 1024;
/**
 * The runtime can read and write the host's opencode `auth.json` and drive its
 * OAuth routes (`OpencodeAuth`).
 *
 * The runtime advertises this only when the `opencode`
 * binary is installed, a repos dir exists for the auth helper's private
 * store, and the target is Linux. So its absence also means "this host cannot
 * serve the flow", which is why the UI is hidden rather than degraded.
 */
export const OPENCODE_AUTH_CAPABILITY = "opencode-auth-v1" as const;

export const MCP_STDIO_CAPABILITY = "mcp-stdio-v1" as const;

/**
 * The runtime delivers a `SpawnAgent`'s `continueInput` as the new process's
 * first input, ahead of any input staged for the spawn.
 */
export const SPAWN_CONTINUE_INPUT_CAPABILITY = "spawn-continue-input-v1" as const;

/** Provider branch lookup and create-only provisioning can bind an immutable repository ID. */
export const REPOSITORY_EDITOR_READS_CAPABILITY = "repository-editor-reads-v1" as const;
export const REPOSITORY_BOUND_BRANCHES_CAPABILITY = "repository-bound-branches-v1" as const;
const REPOSITORY_BOUND_READS_CAPABILITY = "repository-bound-reads-v1" as const;
/**
 * A flagged `branch_rules` also reads GitHub's classic protection inventory
 * and answers `branchPolicy`, the policy a missing branch would get.
 */
export const GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY = "github-branch-policy-evidence-v1" as const;
export const BRANCH_RULE_CREDENTIALS_CAPABILITY = "branch-rule-credentials-v1" as const;
export const PINNED_START_BRANCH_CHECK_CAPABILITY = "pinned-start-branch-check-v1" as const;
/** Provision checks signing rules before checking or creating the branch. */
export const REPOSITORY_BOUND_PROVISION_CAPABILITIES = [
  REPOSITORY_BOUND_BRANCHES_CAPABILITY,
  REPOSITORY_BOUND_READS_CAPABILITY,
] as const;

export const TOOLCHAINS_CAPABILITY = "toolchains-v1" as const;

export const PINNED_PUBLICATION_CAPABILITY = "pinned-publication-v1";
export const REPOSITORY_BOUND_HOOKS_CAPABILITY = "repository-bound-hooks-v1" as const;
/**
 * The runtime knows the `PruneBranches` command. A runtime without it would
 * fail to decode the whole frame, so the command never goes out without it.
 */
export const PRUNE_BRANCHES_CAPABILITY = "prune_branches_v1" as const;
/** At most this many repo entries in one `PruneBranches` keep set. */
export const PRUNE_BRANCHES_MAX_REPOS = 1_000;
/** At most this many branch names across all repo entries of one `PruneBranches`. */
export const PRUNE_BRANCHES_MAX_KEEP_BRANCHES = 50_000;

/** Feature availability varies by runtime host. */
export const HOST_RUNTIME_CAPABILITIES: readonly string[] = [
  MCP_STDIO_CAPABILITY,
  TOOLCHAINS_CAPABILITY,
  OPENCODE_AUTH_CAPABILITY,
];

/**
 * Wall-clock cap the runtime clamps a cleanup command to. `rm -rf` over a large
 * `target/` is the realistic worst case; anything past this is a command that
 * is not going to finish, and the runtime kills its process group.
 */
export const WORKSPACE_CLEAN_TIMEOUT_SECS = 300;

/**
 * Correlates commands and acks, and is the runtime's replay-suppression key.
 *
 * A bare `ulid()` when a logical command maps one-to-one onto a durable record
 * (a `task_effects` row id, say). When ONE durable record has to issue SEVERAL
 * distinct commands, each carries the record's ULID plus a `:`-delimited
 * qualifier naming which one it is — `<effectId>:remove-worktree`. The whole id
 * must stay byte-stable across retries of that same logical command, because
 * the runtime caches the ack under it (`CommandResultCache`, `ws_client/mod.rs`)
 * and, while that entry survives, replays it instead of re-entering the engine.
 * That cache is bounded and process-local, so this narrows the retry window
 * rather than making a command at-most-once. Two different commands
 * sharing an id are rejected there as a payload-fingerprint mismatch, so the
 * qualifier is what keeps siblings apart.
 *
 * Deliberately NOT `z.ulid()`. The runtime types `command_id` as a bare String
 * and never parses it; pinning a bare ULID here only meant every qualified id
 * threw in `serializeControlPlaneMessage` before reaching the socket.
 */
export const wireCommandIdSchema = z
  .string()
  .max(512)
  .regex(
    /^[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}(?::[A-Za-z0-9][A-Za-z0-9_-]*)*$/,
    "expected a ULID, optionally followed by `:`-delimited qualifiers",
  );

/** `runtimes.id` in the control plane (ULID). */
export const wireRuntimeIdSchema = z.ulid();

/**
 * DB `agents.id` (serial) on the wire as a decimal string, within safe integer range.
 */
export const wireAgentIdSchema = z
  .string()
  .regex(/^\d+$/, "agentId must be a decimal integer string")
  .refine((s) => {
    const n = Number(s);
    return Number.isSafeInteger(n) && n >= 1;
  }, "agentId must be a positive integer in Number.MAX_SAFE_INTEGER range");
/** Agent data commands carry the database's positive serial ID as a JSON number. */
const numericWireAgentIdSchema = z.int().min(1).max(2_147_483_647);
const exactAgentCommandIdentitySchema = {
  expectedExecutionGeneration: z.number().int().nonnegative(),
  expectedSpawnIncarnationId: z.uuid(),
} as const;
const exactTaskExecutionFields = {
  taskId: z
    .string()
    .min(1)
    .max(256)
    .refine((value) => Buffer.byteLength(value, "utf8") <= 256, "Task id exceeds 256 UTF-8 bytes"),
  ...exactAgentCommandIdentitySchema,
  expectedSpawnIncarnationId: z.uuid().lowercase(),
} as const;
// Repository-scoped inspection can outlive an agent row and never selects a checkout.
const repositoryInspectionAgentIdSchema = z.union([wireAgentIdSchema, z.literal("repository")]);

/** Correlates streaming `AgentResponseDelta` chunks with final `AgentMessage` (Rust `u64`). */
export const wireResponseIdSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** Process-lifetime identity for the runtime's ordered projection-state stream. */
export const runtimeStateStreamEpochSchema = z.uuid();
export type RuntimeStateStreamEpoch = z.infer<typeof runtimeStateStreamEpochSchema>;

/**
 * Sequence allocated once, at the runtime's process-lifetime signal stamping
 * choke point. Zero is reserved for an ActiveAgents snapshot taken before the
 * process has emitted any ordered projection-state signal.
 */
export const runtimeStateSequenceSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export type RuntimeStateSequence = z.infer<typeof runtimeStateSequenceSchema>;

/**
 * Runtime classification of a spawn or push failure. `transient` is an
 * exhausted transient git transport error, or a spawn timeout that expired in
 * a network phase. `shutdown_cancelled` is a spawn that terminal runtime
 * shutdown cancelled before it launched. An absent class is treated like
 * `permanent`.
 */
export const runtimeErrorClassSchema = z.enum([
  "transient",
  "permanent",
  "auth_rejected",
  "remote_head_moved",
  "shutdown_cancelled",
  // A push the forge refused for a missing permission (GitHub's workflow scope).
  "permission_denied",
]);

/** Push failures never carry the spawn-only `shutdown_cancelled` class. */
const gitPushErrorClassSchema = runtimeErrorClassSchema.exclude(["shutdown_cancelled"]);

export const runtimeStateSequenceHighWaterSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

/** ISO-8601 instant (e.g. `toISOString()` output). */
export const wireIsoInstantSchema = z.iso.datetime();

/** CLI adapters supported on the WebSocket wire and in control-plane commands. */
export const runtimeAdapterTypeSchema = z.enum(RUNTIME_ADAPTER_IDS);

/** Per-role agent configuration (adapter type + model). */
export const agentConfigSchema = z
  .object({
    type: runtimeAdapterTypeSchema,
    model: z.string().min(1).max(256),
    /** Optional reasoning-effort level. Absent = adapter default (no flag sent). */
    effort: z.string().min(1).max(256).optional(),
  })
  .strict();

const MAX_PATH_LEN = 4096;
const MAX_SHORT_TEXT = 65_535;
const MAX_LONG_TEXT = 2_000_000;
export const MAX_WRITE_AGENT_FILE_BYTES = 1024 * 1024;
export const MAX_SERIALIZED_RUNTIME_COMMAND_BYTES = 8 * 1024 * 1024;
/**
 * Largest inline `PresentFile` artifact, matching `MAX_PRESENT_FILE_BYTES`
 * in `runtime/src/engine/mod.rs`. Larger files stream through the upload capability.
 */
export const MAX_PRESENT_FILE_BYTES = 8 * 1024 * 1024;
/** Base64 length of a `MAX_PRESENT_FILE_BYTES` file: `AgentArtifact.contents`. */
export const MAX_ARTIFACT_CONTENTS_LEN = Math.ceil(MAX_PRESENT_FILE_BYTES / 3) * 4;
/**
 * Cap on a `ListBranchCommits` reply, matching `MAX_BRANCH_COMMITS` in
 * `runtime/src/worktree/monitor.rs`. The runtime errors rather than truncating
 * whenever it has a base to exclude, so hitting this bound means the exclusion
 * was wrong, not that the branch is long.
 */
export const MAX_BRANCH_COMMITS = 1000;

export const LIST_WORKTREES_MAX_PAGE_SIZE = 512;
export const LIST_WORKTREES_MAX_CHECK_PATHS = 128;
export const LIST_WORKTREES_MAX_CURSOR_BYTES = 2 * 1024;
const listWorktreesCursorSchema = z
  .string()
  .min(1)
  .max(LIST_WORKTREES_MAX_CURSOR_BYTES)
  .superRefine((cursor, ctx) => {
    if (Buffer.byteLength(cursor, "utf8") > LIST_WORKTREES_MAX_CURSOR_BYTES) {
      ctx.addIssue({
        code: "too_big",
        maximum: LIST_WORKTREES_MAX_CURSOR_BYTES,
        origin: "string",
        inclusive: true,
        message: "ListWorktrees cursor exceeds the 2 KiB UTF-8 limit",
      });
    }
  });

const pathStringSchema = z.string().min(1).max(MAX_PATH_LEN);
const agentPathComponentSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => value !== "." && value !== ".." && !/[\\/\0]/u.test(value),
    "expected one safe path component",
  );
export const relativeAgentPathSchema = pathStringSchema.refine(
  (value) =>
    !value.startsWith("/") &&
    !value.endsWith("/") &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    value
      .split("/")
      .every((component) => component !== "" && component !== "." && component !== ".."),
  "expected a relative path under the agent directory",
);
const agentFileSchema = z
  .object({
    path: relativeAgentPathSchema,
    content: z.string(),
  })
  .strict();
const spawnAgentFileSchema = agentFileSchema.refine(
  (file) => Buffer.byteLength(file.content, "utf8") <= MAX_WRITE_AGENT_FILE_BYTES,
  `spawn file content must be at most ${String(MAX_WRITE_AGENT_FILE_BYTES)} UTF-8 bytes`,
);
const canonicalTaskRefSchema = z
  .string()
  .max(512)
  .refine((value) => {
    const parsed = parseUncRef(value);
    return parsed?.kind === "task";
  }, "expected a canonical task ref");
const canonicalArtifactRefSchema = z
  .string()
  .max(512)
  .refine((value) => {
    const parsed = parseUncRef(value);
    return parsed?.kind === "artifact";
  }, "expected a canonical artifact ref");
const canonicalDocumentRevisionRefSchema = z
  .string()
  .max(512)
  .refine((value) => {
    const parsed = parseUncRef(value);
    return parsed?.kind === "documentRevision";
  }, "expected a canonical document revision ref");
const canonicalDocumentSourceRefSchema = z
  .string()
  .max(512)
  .refine((value) => parseDocumentTaskRefSource(value) !== null, {
    message: "expected a canonical document revision or proposal ref",
  });
const safeTaskRefFilenameSchema = z
  .string()
  .min(1)
  .max(MAX_PATH_LEN)
  .refine(
    (value) =>
      value !== "." &&
      value !== ".." &&
      !value.includes("/") &&
      !value.includes("\\") &&
      !value.includes("\0"),
    "expected one safe filename component",
  );
export const taskRefSourceSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("artifact"),
      ref: canonicalArtifactRefSchema,
      filename: safeTaskRefFilenameSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("document_revision"),
      ref: canonicalDocumentRevisionRefSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("document_proposal"),
      ref: canonicalDocumentSourceRefSchema.refine(
        (value) => parseDocumentTaskRefSource(value)?.kind === "documentProposal",
        "expected a canonical document proposal ref",
      ),
    })
    .strict(),
  z
    .object({
      kind: z.literal("document_diff"),
      fromRef: canonicalDocumentSourceRefSchema.nullable(),
      toRef: canonicalDocumentSourceRefSchema,
    })
    .strict()
    .superRefine((source, ctx) => {
      if (source.fromRef === null) return;
      const from = parseDocumentTaskRefSource(source.fromRef);
      const to = parseDocumentTaskRefSource(source.toRef);
      if (
        from === null ||
        to === null ||
        from.projectSlug !== to.projectSlug ||
        from.documentSequence !== to.documentSequence
      ) {
        ctx.addIssue({
          code: "custom",
          message: "document diff operands must identify the same document",
        });
      }
    }),
]);
export const artifactTaskRefSourceSchema = taskRefSourceSchema.options[0];
export type ArtifactTaskRefSource = z.infer<typeof artifactTaskRefSourceSchema>;
const manifestChangedFileSchema = z.object({
  path: pathStringSchema,
  kind: z.enum(["added", "modified", "deleted", "renamed", "copied", "type_changed"]),
  oldPath: pathStringSchema.optional(),
  binary: z.boolean().optional(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});
const nonEmptyLabelSchema = z.string().min(1).max(256);
const envKeySchema = z.string().min(1).max(256);
const envRecordSchema = ownKeyRecordSchema(envKeySchema, z.string().max(MAX_SHORT_TEXT));

const httpOrHttpsUrlSchema = z.url();

export const mcpAuthSchema = z
  .object({
    bearer: sealedEnvelopeSchema.nullish(),
    headers: ownKeyRecordSchema(nonEmptyLabelSchema, sealedEnvelopeSchema).optional(),
    oauthAccess: sealedEnvelopeSchema.nullish(),
    oauthExpiresAt: z.iso.datetime({ offset: true }).nullish(),
    credentialRevision: z.number().int().nonnegative().nullish(),
  })
  .strict();

export const mcpHttpServerEntrySchema = z
  .object({
    url: httpOrHttpsUrlSchema,
    integrationId: z.string().min(1).max(256).nullish(),
    auth: mcpAuthSchema.nullish(),
    headers: ownKeyRecordSchema(nonEmptyLabelSchema, z.string().max(MAX_SHORT_TEXT)).nullish(),
  })
  .strict();

export const mcpStdioServerEntrySchema = z
  .object({
    transport: z.literal("stdio"),
    integrationId: z.string().min(1).max(256),
    command: mcpStdioCommandSchema,
    package: mcpStdioPackageSchema,
    args: mcpStdioArgsSchema,
    env: ownKeyRecordSchema(mcpStdioEnvNameSchema, sealedEnvelopeSchema).refine(
      (env) => Object.keys(env).length <= 32,
      "At most 32 environment variables",
    ),
  })
  .strict();

export const mcpServerEntrySchema = z.union([mcpHttpServerEntrySchema, mcpStdioServerEntrySchema]);
export type McpStdioServerEntry = z.infer<typeof mcpStdioServerEntrySchema>;
export type McpAuth = z.infer<typeof mcpAuthSchema>;

const mcpServerAliasSchema = z.string().min(1).max(128);

export type McpServerEntry = z.infer<typeof mcpServerEntrySchema>;

export const mcpConfigSchema = z
  .object({
    mcpConfigRevision: z.number().int().nonnegative(),
    servers: ownKeyRecordSchema(mcpServerAliasSchema, mcpServerEntrySchema),
  })
  .strict();

/**
 * The DB bounds name/reason in code points; Zod counts UTF-16 units, so the
 * wire cap is twice the stored one. The runtime re-checks code points.
 */
const guardrailDisplayTextSchema = (max: number) =>
  z
    .string()
    .min(1)
    .max(max * 2)
    .refine((value) => flattenGuardrailDisplayText(value) !== "", "must not be blank");

const commandGuardrailLabelSchema = z
  .object({
    name: guardrailDisplayTextSchema(COMMAND_GUARDRAIL_NAME_MAX),
    reason: guardrailDisplayTextSchema(COMMAND_GUARDRAIL_REASON_MAX),
  })
  .strict();

const spawnConfigSchema = z
  .object({
    model: z.string().min(1).max(256),
    // Optional reasoning-effort level. Absent = no flag sent, adapter default wins.
    effort: z.string().min(1).max(256).optional(),
    extraArgs: z.array(z.string().max(8192)).max(10_000),
    env: envRecordSchema,
    sealedEnv: ownKeyRecordSchema(envKeySchema, sealedEnvelopeSchema),
    inactivityIdleSecs: z.number().int().nonnegative().max(100_000_000),
    autoCompactTokens: z.number().int().min(MIN_AUTO_COMPACT_TOKENS).max(MAX_AUTO_COMPACT_TOKENS),
    guardrailPolicy: z
      .object({
        commandPrefixes: z.array(commandPrefixSchema).max(64),
        commandLabels: z.array(commandGuardrailLabelSchema).max(64).optional(),
      })
      .strict()
      .refine(
        (policy) =>
          !policy.commandLabels?.length ||
          policy.commandLabels.length === policy.commandPrefixes.length,
        { message: "commandLabels must be empty or index-aligned with commandPrefixes" },
      ),
    harnessSettings: resolvedHarnessSettingsSchema.optional(),
  })
  .strict();

/** Full, non-zero remote object identity used for checkout and push leases. */
export const remoteHeadShaSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
  .refine(
    (sha) => (sha.length === 40 || sha.length === 64) && /[1-9a-f]/i.test(sha),
    "Remote head SHA must be non-zero",
  );

const pushAttemptShaSchema = remoteHeadShaSchema.refine((sha) => sha.length === 40);

const worktreeKindSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("Detached"), parentBranch: z.string().min(1).max(256) }).strict(),
  z
    .object({
      type: z.literal("Branch"),
      parentBranch: z.string().min(1).max(256),
      branch: z.string().min(1).max(256),
      localStartPoint: z.boolean().optional(),
      startPointSha: remoteHeadShaSchema.optional(),
      preserveExistingBranch: z.boolean().optional(),
      expectedRemoteHeadSha: remoteHeadShaSchema.optional(),
      adoptRemoteHead: z.literal(true).optional(),
      adoptLocalExpectedSha: remoteHeadShaSchema.optional(),
      refuseEviction: z.literal(true).optional(),
      expectedParentSha: z
        .string()
        .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
        .optional(),
      /** Validator respawn mid-review: detach at this commit before launch. */
      reviewHeadSha: remoteHeadShaSchema.optional(),
    })
    .strict()
    .superRefine((worktree, ctx) => {
      if (
        worktree.startPointSha !== undefined &&
        (worktree.localStartPoint === true ||
          worktree.preserveExistingBranch === true ||
          worktree.adoptLocalExpectedSha !== undefined ||
          worktree.expectedParentSha !== undefined ||
          worktree.expectedRemoteHeadSha !== undefined ||
          worktree.reviewHeadSha !== undefined ||
          worktree.adoptRemoteHead === true)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["startPointSha"],
          message: "Remote start point cannot combine with another checkout source",
        });
      }
      if (
        worktree.reviewHeadSha !== undefined &&
        (worktree.preserveExistingBranch === true ||
          worktree.expectedRemoteHeadSha !== undefined ||
          worktree.adoptRemoteHead === true)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["reviewHeadSha"],
          message: "Review checkout cannot combine with a preserving or remote checkout",
        });
      }
      const initial = worktree.expectedRemoteHeadSha !== undefined;
      const adopt = worktree.adoptRemoteHead === true;
      if (adopt !== (worktree.adoptLocalExpectedSha !== undefined)) {
        ctx.addIssue({
          code: "custom",
          path: ["adoptLocalExpectedSha"],
          message: "Adopt requires exactly one local expected SHA",
        });
      }
      if (
        (initial && adopt) ||
        ((initial || adopt) &&
          (worktree.localStartPoint === true ||
            worktree.preserveExistingBranch === true ||
            worktree.expectedParentSha !== undefined))
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Remote checkout modes cannot combine with another start mode",
        });
      }
      if (initial || adopt || worktree.refuseEviction === true) {
        const branch = normalizeBranchName(worktree.branch);
        if (!branch.ok || branch.value !== worktree.branch)
          ctx.addIssue({ code: "custom", path: ["branch"], message: "Invalid destination branch" });
      }
    }),
]);

export const gitAuthSchemeSchema = z.enum(["github_token", "gitlab_private_token", "gitlab_oauth"]);
const gitCredentialFields = {
  gitToken: sealedEnvelopeSchema.nullish(),
  authScheme: gitAuthSchemeSchema.nullable(),
};
function matchingGitCredential(input: {
  gitToken?: WireSecret | null;
  authScheme: z.infer<typeof gitAuthSchemeSchema> | null;
}): boolean {
  return (input.gitToken == null) === (input.authScheme === null);
}

// On the wire repoUrl is the verified effective HTTPS route, never the
// logical selection stored on the project or frozen execution.
const verifiedGitRepositoryFields = verifiedGitRepositorySchema.shape;
const optionalVerifiedGitRepositoryFields = {
  repoUrl: effectiveGitRepoUrlSchema.optional(),
  verifiedOwner: verifiedRepositoryOwnerSchema.optional(),
};

function matchingOptionalGitRepository(input: {
  repoUrl?: string | null;
  verifiedOwner?: VerifiedRepositoryOwner;
}): boolean {
  if (input.repoUrl == null || input.verifiedOwner === undefined)
    return input.repoUrl == null && input.verifiedOwner === undefined;
  return repositoryOwnerMatchesEndpoint({
    repoUrl: input.repoUrl,
    verifiedOwner: input.verifiedOwner,
  });
}

function matchingSessionGitRepository(input: {
  repoUrl?: string | null;
  verifiedOwner?: VerifiedRepositoryOwner;
}): boolean {
  // An old URL is only a locator hint. With no verified owner the runtime
  // needs independent execution-bound evidence, not a URL-only store lookup.
  return (
    input.verifiedOwner === undefined ||
    (effectiveGitRepoUrlSchema.safeParse(input.repoUrl).success &&
      matchingOptionalGitRepository(input))
  );
}

function matchingGitProvider(input: {
  verifiedOwner: VerifiedRepositoryOwner;
  authScheme: z.infer<typeof gitAuthSchemeSchema> | null;
}): boolean {
  return (
    input.authScheme === null ||
    (input.verifiedOwner.provider === "github") === (input.authScheme === "github_token")
  );
}

const gitPushProbeCredentialSchema = z.strictObject({
  gitToken: sealedEnvelopeSchema,
  authScheme: z.enum(["gitlab_private_token", "gitlab_oauth"]),
});

function matchingGitPushProbeCredential(input: {
  authScheme: z.infer<typeof gitAuthSchemeSchema> | null;
  probeCredential?: z.infer<typeof gitPushProbeCredentialSchema>;
}): boolean {
  return (input.authScheme === "gitlab_oauth") === (input.probeCredential !== undefined);
}

export const gitConfigSchema = z
  .object({
    ...verifiedGitRepositoryFields,
    ...gitCredentialFields,
    worktree: worktreeKindSchema,
    assignedBranchOnly: z.literal(true).optional(),
    legacyPark: legacyParkSchema.optional(),
    userName: z.string().max(256).optional(),
    userEmail: z.string().max(320).optional(),
  })
  .strict()
  .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match")
  .refine(matchingGitProvider, "authScheme does not match provider")
  .refine(matchingGitCredential, "gitToken and authScheme must both be present or null");

/**
 * One read-only checkout to place in a repo-less agent's scratch workspace.
 *
 * `dirName` is the target project's slug (`SLUG_REGEX`), which is why it is
 * safe as a single path component; the runtime re-validates it rather than
 * trusting that. The token is used for clone/fetch only — the runtime never
 * persists it in the checkout's remote URL, so the agent cannot push with it.
 */
export const linkedRepoSchema = z
  .object({
    dirName: z.string().min(1).max(128),
    ...verifiedGitRepositoryFields,
    ...gitCredentialFields,
    defaultBranch: z.string().min(1).max(256),
  })
  .strict()
  .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match")
  .refine(matchingGitProvider, "authScheme does not match provider")
  .refine(matchingGitCredential, "gitToken and authScheme must both be present or null");

const credentialsSchema = z.record(nonEmptyLabelSchema, sealedEnvelopeSchema).optional();

/**
 * An opencode provider id, as its 221-entry catalog spells them
 * (`anthropic`, `github-copilot`, `zai-coding-plan`). Not
 * `runtimeAdapterTypeSchema`: these are providers INSIDE the opencode
 * adapter, minted by opencode's catalog rather than by unc.
 */
const opencodeProviderIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "not an opencode provider id");

/** A credential a user typed. Bounded, and never echoed back by any result. */
const opencodeSecretSchema = sealedEnvelopeSchema;

/**
 * One opencode credential operation. `op` is the discriminant on the wire,
 * matching the runtime's `#[serde(tag = "op")]` enum.
 */
const opencodeAuthOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("List") }).strict(),
  z
    .object({
      op: z.literal("SetApiKey"),
      provider: opencodeProviderIdSchema,
      key: opencodeSecretSchema,
      // The extra fields a login method declares alongside the key (a base
      // URL, an account id). The CLI stores them under `metadata`, so unc
      // does too, byte for byte.
      metadata: z.record(nonEmptyLabelSchema, sealedEnvelopeSchema),
    })
    .strict(),
  z.object({ op: z.literal("Logout"), provider: opencodeProviderIdSchema }).strict(),
  z
    .object({
      op: z.literal("BeginOauth"),
      provider: opencodeProviderIdSchema,
      // Index into the provider's declared methods, which is what opencode's
      // `authorize` route takes.
      method: z.number().int().nonnegative().max(64),
      inputs: z.record(nonEmptyLabelSchema, sealedEnvelopeSchema),
    })
    .strict(),
  z.object({ op: z.literal("PollOauth"), provider: opencodeProviderIdSchema }).strict(),
  z
    .object({
      op: z.literal("SubmitCode"),
      provider: opencodeProviderIdSchema,
      code: opencodeSecretSchema,
    })
    .strict(),
  z.object({ op: z.literal("CancelOauth"), provider: opencodeProviderIdSchema }).strict(),
  z
    .object({
      op: z.literal("ClearWriter"),
      // Opaque, and only ever a value a blocked result handed out. The
      // runtime resolves it inside the store's own registry directory and
      // rejects anything that is not a bare `[A-Za-z0-9_-]` name.
      entryId: z
        .string()
        .min(1)
        .max(256)
        .regex(/^[A-Za-z0-9_-]+$/, "not a writer entry id"),
    })
    .strict(),
  z
    .object({
      op: z.literal("RefreshModels"),
      changedProvider: opencodeProviderIdSchema.nullable(),
    })
    .strict(),
]);
export type OpencodeAuthOp = z.infer<typeof opencodeAuthOpSchema>;

/** How to answer a single question in an AskUserQuestion dialog. */
const wireQuestionAnswerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("selectOption"), option: z.number().int().nonnegative() }).strict(),
  z
    .object({
      type: z.literal("selectOptions"),
      options: z.array(z.number().int().nonnegative()).min(1).max(100),
    })
    .strict(),
  z.object({ type: z.literal("freeText"), text: z.string().min(1).max(65535) }).strict(),
]);
export type WireQuestionAnswer = z.infer<typeof wireQuestionAnswerSchema>;

const gitlabCoverageEntrySchema = z
  .object({ kind: z.enum(["group", "project"]), path: z.string().min(1).max(1024) })
  .strict();
export const gitlabProjectsCursorSchema = z
  .object({
    gitlabPage: z.number().int().min(1).max(100),
    skip: z.number().int().nonnegative().max(100),
  })
  .strict();
export type GitlabProjectsCursor = z.infer<typeof gitlabProjectsCursorSchema>;

export const providerOperationSchema = z.discriminatedUnion("type", [
  ...forgeOperationSchemas,
  z.strictObject({
    type: z.literal("checkStartBranch"),
    expectedRepositoryId: forgeWireIdSchema,
    branch: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => {
        const branch = normalizeBranchName(value);
        return branch.ok && branch.value === value;
      }),
    credentialMode: z.enum(["signingOnly", "existenceOnly", "split"]).optional(),
  }),
  z
    .object({
      type: z.literal("resolveUser"),
      login: z
        .string()
        .min(1)
        .max(256)
        .refine(
          (value) =>
            Buffer.byteLength(value, "utf8") <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(value),
        ),
    })
    .strict(),
  z
    .object({
      type: z.literal("request_reviewers"),
      expectedRepositoryId: forgeWireIdSchema,
      number: z.number().int().positive(),
      userId: z.string().regex(/^[1-9]\d*$/),
      login: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      type: z.literal("checkUserPushAccess"),
      expectedRepositoryId: forgeWireIdSchema.optional(),
      userId: z.string().regex(/^[1-9]\d*$/),
      login: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      type: z.literal("branch_rules"),
      expectedRepositoryId: forgeWireIdSchema.optional(),
      branch: z.string().min(1).max(256),
      /**
       * Whose Administration read backs the evidence: the App installation
       * token, or an account token that must prove it per repository.
       */
      branchPolicyEvidence: z.enum(["installation", "account"]).optional(),
    })
    .strict(),
  z
    .object({ type: z.literal("probe"), expectedRepositoryId: forgeWireIdSchema.optional() })
    .strict(),
  z
    .object({ type: z.literal("validateCredentials"), defaultBranch: z.string().min(1).max(256) })
    .strict(),
  z.strictObject({
    type: z.literal("verifyGitPatRepository"),
    bot: z
      .strictObject({
        userId: forgeWireIdSchema,
        kind: z.enum(["group", "project"]),
        path: z.string().min(1).max(1024),
      })
      .optional(),
    expectedRepositoryId: forgeWireIdSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("checkBranch"),
    branch: z.string().min(1).max(256),
    expectedRepositoryId: forgeWireIdSchema.optional(),
  }),
  pushBranchInputSchema
    .extend({
      type: z.literal("pushBranch"),
      expectedRepositoryId: forgeWireIdSchema.optional(),
      baseShaOrRef: z.string().min(1).max(267),
    })
    .strict()
    .refine(
      ({ baseShaOrRef, expectedRepositoryId }) =>
        baseShaOrRef.length <= 256 ||
        (expectedRepositoryId !== undefined && baseShaOrRef.startsWith("refs/heads/")),
      {
        path: ["baseShaOrRef"],
        message: "Expected a branch name, commit SHA, or bound branch ref",
      },
    ),
  z
    .object({
      type: z.literal("registerWebhook"),
      expectedRepositoryId: forgeWireIdSchema.optional(),
      webhookUrl: z.url(),
      secret: z.string(),
      signingSecret: z.string().optional(),
      deferActivation: z.boolean().optional(),
      registrationId: z.uuid().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("findWebhookRegistration"),
      expectedRepositoryId: forgeWireIdSchema.optional(),
      registrationId: z.uuid(),
      webhookUrl: z.url(),
    })
    .strict(),
  z
    .object({
      type: z.literal("updateWebhookEvents"),
      expectedRepositoryId: forgeWireIdSchema.optional(),
      webhookId: z.string(),
      webhookUrl: z.url(),
      secret: z.string(),
      disabled: z.boolean().optional(),
    })
    .strict(),
  z
    .strictObject({
      type: z.literal("deleteWebhook"),
      expectedRepositoryId: forgeWireIdSchema.optional(),
      webhookId: z.string(),
      url: z.url().optional(),
    })
    .refine((op) => op.expectedRepositoryId === undefined || op.url !== undefined, {
      path: ["url"],
      message: "Repository-bound webhook deletion requires the frozen callback URL",
    }),
  z
    .object({
      type: z.literal("listRepoFiles"),
      expectedRepositoryId: forgeWireIdSchema.optional(),
      ref: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("findPullRequests"),
      expectedRepositoryId: forgeWireIdSchema,
      headBranch: z.string().min(1).max(512),
      baseBranch: z.string().min(1).max(512),
    })
    .strict(),
  createPullRequestInputSchema
    .extend({
      type: z.literal("createPullRequest"),
      expectedHeadSha: z
        .string()
        .regex(/^[0-9a-f]{40,64}$/i)
        .optional(),
      expectedRepositoryId: forgeWireIdSchema,
      body: createPullRequestInputSchema.shape.body.unwrap().nullish(),
    })
    .strict(),
  updatePullRequestPatchSchema
    .extend({
      type: z.literal("updatePullRequest"),
      expectedRepositoryId: forgeWireIdSchema,
      title: updatePullRequestPatchSchema.shape.title.unwrap().nullish(),
      body: updatePullRequestPatchSchema.shape.body.unwrap().nullish(),
      state: updatePullRequestPatchSchema.shape.state.unwrap().nullish(),
      number: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      type: z.literal("getPullRequest"),
      number: z.number().int().positive(),
      expectedRepositoryId: forgeWireIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("mergePullRequest"),
      expectedRepositoryId: forgeWireIdSchema.optional(),
      number: z.number().int().positive(),
      expectedHeadSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
      expectedBaseBranch: z.string().min(1),
      traceId: z.string().min(1).max(256).nullish(),
    })
    .strict(),
  z.object({ type: z.literal("listOpenMergeRequests"), targetBranch: z.string() }).strict(),
  z
    .object({
      type: z.literal("getCollaboratorPermission"),
      expectedRepositoryId: z
        .string()
        .regex(/^[1-9][0-9]{0,19}$/)
        .optional(),
      login: z.string().min(1).max(256),
      userId: z.string().regex(/^[1-9][0-9]{0,19}$/),
    })
    .strict(),
  z
    .object({
      type: z.literal("getMemberAccessLevel"),
      expectedRepositoryId: z
        .string()
        .regex(/^[1-9][0-9]{0,19}$/)
        .optional(),
      userId: z.string().regex(/^[1-9][0-9]{0,19}$/),
    })
    .strict(),
  z
    .object({
      type: z.literal("readCommitChecks"),
      verifyEmptyCommit: z.literal(true).optional(),
      separatePipelines: z.literal(true).optional(),
      proveTagExclusions: z.literal(true).optional(),
      expectedPullRequestId: forgeWireIdSchema.optional(),
      retainedPipelineIds: z.array(forgeWireIdSchema).max(100).optional(),
      expectedRepositoryId: forgeWireIdSchema,
      sha: z.string().regex(/^[a-fA-F0-9]{40}$/),
      pullRequestNumber: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("readFailedJobDetails"),
      id: z.string(),
      expectedRepositoryId: forgeWireIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("listCiJobArtifacts"),
      id: z.string(),
      expectedRepositoryId: forgeWireIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("uploadCiArtifacts"),
      id: z.string(),
      expectedRepositoryId: forgeWireIdSchema,
      scope: z.string().regex(/^(?:run|job):[1-9][0-9]{0,19}$/),
      artifactIds: z.array(z.string().min(1)).min(1).max(100),
      uploadUrl: z.url(),
      filename: z.string().min(1).max(255),
      maxBytes: z
        .number()
        .int()
        .positive()
        .max(1024 * 1024 * 1024),
    })
    .strict(),
  z.object({ type: z.literal("gitlabBotIdentity") }).strict(),
  z
    .object({
      type: z.literal("gitlabBotCoverage"),
      includeEvidence: z.literal(true).optional(),
      userId: z.string().regex(/^[1-9][0-9]{0,19}$/),
    })
    .strict(),
  z
    .object({
      type: z.literal("gitlabBotProjects"),
      coverage: z.array(gitlabCoverageEntrySchema).max(2000),
      cursor: gitlabProjectsCursorSchema.nullish(),
      pageSize: z.number().int().min(1).max(100).nullish(),
    })
    .strict(),
  z.object({ type: z.literal("gitlabProjectLookup"), path: z.string().min(3).max(1024) }).strict(),
]);
export type ProviderOperation = z.infer<typeof providerOperationSchema>;

/** A known hook ID now points at a different callback and requires manual resolution. */
export const HOOK_CALLBACK_MISMATCH = "HOOK_CALLBACK_MISMATCH" as const;

/** Shared by runtime preference and the last physical-socket check. */
export function pinnedPushCapability(command: RuntimeCommandBody) {
  return (command.type === "GitPush" || command.type === "RenewGitPushCredential") && command.pinned
    ? "pinned_push_v1"
    : undefined;
}

export function repositoryHookCapability(op: ProviderOperation) {
  if (
    (op.type === "registerWebhook" ||
      op.type === "findWebhookRegistration" ||
      op.type === "updateWebhookEvents" ||
      op.type === "deleteWebhook") &&
    op.expectedRepositoryId !== undefined
  ) {
    return REPOSITORY_BOUND_HOOKS_CAPABILITY;
  }
  return undefined;
}

export const GITLAB_CI_PROOF = "gitlab-ci-proof-v2";
export const SCOPED_GITLAB_CI = "gitlab-ci-proof-v6";
export const PINNED_GITLAB_CI = [GITLAB_CI_PROOF, SCOPED_GITLAB_CI] as const;
/** Shared by runtime preference and the last physical-socket check. */
export function providerOperationCapability(op: ProviderOperation) {
  if (op.type === "checkStartBranch") return PINNED_START_BRANCH_CHECK_CAPABILITY;
  if (op.type === "mergePullRequest" && op.expectedRepositoryId) return "pinned-merge-v1";
  if (op.type === "readCommitChecks" && op.separatePipelines) return SCOPED_GITLAB_CI;
  if (op.type === "readCommitChecks" && op.verifyEmptyCommit) return GITLAB_CI_PROOF;
  const hook = repositoryHookCapability(op);
  if (hook) return hook;
  if (op.type === "checkBranch" || op.type === "pushBranch") {
    return op.expectedRepositoryId === undefined ? undefined : REPOSITORY_BOUND_BRANCHES_CAPABILITY;
  }
  if (op.type === "listRepoFiles") {
    return op.expectedRepositoryId === undefined ? undefined : REPOSITORY_EDITOR_READS_CAPABILITY;
  }
  if (op.type === "branch_rules" && op.branchPolicyEvidence !== undefined)
    return GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY;
  const required =
    op.type === "gitlabBotCoverage"
      ? op.includeEvidence
      : op.type === "verifyGitPatRepository"
        ? op.bot !== undefined
        : (op.type === "probe" ||
            op.type === "branch_rules" ||
            op.type === "checkUserPushAccess") &&
          op.expectedRepositoryId !== undefined;
  return required ? REPOSITORY_BOUND_READS_CAPABILITY : undefined;
}
/** Provider operations that run against a bare GitLab origin. */
export const GITLAB_HOST_OPERATION_TYPES = [
  "gitlabBotIdentity",
  "gitlabBotCoverage",
  "gitlabBotProjects",
  "gitlabProjectLookup",
] as const satisfies readonly ProviderOperationType[];
export type ProviderOperationType = ProviderOperation["type"];

function utf8Text(min: number, max: number) {
  return z.string().refine((value) => {
    const bytes = Buffer.byteLength(value, "utf8");
    return bytes >= min && bytes <= max;
  }, `expected ${min}–${max} UTF-8 bytes`);
}

const runtimeFailureCauseSchema = z.enum([
  "access_missing",
  "runtime_auth_rejected",
  "git_command_failed",
  "timeout",
  "disk_io",
  "connect_failed",
  "provider_unavailable",
  "unknown",
]);

export const providerOpErrorSchema = z
  .object({
    class: z.enum([
      "redaction_capacity_exceeded",
      "repository_identity_mismatch",
      "not_found",
      "unauthorized",
      "forbidden",
      "create_refused",
      "merge_refused",
      "merge_raced",
      "merge_target_changed",
      "conflict",
      "rate_limited",
      "transient",
      "ambiguous",
      "invalid",
      "deadline",
    ]),
    message: z.string(),
    httpStatus: z.number().int().min(100).max(599).optional(),
    publicCode: z.enum(providerPublicFailureCodes).optional(),
    diagnostic: utf8Text(1, 2048).optional(),
    /** The runtime certifies that this operation sent no mutating request. */
    unsent: z.literal(true).optional(),
  })
  .strict();

const providerCiProgressSchema = z
  .object({
    pipelineId: z.number().optional(),
    jobs: z.array(
      z
        .object({
          key: z.string(),
          id: z.number().optional(),
          name: z.string(),
          status: z.enum(["queued", "running", "success", "failure", "cleared"]),
          final: z.literal(true).optional(),
          startedAt: z.string().optional(),
          finishedAt: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict();

const providerCiSettlementSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("running"),
      running: z.array(z.string()),
      progress: providerCiProgressSchema.optional(),
      statusRevision: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("completed"),
      succeeded: z.array(z.string()),
      failed: z.array(z.string()),
      failedJobs: z.array(z.object({ name: z.string(), id: z.string() }).strict()),
      cleared: z.array(z.string()),
      errorByCheck: z.record(z.string(), z.string()).optional(),
      outputSummary: z.string().optional(),
      progress: providerCiProgressSchema.optional(),
      statusRevision: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("cleared"),
      cleared: z.array(z.string()),
      progress: providerCiProgressSchema.optional(),
      statusRevision: z.number().int().nonnegative().optional(),
    })
    .strict(),
]);
export const readCommitChecksValueSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("missing_commit") }).strict(),
  z.object({ status: z.literal("unknown") }).strict(),
  z
    .object({
      status: z.literal("ok"),
      commonPipelineIds: z.array(forgeWireIdSchema).optional(),
      excludedTagPipelineIds: z.array(forgeWireIdSchema).max(100).optional(),
      commonReplacements: z
        .array(z.strictObject({ previous: forgeWireIdSchema, current: forgeWireIdSchema }))
        .max(100)
        .optional(),
      /** Bound GitLab MR only: null proves that the MR has no head pipeline. */
      mrPipelineId: z
        .string()
        .regex(/^[1-9]\d*$/)
        .nullable()
        .optional(),
      items: z.array(
        z
          .object({
            kind: z.enum(["suite", "run", "workflow_run", "status", "pipeline", "job", "bridge"]),
            pipelineId: forgeWireIdSchema.optional(),
            id: z.string(),
            attempt: z.number().int().nullable(),
            name: z.string().max(256),
            status: z.enum(["queued", "in_progress", "completed", "unknown"]),
            conclusion: z
              .enum([
                "success",
                "failure",
                "timed_out",
                "cancelled",
                "action_required",
                "neutral",
                "skipped",
                "unknown",
              ])
              .nullable(),
          })
          .strict(),
      ),
      settlements: z.array(providerCiSettlementSchema),
      failedJobs: z.array(
        z.object({ checkName: z.string(), jobId: z.string(), name: z.string() }).strict(),
      ),
    })
    .strict(),
]);

const ciDetailComponentErrorSchema = z.strictObject({
  component: z.enum(["logs", "trace", "testReport"]),
  publicCode: z.enum(providerPublicFailureCodes),
  httpStatus: z.number().int().min(100).max(599).optional(),
  message: utf8Text(1, 2048).optional(),
});
export type CiDetailComponentError = z.infer<typeof ciDetailComponentErrorSchema>;

const providerFailedJobDetailsSchema = z
  .object({
    annotations: z.array(
      z
        .object({ path: z.string(), line: z.number().int().nonnegative(), message: z.string() })
        .strict(),
    ),
    annotationsTruncated: z.boolean().optional(),
    componentErrors: z.array(ciDetailComponentErrorSchema).optional(),
    logText: z.string().optional(),
    logTruncated: z.boolean().optional(),
    failedStep: z
      .object({ command: z.string().nullable(), logText: z.string() })
      .strict()
      .optional(),
    failedTests: z
      .array(
        z
          .object({
            name: z.string(),
            suite: z.string(),
            file: z.string().optional(),
            message: z.string(),
            suiteJobCount: z.number().int().positive().optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();
const observedRepositoryUrlSchema = utf8Text(1, 4096);
const repositoryObservationSchema = z.strictObject({
  gitProvider: z.enum(["github", "gitlab"]),
  repoUrl: observedRepositoryUrlSchema,
  repoId: forgeWireIdSchema,
});
export type RepositoryObservation = z.infer<typeof repositoryObservationSchema>;

const botRepositoryObservationsSchema = z
  .array(repositoryObservationSchema.extend({ gitProvider: z.literal("gitlab") }))
  .max(10_000)
  .refine((value) => Buffer.byteLength(JSON.stringify(value), "utf8") <= 4 * 1024 * 1024);

const providerOperationValueSchemas = {
  ...forgeOperationValueSchemas,
  resolveUser: z
    .object({
      userId: forgeWireIdSchema,
      login: z
        .string()
        .min(1)
        .max(256)
        .refine(
          (value) =>
            Buffer.byteLength(value, "utf8") <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(value),
        ),
    })
    .strict(),
  probe: z.union([
    z
      .strictObject({
        gitProvider: z.enum(["github", "gitlab"]),
        defaultBranch: z.string().min(1),
        repoId: z
          .string()
          .regex(/^[1-9][0-9]*$/)
          .nullable()
          .optional(),
        repoUrl: observedRepositoryUrlSchema.optional(),
      })
      .refine(
        (value) => value.repoUrl === undefined || forgeWireIdSchema.safeParse(value.repoId).success,
      ),
    z.strictObject({
      denied: z.enum(["repository_identity_mismatch", "unverified", "transient"]),
      repositoryObservation: repositoryObservationSchema.optional(),
    }),
  ]),
  validateCredentials: z
    .object({
      login: z.string().nullable(),
      email: z.string().nullable(),
      repoId: z
        .string()
        .regex(/^[1-9][0-9]*$/)
        .nullable()
        .optional(),
    })
    .strict(),
  verifyGitPatRepository: z.union([
    z
      .strictObject({
        gitProvider: z.enum(["github", "gitlab"]),
        repoId: forgeWireIdSchema,
        repoUrl: z.string().min(1).max(4096),
        owner: z.strictObject({
          userId: forgeWireIdSchema,
          login: z.string().min(1).max(256),
          email: z.string().nullable(),
        }),
        expiresAt: z.iso.datetime().nullable(),
        membershipExpiresAt: z.iso.datetime().nullable(),
      })
      .refine(
        (proof) => proof.gitProvider === "gitlab" || proof.membershipExpiresAt === null,
        "GitHub membership expiry must be null",
      ),
    z.strictObject({
      denied: z.enum([
        "credential_rejected",
        "repository_identity_mismatch",
        "write_denied",
        "public_write_unverified",
        "unverified",
        "transient",
      ]),
      repositoryObservation: repositoryObservationSchema.optional(),
    }),
    z.strictObject({
      denied: z.literal("membership_expired"),
      repoId: forgeWireIdSchema,
      membershipExpiresAt: z.iso.datetime(),
      repositoryObservation: repositoryObservationSchema.optional(),
    }),
  ]),
  branch_rules: z
    .object({
      requiresSignedCommits: z.boolean().nullable(),
      credentialRejected: z.literal(true).optional(),
      /** Present only when a flagged read settled the policy. */
      branchPolicy: z.object({ requiresSignedCommits: z.boolean() }).strict().optional(),
    })
    .strict(),
  checkBranch: z.object({ exists: z.boolean() }).strict(),
  checkStartBranch: z.strictObject({
    signing: providerResultSchema(
      z.strictObject({
        requiresSignedCommits: z.boolean().nullable(),
        credentialRejected: z.literal(true).optional(),
      }),
    ).nullable(),
    existence: providerResultSchema(z.strictObject({ exists: z.boolean() })).nullable(),
  }),
  pushBranch: pushBranchResultSchema,
  findWebhookRegistration: z.object({ id: z.string().nullable() }).strict(),
  registerWebhook: z
    .object({
      id: z.string(),
      signed: z.boolean().optional(),
      pendingActivation: z.boolean().optional(),
    })
    .strict(),
  updateWebhookEvents: z.null(),
  deleteWebhook: z.object({ notFound: z.boolean().optional() }).strict().nullable(),
  listRepoFiles: z
    .object({
      files: z.array(z.object({ path: z.string(), type: z.enum(["blob", "tree"]) }).strict()),
      truncated: z.boolean(),
    })
    .strict(),
  findPullRequests: z.array(pullRequestStatusSchema),
  createPullRequest: createPullRequestResultSchema,
  updatePullRequest: z.null(),
  getPullRequest: pullRequestStatusSchema,
  mergePullRequest: pullRequestStatusSchema,
  listOpenMergeRequests: z.array(
    z
      .object({
        number: z.number().int().positive(),
        targetBranch: z.string(),
        mergeStatus: z.enum(["mergeable", "conflict", "checking", "unknown"]),
      })
      .strict(),
  ),
  request_reviewers: z.null(),
  checkUserPushAccess: z.object({ allowed: z.boolean() }).strict(),
  getCollaboratorPermission: z
    .object({
      permission: z.enum(["admin", "write", "read", "none"]),
      userId: z.string().regex(/^[1-9][0-9]{0,19}$/),
    })
    .strict(),
  getMemberAccessLevel: z.object({ accessLevel: z.number().int().nonnegative() }).strict(),
  readCommitChecks: readCommitChecksValueSchema,
  readFailedJobDetails: providerFailedJobDetailsSchema,
  listCiJobArtifacts: z
    .object({
      scope: z.string().regex(/^(?:run|job|check):[^\s]{1,64}$/),
      artifacts: z
        .array(
          z
            .object({
              id: z.string().min(1),
              name: z.string(),
              sizeBytes: z.number().int().nonnegative(),
              expired: z.boolean(),
            })
            .strict(),
        )
        .max(100),
      totalCount: z.number().int().nonnegative(),
      truncated: z.boolean(),
    })
    .strict(),
  uploadCiArtifacts: z
    .object({
      sizeBytes: z.number().int().nonnegative(),
      included: z.array(z.string()),
      omitted: z.array(
        z
          .object({
            id: z.string(),
            name: z.string(),
            reason: z.enum(["expired", "too_large", "download_failed", "not_inspected", "partial"]),
          })
          .strict(),
      ),
    })
    .strict(),
  gitlabBotIdentity: z
    .object({
      userId: z.string().regex(/^[1-9][0-9]{0,19}$/),
      username: z.string().min(1),
      bot: z.boolean(),
      tokenExpiresAt: z.string().nullable(),
    })
    .strict(),
  gitlabBotCoverage: z.union([
    z.strictObject({
      writeEvidence: z
        .strictObject({ canPush: z.boolean(), tokenExpiresAt: z.iso.date().nullable() })
        .optional(),
      memberships: z
        .array(
          z
            .object({
              kind: z.enum(["group", "project"]),
              path: z.string().min(1),
              accessLevel: z.number().int().nonnegative(),
              membershipExpiresAt: z.iso.datetime().nullable().optional(),
              projectId: z
                .string()
                .regex(/^[1-9][0-9]{0,19}$/)
                .optional(),
            })
            .strict(),
        )
        .max(2000),
      repositoryObservations: botRepositoryObservationsSchema.optional(),
    }),
    z
      .strictObject({
        denied: z.enum(["unverified", "transient"]),
        repositoryObservations: botRepositoryObservationsSchema,
      })
      .refine((reply) => reply.repositoryObservations.length > 0),
  ]),
  gitlabBotProjects: z
    .object({
      projects: z.array(
        z
          .object({
            id: z.string().regex(/^[1-9][0-9]{0,19}$/),
            pathWithNamespace: z.string().min(1),
            httpUrlToRepo: z.string().min(1),
            defaultBranch: z.string().nullable(),
          })
          .strict(),
      ),
      nextCursor: gitlabProjectsCursorSchema.nullable(),
    })
    .strict(),
  gitlabProjectLookup: z
    .object({
      id: z.string().regex(/^[1-9][0-9]{0,19}$/),
      pathWithNamespace: z.string().min(1),
      defaultBranch: z.string().nullable(),
    })
    .strict(),
} satisfies Record<ProviderOperationType, z.ZodType>;
function providerResultSchema<S extends z.ZodType>(value: S) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value }).strict(),
    z.object({ ok: z.literal(false), error: providerOpErrorSchema }).strict(),
  ]);
}
export const providerOpResultSchemas = {
  listForgeItems: providerResultSchema(providerOperationValueSchemas.listForgeItems),
  readForgeItem: providerResultSchema(providerOperationValueSchemas.readForgeItem),
  resolveUser: providerResultSchema(providerOperationValueSchemas.resolveUser),
  readConversation: providerResultSchema(providerOperationValueSchemas.readConversation),
  getPostingIdentity: providerResultSchema(providerOperationValueSchemas.getPostingIdentity),
  getCommentTarget: providerResultSchema(providerOperationValueSchemas.getCommentTarget),
  postComment: providerResultSchema(providerOperationValueSchemas.postComment),
  updateComment: providerResultSchema(providerOperationValueSchemas.updateComment),
  deleteComment: providerResultSchema(providerOperationValueSchemas.deleteComment),
  addReaction: providerResultSchema(providerOperationValueSchemas.addReaction),
  removeReaction: providerResultSchema(providerOperationValueSchemas.removeReaction),
  findCommentByMarker: providerResultSchema(providerOperationValueSchemas.findCommentByMarker),
  getPullRequestTarget: providerResultSchema(providerOperationValueSchemas.getPullRequestTarget),
  listOpenPullRequestsByHead: providerResultSchema(
    providerOperationValueSchemas.listOpenPullRequestsByHead,
  ),
  resolveTagCommit: providerResultSchema(providerOperationValueSchemas.resolveTagCommit),
  probe: providerResultSchema(providerOperationValueSchemas.probe),
  validateCredentials: providerResultSchema(providerOperationValueSchemas.validateCredentials),
  verifyGitPatRepository: providerResultSchema(
    providerOperationValueSchemas.verifyGitPatRepository,
  ),
  branch_rules: providerResultSchema(providerOperationValueSchemas.branch_rules),
  checkBranch: providerResultSchema(providerOperationValueSchemas.checkBranch),
  checkStartBranch: providerResultSchema(providerOperationValueSchemas.checkStartBranch),
  pushBranch: providerResultSchema(providerOperationValueSchemas.pushBranch),
  findWebhookRegistration: providerResultSchema(
    providerOperationValueSchemas.findWebhookRegistration,
  ),
  registerWebhook: providerResultSchema(providerOperationValueSchemas.registerWebhook),
  updateWebhookEvents: providerResultSchema(providerOperationValueSchemas.updateWebhookEvents),
  deleteWebhook: providerResultSchema(providerOperationValueSchemas.deleteWebhook),
  listRepoFiles: providerResultSchema(providerOperationValueSchemas.listRepoFiles),
  findPullRequests: providerResultSchema(providerOperationValueSchemas.findPullRequests),
  createPullRequest: providerResultSchema(providerOperationValueSchemas.createPullRequest),
  updatePullRequest: providerResultSchema(providerOperationValueSchemas.updatePullRequest),
  getPullRequest: providerResultSchema(providerOperationValueSchemas.getPullRequest),
  mergePullRequest: providerResultSchema(providerOperationValueSchemas.mergePullRequest),
  listOpenMergeRequests: providerResultSchema(providerOperationValueSchemas.listOpenMergeRequests),
  request_reviewers: providerResultSchema(providerOperationValueSchemas.request_reviewers),
  checkUserPushAccess: providerResultSchema(providerOperationValueSchemas.checkUserPushAccess),
  getCollaboratorPermission: providerResultSchema(
    providerOperationValueSchemas.getCollaboratorPermission,
  ),
  getMemberAccessLevel: providerResultSchema(providerOperationValueSchemas.getMemberAccessLevel),
  readCommitChecks: providerResultSchema(providerOperationValueSchemas.readCommitChecks),
  readFailedJobDetails: providerResultSchema(providerOperationValueSchemas.readFailedJobDetails),
  listCiJobArtifacts: providerResultSchema(providerOperationValueSchemas.listCiJobArtifacts),
  uploadCiArtifacts: providerResultSchema(providerOperationValueSchemas.uploadCiArtifacts),
  gitlabBotIdentity: providerResultSchema(providerOperationValueSchemas.gitlabBotIdentity),
  gitlabBotCoverage: providerResultSchema(providerOperationValueSchemas.gitlabBotCoverage),
  gitlabBotProjects: providerResultSchema(providerOperationValueSchemas.gitlabBotProjects),
  gitlabProjectLookup: providerResultSchema(providerOperationValueSchemas.gitlabProjectLookup),
} satisfies Record<ProviderOperationType, z.ZodType>;
export type ProviderOpResult<T extends ProviderOperationType = ProviderOperationType> = z.infer<
  (typeof providerOpResultSchemas)[T]
>;

export const REWRAP_BATCH_CT_BUDGET = 512 * 1024;
const rewrapIdSchema = z
  .string()
  .min(1)
  .refine((value) => Buffer.byteLength(value, "utf8") <= 1024, "id exceeds 1024 bytes");
const rewrapSecretSchema = z
  .object({ id: rewrapIdSchema, envelope: sealedEnvelopeSchema })
  .strict();
export const rewrapAccountSecretsCommandSchema = z
  .object({
    type: z.literal("RewrapAccountSecrets"),
    accountId: rewrapIdSchema,
    targetKid: rewrapIdSchema,
    secrets: z.array(rewrapSecretSchema).min(1).max(64),
  })
  .strict()
  .superRefine((command, ctx) => {
    if (new Set(command.secrets.map((item) => item.id)).size !== command.secrets.length)
      ctx.addIssue({ code: "custom", message: "duplicate secret id" });
    if (
      command.secrets.length > 1 &&
      command.secrets.reduce(
        (sum, item) => sum + Math.floor((item.envelope.ct.length * 3) / 4),
        0,
      ) > REWRAP_BATCH_CT_BUDGET
    )
      ctx.addIssue({ code: "custom", message: "rewrap ciphertext budget exceeded" });
  });
export const rewrapAccountSecretsResultSchema = z
  .object({
    secrets: z.array(rewrapSecretSchema).max(64),
    failures: z
      .array(
        z
          .object({ id: rewrapIdSchema, code: z.enum(["secret_unavailable", "binding_invalid"]) })
          .strict(),
      )
      .max(64),
  })
  .strict();
export const runtimeStoreReportSchema = z
  .object({
    encrypted: z.boolean(),
    tokenKid: rewrapIdSchema.nullable(),
  })
  .strict()
  .refine(
    (store) => store.encrypted === (store.tokenKid !== null),
    "encrypted store requires a token kid",
  );

export const mcpOAuthRefreshResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      value: z
        .object({
          accessToken: sealedEnvelopeSchema,
          refreshToken: sealedEnvelopeSchema.nullable(),
          expiresAt: z.iso.datetime({ offset: true }).nullable(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: z
        .object({
          class: z.enum([
            "invalid_grant",
            "transient",
            "discovery",
            "invalid",
            "redaction_capacity_exceeded",
          ]),
          message: z.string(),
        })
        .strict(),
    })
    .strict(),
]);
export type McpOAuthRefreshResult = z.infer<typeof mcpOAuthRefreshResultSchema>;

export const memoryConflictRelativePathSchema = z
  .string()
  .max(512)
  .regex(/^[^/\\\0]+\/mem\/(?:[1-9][0-9]*\.md|\.[1-9][0-9]*\.md\.version)$/);
export const writeAgentFileSchema = z
  .object({
    relativePath: memoryConflictRelativePathSchema,
    content: z
      .string()
      .refine((value) => Buffer.byteLength(value, "utf8") <= 1024 * 1024, "file exceeds 1 MiB"),
  })
  .strict();
export const writeAgentFilesCommandSchema = z
  .object({
    type: z.literal("WriteAgentFiles"),
    agentId: wireAgentIdSchema,
    projectSlug: agentPathComponentSchema,
    ...exactAgentCommandIdentitySchema,
    files: z.array(writeAgentFileSchema).min(1).max(64),
  })
  .strict()
  .superRefine((command, context) => {
    if (
      command.files.reduce((sum, file) => sum + Buffer.byteLength(file.content, "utf8"), 0) >
      6 * 1024 * 1024
    )
      context.addIssue({ code: "custom", message: "files exceed 6 MiB" });
    const files = new Map(command.files.map((file) => [file.relativePath, file.content]));
    if (files.size !== command.files.length)
      context.addIssue({ code: "custom", message: "duplicate file path" });
    for (const file of command.files) {
      const match = /^(.+\/mem\/)(\.?)([1-9][0-9]*)\.md(\.version)?$/.exec(file.relativePath);
      if (
        !match ||
        file.relativePath.split("/")[0] !== command.projectSlug ||
        (match[2] === ".") !== (match[4] === ".version") ||
        !files.has(
          `${match[1]}${match[2] === "." ? "" : "."}${match[3]}.md${match[2] === "." ? "" : ".version"}`,
        ) ||
        (match[2] === "." &&
          (!/^(\d+|s[0-9A-Za-z]{1,40}\.\d+)$/.test(file.content) ||
            Buffer.byteLength(file.content, "utf8") > 64))
      )
        context.addIssue({ code: "custom", message: "invalid memory body/version pair" });
    }
  });

export const configureToolchainsAckResultSchema = z.union([
  z.strictObject({ outcome: z.literal("applied"), installRunId: z.ulid() }),
  z.strictObject({ outcome: z.enum(["alreadyApplied", "ignored", "late"]) }),
]);

const configureToolchainsCommandSchema = z.strictObject({
  type: z.literal("ConfigureToolchains"),
  toolchains: z.array(runtimeToolchainSchema).max(RUNTIME_TOOLCHAINS_MAX),
  retentionComplete: z.boolean(),
  repoRetentionDays: z
    .array(
      verifiedGitRepositorySchema.safeExtend({
        days: z.number().int().min(1).max(3650).nullable(),
      }),
    )
    .max(TOOLCHAINS_RETENTION_KEYS_MAX),
});

export const RETAINED_METADATA_CAPABILITY = "retained_metadata_v1";
const directoryWitness = z
  .object({
    root: z.string().regex(/^\d{1,20}:\d{1,20}$/),
    target: z
      .string()
      .regex(/^\d{1,20}:\d{1,20}$/)
      .nullable(),
  })
  .strict();
export const retainedEntrySchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("workspace"),
      agentId: wireAgentIdSchema,
      revision: z.uuid(),
      executionGeneration: z.number().int().nonnegative().nullable(),
      spawnIncarnationId: z.uuid().nullable(),
      ordinal: z.number().int().nonnegative(),
      ownerOrdinal: z.number().int().nonnegative(),
      path: pathStringSchema,
      workspace: directoryWitness,
      agentDir: directoryWitness,
      runtimeDir: directoryWitness,
    })
    .strict(),
  z
    .object({ kind: z.literal("sessionLocator"), agentId: wireAgentIdSchema, revision: z.uuid() })
    .strict(),
]);
export type RetainedEntry = z.infer<typeof retainedEntrySchema>;
export const retainedPageSchema = z
  .object({
    entries: z.array(retainedEntrySchema).max(128),
    nextCursor: z.string().min(1).max(512).nullable(),
  })
  .strict();

export const runtimeCommandBodySchema = z.discriminatedUnion("type", [
  rewrapAccountSecretsCommandSchema,
  configureToolchainsCommandSchema,
  z.strictObject({
    type: z.literal("SetGitPushSshPermission"),
    pushId: gitPushIdSchema,
    permissionId: z.uuid(),
    allowed: z.boolean(),
  }),
  z
    .object({
      type: z.literal("GetGitPushStatus"),
      agentId: z.string().min(1),
      pushId: gitPushIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("RefuseGitPushCredentialRenewal"),
      pushId: gitPushIdSchema,
      renewalId: z.uuid(),
      repoUrl: z.string().min(1).max(4096),
    })
    .strict(),
  z
    .object({
      type: z.literal("RenewGitPushCredential"),
      pinned: z.literal(true).optional(),
      pushId: gitPushIdSchema,
      renewalId: z.uuid(),
      ...verifiedGitRepositoryFields,
      gitToken: sealedEnvelopeSchema,
      authScheme: gitAuthSchemeSchema,
      probeCredential: gitPushProbeCredentialSchema.optional(),
      credentialExpiresAt: z.iso.datetime({ offset: true }).nullable(),
    })
    .strict()
    .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match")
    .refine(matchingGitProvider, "authScheme does not match provider")
    .refine(matchingGitPushProbeCredential, "GitLab linked-user push requires a probe credential"),
  z
    .object({
      type: z.literal("ProviderOp"),
      pinnedPublication: z.literal(true).optional(),
      provider: z.enum(["github", "gitlab"]),
      repoUrl: z.string().min(1).max(4096),
      token: sealedEnvelopeSchema,
      existenceToken: sealedEnvelopeSchema.optional(),
      authScheme: gitAuthSchemeSchema,
      deadlineMs: z.number().int().nonnegative(),
      op: providerOperationSchema,
      resultFeatures: z
        .array(z.enum(["missing_commit", "component_detail", "branch_rule_credentials"]))
        .optional(),
    })
    .strict()
    .refine(
      (input) =>
        input.provider === "github"
          ? input.authScheme === "github_token"
          : input.authScheme !== "github_token",
      "authScheme does not match provider",
    )
    .refine(
      (input) =>
        input.op.type === "checkStartBranch"
          ? !input.pinnedPublication &&
            !input.resultFeatures &&
            (input.op.credentialMode === "split"
              ? input.provider === "github" && !!input.existenceToken
              : input.existenceToken === undefined)
          : input.existenceToken === undefined,
      "Existence credential requires a split GitHub Start check",
    )
    .refine(
      (input) =>
        input.op.type !== "verifyGitPatRepository" ||
        (input.repoUrl.startsWith("https://") && input.authScheme !== "gitlab_oauth"),
      "Git PAT verification requires HTTPS and a PAT",
    ),
  z
    .object({
      type: z.literal("McpOAuthRefresh"),
      integrationId: z.string().min(1).max(256),
      serverUrl: httpOrHttpsUrlSchema,
      clientId: z.string(),
      refreshToken: sealedEnvelopeSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("UpdateMcpServers"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative(),
      spawnIncarnationId: z.uuid(),
      mcpConfigRevision: z.number().int().nonnegative(),
      servers: ownKeyRecordSchema(mcpServerAliasSchema, mcpServerEntrySchema),
    })
    .strict(),
  z
    .object({
      type: z.literal("AuthenticateCLI"),
      adapterType: runtimeAdapterTypeSchema,
      credentials: credentialsSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("ProvideAuthInput"),
      adapterType: runtimeAdapterTypeSchema,
      input: sealedEnvelopeSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("OpencodeAuth"),
      op: opencodeAuthOpSchema,
      sealedEnv: ownKeyRecordSchema(envKeySchema, sealedEnvelopeSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal("SpawnAgent"),
      // Rust keeps SpawnAgent ids opaque until engine admission. Production
      // builders still send decimal database ids.
      agentId: z.string().min(1).max(256),
      taskId: z.string().min(1).max(256),
      executionGeneration: z.number().int().nonnegative(),
      adapterType: runtimeAdapterTypeSchema,
      config: spawnConfigSchema,
      mcpConfig: mcpConfigSchema,
      gitConfig: gitConfigSchema.nullable().optional(),
      linkedRepos: z.array(linkedRepoSchema).max(64).optional(),
      projectSlug: agentPathComponentSchema,
      files: z.array(spawnAgentFileSchema).max(4),
      initialPrompt: z.string().max(MAX_LONG_TEXT).optional(),
      sessionId: z.string().max(256).optional(),
      sessionResumePolicy: z.enum(["required", "provisional"]).optional(),
      forkFrom: z
        .object({
          sessionId: z.string().min(1).max(256),
          agentId: z.string().min(1).max(256),
          attemptId: z.uuid(),
          captureId: z.uuid().optional(),
          reuseCapture: z.boolean().optional(),
        })
        .strict()
        .optional(),
      // First input of the resumed session, recorded in the transcript under
      // `triggeringEventId` before the spawn is sent.
      continueInput: z
        .object({
          text: z.string().min(1).max(MAX_LONG_TEXT),
          triggeringEventId: z.string().min(1).max(256),
        })
        .strict()
        .optional(),
      spawnIncarnationId: z.uuid(),
    })
    .strict()
    .superRefine((command, ctx) => {
      const worktree = command.gitConfig?.worktree;
      if (
        command.forkFrom !== undefined &&
        worktree?.type === "Branch" &&
        (worktree.expectedRemoteHeadSha !== undefined ||
          worktree.adoptRemoteHead === true ||
          worktree.startPointSha !== undefined)
      )
        ctx.addIssue({
          code: "custom",
          path: ["forkFrom"],
          message: "Remote checkout modes cannot fork an agent",
        });
      if (
        command.forkFrom !== undefined &&
        worktree?.type === "Branch" &&
        worktree.reviewHeadSha !== undefined
      )
        ctx.addIssue({
          code: "custom",
          path: ["forkFrom"],
          message: "A review checkout cannot fork an agent",
        });
    }),
  z
    .object({
      type: z.literal("GitPush"),
      pinned: z
        .strictObject({
          ...exactTaskExecutionFields,
          worktreePath: pathStringSchema,
          sourceSha: remoteHeadShaSchema.optional(),
        })
        .optional(),
      credentialExpiresAt: z.iso.datetime({ offset: true }).nullable(),
      agentId: wireAgentIdSchema,
      ...verifiedGitRepositoryFields,
      ...gitCredentialFields,
      probeCredential: gitPushProbeCredentialSchema.optional(),
      branch: z.string().min(1).max(4096),
      expectedRemoteHeadSha: remoteHeadShaSchema.optional(),
      alreadyLandedProofSha: pushAttemptShaSchema.optional(),
      pushId: gitPushIdSchema,
      prePushHookTimeoutSecs: prePushHookTimeoutSecsSchema,
      // Base branch the pushed head must merge into cleanly. The runtime
      // refuses a conflicting head and reports `mergeConflict` on
      // `GitPushFinished`.
      mergeCheckBase: z.string().min(1).max(4096).optional(),
    })
    .strict()
    .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match")
    .refine(matchingGitProvider, "authScheme does not match provider")
    .refine(matchingGitPushProbeCredential, "GitLab linked-user push requires a probe credential")
    .refine(matchingGitCredential, "gitToken and authScheme must both be present or null")
    .refine((command) => {
      if (command.expectedRemoteHeadSha === undefined) return true;
      const branch = normalizeBranchName(command.branch);
      return branch.ok && branch.value === command.branch;
    }, "Invalid leased destination branch"),
  // SECURITY: `sshPrivateKey` must NEVER be logged or persisted. The runtime
  // holds it in memory for the background push job and drops it after.
  z
    .object({
      type: z.literal("GitPushSsh"),
      agentId: wireAgentIdSchema,
      ...exactTaskExecutionFields,
      ...verifiedGitRepositoryFields,
      worktreePath: pathStringSchema,
      sshPrivateKey: sealedEnvelopeSchema,
      branch: z.string().min(1).max(4096),
      expectedRemoteHeadSha: remoteHeadShaSchema.optional(),
      alreadyLandedProofSha: pushAttemptShaSchema.optional(),
      pushId: gitPushIdSchema,
      prePushHookTimeoutSecs: prePushHookTimeoutSecsSchema,
    })
    .strict()
    .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match")
    .refine((command) => {
      if (command.expectedRemoteHeadSha === undefined) return true;
      const branch = normalizeBranchName(command.branch);
      return branch.ok && branch.value === command.branch;
    }, "Invalid leased destination branch"),
  z
    .object({
      type: z.literal("StopAgent"),
      agentId: wireAgentIdSchema,
      reason: z.string().max(MAX_SHORT_TEXT).optional(),
      keepWorktree: z.boolean().optional(),
      expectedExecutionGeneration: z.number().int().nonnegative(),
      expectedSpawnIncarnationId: z.uuid(),
    })
    .strict(),
  z.strictObject({
    type: z.literal("RemoveCheckout"),
    agentId: numericWireAgentIdSchema,
  }),
  z.strictObject({
    type: z.literal("RemoveAgent"),
    agentId: numericWireAgentIdSchema,
  }),
  z.strictObject({
    type: z.literal("ListAgentIds"),
    after: numericWireAgentIdSchema.nullable(),
  }),
  // A qualified request supplies the effective endpoint and its verified
  // owner together. Without them the runtime must independently prove the
  // opaque path, the workspace and any associated store before mutating.
  // The enumerating runtime is authoritative for the path and its confinement;
  // the control plane corroborates the path with the reported bucket/agent and
  // any surviving owner before sending.
  z
    .object({
      type: z.literal("RemoveWorktree"),
      ...optionalVerifiedGitRepositoryFields,
      worktreePath: z.string().min(1).max(MAX_PATH_LEN),
      expectedAgentId: wireAgentIdSchema.optional(),
      expectedExecutionGeneration: z.number().int().nonnegative().optional(),
      expectedSpawnIncarnationId: z.uuid().optional(),
    })
    .strict()
    .refine(matchingOptionalGitRepository, "Expected a matching repository URL and owner"),
  // Run the project's cleanup command inside a worktree the control plane is
  // KEEPING, to drop the build artifacts a finished agent left behind. It is not
  // a delete: the tree, its git state and its dependencies stay.
  //
  // SECURITY: arbitrary shell plus a caller-supplied path. The RUNTIME is the
  // load-bearing check, and it is stricter than `RemoveWorktree`'s: same
  // canonicalisation and `<repos_dir>/worktrees/<bucket>/<agent>` confinement,
  // PLUS the directory leaf must equal `expectedAgentId` (worktree dirs are
  // named by agent id), PLUS the agent must be neither live nor spawning.
  // Without the leaf check a stale command for stopped agent 7 would run a
  // project's command inside stopped agent 8's tree.
  z
    .object({
      type: z.literal("CleanWorktree"),
      worktreePath: z.string().min(1).max(MAX_PATH_LEN),
      command: z.string().min(1).max(PROJECT_CLEANUP_COMMAND_MAX),
      expectedAgentId: wireAgentIdSchema,
      expectedExecutionGeneration: z.number().int().nonnegative(),
      timeoutSecs: z.number().int().positive().max(WORKSPACE_CLEAN_TIMEOUT_SECS),
    })
    .strict(),
  z
    .object({
      type: z.literal("ListRetainedMetadata"),
      pageSize: z.number().int().min(1).max(128),
      cursor: z.string().min(1).max(512).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ReconcileRetainedMetadata"),
      entry: retainedEntrySchema,
      scope: z.enum(["workspace", "agent", "locator"]),
    })
    .strict(),
  // Read-only enumeration of the worktree directories a runtime holds on disk.
  // The repository binding is optional. Omitting both fields (enumerate every repo) is the case
  // that motivates the command: when a project or account is deleted the
  // `tasks → agents` cascade drops the rows, so the control plane no longer
  // knows either the agent ids or the repo URL of the worktrees left behind.
  // Those directories are findable ONLY by asking the runtime to list its disk.
  z
    .object({
      type: z.literal("ListWorktrees"),
      ...optionalVerifiedGitRepositoryFields,
      // Recursive sizing is EXPENSIVE — benchmarked at 155s for 305 entries /
      // 8.76M files on a real host, against a 30s `DEFAULT_COMMAND_TIMEOUT_MS`.
      // Default false: no walk, `sizeBytes: null`, completes in milliseconds.
      // Pass true only with a long `timeoutMs` override (~300s) on
      // `sendRuntimeCommand`. Sizing only the sweep candidates does not rescue
      // it — the orphans ARE the bulk of the bytes, so walking just them costs
      // about the same.
      includeSizes: z.boolean().optional(),
      // Required in protocol v8. The control plane always requests 512. A
      // smaller value is available to manual callers that need tighter pages.
      pageSize: z.number().int().min(1).max(LIST_WORKTREES_MAX_PAGE_SIZE),
      // Opaque runtime-issued continuation. Callers must not parse or derive it.
      cursor: listWorktreesCursorSchema.optional(),
      // Exact-path absence check instead of pagination; no listing absence inference.
      checkPaths: z.array(pathStringSchema).min(1).max(LIST_WORKTREES_MAX_CHECK_PATHS).optional(),
    })
    .strict()
    .refine(matchingOptionalGitRepository, "Expected a matching repository URL and owner"),
  // Delete local branches (`refs/heads/*`) of the runtime's bare clones. `repos`
  // is the KEEP set, grouped by repo URL: the branch names that must survive.
  // The runtime inventories its clones itself, treats a clone without an entry
  // as having an empty keep set, and applies further safety rules of its own
  // before deleting anything. Names are bare branch names, not `refs/heads/…`.
  // Answered in the ack `result` (`pruneBranchesResultSchema`).
  z
    .object({
      type: z.literal("PruneBranches"),
      repos: z
        .array(
          z
            .object({
              repoUrl: z.string().min(1).max(4096),
              keepBranches: z
                .array(z.string().min(1).max(512))
                .max(PRUNE_BRANCHES_MAX_KEEP_BRANCHES),
            })
            .strict(),
        )
        .max(PRUNE_BRANCHES_MAX_REPOS),
    })
    .strict()
    .superRefine((command, ctx) => {
      // A repeated repo URL would leave the runtime to pick one entry's keep set.
      if (new Set(command.repos.map((repo) => repo.repoUrl)).size !== command.repos.length) {
        ctx.addIssue({ code: "custom", message: "PruneBranches repeats a repo URL" });
      }
      const names = command.repos.reduce((total, repo) => total + repo.keepBranches.length, 0);
      if (names > PRUNE_BRANCHES_MAX_KEEP_BRANCHES) {
        ctx.addIssue({
          code: "too_big",
          maximum: PRUNE_BRANCHES_MAX_KEEP_BRANCHES,
          origin: "array",
          inclusive: true,
          message: "PruneBranches keep set exceeds its total branch budget",
        });
      }
    }),
  // Read-only snapshot of one agent's worktree, answered in the ack `result`.
  // The commit-claim gate (`mcp/commit-claim-gate.ts`) needs the LIVE tree, not
  // the control plane's ~2s-stale view of it, to judge a done-claim.
  z
    .object({
      type: z.literal("WorktreeStatus"),
      agentId: wireAgentIdSchema,
      expectedExecutionGeneration: z.number().int().nonnegative().optional(),
      expectedSpawnIncarnationId: z.uuid().optional(),
      includeStreamBarrier: z.boolean().optional(),
      /** Asks for `assignedBranchChangesBase` against this base branch. */
      baseBranch: z.string().min(1).max(512).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("InspectGitMergeability"),
      agentId: wireAgentIdSchema,
      ...verifiedGitRepositoryFields,
      branch: z.string().min(1).max(512),
      baseBranch: z.string().min(1).max(512),
      expectedHeadSha: z.string().regex(/^[0-9a-f]{40}$/i),
    })
    .strict()
    .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match"),
  z
    .object({
      type: z.literal("InspectGitMerge"),
      agentId: repositoryInspectionAgentIdSchema,
      ...verifiedGitRepositoryFields,
      submittedSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
      acceptedHeadSha: z
        .string()
        .regex(/^[0-9a-f]{7,64}$/i)
        .optional(),
      mergeSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
      canonicalBranchRef: z
        .string()
        .regex(/^refs\/heads\/[A-Za-z0-9._/-]+$/)
        .max(512)
        .optional(),
    })
    .strict()
    .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match"),
  // The commits the named branch carries that its base does not, for the
  // commit-artifact reconcile. `branch` is the ref to walk, never HEAD.
  z
    .object({
      type: z.literal("ListBranchCommits"),
      agentId: wireAgentIdSchema,
      ...verifiedGitRepositoryFields,
      branch: z.string().min(1).max(512),
      baseBranch: z.string().min(1).max(512).optional(),
      knownShas: z.array(z.string().regex(/^[0-9a-f]{7,64}$/i)).max(MAX_BRANCH_COMMITS),
    })
    .strict()
    .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match"),
  z
    .object({
      type: z.literal("SendInput"),
      agentId: wireAgentIdSchema,
      text: z.string().max(MAX_LONG_TEXT),
      triggeringEventId: z.string().min(1).optional(),
      deliveryAttemptId: z.uuid().optional(),
      expectedExecutionGeneration: z.number().int().nonnegative(),
      expectedSpawnIncarnationId: z.uuid(),
      /** Forward only while the worktree is detached at this commit. */
      reviewHeadSha: remoteHeadShaSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("CheckoutReviewHead"),
      agentId: wireAgentIdSchema,
      sha: remoteHeadShaSchema,
      expectedExecutionGeneration: z.number().int().nonnegative(),
      expectedSpawnIncarnationId: z.uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("CancelQueuedInput"),
      agentId: wireAgentIdSchema,
      deliveryAttemptId: z.uuid(),
      spawnIncarnationId: z.uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("InterruptAgent"),
      agentId: wireAgentIdSchema,
      expectedExecutionGeneration: z.number().int().nonnegative().optional(),
      expectedSpawnIncarnationId: z.uuid().optional(),
      expectedTurnEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .strict()
    .superRefine((command, ctx) => {
      if (
        (command.expectedSpawnIncarnationId === undefined) !==
        (command.expectedTurnEpoch === undefined)
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Conditional InterruptAgent requires both expected identity fields",
        });
      }
    }),
  z
    .object({
      type: z.literal("CompactAgent"),
      agentId: wireAgentIdSchema,
      expectedExecutionGeneration: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("PtyInput"),
      agentId: wireAgentIdSchema,
      data: z.string().max(16_000),
      ...exactAgentCommandIdentitySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("PtyResize"),
      agentId: wireAgentIdSchema,
      rows: z.number().int().min(1).max(500),
      cols: z.number().int().min(1).max(500),
      ...exactAgentCommandIdentitySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("PtyStreamStart"),
      agentId: wireAgentIdSchema,
      streamId: z.string().min(1).max(128),
      ...exactAgentCommandIdentitySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("PtyStreamStop"),
      agentId: wireAgentIdSchema,
      streamId: z.string().min(1).max(128),
      ...exactAgentCommandIdentitySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("PtyStreamStopAll"),
      agentId: wireAgentIdSchema,
      ...exactAgentCommandIdentitySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("ProvideAnswers"),
      agentId: wireAgentIdSchema,
      answers: z.array(wireQuestionAnswerSchema).min(1).max(100),
      ...exactAgentCommandIdentitySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("RefreshWorktree"),
      agentId: wireAgentIdSchema,
      ...verifiedGitRepositoryFields,
      ...gitCredentialFields,
      defaultBranch: z.string().min(1).max(256),
    })
    .strict()
    .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match")
    .refine(matchingGitProvider, "authScheme does not match provider")
    .refine(matchingGitCredential, "gitToken and authScheme must both be present or null"),
  z
    .object({
      type: z.literal("PrepareRepo"),
      ...verifiedGitRepositoryFields,
      ...gitCredentialFields,
    })
    .strict()
    .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match")
    .refine(matchingGitProvider, "authScheme does not match provider")
    .refine(matchingGitCredential, "gitToken and authScheme must both be present or null"),
  z
    .object({
      type: z.literal("FetchRepo"),
      agentId: repositoryInspectionAgentIdSchema,
      ...verifiedGitRepositoryFields,
      ...gitCredentialFields,
      requestHead: z
        .strictObject({
          number: z.number().int().positive(),
          sha: z.string().regex(/^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
        })
        .optional(),
      branch: z.string().min(1).max(256).optional(),
      deadlineMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .strict()
    .refine(repositoryOwnerMatchesEndpoint, "Repository endpoint and forge origin do not match")
    .refine(matchingGitProvider, "authScheme does not match provider")
    .refine(matchingGitCredential, "gitToken and authScheme must both be present or null")
    .refine((command) => {
      if (command.requestHead && (!command.deadlineMs || command.branch)) return false;
      if (command.branch === undefined) return true;
      const branch = normalizeBranchName(command.branch);
      return branch.ok && branch.value === command.branch;
    }, "Invalid fetch branch"),
  z
    .object({
      type: z.literal("ProvideFeedback"),
      agentId: wireAgentIdSchema,
      option: z.string().min(1).max(8),
      ...exactAgentCommandIdentitySchema,
    })
    .strict(),
  writeAgentFilesCommandSchema,
  z
    .object({
      type: z.literal("AttachUploads"),
      agentId: wireAgentIdSchema,
      projectSlug: agentPathComponentSchema,
      taskNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      ...exactAgentCommandIdentitySchema,
      files: z
        .array(
          z
            .object({
              uploadId: z.uuid(),
              filename: safeTaskRefFilenameSchema,
              url: z.url(),
              sizeBytes: z.number().int().nonnegative(),
            })
            .strict(),
        )
        .min(1)
        .max(100),
    })
    .strict(),
  z
    .object({
      type: z.literal("AttachTaskRef"),
      agentId: wireAgentIdSchema,
      agentWireName: z
        .string()
        .min(1)
        .max(64)
        .regex(/^[a-z][a-z0-9_]*$/),
      taskId: canonicalTaskRefSchema,
      source: artifactTaskRefSourceSchema,
      url: z.url(),
      sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      ...exactAgentCommandIdentitySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("QueryClaudeUsage"),
      cwd: z.string().min(1).max(MAX_PATH_LEN),
    })
    .strict(),
  z
    .object({
      type: z.literal("RunDevServer"),
      agentId: wireAgentIdSchema,
      devServerId: z.string().min(1).max(128),
      command: z
        .string()
        .min(1)
        .max(MAX_SHORT_TEXT + DIAL_OUT_OFF_PREFIX.length),
      cwd: pathStringSchema,
      expectedExecutionGeneration: z.number().int().nonnegative(),
      expectedSpawnIncarnationId: z.uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("StopDevServer"),
      agentId: wireAgentIdSchema,
      expectedDevServerId: z.string().min(1).max(128),
      expectedExecutionGeneration: z.number().int().nonnegative(),
      expectedSpawnIncarnationId: z.uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("PresentFile"),
      agentId: wireAgentIdSchema,
      path: pathStringSchema,
      title: z.string().min(1).max(MAX_SHORT_TEXT),
      // Caller-minted correlation id echoed back on the AgentArtifact signal so
      // the blocking present_file MCP tool can match the created artifact.
      presentId: z.string().min(1).max(MAX_SHORT_TEXT),
      uploadUrl: z.url().max(131072),
      maxBytes: z.number().int().positive(),
      expectedExecutionGeneration: z.number().int().nonnegative(),
      expectedSpawnIncarnationId: z.uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("PresentWireframe"),
      agentId: wireAgentIdSchema,
      expectedExecutionGeneration: z.number().int().nonnegative(),
      expectedSpawnIncarnationId: z.uuid(),
      path: pathStringSchema,
      presentId: z.string().min(1).max(MAX_SHORT_TEXT),
    })
    .strict(),
  z
    .object({
      type: z.literal("AttachWireframeBundle"),
      agentId: wireAgentIdSchema,
      taskId: canonicalTaskRefSchema,
      ref: z
        .string()
        .max(512)
        .refine((value) => parseUncRef(value)?.kind === "wireframeRevision", {
          message: "expected an exact canonical wireframe ref",
        }),
      jsonUrl: z.url().max(MAX_PATH_LEN),
      pngUrl: z.url().max(MAX_PATH_LEN),
      jsonSha256: z.string().regex(/^[0-9a-f]{64}$/),
      jsonSizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      pngMaxBytes: z
        .number()
        .int()
        .positive()
        .max(32 * 1024 * 1024),
      ...exactAgentCommandIdentitySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("ExportAgentSession"),
      agentId: wireAgentIdSchema,
      /** Which transcript layout the runtime should collect. */
      adapter: runtimeAdapterTypeSchema,
      /**
       * Latest provider session id, or null when the agent never reported one.
       * A session-less agent is still exportable — it just yields events only.
       */
      sessionId: z.string().min(1).max(MAX_SHORT_TEXT).nullable(),
      /**
       * Repository the agent executes against, or null for a repo-less agent.
       * This and the path hint do not replace runtime evidence of the original
       * cwd. Never derive a transcript path from a prospective checkout.
       */
      repoUrl: savedGitRepoUrlSchema.nullable(),
      verifiedOwner: verifiedRepositoryOwnerSchema.optional(),
      worktreePath: pathStringSchema.optional(),
      /** Correlation id; also names the ZIP on the control plane's disk. */
      exportId: z.string().min(1).max(MAX_SHORT_TEXT),
      /** Short-lived capability URL the runtime GETs for the event NDJSON. */
      eventsUrl: z.url().max(MAX_PATH_LEN),
      /** Short-lived capability URL the runtime POSTs the finished ZIP to. */
      uploadUrl: z.url().max(MAX_PATH_LEN),
      /**
       * Pre-serialized JSON the runtime writes as the base of `manifest.json`,
       * merging in whatever it learned while collecting. Opaque here — the
       * control plane owns the field set, the runtime only appends.
       */
      manifest: z.string().min(1).max(MAX_LONG_TEXT),
    })
    .strict()
    .refine(matchingSessionGitRepository, "Repository endpoint and forge origin do not match"),
  z
    .object({
      type: z.literal("StartPreviewTunnel"),
      agentId: wireAgentIdSchema,
      tunnelId: z.string().min(1).max(128),
      /**
       * HS256 JWT the runtime passes as `?token=` so the control plane can
       * verify it. The runtime builds the tunnel WS URL itself from its own
       * connection base + `tunnelId` + `token` (it does not trust an absolute
       * URL from the control plane, which may be CDN-fronted).
       */
      token: z.string().min(1).max(2048),
      /**
       * Which local service to tunnel: `"dev-server"` proxies the
       * agent's dev server port; `"playwright"` proxies the Playwright
       * inspector/dashboard port.
       */
      service: z.enum(["dev-server", "playwright"]),
    })
    .strict(),
  z
    .object({
      type: z.literal("StopPreviewTunnel"),
      agentId: wireAgentIdSchema,
      tunnelId: z.string().min(1).max(128),
      /** Which service's tunnel to stop. */
      service: z.enum(["dev-server", "playwright"]),
      expectedExecutionGeneration: z.number().int().nonnegative().optional(),
    })
    .strict(),
  // Permanent-delete paths address the original execution, not a replacement.
  // The runtime proves the exact saved cwd before deleting its transcript.
  z
    .object({
      type: z.literal("PurgeAgentSession"),
      agentId: wireAgentIdSchema,
      ...exactTaskExecutionFields,
      repoUrl: savedGitRepoUrlSchema.optional(),
      verifiedOwner: verifiedRepositoryOwnerSchema.optional(),
      worktreePath: pathStringSchema.optional(),
    })
    .strict()
    .refine(matchingSessionGitRepository, "Repository endpoint and forge origin do not match"),
]);

export type RuntimeCommandBody = z.infer<typeof runtimeCommandBodySchema>;

export const controlPlaneToRuntimeMessageSchema = z
  .object({
    v: z.literal(RUNTIME_PROTOCOL_VERSION),
    kind: z.literal("command"),
    commandId: wireCommandIdSchema,
    command: runtimeCommandBodySchema,
  })
  .strict();

export type ControlPlaneToRuntimeMessage = z.infer<typeof controlPlaneToRuntimeMessageSchema>;

const hpkeTransportPayloadSchema = z
  .object({
    enc: base64UrlSchema(32),
    ct: base64UrlSchema(48),
  })
  .strict();
const trusteePopChallengeSchema = z
  .object({
    protected: z.string().min(1).max(2048),
    encrypted_key: base64UrlSchema(40),
    iv: base64UrlSchema(12),
    ciphertext: base64UrlSchema(32),
    tag: base64UrlSchema(16),
  })
  .strict();
export const handshakeAckSchema = z
  .object({
    v: z.literal(RUNTIME_PROTOCOL_VERSION),
    kind: z.literal("handshakeAck"),
    maxAgentFileBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    connectionId: z.uuid(),
    popChallenge: hpkeTransportPayloadSchema.optional(),
    popChallengeJwe: trusteePopChallengeSchema.optional(),
  })
  .strict()
  .refine(
    (ack) => (ack.popChallenge === undefined) !== (ack.popChallengeJwe === undefined),
    "Exactly one PoP challenge required",
  );
export type HandshakeAckMessage = z.infer<typeof handshakeAckSchema>;
export const tokenRefreshSchema = z
  .object({
    v: z.literal(RUNTIME_PROTOCOL_VERSION),
    kind: z.literal("tokenRefresh"),
    admissionToken: z.string().min(1).max(16_384),
  })
  .strict();
export const tokenRefreshAckSchema = z
  .object({
    v: z.literal(RUNTIME_PROTOCOL_VERSION),
    kind: z.literal("tokenRefreshAck"),
    exp: z.number().int().positive(),
  })
  .strict();

export const admissionProofSchema = z
  .object({
    v: z.literal(RUNTIME_PROTOCOL_VERSION),
    kind: z.literal("admissionProof"),
    connectionId: z.uuid(),
    admissionToken: z.string().min(1).max(16_384),
    pop: base64UrlSchema(32),
  })
  .strict();
export type AdmissionProofMessage = z.infer<typeof admissionProofSchema>;

export function serializeHandshakeAck(message: HandshakeAckMessage): string {
  return JSON.stringify(handshakeAckSchema.parse(message));
}

/** Acknowledges that one durable runtime signal completed control-plane processing. */
export const signalAckSchema = z
  .object({
    v: z.literal(RUNTIME_PROTOCOL_VERSION),
    kind: z.literal("signalAck"),
    signalId: z.uuid(),
  })
  .strict();
export type SignalAckMessage = z.infer<typeof signalAckSchema>;

export const SIGNAL_REJECT_MAX_REASON_CHARS = 1024;

/**
 * Terminally refuses one durable runtime signal, only after the refused envelope is recorded in
 * `runtime_signal_rejections`. `code` and `reason` bounds match the runtime.
 */
export const signalRejectSchema = z
  .object({
    v: z.literal(RUNTIME_PROTOCOL_VERSION),
    kind: z.literal("signalReject"),
    signalId: z.uuid(),
    code: z.enum([
      "receipt_identity_conflict",
      "lifecycle_duplicate",
      "invalid_signal",
      "task_local_processing_failed",
    ]),
    reason: z.string().max(SIGNAL_REJECT_MAX_REASON_CHARS),
  })
  .strict();
export type SignalRejectMessage = z.infer<typeof signalRejectSchema>;

/**
 * Machine-readable command rejection codes. `cleanup_permission_denied`: an
 * agent-tree removal found a directory owned by another uid (a container wrote
 * it) that the runtime could not hand back; retrying cannot succeed.
 */
export const commandAckErrorCodeSchema = z.enum([
  "redaction_capacity_exceeded",
  "cleanup_permission_denied",
  "workspace_cleanup_in_progress",
]);
export type CommandAckErrorCode = z.infer<typeof commandAckErrorCodeSchema>;

export const commandAckSchema = z.object({
  v: z.literal(RUNTIME_PROTOCOL_VERSION),
  kind: z.literal("commandAck"),
  commandId: wireCommandIdSchema,
  accepted: z.boolean(),
  errorCode: commandAckErrorCodeSchema.optional(),
  errorClass: z.union([runtimeErrorClassSchema, z.literal("worktree_git_failed")]).optional(),
  error: z.string().max(MAX_SHORT_TEXT).optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});

export const fetchRepoResultSchema = z.strictObject({
  warnings: z
    .array(
      z.strictObject({
        substep: z.enum(["local_default", "origin_head"]),
        cause: runtimeFailureCauseSchema,
      }),
    )
    .optional(),
});

export type CommandAckMessage = z.infer<typeof commandAckSchema>;

export const removeAgentResultSchema = z.strictObject({
  done: z.boolean(),
  retrySoon: z.boolean().optional(),
  error: z.string().optional(),
});

export const removeCheckoutResultSchema = removeAgentResultSchema.extend({
  session: z
    .strictObject({
      id: z.string(),
      resumable: z.boolean(),
      replaces: z.string().optional(),
    })
    .optional(),
});

export const listAgentIdsResultSchema = z.strictObject({
  ids: z
    .array(numericWireAgentIdSchema)
    .max(10_000)
    .refine(
      (ids) => ids.every((id, i) => id > (ids[i - 1] ?? 0)),
      "Agent IDs must be strictly ascending",
    ),
  next: numericWireAgentIdSchema.nullable(),
});

/**
 * Accepted result for a `StopAgent` whose exited execution's worktree path is
 * held or recreated by a later execution of the same agent. The runtime
 * removed nothing and retired its record; the tree belongs to the replacement.
 * An ack without a result is an ordinary stop.
 */
export const stopAgentResultSchema = z.object({ worktree: z.literal("replacementOwned") }).strict();

/** Whether a `StopAgent` ack reports a replacement-owned worktree. */
export function stopAgentReplacementOwned(ack: Pick<CommandAckMessage, "result">): boolean {
  return stopAgentResultSchema.safeParse(ack.result).success;
}

/** Exact accepted result for `AttachUploads`. */
export const attachUploadsResultSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            uploadId: z.uuid(),
            path: pathStringSchema.refine((value) => value.startsWith("/"), {
              message: "AttachUploads path must be absolute",
            }),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();

/** Exact ordered ACK for conflict file writes. */
export const writeAgentFilesResultSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            relativePath: memoryConflictRelativePathSchema,
            path: pathStringSchema.refine(
              (value) => value.startsWith("/") && !value.split("/").includes(".."),
              "path must be absolute",
            ),
          })
          .strict(),
      )
      .min(1)
      .max(64),
  })
  .strict();

/** Exact accepted result for `PresentFile`, including its staged transfer size. */
export const presentFileResultSchema = z
  .object({ sizeBytes: z.number().int().nonnegative() })
  .strict();

/** Exact accepted result for `AttachTaskRef`. */
export const attachTaskRefResultSchema = z
  .object({
    path: pathStringSchema.refine((value) => value.startsWith("/"), {
      message: "AttachTaskRef path must be absolute",
    }),
  })
  .strict();

/** Exact accepted result for `AttachWireframeBundle`. */
export const attachWireframeBundleResultSchema = z
  .object({
    ref: z.string().min(1).max(512),
    path: pathStringSchema.refine((value) => value.startsWith("/"), {
      message: "AttachWireframeBundle JSON path must be absolute",
    }),
    preview_path: pathStringSchema.refine((value) => value.startsWith("/"), {
      message: "AttachWireframeBundle preview path must be absolute",
    }),
  })
  .strict();

/** Start ACK of `GitPush` / `GitPushSsh`. The outcome arrives later as the
 * `GitPushFinished` signal for the same `pushId`. */
export const gitPushResultSchema = z
  .object({
    pushId: gitPushIdSchema,
    started: z.literal(true),
  })
  .strict();

export const gitPushStatusResultSchema = z
  .object({
    pushId: gitPushIdSchema,
    running: z.boolean(),
  })
  .strict();

export const interruptAgentOutcomeSchema = z
  .object({
    status: z.enum(["applied", "no_active_turn", "incarnation_mismatch", "turn_mismatch"]),
  })
  .strict();
export type InterruptAgentOutcome = z.infer<typeof interruptAgentOutcomeSchema>["status"];

/**
 * Shape of `CommandAck.result` for a `CompactAgent` command. `queued` is not a
 * failure — the agent was mid-turn and its CLI runs the compaction once the
 * turn ends. An adapter that cannot compact NACKs instead of answering here.
 */
export const compactAgentOutcomeSchema = z
  .object({
    status: z.enum(["applied", "queued"]),
  })
  .strict();

/**
 * Shape of `CommandAck.result` for a `ListWorktrees` command.
 *
 * `repo` is the runtime's opaque directory bucket (the middle segment of
 * `<repos_dir>/worktrees/<repo>/<agentId>`), not a repository URL or identity.
 * Consumers may corroborate the reported absolute path for orphan checks, but
 * must not derive a bucket from a URL or synthesize a replacement path.
 *
 * `hasGitdir: false` marks an orphan — the worktree's `.git` file points at a
 * `<repo>.git/worktrees/<agentId>` metadata directory that no longer exists.
 * Git itself cannot see these (`git worktree list` omits them, `git worktree
 * remove` fails on them); only an unlink reclaims them.
 *
 * `entries` and `unparsed` share one 512-record page budget. `nextCursor` is
 * required and null only on the final page. Cursors are opaque, bounded to 2
 * KiB, and valid only for the same request options. Consumers must reject an
 * empty continuing page, a repeated cursor, or any other non-progress cycle.
 * No deletion may rely on an incomplete scan.
 *
 * `unparsed` carries directory names that did not match the `<agentId>` shape.
 * They are NEVER swept: an unrecognised name is exactly the case where we
 * cannot prove the directory is garbage.
 */
export const listWorktreesResultSchema = z
  .object({
    entries: z
      .array(
        z
          .object({
            repo: z.string().min(1).max(MAX_PATH_LEN),
            agentId: z.number().int().positive(),
            // NULLABLE, not defaulted to 0 — `null` means "not measured" (the
            // `includeSizes: false` default). A zero would read as "empty
            // directory" and surface as "reclaimed 0 bytes" when the truth is
            // that nobody looked.
            sizeBytes: z.number().int().nonnegative().nullable(),
            hasGitdir: z.boolean(),
            // Absolute path, authoritative, straight from the runtime that walked
            // its own disk. The control plane CANNOT derive this: the repos root
            // is runtime-side config, and an orphan has no surviving row to read a
            // prefix off. Required — the runtime always has it in hand while
            // enumerating.
            path: pathStringSchema,
          })
          .strict(),
      )
      .max(LIST_WORKTREES_MAX_PAGE_SIZE),
    unparsed: z
      .array(
        z
          .object({
            repo: z.string().min(1).max(MAX_PATH_LEN),
            name: z.string().min(1).max(MAX_PATH_LEN),
          })
          .strict(),
      )
      .max(LIST_WORKTREES_MAX_PAGE_SIZE),
    nextCursor: listWorktreesCursorSchema.nullable(),
    missingPaths: z.array(pathStringSchema).max(LIST_WORKTREES_MAX_CHECK_PATHS).optional(),
    artifactFreePaths: z.array(pathStringSchema).max(LIST_WORKTREES_MAX_CHECK_PATHS).optional(),
  })
  .strict()
  .superRefine((page, ctx) => {
    if (
      page.artifactFreePaths !== undefined &&
      (page.missingPaths === undefined ||
        page.artifactFreePaths.some((path) => !page.missingPaths?.includes(path)))
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Artifact absence requires matching workspace absence",
      });
    }
    if (
      page.missingPaths !== undefined &&
      (page.entries.length > 0 || page.unparsed.length > 0 || page.nextCursor !== null)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Exact path check must not contain listing records",
      });
    }
    if (page.entries.length + page.unparsed.length > LIST_WORKTREES_MAX_PAGE_SIZE) {
      ctx.addIssue({
        code: "too_big",
        maximum: LIST_WORKTREES_MAX_PAGE_SIZE,
        origin: "array",
        inclusive: true,
        message: "ListWorktrees entries and unparsed exceed the shared page budget",
      });
    }
  });

export type ListWorktreesResult = z.infer<typeof listWorktreesResultSchema>;

/** Only explicit requested-path evidence
 * can establish absence. Validate the entire reply before using any evidence. */
export function parseWorktreePathCheckResult(
  result: CommandAckMessage["result"],
  paths: readonly string[],
): ListWorktreesResult {
  const parsed = listWorktreesResultSchema.parse(result);
  const requested = new Set(paths);
  if (parsed.missingPaths?.some((path) => !requested.has(path))) {
    throw new Error("ListWorktrees returned absence evidence for an unrequested path");
  }
  return parsed;
}

export type WorktreeEntry = ListWorktreesResult["entries"][number];

/** Shape of `CommandAck.result` for a `PruneBranches` command. */
export const pruneBranchesResultSchema = z
  .object({
    /** Local branches the runtime deleted. */
    deleted: z.number().int().nonnegative(),
    /** Local branches the runtime tried and failed to delete. */
    failed: z.number().int().nonnegative(),
    /** Clones the runtime left untouched as a whole. */
    reposSkipped: z.number().int().nonnegative(),
  })
  .strict();
export type PruneBranchesResult = z.infer<typeof pruneBranchesResultSchema>;

const modelEntrySchema = z
  .object({
    id: z.string().min(1).max(256),
    family: z.string().min(1).max(256).optional(),
    version: z.string().min(1).max(256).optional(),
    label: z.string().min(1).max(256).optional(),
    resolvesTo: z.string().min(1).max(256).optional(),
    // Capability metadata supplied by the runtime — `contextLength` is
    // the max context-window tokens; `outputLimit` is the per-response
    // output cap. Both are optional (unknown model, or discovery failed
    // for HTTP-mode adapters).
    contextLength: z.number().int().positive().optional(),
    outputLimit: z.number().int().positive().optional(),
    // Supported reasoning-effort levels for this model. Empty = no effort
    // setting. No entry is marked default.
    efforts: z.array(z.string().min(1).max(256)).max(64),
    // Capability tier the adapter assigns (protocol v24). Absent = unclassified.
    tier: z.enum(RUNTIME_MODEL_TIERS).optional(),
  })
  .strict();

const adapterEntrySchema = z
  .object({
    id: runtimeAdapterTypeSchema,
    name: nonEmptyLabelSchema.max(256),
    models: z.array(modelEntrySchema).max(1024),
  })
  .strict();

/** One adapter as a runtime advertises it in its Handshake. */
export type RuntimeHandshakeAdapter = z.infer<typeof adapterEntrySchema>;

// ---------------------------------------------------------------------------
// `OpencodeAuth` results
//
// `commandAckSchema.result` is a generic record and validates nothing, so each
// op gets its own strict schema and the tRPC layer parses with it.
//
// A blocked mutation is an ACCEPTED result, not a rejected ack. A rejection
// carries only an error string, and a view told "blocked" without the
// `entryId` that unblocks it has no way forward exactly when one is needed.
// ---------------------------------------------------------------------------

/** A login prompt opencode's `/provider/auth` declares for a method. */
const opencodeAuthPromptSchema = z.union([
  z
    .object({
      type: z.literal("text"),
      key: nonEmptyLabelSchema,
      message: z.string().max(1024),
      placeholder: z.string().max(256).optional(),
      when: z
        .object({
          key: nonEmptyLabelSchema,
          op: z.enum(["eq", "neq"]),
          value: z.string().max(256),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("select"),
      key: nonEmptyLabelSchema,
      message: z.string().max(1024),
      options: z
        .array(
          z
            .object({
              label: z.string().max(256),
              value: z.string().max(256),
              hint: z.string().max(256).optional(),
            })
            .strict(),
        )
        .max(128),
      when: z
        .object({
          key: nonEmptyLabelSchema,
          op: z.enum(["eq", "neq"]),
          value: z.string().max(256),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);

const opencodeAuthMethodSchema = z
  .object({
    index: z.number().int().nonnegative().max(64),
    type: z.enum(["oauth", "api"]),
    label: z.string().max(256),
    prompts: z.array(opencodeAuthPromptSchema).max(32),
  })
  .strict();

/** The credential type opencode stores. `wellknown` is listed, never created. */
const opencodeCredentialTypeSchema = z.enum(["api", "oauth", "wellknown"]);

/**
 * Where a provider's credential comes from.
 *
 * `connected` is NOT the same fact as "has an auth.json entry": opencode also
 * merges providers whose env var names are set, so a runtime env holding
 * `OPENROUTER_API_KEY` reports openrouter connected with an empty store. An
 * `env`-sourced provider is offered no file logout, because removing an entry
 * it never had would change nothing.
 */
const opencodeCredentialSourceSchema = z.enum(["file", "env", "both", "authContent", "none"]);

const opencodeProviderRowSchema = z
  .object({
    id: opencodeProviderIdSchema,
    name: z.string().max(256),
    connected: z.boolean(),
    credentialType: opencodeCredentialTypeSchema.nullable(),
    source: opencodeCredentialSourceSchema,
    // Variable NAMES only. The value is the credential.
    envVars: z.array(nonEmptyLabelSchema).max(32),
    methods: z.array(opencodeAuthMethodSchema).max(32),
  })
  .strict();
export type OpencodeProviderRow = z.infer<typeof opencodeProviderRowSchema>;

export const opencodeLoginSchema = z
  .object({
    provider: opencodeProviderIdSchema,
    mode: z.enum(["auto", "code"]),
    url: z.string().max(4096),
    instructions: z.string().max(4096).nullable(),
  })
  .strict();

export type OpencodeLogin = z.infer<typeof opencodeLoginSchema>;

export const opencodeAuthListResultSchema = z
  .object({
    status: z.literal("ok"),
    providers: z.array(opencodeProviderRowSchema).max(512),
    // Present only when `OPENCODE_AUTH_CONTENT` is set, which makes the whole
    // store read-only: the variable replaces it on read, so any write would
    // land in a file nobody reads.
    authContent: z
      .object({
        providers: z.array(opencodeProviderIdSchema).max(512),
        parseError: z.string().max(256).nullable(),
      })
      .strict()
      .nullable(),
    login: opencodeLoginSchema.nullable(),
  })
  .strict();

const opencodeModelsSummarySchema = z
  .object({
    // The whole post-change model list, which is what the control plane
    // writes into `runtimes.availableAdapters`. A count alone would leave the
    // stored catalog stale until the runtime's next handshake, so the picker
    // would not show the provider the user just connected.
    entries: z.array(modelEntrySchema).max(1024),
    count: z.number().int().nonnegative(),
    // True when the discovered list exceeded the per-adapter wire cap. The
    // provider that just changed is ordered first, so what was dropped
    // belongs to providers that were already connected.
    truncated: z.boolean(),
    dropped: z.number().int().nonnegative(),
  })
  .strict();

/** One registered opencode process that blocks a credential write. */
const opencodeWriterSchema = z
  .object({
    entryId: z.string().min(1).max(256),
    runtimeId: z.string().max(64),
    agentId: z.string().max(128),
    liveness: z.enum(["alive", "unverifiable", "dead"]),
  })
  .strict();
export type OpencodeWriter = z.infer<typeof opencodeWriterSchema>;

const blockedByOauthRefreshSchema = z
  .object({
    status: z.literal("blockedByOauthRefresh"),
    oauthProviders: z.array(opencodeProviderIdSchema).max(512),
    writers: z.array(opencodeWriterSchema).max(256),
    foreignProcesses: z.number().int().nonnegative(),
  })
  .strict();

const blockedByAuthContentSchema = z
  .object({
    status: z.literal("blockedByAuthContent"),
    providers: z.array(opencodeProviderIdSchema).max(512),
  })
  .strict();

const blockedByLoginSchema = z
  .object({
    status: z.literal("blockedByLogin"),
    holder: z
      .object({ provider: opencodeProviderIdSchema, mode: z.enum(["auto", "code"]) })
      .strict()
      .nullable(),
  })
  .strict();

const opencodeCredentialOkSchema = z
  .object({
    status: z.literal("ok"),
    provider: opencodeProviderIdSchema,
    credentialType: opencodeCredentialTypeSchema.nullable(),
    models: opencodeModelsSummarySchema,
  })
  .strict();

export const opencodeAuthMutationResultSchema = z.discriminatedUnion("status", [
  opencodeCredentialOkSchema,
  blockedByOauthRefreshSchema,
  blockedByAuthContentSchema,
  blockedByLoginSchema,
]);
export type OpencodeAuthMutationResult = z.infer<typeof opencodeAuthMutationResultSchema>;

export const opencodeAuthBeginOauthResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ok"),
      mode: z.enum(["auto", "code"]),
      url: z.string().max(4096),
      instructions: z.string().max(4096).nullable(),
    })
    .strict(),
  // An authorize URL carrying a loopback `redirect_uri` expects the provider
  // to call back on a port bound on the RUNTIME host, which the user's
  // browser cannot reach. Refused with the provider's headless method named,
  // when it has one.
  z
    .object({
      status: z.literal("loopbackUnsupported"),
      headlessMethod: z
        .object({ index: z.number().int().nonnegative().max(64), label: z.string().max(256) })
        .strict()
        .nullable(),
    })
    .strict(),
  blockedByOauthRefreshSchema,
  blockedByAuthContentSchema,
  blockedByLoginSchema,
]);

/**
 * Why a login ended without a credential. An allowlist, so no provider
 * response body can steer what the UI shows or what a rejected ack records.
 */
const opencodeOauthFailureSchema = z.enum([
  "authorize_failed",
  "callback_failed",
  "code_rejected",
  "provider_unreachable",
  "timed_out",
  "cancelled",
  "env_changed",
]);

export const opencodeAuthOauthProgressResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }).strict(),
  z.object({ status: z.literal("failed"), reason: opencodeOauthFailureSchema }).strict(),
  opencodeCredentialOkSchema,
  blockedByOauthRefreshSchema,
  blockedByAuthContentSchema,
  blockedByLoginSchema,
]);

/**
 * The models half of any successful credential result, for the one caller
 * that needs it without caring which op answered.
 *
 * Non-strict on purpose: it reads `models.entries` out of a result whose
 * other fields differ per op and have already been validated by that op's own
 * strict schema.
 */
export const opencodeModelCarrierSchema = z.object({
  status: z.literal("ok"),
  models: z.object({ entries: z.array(modelEntrySchema).max(1024) }),
});

export const opencodeAuthRefreshResultSchema = z
  .object({ status: z.literal("ok"), models: opencodeModelsSummarySchema })
  .strict();

export const opencodeAuthCancelResultSchema = z.object({ status: z.literal("ok") }).strict();

/**
 * `alive` means nothing was removed: the writer's process is verifiably
 * running, and hiding it from the next mutation is the one thing this op must
 * never do.
 */
export const opencodeAuthClearWriterResultSchema = z
  .object({ status: z.literal("ok"), outcome: z.enum(["cleared", "alive", "absent"]) })
  .strict();

/** Plain state string — used by `ActiveAgentSnapshot` and DB mapping. */
export const wireAgentStateSchema = z.enum([
  "starting",
  "idle",
  "working",
  "errored",
  "memory_update",
  "unknown",
]);

/** A single option inside an AskUserQuestion dialog. */
const wireQuestionOptionSchema = z
  .object({
    number: z.number().int().nonnegative(),
    label: z.string().min(1).max(1024),
    isFreeText: z.boolean().optional(),
    /** Current checkbox state for multi-select questions. */
    checked: z.boolean().optional(),
  })
  .strict();

/** One question tab inside an AskUserQuestion dialog. */
const wireUserQuestionSchema = z
  .object({
    title: z.string().min(1).max(1024),
    options: z.array(wireQuestionOptionSchema).min(1).max(100),
    /** True when the question accepts multiple selections (checkbox options). */
    multiSelect: z.boolean().optional(),
  })
  .strict();

export type WireUserQuestion = z.infer<typeof wireUserQuestionSchema>;

/** Wire representation of what the agent is doing while working. */
export const wireWorkingActivitySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tool_call"), detail: z.string().min(1).max(256) }).strict(),
  z.object({ type: z.literal("subagent"), detail: z.string().min(1).max(1024) }).strict(),
  z.object({ type: z.literal("mcp_tool_call"), detail: z.string().min(1).max(256) }).strict(),
  z
    .object({
      type: z.literal("asking_user"),
      detail: z.array(wireUserQuestionSchema).min(1).max(50),
    })
    .strict(),
  z.object({ type: z.literal("compacting") }).strict(),
  // Provider-side transient auto-retry (opencode `session.status type=retry`,
  // or Claude Code's `✻ API error · Retrying · attempt 7/10`). The agent is
  // still working, not terminally errored. The runtime's `WireWorkingActivity`
  // is adjacently tagged (`content = "detail"`), so the struct payload lands
  // under `detail`. `max` is the total attempt budget when the source reports
  // one (Claude's "7/10"); opencode omits it.
  z
    .object({
      type: z.literal("retrying"),
      detail: z
        .object({
          reason: z.string().min(1).max(256),
          attempt: z.number().int().nonnegative().max(1_000_000),
          max: z.number().int().positive().max(1_000_000).optional(),
        })
        .strict(),
    })
    .strict(),
  // First line of the message Claude is writing, scraped from its screen once
  // it settled: a status label for the turn, not chat content.
  z.object({ type: z.literal("responding"), detail: z.string().min(1).max(1024) }).strict(),
]);
export type WireWorkingActivity = z.infer<typeof wireWorkingActivitySchema>;

/** Discriminated state payload for `AgentStateChanged` signals. */
export const wireAgentStatePayloadSchema = z.discriminatedUnion("newState", [
  z.object({ newState: z.literal("starting") }).strict(),
  z.object({ newState: z.literal("idle") }).strict(),
  z
    .object({
      newState: z.literal("working"),
      activity: wireWorkingActivitySchema.optional(),
    })
    .strict(),
  z
    .object({
      newState: z.literal("errored"),
      /**
       * The closed kind vocabulary in `lib/agent-error-kind.ts` — but typed as a
       * bounded string, NOT a `z.enum`. This payload is `.strict()` and a parse
       * failure is logged and dropped, so rejecting an unrecognized error kind
       * would lose an errored transition. Every reader normalizes the bounded
       * wire token; an unrecognized token becomes `unknown`.
       */
      errorType: z.string().min(1).max(512),
      quotaResetTime: z.string().optional(),
      /**
       * Provider detail, carried beside the kind so nothing free-form has to
       * ride in `errorType` any more. Server-side only: both are persisted to
       * `agents.last_error_*` and read from the row, deliberately NOT mirrored
       * into `lib/ui-event-wire.ts` or the mapper in `server/ui/event-wire.ts`,
       * because the one surface that shows a cause reads the agent row.
       *
       * These bounds are far above the runtime's own caps (64 and 400 scalar
       * values) ON PURPOSE. Zod counts UTF-16 code units and Rust counts Unicode
       * scalars, so a payload of astral characters is up to twice as long here as
       * there; matching the numbers would make a legal runtime frame fail this
       * schema and be dropped. The gap is the safety margin — do not "tidy" it.
       * Storage width is enforced by truncation on ingestion, not by this bound.
       */
      providerCode: z.string().max(512).optional(),
      errorMessage: z.string().max(4096).optional(),
    })
    .strict(),
  z.object({ newState: z.literal("memory_update") }).strict(),
  z.object({ newState: z.literal("unknown") }).strict(),
]);

export const activeAgentDeliveryDispositionSchema = z
  .object({
    id: z.uuid(),
    disposition: z.enum(["started", "dropped"]),
  })
  .strict();

export const activeAgentSnapshotSchema = z
  .object({
    agentId: wireAgentIdSchema,
    executionGeneration: z.number().int().nonnegative().optional(),
    spawnIncarnationId: z.uuid().optional(),
    turnEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    state: wireAgentStateSchema,
    pid: z.number().int().nonnegative().max(2_147_483_647).nullable().optional(),
    worktreePath: z.string().min(1).max(MAX_PATH_LEN).nullable().optional(),
    pendingDeliveryIds: z.array(z.uuid()).max(10_000).optional(),
    deliveryDispositions: z.array(activeAgentDeliveryDispositionSchema).max(8).optional(),
    /**
     * The error an `errored` agent last published, with the same tokens and
     * bounds as the errored `AgentStateChanged` state, so reconnect
     * reconciliation sees a kind that changed while the socket was down.
     */
    errorType: z.string().min(1).max(512).optional(),
    quotaResetTime: z.string().optional(),
    providerCode: z.string().max(512).optional(),
    errorMessage: z.string().max(4096).optional(),
  })
  .strict();

const wireUsageWindowSchema = z
  .object({
    utilizationPct: z.number().int().min(0).max(100),
    resetsAt: wireIsoInstantSchema.optional(),
    windowDurationMins: z.number().int().positive().optional(),
  })
  .strict();

const wireTokenUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheReadInputTokens: z.number().int().nonnegative(),
    cacheCreationInputTokens: z.number().int().nonnegative(),
  })
  .strict();

const gitShaSchema = z.string().regex(/^[0-9a-f]{7,64}$/i, "expected hex commit/object id");

/**
 * Shape of `CommandAck.result` for a `WorktreeStatus` command.
 *
 * `gitBacked: false` is the whole answer for a repo-less agent (scratch
 * workspace): there is no git to ask, so no other field is present. Callers
 * treat it exactly like a failure to reach the runtime — nothing can be proven,
 * so nothing is enforced.
 *
 * `head` is nullable for an unborn branch (a worktree with no commit yet), and
 * `dirty` is false there because `git diff HEAD` has nothing to compare
 * against. `changedPaths` is capped by the runtime; `changedCount` is the real
 * total, so a nudge can say "12 files" while naming only the first few.
 */
/** `CheckoutReviewHead` ack: the commit the worktree is now detached at. */
export const checkoutReviewHeadResultSchema = z.object({ headSha: remoteHeadShaSchema }).strict();

export const worktreeStatusResultSchema = z
  .object({
    gitBacked: z.boolean(),
    head: gitShaSchema.nullable().optional(),
    branch: z.string().min(1).max(512).nullable().optional(),
    dirty: z.boolean().optional(),
    changedPaths: z.array(z.string().min(1).max(MAX_PATH_LEN)).max(1000).optional(),
    changedCount: z.number().int().nonnegative().optional(),
    /**
     * The assigned branch ref, the counterpart of `head`/`branch` above. Those
     * answer "what is this agent sitting on", which is what the commit-claim
     * gate asks; these answer "where does the branch it was given point",
     * which is what a Result freezes. Absent for an agent with no assigned
     * branch; a caller that needs them treats absence as unproven rather than
     * as agreement.
     */
    assignedBranch: z.string().min(1).max(512).nullable().optional(),
    assignedBranchHead: gitShaSchema.nullable().optional(),
    /**
     * Whether the assigned ref's tree differs from its fork point with the
     * command's `baseBranch`. Absent when no base was asked for, git could not
     * answer: absence proves nothing.
     */
    assignedBranchChangesBase: z.boolean().optional(),
    streamEpoch: runtimeStateStreamEpochSchema.optional(),
    stateSequenceHighWater: runtimeStateSequenceHighWaterSchema.optional(),
  })
  .strict();

export type WorktreeStatusResult = z.infer<typeof worktreeStatusResultSchema>;

export const gitMergeabilityResultSchema = z
  .object({
    headSha: gitShaSchema,
    baseSha: gitShaSchema,
    mergeable: z.boolean(),
  })
  .strict();

export const gitMergeLineageResultSchema = z
  .object({
    submittedSha: gitShaSchema,
    acceptedHeadSha: gitShaSchema,
    mergeCommitSha: gitShaSchema,
    parentShas: z.array(gitShaSchema).max(16),
    submittedIsAncestor: z.boolean(),
    acceptedIsAncestorOfMerge: z.boolean(),
    canonicalHeadSha: gitShaSchema.optional(),
    mergeIsOnCanonicalFirstParent: z.boolean().optional(),
  })
  .strict();

export type GitMergeLineageResult = z.infer<typeof gitMergeLineageResultSchema>;

/**
 * Shape of `CommandAck.result` for a `ListBranchCommits`.
 *
 * `resolvedHead` is the sha the runtime resolved `refs/heads/<branch>` to and
 * walked from. It is required: it is the fence that stops an older reply
 * landing after a newer one, and a runtime that omitted it would disable that
 * fence silently.
 *
 * `baseless` says the walk had no base ref to exclude and was bounded by the
 * artifacts instead, so the reply is a suffix of the branch rather than all of
 * it. The caller re-points and nothing else.
 */
export const listBranchCommitsResultSchema = z
  .object({
    resolvedHead: gitShaSchema,
    commits: z
      .array(
        z
          .object({
            sha: gitShaSchema,
            message: z.string().max(MAX_SHORT_TEXT),
            key: z.string().min(1).max(MAX_SHORT_TEXT),
          })
          .strict(),
      )
      .max(MAX_BRANCH_COMMITS),
    known: z
      .array(z.object({ sha: gitShaSchema, key: z.string().min(1).max(MAX_SHORT_TEXT) }).strict())
      .max(MAX_BRANCH_COMMITS),
    baseless: z.boolean(),
  })
  .strict();

export type ListBranchCommitsResult = z.infer<typeof listBranchCommitsResultSchema>;

const posixSignalNameSchema = z.string().min(1).max(32);

/** Host display telemetry reported by the runtime at handshake time. */
export const handshakeCapacitySchema = z
  .object({
    cpuCores: z.number().int().nonnegative().max(MAX_RUNTIME_CPU_CORES),
    totalRamBytes: z.number().nonnegative().max(MAX_RUNTIME_TOTAL_RAM_BYTES),
  })
  .strict();

// Ordering fields remain optional for historical events and synthesized diagnostics.
// signalEnvelopeSchema enforces transport identity on live frames.
const spawnFailedSignalSchema = z
  .object({
    type: z.literal("SpawnFailed"),
    failedRepoUrl: z.string().min(1).max(4096).optional(),
    streamEpoch: runtimeStateStreamEpochSchema.optional(),
    stateSequence: runtimeStateSequenceSchema.optional(),
    agentId: wireAgentIdSchema,
    executionGeneration: z.number().int().nonnegative().optional(),
    spawnIncarnationId: z.uuid().optional(),
    error: z.string().min(1).max(MAX_SHORT_TEXT),
    errorClass: runtimeErrorClassSchema.optional(),
  })
  .strict();

const runtimeFailureScopeId = utf8Text(1, 256);
const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const nilUuid = "00000000-0000-0000-0000-000000000000";
function isNonNilCanonicalUuid(id: string): boolean {
  return canonicalUuid.test(id) && id !== nilUuid;
}

const runtimeFailureOperationsByScope = {
  execution: [
    "linked_repo_checkout",
    "linked_repo_reconcile",
    "git_setup",
    "commit_monitor",
    "worktree_status",
    "snapshot_capture",
    "snapshot_upload",
    "docker_proxy",
  ],
  cleanup: ["clean_worktree", "git_setup"],
  command: ["prepare_repo", "usage_probe"],
  runtime: ["snapshot_capture", "snapshot_upload"],
} as const;

const runtimeOperationFailedSchema = z
  .strictObject({
    type: z.literal("RuntimeOperationFailed"),
    failureId: z.string(),
    operation: z.enum([
      ...runtimeFailureOperationsByScope.execution,
      "clean_worktree",
      ...runtimeFailureOperationsByScope.command,
    ]),
    scope: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("execution"),
        agentId: runtimeFailureScopeId,
        executionGeneration: z.number().int().nonnegative(),
        spawnIncarnationId: z.string().refine(isNonNilCanonicalUuid),
        commandId: runtimeFailureScopeId.optional(),
      }),
      z.strictObject({
        kind: z.literal("cleanup"),
        agentId: runtimeFailureScopeId,
        executionGeneration: z.number().int().nonnegative(),
        commandId: runtimeFailureScopeId,
      }),
      z.strictObject({ kind: z.literal("command"), commandId: runtimeFailureScopeId }),
      z.strictObject({ kind: z.literal("runtime") }),
    ]),
    cause: runtimeFailureCauseSchema,
    error: utf8Text(1, 2048),
  })
  .refine(
    ({ operation, scope }) =>
      runtimeFailureOperationsByScope[scope.kind].some((allowed) => allowed === operation),
    { path: ["scope"], message: "invalid scope for operation" },
  )
  .refine(
    ({ operation, cause }) =>
      operation !== "worktree_status" || cause === "timeout" || cause === "git_command_failed",
    { path: ["cause"], message: "invalid cause for WorktreeStatus failure" },
  )
  .refine(
    ({ operation, failureId }) => {
      if (isNonNilCanonicalUuid(failureId)) return true;
      if (operation !== "snapshot_capture" && operation !== "snapshot_upload") return false;
      const [prefix, jobId, stage, extra] = failureId.split(":");
      return (
        prefix === "snapshot" &&
        jobId !== undefined &&
        isNonNilCanonicalUuid(jobId) &&
        (stage === "capture" || stage === "upload") &&
        extra === undefined
      );
    },
    { path: ["failureId"], message: "expected a canonical failure UUID or snapshot episode id" },
  );

const runtimeSignalOptionsExceptSpawnFailed = [
  z
    .object({
      type: z.literal("SpawnProgress"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative(),
      spawnIncarnationId: z.uuid(),
      phase: z.enum(["cloning", "fetching", "launching"]),
      percent: z.number().int().min(0).max(100).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ExternalMcpCall"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative(),
      spawnIncarnationId: z.string().min(1),
      alias: mcpServerAliasSchema,
      integrationId: z.string().min(1).max(256),
      invocationId: z.uuid(),
      method: z.string(),
      tool: z.string().optional(),
      status: z.enum(["ok", "error"]),
      httpStatus: z.number().int().min(0).max(65535),
      latencyMs: z.number().int().nonnegative(),
      error: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("McpStdioExited"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative(),
      spawnIncarnationId: z.string().min(1),
      alias: mcpServerAliasSchema,
      integrationId: z.string().min(1).max(256),
      launchId: z.uuid(),
      command: z.enum(["npx", "uvx"]),
      package: z.string(),
      exitCode: z.number().int().nullable(),
      signal: z.number().int().nullable(),
      error: z
        .enum([
          "launcher not found",
          "spawn failed",
          "initialize timed out",
          "stdout message exceeded limit",
          "malformed stdout",
        ])
        .nullable(),
      stderrTail: z
        .string()
        .refine(
          (value) => Buffer.byteLength(value, "utf8") <= 4096,
          "stderrTail exceeds 4096 UTF-8 bytes",
        ),
    })
    .strict(),
  z
    .object({
      type: z.literal("McpCredentialsStale"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative(),
      spawnIncarnationId: z.string().min(1),
      alias: mcpServerAliasSchema,
      integrationId: z.string().min(1).max(256),
      credentialRevision: z.number().int().nonnegative(),
      reason: z.enum(["expiring", "unauthorized"]),
    })
    .strict(),
  z
    .object({
      type: z.literal("AdapterCatalogUpdated"),
      adapters: z.array(adapterEntrySchema).max(256),
    })
    .strict(),
  z
    .object({
      type: z.literal("Handshake"),
      store: runtimeStoreReportSchema,
      connectionId: z.uuid(),
      runtimeId: wireRuntimeIdSchema,
      admission: z.discriminatedUnion("kind", [
        z
          .object({
            kind: z.literal("local"),
            admissionToken: z.string().min(1).max(16_384),
            runtimePublicKey: publicKeySchema,
          })
          .strict(),
        z
          .object({
            kind: z.literal("trustee"),
            admissionToken: z.string().min(1).max(16_384),
            teePublicKey: kbsTrustAnchorSchema,
          })
          .strict(),
      ]),
      version: z.string().min(1).max(64),
      availableAdapters: z.array(adapterEntrySchema).max(256),
      capabilities: z.array(z.string().min(1).max(128)).max(64).optional(),
      capacity: handshakeCapacitySchema.optional(),
      /** One id per runtime process, identical across that process's reconnects. */
      instanceId: z.uuid().optional(),
      /** The session opened after terminal shutdown began; it never becomes ready. */
      draining: z.boolean().optional(),
    })
    .strict(),
  /** Terminal shutdown began on this live session; stop dispatching to it. */
  z.object({ type: z.literal("RuntimeDraining") }).strict(),
  z
    .object({
      type: z.literal("AgentSpawned"),
      checkedOutHeadSha: remoteHeadShaSchema.optional(),
      streamEpoch: runtimeStateStreamEpochSchema.optional(),
      stateSequence: runtimeStateSequenceSchema.optional(),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      turnEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      pid: z.number().int().nonnegative().max(2_147_483_647),
      worktreePath: z.string().min(1).max(MAX_PATH_LEN).nullable().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("PrePushHookStarted"),
      pushId: gitPushIdSchema,
      branch: z.string().min(1).max(4096),
      timeoutSecs: prePushHookTimeoutSecsSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("GitPushSshPermissionRequested"),
      pushId: gitPushIdSchema,
      permissionId: z.uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("GitPushCredentialRenewalRequested"),
      pushId: gitPushIdSchema,
      renewalId: z.uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("RepoFetchDue"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative(),
      spawnIncarnationId: z.uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("GitPushFinished"),
      pushId: gitPushIdSchema,
      branch: z.string().min(1).max(4096),
      attemptedHeadSha: pushAttemptShaSchema.optional(),
      headSha: z
        .string()
        .regex(/^[0-9a-f]{7,64}$/i)
        .optional(),
      error: z.string().min(1).max(MAX_GIT_PUSH_ERROR_CHARS).optional(),
      errorClass: gitPushErrorClassSchema.optional(),
      // The push was refused because its head conflicts with `mergeCheckBase`.
      mergeConflict: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("InputDeliveryDropped"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      deliveryAttemptIds: z.array(z.uuid()).min(1).max(10_000),
    })
    .strict(),
  z
    .object({
      type: z.literal("ForkContextCaptured"),
      agentId: wireAgentIdSchema,
      attemptId: z.uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ForkContextFailed"),
      agentId: wireAgentIdSchema,
      attemptId: z.uuid(),
      error: z.string().min(1).max(MAX_SHORT_TEXT),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentStateChanged"),
      streamEpoch: runtimeStateStreamEpochSchema.optional(),
      stateSequence: runtimeStateSequenceSchema.optional(),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      state: wireAgentStatePayloadSchema,
      spawnIncarnationId: z.uuid().optional(),
      turnEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      startedDeliveryId: z.uuid().optional(),
      rssBytes: agentResourceUsageSchema.shape.rssBytes.optional(),
      cpuPercent: agentResourceUsageSchema.shape.cpuPercent.unwrap().optional(),
      resourceRefresh: z.literal(true).optional(),
    })
    .strict()
    .superRefine((signal, ctx) => {
      if (signal.cpuPercent !== undefined && signal.rssBytes === undefined) {
        ctx.addIssue({ code: "custom", path: ["rssBytes"], message: "required with cpuPercent" });
      }
      if (!signal.resourceRefresh) return;
      for (const field of [
        "rssBytes",
        "executionGeneration",
        "spawnIncarnationId",
        "turnEpoch",
        "streamEpoch",
        "stateSequence",
      ] as const) {
        if (signal[field] === undefined)
          ctx.addIssue({ code: "custom", path: [field], message: "required for resourceRefresh" });
      }
      if (signal.startedDeliveryId !== undefined)
        ctx.addIssue({
          code: "custom",
          path: ["startedDeliveryId"],
          message: "not allowed for resourceRefresh",
        });
    }),
  z
    .object({
      type: z.literal("InputSent"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      turnEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      text: z.string().max(MAX_LONG_TEXT),
      timestamp: wireIsoInstantSchema,
      triggeringEventId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentExited"),
      streamEpoch: runtimeStateStreamEpochSchema.optional(),
      stateSequence: runtimeStateSequenceSchema.optional(),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      exitCode: z.number().int().nullable(),
      signal: posixSignalNameSchema.nullable(),
      exitReason: z.enum(["clean", "stopped", "error"]).optional().default("error"),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentInactivityObserved"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      lastActivity: wireIsoInstantSchema,
      /** The runtime's published state when it saw the silence; absent from older runtimes. */
      agentState: wireAgentStateSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ContextLength"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      turnEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      tokensUsed: z.number().nonnegative(),
      // Zero means the adapter has no window for this model. A frame carrying
      // only a compaction count arrives that way, and both readers of this
      // field already treat a zero as "window unknown".
      tokensMax: z.number().nonnegative(),
      compactions: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentMessage"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      turnEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      responseId: wireResponseIdSchema,
      text: z.string().max(MAX_LONG_TEXT),
      usage: wireTokenUsageSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("SubagentMessage"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      turnEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      subagentId: z.string().min(1).max(MAX_SHORT_TEXT),
      agentType: z.string().max(MAX_SHORT_TEXT),
      description: z.string().max(MAX_SHORT_TEXT),
      usage: wireTokenUsageSchema.optional(),
      prompt: z.string().max(MAX_LONG_TEXT).optional(),
      response: z.string().max(MAX_LONG_TEXT).optional(),
      tokenUsage: wireTokenUsageSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentResponseDelta"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      turnEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      responseId: wireResponseIdSchema,
      delta: z.string().max(MAX_LONG_TEXT),
    })
    .strict(),
  z
    .object({
      type: z.literal("WorktreeChanged"),
      streamEpoch: runtimeStateStreamEpochSchema.optional(),
      stateSequence: runtimeStateSequenceSchema.optional(),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      dirty: z.boolean(),
      changedFiles: z.array(manifestChangedFileSchema).max(50_000),
      /**
       * Where the branch this agent was ASSIGNED points, which is not what is
       * checked out. Repository Result invalidation reads this pair and
       * nothing else: a `git branch -f <assigned>` run from another branch
       * moves the deliverable and must be seen, while a detour checkout moves
       * nothing and must not be. Absent for a detached-HEAD worktree; the
       * control plane invalidates nothing off an absent pair.
       */
      assignedBranch: z.string().min(1).max(512).optional(),
      assignedBranchHead: gitShaSchema.optional(),
      uncommittedOnly: z.literal(true),
      summaryOnly: z.boolean().optional(),
      observedAt: wireIsoInstantSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("CommitDetected"),
      streamEpoch: runtimeStateStreamEpochSchema.optional(),
      stateSequence: runtimeStateSequenceSchema.optional(),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      sha: gitShaSchema,
      branch: z.string().min(1).max(512),
      message: z.string().max(MAX_SHORT_TEXT),
      changedFiles: z.array(manifestChangedFileSchema).max(50_000),
      /**
       * The commit's patch-id, which a rebase preserves. Optional because the
       * app deploys ahead of the runtime and this union is parsed strictly: a
       * required field would reject every frame from a runtime still in
       * flight, return no ack, and stall the one-frame-in-flight durable
       * outbox. A row inserted without it keys on its message instead.
       */
      patchId: z
        .string()
        .regex(/^[0-9a-f]{7,64}$/i)
        .optional(),
      observedAt: wireIsoInstantSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AuthRequired"),
      adapterType: runtimeAdapterTypeSchema,
      url: httpOrHttpsUrlSchema.nullable().optional(),
      needsCode: z.boolean(),
      code: z.string().min(1).max(64).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AuthComplete"),
      adapterType: runtimeAdapterTypeSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("AuthFailed"),
      adapterType: runtimeAdapterTypeSchema,
      error: z.string().min(1).max(MAX_SHORT_TEXT),
    })
    .strict(),
  z
    .object({
      type: z.literal("ActiveAgents"),
      connectionId: z.uuid(),
      streamEpoch: runtimeStateStreamEpochSchema.optional(),
      stateSequenceHighWater: runtimeStateSequenceHighWaterSchema.optional(),
      snapshotDigest: z.string().regex(/^[0-9a-f]{64}$/),
      agents: z.array(activeAgentSnapshotSchema).max(10_000),
    })
    .strict(),
  z
    .object({
      type: z.literal("SessionStarted"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      sessionId: z.string().min(1).max(256),
      // Optional in the shared payload type so stored v7 SessionStarted events
      // remain readable. Protocol-v8 envelopes require it below.
      resumable: z.boolean().optional(),
      replacesSessionId: z.string().min(1).max(256).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("SessionResumable"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      sessionId: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      type: z.literal("PtyOutput"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      data: z.string().max(16_000),
    })
    .strict(),
  z
    .object({
      type: z.literal("FeedbackRequested"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      turnEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      request: wireFeedbackRequestSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("TokenUsage"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      usage: wireTokenUsageSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("ClaudeUsageReport"),
      fiveHour: wireUsageWindowSchema.optional(),
      sevenDay: wireUsageWindowSchema.optional(),
      sevenDaySonnet: wireUsageWindowSchema.optional(),
      capturedAt: wireIsoInstantSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("CodexUsageReport"),
      primary: wireUsageWindowSchema.optional(),
      secondary: wireUsageWindowSchema.optional(),
      capturedAt: wireIsoInstantSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("DevServerStarted"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      devServerId: z.string().min(1).max(128),
      url: httpOrHttpsUrlSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("DevServerStopped"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      devServerId: z.string().min(1).max(128),
    })
    .strict(),
  z
    .object({
      type: z.literal("DevServerFailed"),
      phase: z.enum(["boot", "post_ready"]).optional(),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      devServerId: z.string().min(1).max(128),
      error: z.string().min(1).max(MAX_SHORT_TEXT),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentArtifactFailed"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      presentId: z.string().min(1).max(MAX_SHORT_TEXT),
      error: z.string().max(MAX_SHORT_TEXT),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentArtifact"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      filename: z.string().min(1).max(MAX_PATH_LEN),
      title: z.string().min(1).max(MAX_SHORT_TEXT),
      contents: z.string().min(1).max(MAX_ARTIFACT_CONTENTS_LEN),
      mimeType: z.string().min(1).max(256),
      // Echoes the PresentFile command correlation identity.
      presentId: z.string().min(1).max(MAX_SHORT_TEXT),
    })
    .strict(),
  z
    .object({
      type: z.literal("WireframePresented"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative(),
      spawnIncarnationId: z.uuid(),
      presentId: z.string().min(1).max(MAX_SHORT_TEXT),
      contents: z
        .string()
        .min(1)
        .max(1024 * 1024),
    })
    .strict(),
  z
    .object({
      type: z.literal("PlaywrightSessionsChanged"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      sessions: z
        .array(
          z
            .object({
              name: z.string().min(1).max(256),
              browser: z.string().min(1).max(64),
              startedAt: z.number().int().nonnegative(),
            })
            .strict(),
        )
        .max(100),
    })
    .strict(),
  z
    .object({
      type: z.literal("BranchStatus"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      branch: z.string().min(1).max(512),
      baseBranch: z.string().min(1).max(512),
      ahead: z.number().int().nonnegative(),
      behind: z.number().int().nonnegative(),
    })
    .strict(),
] as const;

const toolchainsInstallIdentity = {
  installRunId: z.ulid(),
  instanceId: z.uuid(),
};

const toolchainsInstallStartedSchema = z.strictObject({
  type: z.literal("ToolchainsInstallStarted"),
  ...toolchainsInstallIdentity,
});

const toolchainsInstallFinishedSchema = z.strictObject({
  type: z.literal("ToolchainsInstallFinished"),
  ...toolchainsInstallIdentity,
  outcome: z.enum(["ok", "failed", "timedOut"]),
  error: z
    .string()
    .min(1)
    .max(256)
    .refine((value) => Buffer.byteLength(value, "utf8") <= 256)
    .optional(),
  errorTail: toolchainsErrorTailSchema.optional(),
  waitedAgents: z
    .array(
      z.strictObject({
        agentId: wireAgentIdSchema,
        executionGeneration: z.number().int().nonnegative(),
        spawnIncarnationId: z.uuid(),
      }),
    )
    .max(4096),
});

export const runtimeSignalSchema = z.discriminatedUnion("type", [
  runtimeOperationFailedSchema,
  toolchainsInstallStartedSchema,
  toolchainsInstallFinishedSchema,
  ...runtimeSignalOptionsExceptSpawnFailed,
  spawnFailedSignalSchema,
]);

/**
 * Stored events retain the original heartbeat discriminator. A stored
 * SpawnFailed carries the control plane's `retryAt`, the instant its automatic
 * retry becomes due, when one was scheduled.
 */
export const historicalRuntimeSignalSchema = z.discriminatedUnion("type", [
  ...runtimeSignalOptionsExceptSpawnFailed,
  spawnFailedSignalSchema.extend({ retryAt: wireIsoInstantSchema.optional() }).strict(),
  z
    .object({
      type: z.literal("HeartbeatTimeout"),
      agentId: wireAgentIdSchema,
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      lastActivity: wireIsoInstantSchema,
    })
    .strict(),
]);
export type HistoricalRuntimeSignal = z.infer<typeof historicalRuntimeSignalSchema>;
export type RuntimeSignal = z.infer<typeof runtimeSignalSchema>;

/** Best-effort telemetry uses socket arrival order without durable receipts or ACKs. */
export function isEphemeralRuntimeTelemetrySignal(signal: Pick<RuntimeSignal, "type">): boolean {
  return (
    signal.type === "SpawnProgress" ||
    signal.type === "RepoFetchDue" ||
    signal.type === "AdapterCatalogUpdated" ||
    signal.type === "ContextLength" ||
    signal.type === "TokenUsage" ||
    signal.type === "AgentResponseDelta"
  );
}

/**
 * Exhaustive projection-stream registry.
 *
 * This intentionally classifies every wire signal rather than maintaining a
 * loose allow-list. Adding a protocol variant fails type-checking until its
 * ordering semantics are declared. Only signals which can mutate the durable
 * agent/task activity projection receive a stream sequence; durable transcript,
 * artifact and usage events remain signalId-only.
 */
export const RUNTIME_SIGNAL_PROJECTION_STREAM = {
  SpawnProgress: "signal_id_only",
  ExternalMcpCall: "signal_id_only",
  McpStdioExited: "signal_id_only",
  McpCredentialsStale: "signal_id_only",
  AdapterCatalogUpdated: "signal_id_only",
  Handshake: "session_snapshot",
  AgentSpawned: "ordered_state",
  SpawnFailed: "ordered_state",
  ForkContextCaptured: "signal_id_only",
  ForkContextFailed: "signal_id_only",
  AgentStateChanged: "ordered_state",
  InputDeliveryDropped: "signal_id_only",
  PrePushHookStarted: "signal_id_only",
  GitPushFinished: "signal_id_only",
  GitPushCredentialRenewalRequested: "signal_id_only",
  GitPushSshPermissionRequested: "signal_id_only",
  RepoFetchDue: "signal_id_only",
  InputSent: "signal_id_only",
  AgentExited: "ordered_state",
  AgentInactivityObserved: "signal_id_only",
  ContextLength: "signal_id_only",
  AgentMessage: "signal_id_only",
  SubagentMessage: "signal_id_only",
  AgentResponseDelta: "signal_id_only",
  WorktreeChanged: "compat_ordered_state",
  CommitDetected: "compat_ordered_state",
  AuthRequired: "signal_id_only",
  AuthComplete: "signal_id_only",
  AuthFailed: "signal_id_only",
  ActiveAgents: "session_snapshot",
  RuntimeDraining: "session_snapshot",
  SessionStarted: "signal_id_only",
  SessionResumable: "signal_id_only",
  PtyOutput: "signal_id_only",
  FeedbackRequested: "signal_id_only",
  TokenUsage: "signal_id_only",
  ClaudeUsageReport: "signal_id_only",
  CodexUsageReport: "signal_id_only",
  DevServerStarted: "signal_id_only",
  DevServerStopped: "signal_id_only",
  DevServerFailed: "signal_id_only",
  RuntimeOperationFailed: "signal_id_only",
  ToolchainsInstallStarted: "signal_id_only",
  ToolchainsInstallFinished: "signal_id_only",
  AgentArtifact: "signal_id_only",
  AgentArtifactFailed: "signal_id_only",
  WireframePresented: "signal_id_only",
  PlaywrightSessionsChanged: "signal_id_only",
  BranchStatus: "signal_id_only",
} as const satisfies Record<
  RuntimeSignal["type"],
  "ordered_state" | "compat_ordered_state" | "session_snapshot" | "signal_id_only"
>;

type ProjectionStateSignal = Extract<
  RuntimeSignal,
  {
    type: {
      [K in RuntimeSignal["type"]]: (typeof RUNTIME_SIGNAL_PROJECTION_STREAM)[K] extends
        | "ordered_state"
        | "compat_ordered_state"
        ? K
        : never;
    }[RuntimeSignal["type"]];
  }
>;

export type OrderedProjectionStateSignal = ProjectionStateSignal & {
  streamEpoch: RuntimeStateStreamEpoch;
  stateSequence: RuntimeStateSequence;
};

export function isOrderedProjectionStateSignal(
  signal: RuntimeSignal,
): signal is ProjectionStateSignal {
  const classification = RUNTIME_SIGNAL_PROJECTION_STREAM[signal.type];
  return classification === "ordered_state" || classification === "compat_ordered_state";
}

export function hasOrderedProjectionStateIdentity(
  signal: RuntimeSignal,
): signal is OrderedProjectionStateSignal {
  return (
    isOrderedProjectionStateSignal(signal) &&
    typeof signal.streamEpoch === "string" &&
    typeof signal.stateSequence === "number"
  );
}

export const RUNTIME_SIGNAL_EXECUTION_IDENTITY = {
  SpawnProgress: "process",
  ExternalMcpCall: "process",
  McpStdioExited: "process",
  McpCredentialsStale: "process",
  AdapterCatalogUpdated: "none",
  Handshake: "session",
  AgentSpawned: "process",
  SpawnFailed: "process",
  ForkContextCaptured: "none",
  ForkContextFailed: "none",
  AgentStateChanged: "turn",
  InputDeliveryDropped: "process",
  PrePushHookStarted: "none",
  GitPushFinished: "none",
  GitPushCredentialRenewalRequested: "none",
  GitPushSshPermissionRequested: "none",
  RepoFetchDue: "process",
  InputSent: "turn",
  AgentExited: "process",
  AgentInactivityObserved: "process",
  ContextLength: "turn",
  AgentMessage: "turn",
  SubagentMessage: "turn",
  AgentResponseDelta: "turn",
  WorktreeChanged: "process",
  CommitDetected: "process",
  AuthRequired: "none",
  AuthComplete: "none",
  AuthFailed: "none",
  ActiveAgents: "session",
  RuntimeDraining: "session",
  SessionStarted: "process",
  SessionResumable: "session_scoped",
  PtyOutput: "ephemeral",
  FeedbackRequested: "turn",
  TokenUsage: "process",
  ClaudeUsageReport: "none",
  CodexUsageReport: "none",
  DevServerStarted: "process",
  DevServerStopped: "process",
  DevServerFailed: "process",
  RuntimeOperationFailed: "none",
  ToolchainsInstallStarted: "none",
  ToolchainsInstallFinished: "none",
  AgentArtifact: "process",
  AgentArtifactFailed: "process",
  WireframePresented: "process",
  PlaywrightSessionsChanged: "process",
  BranchStatus: "process",
} as const satisfies Record<
  RuntimeSignal["type"],
  "none" | "process" | "turn" | "session" | "session_scoped" | "ephemeral"
>;

export const signalEnvelopeSchema = z
  .object({
    v: z.literal(RUNTIME_PROTOCOL_VERSION),
    kind: z.literal("signal"),
    signalId: z.uuid(),
    emittedAt: z.number().int().nonnegative().optional(),
    ordinal: z.number().int().nonnegative().optional(),
    signal: runtimeSignalSchema,
  })
  .strict()
  .superRefine((envelope, ctx) => {
    const signal = envelope.signal;
    const processIdentity = signal as RuntimeSignal & {
      executionGeneration?: number;
      spawnIncarnationId?: string;
    };
    const legacyGenerationZeroProcess =
      (RUNTIME_SIGNAL_EXECUTION_IDENTITY[signal.type] === "process" ||
        RUNTIME_SIGNAL_EXECUTION_IDENTITY[signal.type] === "turn" ||
        RUNTIME_SIGNAL_EXECUTION_IDENTITY[signal.type] === "session_scoped") &&
      (processIdentity.executionGeneration === undefined ||
        processIdentity.executionGeneration === 0) &&
      processIdentity.spawnIncarnationId === undefined;
    if (signal.type === "SessionStarted" && signal.resumable === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["signal", "resumable"],
        message: "required for SessionStarted",
      });
    }
    if (
      isOrderedProjectionStateSignal(signal) &&
      RUNTIME_SIGNAL_PROJECTION_STREAM[signal.type] !== "compat_ordered_state"
    ) {
      if (signal.streamEpoch === undefined && !legacyGenerationZeroProcess) {
        ctx.addIssue({ code: "custom", path: ["signal", "streamEpoch"], message: "required" });
      }
      if (signal.stateSequence === undefined && !legacyGenerationZeroProcess) {
        ctx.addIssue({ code: "custom", path: ["signal", "stateSequence"], message: "required" });
      }
    }
    if (signal.type === "ActiveAgents") {
      if (signal.streamEpoch === undefined) {
        ctx.addIssue({ code: "custom", path: ["signal", "streamEpoch"], message: "required" });
      }
      if (signal.stateSequenceHighWater === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["signal", "stateSequenceHighWater"],
          message: "required",
        });
      }
      signal.agents.forEach((agent, index) => {
        if (agent.executionGeneration === undefined && agent.spawnIncarnationId !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["signal", "agents", index, "executionGeneration"],
            message: "required for live process snapshot",
          });
        }
        if (
          agent.spawnIncarnationId === undefined &&
          agent.executionGeneration !== undefined &&
          agent.executionGeneration !== 0
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["signal", "agents", index, "spawnIncarnationId"],
            message: "required for live process snapshot",
          });
        }
      });
    }
    if (
      RUNTIME_SIGNAL_EXECUTION_IDENTITY[signal.type] === "process" ||
      RUNTIME_SIGNAL_EXECUTION_IDENTITY[signal.type] === "turn" ||
      RUNTIME_SIGNAL_EXECUTION_IDENTITY[signal.type] === "session_scoped"
    ) {
      const scoped = signal as RuntimeSignal & {
        executionGeneration?: number;
        spawnIncarnationId?: string;
      };
      if (scoped.executionGeneration === undefined && !legacyGenerationZeroProcess) {
        ctx.addIssue({
          code: "custom",
          path: ["signal", "executionGeneration"],
          message: "required for per-execution durable signal",
        });
      }
      if (scoped.spawnIncarnationId === undefined && !legacyGenerationZeroProcess) {
        ctx.addIssue({
          code: "custom",
          path: ["signal", "spawnIncarnationId"],
          message: "required for per-execution durable signal",
        });
      }
    }
    if (RUNTIME_SIGNAL_EXECUTION_IDENTITY[signal.type] === "turn" && !legacyGenerationZeroProcess) {
      const scoped = signal as RuntimeSignal & { turnEpoch?: number };
      if (scoped.turnEpoch === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["signal", "turnEpoch"],
          message: "required for per-turn durable signal",
        });
      }
    }
  });

export type SignalEnvelope = z.infer<typeof signalEnvelopeSchema>;

export const runtimeToControlPlaneMessageSchema = z.discriminatedUnion("kind", [
  admissionProofSchema,
  tokenRefreshSchema,
  commandAckSchema,
  signalEnvelopeSchema,
]);

export type RuntimeToControlPlaneMessage = z.infer<typeof runtimeToControlPlaneMessageSchema>;

export function parseInboundFromRuntime(raw: string): RuntimeToControlPlaneMessage {
  return runtimeToControlPlaneMessageSchema.parse(JSON.parse(raw));
}

/** Known types whose invalid frames are never released: they carry session, PTY or stream-order state, or no receipt at all. */
const UNRELEASABLE_INVALID_SIGNAL_TYPES = new Set<string>([
  "SpawnProgress",
  "Handshake",
  "PtyOutput",
  "RepoFetchDue",
  "AdapterCatalogUpdated",
  "ContextLength",
  "TokenUsage",
  "AgentResponseDelta",
]);

export interface InvalidRuntimeFrame {
  /** The declared signal type when it is a known wire type, else null. */
  signalType: RuntimeSignal["type"] | null;
  /** Schema issue paths and codes; never field values. */
  issues: string[];
  /** A durable envelope no resend can make valid, so it may be rejected and released. */
  releasable: {
    signalId: string;
    ordinal: number | undefined;
    signalType: RuntimeSignal["type"];
    agentId: string | null;
  } | null;
}

/** Describes a frame `parseInboundFromRuntime` refused from an admitted runtime. */
export function describeInvalidRuntimeFrame(raw: string, error: Error | null): InvalidRuntimeFrame {
  const issues =
    error instanceof z.ZodError
      ? error.issues.map((issue) => `${issue.path.map(String).join(".") || "(root)"}:${issue.code}`)
      : ["invalid_json"];
  let frame: JsonValue;
  try {
    frame = JSON.parse(raw) as JsonValue;
  } catch {
    return { signalType: null, issues, releasable: null };
  }
  const envelope = z
    .object({
      kind: z.literal("signal"),
      signalId: z.uuid(),
      ordinal: z.number().int().nonnegative().optional().catch(undefined),
      signal: z.object({
        type: z.string(),
        agentId: z.union([z.string(), z.number()]).optional().catch(undefined),
      }),
    })
    .safeParse(frame);
  if (!envelope.success) return { signalType: null, issues, releasable: null };
  const type = envelope.data.signal.type;
  if (!Object.hasOwn(RUNTIME_SIGNAL_PROJECTION_STREAM, type))
    return { signalType: null, issues, releasable: null };
  const signalType = type as RuntimeSignal["type"];
  const releasable =
    RUNTIME_SIGNAL_PROJECTION_STREAM[signalType] === "signal_id_only" &&
    !UNRELEASABLE_INVALID_SIGNAL_TYPES.has(signalType)
      ? {
          signalId: envelope.data.signalId,
          ordinal: envelope.data.ordinal,
          signalType,
          agentId:
            envelope.data.signal.agentId === undefined
              ? null
              : String(envelope.data.signal.agentId),
        }
      : null;
  return { signalType, issues, releasable };
}

export function serializeControlPlaneMessage(msg: ControlPlaneToRuntimeMessage): string {
  const validated = controlPlaneToRuntimeMessageSchema.parse(msg);
  return JSON.stringify(validated);
}

export function serializeSignalAck(msg: SignalAckMessage): string {
  return JSON.stringify(signalAckSchema.parse(msg));
}

export function serializeSignalReject(msg: SignalRejectMessage): string {
  return JSON.stringify(signalRejectSchema.parse(msg));
}
