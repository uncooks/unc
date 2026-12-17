import { canEditTaskIdentity } from "@/lib/task-identity-options";
import { normalizeBranchName } from "@/lib/git-ref";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { projectGitRemotes as remotes, tasks, taskStates } from "@/server/db/schema";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { remoteCredentialReadiness } from "@/server/git/remote-connection";
import {
  connectionProblemText,
  REPOSITORY_IDENTITY_CONFLICT_MESSAGE,
  REPOSITORY_IDENTITY_CONFLICT_PROBLEM,
} from "@/lib/connection-label";
import { readGoalBaseProvisionGrant } from "@/server/task-state/goal-base-provision-intent";
import { effectiveGitRepoUrl } from "@/server/git/repo-url";
import {
  repositoryFixed,
  selectTaskRepository,
  setupRepositoryPatch,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import { canEditSetupDeliverable } from "@/server/task-state/setup-owner-mutation";
import type { Tx } from "@/server/task-state/tx";
import { getProjectForUser } from "./access";

const id = z.string().min(1);
export const repositorySetupInput = z.strictObject({ projectId: id, taskId: id });
export const repositoryScope = z.strictObject({
  taskId: id,
  expectedCardChangeSeq: z.number().int().nonnegative(),
  remoteId: id.nullable(),
  draft: z
    .strictObject({
      deliverable: z.enum(["code", "answer"]),
      remoteId: id.optional(),
      baseBranch: z.string().max(256).optional(),
    })
    .optional(),
});

async function visibleTask(tx: Tx, userId: string, projectId: string, taskId: string) {
  const [row] = await tx
    .select({ task: tasks, phase: taskStates.phase })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId), taskVisibleToUserSql(userId)));
  if (!row || row.task.cardChangeSeq === null)
    throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  return { ...row, cardChangeSeq: row.task.cardChangeSeq };
}

async function projectContext(tx: Tx, userId: string, projectId: string) {
  const project = await getProjectForUser(tx, userId, projectId);
  const rows = await tx
    .select({
      id: remotes.id,
      name: remotes.name,
      defaultBranch: remotes.defaultBranch,
      state: remotes.state,
      isDefault: remotes.isDefault,
      repoUrl: remotes.repoUrl,
      forgeRepoId: remotes.forgeRepoId,
      repositoryConflictRevision: remotes.repositoryConflictRevision,
    })
    .from(remotes)
    .where(eq(remotes.projectId, projectId))
    .orderBy(remotes.name);
  const attached = rows.filter((r) => r.state === "attached");
  const primary = attached.find((r) => r.isDefault);
  const legacy = !rows.length;
  return {
    project,
    legacy,
    attached,
    defaultPair: {
      remoteId: primary?.id ?? null,
      baseBranch: legacy ? project.defaultBranch : (primary?.defaultBranch ?? null),
    },
  };
}

type Task = typeof tasks.$inferSelect;
function localBase(task: Task) {
  // A Collab replacement starts from a frozen SHA but keeps its origin base.
  return task.goalTaskId !== null;
}

export function repositorySetup(
  db: AppDb,
  userId: string,
  { projectId, taskId }: z.infer<typeof repositorySetupInput>,
) {
  return db.transaction(
    async (tx) => {
      const { project, legacy, attached, defaultPair } = await projectContext(
        tx,
        userId,
        projectId,
      );
      const { task, phase, cardChangeSeq } = await visibleTask(tx, userId, projectId, taskId);
      // Readiness is credential health and identity only: the exact branch
      // check owns branch policy.
      const credentials = await remoteCredentialReadiness(
        tx,
        attached.map((r) => ({ accountId: project.accountId, projectId, remoteId: r.id })),
      );
      const pair =
        task.kind === "manager"
          ? defaultPair
          : {
              remoteId: task.remoteId,
              baseBranch: task.baseBranch ?? (legacy ? project.defaultBranch : null),
            };
      const pinned = attached.find(({ id }) => id === task.remoteId);
      return {
        legacy,
        cardChangeSeq,
        // Other and Collab can share a null pair. Go needs the identity of
        // this exact card, not a separately refreshed task metadata slice.
        identity: { kind: task.kind, deliveryCode: task.deliveryCode, workflowId: task.workflowId },
        ...pair,
        local: localBase(task),
        fixed: phase !== "setup" || (await repositoryFixed(tx, task)),
        remotes: attached.map(
          ({ id, name, defaultBranch, isDefault, repoUrl, repositoryConflictRevision }, i) => {
            const credential = credentials[i];
            const conflicted = repositoryConflictRevision !== null;
            const ready = !conflicted && (credential?.ready ?? false);
            return {
              id,
              name,
              defaultBranch,
              isDefault,
              ready,
              problem: ready
                ? null
                : connectionProblemText([
                    ...(conflicted
                      ? [
                          {
                            code: REPOSITORY_IDENTITY_CONFLICT_PROBLEM,
                            message: REPOSITORY_IDENTITY_CONFLICT_MESSAGE,
                          },
                        ]
                      : []),
                    ...(credential?.problems ?? []),
                  ]),
              webUrl: remoteWebUrl(repoUrl),
            };
          },
        ),
        // A goal's saved consent to create its missing base branch.
        baseProvision: pinned
          ? await readGoalBaseProvisionGrant(tx, { ...task, phase }, pinned)
          : null,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

/**
 * The browser address of a remote: the verified HTTPS endpoint Git and the
 * provider proof use, without the clone suffix or any credentials. Null when
 * the stored URL no longer parses, so no link is built from it.
 */
export function remoteWebUrl(repoUrl: string): string | null {
  try {
    const url = new URL(effectiveGitRepoUrl(repoUrl));
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function stale(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: "Repository selection changed; reload and retry",
  });
}

async function taskPair(tx: Tx, task: Task, scope: z.infer<typeof repositoryScope>) {
  const draft = scope.draft;
  if (!draft) {
    if (task.remoteId && !task.baseBranch) throw new TaskRepositoryUnavailable();
    return selectTaskRepository(tx, task, true);
  }
  const deliveryCode = draft.deliverable === "code" ? "required" : "not_required";
  // A product transition may be saved by task.update or as part of a Type/workflow change.
  if (
    deliveryCode !== task.deliveryCode &&
    !canEditSetupDeliverable(task, draft.deliverable) &&
    !canEditTaskIdentity({ ...task, phase: "setup" })
  )
    throw new TaskRepositoryUnavailable();
  if (task.parentTaskId && deliveryCode === "not_required" && draft.baseBranch !== undefined)
    throw new TaskRepositoryUnavailable();
  return setupRepositoryPatch(
    tx,
    task,
    { ...draft, expectedCardChangeSeq: scope.expectedCardChangeSeq },
    deliveryCode,
  );
}

/** Only draft fields select a new target. scope.remoteId and the top-level ref/branch are assertions for task reads. */
export function editorRepository(
  db: AppDb,
  userId: string,
  projectId: string,
  scope: z.infer<typeof repositoryScope> | undefined,
  ref: string | undefined,
) {
  return db.transaction(
    async (tx) => {
      const { project, legacy, attached, defaultPair } = await projectContext(
        tx,
        userId,
        projectId,
      );
      if (!scope && legacy) return { kind: "legacy" as const, project };
      let pair = defaultPair;
      let local = false;
      if (scope) {
        const { task, phase, cardChangeSeq } = await visibleTask(
          tx,
          userId,
          projectId,
          scope.taskId,
        );
        if (cardChangeSeq !== scope.expectedCardChangeSeq) stale();
        if (scope.draft && (phase !== "setup" || task.kind === "manager" || legacy))
          throw new TaskRepositoryUnavailable();
        if (task.kind !== "manager") {
          local = localBase(task);
          if (legacy)
            pair = { remoteId: null, baseBranch: task.baseBranch ?? project.defaultBranch };
          else {
            const selected = await taskPair(tx, task, scope);
            if (!selected) throw new TaskRepositoryUnavailable();
            pair = selected;
          }
        }
        if (
          scope.remoteId !== pair.remoteId ||
          (ref !== undefined && ref.trim() !== pair.baseBranch)
        )
          stale();
        if (local || (!legacy && !pair.remoteId)) return { kind: "empty" as const };
        if (legacy) return { kind: "legacy" as const, project, baseBranch: pair.baseBranch };
      }
      const remote = attached.find((r) => r.id === pair.remoteId);
      if (!remote) {
        if (pair.remoteId || attached.length) throw new TaskRepositoryUnavailable();
        return { kind: "empty" as const };
      }
      const normalized = normalizeBranchName(scope ? pair.baseBranch : (ref ?? pair.baseBranch));
      if (!normalized.ok || !normalized.value) throw new TaskRepositoryUnavailable();
      const baseBranch = normalized.value;
      return {
        kind: "remote" as const,
        owner: { accountId: project.accountId, projectId, remoteId: remote.id },
        repoUrl: remote.repoUrl,
        forgeRepoId: remote.forgeRepoId,
        identity: { remoteId: remote.id, baseBranch },
      };
    },
    { isolationLevel: "repeatable read" },
  );
}
