import { childFailedSubjectRef } from "@/lib/notifications";
import type { TaskEffectResult } from "@/lib/task-state/effects";
import {
  isResultAcceptOutcomeStatus,
  type ResultAcceptOutcomeStatus,
} from "@/lib/result-accept-outcome";
import { formatResultAttemptRef } from "@/lib/unc-ref";
import { dbRepairPayloadSchema } from "@/server/task-state/effects/intents";
import { resultAcceptOutcomeOriginKey } from "./result-accept-outcome-notice";
import { sourceChildAdmission } from "./linked-child-input-authority";
import { childAdmissionMarker } from "./handoff-event";
import {
  formatChildClosedNotice,
  formatChildStatusOnlyNotice,
  formatResultAcceptOutcomeNotice,
} from "@/server/engine/messages";
import { publishInsertedTaskEvent } from "./events";
import { childTransitionCompanion, insertChildTransitionCompanion } from "./child-transition";
import { isOrchestrationParentKind } from "./goal-child-locks";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { buildTaskPath } from "@/server/routing/task-url";
import {
  collectNotificationPublicationKeys,
  raiseNotification,
} from "@/server/notifications/notifications";
import type { AppDb } from "@/server/db/client";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { readLiveSpawnOwner } from "./spawn-repair";
import { agentInputCapability } from "./agent-input-capability";
import {
  CHILD_STATUS_REPAIR_PREFIX,
  checkChildStatusInput,
  parseChildStatusRef,
} from "./child-status-inputs";
import { getCoordinatorAgentForTask } from "./coordinator";
import { ensureAgentRunningForPendingInput } from "./dormancy-wake";
import { EmittedSystemInputs, insertPendingAgentInput } from "./pending-input-insert";
import { productionTaskEntityMutationBoundary } from "./user-signals";
import { and, eq, inArray, isNull, like, or, sql } from "drizzle-orm";
import type { ChildStatusDropReason } from "@/lib/task-state/effects";
import { ulid } from "ulid";
import {
  agents,
  projects,
  resultAttempts,
  resultReviews,
  taskEffects,
  taskResults,
  tasks,
  taskStates,
  type ChildStatusNoticeStatus,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { loadParentContext } from "./task-parent";
import { resolveChildRouting } from "./child-routing";

type ChildStatusNoticeChild = Pick<
  typeof tasks.$inferSelect,
  "id" | "parentTaskId" | "goalTaskId" | "userManaged" | "projectId"
>;

/** Effect demand is committed with the fact that creates it; the origin key dedupes it. */
export async function armChildStatusNotice(
  tx: Tx,
  input: {
    childId: string;
    /** The child row, when the caller already holds it. */
    child?: ChildStatusNoticeChild;
    status: Exclude<ChildStatusNoticeStatus, ResultAcceptOutcomeStatus>;
    /** Applied terminal lifecycle event id for closed; Result attempt id for member_approved. */
    discriminator: string;
    /** The failed close arms cleanup that reclaims the child's worktrees. */
    worktreesReclaimed?: boolean;
  },
): Promise<boolean> {
  const child =
    input.child ??
    (await tx.select().from(tasks).where(eq(tasks.id, input.childId)).limit(1)).at(0);
  if (!child) return false;
  const parent = await loadParentContext(tx, child);
  if (!parent) return false;
  const routing = resolveChildRouting(parent);
  // `closed` reaches every goal/collab parent, whichever way the child routes content.
  const armed =
    routing.parentStatusNotices ||
    (input.status === "closed" &&
      routing.contentRecipient === "parent" &&
      isOrchestrationParentKind(parent.parentKind));
  if (!armed) return false;
  return armChildStatusEffect(
    tx,
    child.id,
    parent.parentTaskId,
    input.status,
    input.discriminator,
    input.status === "closed" && input.worktreesReclaimed === true,
  );
}

async function armChildStatusEffect(
  tx: Tx,
  childId: string,
  parentTaskId: string,
  status: ChildStatusNoticeStatus,
  discriminator: string,
  worktreesReclaimed = false,
): Promise<boolean> {
  const [state] = await tx
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, childId))
    .limit(1);
  if (!state) throw new Error("child status notice lifecycle owner is missing");
  const transition = `${status}:${discriminator}`;
  const intents = preallocateEffectIntents([
    {
      kind: "db_repair",
      target: parentTaskId,
      payload: {
        repairKey: `${CHILD_STATUS_REPAIR_PREFIX}${transition}`,
        ...(worktreesReclaimed ? { childClosedWorktreesReclaimed: true as const } : {}),
      },
    },
  ]);
  const [effect] = await armOriginKeyEffects(
    tx,
    {
      taskId: childId,
      originKey: childStatusOriginKey(transition, parentTaskId),
      originCycle: state.cycle,
    },
    intents,
  );
  return effect !== undefined && effect.id === intents[0]?.id;
}

/** The parent is part of the origin: one transition re-armed after a reparent targets its new parent. */
function childStatusOriginKey(transition: string, parentTaskId: string) {
  return stableTaskEffectOriginKey("child_status", `${transition}:${parentTaskId}`);
}

/** Admit the notice in a parent-owned commit; the effect result reserves its one input. */
export async function deliverChildStatusNotice(
  db: AppDb,
  effect: TaskEffectRow,
  transition: string,
): Promise<EffectHandlerResult> {
  const refId = `child-status:${effect.taskId}:${transition}`;
  const notice = parseChildStatusRef(refId);
  if (!notice) return { outcome: "compensated", error: "child status identity mismatch" };
  const parsedRepair = dbRepairPayloadSchema.safeParse(effect.payload);
  const acceptanceOutcome = parsedRepair.success
    ? parsedRepair.data.resultAcceptOutcome
    : undefined;
  const originIsExact = isResultAcceptOutcomeStatus(notice.status)
    ? effect.effectKind === "db_repair" &&
      parsedRepair.success &&
      parsedRepair.data.repairKey === `${CHILD_STATUS_REPAIR_PREFIX}${transition}` &&
      acceptanceOutcome?.status === notice.status &&
      acceptanceOutcome.applyEffectId === notice.discriminator &&
      effect.originKey === resultAcceptOutcomeOriginKey(notice.discriminator, effect.target)
    : acceptanceOutcome === undefined &&
      effect.originKey === childStatusOriginKey(transition, effect.target);
  if (!originIsExact) return { outcome: "compensated", error: "child status identity mismatch" };
  const parentTaskId = effect.target;
  const emitted = new EmittedSystemInputs();
  const boundary = productionTaskEntityMutationBoundary(db);
  let pendingInputId: string | undefined;
  let companionRow: Awaited<ReturnType<typeof insertChildTransitionCompanion>>;
  const outcome = await boundary.settle(
    db.transaction(async (tx) => {
      return boundary.mutateInTransaction(tx, parentTaskId, async (ownerTx) => {
        await ownerTx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, parentTaskId))
          .for("update");
        // A reserved effect already admitted its one input or push: replay settles
        // before any currency check could retract that admitted copy.
        const [own] = await ownerTx
          .select({ result: taskEffects.result })
          .from(taskEffects)
          .where(eq(taskEffects.id, effect.id))
          .for("update")
          .limit(1);
        if (hasDeliveryReservation(own?.result))
          return { value: { outcome: "succeeded" } as EffectHandlerResult, sources: [] };
        const coordinator = await getCoordinatorAgentForTask(ownerTx, parentTaskId);
        const [recipient] = coordinator
          ? await ownerTx
              .select()
              .from(agents)
              .where(eq(agents.id, coordinator.id))
              .for("update")
              .limit(1)
          : [];
        const subject = { taskId: parentTaskId, sourceChildTaskId: notice.childTaskId, refId };
        const dropped = async (reason: ChildStatusDropReason) => {
          // eslint-disable-next-line unc/no-owner-write-outside-task-boundary -- The parent owner boundary holds this commit; the result is the effect's own outcome.
          await ownerTx
            .update(taskEffects)
            .set({ result: { childStatusNoticeDropped: { refId, reason } } })
            .where(and(eq(taskEffects.id, effect.id), isNull(taskEffects.result)));
          return { value: { outcome: "succeeded" } as EffectHandlerResult, sources: [] };
        };
        const reserve = async (via?: "push") => {
          // The reservation commits with the input: a rerun after consumption admits nothing.
          // eslint-disable-next-line unc/no-owner-write-outside-task-boundary -- The parent owner boundary holds this commit; the result is the effect's own delivery ledger.
          const [reserved] = await ownerTx
            .update(taskEffects)
            .set({ result: { childStatusNoticeDelivery: via ? { refId, via } : { refId } } })
            .where(
              and(
                eq(taskEffects.id, effect.id),
                sql`${taskEffects.result}->'childStatusNoticeDelivery' IS NULL`,
              ),
            )
            .returning({ id: taskEffects.id });
          return reserved !== undefined;
        };
        const checked = await checkChildStatusInput(ownerTx, subject, { lockChild: true });
        if ("stale" in checked) return dropped(checked.stale);
        const { parent, closedOutcome } = checked.current;
        const [project] = await ownerTx
          .select({ slug: projects.slug })
          .from(projects)
          .where(eq(projects.id, checked.current.child.projectId))
          .limit(1);
        if (!project) throw new Error("child status project reference is missing");
        const child = { task: checked.current.child, projectSlug: project.slug };
        const reportsToParent =
          resolveChildRouting(parent).contentRecipient === "parent" &&
          isOrchestrationParentKind(parent.parentKind);
        const [retired] = recipient
          ? []
          : await ownerTx
              .select({ id: agents.id })
              .from(agents)
              .where(
                and(
                  eq(agents.taskId, parentTaskId),
                  eq(agents.stopReason, RETIRED_STOP_REASON),
                  or(
                    eq(agents.wireName, "coordinator"),
                    like(agents.wireName, "retired-coordinator-%"),
                  ),
                ),
              )
              .limit(1);
        // An admitted spawn (a user's Start of a stopped coordinator) takes the
        // notice once it runs, before its stop marker clears.
        if (
          recipient?.pid === null &&
          (await readLiveSpawnOwner(ownerTx, {
            taskId: recipient.taskId,
            agentId: recipient.id,
            executionGeneration: recipient.executionGeneration,
          }))
        )
          return {
            value: {
              outcome: "retryable",
              error: "parent coordinator is starting",
            } as EffectHandlerResult,
            sources: [],
          };
        const recipientGone =
          !recipient || agentInputCapability(recipient, null).capability === "drop";
        if (recipientGone && closedOutcome === "failed" && reportsToParent) {
          // Nobody can take the failure: its parent's owner hears it instead.
          if (!(await reserve("push")))
            return { value: { outcome: "succeeded" } as EffectHandlerResult, sources: [] };
          await raiseChildFailedPush(ownerTx, {
            parentTaskId,
            parentKind: parent.parentKind,
            child: child.task,
          });
          return { value: { outcome: "succeeded" } as EffectHandlerResult, sources: [] };
        }
        if (!recipient && !retired)
          return {
            value: {
              outcome: "retryable",
              error: "parent coordinator is not ready",
            } as EffectHandlerResult,
            sources: [],
          };
        if (!recipient || recipientGone) return dropped("recipient_unavailable");
        const { admission } = await sourceChildAdmission(ownerTx, subject);
        const provenance =
          admission?.parentTaskIdentity === parentTaskId
            ? childAdmissionMarker(admission.id, subject.refId)
            : null;
        let payload: string;
        if (acceptanceOutcome) {
          const [attempt] = await ownerTx
            .select({ number: resultAttempts.attemptNumber, resultNumber: taskResults.number })
            .from(resultAttempts)
            .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
            .where(
              and(
                eq(resultAttempts.id, acceptanceOutcome.attemptId),
                eq(resultAttempts.taskId, child.task.id),
              ),
            )
            .limit(1);
          if (!attempt) {
            return {
              value: {
                outcome: "compensated",
                error: "child acceptance attempt identity mismatch",
              } as EffectHandlerResult,
              sources: [],
            };
          }
          const mode =
            acceptanceOutcome.status !== "acceptance_ended" &&
            resolveChildRouting(parent).contentRecipient === "parent" &&
            (parent.parentKind === "goal" ||
              (parent.parentKind === "collab" &&
                (child.task.projectId === parent.parentProjectId || provenance !== null)))
              ? "content"
              : "status";
          const [changes] =
            mode === "content" &&
            acceptanceOutcome.status === "acceptance_returned" &&
            acceptanceOutcome.changesReviewId
              ? await ownerTx
                  .select({ feedback: resultReviews.feedback })
                  .from(resultReviews)
                  .where(
                    and(
                      eq(resultReviews.id, acceptanceOutcome.changesReviewId),
                      eq(resultReviews.taskId, child.task.id),
                      eq(resultReviews.attemptId, acceptanceOutcome.attemptId),
                      eq(resultReviews.decision, "changes_requested"),
                      eq(resultReviews.state, "committed"),
                    ),
                  )
                  .limit(1)
              : [];
          payload = formatResultAcceptOutcomeNotice({
            mode,
            status: acceptanceOutcome.status,
            projectSlug: child.projectSlug,
            childNumber: child.task.number,
            ...(mode === "content" ? { childTitle: child.task.title } : {}),
            attemptRef: formatResultAttemptRef(
              child.projectSlug,
              attempt.resultNumber,
              attempt.number,
            ),
            ...(changes?.feedback ? { reason: changes.feedback } : {}),
            ...(acceptanceOutcome.reasonCategory
              ? { reasonCategory: acceptanceOutcome.reasonCategory }
              : {}),
          });
        } else if (closedOutcome !== null) {
          payload = formatChildClosedNotice({
            projectSlug: child.projectSlug,
            childNumber: child.task.number,
            outcome: closedOutcome,
            ...(closedOutcome === "failed" &&
            reportsToParent &&
            parsedRepair.success &&
            parsedRepair.data.childClosedWorktreesReclaimed !== true
              ? { recovery: parent.parentKind === "collab" ? "collab" : "goal" }
              : {}),
          });
        } else if (notice.status === "member_approved") {
          payload = formatChildStatusOnlyNotice({
            status: notice.status,
            projectSlug: child.projectSlug,
            childNumber: child.task.number,
          });
        } else {
          return {
            value: {
              outcome: "compensated",
              error: "child status identity mismatch",
            } as EffectHandlerResult,
            sources: [],
          };
        }
        if (!(await reserve()))
          return { value: { outcome: "succeeded" } as EffectHandlerResult, sources: [] };
        const inserted = await insertPendingAgentInput(
          ownerTx,
          {
            id: ulid(),
            taskId: subject.taskId,
            targetAgentId: recipient.id,
            sourceChildTaskId: subject.sourceChildTaskId,
            kind: "child_status_notice",
            refId: subject.refId,
            notificationId: provenance?.dedupeKey ?? subject.refId,
            payload,
            interruptAfterInput: false,
          },
          { emit: { ...provenance, kind: "child_status_notice" } },
          { ignoreConflict: true },
        );
        if (!inserted.row) throw new Error("child status pending input was not admitted");
        pendingInputId = inserted.row.id;
        emitted.add(inserted.event);
        emitted.collectIn(ownerTx);
        // The parent's chat row mirrors the input admitted for its coordinator.
        const transition =
          closedOutcome ??
          (notice.status === "member_approved" ? ("member_approved" as const) : null);
        if (transition !== null) {
          const companion = await insertChildTransitionCompanion(
            ownerTx,
            parentTaskId,
            childTransitionCompanion(
              child.task.id,
              refId,
              transition === "member_approved"
                ? { transition, attemptId: notice.discriminator }
                : { transition },
            ),
          );
          if (
            companion &&
            !collectPostcommitPublication(
              ownerTx,
              `task-event:${companion.id}`,
              async (root, authority) => {
                await publishInsertedTaskEvent(root, companion, authority);
              },
            )
          )
            companionRow = companion;
        }
        return {
          value: { outcome: "succeeded" } as EffectHandlerResult,
          sources: ["pending_agent_inputs"],
        };
      });
    }),
    [parentTaskId],
  );
  await emitted.publish(db);
  if (companionRow) await publishInsertedTaskEvent(db, companionRow);
  if (pendingInputId) {
    const id = pendingInputId;
    runAfterCommit(db, "child-status-wake", async (root) => {
      await ensureAgentRunningForPendingInput(root, id, { dispatchInBackground: true });
    });
  }
  return outcome;
}

/** A child's `closed` notice toward this parent that is still owed. */
export async function childClosedNoticeInFlight(db: AppDb | Tx, parentTaskId: string) {
  const [armed] = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.target, parentTaskId),
        eq(taskEffects.effectKind, "db_repair"),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
        sql`${taskEffects.payload}->>'repairKey' LIKE ${`${CHILD_STATUS_REPAIR_PREFIX}closed:%`}`,
      ),
    )
    .limit(1);
  return armed !== undefined;
}

function hasDeliveryReservation(result: TaskEffectResult | null | undefined): boolean {
  return typeof result === "object" && result !== null && "childStatusNoticeDelivery" in result;
}

/** The parent owner's push when no coordinator can take a failed child's notice. */
async function raiseChildFailedPush(
  tx: Tx,
  input: {
    parentTaskId: string;
    parentKind: string;
    child: Pick<typeof tasks.$inferSelect, "id" | "number" | "title">;
  },
): Promise<void> {
  const [parent] = await tx
    .select({ createdBy: tasks.createdBy })
    .from(tasks)
    .where(eq(tasks.id, input.parentTaskId))
    .limit(1);
  if (!parent) throw new Error("child status parent task is missing");
  const url = (await buildTaskPath(tx, input.parentTaskId)) ?? "/";
  const collab = input.parentKind === "collab";
  collectNotificationPublicationKeys(
    tx,
    await raiseNotification(tx, {
      userId: parent.createdBy,
      taskId: input.parentTaskId,
      category: "goalInput",
      subjectRef: childFailedSubjectRef(input.child.id),
      title: collab ? "Collab child needs attention" : "Goal child failed",
      body: collab
        ? "A linked child needs coordinator attention. Open the collab to review current access."
        : `#${String(input.child.number)} ${input.child.title} failed and nobody is running the goal`,
      url,
    }),
  );
}
