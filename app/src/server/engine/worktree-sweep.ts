import { EXECUTION_REPO_INVALIDATED } from "@/server/engine/agent-execution-repo";
import {
  executionCleanupRepository,
  sameCleanupRepository,
  verifiedGitRepositorySchema,
  type VerifiedGitRepository,
} from "@/server/git/verified-repository-owner";
import { schedulerAdmissionSchema } from "@/server/scheduler/admission-context";
import { z } from "zod";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { schedulerAdmissionFromWitness } from "@/server/scheduler/admission";
import { schedulerDispatchPolicy } from "@/server/scheduler/admission";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { withSchedulerAdmission, type SchedulerAdmissionHooks } from "@/server/scheduler/admission";
import { WakeupLeaseLostError } from "@/server/scheduler/wakeups";
import {
  SessionSupersededError,
  type SessionAuthority,
  type AppDbOrTx,
} from "@/server/runtime/session-authority";
// Retention sweeper for worktree directories left on runtime disks.
//
// WHY THIS EXISTS (and why it is not just a fix to `cleanupTaskWorktrees`):
//
// `cleanupTaskWorktrees` (`worktree-cleanup.ts`) is the only thing that removes a
// worktree, and it fires from exactly four close-transition call sites. That
// leaves three classes of directory it can never reclaim:
//
//  1. ORPHANS. `agents.taskId` cascades on task delete, and both
//     `project.deleteForAccount` (`trpc/routers/project.ts`) and the account-delete
//     path (`trpc/routers/account.ts`) delete tasks in a plain transaction with no
//     runtime teardown. The rows vanish; the directories stay. The control plane is
//     then left with no record they exist and no agent id to derive a path from —
//     they are findable ONLY by asking the runtime to enumerate its own disk, which
//     is what `ListWorktrees` is for.
//  2. MISSED TEARDOWNS. `cleanupTaskWorktrees` skips silently when the owning
//     runtime is disconnected at the moment the task goes terminal. Nothing retries.
//  3. NEVER-TERMINAL TASKS. A task abandoned in `running`/`review` holds its
//     worktrees forever, because only a terminal transition triggers cleanup.
//
// The sweeper is a reconcile pass over the actual disk, keyed on `agents.id` (the
// directory name), which is the only join key that survives all three cases.
//
// SAFETY POSTURE. This deletes bytes irreversibly, so every ambiguous signal
// resolves to KEEP:
//   * unparsed directory names are never swept — an unrecognised name is exactly
//     the case where we cannot prove the directory is garbage;
//   * a live agent state vetoes the sweep even when the task looks terminal;
//   * a terminal task with no `finishedAt` (legacy rows predating the column) has
//     no age evidence, so it is kept rather than aged off a missing timestamp;
//   * a task that closed with `outcome: "error"` is kept at any age — a failure
//     does not reclaim a worktree, only user action does;
//   * deletions are capped per run, and a truncated run says so loudly.
//
// Losing a worktree costs at most uncommitted work in an already-stopped agent's
// tree. It does NOT break follow-up resume: the resume key is `agents.sessionId`
// (in the DB) and the CLI transcript lives in the agent's own state dir, outside
// the worktree — see `review.ts` `reopenCompletedTaskForAgent`, which blanks
// `worktreePath` to `""` and lets the runtime re-cut the tree from `branchName`.
import { createHash } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, ne, notExists, or, sql } from "drizzle-orm";
import {
  agents,
  projects,
  tasks,
  taskEffects,
  taskStates,
  type AgentState,
} from "@/server/db/schema";
import { taskClosureSchema, type TaskOutcome, type TaskPhase } from "@/lib/task-state/axes";
import { checkTaskStateStructuralInvariants } from "@/lib/task-state/invariants";
import { agentWorkspaceIsRetired } from "@/server/db/lifecycle";
import {
  cleanAgentWorkspace,
  isScratchWorkspacePath,
  type WorkspaceCleanOutcome,
  type WorkspaceCleanOwner,
} from "@/server/engine/workspace-clean";
import {
  listWorktreesCommand,
  removeOrphanWorktreeCommand,
  removeWorktreeCommand,
  sendRuntimeCommand,
} from "@/server/runtime/commands";
import {
  listRetainedCandidates,
  reconcileRetainedCandidates,
  type Candidate as RetainedCandidate,
} from "./retained-workspace-sweep";
import { RETAINED_METADATA_CAPABILITY } from "@/server/runtime/protocol";
import { getConnectedRuntimeIds, runtimeHasCapability } from "@/server/runtime/connection";
import {
  LIST_WORKTREES_MAX_PAGE_SIZE,
  LIST_WORKTREES_MAX_CHECK_PATHS,
  listWorktreesResultSchema,
  parseWorktreePathCheckResult,
  type WorktreeEntry,
  type CommandAckMessage,
} from "@/server/runtime/protocol";
import type { AppDb } from "@/server/db/client";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { terminalTeardownBackfillKey } from "@/server/engine/terminal-teardown-backfill";
import { pruneRuntimeBranches } from "@/server/engine/branch-prune";
import { CommandAckTimeoutError } from "@/server/runtime/command-errors";

/**
 * Parse a positive-integer env var, falling back on missing/garbage/≤0 values.
 *
 * Missing is silent (the normal, unconfigured case). Present-but-rejected is
 * not: e.g. `WORKTREE_SWEEP_GRACE_MS=0` meaning "no grace period" would
 * otherwise silently become the 7-day default with no trace of why — so a
 * defined-but-invalid value logs a warning naming the variable, the rejected
 * value, and the default used instead.
 */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  console.warn(
    `[worktree-sweep] ${name}=${raw} is not a positive integer — falling back to default ${String(fallback)}.`,
  );
  return fallback;
}

/** Deadline offset after each runtime worktree discovery pass. */
export const WORKTREE_SWEEP_INTERVAL_MS = envInt("WORKTREE_SWEEP_INTERVAL_MS", 6 * 60 * 60 * 1000);

/**
 * How long after `task_states.finishedAt` a closed task's worktrees are kept.
 *
 * `finishedAt` is the ONLY monotonic age key available. `agents.stoppedAt` and
 * `agents.intentionalStopAt` are both cleared on every resurrection (see
 * `db/lifecycle.ts`), so neither can answer "how long has this been dead".
 */
export const WORKTREE_SWEEP_GRACE_MS = envInt("WORKTREE_SWEEP_GRACE_MS", 7 * 24 * 60 * 60 * 1000);

/**
 * Hard cap on destructive attempts per run: retained-metadata retirements and
 * ordinary directory deletes together, see {@link splitSweepCap}. The floor of
 * 2 gives each inventory with demand at least one attempt per run.
 */
const configuredMaxDeletes = envInt("WORKTREE_SWEEP_MAX_DELETES", 50);
if (configuredMaxDeletes > 50) {
  console.warn(
    `[worktree-sweep] WORKTREE_SWEEP_MAX_DELETES=${String(configuredMaxDeletes)} exceeds the hard safety cap 50 — using 50.`,
  );
}
if (configuredMaxDeletes < 2) {
  console.warn(
    `[worktree-sweep] WORKTREE_SWEEP_MAX_DELETES=${String(configuredMaxDeletes)} is below the minimum 2 ` +
      `(one attempt each for retained metadata and directories) — using 2.`,
  );
}
export const WORKTREE_SWEEP_MAX_DELETES = Math.min(Math.max(configuredMaxDeletes, 2), 50);

/**
 * Split one run's hard cap between retained-metadata retirements and ordinary
 * directory deletes. While both inventories have demand, metadata is guaranteed
 * `ceil(cap / 2)` attempts and directories `floor(cap / 2)`; a share one side
 * cannot use goes to the other. A sustained backlog in either inventory cannot
 * starve the other, and the two budgets never sum past the cap.
 */
export function splitSweepCap(
  metadataDemand: number,
  directoryDemand: number,
  cap: number = WORKTREE_SWEEP_MAX_DELETES,
): { metadata: number; directories: number } {
  const metadata = Math.min(metadataDemand, cap - Math.min(directoryDemand, Math.floor(cap / 2)));
  return { metadata, directories: Math.min(directoryDemand, cap - metadata) };
}
export const WORKTREE_SWEEP_PAGE_SIZE = LIST_WORKTREES_MAX_PAGE_SIZE;
export const WORKTREE_SWEEP_MAX_CURSOR_PAGES = 10_000;
const WORKTREE_SWEEP_UNPARSED_LOG_LIMIT = 20;

/**
 * The sweeper never asks for sizes.
 *
 * Sizing recurses the entire tree — benchmarked at 155.87s for 305 entries /
 * 8.76M files on the real host, against a 30s `DEFAULT_COMMAND_TIMEOUT_MS`. The
 * command would complete on the runtime (it is read-only and harms nothing) but
 * the control plane would never see the result, so every sweep would report a
 * failed enumeration. Sizing only the candidates does not help either: the
 * orphans are the bulk of the bytes.
 *
 * Sizes are reporting sugar; classification and deletion do not need them. An
 * operator who wants a byte report can call `sweepWorktrees` from a script with
 * a ~300s `timeoutMs` override.
 */
const SWEEP_INCLUDE_SIZES = false;

/** Why a single enumerated directory was kept or swept. */
export type SweepDecision =
  /** No `agents` row — task/project/account deleted out from under it. */
  | "sweep-orphan"
  /** Row exists, agent `unknown`, task terminal, past the grace window. */
  | "sweep-aged"
  /** Agent is in a live state (idle/working/blocked/dreaming) — something may still be running in there. */
  | "keep-agent-live"
  /** Agent is `errored` — recoverable (quota_exceeded, nudge_loop → user resumes); its worktree is preserved, never swept. */
  | "keep-agent-recoverable"
  /** Task is still `created`/`planning`/`running`/`review`. Age is irrelevant. */
  | "keep-task-active"
  /**
   * Task closed with `outcome: "error"` and not archived. A failure does not
   * reclaim a worktree; only user action does. Age is irrelevant —
   * the point is that the user can still resume the failure with the work in
   * the tree, and a timer is not a user. It goes when the user archives the
   * failure, when the reopened task is cancelled, or when the task or project
   * is deleted.
   */
  | "keep-task-failed"
  /** Composite task state is absent or invalid, so terminality/age is unproven. */
  | "keep-task-state-unavailable"
  /** Task terminal but still inside the grace window. */
  | "keep-within-grace";

export interface SweepCandidate {
  runtimeId: string;
  entry: WorktreeEntry;
  decision: SweepDecision;
  /** Absolute path to delete, as reported by the runtime. */
  path: string;
  /** Frozen store evidence; no project Git defaults are used for deletion. */
  repository: VerifiedGitRepository | null;
  /** Present for every row-derived aged deletion; absent only for true orphans. */
  expectedOwner:
    | {
        agentId: string;
        executionGeneration: number;
        spawnIncarnationId: string;
        observedRef?: ObservedWorktreeRef;
      }
    | undefined;
}

/** Exact DB owner snapshot used for stale-reference cleanup after disk
 * reconciliation or a successful runtime deletion. */
export interface ObservedWorktreeRef {
  agentId: number;
  runtimeId: string;
  worktreePath: string;
  executionGeneration: number;
  spawnIncarnationId: string | null;
  agentState: AgentState;
}

/**
 * Clear only the exact worktree owner that was observed before an asynchronous
 * runtime round trip. A replacement can reuse the numeric agent id, so id-only
 * or generation-only updates are unsafe: path and spawn incarnation are part
 * of the owner identity too.
 */
export async function clearObservedWorktreeRef(
  db: AppDb,
  observed: ObservedWorktreeRef,
): Promise<boolean> {
  // `agents.taskId` never moves, so reading it before the CAS cannot pick the wrong
  // task to lock. A replacement row still defeats the clear on the identity fence.
  const [owner] = await db
    .select({ taskId: agents.taskId })
    .from(agents)
    .where(eq(agents.id, observed.agentId))
    .limit(1);
  if (!owner) return false;
  const boundary = productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, owner.taskId, async (ownerTx) => {
        const cleared = await ownerTx
          .update(agents)
          .set({ worktreePath: "" })
          .where(
            and(
              eq(agents.id, observed.agentId),
              eq(agents.runtimeId, observed.runtimeId),
              eq(agents.state, observed.agentState),
              eq(agents.worktreePath, observed.worktreePath),
              eq(agents.executionGeneration, observed.executionGeneration),
              observed.spawnIncarnationId === null
                ? isNull(agents.turnIncarnationId)
                : eq(agents.turnIncarnationId, observed.spawnIncarnationId),
              // A blank path also serves as the durable cleanup receipt. Keep
              // the retry token until the exact-owner effect has finished all
              // its work (including artifacts and any requested session purge).
              // The task boundary serializes this check with effect arming.
              notExists(
                ownerTx
                  .select({ id: taskEffects.id })
                  .from(taskEffects)
                  .where(
                    and(
                      eq(taskEffects.taskId, owner.taskId),
                      eq(taskEffects.target, String(observed.agentId)),
                      ne(taskEffects.state, "succeeded"),
                      or(
                        and(
                          eq(taskEffects.effectKind, "worktree_cleanup"),
                          sql`${taskEffects.payload}->>'runtimeId' = ${observed.runtimeId}`,
                          sql`${taskEffects.payload}->>'worktreePath' = ${observed.worktreePath}`,
                          sql`${taskEffects.payload}->>'spawnIncarnationId' IS NOT DISTINCT FROM ${observed.spawnIncarnationId}::text`,
                          // A recycle-confirmed closure owner may advance by one.
                          inArray(sql<string>`${taskEffects.payload}->>'executionGeneration'`, [
                            String(observed.executionGeneration),
                            String(observed.executionGeneration - 1),
                          ]),
                        ),
                        and(
                          eq(taskEffects.effectKind, "runtime_stop"),
                          eq(taskEffects.runtimeId, observed.runtimeId),
                          eq(taskEffects.executionGeneration, observed.executionGeneration),
                          observed.spawnIncarnationId === null
                            ? isNull(taskEffects.spawnIncarnationId)
                            : eq(taskEffects.spawnIncarnationId, observed.spawnIncarnationId),
                          sql`${taskEffects.payload}->'workspaceRetention'->>'worktreePath' = ${observed.worktreePath}`,
                        ),
                      ),
                    ),
                  ),
              ),
              // A large terminal teardown can still be arming owner effects.
              notExists(
                ownerTx
                  .select({ id: taskEffects.id })
                  .from(taskEffects)
                  .innerJoin(
                    taskStates,
                    and(
                      eq(taskStates.taskId, taskEffects.taskId),
                      eq(taskStates.cycle, taskEffects.originCycle),
                    ),
                  )
                  .where(
                    and(
                      eq(taskEffects.taskId, owner.taskId),
                      eq(taskEffects.effectKind, "db_repair"),
                      eq(taskEffects.target, owner.taskId),
                      eq(taskStates.phase, "closed"),
                      ne(taskEffects.state, "succeeded"),
                      sql`${taskEffects.payload}->>'repairKey' = ${terminalTeardownBackfillKey(owner.taskId)}`,
                    ),
                  ),
              ),
            ),
          )
          .returning();
        // No task view reads `worktreePath`: the clear invalidates nothing.
        return { value: cleared.length === 1, sources: [] };
      }),
    ),
    [owner.taskId],
  );
}

/**
 * A byte total that knows whether it was actually measured.
 *
 * The sweeper enumerates with `includeSizes: false`, so `sizeBytes` is normally
 * `null` and every total here is unmeasured. Summing nulls to `0` and printing
 * "0 bytes reclaimable" would be a lie in the most misleading direction — it
 * reads as "nothing to clean" when it means "nobody looked".
 */
export interface ByteTally {
  /** Sum over entries that reported a size. */
  measuredBytes: number;
  /** How many entries reported a size. */
  measured: number;
  /** How many entries did not (`sizeBytes: null`). */
  unmeasured: number;
}

export interface SweepSummary {
  retainedRecordsAttempted: number;
  retainedRecordsRetired: number;
  /**
   * Retirable metadata records left for a later run by the cap. Counts only
   * runtimes whose metadata inventory was listed and whose directory scan
   * completed.
   */
  retainedRecordsDeferred: number;
  /**
   * Listed directories held for metadata cleanup, attempted or deferred. They
   * stay outside ordinary size/cap tallies and are never ordinary deletes.
   */
  retainedPathsListed: number;
  /** Whether this run asked the runtimes to size the tree. */
  includeSizes: boolean;
  runtimesQueried: number;
  runtimesFailed: number;
  entriesSeen: number;
  unparsedSeen: number;
  /** Largest owner-id join in this run. Protocol v7 bounds it to 512. */
  maxDbOwnerIdsPerPage: number;
  /** Everything classified sweepable, before the per-run cap. */
  sweepable: number;
  sweepableBytes: ByteTally;
  /** Actually deleted. */
  deleted: number;
  deletedBytes: ByteTally;
  /**
   * Sweepable, but the runtime reported no usable path for it — inconsistent
   * with the `repo`/`agentId` it was enumerated under. Identified but
   * deliberately not deleted: skipping beats guessing.
   */
  skippedUndeletable: number;
  skippedUndeletableBytes: ByteTally;
  /** Sweepable but left for the next run by the per-run cap. */
  truncatedByCap: number;
  /**
   * Deletes the runtime rejected or could not finish — a disk condition, not a
   * classification one. These repeat every run until the cause is cleared, so
   * the count belongs in the summary: without it a sweep that reclaimed nothing
   * and a sweep that had nothing to reclaim print the same `deleted 0 dir(s)`.
   */
  deleteFailed: number;
  /**
   * Candidates whose owner or verdict changed between the scan and the send,
   * so no `RemoveWorktree` went out. The runtime does not arbitrate execution
   * ownership, so this reread is the only fence between a stale verdict and a
   * replacement execution's files.
   */
  ownerChangedBeforeDelete: number;
  /**
   * Directories a sweep decision named but {@link sweepDecisionIsSafe} refused —
   * always a classification bug (a live agent's tree), never a disk condition.
   * Non-zero means someone taught the classifier something wrong; the sweep logs
   * each one at `error` and keeps the directory.
   */
  invariantBlocked: number;
  kept: number;
  /** Largest retained global best-candidate set. Hard-capped at 50. */
  peakCandidatesRetained: number;
  /**
   * Kept trees eligible for their project's cleanup command — retired owner, not
   * yet cleaned, usable path, command configured — counted BEFORE the per-runtime
   * cap. This is the denominator: a `cleaned` of zero means one thing when
   * nothing was eligible and something else entirely when 20 were.
   */
  cleanDiscovered: number;
  /** Of the discovered, how many this pass actually tried. Bounded by the cap. */
  cleanAttempted: number;
  /** `cleanDiscovered - cleanAttempted` — waiting for a later pass, not broken. */
  cleanDeferredByCap: number;
  /**
   * Kept trees whose owner is finished with them but whose project configured no
   * cleanup command. Not a fault: a project without a command is the default.
   * Counted because for eight days it was indistinguishable, in the log, from a
   * command that was configured and never fired.
   */
  cleanSkippedNoCommand: number;
  /**
   * Kept trees whose owning agent is finished with them and whose project has a
   * cleanup command — the command was launched on the runtime. Not deletions:
   * the directory stays, its build artifacts do not.
   */
  cleaned: number;
  /** The send threw. The claim was released; the tree is eligible again. */
  cleanFailed: number;
  /** Another path won the claim, or the owner moved between scan and claim. */
  cleanNotClaimed: number;
  /**
   * The project's command was empty at claim time. Reaching this after discovery
   * counted the tree as eligible means the command was cleared mid-pass.
   */
  cleanNoCommand: number;
  /**
   * Exact owner refs cleared after confirmed workspace/artifact absence or
   * successful deletion, excluding outstanding cleanup owners.
   * Paginated listing absence alone is never evidence for clearing a ref.
   */
  staleRefsCleared: number;
  /**
   * Local branches the runtimes deleted from their bare clones after a
   * completed directory pass (`PruneBranches`). Runtimes without
   * `prune_branches_v1`, an oversized keep set and a failed prune add nothing.
   */
  branchesPruned: number;
  /** Local branches a runtime tried and failed to delete. */
  branchPruneFailed: number;
  /** Clones a runtime left untouched as a whole during its prune. */
  branchPruneReposSkipped: number;
  /**
   * Runtimes whose prune failed as a whole: a rejected, timed-out or malformed
   * ACK. A skipped prune (no capability, oversized keep set, not dispatched)
   * is not a failure.
   */
  branchPruneRuntimesFailed: number;
}

function emptyTally(): ByteTally {
  return { measuredBytes: 0, measured: 0, unmeasured: 0 };
}

function addToTally(t: ByteTally, sizeBytes: number | null): void {
  if (sizeBytes === null) {
    t.unmeasured += 1;
  } else {
    t.measuredBytes += sizeBytes;
    t.measured += 1;
  }
}

function tallyOf(candidates: readonly SweepCandidate[]): ByteTally {
  const t = emptyTally();
  for (const c of candidates) addToTally(t, c.entry.sizeBytes);
  return t;
}

/**
 * Render a tally honestly. Never prints a bare "0 B" for unmeasured data — the
 * whole point of the nullable `sizeBytes` is that "not measured" and "empty" are
 * different facts.
 */
export function formatTally(t: ByteTally): string {
  if (t.measured === 0 && t.unmeasured === 0) return "0 B";
  if (t.measured === 0) return `size not measured (${String(t.unmeasured)} dir(s))`;
  const head = formatBytes(t.measuredBytes);
  if (t.unmeasured === 0) return head;
  return `${head} across ${String(t.measured)} dir(s), ${String(t.unmeasured)} more not measured`;
}

/** Row shape for the agent/task/project join the classifier needs. */
export interface AgentContext {
  agentState: AgentState;
  taskState: { phase: TaskPhase; finishedAt: Date | null; outcome: TaskOutcome | null } | null;
  /** `tasks.error_archived_at !== null` — the user dismissed this failure. */
  errorArchived: boolean;
  repoUrl?: string | null;
}

/**
 * Classify one enumerated directory. Pure — no IO — so the decision table is
 * directly testable.
 *
 * Order matters: the agent-state vetoes are checked FIRST so they override an
 * otherwise-sweepable terminal task. A task can be marked terminal while its
 * agent is still winding down on the runtime (the stop command is best-effort),
 * and deleting a tree out from under a live process is the one failure mode with
 * no recovery.
 *
 * A live agent (idle/working/blocked/dreaming) is always kept — it may still be
 * using the tree. An `errored` agent is kept ONLY while its task is still active
 * (non-terminal): errored is RECOVERABLE — the user can resume it
 * (quota_exceeded, nudge_loop, …) and its uncommitted work must survive. Once the
 * task is terminal there is nothing left to recover (a reopen re-cuts from the
 * branch, not the old tree), so an `errored` agent then ages off exactly like an
 * `unknown` one. This checks task terminality directly rather than relying on any
 * "terminal ⇒ unknown" invariant — not every terminal transition runs
 * `cleanupTaskWorktrees` after Result acceptance, so an errored agent can
 * outlive its task's terminal flip.
 */
export function classifyWorktree(
  ctx: AgentContext | undefined,
  now: number,
  graceMs: number,
): SweepDecision {
  if (ctx === undefined) return "sweep-orphan";
  if (ctx.agentState !== "unknown" && ctx.agentState !== "errored") return "keep-agent-live";
  if (ctx.taskState === null) return "keep-task-state-unavailable";
  if (ctx.agentState === "errored" && ctx.taskState.phase !== "closed")
    return "keep-agent-recoverable";
  // Remaining: `unknown` (any task), or `errored` on a terminal task.
  if (ctx.taskState.phase !== "closed") return "keep-task-active";
  // A failed task's tree is the user's to reclaim, at any age.
  // Archiving the failure IS that user action: `archiveFailure` reclaims the
  // trees itself, and this is the backstop for the reclaim that did not land
  // (runtime offline at the time, say).
  if (ctx.taskState.outcome === "error" && !ctx.errorArchived) return "keep-task-failed";
  if (ctx.taskState.finishedAt === null) return "keep-task-state-unavailable";
  if (now - ctx.taskState.finishedAt.getTime() < graceMs) return "keep-within-grace";
  return "sweep-aged";
}

function isSweepDecision(d: SweepDecision): boolean {
  return d === "sweep-orphan" || d === "sweep-aged";
}

/**
 * The invariant behind every delete this file performs: **a live agent's
 * directory is never deleted, and `hasGitdir: false` is a RANKING PROXY, never a
 * delete licence.**
 *
 * `classifyWorktree` does not read `hasGitdir` at all — only `sortCandidates`
 * does, to guess which orphans hold the bytes. The failure this guards is
 * someone later reading that proxy as a decision ("no gitdir ⇒ orphan ⇒ safe to
 * delete"), which would be right about a real abandoned worktree and catastrophic
 * about a scratch workspace: a repo-less agent's cwd has no
 * `.git` and never will, so EVERY working collab agent's directory looks like an
 * orphan under that shortcut. Deleting one is unrecoverable in a way a git
 * worktree is not — there is no branch to re-cut it from — and it happens under
 * a process that is still running against the path.
 *
 * So the check lives HERE, on the sweeper side where the deletion is issued,
 * rather than only in the classifier that a shortcut would bypass. It is
 * deliberately belt-and-braces: with `classifyWorktree` intact it can never fire,
 * and the day it does, the sweep says so loudly and keeps the directory.
 *
 * It re-derives each sweep verdict's PRECONDITIONS from the joined context rather
 * than trusting the verdict:
 *
 *   * `sweep-orphan` means "no `agents` row" — by construction, `classifyWorktree`
 *     returns it only for `ctx === undefined`. So a defined context paired with it
 *     is precisely the contradiction a `hasGitdir` shortcut produces, and the one
 *     that would delete a PARKED conversation's scratch dir (agent `unknown`, task
 *     `review`, no `.git`) if the check only looked at the agent state.
 *   * `sweep-aged` means a dead agent on a TERMINAL task with age evidence — all
 *     three, since a live agent may be using the tree, a non-terminal task's work
 *     is not finished, and a missing `finishedAt` is no evidence at all.
 *
 * The one case outside its reach is a genuine orphan (`ctx === undefined`): with
 * no row there is no state to veto with, which is exactly why `sweep-orphan`
 * requires the join to come back EMPTY rather than merely uninformative.
 */
export function sweepDecisionIsSafe(
  ctx: AgentContext | undefined,
  decision: SweepDecision,
): boolean {
  if (!isSweepDecision(decision)) return true;
  if (decision === "sweep-orphan") return ctx === undefined;
  if (ctx === undefined) return false;
  return (
    (ctx.agentState === "unknown" || ctx.agentState === "errored") &&
    ctx.taskState?.phase === "closed" &&
    ctx.taskState.finishedAt !== null &&
    (ctx.taskState.outcome !== "error" || ctx.errorArchived)
  );
}

/**
 * Corroborate the opaque runtime-reported path with its inventory entry.
 * The bucket is an opaque identifier, not a transformation of a URL.
 *
 * Defense in depth, NOT the security boundary. `RemoveWorktree` with `repoUrl`
 * omitted is "delete this absolute path", so the runtime is required to
 * canonicalise (resolving symlinks) and confine deletion to git worktrees or
 * an agent's scratch workspace under `<repos_dir>/agents/<id>/scratch`. The runtime
 * is the only side that knows `repos_dir` and can resolve symlinks against
 * the real filesystem.
 *
 * What this adds is a consistency check the control plane *can* make: the path a
 * runtime hands back must describe the same directory it just claimed to
 * enumerate. A mismatch means the enumeration and the deletion target have
 * diverged, and we decline rather than forward it.
 */
export function pathMatchesEntry(path: string, entry: WorktreeEntry): boolean {
  if (
    !path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((part) => part === "." || part === "..") ||
    !entry.repo ||
    entry.repo.includes("/")
  )
    return false;
  return (
    path.endsWith(`/worktrees/${entry.repo}/${String(entry.agentId)}`) ||
    (entry.repo === "agents" && isScratchWorkspacePath(path, entry.agentId))
  );
}

/**
 * Order the sweep candidates so the per-run cap reclaims the most valuable set.
 *
 * With sizes measured, biggest-first is straightforwardly right — the orphan set
 * is heavily skewed, a handful of trees holding most of the space.
 *
 * With sizes absent (the normal case: `includeSizes: false`, because a sizing walk
 * costs 155s) there is nothing to sort on, so we use two proxies:
 *   1. orphans (`hasGitdir: false`) first — empirically 180 of 305 entries on the
 *      real host, holding ~90% of the bytes, and the class nothing else will ever
 *      reclaim;
 *   2. then `agentId` ascending — ids are a global serial, so lower means older,
 *      which is the best staleness signal available without a timestamp.
 *
 * Mixed measured/unmeasured is treated as unmeasured throughout rather than
 * interleaved: a partial size ordering would rank measured entries against
 * proxies, which is worse than applying one consistent rule.
 */
export function sortCandidates(candidates: SweepCandidate[]): void {
  const allMeasured = candidates.every((c) => c.entry.sizeBytes !== null);
  if (allMeasured) {
    candidates.sort((a, b) => (b.entry.sizeBytes ?? 0) - (a.entry.sizeBytes ?? 0));
    return;
  }
  candidates.sort((a, b) => {
    const aOrphan = isLikelyOrphan(a.entry) ? 0 : 1;
    const bOrphan = isLikelyOrphan(b.entry) ? 0 : 1;
    if (aOrphan !== bOrphan) return aOrphan - bOrphan;
    return a.entry.agentId - b.entry.agentId;
  });
}

/**
 * The `hasGitdir: false` proxy for "orphan" from {@link sortCandidates}, minus
 * its one false positive.
 *
 * A repo-less agent workspace at `<repos>/agents/<agentId>/scratch` has no `.git` at
 * all and never will, so the raw flag ranks every one of them delete-first as
 * though they were the big never-reclaimed orphan class. They are not: they are
 * ordinary per-agent directories that reached the sweeper through the normal
 * aged-off path, and unlike a real git worktree they cannot be re-cut from a
 * branch if the delete turns out to be premature. Rank them with the rest.
 */
function isLikelyOrphan(entry: WorktreeEntry): boolean {
  return !entry.hasGitdir && !isScratchWorkspacePath(entry.path, entry.agentId);
}

interface RuntimeScanAccumulator {
  entriesSeen: number;
  unparsedSeen: number;
  unparsedNames: string[];
  maxDbOwnerIdsPerPage: number;
  sweepable: number;
  sweepableBytes: ByteTally;
  skippedUndeletable: number;
  skippedUndeletableBytes: ByteTally;
  invariantBlocked: number;
  kept: number;
  candidates: SweepCandidate[];
  /**
   * Kept trees this pass may shrink. Capped per runtime per pass: a cleanup
   * command is an arbitrary user command, and a goal task can leave hundreds of
   * finished validator trees on one runtime. Whatever does not fit is picked up
   * by the next pass — the claim makes a repeat attempt a no-op once a tree has
   * actually been cleaned.
   */
  cleanCandidates: WorkspaceCleanOwner[];
  /**
   * Every tree that met the eligibility test, cap or no cap. `cleanCandidates`
   * stops growing at {@link WORKTREE_SWEEP_MAX_CLEANS}; this does not, so the
   * summary can say how much work is waiting rather than only how much it took.
   */
  cleanDiscovered: number;
  /** Retired, uncleaned, usable path — but the project configured no command. */
  cleanSkippedNoCommand: number;
}

function emptyRuntimeScanAccumulator(): RuntimeScanAccumulator {
  return {
    entriesSeen: 0,
    unparsedSeen: 0,
    unparsedNames: [],
    maxDbOwnerIdsPerPage: 0,
    sweepable: 0,
    sweepableBytes: emptyTally(),
    skippedUndeletable: 0,
    skippedUndeletableBytes: emptyTally(),
    invariantBlocked: 0,
    kept: 0,
    candidates: [],
    cleanCandidates: [],
    cleanDiscovered: 0,
    cleanSkippedNoCommand: 0,
  };
}

function mergeTally(target: ByteTally, source: ByteTally): void {
  target.measuredBytes += source.measuredBytes;
  target.measured += source.measured;
  target.unmeasured += source.unmeasured;
}

function subtractTallies(total: ByteTally, ...parts: readonly ByteTally[]): ByteTally {
  const result = { ...total };
  for (const part of parts) {
    result.measuredBytes -= part.measuredBytes;
    result.measured -= part.measured;
    result.unmeasured -= part.unmeasured;
  }
  return result;
}

function retainBestCandidates(
  retained: SweepCandidate[],
  incoming: readonly SweepCandidate[],
): void {
  retained.push(...incoming);
  sortCandidates(retained);
  if (retained.length > WORKTREE_SWEEP_MAX_DELETES) {
    retained.splice(WORKTREE_SWEEP_MAX_DELETES);
  }
}

/**
 * Cleanup commands launched per runtime per pass. The command is arbitrary
 * shell, and a goal task can leave hundreds of finished validator trees on one
 * runtime; a cap keeps a sweep from launching a wall of processes on it. The
 * rest wait for the next pass.
 */
const WORKTREE_SWEEP_MAX_CLEANS = 20;

function cursorDigest(cursor: string): string {
  return createHash("sha256").update(cursor).digest("base64url");
}

interface SweepOwners {
  pathsById: Map<number, { runtimeId: string | null; path: string }>;
  byId: Map<number, AgentContext>;
  ownersById: Map<number, SweepCandidate["expectedOwner"]>;
  repositories: Map<number, VerifiedGitRepository | null | undefined>;
  cleanContextById: Map<
    number,
    { retired: boolean; alreadyCleaned: boolean; hasCommand: boolean; owner: WorkspaceCleanOwner }
  >;
}

/** The `agents ⋈ tasks ⋈ projects` owner join plus composite task state for `ids`. */
async function loadSweepOwners(
  db: AppDbOrTx,
  runtimeId: string,
  ids: readonly number[],
): Promise<SweepOwners> {
  const rows = await db
    .select({
      agentId: agents.id,
      agentState: agents.state,
      runtimeId: agents.runtimeId,
      taskId: agents.taskId,
      taskErrorArchivedAt: tasks.errorArchivedAt,
      cleanupCommand: projects.cleanupCommand,
      executionRepo: agents.executionRepo,
      errorType: agents.errorType,
      worktreePath: agents.worktreePath,
      executionGeneration: agents.executionGeneration,
      spawnIncarnationId: agents.turnIncarnationId,
      shutdownRequestedAt: agents.shutdownRequestedAt,
      stopReason: agents.stopReason,
      validatorRecycleStopConfirmedAt: agents.validatorRecycleStopConfirmedAt,
      lastSpawnAt: agents.lastSpawnAt,
      workspaceCleanedAt: agents.workspaceCleanedAt,
    })
    .from(agents)
    .leftJoin(tasks, eq(tasks.id, agents.taskId))
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(inArray(agents.id, [...ids]));

  const taskIds = [...new Set(rows.map((row) => row.taskId))];
  if (taskIds.length > WORKTREE_SWEEP_PAGE_SIZE) {
    throw new Error("ListWorktrees page exceeded the bounded task-state join size");
  }
  const stateRows =
    taskIds.length === 0
      ? []
      : await db.select().from(taskStates).where(inArray(taskStates.taskId, taskIds));
  const sweepStateByTaskId = new Map<string, NonNullable<AgentContext["taskState"]>>();
  for (const row of stateRows) {
    try {
      const closure =
        row.outcome === null && row.closureCause === null
          ? null
          : taskClosureSchema.parse({ outcome: row.outcome, cause: row.closureCause });
      const state = {
        revision: row.lifecycleVersion,
        cycle: row.cycle,
        phase: row.phase,
        outcome: row.outcome,
        closure,
        planGate: row.planGate,
        assessMode: row.assessMode,
        finishedAt: row.finishedAt,
      };
      if (checkTaskStateStructuralInvariants(state).length > 0) continue;
      sweepStateByTaskId.set(row.taskId, {
        phase: state.phase,
        finishedAt: state.finishedAt,
        outcome: state.outcome,
      });
    } catch {
      // Invalid rows stay absent and therefore classify as KEEP.
    }
  }

  const pathsById: SweepOwners["pathsById"] = new Map();
  const byId = new Map<number, AgentContext>();
  const ownersById = new Map<number, SweepCandidate["expectedOwner"]>();
  const repositories: SweepOwners["repositories"] = new Map();
  const cleanContextById = new Map<
    number,
    { retired: boolean; alreadyCleaned: boolean; hasCommand: boolean; owner: WorkspaceCleanOwner }
  >();
  for (const row of rows) {
    pathsById.set(row.agentId, { runtimeId: row.runtimeId, path: row.worktreePath });
    byId.set(row.agentId, {
      agentState: row.agentState,
      taskState: sweepStateByTaskId.get(row.taskId) ?? null,
      errorArchived: row.taskErrorArchivedAt !== null,
    });
    if (row.runtimeId !== runtimeId) continue;
    repositories.set(
      row.agentId,
      row.errorType === EXECUTION_REPO_INVALIDATED
        ? undefined
        : executionCleanupRepository(row.executionRepo),
    );
    cleanContextById.set(row.agentId, {
      retired: agentWorkspaceIsRetired({
        state: row.agentState,
        shutdownRequestedAt: row.shutdownRequestedAt,
        stopReason: row.stopReason,
        taskClosed: sweepStateByTaskId.get(row.taskId)?.phase === "closed",
        validatorRecycleStopConfirmedAt: row.validatorRecycleStopConfirmedAt,
        lastSpawnAt: row.lastSpawnAt,
      }),
      alreadyCleaned: row.workspaceCleanedAt !== null,
      hasCommand: (row.cleanupCommand?.trim() ?? "") !== "",
      owner: {
        agentId: row.agentId,
        runtimeId,
        worktreePath: row.worktreePath,
        executionGeneration: row.executionGeneration,
        spawnIncarnationId: row.spawnIncarnationId,
      },
    });
    if (row.spawnIncarnationId !== null) {
      ownersById.set(row.agentId, {
        agentId: String(row.agentId),
        executionGeneration: row.executionGeneration,
        spawnIncarnationId: row.spawnIncarnationId,
        observedRef: {
          agentId: row.agentId,
          runtimeId,
          worktreePath: row.worktreePath,
          executionGeneration: row.executionGeneration,
          spawnIncarnationId: row.spawnIncarnationId,
          agentState: row.agentState,
        },
      });
    }
  }
  return { pathsById, byId, ownersById, repositories, cleanContextById };
}

/**
 * Reread one candidate's owner right before its `RemoveWorktree` goes out.
 *
 * A pass scans every runtime and runs up to 20 cleanup commands per runtime
 * between classifying a tree and deleting it. In that window a follow-up can
 * reopen the task and respawn the agent into the same directory under a new
 * incarnation. The runtime deletes whatever the control plane names once
 * nothing runs there, so the verdict and the exact owner tuple must still hold
 * at the send. A spawn dispatched after this reread rides the same runtime
 * connection: if it lands first the runtime refuses the removal as live or
 * spawning.
 */
async function candidateStillSweepable(
  db: AppDbOrTx,
  c: {
    runtimeId: string;
    entry: { agentId: number };
    path: string;
    decision: string;
    repository: VerifiedGitRepository | null;
    expectedOwner?: {
      executionGeneration: number;
      spawnIncarnationId: string;
      observedRef?: { worktreePath: string; agentState: string };
    };
  },
  now: number,
): Promise<boolean> {
  const fresh = await loadSweepOwners(db, c.runtimeId, [c.entry.agentId]);
  const known = fresh.pathsById.get(c.entry.agentId);
  if (known && (known.runtimeId !== c.runtimeId || (known.path !== "" && known.path !== c.path)))
    return false;
  const ctx = fresh.byId.get(c.entry.agentId);
  const decision = classifyWorktree(ctx, now, WORKTREE_SWEEP_GRACE_MS);
  if (decision !== c.decision || !sweepDecisionIsSafe(ctx, decision)) return false;
  if (decision === "sweep-orphan") return true;
  if (!sameCleanupRepository(c.repository, fresh.repositories.get(c.entry.agentId))) return false;
  if (c.repository !== null && known?.path !== c.path) return false;
  const owner = fresh.ownersById.get(c.entry.agentId);
  const expected = c.expectedOwner;
  if (owner === undefined || expected === undefined) return false;
  return (
    owner.executionGeneration === expected.executionGeneration &&
    owner.spawnIncarnationId === expected.spawnIncarnationId &&
    owner.observedRef?.worktreePath === expected.observedRef?.worktreePath &&
    owner.observedRef?.agentState === expected.observedRef?.agentState
  );
}

async function classifyWorktreePage(
  db: AppDb,
  runtimeId: string,
  entries: readonly WorktreeEntry[],
  now: number,
  scan: RuntimeScanAccumulator,
): Promise<void> {
  if (entries.length === 0) return;
  const ids = [...new Set(entries.map((entry) => entry.agentId))];
  if (ids.length > WORKTREE_SWEEP_PAGE_SIZE) {
    throw new Error("ListWorktrees page exceeded the bounded DB owner join size");
  }
  scan.maxDbOwnerIdsPerPage = Math.max(scan.maxDbOwnerIdsPerPage, ids.length);
  const { pathsById, byId, ownersById, repositories, cleanContextById } = await loadSweepOwners(
    db,
    runtimeId,
    ids,
  );

  const pageCandidates: SweepCandidate[] = [];
  for (const entry of entries) {
    const known = pathsById.get(entry.agentId);
    // Each bounded page joins globally. Neither assignment to another
    // runtime nor a different path turns a surviving owner into an orphan.
    if (
      known &&
      (known.runtimeId !== runtimeId || (known.path !== "" && known.path !== entry.path))
    ) {
      scan.kept += 1;
      continue;
    }
    const ctx = byId.get(entry.agentId);
    const decision = classifyWorktree(ctx, now, WORKTREE_SWEEP_GRACE_MS);
    if (!isSweepDecision(decision)) {
      scan.kept += 1;
      // The backstop for every tree the prompt paths miss: a runtime offline
      // when its task closed, an agent that exited before anyone stopped it, a
      // worker stopped when its coordinator went. `keep-agent-live` never
      // qualifies — `agentWorkspaceIsRetired` requires a stopped row, which is
      // the same rule the stop paths read.
      // The runtime's CleanWorktree refuses scratch workspaces. The listed path
      // and the owner's stored path (the one the command carries) are both
      // checked before anything is counted.
      const cleanCtx = cleanContextById.get(entry.agentId);
      if (
        cleanCtx?.retired === true &&
        !isScratchWorkspacePath(entry.path, entry.agentId) &&
        !isScratchWorkspacePath(cleanCtx.owner.worktreePath, entry.agentId) &&
        !cleanCtx.alreadyCleaned &&
        cleanCtx.owner.worktreePath === entry.path &&
        pathMatchesEntry(entry.path, entry)
      ) {
        if (!cleanCtx.hasCommand) {
          scan.cleanSkippedNoCommand += 1;
        } else {
          // Discovery is counted before the cap, so the summary can tell "no
          // tree was eligible" apart from "the cap deferred the rest".
          scan.cleanDiscovered += 1;
          if (scan.cleanCandidates.length < WORKTREE_SWEEP_MAX_CLEANS) {
            scan.cleanCandidates.push(cleanCtx.owner);
          }
        }
      }
      continue;
    }
    if (!sweepDecisionIsSafe(ctx, decision)) {
      scan.invariantBlocked += 1;
      scan.kept += 1;
      console.error(
        `[worktree-sweep] INVARIANT VIOLATION: runtime ${runtimeId} dir ${entry.repo}/${String(entry.agentId)} ` +
          `classified "${decision}" with agent=${ctx?.agentState ?? "no-row"} phase=${ctx?.taskState?.phase ?? "unavailable"} ` +
          `finishedAt=${ctx?.taskState?.finishedAt?.toISOString() ?? "null"} — refusing deletion.`,
      );
      continue;
    }
    scan.sweepable += 1;
    addToTally(scan.sweepableBytes, entry.sizeBytes);
    const repository = ctx ? repositories.get(entry.agentId) : null;
    if (
      !pathMatchesEntry(entry.path, entry) ||
      repository === undefined ||
      (repository !== null && pathsById.get(entry.agentId)?.path !== entry.path)
    ) {
      scan.skippedUndeletable += 1;
      addToTally(scan.skippedUndeletableBytes, entry.sizeBytes);
      continue;
    }
    pageCandidates.push({
      runtimeId,
      entry,
      decision,
      path: entry.path,
      repository,
      expectedOwner: ownersById.get(entry.agentId),
    });
  }
  retainBestCandidates(scan.candidates, pageCandidates);
}

/** Snapshot bounded batches before the exact-path runtime round trip. A
 * successful listing is required to reach here, but cannot prove absence.
 */
async function reconcileMissingWorktreeRefs(
  db: AppDb,
  runtimeId: string,
  check: (paths: string[]) => Promise<CommandAckMessage["result"]>,
  summary: SweepSummary,
): Promise<void> {
  let afterId = 0;
  for (let page = 0; page < WORKTREE_SWEEP_MAX_CURSOR_PAGES; page += 1) {
    const rows = await db
      .select({
        agentId: agents.id,
        worktreePath: agents.worktreePath,
        executionGeneration: agents.executionGeneration,
        spawnIncarnationId: agents.turnIncarnationId,
        agentState: agents.state,
      })
      .from(agents)
      .where(
        and(
          eq(agents.runtimeId, runtimeId),
          eq(agents.state, "unknown"),
          ne(agents.worktreePath, ""),
          gt(agents.id, afterId),
        ),
      )
      .orderBy(asc(agents.id))
      .limit(LIST_WORKTREES_MAX_CHECK_PATHS);
    const last = rows.at(-1);
    if (!last) return;
    afterId = last.agentId;
    const paths = [...new Set(rows.map((row) => row.worktreePath))];
    const result = parseWorktreePathCheckResult(await check(paths), paths);
    // A listing without explicit absence evidence cannot clear a reference.
    if (result.missingPaths === undefined) return;
    // A missing cwd can still own artifacts needed by a future terminal
    // cleanup, even if no cleanup effect has been armed yet.
    const clearable = new Set(result.artifactFreePaths ?? []);
    for (const row of rows) {
      if (
        clearable.has(row.worktreePath) &&
        (row.worktreePath.endsWith(`/${String(row.agentId)}`) ||
          isScratchWorkspacePath(row.worktreePath, row.agentId)) &&
        (await clearObservedWorktreeRef(db, { ...row, runtimeId }))
      ) {
        summary.staleRefsCleared += 1;
      }
    }
    if (rows.length < LIST_WORKTREES_MAX_CHECK_PATHS) return;
  }
  console.warn(`[worktree-sweep] runtime ${runtimeId}: exact path check reached batch cap`);
}

/**
 * Discover and clean worktrees on the selected runtime.
 * An explicit unscoped call visits all locally connected runtimes.
 */
export async function sweepWorktrees(
  db: AppDb,
  options: {
    runtimeId?: string;
    now?: Date;
    authority?: SessionAuthority;
    admission?: SchedulerAdmissionHooks;
  } = {},
): Promise<SweepSummary> {
  db = withSchedulerAdmission(db, options.admission);
  const dispatchFence = options.admission
    ? Object.assign(
        async (dispatch: () => void) => {
          await db.transaction(async (tx) => {
            await options.admission?.beforeCommit?.(tx);
            dispatch();
          });
        },
        {
          policy: options.admission.witness
            ? schedulerDispatchPolicy.descriptor(options.admission.witness)
            : undefined,
        },
      )
    : undefined;
  const now = (options.now ?? new Date()).getTime();
  const runtimeIds = options.runtimeId ? [options.runtimeId] : getConnectedRuntimeIds();

  const summary: SweepSummary = {
    retainedRecordsAttempted: 0,
    retainedRecordsRetired: 0,
    retainedRecordsDeferred: 0,
    retainedPathsListed: 0,
    includeSizes: SWEEP_INCLUDE_SIZES,
    runtimesQueried: 0,
    runtimesFailed: 0,
    entriesSeen: 0,
    unparsedSeen: 0,
    maxDbOwnerIdsPerPage: 0,
    sweepable: 0,
    sweepableBytes: emptyTally(),
    deleted: 0,
    deletedBytes: emptyTally(),
    skippedUndeletable: 0,
    skippedUndeletableBytes: emptyTally(),
    truncatedByCap: 0,
    deleteFailed: 0,
    ownerChangedBeforeDelete: 0,
    invariantBlocked: 0,
    kept: 0,
    peakCandidatesRetained: 0,
    cleanDiscovered: 0,
    cleanAttempted: 0,
    cleanDeferredByCap: 0,
    cleanSkippedNoCommand: 0,
    cleaned: 0,
    cleanFailed: 0,
    cleanNotClaimed: 0,
    cleanNoCommand: 0,
    staleRefsCleared: 0,
    branchesPruned: 0,
    branchPruneFailed: 0,
    branchPruneReposSkipped: 0,
    branchPruneRuntimesFailed: 0,
  };

  const candidates: SweepCandidate[] = [];
  // Metadata candidates wait until every runtime's directory demand is known,
  // so the cap can be split between both inventories. At most the cap in total.
  const retainedBatches: { runtimeId: string; candidates: RetainedCandidate[] }[] = [];
  let retainedHeld = 0;
  let retainedEligible = 0;
  // Runtimes whose directory pass completed, in visit order. Only these prune.
  const prunableRuntimeIds: string[] = [];

  for (const runtimeId of runtimeIds) {
    const budget = WORKTREE_SWEEP_MAX_DELETES - retainedHeld;
    let retained: RetainedCandidate[] = [];
    let eligible = 0;
    if (budget > 0 && runtimeHasCapability(runtimeId, RETAINED_METADATA_CAPABILITY)) {
      try {
        ({ candidates: retained, eligible } = await listRetainedCandidates(
          db,
          runtimeId,
          options,
          dispatchFence,
          budget,
          WORKTREE_SWEEP_MAX_CURSOR_PAGES,
        ));
      } catch (err) {
        if (err instanceof WakeupLeaseLostError || err instanceof SessionSupersededError) throw err;
        console.warn(
          `[worktree-sweep] runtime ${runtimeId}: retained metadata inventory failed`,
          err,
        );
      }
    }
    // A held candidate's directory stays out of ordinary classification even
    // when the split defers the candidate: it waits for a later metadata run
    // rather than escaping through RemoveWorktree.
    const retainedPaths = new Set(
      retained.flatMap((c) => (c.entry.kind === "workspace" ? [c.entry.path] : [])),
    );
    let overlaps = 0;
    const scan = emptyRuntimeScanAccumulator();
    // Store fixed-size digests rather than retaining up to 2 KiB per opaque
    // cursor. The page-count cap bounds this set even for a hostile runtime.
    const seenCursorDigests = new Set<string>();
    let cursor: string | undefined;
    let completed = false;

    try {
      for (let pageNumber = 0; pageNumber < WORKTREE_SWEEP_MAX_CURSOR_PAGES; pageNumber += 1) {
        const ack = await sendRuntimeCommand(
          runtimeId,
          listWorktreesCommand({
            includeSizes: SWEEP_INCLUDE_SIZES,
            pageSize: WORKTREE_SWEEP_PAGE_SIZE,
            ...(cursor !== undefined ? { cursor } : {}),
          }),
          undefined,
          options.authority,
          undefined,
          undefined,
          dispatchFence,
        );
        const parsed = listWorktreesResultSchema.safeParse(ack.result);
        if (!parsed.success) {
          throw new Error(`malformed ListWorktrees page: ${parsed.error.message}`);
        }
        const page = parsed.data;
        if (page.missingPaths !== undefined) {
          throw new Error(
            "ListWorktrees returned an exact path check instead of an enumeration page",
          );
        }
        const pageRecords = page.entries.length + page.unparsed.length;
        scan.entriesSeen += page.entries.length;
        scan.unparsedSeen += page.unparsed.length;
        for (const item of page.unparsed) {
          if (scan.unparsedNames.length >= WORKTREE_SWEEP_UNPARSED_LOG_LIMIT) break;
          scan.unparsedNames.push(`${item.repo}/${item.name}`);
        }
        const ordinary = page.entries.filter((e) => !retainedPaths.has(e.path));
        overlaps += page.entries.length - ordinary.length;
        await classifyWorktreePage(db, runtimeId, ordinary, now, scan);

        if (page.nextCursor === null) {
          completed = true;
          break;
        }
        if (pageRecords === 0) {
          throw new Error("ListWorktrees returned an empty page with a continuation cursor");
        }
        const nextCursorDigest = cursorDigest(page.nextCursor);
        if (page.nextCursor === cursor || seenCursorDigests.has(nextCursorDigest)) {
          throw new Error("ListWorktrees continuation cursor did not make progress");
        }
        seenCursorDigests.add(nextCursorDigest);
        cursor = page.nextCursor;
      }
      if (!completed) {
        throw new Error(
          `ListWorktrees exceeded ${String(WORKTREE_SWEEP_MAX_CURSOR_PAGES)} continuation pages`,
        );
      }
    } catch (err) {
      if (err instanceof WakeupLeaseLostError || err instanceof SessionSupersededError) throw err;
      // A partial scan has no deletion authority. Drop every candidate and
      // partial total from this runtime; the next sweep starts from page one.
      console.warn(`[worktree-sweep] runtime ${runtimeId}: ListWorktrees failed —`, err);
      summary.runtimesFailed += 1;
      continue;
    }

    try {
      await reconcileMissingWorktreeRefs(
        db,
        runtimeId,
        async (checkPaths) => {
          const ack = await sendRuntimeCommand(
            runtimeId,
            listWorktreesCommand({ pageSize: 1, checkPaths }),
            undefined,
            options.authority,
            undefined,
            undefined,
            dispatchFence,
          );
          return ack.result;
        },
        summary,
      );
    } catch (err) {
      if (err instanceof WakeupLeaseLostError || err instanceof SessionSupersededError) throw err;
      console.warn(`[worktree-sweep] runtime ${runtimeId}: exact path check failed —`, err);
    }

    summary.retainedPathsListed += overlaps;
    if (retained.length > 0) retainedBatches.push({ runtimeId, candidates: retained });
    retainedHeld += retained.length;
    retainedEligible += eligible;
    summary.runtimesQueried += 1;
    summary.entriesSeen += scan.entriesSeen;
    summary.unparsedSeen += scan.unparsedSeen;
    summary.maxDbOwnerIdsPerPage = Math.max(
      summary.maxDbOwnerIdsPerPage,
      scan.maxDbOwnerIdsPerPage,
    );
    summary.sweepable += scan.sweepable;
    mergeTally(summary.sweepableBytes, scan.sweepableBytes);
    summary.skippedUndeletable += scan.skippedUndeletable;
    mergeTally(summary.skippedUndeletableBytes, scan.skippedUndeletableBytes);
    summary.invariantBlocked += scan.invariantBlocked;
    summary.kept += scan.kept;
    summary.cleanDiscovered += scan.cleanDiscovered;
    summary.cleanAttempted += scan.cleanCandidates.length;
    summary.cleanDeferredByCap += scan.cleanDiscovered - scan.cleanCandidates.length;
    summary.cleanSkippedNoCommand += scan.cleanSkippedNoCommand;
    // Sequential on purpose. Each of these launches a process on the runtime,
    // and the point of the cap is to not hand it a burst of them.
    const runtimeOutcomes: Record<WorkspaceCleanOutcome, number> = {
      cleaned: 0,
      failed: 0,
      not_claimed: 0,
      no_command: 0,
    };
    for (const owner of scan.cleanCandidates) {
      runtimeOutcomes[
        await cleanAgentWorkspace(db, owner, {
          authority: options.authority,
          admission: options.admission,
          now: options.now,
        })
      ] += 1;
    }
    summary.cleaned += runtimeOutcomes.cleaned;
    summary.cleanFailed += runtimeOutcomes.failed;
    summary.cleanNotClaimed += runtimeOutcomes.not_claimed;
    summary.cleanNoCommand += runtimeOutcomes.no_command;
    // Per runtime, deliberately. A pass-wide test would be cancelled by any
    // other runtime cleaning anything, and "one runtime reclaims nothing, ever"
    // is precisely the condition worth shouting about.
    if (scan.cleanCandidates.length > 0 && runtimeOutcomes.cleaned === 0) {
      console.warn(
        `[worktree-sweep] runtime ${runtimeId}: ${String(scan.cleanCandidates.length)} eligible kept tree(s) ` +
          `and NONE were cleaned — failed ${String(runtimeOutcomes.failed)}, ` +
          `unclaimed ${String(runtimeOutcomes.not_claimed)}, ` +
          `no-command ${String(runtimeOutcomes.no_command)}. ` +
          `A configured cleanup command that never runs reclaims nothing.`,
      );
    }
    prunableRuntimeIds.push(runtimeId);
    retainBestCandidates(candidates, scan.candidates);
    summary.peakCandidatesRetained = Math.max(summary.peakCandidatesRetained, candidates.length);

    if (scan.unparsedSeen > 0) {
      console.warn(
        `[worktree-sweep] runtime ${runtimeId}: ${String(scan.unparsedSeen)} unparsed worktree dir(s), left untouched. ` +
          `First ${String(scan.unparsedNames.length)}: ${scan.unparsedNames.join(", ")}`,
      );
    }
    if (scan.skippedUndeletable > 0) {
      console.warn(
        `[worktree-sweep] runtime ${runtimeId}: ${String(scan.skippedUndeletable)} sweepable dir(s) ` +
          `(${formatTally(scan.skippedUndeletableBytes)}) had a path that does not match its entry — not deleting.`,
      );
    }
  }

  if (summary.skippedUndeletable > 0) {
    console.warn(
      `[worktree-sweep] ${String(summary.skippedUndeletable)} sweepable dir(s) ` +
        `(${formatTally(summary.skippedUndeletableBytes)}) had no usable path from the runtime — ` +
        `identified but not reclaimed (skipping beats guessing).`,
    );
  }

  // Every retained command attempt takes a slot, including rejections: a
  // failed ACK does not prove that the runtime did no filesystem work. Session
  // or lease loss here aborts the run before any directory delete goes out.
  const split = splitSweepCap(retainedHeld, candidates.length);
  let metadataBudget = split.metadata;
  for (const batch of retainedBatches) {
    const attempt = batch.candidates.slice(0, metadataBudget);
    if (attempt.length === 0) break;
    metadataBudget -= attempt.length;
    summary.retainedRecordsAttempted += attempt.length;
    summary.retainedRecordsRetired += await reconcileRetainedCandidates(
      db,
      batch.runtimeId,
      options,
      attempt,
    );
  }
  summary.retainedRecordsDeferred = retainedEligible - summary.retainedRecordsAttempted;
  candidates.splice(split.directories);
  const retainedTally = tallyOf(candidates);
  const truncatedTally = subtractTallies(
    summary.sweepableBytes,
    summary.skippedUndeletableBytes,
    retainedTally,
  );
  summary.truncatedByCap = Math.max(
    0,
    summary.sweepable - summary.skippedUndeletable - candidates.length,
  );

  for (const c of candidates) {
    try {
      // The runtime resolves the opaque path against its own store evidence.
      if (c.decision !== "sweep-orphan" && !c.expectedOwner) {
        throw new Error(
          `row-derived worktree deletion missing owner for agent ${String(c.entry.agentId)}`,
        );
      }
      if (!(await candidateStillSweepable(db, c, now))) {
        summary.ownerChangedBeforeDelete += 1;
        continue;
      }
      // Only a true orphan has no surviving execution identity. Every aged
      // agent row sends its exact owner tuple, revalidated just above.
      await sendRuntimeCommand(
        c.runtimeId,
        c.expectedOwner
          ? removeWorktreeCommand(c.repository ?? undefined, c.path, c.expectedOwner)
          : removeOrphanWorktreeCommand(c.path),
        undefined,
        options.authority,
        undefined,
        undefined,
        Object.assign(
          (dispatch: () => void) => fenceSweepDeletion(db, c, now, options.admission, dispatch),
          {
            policy: worktreeSweepDispatchPolicy.descriptor({
              c,
              now,
              admission: options.admission?.witness,
            }),
          },
        ),
      );
      summary.deleted += 1;
      addToTally(summary.deletedBytes, c.entry.sizeBytes);
      // Blank the exact DB owner ref for the tree we just deleted so it cannot
      // be handed out as a cwd. Runtime, state, observed path, generation, and
      // spawn incarnation all CAS; an orphan has no row, and a replacement
      // defeats the clear, as does an outstanding cleanup owner. Covers
      // errored-on-terminal rows the reconcile skips.
      if (
        c.expectedOwner?.observedRef &&
        (await clearObservedWorktreeRef(db, c.expectedOwner.observedRef))
      ) {
        summary.staleRefsCleared += 1;
      }
    } catch (err) {
      if (err instanceof WakeupLeaseLostError || err instanceof SessionSupersededError) throw err;
      summary.deleteFailed += 1;
      console.warn(`[worktree-sweep] remove ${c.path} on runtime ${c.runtimeId} failed —`, err);
    }
  }

  // A runtime whose directory pass completed prunes only now, once every
  // worktree action of the pass has settled its ACK: the runtime never deletes
  // a branch a registered worktree has checked out, so the removals above are
  // what release an aged task's branch. A failed prune costs disk, not
  // correctness: it warns, counts and the sweep goes on. That includes an ACK
  // timeout, which leaves the socket current; a superseded session still fails
  // the next fenced send or write. Every other session loss and lease loss
  // propagates.
  for (const runtimeId of prunableRuntimeIds) {
    try {
      const prune = await pruneRuntimeBranches(db, runtimeId, {
        authority: options.authority,
        dispatchFence,
      });
      if (prune.status === "pruned") {
        summary.branchesPruned += prune.result.deleted;
        summary.branchPruneFailed += prune.result.failed;
        summary.branchPruneReposSkipped += prune.result.reposSkipped;
      }
    } catch (err) {
      if (
        !(err instanceof CommandAckTimeoutError) &&
        (err instanceof WakeupLeaseLostError || err instanceof SessionSupersededError)
      )
        throw err;
      summary.branchPruneRuntimesFailed += 1;
      console.warn(`[worktree-sweep] runtime ${runtimeId}: branch prune failed —`, err);
    }
  }
  console.info(
    `[worktree-sweep] deleted ${String(summary.deleted)} dir(s), ${formatTally(summary.deletedBytes)} reclaimed ` +
      `(${String(summary.sweepable)} sweepable, ${String(summary.kept)} kept, ` +
      `${String(summary.ownerChangedBeforeDelete)} skipped after the owner changed, ` +
      `${String(summary.cleaned)}/${String(summary.cleanAttempted)} kept tree(s) cleaned ` +
      `of ${String(summary.cleanDiscovered)} eligible, ` +
      `${String(summary.staleRefsCleared)} stale ref(s) nulled, ` +
      `${String(summary.branchesPruned)} branch(es) pruned with ` +
      `${String(summary.branchPruneFailed)} failed and ` +
      `${String(summary.branchPruneReposSkipped)} repo(s) skipped, ` +
      `${String(summary.branchPruneRuntimesFailed)} runtime prune(s) failed).`,
  );
  // Every outcome, not just the happy one. Printed unconditionally: the whole
  // point is that a zero here has to be readable as a specific zero.
  console.info(
    `[worktree-sweep] clean outcomes: cleaned ${String(summary.cleaned)}, ` +
      `failed ${String(summary.cleanFailed)}, ` +
      `unclaimed ${String(summary.cleanNotClaimed)}, no-command ${String(summary.cleanNoCommand)}, ` +
      `deferred-by-cap ${String(summary.cleanDeferredByCap)}, ` +
      `skipped-no-command ${String(summary.cleanSkippedNoCommand)}.`,
  );

  // A partial sweep must NEVER read as a completed one — say so explicitly.
  if (summary.retainedRecordsAttempted || summary.retainedRecordsDeferred) {
    console.info(
      `[worktree-sweep] retired ${String(summary.retainedRecordsRetired)}/${String(summary.retainedRecordsAttempted)} metadata records, ` +
        `${String(summary.retainedRecordsDeferred)} left for the next run by the cap; ` +
        `${String(summary.retainedPathsListed)} listed directories held for metadata cleanup`,
    );
  }
  if (summary.truncatedByCap > 0) {
    console.warn(
      `[worktree-sweep] TRUNCATED: ${String(summary.truncatedByCap)} sweepable dir(s) ` +
        `(${formatTally(truncatedTally)}) ` +
        `left for the next run by WORKTREE_SWEEP_MAX_DELETES=${String(WORKTREE_SWEEP_MAX_DELETES)}. ` +
        `This run did NOT reclaim everything it identified.`,
    );
  }
  if (summary.runtimesFailed > 0) {
    console.warn(
      `[worktree-sweep] ${String(summary.runtimesFailed)} runtime(s) failed to enumerate — ` +
        `their worktrees were not considered this run.`,
    );
  }
  // A delete that fails keeps failing: nothing here retries, and the next
  // attempt is a whole interval away. Say how many, so a directory that is
  // permanently stuck is visible as a count rather than only as a warn line
  // someone has to notice repeating.
  if (summary.deleteFailed > 0) {
    console.warn(
      `[worktree-sweep] ${String(summary.deleteFailed)} dir(s) were classified sweepable but the ` +
        `delete failed — see the warnings above. Not retried this run; they will be re-attempted ` +
        `on the next sweep and will keep failing until the cause is cleared.`,
    );
  }
  // Repeated in the run summary as well as per-directory: a classification bug
  // is the one finding here that is about the CODE rather than the disk, and it
  // must not be a line buried between two enumerations.
  if (summary.invariantBlocked > 0) {
    console.error(
      `[worktree-sweep] ${String(summary.invariantBlocked)} dir(s) were classified sweepable but ` +
        `blocked by the delete invariant — see the errors above. This is a classification bug: ` +
        `something is condemning directories their own agent/task context does not.`,
    );
  }

  return summary;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${String(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(1)} ${units[i] ?? "B"}`;
}

async function fenceSweepDeletion(
  db: AppDb,
  c: Parameters<typeof candidateStillSweepable>[1],
  now: number,
  admission?: SchedulerAdmissionHooks,
  dispatch?: () => void,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ taskId: agents.taskId })
      .from(agents)
      .where(eq(agents.id, c.entry.agentId))
      .limit(1);
    if (owner) {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, owner.taskId))
        .for(TASK_ROW_LOCK);
      await tx
        .select({ id: taskStates.taskId })
        .from(taskStates)
        .where(eq(taskStates.taskId, owner.taskId))
        .for("update");
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, c.entry.agentId))
        .for("update");
    }
    if (!(await candidateStillSweepable(tx, c, now)))
      throw new Error("Worktree owner changed before send");
    await admission?.beforeCommit?.(tx);
    dispatch?.();
  });
}

const worktreeSweepDispatchPolicy = defineDispatchPolicy(
  "worktree-sweep",
  z.object({
    c: z.object({
      runtimeId: z.string(),
      entry: z.object({ agentId: z.number().int() }),
      path: z.string(),
      decision: z.string(),
      repository: verifiedGitRepositorySchema.nullable(),
      expectedOwner: z
        .object({
          executionGeneration: z.number().int(),
          spawnIncarnationId: z.string(),
          observedRef: z.object({ worktreePath: z.string(), agentState: z.string() }).optional(),
        })
        .optional(),
    }),
    now: z.number(),
    admission: schedulerAdmissionSchema.optional(),
  }),
  async (context, { c, now, admission: witness }, dispatch) => {
    if (context.authority.runtimeId !== c.runtimeId)
      throw new Error("Worktree sweep runtime changed before send");
    const admission = witness && schedulerAdmissionFromWitness(context.db, witness);
    const db = admission ? withSchedulerAdmission(context.db, admission) : context.db;
    await fenceSweepDeletion(db, c, now, admission, dispatch);
  },
);
