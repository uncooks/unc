import { recordWorktreeStatusFailure } from "@/server/engine/chat-failure-events";
import { isPatHost } from "@/lib/manager-task";
/**
 * Commit-claim gate — bounce the first done-claim the worktree contradicts.
 *
 * An agent declares work done through Result submission and the three
 * todo-completion tools that carry an optional `commit_sha`: `complete_todo`,
 * `finish_assignment`, and `resolve_blocker`. Two
 * ways that claim can be a lie, both of which silently lose work:
 *
 *   - the worktree is dirty, so the edits the agent is describing never reached
 *     the branch at all;
 *   - the cited `commit_sha` is not HEAD, so the recorded sha points somewhere
 *     other than the work.
 *
 * This is a NUDGE, not a gate. The first offending call comes back as a tool
 * error naming what is actually in the tree; a repeat call goes straight
 * through. What "first" means is one bounce per HEAD sha
 * (`agents.commitClaimNudgeSha`): after a bounce the agent may proceed, and a
 * new commit re-arms the check. That is deliberately cheap — an agent with a
 * scratch file it means to leave uncommitted pays exactly one extra call.
 *
 * Truth comes from the live worktree via the `WorktreeStatus` runtime command,
 * not from the control plane's event history: `CommitDetected` only reports
 * commits made after the monitor opened, so an agent whose commits predate its
 * current supervisor would look like it had never committed anything.
 *
 * Unproven worktree status allows the claim: no runtime, a rejected or timed-out
 * ack, an unborn branch, or a read-only execution repo. A captured execution
 * that changes during the probe makes the call stale.
 */

import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents } from "@/server/db/schema";
import { executionRepoIsReadOnly } from "@/server/engine/agent-execution-repo";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { FencedMutation } from "@/server/mcp/mutation-authority";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  CommandAckRejectedError,
  exactAgentCommandIdentity,
  sendRuntimeCommand,
  worktreeStatusCommand,
} from "@/server/runtime/commands";
import { isRuntimeConnected } from "@/server/runtime/connection";
import { worktreeStatusResultSchema, type WorktreeStatusResult } from "@/server/runtime/protocol";

/**
 * Ack budget for the status probe. Short on purpose: commands share one ordered
 * FIFO per runtime, so this can queue behind a slow one, and it sits inside an
 * MCP tool call. A timeout means "unproven", which allows the call.
 */
const WORKTREE_STATUS_TIMEOUT_MS = 5_000;

/** How many uncommitted paths the nudge names before it says "and N more". */
const NAMED_PATHS = 3;

/**
 * An abbreviated-or-full git sha. Git itself accepts abbreviations well below
 * its 7-char default, so the floor is 4 — the point is to reject `""` and
 * "yes I committed", not to police how many characters an agent typed.
 */
const SHA_PATTERN = /^[0-9a-f]{4,40}$/;

async function fetchWorktreeStatus(
  db: AppDb,
  owner: {
    taskId: string;
    runtimeId: string;
    agentId: number;
    executionGeneration: number;
    spawnIncarnationId: string;
  },
): Promise<WorktreeStatusResult | null> {
  const { runtimeId, agentId, executionGeneration, spawnIncarnationId } = owner;
  try {
    const ack = await sendRuntimeCommand(
      runtimeId,
      worktreeStatusCommand(
        String(agentId),
        exactAgentCommandIdentity(executionGeneration, spawnIncarnationId),
      ),
      WORKTREE_STATUS_TIMEOUT_MS,
    );
    const parsed = worktreeStatusResultSchema.safeParse(ack.result);
    return parsed.success ? parsed.data : null;
  } catch (err) {
    if (err instanceof Error && err.name === "RuntimeIoInTransactionError") throw err;
    if (err instanceof CommandAckRejectedError && err.errorClass === "worktree_git_failed") {
      await recordWorktreeStatusFailure(db, { ...owner, cause: "git_command_failed" });
    }
    // Rejected ack (unknown agent on that runtime, git failure), timeout, socket
    // gone. None of it proves anything about the claim.
    console.warn(`[commit-claim] worktree status for agent ${String(agentId)}:`, err);
    return null;
  }
}

function formatDirty(status: WorktreeStatusResult, tool: string): string {
  const paths = status.changedPaths ?? [];
  const total = status.changedCount ?? paths.length;
  const named = paths.slice(0, NAMED_PATHS).join(", ");
  const rest = total - Math.min(paths.length, NAMED_PATHS);
  const listing =
    named === ""
      ? `${String(total)} file${total === 1 ? "" : "s"}`
      : `${String(total)} file${total === 1 ? "" : "s"}: ${named}${rest > 0 ? `, and ${String(rest)} more` : ""}`;
  return (
    `Your worktree has uncommitted changes (${listing}). ` +
    `Uncommitted work never reaches the branch. Run \`git status\`, commit what belongs to this task, ` +
    `then call \`${tool}\` again.`
  );
}

function formatShaMismatch(raw: string, head: string, tool: string): string {
  const shown = raw.trim();
  const normalised = shown.toLowerCase();
  if (!SHA_PATTERN.test(normalised)) {
    return (
      `\`commit_sha\` ${shown === "" ? "is empty" : `(${JSON.stringify(shown)}) is not a commit sha`}. ` +
      `Take the real one from \`git log -1 --format=%H\`, then call \`${tool}\` again.`
    );
  }
  return (
    `\`commit_sha\` ${shown} is not your worktree HEAD (${head.slice(0, 12)}). ` +
    `Check \`git log -1\` — the work you are describing may not be committed. ` +
    `Then call \`${tool}\` again with the sha you actually made.`
  );
}

interface CommitClaimOptions {
  tool: string;
  commitSha?: string;
}

interface PreparedCommitClaim {
  owner: Pick<
    typeof agents.$inferSelect,
    | "taskId"
    | "runtimeId"
    | "executionGeneration"
    | "turnIncarnationId"
    | "worktreePath"
    | "executionRepo"
  >;
  status: WorktreeStatusResult | null;
}

class CommitClaimNudge extends McpToolError {}

/** Read the exact execution and probe its worktree before opening the mutation fence. */
async function prepareCommitClaim(
  db: AppDb,
  session: ResolvedMcpSession,
): Promise<PreparedCommitClaim | null> {
  if (isPatHost({ kind: session.taskKind, workflowId: session.workflowId })) return null;
  const [owner] = await db
    .select({
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
      worktreePath: agents.worktreePath,
      executionRepo: agents.executionRepo,
    })
    .from(agents)
    .where(eq(agents.id, session.agentId))
    .limit(1);
  if (!owner) return null;
  if (owner.taskId !== session.taskId)
    throw new McpToolError(
      `Commit check agent ${session.agentId} does not belong to session task ${session.taskId}`,
    );
  if (session.source === "runtime" && owner.runtimeId !== session.agentRuntimeId)
    throw new McpToolError(
      `Commit check runtime changed (expected: ${session.agentRuntimeId ?? "none"}, current: ${owner.runtimeId ?? "none"}); retry the tool call`,
    );
  if (session.source === "runtime" && owner.executionGeneration !== session.executionGeneration)
    throw new McpToolError(
      `Commit check generation changed (expected: ${session.executionGeneration}, current: ${owner.executionGeneration}); retry the tool call`,
    );
  const status =
    !executionRepoIsReadOnly(owner) &&
    owner.runtimeId &&
    owner.turnIncarnationId &&
    isRuntimeConnected(owner.runtimeId)
      ? await fetchWorktreeStatus(db, {
          taskId: owner.taskId,
          runtimeId: owner.runtimeId,
          agentId: session.agentId,
          executionGeneration: owner.executionGeneration,
          spawnIncarnationId: owner.turnIncarnationId,
        })
      : null;
  return { owner, status };
}

/** Validate a captured probe after todo validation and claim its one-per-HEAD nudge. */
async function assertClaimMatchesWorktree(
  db: AppDb,
  session: ResolvedMcpSession,
  opts: CommitClaimOptions,
  prepared: PreparedCommitClaim | null,
): Promise<void> {
  if (prepared === null) return;
  const [current] = await db
    .select({
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
      worktreePath: agents.worktreePath,
      executionRepo: agents.executionRepo,
    })
    .from(agents)
    .where(eq(agents.id, session.agentId))
    .limit(1);
  const { owner, status } = prepared;
  if (!current)
    throw new McpToolError(
      `Commit check owner for agent ${session.agentId} is absent after the worktree probe`,
    );
  if (current.taskId !== owner.taskId)
    throw new McpToolError(
      `Commit check agent ${session.agentId} no longer belongs to task ${owner.taskId}`,
    );
  if (current.runtimeId !== owner.runtimeId)
    throw new McpToolError(
      `Commit check runtime changed during the worktree probe (expected: ${owner.runtimeId ?? "none"}, current: ${current.runtimeId ?? "none"}); retry the tool call`,
    );
  if (current.executionGeneration !== owner.executionGeneration)
    throw new McpToolError(
      `Commit check generation changed during the worktree probe (expected: ${owner.executionGeneration}, current: ${current.executionGeneration}); retry the tool call`,
    );
  if (current.turnIncarnationId !== owner.turnIncarnationId)
    throw new McpToolError(
      `Commit check incarnation changed during the worktree probe (expected: ${owner.turnIncarnationId ?? "none"}, current: ${current.turnIncarnationId ?? "none"}); retry the tool call`,
    );
  if (current.worktreePath !== owner.worktreePath)
    throw new McpToolError(
      `Commit check worktree assignment changed during the worktree probe for agent ${session.agentId}; retry the tool call`,
    );
  if (JSON.stringify(current.executionRepo) !== JSON.stringify(owner.executionRepo))
    throw new McpToolError(
      `Commit check execution repository assignment changed during the worktree probe for agent ${session.agentId}; retry the tool call`,
    );
  if (!status?.gitBacked) return;
  const head = status.head ?? null;
  if (head === null) return;

  const problems: string[] = [];
  if (status.dirty === true) problems.push(formatDirty(status, opts.tool));
  if (opts.commitSha !== undefined) {
    const claim = opts.commitSha.trim().toLowerCase();
    if (!SHA_PATTERN.test(claim) || !head.startsWith(claim)) {
      problems.push(formatShaMismatch(opts.commitSha, head, opts.tool));
    }
  }
  if (problems.length === 0) return;

  // Claim the bounce atomically: the single conditional write is both the
  // "consecutive calls are allowed" rule and the guard against two concurrent
  // claims each throwing. Whoever flips the marker nudges; everyone else at
  // this HEAD proceeds.
  const boundary = productionTaskEntityMutationBoundary(db);
  const claimed = await boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, session.taskId, async (ownerTx) => {
        const rows = await ownerTx
          .update(agents)
          .set({ commitClaimNudgeSha: head })
          .where(
            and(
              eq(agents.id, session.agentId),
              sql`${agents.commitClaimNudgeSha} IS DISTINCT FROM ${head}`,
            ),
          )
          .returning();
        // The marker is bounce bookkeeping — nothing on the entity or
        // presentation path reads it — so the claim declares nothing.
        return { value: rows, sources: [] };
      }),
    ),
    [session.taskId],
  );
  if (claimed.length === 0) return;

  throw new CommitClaimNudge(problems.join(" "));
}

/** Commit nudge bookkeeping without applying the completion, then report the refusal. */
export async function withCommitClaimGate<T>(
  root: AppDb,
  session: ResolvedMcpSession,
  fence: FencedMutation,
  opts: CommitClaimOptions,
  mutate: (db: AppDb, beforeWrite: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const prepared = opts.commitSha === undefined ? null : await prepareCommitClaim(root, session);
  const outcome = await fence(async (db) => {
    try {
      const value = await mutate(db, () => assertClaimMatchesWorktree(db, session, opts, prepared));
      return { kind: "completed" as const, value };
    } catch (error) {
      if (error instanceof CommitClaimNudge)
        return { kind: "nudge" as const, message: error.message };
      throw error;
    }
  });
  if (outcome.kind === "nudge") throw new McpToolError(outcome.message);
  return outcome.value;
}
