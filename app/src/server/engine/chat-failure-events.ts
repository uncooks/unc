import { signedCommitsBaseMessage } from "@/lib/connection-label";
import { and, eq, inArray } from "drizzle-orm";
import type { ExternalFailureOperation } from "@/lib/chat-failure-operation";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import type { ControlEvent } from "@/server/db/json-types";
import { agents, taskEffects, tasks } from "@/server/db/schema";
import {
  collectTaskEventPublication,
  insertTaskEventRowIfAbsent,
  insertTaskEventRowsIfAbsent,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { Tx } from "@/server/task-state/tx";
import {
  forgeFailureReason,
  publicFailureReason,
  type forgeFailureDetail,
  type PublicFailureCause,
} from "./chat-failure-copy";
import { forgeChatFailureOwner } from "./chat-failure-stages/forge";
import { lockPushChatFailureProject, pushChatFailureOwner } from "./chat-failure-stages/push";

type ChatFailurePayload = Extract<
  ControlEvent,
  { type: "SystemPushFailed" | "SystemPublicationFailed" | "SystemExternalFailed" }
>;

interface ChatFailureEventInput {
  taskId: string;
  agentId: number | null;
  payload: ChatFailurePayload;
  dedupeKey: string;
}

export function insertChatFailureEvent(
  tx: AppDbOrTx,
  input: ChatFailureEventInput & { publication?: "caller" },
) {
  return insertTaskEventRowIfAbsent(tx, {
    ...input,
    eventType: input.payload.type,
    source: "system",
  });
}

/** Insert a fanout of deduped notices and register each winning row for commit publication. */
export function insertChatFailureEvents(tx: Tx, inputs: readonly ChatFailureEventInput[]) {
  return insertTaskEventRowsIfAbsent(
    tx,
    inputs.map((input) => ({
      ...input,
      eventType: input.payload.type,
      source: "system",
    })),
  );
}

interface WorktreeStatusFailure {
  taskId?: string;
  agentId: number;
  executionGeneration: number;
  spawnIncarnationId: string;
  runtimeId: string;
  cause: "git_command_failed" | "timeout";
}

/** The failed probe may finish after the agent's worktree is replaced. */
export async function recordWorktreeStatusFailure(
  db: AppDbOrTx,
  input: WorktreeStatusFailure,
): Promise<void> {
  const record = async (tx: AppDbOrTx) => {
    const [owner] = await tx
      .select({ taskId: agents.taskId })
      .from(agents)
      .where(
        and(
          eq(agents.id, input.agentId),
          input.taskId === undefined ? undefined : eq(agents.taskId, input.taskId),
          eq(agents.runtimeId, input.runtimeId),
          eq(agents.executionGeneration, input.executionGeneration),
          eq(agents.turnIncarnationId, input.spawnIncarnationId),
        ),
      )
      .for("update")
      .limit(1);
    if (!owner) return null;
    return insertChatFailureEvent(tx, {
      taskId: owner.taskId,
      agentId: input.agentId,
      payload: {
        type: "SystemExternalFailed",
        operation: "git_status",
        reason: publicFailureReason(input.cause),
      },
      dedupeKey: `worktree-status-failed:${input.agentId}:${input.executionGeneration}:${input.spawnIncarnationId}`,
      publication: "caller",
    });
  };
  // Signal processing already has a receipt transaction; publish on its commit.
  if (!("$client" in db)) {
    const result = await record(db);
    if (result?.inserted) await collectTaskEventPublication(db, result.row);
    return;
  }
  const result = await db.transaction(record);
  if (result?.inserted) await publishInsertedTaskEvent(db, result.row);
}

interface FailureOwner {
  taskId: string;
  agentId: number | null;
}

export type ChatFailureStageOwner = (
  tx: AppDbOrTx,
  effect: TaskEffectRow,
  notice: ChatFailureNotice,
) => Promise<FailureOwner | null>;

interface ChatFailureStageSpec {
  kinds: readonly TaskEffectKind[];
  lockPrefix?: typeof lockPushChatFailureProject;
  currentOwner: ChatFailureStageOwner;
  event: (reason: string) => ChatFailurePayload;
}

function forgeStage(
  kind: TaskEffectKind,
  operation: ExternalFailureOperation,
  lead?: string,
): ChatFailureStageSpec {
  return {
    kinds: [kind],
    currentOwner: (tx, effect, notice) => forgeChatFailureOwner(tx, effect, notice),
    event: (reason) => ({
      type: "SystemExternalFailed",
      operation,
      reason: lead ? `${lead} ${reason}` : reason,
    }),
  };
}

const failureStages = {
  push_pr: {
    kinds: ["git_push", "goal_reached_publish"],
    lockPrefix: lockPushChatFailureProject,
    currentOwner: (tx, effect, notice) => pushChatFailureOwner(tx, effect, notice),
    event: (reason) => ({
      type: "SystemPublicationFailed",
      reason: `Branch pushed, but the pull request could not be opened or recorded. ${reason}`,
    }),
  },
  goal_push_start: {
    kinds: ["goal_reached_publish"],
    lockPrefix: lockPushChatFailureProject,
    currentOwner: (tx, effect, notice) => pushChatFailureOwner(tx, effect, notice),
    event: (reason) => ({ type: "SystemPushFailed", reason }),
  },
  base_branch: forgeStage("base_branch_provision", "base_branch"),
  mergeability_check: forgeStage(
    "repository_mergeability_probe",
    "mergeability_check",
    "Could not verify mergeability.",
  ),
  lineage_check: forgeStage(
    "repository_lineage_probe",
    "lineage_check",
    "Could not verify which Result the merged pull request contains.",
  ),
  merge_reconcile: forgeStage(
    "provider_merge_reconcile",
    "merge_reconcile",
    "Could not reconcile the provider merge.",
  ),
  commit_refresh: forgeStage(
    "commit_artifact_reconcile",
    "commit_refresh",
    "Could not refresh the branch's commit list.",
  ),
} satisfies Record<string, ChatFailureStageSpec>;

type ChatFailureStage = keyof typeof failureStages;

export interface ChatFailureNotice {
  stage: ChatFailureStage;
  cause: PublicFailureCause;
  pushId: string | null;
  forgeDetail?: ReturnType<typeof forgeFailureDetail>;
  /**
   * Commit refresh attempted against this resolved base, including a null base;
   * for a goal push refused over signed commits, the branch with the rule.
   */
  baseBranch?: string | null;
}

/** Public reason persisted for effect-owned cards. */
export interface StoredFailureNotice {
  reason: string;
}

const forgeStageOperation = {
  push_pr: "open or record the pull request",
  base_branch: "set up the base branch",
  mergeability_check: "verify mergeability",
  lineage_check: "verify Result lineage",
  merge_reconcile: "reconcile the merge",
  commit_refresh: "refresh the commit list",
} as const;

const blockedStages: Partial<Record<TaskEffectKind, ChatFailureStage>> = {
  base_branch_provision: "base_branch",
  repository_mergeability_probe: "mergeability_check",
  repository_lineage_probe: "lineage_check",
  provider_merge_reconcile: "merge_reconcile",
  commit_artifact_reconcile: "commit_refresh",
};

interface BlockedEpisode {
  causeId: string | null;
  episode: number;
  /** Disposition of the admitted provider attempt that supplied the saved notice. */
  attemptDisposition?: "access" | "transient";
}

/** Acquire project prefixes in stable order before locking any task in the batch. */
export async function lockEffectFailurePrefixes(
  tx: AppDbOrTx,
  effects: readonly TaskEffectRow[],
  options: { noWait?: boolean } = {},
): Promise<void> {
  const prefixTaskIds = new Set<string>();
  for (const effect of effects) {
    const stage = Object.values<ChatFailureStageSpec>(failureStages).find(
      (spec) => spec.lockPrefix && spec.kinds.includes(effect.effectKind),
    );
    if (stage?.lockPrefix) prefixTaskIds.add(effect.taskId);
  }
  const taskIds = [...prefixTaskIds];
  if (!taskIds.length) return;
  const owners = await tx
    .selectDistinct({ projectId: tasks.projectId })
    .from(tasks)
    .where(inArray(tasks.id, taskIds))
    .orderBy(tasks.projectId);
  for (const { projectId } of owners)
    await failureStages.push_pr.lockPrefix(tx, projectId, options);
}

/** Only the transaction that won the terminal CAS can call this function. */
export async function emitEffectFailureNotice(
  tx: AppDbOrTx,
  wonRow: TaskEffectRow,
  blocked?: BlockedEpisode,
): Promise<void> {
  if (wonRow.state !== "dead") return;
  const stored = wonRow.failureNotice;
  if (stored && !("stage" in stored)) return;
  const attemptNotice = blocked?.attemptDisposition ? stored : undefined;
  const fallbackStage = blockedStages[wonRow.effectKind];
  const blockedStage = stored?.stage ?? fallbackStage;
  if (blocked && (!blocked.causeId || (!fallbackStage && !attemptNotice))) return;
  const notice: ChatFailureNotice | null =
    blocked && blockedStage
      ? {
          stage: blockedStage,
          cause:
            blocked.attemptDisposition === "transient" && attemptNotice
              ? attemptNotice.cause
              : "access_missing",
          pushId: stored?.pushId ?? null,
          baseBranch: stored?.baseBranch,
          forgeDetail: attemptNotice?.forgeDetail,
        }
      : stored;
  if (!notice) return;
  const spec: ChatFailureStageSpec = failureStages[notice.stage];
  if (!spec.kinds.includes(wonRow.effectKind)) return;
  const [current] = await tx
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.id, wonRow.id))
    .limit(1);
  if (current?.state !== "dead") return;
  const owner = await spec.currentOwner(tx, current, notice);
  if (!owner || owner.taskId !== current.taskId) return;
  const reason =
    notice.stage === "base_branch" && notice.cause === "signed_commits_required"
      ? signedCommitsBaseMessage(current.target)
      : notice.stage === "goal_push_start"
        ? notice.cause === "signed_commits_required" && notice.baseBranch
          ? signedCommitsBaseMessage(notice.baseBranch)
          : publicFailureReason(notice.cause)
        : forgeFailureReason({
            ...notice.forgeDetail,
            cause: notice.cause,
            operation: forgeStageOperation[notice.stage],
          });
  await insertChatFailureEvent(tx, {
    ...owner,
    payload: spec.event(reason),
    dedupeKey: blocked
      ? `effect-blocked:${current.id}:${blocked.causeId}:${String(blocked.episode)}`
      : notice.stage === "goal_push_start" && notice.pushId
        ? // The push's own refusal may already be in the chat.
          `git-push:${notice.pushId}`
        : `effect-failure:${current.id}:${notice.stage}`,
  });
}
