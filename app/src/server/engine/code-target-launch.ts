import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";
import { eq } from "drizzle-orm";
import {
  tasks as tasksTable,
  taskStates,
  events,
  type AgentExecutionRepo,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { isCodeTargetRecoveryCancel } from "@/lib/task-state/code-target";
import type { CodeTargetLaunch } from "@/server/db/json-types";
import type { tasks } from "@/server/db/schema";
import {
  ExecutionRepoUnavailableError,
  resolveAgentSnapshotTarget,
  type AgentExecutionTarget,
} from "./agent-execution-repo";
import { gitOwnersMatch, projectGitRoute } from "./repo";
import {
  effectiveGitRepoUrl,
  repositoryIdentityKey,
  sameRepositoryUrl,
} from "@/server/git/repo-url";
import {
  pinnedRepositoryMatchesSnapshot,
  TaskRepositoryExecutionHeld,
  TaskRepositoryUnavailable,
  type TaskExecutionRepositoryInput,
} from "@/server/git/task-repository";
import {
  canonicalVerifiedForgeOrigin,
  executionGitRepository,
} from "@/server/git/verified-repository-owner";
import { McpToolError } from "./mcp-tool-error";
import type { GitConfigInput } from "@/server/runtime/commands";

type TargetTask = Pick<
  typeof tasks.$inferSelect,
  "codeTarget" | "codeTargetRemoteHeadSha" | "codeTargetAdoptFromSha" | "codeTargetEpoch"
>;

export class CodeTargetRepositoryMismatchError extends McpToolError {
  override readonly name = "CodeTargetRepositoryMismatchError";
  readonly code = "code_target_repository_mismatch";
}
/** Host and path only: never the credentials a stored URL may carry. */
function displayRepository(url: string, provider: "github" | "gitlab"): string {
  return repositoryIdentityKey(url, provider) ?? `an unparseable ${provider} URL`;
}
export function freezeCodeTargetLaunch(task: TargetTask): CodeTargetLaunch | undefined {
  const target = task.codeTarget;
  if (!target) return undefined;
  const common = {
    branch: target.branch,
    repositoryUrl: target.repository.repoUrl,
    repositoryProvider: target.repository.provider,
    ...(target.repository.forgeRepoId === null
      ? {}
      : { expectedRepositoryId: target.repository.forgeRepoId }),
    epoch: task.codeTargetEpoch,
  };
  if (task.codeTargetAdoptFromSha !== null)
    return { ...common, mode: "adopt", adoptLocalExpectedSha: task.codeTargetAdoptFromSha };
  if (task.codeTargetRemoteHeadSha === null)
    return { ...common, mode: "initial", expectedRemoteHeadSha: target.initialHeadSha };
  return { ...common, mode: "preserve" };
}
export function assertCodeTargetRepository(
  task: Pick<TargetTask, "codeTarget" | "codeTargetEpoch">,
  target: AgentExecutionTarget,
  launch?: CodeTargetLaunch,
): void {
  if (!task.codeTarget) {
    if (launch)
      throw new CodeTargetRepositoryMismatchError(
        `Task has no code target, but its launch targets branch ${launch.branch}`,
      );
    return;
  }
  const repository = task.codeTarget.repository;
  const targetRepo = displayRepository(repository.repoUrl, repository.provider);
  if (target.snapshot.kind !== "git")
    throw new CodeTargetRepositoryMismatchError(
      `Code target ${targetRepo} needs a git checkout; the agent has a ${target.snapshot.kind} workspace`,
    );
  if (target.snapshot.readOnly)
    throw new CodeTargetRepositoryMismatchError(
      `Code target ${targetRepo} needs a writable checkout; the agent's checkout is read-only`,
    );
  const checkout = executionGitRepository(target.snapshot);
  const selected = target.pinnedRepository;
  const route = selected ?? projectGitRoute(target.project, checkout?.verifiedOwner);
  if (
    !checkout ||
    !route ||
    target.snapshot.projectId !== target.project.id ||
    (selected && !pinnedRepositoryMatchesSnapshot(selected, target.snapshot))
  ) {
    throw new CodeTargetRepositoryMismatchError(
      `Code target ${targetRepo} requires a verified writable checkout of the selected repository`,
    );
  }
  const owner = checkout.verifiedOwner;
  let targetOrigin;
  try {
    targetOrigin = canonicalVerifiedForgeOrigin(
      effectiveGitRepoUrl(repository.repoUrl),
      repository.provider,
    );
  } catch {
    throw new CodeTargetRepositoryMismatchError("Code target repository route is invalid");
  }
  if (
    owner.provider !== repository.provider ||
    owner.forgeOrigin !== targetOrigin ||
    (repository.forgeRepoId !== null && repository.forgeRepoId !== owner.repositoryId) ||
    !gitOwnersMatch(route.verifiedOwner, owner) ||
    !sameRepositoryUrl(checkout.repoUrl, repository.repoUrl, repository.provider) ||
    !sameRepositoryUrl(target.snapshot.repoUrl, repository.repoUrl, repository.provider) ||
    !sameRepositoryUrl(route.repoUrl, repository.repoUrl, repository.provider)
  ) {
    throw new CodeTargetRepositoryMismatchError(
      `Code target ${targetRepo} does not match the verified checkout and selected repository owner`,
    );
  }
  if (!launch) return;
  if (
    (launch.repositoryProvider !== undefined && launch.repositoryProvider !== owner.provider) ||
    (launch.expectedRepositoryId !== undefined &&
      (launch.expectedRepositoryId !== owner.repositoryId ||
        launch.expectedRepositoryId !== repository.forgeRepoId))
  ) {
    throw new CodeTargetRepositoryMismatchError("The frozen launch repository identity changed");
  }
  if (!sameRepositoryUrl(launch.repositoryUrl, repository.repoUrl, repository.provider))
    throw new CodeTargetRepositoryMismatchError(
      `The frozen launch targets ${displayRepository(launch.repositoryUrl, repository.provider)}, not code target ${targetRepo}`,
    );
  if (launch.branch !== task.codeTarget.branch)
    throw new CodeTargetRepositoryMismatchError(
      `The frozen launch targets branch ${launch.branch}, but the code target is branch ${task.codeTarget.branch}`,
    );
  if (launch.epoch !== task.codeTargetEpoch)
    throw new CodeTargetRepositoryMismatchError(
      `The frozen launch is for code target epoch ${String(launch.epoch)}, now ${String(task.codeTargetEpoch)}`,
    );
}
export function codeTargetWorktree(
  launch: CodeTargetLaunch,
  parentBranch: string,
): GitConfigInput["worktree"] {
  return {
    type: "Branch",
    branch: launch.branch,
    parentBranch,
    refuseEviction: true,
    ...(launch.mode === "initial"
      ? { expectedRemoteHeadSha: launch.expectedRemoteHeadSha }
      : launch.mode === "adopt"
        ? { adoptRemoteHead: true, adoptLocalExpectedSha: launch.adoptLocalExpectedSha }
        : { preserveExistingBranch: true }),
  };
}

/** Only the exact applied human cancellation can authorize recovery follow-up. */
export async function readCodeTargetRecoveryClosedOwner(db: AppDbOrTx, taskId: string) {
  const [current] = await db
    .select({ task: tasksTable, state: taskStates })
    .from(tasksTable)
    .innerJoin(taskStates, eq(taskStates.taskId, tasksTable.id))
    .where(eq(tasksTable.id, taskId))
    .limit(1);
  if (
    !current?.task.codeTarget ||
    current.state.phase !== "closed" ||
    current.state.outcome !== "abandoned" ||
    current.state.closureCause !== "user"
  )
    return null;

  const replay = await loadTaskLifecycleReplay(db, taskId);
  const terminal = replay.state.terminalOwner;
  if (
    terminal?.type !== "TaskCancelled" ||
    !terminal.eventId ||
    terminal.codeTargetRecoveryReopen !== true
  )
    return null;
  const [event] = await db.select().from(events).where(eq(events.id, terminal.eventId)).limit(1);
  if (
    event?.source !== "user" ||
    !isCodeTargetRecoveryCancel(event.payload) ||
    event.lifecycleTaskId !== taskId ||
    event.lifecycleSubjectKind !== "task" ||
    !("cycle" in event.payload) ||
    event.payload.cycle !== current.state.cycle
  )
    return null;
  return {
    closedEventId: event.id,
    closedAt: event.createdAt,
    cycle: current.state.cycle,
    cause: "user" as const,
  };
}

export async function assertCodeTargetExecutionBinding(
  db: AppDbOrTx,
  task: TaskExecutionRepositoryInput & Pick<TargetTask, "codeTargetEpoch">,
  snapshot: AgentExecutionRepo | null,
  launch?: CodeTargetLaunch,
): Promise<void> {
  if (!task.codeTarget && !launch) return;
  if (!snapshot)
    throw new CodeTargetRepositoryMismatchError("The coordinator has no execution checkout");
  const target = await resolveCodeTargetExecutionTarget(task, () =>
    resolveAgentSnapshotTarget(db, task, snapshot),
  );
  assertCodeTargetRepository(task, target, launch);
}

export async function resolveCodeTargetExecutionTarget(
  task: Pick<TargetTask, "codeTarget">,
  resolve: () => Promise<AgentExecutionTarget>,
): Promise<AgentExecutionTarget> {
  try {
    return await resolve();
  } catch (error) {
    if (
      task.codeTarget &&
      (error instanceof ExecutionRepoUnavailableError ||
        error instanceof TaskRepositoryUnavailable ||
        error instanceof TaskRepositoryExecutionHeld)
    )
      throw new CodeTargetRepositoryMismatchError(
        `The code target checkout is unavailable: ${error.message}`,
      );
    throw error;
  }
}
