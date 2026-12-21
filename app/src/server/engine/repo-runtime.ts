import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { runtimeHasCapability } from "@/server/runtime/connection";
import { isCommandAckLostError } from "@/server/runtime/command-errors";
import { isSessionSupersededError } from "@/server/runtime/session-superseded-error";
import {
  executionFetchCredentialWitnessSchema,
  remoteAnchorSchema,
} from "@/server/git/remote-credential-contract";
import { sealedEnvelopeSchema } from "@/lib/sealed-secret";
import {
  assertExecutionCredentialFences,
  restoreExecutionFetchCredential,
  type ExecutionFetchCredential,
} from "@/server/git/remote-credentials";
import {
  pinnedRepositoryMatchesSnapshot,
  readTaskExecutionRepository,
  taskRepositoryFromRemote,
  TaskRepositoryUnavailable,
  type PinnedExecutionRepository,
} from "@/server/git/task-repository";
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
  lockProjectCoverage,
  finishRemoteFence,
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
import { agents, projects, projectGitRemotes, runtimes, tasks } from "@/server/db/schema";
import {
  executionGitRepository,
  sameVerifiedGitRepository,
  verifiedGitRepositorySchema,
} from "@/server/git/verified-repository-owner";
import { ProjectRepositoryMismatchError } from "@/server/git/errors";
import {
  authorityForRuntime,
  CommandNotDispatchedError,
  CommandPayloadTooLargeError,
  isRuntimeConnected,
} from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import { type AppDbOrTx, type SessionAuthority } from "@/server/runtime/session-authority";
import {
  isRuntimeReachableByProject,
  lockRuntimeReachabilityForProject,
  runtimeReachableByAccountSql,
} from "./runtime-pinning";
import {
  GOAL_CHILD_LINEAGE_OWNER,
  captureGoalChildLineageAgentLock,
  goalChildLineageCommandMatches,
  type GoalChildLineageAgentLock,
} from "./goal-child-lineage-dispatch";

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

/** A push owner refused before socket entry and must commit its deadline fence. */
export class UnsentPushReservationRenewed extends Error {
  constructor(readonly refusal: Error) {
    super(refusal.message);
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
  return resolveConnectedRepoRuntimeTarget(db, task, runtimeId, agent);
}

async function resolveConnectedRepoRuntimeTarget(
  db: AppDbOrTx,
  task: RepoTaskOwner,
  runtimeId: string,
  agent: RepoAgentOwner | null,
): Promise<RepoRuntimeResolution> {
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

/** Advisory route after WorktreeStatus; the send fence rechecks the live pin and credential. */
export async function resolveGoalChildLineageRoute(
  db: AppDb,
  goalTaskId: string,
  runtimeId: string,
  executionRepo: typeof agents.$inferSelect.executionRepo,
) {
  const [route] = await db
    .select({
      task: {
        id: tasks.id,
        projectId: tasks.projectId,
        runtimeId: tasks.runtimeId,
        remoteId: tasks.remoteId,
        baseBranch: tasks.baseBranch,
        codeTarget: tasks.codeTarget,
        deliveryCode: tasks.deliveryCode,
      },
      remote: projectGitRemotes,
      reachableRuntimeId: runtimes.id,
    })
    .from(tasks)
    .leftJoin(projects, eq(tasks.projectId, projects.id))
    .leftJoin(
      projectGitRemotes,
      and(
        eq(projectGitRemotes.id, tasks.remoteId),
        eq(projectGitRemotes.projectId, projects.id),
        eq(projectGitRemotes.accountId, projects.accountId),
      ),
    )
    .leftJoin(
      runtimes,
      and(eq(runtimes.id, tasks.runtimeId), runtimeReachableByAccountSql(projects.accountId)),
    )
    .where(eq(tasks.id, goalTaskId))
    .limit(1);
  if (!route || route.task.runtimeId !== runtimeId)
    return { outcome: "owner-unavailable" } as const;
  if (!route.remote || !executionRepo || executionRepo.readOnly)
    return { outcome: "invalid-pin" } as const;
  let pinned: PinnedExecutionRepository;
  try {
    pinned = taskRepositoryFromRemote(route.task, route.remote);
  } catch (error) {
    if (!(error instanceof TaskRepositoryUnavailable)) throw error;
    return { outcome: "invalid-pin", cause: error } as const;
  }
  if (!pinnedRepositoryMatchesSnapshot(pinned, executionRepo))
    return { outcome: "invalid-pin" } as const;
  if (route.reachableRuntimeId === null)
    return {
      outcome: "unreachable",
      reason: "Repository runtime is unreachable by the project",
    } as const;
  const resolution = await resolveConnectedRepoRuntimeTarget(db, route.task, runtimeId, null);
  return resolution.outcome === "available" ? { ...resolution, pinned } : resolution;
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

const pinnedAccessSchema = z.strictObject({
  remoteId: z.string(),
  baseBranch: z.string(),
  selected: verifiedGitRepositorySchema,
  credential: z
    .strictObject({
      witness: executionFetchCredentialWitnessSchema,
      envelope: sealedEnvelopeSchema,
    })
    .optional(),
});
type PinnedAccess = z.infer<typeof pinnedAccessSchema>;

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
  task: typeof tasks.$inferSelect,
  pinnedAccess: PinnedAccess | undefined,
  heldProject?: { id: string; accountId: string },
  heldAgent?: GoalChildLineageAgentLock,
): Promise<ExecutionFetchCredential | undefined> {
  // The host project is already share-locked by the dispatch fence.
  const pinned = await readTaskExecutionRepository(tx, task, heldProject);
  if (
    !pinnedAccess ||
    pinned.kind !== "pinned" ||
    pinned.ref.remoteId !== pinnedAccess.remoteId ||
    pinned.baseBranch !== pinnedAccess.baseBranch ||
    !sameVerifiedGitRepository(pinnedAccess.selected, pinned) ||
    access.agentId === "repository"
  )
    throw new ProjectRepositoryMismatchError();
  const agentPredicate = and(
    eq(agents.id, Number(access.agentId)),
    eq(agents.taskId, target.taskId),
  );
  const [agent] =
    heldAgent?.taskId === target.taskId && String(heldAgent.id) === access.agentId
      ? [heldAgent]
      : await acquireRowLocks(tx, {
          site: "repository execution binding",
          ids: [access.agentId],
          lock: (db) =>
            db
              .select({
                executionRepo: agents.executionRepo,
                runtimeId: agents.runtimeId,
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
    !sameVerifiedGitRepository(access, repository) ||
    agent?.runtimeId !== target.runtimeId ||
    !pinnedRepositoryMatchesSnapshot(pinned, snapshot)
  )
    throw new ProjectRepositoryMismatchError();
  if (pinnedAccess.credential) {
    const { witness, envelope } = pinnedAccess.credential;
    return restoreExecutionFetchCredential(pinned, witness, envelope, access.repoUrl);
  }
  return undefined;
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
  pinnedRepository?: PinnedExecutionRepository;
  executionFetchCredential?: ExecutionFetchCredential;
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
  const selected = options.pinnedRepository;
  if (
    command.type === "FetchRepo" &&
    command.requestHead &&
    (!selected ||
      !options.lockOwners ||
      !runtimeHasCapability(target.runtimeId, "pinned-lineage-v1"))
  )
    throw new ProjectRepositoryMismatchError();
  const credential = options.executionFetchCredential;
  const goalLineageOwner = options.lockOwners?.policy;
  const goalLineage = goalLineageOwner?.kind === GOAL_CHILD_LINEAGE_OWNER;
  const canonicalMerge =
    command.type === "InspectGitMerge" && command.canonicalBranchRef !== undefined;
  if (
    canonicalMerge !== goalLineage ||
    (goalLineage &&
      (!credential || !goalChildLineageCommandMatches(goalLineageOwner, target, command)))
  )
    throw new ProjectRepositoryMismatchError();
  if (
    credential &&
    command.type !== "InspectGitMerge" &&
    command.type !== "InspectGitMergeability" &&
    (command.type !== "FetchRepo" ||
      command.gitToken !== credential.envelope ||
      command.authScheme !== credential.authScheme)
  )
    throw new ProjectRepositoryMismatchError();
  if (
    Boolean(selected) !== Boolean(repositoryAccess) ||
    (credential && !selected) ||
    (selected && command.type === "FetchRepo" && !credential)
  )
    throw new ProjectRepositoryMismatchError();
  const pinnedAccess: PinnedAccess | undefined = selected
    ? {
        remoteId: selected.ref.remoteId,
        baseBranch: selected.baseBranch,
        selected: { repoUrl: selected.repoUrl, verifiedOwner: selected.verifiedOwner },
        ...(credential
          ? { credential: { witness: credential.witness, envelope: credential.envelope } }
          : {}),
      }
    : undefined;
  const lineage =
    (command.type === "FetchRepo" && command.requestHead !== undefined) ||
    (command.type === "InspectGitMerge" && selected);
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
            pinnedAccess,
            dispatch,
            nonWaiting,
            sshPolicyFence,
            options.pushAnchor,
            goalLineage,
          ),
        {
          policy:
            options.lockOwners === undefined || options.lockOwners.policy !== undefined
              ? repoDispatchPolicy.descriptor({
                  target,
                  coverageFence: options.coverageFence,
                  userCredential: options.userCredential,
                  owners: options.lockOwners?.policy,
                  ...(lineage ? { lineageDigest: hashTaskStatePayload(command) } : {}),
                  repositoryAccess,
                  pinnedAccess,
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
    if (
      (error instanceof Error && isCommandAckLostError(error)) ||
      error instanceof CommandPayloadTooLargeError
    ) {
      throw error;
    }
    if (
      error instanceof CommandNotDispatchedError ||
      (error instanceof Error && isSessionSupersededError(error))
    ) {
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
export const PASSIVE_FETCH_OWNER = "repo-fetch-owner";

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
    lineageDigest: z.string().optional(),
    repositoryAccess: repoAccessSchema.optional(),
    pinnedAccess: pinnedAccessSchema.optional(),
    nonWaiting: z.literal(true).optional(),
    sshPolicyFence: z.literal(true).optional(),
    pushAnchor: remoteAnchorSchema.optional(),
  }),
  async (
    { db, authority, command },
    {
      lineageDigest,
      target,
      coverageFence,
      userCredential,
      owners,
      repositoryAccess,
      pinnedAccess,
      nonWaiting,
      sshPolicyFence,
      pushAnchor,
    },
    dispatch,
  ) => {
    if (!dispatch) return;
    const goalLineage = owners?.kind === GOAL_CHILD_LINEAGE_OWNER;
    const canonicalMerge =
      command?.type === "InspectGitMerge" && command.canonicalBranchRef !== undefined;
    if (
      canonicalMerge !== goalLineage ||
      (goalLineage &&
        (!command ||
          !lineageDigest ||
          !goalChildLineageCommandMatches(owners, target, command) ||
          !repositoryAccess ||
          command.type !== "InspectGitMerge" ||
          repositoryAccess.agentId !== command.agentId ||
          !sameVerifiedGitRepository(repositoryAccess, command)))
    )
      throw new ProjectRepositoryMismatchError();
    if (
      lineageDigest &&
      (!command ||
        hashTaskStatePayload(command) !== lineageDigest ||
        (!goalLineage && owners?.kind !== "lineage-owner") ||
        !pinnedAccess?.credential)
    )
      throw new ProjectRepositoryMismatchError();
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
      pinnedAccess,
      dispatch,
      nonWaiting,
      sshPolicyFence,
      pushAnchor,
      goalLineage,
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
  pinnedAccess: PinnedAccess | undefined,
  dispatch: () => void,
  nonWaiting?: true,
  sshPolicyFence?: true,
  pushAnchor?: RemoteAnchor,
  goalLineage = false,
): Promise<void> {
  const lockAndSend = async (send: (() => void) | undefined) => {
    const lockOwnersAndSend = async (tx: AppDbOrTx) => {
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
      const project = await lockProjectRow(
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
            .select()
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
      // Review locks goal state before the goalie. Acquire them before the
      // generic repository binding takes the goalie's SHARE lock.
      const heldAgent = goalLineage
        ? await captureGoalChildLineageAgentLock(tx, () => lockOwners?.(tx))
        : undefined;
      const credential = repositoryAccess
        ? await assertRepositoryAccess(
            tx,
            target,
            repositoryAccess,
            task,
            pinnedAccess,
            goalLineage ? (project ?? undefined) : undefined,
            heldAgent,
          )
        : undefined;
      if (!goalLineage) {
        try {
          await lockOwners?.(tx);
          // oxlint-disable-next-line unc/no-swallowed-tx-catch -- Only the certified pre-send refusal commits its renewed deadline. SQL errors propagate.
        } catch (error) {
          if (pushAnchor && error instanceof UnsentPushReservationRenewed) return error.refusal;
          throw error;
        }
      }
      if (pushAnchor) {
        if ("$client" in tx) throw new CoverageChangedError();
        await finishRemoteFence(tx, pushAnchor, undefined, "read", { branchIndependent: true });
      }
      if (credential) {
        if ("$client" in tx) throw new ProjectRepositoryMismatchError();
        await assertExecutionCredentialFences(tx, [credential]);
      }
      send?.();
      return true;
    };
    if (pushAnchor) {
      const sent = await db.transaction(async (tx) => {
        await lockRemoteCoverage(tx, pushAnchor.accountId, {
          nonWaiting: true,
          sessionGate: async () => {
            await authority.assertHeld(tx, { nonWaiting: true });
          },
        });
        return lockOwnersAndSend(tx);
      });
      if (sent !== true) throw sent;
      return;
    }
    const witness = pinnedAccess?.credential?.witness;
    const sent = witness
      ? await db.transaction(async (tx) => {
          await lockProjectCoverage(tx, witness.anchor.accountId, [target.projectId], {
            sessionGate: async () => {
              await authority.assertHeld(tx);
            },
          });
          return lockOwnersAndSend(tx);
        })
      : await authority.runFenced(
          db,
          lockOwnersAndSend,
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
