import { safeGitPatVerificationAck } from "./git-pat-ack";
import { z } from "zod";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import {
  defineDispatchPolicy,
  sessionDispatchPolicy,
  type BeforeRuntimeDispatch,
  type RuntimeDispatchFence,
} from "./dispatch-policy";
import type { GitAuthScheme, ResolvedGitCredential } from "@/server/git/credentials";
import type {
  LegacyPark,
  VerifiedGitRepository,
  VerifiedRepositoryOwner,
} from "@/server/git/verified-repository-owner";
import type { CoverageFence } from "@/lib/connection-label";
import { runtimeEnvBinding, type SealedEnvelope } from "@/lib/sealed-secret";
import { requireSecretBinding } from "@/server/kbs/bindings";

import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import type { ResolvedHarnessSettings } from "@/lib/harness-settings";
import { getDb } from "@/server/db/client";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  isRuntimeConnected,
  sendCommandWithAck,
} from "@/server/runtime/connection";
import type {
  ArtifactTaskRefSource,
  CommandAckErrorCode,
  CommandAckMessage,
} from "@/server/runtime/protocol";
import {
  DIAL_OUT_OFF_PREFIX,
  MCP_STDIO_CAPABILITY,
  OPENCODE_AUTH_CAPABILITY,
  TOOLCHAINS_CAPABILITY,
  LIST_WORKTREES_MAX_PAGE_SIZE,
  PRUNE_BRANCHES_CAPABILITY,
  RETAINED_METADATA_CAPABILITY,
  SPAWN_CONTINUE_INPUT_CAPABILITY,
  pinnedPushCapability,
  providerOperationCapability,
  BRANCH_RULE_CREDENTIALS_CAPABILITY,
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
  type ControlPlaneToRuntimeMessage,
  type RuntimeAdapterType,
  type RuntimeCommandBody,
  type OpencodeAuthOp,
} from "@/server/runtime/protocol";
import { hasLivePtyViewerForAgent } from "@/server/ui/hub";
import { withSpan } from "@/server/tracing";
import { type SessionAuthority } from "@/server/runtime/session-authority";
import { newWireCommandId, type WireCommandId } from "@/server/runtime/command-id";

export class CommandAckRejectedError extends Error {
  public readonly commandId: string;
  public readonly ackError: string;
  public readonly errorCode?: CommandAckErrorCode;
  public readonly errorClass?: CommandAckMessage["errorClass"];
  constructor(
    commandId: string,
    error: string,
    errorCode?: CommandAckErrorCode,
    errorClass?: CommandAckMessage["errorClass"],
  ) {
    super(
      errorCode === "redaction_capacity_exceeded"
        ? "runtime redaction registry is full"
        : `Command rejected: ${error}`,
    );
    this.name = "CommandAckRejectedError";
    this.commandId = commandId;
    this.ackError =
      errorCode === "redaction_capacity_exceeded" ? "runtime redaction registry is full" : error;
    this.errorCode = errorCode;
    this.errorClass = errorClass;
  }
}

function commandEnvelope(
  command: RuntimeCommandBody,
  commandId: WireCommandId = newWireCommandId(),
): ControlPlaneToRuntimeMessage {
  return {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "command",
    commandId,
    command,
  };
}

export async function sendRuntimeCommand(
  runtimeId: string,
  command: RuntimeCommandBody,
  timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
  authority?: SessionAuthority,
  /** Persisted id for a durable logical command. Retries must reuse it. */
  commandId?: WireCommandId,
  /** Commit durable dispatch evidence immediately before the socket send. */
  beforeDispatch?: BeforeRuntimeDispatch,
  /** Hold authorization locks through the synchronous socket send boundary. */
  dispatchFence?: RuntimeDispatchFence,
  additionalRequiredCapability?: string,
  deadline?: number,
): Promise<CommandAckMessage> {
  assertRuntimeIoOutsideTransaction(command.type);
  const agentId = "agentId" in command ? command.agentId : undefined;
  return withSpan(
    "ws.runtime.command",
    {
      "runtime.id": runtimeId,
      "command.type": command.type,
      ...(agentId !== undefined && { "agent.id": String(agentId) }),
    },
    async () => {
      const envelope = commandEnvelope(command, commandId);
      // The connection serializes again for the socket it selects. Parsing here
      // as well puts the wire contract on the command path itself, so code that
      // reaches a faked connection still meets the real schema.
      controlPlaneToRuntimeMessageSchema.parse(envelope);
      const requiredCapabilities = [
        pinnedPushCapability(command),
        command.type === "ProviderOp" && command.resultFeatures?.includes("branch_rule_credentials")
          ? BRANCH_RULE_CREDENTIALS_CAPABILITY
          : undefined,
        command.type === "ProviderOp" ? providerOperationCapability(command.op) : undefined,
        command.type === "OpencodeAuth" ? OPENCODE_AUTH_CAPABILITY : undefined,
        command.type === "ConfigureToolchains" ? TOOLCHAINS_CAPABILITY : undefined,
        (command.type === "SpawnAgent" &&
          Object.values(command.mcpConfig.servers).some((server) => "transport" in server)) ||
        (command.type === "UpdateMcpServers" &&
          Object.values(command.servers).some((server) => "transport" in server))
          ? MCP_STDIO_CAPABILITY
          : undefined,
        command.type === "ListRetainedMetadata" || command.type === "ReconcileRetainedMetadata"
          ? RETAINED_METADATA_CAPABILITY
          : undefined,
        command.type === "PruneBranches" ? PRUNE_BRANCHES_CAPABILITY : undefined,
        command.type === "SpawnAgent" && command.continueInput !== undefined
          ? SPAWN_CONTINUE_INPUT_CAPABILITY
          : undefined,
        additionalRequiredCapability,
      ].filter((capability): capability is string => capability !== undefined);
      const effectiveDispatchFence =
        dispatchFence ??
        (authority ? sessionDispatchPolicy.fence({ db: getDb(), authority }, null) : undefined);
      const receivedAck = await sendCommandWithAck(
        runtimeId,
        envelope,
        timeoutMs,
        requiredCapabilities,
        authority,
        beforeDispatch,
        effectiveDispatchFence,
        ...(deadline === undefined ? [] : ([deadline] as const)),
      );
      const ack = safeGitPatVerificationAck(command, receivedAck);
      if (!ack.accepted) {
        throw new CommandAckRejectedError(
          envelope.commandId,
          ack.error ?? "unknown error",
          ack.errorCode,
          ack.errorClass,
        );
      }
      return ack;
    },
  );
}

export function authenticateCliCommand(
  adapterType: RuntimeAdapterType,
  credentials?: Record<string, SealedEnvelope>,
): RuntimeCommandBody {
  for (const [name, value] of Object.entries(credentials ?? {}))
    requireSecretBinding(value, {
      purpose: "cli-auth",
      target: adapterType,
      label: `credentials.${name}`,
    });
  return { type: "AuthenticateCLI", adapterType, credentials };
}

/** Dispatch sealed credentials and env to the runtime's opencode helper. */
export function opencodeAuthCommand(
  op: OpencodeAuthOp,
  sealedEnv: Record<string, SealedEnvelope>,
): RuntimeCommandBody {
  for (const [name, value] of Object.entries(sealedEnv))
    requireSecretBinding(value, runtimeEnvBinding(name));
  if (op.op === "SetApiKey") {
    requireSecretBinding(op.key, { purpose: "opencode-auth", target: op.provider, label: "key" });
    for (const [name, value] of Object.entries(op.metadata))
      requireSecretBinding(value, {
        purpose: "opencode-auth",
        target: op.provider,
        label: `metadata.${name}`,
      });
  } else if (op.op === "BeginOauth") {
    for (const [name, value] of Object.entries(op.inputs))
      requireSecretBinding(value, {
        purpose: "opencode-auth",
        target: op.provider,
        label: `inputs.${name}`,
      });
  } else if (op.op === "SubmitCode")
    requireSecretBinding(op.code, { purpose: "opencode-auth", target: op.provider, label: "code" });
  return { type: "OpencodeAuth", op, sealedEnv };
}

/**
 * Timeout for the two ops that may spawn the auth helper.
 *
 * A cold `opencode serve` takes about ten seconds to print its listen URL,
 * against a 30s default that also has to cover two HTTP round trips and a
 * locked read-modify-write. Every op can hit a cold helper, so they all get
 * this.
 */
export const OPENCODE_AUTH_TIMEOUT_MS = 60_000;

export interface GitConfigInput {
  assignedBranchOnly?: true;
  legacyPark?: LegacyPark;
  /** Required at wire dispatch; retained inputs may predate ownership evidence. */
  verifiedOwner?: VerifiedRepositoryOwner;
  repoUrl: string;
  gitToken?: SealedEnvelope | null;
  authScheme: GitAuthScheme | null;
  worktree:
    | { type: "Detached"; parentBranch: string }
    | {
        type: "Branch";
        parentBranch: string;
        branch: string;
        localStartPoint?: boolean;
        preserveExistingBranch?: boolean;
        expectedParentSha?: string;
        expectedRemoteHeadSha?: string;
        adoptRemoteHead?: true;
        adoptLocalExpectedSha?: string;
        refuseEviction?: true;
      };
  userName?: string;
  userEmail?: string;
  /**
   * Control plane only, never sent: the coverage revisions the credential was
   * issued under, re-checked by the spawn dispatch fence.
   */
  coverageFence?: CoverageFence | null;
  expiresAt?: Date | null;
  credentialProjectId?: string;
  remoteCredential?: import("@/server/git/remote-credentials").ExecutionFetchCredentialWitness;
}

/**
 * A read-only checkout to place inside a repo-less agent's scratch workspace.
 * `dirName` is the linked project's slug — the same string the initial prompt
 * uses to name the directory, which is why the control plane sends it instead
 * of letting the runtime derive one from the URL.
 */
export interface LinkedRepoInput {
  /** Required at wire dispatch; retained inputs may predate ownership evidence. */
  verifiedOwner?: VerifiedRepositoryOwner;
  dirName: string;
  repoUrl: string;
  gitToken?: SealedEnvelope | null;
  authScheme: GitAuthScheme | null;
  defaultBranch: string;
  /**
   * Control plane only, never sent: the coverage revisions the linked repo's
   * credential was issued under, re-checked by the spawn dispatch fence.
   */
  coverageFence?: CoverageFence | null;
  expiresAt?: Date | null;
  credentialProjectId?: string;
  remoteCredential?: import("@/server/git/remote-credentials").ExecutionFetchCredentialWitness;
}

export function spawnAgentCommand(opts: {
  agentId: string;
  /** Owning task; the runtime keys its delivery fairness by it. */
  taskId: string;
  executionGeneration?: number;
  adapterType: RuntimeAdapterType;
  config: {
    model: string;
    /** Optional reasoning-effort level. Omitted = no flag sent, adapter default wins. */
    effort?: string;
    extraArgs: string[];
    env: Record<string, string>;
    sealedEnv: Record<string, SealedEnvelope>;
    inactivityIdleSecs: number;
    autoCompactTokens: number;
    guardrailPolicy?: {
      commandPrefixes: readonly (readonly string[])[];
      commandLabels?: readonly { name: string; reason: string }[];
    };
    harnessSettings?: ResolvedHarnessSettings;
  };
  mcpConfig: Extract<RuntimeCommandBody, { type: "SpawnAgent" }>["mcpConfig"];
  gitConfig?: GitConfigInput | null;
  linkedRepos?: readonly LinkedRepoInput[];
  projectSlug: string;
  files: readonly { path: string; content: string }[];
  initialPrompt?: string;
  sessionId?: string;
  sessionResumePolicy?: "required" | "provisional";
  forkFrom?: {
    sessionId: string;
    agentId: string;
    attemptId: string;
    captureId?: string;
    reuseCapture?: boolean;
  };
  spawnIncarnationId?: string;
  /** First input of the resumed session; its transcript row already exists. */
  continueInput?: { text: string; triggeringEventId: string };
}): RuntimeCommandBody {
  return {
    type: "SpawnAgent",
    agentId: opts.agentId,
    taskId: opts.taskId,
    executionGeneration: opts.executionGeneration ?? 0,
    adapterType: opts.adapterType,
    config: {
      model: opts.config.model,
      effort: opts.config.effort,
      extraArgs: opts.config.extraArgs,
      env: opts.config.env,
      sealedEnv: opts.config.sealedEnv,
      inactivityIdleSecs: opts.config.inactivityIdleSecs,
      autoCompactTokens: opts.config.autoCompactTokens,
      guardrailPolicy: {
        commandPrefixes: (opts.config.guardrailPolicy?.commandPrefixes ?? []).map((prefix) => [
          ...prefix,
        ]),
        // Omitted when empty: absent and `[]` both mean "unlabelled".
        commandLabels: opts.config.guardrailPolicy?.commandLabels?.length
          ? opts.config.guardrailPolicy.commandLabels.map(({ name, reason }) => ({ name, reason }))
          : undefined,
      },
      harnessSettings: opts.config.harnessSettings,
    },
    mcpConfig: {
      mcpConfigRevision: opts.mcpConfig.mcpConfigRevision,
      servers: opts.mcpConfig.servers,
    },
    gitConfig: opts.gitConfig ? wireGitConfig(opts.gitConfig) : undefined,
    // Omitted when empty: the runtime decodes a missing array as an empty one
    // and still reconciles, so "no linked repos" and "field absent" mean the
    // same thing on the wire — which is what makes revoking the last link
    // clear the workspace instead of leaving it frozen.
    linkedRepos: opts.linkedRepos?.length ? opts.linkedRepos.map(wireLinkedRepo) : undefined,
    projectSlug: opts.projectSlug,
    files: opts.files.map((file) => ({ ...file })),
    initialPrompt: opts.initialPrompt,
    sessionId: opts.sessionId,
    sessionResumePolicy: opts.sessionResumePolicy ?? "required",
    forkFrom: opts.forkFrom,
    ...(opts.continueInput === undefined
      ? {}
      : {
          continueInput: {
            text: opts.continueInput.text,
            triggeringEventId: opts.continueInput.triggeringEventId,
          },
        }),
    spawnIncarnationId: opts.spawnIncarnationId ?? crypto.randomUUID(),
  };
}

function wireGitConfig(gitConfig: GitConfigInput) {
  if (!gitConfig.verifiedOwner) throw new Error("Spawn repository owner is missing");
  const wire = { ...gitConfig, verifiedOwner: gitConfig.verifiedOwner };
  delete wire.coverageFence;
  delete wire.expiresAt;
  delete wire.credentialProjectId;
  delete wire.remoteCredential;
  return wire;
}

function wireLinkedRepo(repo: LinkedRepoInput) {
  if (!repo.verifiedOwner) throw new Error("Linked repository owner is missing");
  const wire = { ...repo, verifiedOwner: repo.verifiedOwner };
  delete wire.coverageFence;
  delete wire.expiresAt;
  delete wire.credentialProjectId;
  delete wire.remoteCredential;
  return wire;
}

/** Which push a `GitPush` / `GitPushSsh` starts, and how long its pre-push hook may run. */
export interface GitPushStart {
  pushId: string;
  prePushHookTimeoutSecs: number;
  expectedRemoteHeadSha?: string;
  alreadyLandedProofSha?: string;
  /** Base branch the pushed head must merge into cleanly; omitted when absent. */
  mergeCheckBase?: string;
}

/**
 * Start a push of the coordinator branch. The ACK confirms the start; the
 * runtime reports the outcome with `GitPushFinished` for `pushId`.
 */
export function gitPushCommand(
  agentId: string,
  repoUrl: string,
  credential: ResolvedGitCredential,
  branch: string,
  start: GitPushStart &
    Pick<
      Extract<RuntimeCommandBody, { type: "GitPush" }>,
      "verifiedOwner" | "probeCredential" | "pinned"
    >,
): Extract<RuntimeCommandBody, { type: "GitPush" }> {
  const { mergeCheckBase, ...rest } = start;
  return {
    type: "GitPush",
    agentId,
    repoUrl,
    gitToken: credential.envelope,
    authScheme: credential.authScheme,
    credentialExpiresAt: credential.expiresAt?.toISOString() ?? null,
    branch,
    ...rest,
    ...(mergeCheckBase === undefined ? {} : { mergeCheckBase }),
  };
}

/**
 * Start a push of the coordinator branch over SSH with a user-supplied key.
 *
 * SECURITY: `sshPrivateKey` must NEVER be logged or persisted. The runtime
 * holds it in memory for the push job and drops it after.
 */
export function gitPushSshCommand(
  agentId: string,
  repoUrl: string,
  sshPrivateKey: SealedEnvelope,
  branch: string,
  start: Omit<GitPushStart, "mergeCheckBase"> &
    Pick<
      Extract<RuntimeCommandBody, { type: "GitPushSsh" }>,
      | "taskId"
      | "worktreePath"
      | "expectedExecutionGeneration"
      | "expectedSpawnIncarnationId"
      | "verifiedOwner"
    >,
): Extract<RuntimeCommandBody, { type: "GitPushSsh" }> {
  return { type: "GitPushSsh", agentId, repoUrl, sshPrivateKey, branch, ...start };
}

/**
 * Ask the runtime what one agent's worktree looks like right now: HEAD sha,
 * branch, and whether anything is uncommitted. Answered synchronously in the
 * ack `result` — parse it with `worktreeStatusResultSchema`.
 *
 * Send it with a short `timeoutMs`. Commands share one ordered FIFO per runtime,
 * so this probe can queue behind a slow one, and its only
 * caller (the commit-claim gate) sits in the middle of an MCP tool call that
 * must not stall.
 */
export function worktreeStatusCommand(
  agentId: string,
  identity?: ReturnType<typeof exactAgentCommandIdentity>,
  includeStreamBarrier?: boolean,
  baseBranch?: string,
): RuntimeCommandBody {
  return {
    type: "WorktreeStatus",
    agentId,
    ...identity,
    ...(includeStreamBarrier ? { includeStreamBarrier: true } : {}),
    ...(baseBranch ? { baseBranch } : {}),
  };
}

export function inspectGitMergeCommand(
  input: Omit<Extract<RuntimeCommandBody, { type: "InspectGitMerge" }>, "type">,
): Extract<RuntimeCommandBody, { type: "InspectGitMerge" }> {
  return { type: "InspectGitMerge", ...input };
}

/**
 * The commits `refs/heads/<branch>` carries that its base does not, oldest
 * first, each with the align key the reconcile matches on. Answered in the ack
 * `result` — parse it with `listBranchCommitsResultSchema`.
 *
 * `branch` is the branch the agent was ASSIGNED, never HEAD: HEAD can be a
 * detour checkout while the assigned branch sits where it was, and walking it
 * would retire the assigned branch's rows and insert foreign commits.
 *
 * `knownShas` are the shas we already hold artifacts for. Their keys come back
 * in `known`, which is what lets a row whose commit is unreachable but not yet
 * pruned still be recognised.
 */
export function listBranchCommitsCommand(
  input: Omit<Extract<RuntimeCommandBody, { type: "ListBranchCommits" }>, "type">,
): Extract<RuntimeCommandBody, { type: "ListBranchCommits" }> {
  return { type: "ListBranchCommits", ...input };
}

export function prepareRepoCommand(
  repoUrl: string,
  credential: ResolvedGitCredential,
  verifiedOwner: VerifiedRepositoryOwner,
): Extract<RuntimeCommandBody, { type: "PrepareRepo" }> {
  return {
    type: "PrepareRepo",
    repoUrl,
    verifiedOwner,
    gitToken: credential.envelope,
    authScheme: credential.authScheme,
  };
}

export function fetchRepoCommand(
  agentId: string,
  repository: VerifiedGitRepository,
  credential: Pick<ResolvedGitCredential, "envelope" | "authScheme">,
  branch?: string,
  deadlineMs?: number,
): Extract<RuntimeCommandBody, { type: "FetchRepo" }> {
  return {
    type: "FetchRepo",
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
    ...(branch === undefined ? {} : { branch }),
    agentId,
    ...repository,
    gitToken: credential.envelope,
    authScheme: credential.authScheme,
  };
}

export function stopAgentCommand(
  agentId: string,
  reason: string | undefined,
  keepWorktree: boolean | undefined,
  expectedExecutionGeneration: number,
  expectedSpawnIncarnationId: string,
): RuntimeCommandBody {
  return {
    type: "StopAgent",
    agentId,
    reason,
    keepWorktree,
    expectedExecutionGeneration,
    expectedSpawnIncarnationId,
  };
}

export function removeCheckoutCommand(agentId: number): RuntimeCommandBody {
  return { type: "RemoveCheckout", agentId };
}

export function removeAgentCommand(agentId: number): RuntimeCommandBody {
  return { type: "RemoveAgent", agentId };
}

export function listAgentIdsCommand(after: number | null): RuntimeCommandBody {
  return { type: "ListAgentIds", after };
}

/**
 * Remove an opaque runtime-reported path. A qualified request must include the
 * verified owner and effective endpoint together. The runtime verifies the
 * physical store and the workspace before deleting or pruning anything.
 */
export function removeWorktreeCommand(
  repository: { repoUrl: string; verifiedOwner: VerifiedRepositoryOwner } | undefined,
  worktreePath: string,
  expectedOwner: {
    agentId: string;
    executionGeneration: number;
    spawnIncarnationId: string | null;
  },
): RuntimeCommandBody {
  return {
    type: "RemoveWorktree",
    ...repository,
    worktreePath,
    expectedAgentId: expectedOwner.agentId,
    expectedExecutionGeneration: expectedOwner.executionGeneration,
    ...(expectedOwner.spawnIncarnationId === null
      ? {}
      : { expectedSpawnIncarnationId: expectedOwner.spawnIncarnationId }),
  };
}

/**
 * Run the project's cleanup command inside a worktree that is being KEPT.
 *
 * Not a delete: the tree, its git state and its dependencies survive; the point
 * is the build artifacts a finished agent left in it. Send it only for an agent
 * that is done with its directory — {@link agentWorkspaceIsRetired} — and only
 * through `cleanAgentWorkspace`, which owns the claim that keeps closure, the
 * stop paths and the sweeper from all running it at once.
 *
 * The runtime rejects a path whose leaf is not `expectedOwner.agentId`, a path
 * outside `<repos_dir>/worktrees/<bucket>/<agent>`, and an agent that is live or
 * spawning. Give the send a timeout comfortably past `timeoutSecs`: the runtime
 * kills the process group at its own clamp and still owes an ack.
 */
export function cleanWorktreeCommand(input: {
  worktreePath: string;
  command: string;
  expectedOwner: { agentId: string; executionGeneration: number };
  timeoutSecs: number;
}): RuntimeCommandBody {
  return {
    type: "CleanWorktree",
    worktreePath: input.worktreePath,
    command: input.command,
    expectedAgentId: input.expectedOwner.agentId,
    expectedExecutionGeneration: input.expectedOwner.executionGeneration,
    timeoutSecs: input.timeoutSecs,
  };
}

/**
 * Identity-free deletion reserved for the retention sweep after it has proven
 * there is no surviving agent row. Row-derived cleanup must use
 * {@link removeWorktreeCommand} with an exact owner snapshot.
 */
export function removeOrphanWorktreeCommand(worktreePath: string): RuntimeCommandBody {
  return { type: "RemoveWorktree", worktreePath };
}

export function listRetainedMetadataCommand(cursor?: string): RuntimeCommandBody {
  return {
    type: "ListRetainedMetadata",
    pageSize: 128,
    ...(cursor === undefined ? {} : { cursor }),
  };
}
export function reconcileRetainedMetadataCommand(
  entry: import("./protocol").RetainedEntry,
  scope: "workspace" | "agent" | "locator",
): RuntimeCommandBody {
  return { type: "ReconcileRetainedMetadata", entry, scope };
}

/**
 * Read-only enumeration of the worktree directories a runtime holds on disk.
 * Omit `repoUrl` to enumerate every repo — that is what the retention sweeper
 * does, because the orphans it exists to reclaim have no surviving `agents` row
 * to name a repo with. Parse the ack's `result` with `listWorktreesResultSchema`.
 *
 * Protocol v7 pages this result. The builder always emits `pageSize` and
 * defaults it to 512. Feed each opaque `nextCursor` back unchanged until the
 * runtime returns null; do not infer completion from a short page.
 *
 * `includeSizes` defaults to false and should stay that way for anything on a
 * default timeout: sizing recurses the whole tree, benchmarked at 155s against a
 * 30s `DEFAULT_COMMAND_TIMEOUT_MS`. Pass true only alongside a `timeoutMs`
 * override of ~300s on `sendRuntimeCommand`.
 */
export function listWorktreesCommand(
  opts: (
    | { repoUrl?: never; verifiedOwner?: never }
    | { repoUrl: string; verifiedOwner: VerifiedRepositoryOwner }
  ) & {
    includeSizes?: boolean;
    pageSize?: number;
    cursor?: string;
    checkPaths?: string[];
  } = {},
): RuntimeCommandBody {
  return {
    type: "ListWorktrees",
    ...(opts.repoUrl !== undefined && { repoUrl: opts.repoUrl, verifiedOwner: opts.verifiedOwner }),
    ...(opts.includeSizes !== undefined && { includeSizes: opts.includeSizes }),
    pageSize: opts.pageSize ?? LIST_WORKTREES_MAX_PAGE_SIZE,
    ...(opts.cursor !== undefined && { cursor: opts.cursor }),
    ...(opts.checkPaths !== undefined && { checkPaths: opts.checkPaths }),
  };
}

/**
 * ACK budget for `PruneBranches`. The runtime walks every bare clone it holds
 * and can take about two minutes on a host with thousands of stale branches.
 */
export const PRUNE_BRANCHES_ACK_TIMEOUT_MS = 150_000;

/**
 * Ask the runtime to delete the local branches of its bare clones that `repos`
 * does not name. `repos` is the KEEP set per repo URL, never a delete list: a
 * clone without an entry keeps nothing the runtime's own safety rules do not
 * protect. `sendRuntimeCommand` refuses to send it to a runtime without
 * `prune_branches_v1`. Parse the ack's `result` with `pruneBranchesResultSchema`.
 */
export function pruneBranchesCommand(
  repos: readonly { repoUrl: string; keepBranches: readonly string[] }[],
): RuntimeCommandBody {
  return {
    type: "PruneBranches",
    repos: repos.map((repo) => ({ repoUrl: repo.repoUrl, keepBranches: [...repo.keepBranches] })),
  };
}

/**
 * Retire the exact execution's persisted session and artifacts. The path is
 * an opaque hint; the runtime uses durable evidence, not a prospective cwd.
 */
export function purgeAgentSessionCommand(input: {
  agentId: string;
  taskId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  worktreePath?: string;
  repoUrl?: string | null;
  verifiedOwner?: VerifiedRepositoryOwner;
}): RuntimeCommandBody {
  return {
    type: "PurgeAgentSession",
    agentId: input.agentId,
    taskId: input.taskId,
    expectedExecutionGeneration: input.executionGeneration,
    expectedSpawnIncarnationId: input.spawnIncarnationId,
    ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
    ...(input.repoUrl ? { repoUrl: input.repoUrl } : {}),
    ...(input.verifiedOwner ? { verifiedOwner: input.verifiedOwner } : {}),
  };
}

export function sendInputCommand(
  agentId: string,
  text: string,
  triggeringEventId: string | null | undefined,
  exact: ExactAgentCommandIdentity,
  deliveryAttemptId?: string,
  reviewHeadSha?: string,
): RuntimeCommandBody {
  return {
    type: "SendInput",
    agentId,
    text,
    ...(triggeringEventId ? { triggeringEventId } : {}),
    ...(deliveryAttemptId ? { deliveryAttemptId } : {}),
    ...exact,
    ...(reviewHeadSha ? { reviewHeadSha } : {}),
  };
}

/**
 * Detach a live validator's own worktree at the Result commit it reviews.
 * Acked with `checkoutReviewHeadResultSchema` once HEAD is there; sent before
 * the assignment it gates is claimed for delivery.
 */
export function checkoutReviewHeadCommand(
  agentId: string,
  sha: string,
  exact: ExactAgentCommandIdentity,
): Extract<RuntimeCommandBody, { type: "CheckoutReviewHead" }> {
  return { type: "CheckoutReviewHead", agentId, sha, ...exact };
}

export function cancelQueuedInputCommand(
  agentId: string,
  deliveryAttemptId: string,
  spawnIncarnationId: string,
): RuntimeCommandBody {
  return { type: "CancelQueuedInput", agentId, deliveryAttemptId, spawnIncarnationId };
}

export function interruptAgentCommand(
  agentId: string,
  // Two independent fences travel together. `expectedExecutionGeneration`
  // rejects an interrupt aimed at a superseded execution incarnation of this
  // reused agent id; the optional incarnation/turn pair fences
  // the *turn* inside a live execution. Neither substitutes for the other, so
  // every interrupt path carries the generation.
  expectedExecutionGeneration: number,
  expected?: { spawnIncarnationId: string; turnEpoch: number },
): RuntimeCommandBody {
  return {
    type: "InterruptAgent",
    agentId,
    expectedExecutionGeneration,
    ...(expected
      ? {
          expectedSpawnIncarnationId: expected.spawnIncarnationId,
          expectedTurnEpoch: expected.turnEpoch,
        }
      : {}),
  };
}

export function compactAgentCommand(
  agentId: string,
  expectedExecutionGeneration: number,
): RuntimeCommandBody {
  return { type: "CompactAgent", agentId, expectedExecutionGeneration };
}

export interface ExactAgentCommandIdentity {
  expectedExecutionGeneration: number;
  expectedSpawnIncarnationId: string;
}

export function exactAgentCommandIdentity(
  expectedExecutionGeneration: number,
  expectedSpawnIncarnationId: string | null | undefined,
): ExactAgentCommandIdentity {
  if (!expectedSpawnIncarnationId) throw new Error("agent execution incarnation is unavailable");
  return { expectedExecutionGeneration, expectedSpawnIncarnationId };
}

export function ptyInputCommand(
  agentId: string,
  data: string,
  exact: ExactAgentCommandIdentity,
): RuntimeCommandBody {
  return { type: "PtyInput", agentId, data, ...exact };
}

export function ptyResizeCommand(
  agentId: string,
  rows: number,
  cols: number,
  exact: ExactAgentCommandIdentity,
): RuntimeCommandBody {
  return { type: "PtyResize", agentId, rows, cols, ...exact };
}

/** Thrown out of the dispatch fence when a viewer turned up after all. */
class PtyViewerAttachedError extends Error {
  override readonly name = "PtyViewerAttachedError";
}
registerRuntimePolicyError("PtyViewerAttachedError", PtyViewerAttachedError.prototype);
const ptyOrphanPolicy = defineDispatchPolicy(
  "pty-orphan",
  z.object({ agentId: z.string() }),
  (_context, { agentId }, dispatch) => {
    if (hasLivePtyViewerForAgent(agentId)) throw new PtyViewerAttachedError();
    dispatch?.();
    return Promise.resolve();
  },
);

/**
 * Tell a runtime that nobody is watching an agent's PTY: drop every stream id
 * it holds for that agent, and put the terminal back on its spawn geometry.
 *
 * Detach has two obligations, the remote `PtyStreamStop` and the local
 * compare-and-delete, and `/ws/ui` performs the local one in `finally` whether
 * or not the remote one was delivered. An undelivered stop therefore leaves the
 * runtime holding a stream id the control plane can no longer name: it keeps
 * base64-encoding and shipping `PtyOutput` for the rest of the agent's life,
 * into a registry the entry was already deleted from. It also never
 * restores the geometry, so a reattached agent can stay at 46 columns
 * where Claude hard-breaks long tokens and delivery could not be proven.
 *
 * The socket owner checks local viewers and acknowledged remote reservations.
 * It checks at three moments: on a
 * reconnect snapshot, when a pending stream start ends without a registration,
 * and when a stop is refused by a connected runtime.
 *
 * Best-effort by construction. The runtime drops a resize to the geometry it
 * already has, so a heal that was not needed costs the agent nothing.
 */
export async function dropOrphanPtyViewers(target: {
  agentId: string;
  runtimeId: string;
  executionGeneration: number;
  spawnIncarnationId: string;
}): Promise<void> {
  const { agentId, runtimeId } = target;
  if (hasLivePtyViewerForAgent(agentId)) return;
  // Nothing can be delivered over a socket that is gone, and the reported
  // failure is precisely a browser closing during an outage. Every closing tab
  // would otherwise log a warning for a send that was never going to happen;
  // the runtime's reconnect snapshot is what heals that case.
  if (!isRuntimeConnected(runtimeId)) return;
  const exact = {
    expectedExecutionGeneration: target.executionGeneration,
    expectedSpawnIncarnationId: target.spawnIncarnationId,
  };
  const command = ptyStreamStopAllCommand(agentId, exact);
  try {
    await sendRuntimeCommand(
      runtimeId,
      command,
      DEFAULT_COMMAND_TIMEOUT_MS,
      undefined,
      undefined,
      undefined,
      // Re-checked beside the send, which is synchronous: a viewer that
      // reserved its start before this point wins, and one that reserves after
      // it dispatches its own start behind this command on the same socket.
      Object.assign(
        (dispatch: () => void) => {
          if (hasLivePtyViewerForAgent(agentId)) throw new PtyViewerAttachedError();
          dispatch();
          return Promise.resolve();
        },
        { policy: ptyOrphanPolicy.descriptor({ agentId }) },
      ),
    );
  } catch (err) {
    if (err instanceof PtyViewerAttachedError) return;
    console.warn(
      `[pty-detach] Could not drop orphan PTY viewers for agent ${agentId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

export function ptyStreamStartCommand(
  agentId: string,
  streamId: string,
  exact: ExactAgentCommandIdentity,
): RuntimeCommandBody {
  return { type: "PtyStreamStart", agentId, streamId, ...exact };
}

export function ptyStreamStopCommand(
  agentId: string,
  streamId: string,
  exact: ExactAgentCommandIdentity,
): RuntimeCommandBody {
  return { type: "PtyStreamStop", agentId, streamId, ...exact };
}

export function ptyStreamStopAllCommand(
  agentId: string,
  exact: ExactAgentCommandIdentity,
): RuntimeCommandBody {
  return { type: "PtyStreamStopAll", agentId, ...exact };
}

export function provideAnswersCommand(
  agentId: string,
  answers: (
    | { type: "selectOption"; option: number }
    | { type: "selectOptions"; options: number[] }
    | { type: "freeText"; text: string }
  )[],
  exact: ExactAgentCommandIdentity,
): RuntimeCommandBody {
  return { type: "ProvideAnswers", agentId, answers, ...exact };
}

export function provideFeedbackCommand(
  agentId: string,
  option: string,
  exact: ExactAgentCommandIdentity,
): RuntimeCommandBody {
  return { type: "ProvideFeedback", agentId, option, ...exact };
}

export function attachUploadsCommand(opts: {
  agentId: string;
  projectSlug: string;
  taskNumber: number;
  files: { uploadId: string; filename: string; url: string; sizeBytes: number }[];
  expectedExecutionGeneration: number;
  expectedSpawnIncarnationId: string;
}): RuntimeCommandBody {
  return { type: "AttachUploads", ...opts };
}

export function writeAgentFilesCommand(opts: {
  agentId: string;
  projectSlug: string;
  expectedExecutionGeneration: number;
  expectedSpawnIncarnationId: string;
  files: { relativePath: string; content: string }[];
}): RuntimeCommandBody {
  return { type: "WriteAgentFiles", ...opts };
}

export function attachTaskRefCommand(opts: {
  agentId: string;
  agentWireName: string;
  taskId: string;
  source: ArtifactTaskRefSource;
  url: string;
  sizeBytes: number;
  expectedExecutionGeneration: number;
  expectedSpawnIncarnationId: string;
}): RuntimeCommandBody {
  return { type: "AttachTaskRef", ...opts };
}

export function queryClaudeUsageCommand(cwd: string): RuntimeCommandBody {
  return { type: "QueryClaudeUsage", cwd };
}

export function runDevServerCommand(
  agentId: string,
  devServerId: string,
  command: string,
  cwd: string,
  expected: { executionGeneration: number; spawnIncarnationId: string },
): RuntimeCommandBody {
  return {
    type: "RunDevServer",
    agentId,
    devServerId,
    command: DIAL_OUT_OFF_PREFIX + command,
    cwd,
    expectedExecutionGeneration: expected.executionGeneration,
    expectedSpawnIncarnationId: expected.spawnIncarnationId,
  };
}

export function stopDevServerCommand(
  agentId: string,
  expected: {
    devServerId: string;
    executionGeneration: number;
    spawnIncarnationId: string;
  },
): RuntimeCommandBody {
  return {
    type: "StopDevServer",
    agentId,
    expectedDevServerId: expected.devServerId,
    expectedExecutionGeneration: expected.executionGeneration,
    expectedSpawnIncarnationId: expected.spawnIncarnationId,
  };
}

export function presentFileCommand(
  agentId: string,
  path: string,
  title: string,
  presentId: string,
  expected: {
    executionGeneration: number;
    spawnIncarnationId: string;
    uploadUrl: string;
    maxBytes: number;
  },
): RuntimeCommandBody {
  return {
    type: "PresentFile",
    agentId,
    path,
    title,
    presentId,
    uploadUrl: expected.uploadUrl,
    maxBytes: expected.maxBytes,
    expectedExecutionGeneration: expected.executionGeneration,
    expectedSpawnIncarnationId: expected.spawnIncarnationId,
  };
}

export function presentWireframeCommand(
  agentId: string,
  path: string,
  presentId: string,
  expected: {
    executionGeneration: number;
    spawnIncarnationId: string;
  },
): RuntimeCommandBody {
  return {
    type: "PresentWireframe",
    agentId,
    path,
    presentId,
    expectedExecutionGeneration: expected.executionGeneration,
    expectedSpawnIncarnationId: expected.spawnIncarnationId,
  };
}

export function attachWireframeBundleCommand(opts: {
  agentId: string;
  taskId: string;
  ref: string;
  jsonUrl: string;
  pngUrl: string;
  jsonSha256: string;
  jsonSizeBytes: number;
  pngMaxBytes: number;
  expectedExecutionGeneration: number;
  expectedSpawnIncarnationId: string;
}): RuntimeCommandBody {
  return { type: "AttachWireframeBundle", ...opts };
}

/**
 * Ask a runtime to assemble one agent's full session archive and stream it back
 * over HTTP.
 *
 * Fire-and-forget: the ack only says the runtime accepted the job. Completion
 * arrives as a `POST` to `uploadUrl`, which resolves the waiter. Bytes never
 * cross the WS — `AgentArtifact.contents` caps at ~1.5 MB raw and real
 * transcripts run to tens of megabytes.
 */
export function exportAgentSessionCommand(args: {
  agentId: string;
  adapter: RuntimeAdapterType;
  sessionId: string | null;
  repoUrl: string | null;
  verifiedOwner?: VerifiedRepositoryOwner;
  worktreePath?: string;
  exportId: string;
  eventsUrl: string;
  uploadUrl: string;
  manifest: string;
}): RuntimeCommandBody {
  return { type: "ExportAgentSession", ...args };
}

export function startPreviewTunnelCommand(
  agentId: string,
  tunnelId: string,
  token: string,
  service: "dev-server" | "playwright" = "dev-server",
): RuntimeCommandBody {
  return { type: "StartPreviewTunnel", agentId, tunnelId, token, service };
}

export function stopPreviewTunnelCommand(
  agentId: string,
  tunnelId: string,
  service: "dev-server" | "playwright" = "dev-server",
  expectedExecutionGeneration?: number,
): RuntimeCommandBody {
  return { type: "StopPreviewTunnel", agentId, tunnelId, service, expectedExecutionGeneration };
}
