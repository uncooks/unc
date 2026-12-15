import { TRPCError } from "@trpc/server";
import { eq, desc, sql } from "drizzle-orm";
import { normalizeBranchName } from "@/lib/git-ref";
import {
  agents,
  taskEffects,
  taskSubscriptions,
  projectGitRemotes as remotes,
  type tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { matchesClone } from "./legacy-authority";

/** Read under the creation/setup root's project share lock. No rows means pre-cutover. */
export async function taskRepositoryMode(tx: Tx, projectId: string) {
  const [row] = await tx
    .select({ state: remotes.state })
    .from(remotes)
    .where(eq(remotes.projectId, projectId))
    .orderBy(desc(eq(remotes.state, "attached")))
    .limit(1);
  return !row ? "legacy" : row.state === "attached" ? "attached" : "history";
}

export class TaskRepositoryUnavailable extends TRPCError {
  constructor() {
    super({
      code: "PRECONDITION_FAILED",
      message: "Task repository or base branch is unavailable",
    });
  }
}

type Selection = Pick<
  typeof tasks.$inferInsert,
  | "projectId"
  | "remoteId"
  | "baseBranch"
  | "deliveryCode"
  | "codeTarget"
  | "goalTaskId"
  | "replacementSourceAttemptId"
>;

/** Selection is task-owned. An advisory checkout never contributes a host repository. */
export async function selectTaskRepository(tx: Tx, task: Selection, requirePin = false) {
  const rows = await tx
    .select({
      id: remotes.id,
      state: remotes.state,
      isDefault: remotes.isDefault,
      defaultBranch: remotes.defaultBranch,
      repoUrl: remotes.repoUrl,
      repoUrlKey: remotes.repoUrlKey,
      origin: remotes.origin,
      gitProvider: remotes.gitProvider,
      forgeRepoId: remotes.forgeRepoId,
    })
    .from(remotes)
    .where(eq(remotes.projectId, task.projectId));
  if (!rows.length) {
    if (task.remoteId != null) throw new TaskRepositoryUnavailable();
    return null;
  }
  if (!task.codeTarget && task.deliveryCode !== "required") {
    if (task.remoteId != null) throw new TaskRepositoryUnavailable();
    return { remoteId: null, baseBranch: null };
  }
  const target = task.codeTarget?.repository;
  const row = rows.find(
    (remote) =>
      remote.state === "attached" &&
      (target
        ? remote.forgeRepoId === target.forgeRepoId &&
          matchesClone(remote, target.repoUrl, target.provider)
        : task.remoteId != null
          ? remote.id === task.remoteId
          : remote.isDefault),
  );
  if (
    !row ||
    (task.remoteId != null && task.remoteId !== row.id) ||
    ((requirePin || task.goalTaskId || task.replacementSourceAttemptId) && !task.remoteId)
  )
    throw new TaskRepositoryUnavailable();
  const base = task.codeTarget?.baseBranch ?? task.baseBranch ?? row.defaultBranch;
  const branch = normalizeBranchName(base);
  if (
    !branch.ok ||
    !branch.value ||
    (task.codeTarget && task.baseBranch != null && task.baseBranch !== base)
  )
    throw new TaskRepositoryUnavailable();
  return { remoteId: row.id, baseBranch: branch.value };
}

type Task = typeof tasks.$inferSelect;

/** The caller holds the project and the setup task. Converted edits must name the card read. */
export async function setupRepositoryPatch(
  tx: Tx,
  task: Task,
  input: {
    remoteId?: string;
    baseBranch?: string;
    expectedCardChangeSeq?: number;
  },
  deliveryCode: Task["deliveryCode"],
) {
  const wantsGit = deliveryCode === "required" || task.codeTarget !== null;
  const remoteId = input.remoteId ?? (wantsGit ? task.remoteId : null);
  const switching = task.remoteId !== remoteId || task.deliveryCode !== deliveryCode;
  const baseBranch =
    input.baseBranch === undefined
      ? switching
        ? null
        : task.baseBranch
      : input.baseBranch.trim() || null;
  const pair = await selectTaskRepository(
    tx,
    {
      projectId: task.projectId,
      deliveryCode,
      remoteId,
      baseBranch,
      codeTarget: task.codeTarget,
    },
    task.deliveryCode === "required",
  );
  if (pair === null) return null;
  if (input.expectedCardChangeSeq !== task.cardChangeSeq)
    throw new TRPCError({ code: "CONFLICT", message: "Task setup changed; reload and retry" });
  if (await repositoryFixed(tx, task))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "This task's repository and base are fixed",
    });
  if (!wantsGit && input.baseBranch?.trim()) throw new TaskRepositoryUnavailable();
  return pair;
}

export async function repositoryFixed(tx: Tx, task: Task) {
  if (
    task.kind === "manager" ||
    task.goalTaskId ||
    task.codeTarget ||
    task.replacementSourceAttemptId ||
    task.autoStartRequestedAt ||
    task.loopRevisionId ||
    task.source === "schedule"
  )
    return true;
  const [claim] = await tx
    .execute<{ claimed: boolean }>(sql`SELECT
    EXISTS (SELECT 1 FROM ${agents} WHERE ${agents.taskId}=${task.id})
    OR EXISTS (SELECT 1 FROM ${taskSubscriptions} WHERE ${taskSubscriptions.taskId}=${task.id})
    OR EXISTS (SELECT 1 FROM ${taskEffects} WHERE ${taskEffects.taskId}=${task.id}
      AND ${taskEffects.effectKind} IN ('base_branch_provision','runtime_spawn','runtime_wake')
      AND ${taskEffects.state} IN ('pending','leased','ambiguous')) AS claimed`)
    .then((result) => result.rows);
  return claim?.claimed ?? false;
}
