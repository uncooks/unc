import { withUnsentDispatchContentionRetry } from "@/server/task-state/effects/lock-contention";
import { dispatchPolicySchema } from "@/server/runtime/dispatch-policy-schema";
import { runtimeUnavailableMessage } from "@/server/runtime/presence";
import { z } from "zod";
import {
  defineDispatchPolicy,
  executeDispatchPolicy,
  type RuntimeOwnerCheck,
} from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import {
  UserCredentialChangedError,
  assertUserCredentialFence,
} from "@/server/git/user-credential-fence";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import {
  lockRemoteCoverage,
  finishRemoteFence,
  remoteAnchorSchema,
  type RemoteAnchor,
} from "@/server/git/remote-connection";
import { assertCoverageFence } from "@/server/git/connection";

import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { acquireRowLocks } from "@/server/db/row-lock-busy";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import type { WireCommandId } from "@/server/runtime/command-id";
import type {
  CoverageFence,
  GitCredentialPrincipal,
  UserCredentialFence,
} from "@/lib/connection-label";

import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, projects, tasks } from "@/server/db/schema";
import {
  executionGitRepository,
  sameVerifiedGitRepository,
  verifiedGitRepositorySchema,
} from "@/server/git/verified-repository-owner";
import { effectiveGitRepoUrl } from "@/server/git/repo-url";
import { ProjectRepositoryMismatchError } from "@/server/git/errors";
import { projectRepoSelection } from "./repo";
import {
  authorityForRuntime,
  CommandAckLostError,
  CommandNotDispatchedError,
  CommandPayloadTooLargeError,
  isRuntimeConnected,
} from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import {
  SessionSupersededError,
  type AppDbOrTx,
  type SessionAuthority,
} from "@/server/runtime/session-authority";
import { isRuntimeReachableByProject, lockRuntimeReachabilityForProject } from "./runtime-pinning";

type RepoTaskOwner = Pick<typeof tasks.$inferSelect, "id" | "projectId" | "runtimeId">;
type RepoAgentOwner = Pick<typeof agents.$inferSelect, "id" | "taskId" | "runtimeId">;

export interface RepoRuntimeTarget {
  taskId: string;
  projectId: string;
  runtimeId: string;
  /** The pin captured at resolution. A newly installed pin requires resolution again. */
  taskRuntimeId: string | null;
  /** Only needed when the task has no pin and the agent supplies the retained host. */
  fallbackAgentId: number | null;
  authority: SessionAuthority;
}

export type RepoRuntimeResolution =
  | { outcome: "available"; target: RepoRuntimeTarget }
  | { outcome: "unavailable" | "unreachable"; reason: string };

export class RepoRuntimeTargetError extends Error {
  constructor(
    readonly outcome: "unavailable" | "unreachable",
    reason: string,
    options?: ErrorOptions,
  ) {
    super(reason, options);
    this.name = "RepoRuntimeTargetError";
  }
}

/** Repo refs stay on the pinned host even while its agent process is stopped. */
export async function resolveRepoRuntimeTarget(
  db: AppDbOrTx,
  task: RepoTaskOwner,
  agent: RepoAgentOwner | null = null,
): Promise<RepoRuntimeResolution> {
  if (task.runtimeId === null && agent !== null && agent.taskId !== task.id) {
    return { outcome: "unreachable", reason: "Repository agent belongs to another task" };
  }
  const runtimeId = task.runtimeId ?? agent?.runtimeId;
  if (!runtimeId) {
    return { outcome: "unavailable", reason: "Repository runtime is unavailable" };
  }
  if (!(await isRuntimeReachableByProject(db, runtimeId, task.projectId))) {
    return { outcome: "unreachable", reason: "Repository runtime is unreachable by the project" };
  }
  const authority = authorityForRuntime(runtimeId);
  if (!isRuntimeConnected(runtimeId) || authority === null) {
    return {
      outcome: "unavailable",
      reason: await runtimeUnavailableMessage(db, runtimeId, "Repository runtime is disconnected"),
    };
  }
  return {
    outcome: "available",
    target: {
      taskId: task.id,
      projectId: task.projectId,
      runtimeId,
      taskRuntimeId: task.runtimeId,
      fallbackAgentId: task.runtimeId === null ? (agent?.id ?? null) : null,
      authority,
    },
  };
}

type RepoRuntimeCommand = Extract<
  RuntimeCommandBody,
  {
    type:
      | "FetchRepo"
      | "RefreshWorktree"
      | "InspectGitMerge"
      | "InspectGitMergeability"
      | "ListBranchCommits"
      | "GitPush"
      | "GitPushSsh"
      | "RenewGitPushCredential"
      | "RefuseGitPushCredentialRenewal"
      | "GetGitPushStatus"
      | "SetGitPushSshPermission";
  }
>;

const repoAccessSchema = verifiedGitRepositorySchema.safeExtend({ agentId: z.string() });
type RepoAccess = z.infer<typeof repoAccessSchema>;

function commandRepositoryAccess(command: RepoRuntimeCommand): RepoAccess | undefined {
  switch (command.type) {
    case "FetchRepo":
    case "RefreshWorktree":
    case "InspectGitMerge":
    case "InspectGitMergeability":
    case "ListBranchCommits":
      return {
        repoUrl: command.repoUrl,
        verifiedOwner: command.verifiedOwner,
        agentId: command.agentId,
      };
    default:
      return undefined;
  }
}

async function assertRepositoryAccess(
  tx: AppDbOrTx,
  target: Omit<RepoRuntimeTarget, "authority">,
  access: RepoAccess,
) {
  // The host project is already share-locked by the dispatch fence.
  const [project] = await tx
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, target.projectId))
    .limit(1);
  if (
    !project?.repoUrl ||
    project.gitProvider !== access.verifiedOwner.provider ||
    (project.effectiveForgeRepoId !== null &&
      project.effectiveForgeRepoId !== access.verifiedOwner.repositoryId) ||
    effectiveGitRepoUrl(project.repoUrl) !== access.repoUrl
  )
    throw new ProjectRepositoryMismatchError();
  if (access.agentId === "repository") return;
  const agentPredicate = and(
    eq(agents.id, Number(access.agentId)),
    eq(agents.taskId, target.taskId),
  );
  const [agent] = await acquireRowLocks(tx, {
    site: "repository execution binding",
    ids: [access.agentId],
    lock: (db) =>
      db
        .select({
          executionRepo: agents.executionRepo,
        })
        .from(agents)
        .where(agentPredicate)
        .for("share", { skipLocked: true })
        .limit(1),
    idOf: () => access.agentId,
    existing: async (_, db) =>
      (await db.select({ id: agents.id }).from(agents).where(agentPredicate)).map((row) =>
        String(row.id),
      ),
  });
  const snapshot = agent?.executionRepo ?? null;
  const repository = executionGitRepository(snapshot);
  if (
    snapshot?.projectId !== target.projectId ||
    !repository ||
    !sameVerifiedGitRepository(access, repository)
  )
    throw new ProjectRepositoryMismatchError();
}

export interface RepoRuntimeDispatchOptions {
  pushAnchor?: RemoteAnchor;
  timeoutMs?: number;
  commandId?: WireCommandId;
  beforeDispatch?: () => Promise<void>;
  /** Caller-owned lease and domain checks run before the synchronous socket send. */
  lockOwners?: RuntimeOwnerCheck;
  /** Skip the in-request retry when the durable owner can re-arm a certified-unsent send. */
  nonWaiting?: true;
  /**
   * Coverage revisions of the credential inside `command`. Checked first in the
   * dispatch transaction, before any project lock. Null skips (PAT, legacy row).
   */
  coverageFence?: CoverageFence | null;
  userCredential?: { principal: GitCredentialPrincipal | null; fence: UserCredentialFence | null };
}

/** Authorization and pin locks cover the socket send, then release before the ACK wait. */
export async function sendRepoRuntimeCommand(
  db: AppDb,
  target: RepoRuntimeTarget,
  command: RepoRuntimeCommand,
  options: RepoRuntimeDispatchOptions = {},
) {
  if (
    Boolean(options.pushAnchor) !==
    Boolean(
      (command.type === "GitPush" || command.type === "RenewGitPushCredential") && command.pinned,
    )
  )
    throw new CoverageChangedError();
  const repositoryAccess = commandRepositoryAccess(command);
  const sshPolicyFence =
    command.type === "GitPushSsh" || command.type === "SetGitPushSshPermission" ? true : undefined;
  const nonWaiting = sshPolicyFence ?? options.nonWaiting;
  try {
    return await sendRuntimeCommand(
      target.runtimeId,
      command,
      options.timeoutMs,
      target.authority,
      options.commandId,
      options.beforeDispatch,
      Object.assign(
        (dispatch: () => void) =>
          runRepoRuntimeDispatchFence(
            db,
            target.authority,
            target,
            options.coverageFence,
            options.userCredential,
            options.lockOwners,
            repositoryAccess,
            dispatch,
            nonWaiting,
            sshPolicyFence,
            options.pushAnchor,
          ),
        {
          policy:
            options.lockOwners === undefined || options.lockOwners.policy !== undefined
              ? repoDispatchPolicy.descriptor({
                  target,
                  coverageFence: options.coverageFence,
                  userCredential: options.userCredential,
                  owners: options.lockOwners?.policy,
                  repositoryAccess,
                  nonWaiting,
                  sshPolicyFence,
                  pushAnchor: options.pushAnchor,
                })
              : undefined,
        },
      ),
    );
  } catch (error) {
    // These subclasses carry uncertain dispatch or an invalid command payload.
    if (error instanceof CommandAckLostError || error instanceof CommandPayloadTooLargeError) {
      throw error;
    }
    if (error instanceof CommandNotDispatchedError || error instanceof SessionSupersededError) {
      throw new RepoRuntimeTargetError("unavailable", "Repository runtime is unavailable", {
        cause: error,
      });
    }
    throw error;
  }
}

registerRuntimePolicyError("RepoRuntimeTargetError", RepoRuntimeTargetError.prototype);
registerRuntimePolicyError("UserCredentialChangedError", UserCredentialChangedError.prototype);
registerRuntimePolicyError("CoverageChangedError", CoverageChangedError.prototype);
registerRuntimePolicyError(
  "ProjectRepositoryMismatchError",
  ProjectRepositoryMismatchError.prototype,
);
const repoDispatchPolicy = defineDispatchPolicy(
  "repo-runtime",
  z.object({
    target: z.object({
      taskId: z.string(),
      projectId: z.string(),
      runtimeId: z.string(),
      taskRuntimeId: z.string().nullable(),
      fallbackAgentId: z.number().int().nullable(),
    }),
    coverageFence: z
      .object({
        integrationId: z.string(),
        lifecycleRevision: z.number().int(),
        accessRevision: z.number().int(),
      })
      .nullish(),
    userCredential: z
      .object({
        principal: z
          .union([
            z.enum(["pat", "github_app", "gitlab_bot"]),
            z.templateLiteral(["user:", z.string()]),
          ])
          .nullable(),
        fence: z
          .object({ linkId: z.string(), version: z.string(), tokenVersion: z.string() })
          .nullable(),
      })
      .optional(),
    owners: dispatchPolicySchema.optional(),
    repositoryAccess: repoAccessSchema.optional(),
    nonWaiting: z.literal(true).optional(),
    sshPolicyFence: z.literal(true).optional(),
    pushAnchor: remoteAnchorSchema.optional(),
  }),
  async (
    { db, authority },
    {
      target,
      coverageFence,
      userCredential,
      owners,
      repositoryAccess,
      nonWaiting,
      sshPolicyFence,
      pushAnchor,
    },
    dispatch,
  ) => {
    if (!dispatch) return;

    return runRepoRuntimeDispatchFence(
      db,
      authority,
      target,
      coverageFence,
      userCredential,
      owners
        ? (tx) => executeDispatchPolicy({ db, authority, writer: tx }, owners).then(() => undefined)
        : undefined,
      repositoryAccess,
      dispatch,
      nonWaiting,
      sshPolicyFence,
      pushAnchor,
    );
  },
);

async function runRepoRuntimeDispatchFence(
  db: AppDb,
  authority: SessionAuthority,
  target: Omit<RepoRuntimeTarget, "authority">,
  coverageFence: RepoRuntimeDispatchOptions["coverageFence"],
  userCredential: RepoRuntimeDispatchOptions["userCredential"],
  lockOwners: RepoRuntimeDispatchOptions["lockOwners"],
  repositoryAccess: RepoAccess | undefined,
  dispatch: () => void,
  nonWaiting?: true,
  sshPolicyFence?: true,
  pushAnchor?: RemoteAnchor,
): Promise<void> {
  const lockAndSend = async (send: (() => void) | undefined) => {
    const fencedSend = async (tx: AppDbOrTx) => {
      await assertCoverageFence(tx, coverageFence);
      if (userCredential)
        await assertUserCredentialFence(tx, userCredential.principal, userCredential.fence);
      if (
        !(await lockRuntimeReachabilityForProject(
          tx,
          target.runtimeId,
          target.projectId,
          {},
          { nonWaiting: true },
        ))
      ) {
        throw new RepoRuntimeTargetError(
          "unreachable",
          "Repository runtime is unreachable by the project",
        );
      }
      // Owner checks in `lockOwners` read the project; take it before the task.
      // An affirmative signed rule may be inserted even when there is no rule row to lock.
      // Its writer takes project SHARE. Take the stronger lock first; never upgrade it.
      await lockProjectRow(
        tx,
        target.projectId,
        sshPolicyFence || pushAnchor ? "no key update" : "share",
        {
          nonWaiting: true,
        },
      );
      const taskPredicate = and(eq(tasks.id, target.taskId), eq(tasks.projectId, target.projectId));
      const [task] = await acquireRowLocks(tx, {
        site: "repository runtime task",
        ids: [target.taskId],
        lock: (db) =>
          db
            .select({ runtimeId: tasks.runtimeId })
            .from(tasks)
            .where(and(eq(tasks.id, target.taskId), eq(tasks.projectId, target.projectId)))
            .for(TASK_ROW_LOCK, { skipLocked: true })
            .limit(1),
        idOf: () => target.taskId,
        existing: async (_, db) =>
          (await db.select({ id: tasks.id }).from(tasks).where(taskPredicate)).map((row) => row.id),
      });
      if (!task || task.runtimeId !== target.taskRuntimeId) {
        throw new RepoRuntimeTargetError("unavailable", "Repository task pin changed");
      }
      if (task.runtimeId === null) {
        if (target.fallbackAgentId === null) {
          throw new RepoRuntimeTargetError("unavailable", "Repository runtime is unavailable");
        }
        const agentId = target.fallbackAgentId;
        const agentPredicate = and(eq(agents.id, agentId), eq(agents.taskId, target.taskId));
        const [agent] = await acquireRowLocks(tx, {
          site: "repository runtime fallback agent",
          ids: [agentId],
          lock: (db) =>
            db
              .select({ runtimeId: agents.runtimeId })
              .from(agents)
              .where(agentPredicate)
              .for("share", { skipLocked: true })
              .limit(1),
          idOf: () => agentId,
          existing: async (_, db) =>
            (await db.select({ id: agents.id }).from(agents).where(agentPredicate)).map(
              (row) => row.id,
            ),
        });
        if (agent?.runtimeId !== target.runtimeId) {
          throw new RepoRuntimeTargetError("unavailable", "Repository agent host changed");
        }
      }
      if (repositoryAccess) await assertRepositoryAccess(tx, target, repositoryAccess);
      await lockOwners?.(tx);
      if (pushAnchor) {
        if ("$client" in tx) throw new CoverageChangedError();
        await finishRemoteFence(tx, pushAnchor);
      }
      send?.();
      return true;
    };
    if (pushAnchor) {
      await db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, pushAnchor.accountId, {
          nonWaiting: true,
          sessionGate: async () => {
            await authority.assertHeld(tx, { nonWaiting: true });
          },
        });
        await fencedSend(tx);
      });
      return;
    }
    const sent = await authority.runFenced(
      db,
      fencedSend,
      sshPolicyFence ? { nonWaiting: true } : undefined,
    );
    if (sent !== true) {
      throw new RepoRuntimeTargetError("unavailable", "Repository runtime session changed");
    }
  };
  return withUnsentDispatchContentionRetry(
    "repository runtime dispatch fence",
    lockAndSend,
    dispatch,
    nonWaiting,
  );
}
