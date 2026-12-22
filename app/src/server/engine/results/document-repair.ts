import {
  goalDocumentRepairRecordSchema,
  type GoalDocumentRepairRecord,
} from "./goal-document-publication-schema";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  events,
  resultAttempts,
  resultItems,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { resolveDocumentGoalContextFromTask } from "@/server/engine/goal-document-staging";
import type { RepositoryResultObservation } from "./types";
import {
  repositoryMergeSatisfactionSchema,
  type ResultRepositoryMergeSatisfaction,
} from "./repository-merge-satisfaction-schema";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type Db = AppDb | Tx;

const repairEffectPayloadSchema = z
  .object({
    projectId: z.string().min(1),
    resultId: z.string().min(1),
    attemptId: z.string().min(1),
    repositoryMerge: repositoryMergeSatisfactionSchema,
  })
  .loose();

const repairPayloadSchema = z
  .object({
    type: z.literal("ResultDocumentRepairOpened"),
    resultId: z.string().min(1),
    attemptId: z.string().min(1),
    proposalRef: z.string().min(1),
    reason: z.string(),
    repairKind: z.enum(["partial_provider", "post_merge"]),
    confirmedProposalIds: z.array(z.string().min(1)),
    unresolvedProposalIds: z.array(z.string().min(1)),
    mergeCommitSha: z.string().min(1).nullable(),
    memoryHeads: z
      .array(
        z
          .object({
            stageId: z.string().min(1),
            revision: z.number().int().positive(),
            seq: z.number().int().positive(),
          })
          .strict(),
      )
      .optional(),
    memoryMessage: z.string().optional(),
    goalDocumentRepair: goalDocumentRepairRecordSchema.optional(),
    goalDocumentResubmission: z.literal(true).optional(),
    applicationEffectId: z.string().min(1).optional(),
    applicationGeneration: z.number().int().nonnegative().optional(),
  })
  .strict();

export type ResultDocumentRepairPayload = z.infer<typeof repairPayloadSchema>;

export interface RecordedResultDocumentRepair {
  eventId: string;
  taskId: string;
  payload: ResultDocumentRepairPayload;
}

export const RESULT_DOCUMENT_BASE_CONFLICT_MESSAGE = (documentRef: string) =>
  `The approved document changed after this proposal was created. Run \`doc get ${documentRef}\`, apply the change to that revision, create a new proposal with \`doc update\`, and submit a new Result.`;

/** The step after re-reading a goal tip that a stale proposal must be rebased onto. */
export const GOAL_TIP_RESUBMIT_NEXT_STEP =
  "apply your change to the goal tip with `doc update`, then submit the new proposal.";

function staleGoalTipMessage(ref: string, goalTipProposalRef: string, nextStep: string): string {
  return `${ref} is not based on the current goal tip ${goalTipProposalRef}. Run \`doc get ${goalTipProposalRef}\` and ${nextStep}`;
}

/**
 * A proposal applies only onto its base revision (or, staged at a goal, onto
 * the goal tip), and revisions only move forward, so a proposal on any other
 * base can never apply. `nextStep` tells the agent what to do after re-reading
 * the document.
 */
export function staleDocumentProposalBaseMessage(
  input:
    | { ref: string; goalTipProposalRef: string; nextStep: string }
    | {
        ref: string;
        documentRef: string;
        baseVersion: number | null;
        currentVersion: number | null;
        nextStep: string;
        goalTipProposalRef?: string;
      },
): string {
  if (!("documentRef" in input))
    return staleGoalTipMessage(input.ref, input.goalTipProposalRef, input.nextStep);
  if (input.goalTipProposalRef)
    return staleGoalTipMessage(input.ref, input.goalTipProposalRef, input.nextStep);
  const base =
    input.baseVersion === null
      ? "is a new-document proposal"
      : `is based on revision ${String(input.baseVersion)}`;
  const current =
    input.currentVersion === null
      ? `${input.documentRef} has no current revision`
      : `${input.documentRef} is at revision ${String(input.currentVersion)}`;
  return `${input.ref} ${base}, but ${current}. Run \`doc get ${input.documentRef}\` and ${input.nextStep}`;
}

export const RESULT_DOCUMENT_PARTIAL_PROVIDER_MESSAGE =
  "Some document changes were confirmed by their providers, but the Result could not finish. Those confirmed changes will not be sent again. Resolve the remaining conflict, create replacement proposals, and submit a new Result.";

export const resultDocumentPostmergeMessage = (mergeSha: string) =>
  `The code Result is merged at ${mergeSha}. Read the current document, resolve the change, create a replacement proposal, and submit a new Result.`;

/**
 * A post-merge memory repair's replacement carries the merged attempt's
 * documents forward. Document-conflict repairs replace their documents, and
 * goal-owned tasks publish through goal heads, so neither carries.
 */
export async function postmergeRepairCarriesDocuments(
  db: Db,
  task: Pick<
    typeof tasks.$inferSelect,
    "id" | "kind" | "projectId" | "goalTaskId" | "relatedTaskId"
  >,
  payload: ResultDocumentRepairPayload,
): Promise<boolean> {
  return (
    payload.repairKind === "post_merge" &&
    payload.memoryHeads !== undefined &&
    payload.goalDocumentRepair === undefined &&
    payload.goalDocumentResubmission === undefined &&
    (await resolveDocumentGoalContextFromTask(db, task)) === null
  );
}

export async function recordResultDocumentRepairOpened(
  tx: Tx,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    proposalRef: string;
    reason: string;
    repairKind: "partial_provider" | "post_merge";
    confirmedProposalIds: readonly string[];
    unresolvedProposalIds: readonly string[];
    mergeCommitSha: string | null;
    memoryHeads?: { stageId: string; revision: number; seq: number }[];
    memoryMessage?: string;
    goalDocumentRepair?: GoalDocumentRepairRecord;
    goalDocumentResubmission?: true;
    applicationEffectId?: string;
    applicationGeneration?: number;
  },
): Promise<RecordedResultDocumentRepair> {
  const [application] = await tx
    .select({ id: taskEffects.id, generation: taskEffects.resultDocumentGeneration })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.target, input.attemptId),
        eq(taskEffects.effectKind, "result_document_apply"),
      ),
    )
    .orderBy(
      desc(taskEffects.resultDocumentGeneration),
      desc(taskEffects.createdAt),
      desc(taskEffects.id),
    )
    .limit(1);
  const applicationEffectId =
    input.applicationEffectId ??
    (input.applicationGeneration === undefined ? application?.id : undefined);
  const applicationGeneration = input.applicationGeneration ?? application?.generation ?? undefined;
  const repairKey = `result-document-repair:${input.attemptId}${applicationEffectId ? `:${applicationEffectId}` : applicationGeneration !== undefined ? `:generation:${String(applicationGeneration)}` : ""}`;
  const payload: ResultDocumentRepairPayload = {
    type: "ResultDocumentRepairOpened",
    ...(applicationEffectId ? { applicationEffectId } : {}),
    ...(applicationGeneration !== undefined ? { applicationGeneration } : {}),
    resultId: input.resultId,
    attemptId: input.attemptId,
    proposalRef: input.proposalRef,
    reason: input.reason,
    repairKind: input.repairKind,
    confirmedProposalIds: [...input.confirmedProposalIds],
    unresolvedProposalIds: [...input.unresolvedProposalIds],
    mergeCommitSha: input.mergeCommitSha,
    ...(input.memoryHeads ? { memoryHeads: input.memoryHeads } : {}),
    ...(input.memoryMessage ? { memoryMessage: input.memoryMessage } : {}),
    ...(input.goalDocumentRepair ? { goalDocumentRepair: input.goalDocumentRepair } : {}),
    ...(input.goalDocumentResubmission ? { goalDocumentResubmission: true as const } : {}),
  };
  const inserted = await insertTaskEventRowIfAbsent(tx, {
    taskId: input.taskId,
    agentId: null,
    eventType: "ResultDocumentRepairOpened",
    source: "system",
    dedupeKey: repairKey,
    payload,
  });
  if (inserted.inserted) return { eventId: inserted.row.id, taskId: input.taskId, payload };
  const [existing] = await tx
    .select({ id: events.id, taskId: events.taskId, payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, repairKey)))
    .limit(1);
  const parsed = repairPayloadSchema.safeParse(existing?.payload);
  if (
    !existing ||
    !parsed.success ||
    parsed.data.resultId !== payload.resultId ||
    parsed.data.attemptId !== payload.attemptId ||
    JSON.stringify(parsed.data.memoryHeads) !== JSON.stringify(payload.memoryHeads) ||
    parsed.data.memoryMessage !== payload.memoryMessage ||
    JSON.stringify(parsed.data.goalDocumentRepair) !== JSON.stringify(payload.goalDocumentRepair) ||
    parsed.data.goalDocumentResubmission !== payload.goalDocumentResubmission ||
    parsed.data.proposalRef !== payload.proposalRef ||
    parsed.data.reason !== payload.reason ||
    parsed.data.repairKind !== payload.repairKind ||
    parsed.data.mergeCommitSha !== payload.mergeCommitSha ||
    parsed.data.confirmedProposalIds.length !== payload.confirmedProposalIds.length ||
    parsed.data.confirmedProposalIds.some(
      (proposalId, index) => proposalId !== payload.confirmedProposalIds[index],
    ) ||
    parsed.data.unresolvedProposalIds.length !== payload.unresolvedProposalIds.length ||
    parsed.data.unresolvedProposalIds.some(
      (proposalId, index) => proposalId !== payload.unresolvedProposalIds[index],
    )
  ) {
    throw new Error("Result document repair owner conflicts");
  }
  return { eventId: existing.id, taskId: existing.taskId, payload: parsed.data };
}

interface RecordedRepairOwner {
  taskId: string;
  attemptId: string;
  applicationEffectId?: string;
  applicationGeneration?: number;
}

function recordedResultDocumentRepairRow(db: Db, input: RecordedRepairOwner) {
  return db
    .select({ id: events.id, taskId: events.taskId, payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        eq(events.eventType, "ResultDocumentRepairOpened"),
        sql`${events.payload}->>'attemptId' = ${input.attemptId}`,
        input.applicationEffectId
          ? sql`(${events.payload}->>'applicationEffectId' = ${input.applicationEffectId} OR (${events.payload}->>'applicationEffectId' IS NULL AND (${events.payload}->>'applicationGeneration' = ${String(input.applicationGeneration ?? 0)} OR (${events.payload}->>'applicationGeneration' IS NULL AND ${input.applicationGeneration ?? 0} <= 1))))`
          : undefined,
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(1);
}

function parseRecordedResultDocumentRepair(
  row: Pick<typeof events.$inferSelect, "id" | "taskId" | "payload"> | null | undefined,
): RecordedResultDocumentRepair | null {
  const parsed = repairPayloadSchema.safeParse(row?.payload);
  return row && parsed.success
    ? { eventId: row.id, taskId: row.taskId, payload: parsed.data }
    : null;
}

export async function loadRecordedResultDocumentRepair(
  db: Db,
  input: RecordedRepairOwner,
): Promise<RecordedResultDocumentRepair | null> {
  const [row] = await recordedResultDocumentRepairRow(db, input);
  return parseRecordedResultDocumentRepair(row);
}

/** Independent, nullable hints at dispatch admission; later settlement re-reads both authorities. */
export async function loadResultDocumentApplicationAdmission(
  db: Db,
  input: RecordedRepairOwner & { resultId: string },
) {
  const result = db
    .select({ id: taskResults.id, state: taskResults.state })
    .from(taskResults)
    .where(and(eq(taskResults.id, input.resultId), eq(taskResults.taskId, input.taskId)))
    .limit(1)
    .as("application_result");
  const repair = recordedResultDocumentRepairRow(db, input).as("application_repair");
  const [row] = await db
    .select({
      result: { id: result.id, state: result.state },
      repair: { id: repair.id, taskId: repair.taskId, payload: repair.payload },
    })
    .from(sql`(SELECT 1) AS application_admission`)
    .leftJoinLateral(result, sql`true`)
    .leftJoinLateral(repair, sql`true`);
  return {
    resultOwner: row?.result,
    recordedRepair: parseRecordedResultDocumentRepair(row?.repair),
  };
}

function repairReceipt(
  value: JsonValue | undefined,
): { eventId: string; sourceAttemptId: string } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const source = value.source;
  const eventId = value.repairEventId;
  const sourceAttemptId = value.sourceAttemptId;
  return source === "result_document_repair" &&
    typeof eventId === "string" &&
    typeof sourceAttemptId === "string"
    ? { eventId, sourceAttemptId }
    : null;
}

async function loadRepairEffect(
  db: Db,
  repair: RecordedResultDocumentRepair,
): Promise<{
  repositoryMerge: ResultRepositoryMergeSatisfaction;
  projectId: string;
  resultId: string;
  attemptId: string;
} | null> {
  const [effect] = await db
    .select({ payload: taskEffects.payload })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, repair.taskId),
        eq(taskEffects.effectKind, "result_document_apply"),
        eq(taskEffects.target, repair.payload.attemptId),
        repair.payload.applicationEffectId
          ? eq(taskEffects.id, repair.payload.applicationEffectId)
          : repair.payload.applicationGeneration !== undefined
            ? eq(taskEffects.resultDocumentGeneration, repair.payload.applicationGeneration)
            : undefined,
      ),
    )
    .orderBy(desc(taskEffects.createdAt), desc(taskEffects.id))
    .limit(1);
  const parsed = repairEffectPayloadSchema.safeParse(effect?.payload);
  if (!parsed.success) return null;
  const { repositoryMerge, projectId, resultId, attemptId } = parsed.data;
  if (
    resultId !== repair.payload.resultId ||
    attemptId !== repair.payload.attemptId ||
    repositoryMerge.mergeCommitSha !== repair.payload.mergeCommitSha
  ) {
    return null;
  }
  return { repositoryMerge, projectId, resultId, attemptId };
}

export interface PostmergeResultDocumentRepairContext {
  repair: RecordedResultDocumentRepair;
  projectId: string;
  sourceResultId: string;
  sourceAttemptId: string;
  repositoryMerge: ResultRepositoryMergeSatisfaction;
  repository: RepositoryResultObservation;
}

async function repositoryItemForRepair(
  db: Db,
  repair: RecordedResultDocumentRepair,
): Promise<RepositoryResultObservation | null> {
  const [item] = await db
    .select()
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, repair.payload.attemptId),
        eq(resultItems.registeredType, "repository_snapshot"),
        eq(resultItems.role, "primary"),
      ),
    )
    .orderBy(asc(resultItems.position), asc(resultItems.id))
    .limit(1);
  if (!item?.snapshotBranch || !item.snapshotHeadSha) return null;
  return {
    kind: "repository_snapshot",
    branch: item.snapshotBranch,
    headSha: item.snapshotHeadSha,
    provider: item.snapshotProvider,
    prNumber: item.snapshotPrNumber,
    prUrl: item.snapshotPrUrl,
    mergeCommitSha: repair.payload.mergeCommitSha,
    providerReceipt: {
      source: "result_document_repair",
      repairEventId: repair.eventId,
      sourceAttemptId: repair.payload.attemptId,
    },
    runtimeStreamBarrier: null,
  };
}

/**
 * The proposals among `proposalIds` that a repair of `attemptId` owes a
 * replacement for. Implicit goal heads have no item on the attempt; they stay
 * staged for the goal's next head publication, including in a recorded repair
 * that lists them.
 */
export async function itemizedRepairProposalIds(
  db: Db,
  attemptId: string,
  proposalIds: readonly string[],
): Promise<string[]> {
  if (proposalIds.length === 0) return [];
  const itemized = new Set(
    (
      await db
        .select({ id: resultItems.documentProposalId })
        .from(resultItems)
        .where(
          and(
            eq(resultItems.attemptId, attemptId),
            eq(resultItems.registeredType, "document_proposal"),
            inArray(resultItems.documentProposalId, [...proposalIds]),
          ),
        )
    ).flatMap((item) => (item.id ? [item.id] : [])),
  );
  return proposalIds.filter((id) => itemized.has(id));
}

/** A recorded repair's unresolved proposals that its replacement must replace. */
export function recordedRepairUnresolvedProposalIds(
  db: Db,
  repair: RecordedResultDocumentRepair,
): Promise<string[]> {
  return itemizedRepairProposalIds(
    db,
    repair.payload.attemptId,
    repair.payload.unresolvedProposalIds,
  );
}

/** Load the exact post-merge repair that owns the task's current follow-up cycle. */
export async function loadPostmergeResultDocumentRepairForCurrentCycle(
  db: Db,
  input: { taskId: string; expectedCycle: number },
): Promise<PostmergeResultDocumentRepairContext | null> {
  const [state] = await db
    .select({ cycle: taskStates.cycle, phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .limit(1);
  if (!state || state.phase === "closed" || state.cycle !== input.expectedCycle) return null;
  const repairs = await db
    .select({ id: events.id, taskId: events.taskId, payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, input.taskId), eq(events.eventType, "ResultDocumentRepairOpened")))
    .orderBy(desc(events.createdAt), desc(events.id));
  for (const row of repairs) {
    const parsed = repairPayloadSchema.safeParse(row.payload);
    if (!parsed.success || parsed.data.repairKind !== "post_merge") continue;
    const repair = { eventId: row.id, taskId: row.taskId, payload: parsed.data };
    const [reopened] = await db
      .select({ payload: events.payload })
      .from(events)
      .where(
        and(
          eq(events.taskId, input.taskId),
          eq(events.eventType, "TaskReopened"),
          eq(events.dedupeKey, `result-document-repair:${repair.eventId}:reopen`),
          sql`${events.payload}->>'cycle' = ${String(input.expectedCycle)}`,
        ),
      )
      .limit(1);
    if (!reopened) continue;
    const effect = await loadRepairEffect(db, repair);
    const repository = await repositoryItemForRepair(db, repair);
    if (!effect || !repository) return null;
    return {
      repair,
      projectId: effect.projectId,
      sourceResultId: effect.resultId,
      sourceAttemptId: effect.attemptId,
      repositoryMerge: effect.repositoryMerge,
      repository,
    };
  }
  return null;
}

/**
 * Whether the current cycle's post-merge memory repair carries `proposalId`,
 * frozen by the merged attempt it replaces. Such a proposal is revised like
 * one of this cycle's own.
 */
export async function postmergeRepairCarriesProposal(
  db: Db,
  task: { id: string; cycle: number },
  proposalId: string,
): Promise<boolean> {
  const context = await loadPostmergeResultDocumentRepairForCurrentCycle(db, {
    taskId: task.id,
    expectedCycle: task.cycle,
  });
  if (!context) return false;
  const [row] = await db
    .select({
      id: tasks.id,
      kind: tasks.kind,
      projectId: tasks.projectId,
      goalTaskId: tasks.goalTaskId,
      relatedTaskId: tasks.relatedTaskId,
    })
    .from(tasks)
    .where(eq(tasks.id, task.id))
    .limit(1);
  if (!row || !(await postmergeRepairCarriesDocuments(db, row, context.repair.payload))) {
    return false;
  }
  const [frozen] = await db
    .select({ id: resultItems.id })
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, context.repair.payload.attemptId),
        eq(resultItems.registeredType, "document_proposal"),
        eq(resultItems.documentProposalId, proposalId),
      ),
    )
    .limit(1);
  return frozen !== undefined;
}

/**
 * Whether `proposalId` is an unresolved proposal of the recorded repair that
 * governs the task's next Result submission, so the repair cycle may revise it
 * although the repair conflicted it. The current attempt of the open Result
 * must already admit resubmission; with no open Result, the current cycle's
 * post-merge reopen repair governs.
 */
export async function repairOwnsUnresolvedProposal(
  db: Db,
  task: { id: string; cycle: number },
  proposalId: string,
): Promise<boolean> {
  const [open] = await db
    .select({
      cycle: taskResults.cycle,
      attemptId: resultAttempts.id,
      attemptState: resultAttempts.state,
    })
    .from(taskResults)
    .leftJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
    .where(and(eq(taskResults.taskId, task.id), eq(taskResults.state, "open")))
    .limit(1);
  const repair = open
    ? open.cycle === task.cycle &&
      open.attemptId !== null &&
      (open.attemptState === "changes_requested" || open.attemptState === "invalidated")
      ? await loadRecordedResultDocumentRepair(db, { taskId: task.id, attemptId: open.attemptId })
      : null
    : ((
        await loadPostmergeResultDocumentRepairForCurrentCycle(db, {
          taskId: task.id,
          expectedCycle: task.cycle,
        })
      )?.repair ?? null);
  return repair
    ? (await recordedRepairUnresolvedProposalIds(db, repair)).includes(proposalId)
    : false;
}

export function primaryRepositoryRepairReceipt(db: Db, attemptId: string) {
  return db
    .select({ receipt: resultItems.snapshotProviderReceipt })
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, attemptId),
        eq(resultItems.registeredType, "repository_snapshot"),
        eq(resultItems.role, "primary"),
      ),
    )
    .limit(1);
}

/** Validate a replacement attempt's private carried-repository marker. */
export async function loadPostmergeResultDocumentRepairForAttempt(
  db: Db,
  input: { taskId: string; attemptId: string },
): Promise<PostmergeResultDocumentRepairContext | null> {
  const [item] = await primaryRepositoryRepairReceipt(db, input.attemptId);
  return loadPostmergeResultDocumentRepairForReceipt(db, {
    taskId: input.taskId,
    receipt: item?.receipt,
  });
}

/** The same validation over the attempt's primary repository receipt the caller already read. */
export async function loadPostmergeResultDocumentRepairForReceipt(
  db: Db,
  input: { taskId: string; receipt: JsonValue | undefined },
): Promise<PostmergeResultDocumentRepairContext | null> {
  const marker = repairReceipt(input.receipt);
  if (!marker) return null;
  const [state] = await db
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .limit(1);
  if (!state) return null;
  const context = await loadPostmergeResultDocumentRepairForCurrentCycle(db, {
    taskId: input.taskId,
    expectedCycle: state.cycle,
  });
  return context?.repair.eventId === marker.eventId &&
    context.sourceAttemptId === marker.sourceAttemptId
    ? context
    : null;
}

/** Whether this attempt is the verified replacement of a post-merge document repair. */
export async function isPostmergeRepairAttempt(
  db: Db,
  input: { taskId: string; attemptId: string },
): Promise<boolean> {
  return (
    (await loadPostmergeResultDocumentRepairForAttempt(db, input))?.repositoryMerge !== undefined
  );
}
