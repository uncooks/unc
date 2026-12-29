import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { dispatchQueuedInputAfterCommit } from "@/server/engine/spawn-repair";

import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import { releaseApprovedPlan } from "@/server/engine/plan";
import { dispatchGoalPlanReview } from "@/server/engine/goal-plan-review";
import { isGoalBackedReviewPass } from "./goal-review-pass";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { validatorMentionRefusal } from "@/server/engine/validator-mention";
import { chatRoutingContext } from "@/server/engine/chat-routing-context";
import { captureValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import { validationTargetRef } from "@/server/engine/validation-assignment";
import { soloMemoryReverificationPass } from "@/server/engine/solo-memory-reverification";
import {
  assertValidatorPassBinding,
  type ValidatorPassBinding,
} from "@/server/engine/validator-pass-authority";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  formatReverificationAssignment,
  type ReverificationRepair,
  formatFreshPlanValidationAssignment,
  formatPlanValidationAssignment,
  formatReverificationUnavailableMessage,
  formatValidationUserInstructions,
} from "@/server/engine/messages";
import {
  agents,
  findingDecisions,
  pendingAgentInputs,
  projects,
  resultValidationLinks,
  roles,
  validationFindings,
  validationRounds,
  taskStates,
  tasks,
  plans,
  todos,
  validations,
  type ValidationKind,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { insertTaskEventRow, publishInsertedTaskEvent } from "@/server/engine/events";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import {
  publishCommittedTaskMutationWithoutPreImage,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { formatPlanRevisionRefById } from "@/server/engine/plan-refs";
import { codeValidationTopologyIsEligible } from "@/lib/task-state/validation-freshness";
import { validationEffortBudget } from "@/lib/validation-effort";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import {
  readActiveValidationOwnerIds,
  readCurrentPlanOwnerId,
} from "@/server/engine/task-owner-state";
import type { ValidationRequest } from "@/lib/task-state/validation-request";
import { formatValidationFindingRef } from "@/lib/unc-ref";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import {
  recordPlanValidationUnavailable,
  requestPlanValidationLifecycle,
  StaleValidationLossError,
} from "@/server/engine/plan-validation";
import {
  recordRepositoryValidationUnavailable,
  recordResultValidationUnavailable,
  ResultValidationRoundRunningError,
  requestResultValidationLifecycle,
} from "@/server/engine/result-validation-lifecycle";
import {
  normalizeValidatorRoleSlug,
  resolveValidatorRole,
} from "@/server/engine/validator-selection";
import { describeAgentErrorState } from "@/lib/agent-error-copy";
import {
  prepareValidatorInstanceForRole,
  type PreparedValidatorInstance,
} from "@/server/engine/goal-validator-instances";
import { ExecutionRepoUnavailableError } from "@/server/engine/agent-execution-repo";
import { maybeRecycleValidator } from "@/server/engine/validator-session-lifecycle";
import { deferDispatchUntilCommit } from "@/server/scheduler/dispatch-collection";
import { deferAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import {
  openRound,
  passReportPayload,
  reporterRoleSlug,
  lockValidationRoundForPass,
  lockValidationTaskForPass,
  withValidationRoundOwnerPrelockRetry,
  promoteDeferredValidationPasses,
  joinRunningRound,
  settleRoundIfTerminal,
  userRequestValidationId,
  type OpenValidationRoundResult,
  type ValidationRoundPass,
  type ValidationRoundRequester,
  type ValidationRoundTarget,
} from "@/server/engine/validation-rounds";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { logStateDecision } from "@/server/logging/state-decisions";
import { buildFrozenResultValidationContent } from "@/server/engine/results/validation-content";
import { readTaskBinding } from "@/server/git/task-repository-metadata";
import { resolveResultPolicySubject } from "@/server/engine/results/policy";
import { refuseManualResultValidationWhileDeferred } from "@/server/engine/results/deferred-round-state";
import {
  consecutiveReverifications,
  lineageReverificationCount,
  userLineageState,
  validationBudgetState,
} from "@/server/engine/validation-budget";
import {
  collectNotificationPublicationKeys,
  raiseNotification,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";

import { buildTaskPath } from "@/server/routing/task-url";

/** Re-exported so MCP/tool layers get the row type from one place. */

export class ResultValidationUnavailableError extends McpToolError {}

async function readValidationState(db: AppDb | Tx, taskId: string) {
  const state = await readTaskLifecycleState(db, taskId);
  const currentPlanId = await readCurrentPlanOwnerId(db, taskId);
  const activeValidations = await readActiveValidationOwnerIds(db, taskId);
  return state === null
    ? null
    : {
        ...state,
        currentPlanId,
        activePlanValidationRoundId: activeValidations.plan,
        activeResultValidationRoundId: activeValidations.result,
      };
}

function usesPlanLifecycle(kind: ValidationKind): boolean {
  return kind === "plan";
}

export interface PlannedValidationPass extends ValidationRoundPass {
  roleSlug: string;
  purpose: "fresh" | "reverify";
  requester: ValidationRoundRequester;
  lineageRootFindingIds: readonly string[];
}

/** Plan repair passes on their original reviewers and budget fresh internal review separately. */
export async function planPassesForTarget(
  db: AppDb | Tx,
  target: ValidationRoundTarget,
): Promise<readonly PlannedValidationPass[]> {
  const targetRef = await validationTargetRef(db, target);
  const [targetTask] = await db
    .select({ kind: tasks.kind })
    .from(tasks)
    .where(eq(tasks.id, target.taskId))
    .limit(1);
  // A Manager task has no validation: no fresh, repair or re-verification pass.
  if (targetTask?.kind === "manager") return [];
  const goalReview = (kind: string | null) =>
    isGoalBackedReviewPass({ requesterKind: kind, taskId: target.taskId }, targetTask?.kind);
  const rootFinding = alias(validationFindings, "root_finding");
  const reporter = alias(validations, "reporting_validation");
  const currentValidation = alias(validations, "current_validation");
  const assignedReverify = alias(validations, "assigned_reverify");
  const reporterAgent = alias(agents, "reporting_agent");
  const selected = await db
    .select({
      findingId: validationFindings.id,
      lineageRootFindingId: validationFindings.lineageRootFindingId,
      findingPosition: validationFindings.position,
      carriedToTaskId: validationFindings.carriedToTaskId,
      validationNumber: currentValidation.number,
      automaticReverificationCutoffValidationNumber:
        tasks.automaticReverificationCutoffValidationNumber,
      projectSlug: projects.slug,
      currentValidationTaskId: currentValidation.taskId,
      reporterTaskId: reporter.taskId,
      reporterValidationId: reporter.id,
      reporterAgentId: reporter.validatorAgentId,
      // The task the reporting validator lives on. A goalie pass over a
      // carried lineage runs on a child-owned validator while its requester
      // stays the goal, so the requester task does not locate the reviewer.
      reporterAgentTaskId: reporterAgent.taskId,
      reporterRoleId: reporter.requestedRoleId,
      reporterRoleSlug: reporter.requestedRoleSlug,
      requesterKind: reporter.requesterKind,
      requestedByAgentId: reporter.requestedByAgentId,
      requesterUserId: reporter.requesterUserId,
      requesterTaskId: reporter.requesterTaskId,
      assignedReverifyStatus: assignedReverify.status,
      severity: validationFindings.severity,
      lineageReverifications: lineageReverificationCount(rootFinding.id),
      rootDecision: rootFinding.decision,
      // The dispute rationale lives on the decision row, not the finding:
      // `decideFinding` only folds a comment into `proposal` for
      // `needs_decision`.
      rootRationale: sql<string | null>`(
        select ${findingDecisions.comment}
        from ${findingDecisions}
        where ${findingDecisions.findingId} = ${rootFinding.id}
          and ${findingDecisions.decision} = 'wont_fix'
        order by ${findingDecisions.seq} desc
        limit 1
      )`,
      ownerComments: sql<string[] | null>`(
        select array_agg(${findingDecisions.comment} order by ${findingDecisions.seq})
        from ${findingDecisions}
        where ${findingDecisions.findingId} = ${rootFinding.id}
          and ${findingDecisions.decision} = 'comment'
      )`,
    })
    .from(validationFindings)
    .innerJoin(rootFinding, eq(rootFinding.id, validationFindings.lineageRootFindingId))
    .innerJoin(reporter, eq(reporter.id, rootFinding.validationId))
    .innerJoin(currentValidation, eq(currentValidation.id, validationFindings.validationId))
    .innerJoin(tasks, eq(tasks.id, target.taskId))
    .innerJoin(projects, eq(projects.id, reporter.projectId))
    .leftJoin(assignedReverify, eq(assignedReverify.id, validationFindings.reverifyValidationId))
    .leftJoin(reporterAgent, eq(reporterAgent.id, reporter.validatorAgentId))
    .where(
      and(
        or(
          eq(currentValidation.taskId, target.taskId),
          eq(validationFindings.carriedToTaskId, target.taskId),
        ),
        eq(currentValidation.kind, target.kind),
        eq(validationFindings.status, "open"),
        // `wont_fix` joins the repairs: the coordinator's case goes to the
        // validator that raised the finding, which is the only party that can
        // close it. `fixed` is the coordinator saying it repaired the thing,
        // which is exactly what a re-verification pass exists to check.
        inArray(rootFinding.decision, ["fix", "fixed", "answer", "wont_fix"]),
        // An owner's answer is re-verified whatever the severity: a person
        // asked for that change, and MINOR advice is the only thing that may
        // go unchecked.
        or(
          inArray(validationFindings.severity, ["BLOCKER", "MAJOR"]),
          eq(rootFinding.decision, "answer"),
        ),
        or(
          isNull(tasks.automaticReverificationCutoffValidationNumber),
          gt(currentValidation.number, tasks.automaticReverificationCutoffValidationNumber),
        ),
      ),
    )
    .orderBy(reporter.validatorAgentId, rootFinding.id, validationFindings.id);
  const userLineage = (repair: (typeof selected)[number]) =>
    userLineageState({
      rootRequesterKind: repair.requesterKind,
      severity: repair.severity,
      rootDecision: repair.rootDecision,
      lineageReverifications: repair.lineageReverifications,
    });
  // A user lineage past its cap is never assigned again; the submission closes
  // it (`closeCappedUserLineages`).
  const repairs = selected.filter((repair) => userLineage(repair) !== "capped");

  interface ReverifyGroup {
    reverifyValidationId: string | null;
    roleSlug: string;
    requester: ValidationRoundRequester;
    lineageRootFindingIds: string[];
    repairs: ReverificationRepair[];
  }
  // Reporter topology resolves once per reporter, however many of its repairs
  // are grouped and regrouped below.
  const reporterSlugs = new Map<string, Promise<string | null>>();
  const freshRoles = new Map<string, ReturnType<typeof resolveValidatorRole>>();
  // One re-verification pass per selected validator over the given repairs.
  async function passesForRepairs(
    selection: readonly (typeof repairs)[number][],
  ): Promise<PlannedValidationPass[]> {
    const grouped = new Map<string, ReverifyGroup>();
    for (const repair of selection) {
      const carriedLineage =
        repair.carriedToTaskId === target.taskId ||
        repair.currentValidationTaskId !== repair.reporterTaskId;
      const validatorOwnerTaskId = carriedLineage
        ? target.taskId
        : (repair.reporterAgentTaskId ?? repair.requesterTaskId ?? target.taskId);
      const slugKey = `${validatorOwnerTaskId}\0${repair.reporterRoleId ?? ""}\0${repair.reporterRoleSlug ?? ""}`;
      let slugLookup = reporterSlugs.get(slugKey);
      if (!slugLookup) {
        slugLookup = reporterRoleSlug(db, validatorOwnerTaskId, {
          requestedRoleId: repair.reporterRoleId,
          requestedRoleSlug: repair.reporterRoleSlug,
        });
        reporterSlugs.set(slugKey, slugLookup);
      }
      const roleSlug = await slugLookup;
      // A goal repair always names its original reviewer; admission records it
      // unavailable when that reviewer cannot take it.
      const exactGoalReviewer = goalReview(repair.requesterKind) && !carriedLineage;
      // Elsewhere the original reviewer takes it unless its lineage was carried
      // to a replacement task, its row or role is gone, or its last assigned
      // re-verification was unavailable or errored (a broken review checkout
      // would fail again); a fresh instance of the role takes it then.
      const exactReviewer =
        exactGoalReviewer ||
        (!carriedLineage &&
          repair.reporterAgentId !== null &&
          repair.reporterAgentTaskId === validatorOwnerTaskId &&
          roleSlug !== null &&
          repair.assignedReverifyStatus !== "unavailable" &&
          repair.assignedReverifyStatus !== "errored");
      let selectedSlug: string;
      if (exactReviewer) {
        selectedSlug =
          roleSlug ?? normalizeValidatorRoleSlug(repair.reporterRoleSlug ?? "unavailable");
      } else {
        const roleKey = `${validatorOwnerTaskId}\0${roleSlug ?? ""}`;
        let roleLookup = freshRoles.get(roleKey);
        if (!roleLookup) {
          roleLookup = resolveValidatorRole(db, {
            targetTaskId: target.taskId,
            validatorOwnerTaskId,
            ...(roleSlug === null ? {} : { roleSlug }),
          });
          freshRoles.set(roleKey, roleLookup);
        }
        const role = await roleLookup;
        if (!role.ok) continue;
        selectedSlug = role.role.slug;
      }
      const selectedId = exactReviewer ? repair.reporterAgentId : null;
      const groupKey = !exactReviewer
        ? `fresh:${validatorOwnerTaskId}:${selectedSlug}`
        : selectedId === null
          ? repair.reporterValidationId
          : String(selectedId);
      const requester: ValidationRoundRequester = {
        kind: repair.requesterKind ?? "system",
        validatorOwnerTaskId,
        ...(repair.requestedByAgentId === null
          ? {}
          : { requestedByAgentId: repair.requestedByAgentId }),
        ...(repair.requesterUserId === null ? {} : { requesterUserId: repair.requesterUserId }),
        ...(repair.requesterTaskId === null ? {} : { requesterTaskId: repair.requesterTaskId }),
      };
      const current = grouped.get(groupKey);
      const rootId = repair.lineageRootFindingId;
      const entry = {
        ref: formatValidationFindingRef(
          repair.projectSlug,
          repair.validationNumber,
          repair.findingPosition + 1,
        ),
        disputed: repair.rootDecision === "wont_fix",
        rationale: repair.rootRationale,
        ownerComments: repair.ownerComments ?? [],
      };
      if (current) {
        if (!current.lineageRootFindingIds.includes(rootId))
          current.lineageRootFindingIds.push(rootId);
        current.repairs.push(entry);
        if (goalReview(requester.kind)) current.requester = requester;
      } else {
        grouped.set(groupKey, {
          roleSlug: selectedSlug,
          reverifyValidationId: exactReviewer ? repair.reporterValidationId : null,
          requester,
          lineageRootFindingIds: [rootId],
          repairs: [entry],
        });
      }
    }

    return [...grouped.values()].map((group) => ({
      roleSlug: group.roleSlug,
      ...(group.reverifyValidationId === null
        ? {}
        : { reverifyValidationId: group.reverifyValidationId }),
      purpose: "reverify",
      requester: group.requester,
      lineageRootFindingIds: group.lineageRootFindingIds,
      assignment: formatReverificationAssignment(targetRef, group.repairs),
    }));
  }

  const reverifications = await passesForRepairs(repairs);

  const [task] = await db
    .select({
      validationEffort: tasks.validationEffort,
      planOffset: tasks.planValidationPassOffset,
      resultOffset: tasks.resultValidationPassOffset,
    })
    .from(tasks)
    .where(eq(tasks.id, target.taskId))
    .limit(1);
  if (!task) throw new McpToolError("validation target task not found");

  const goalRepairs = reverifications.filter((pass) => goalReview(pass.requester.kind));
  const reverificationBound = validationEffortBudget(task.validationEffort);
  if (reverifications.length > 0) {
    if (reverificationBound <= 0) return reverifications;
    const chain = await consecutiveReverifications(db, target.taskId, target.kind);
    if (chain < reverificationBound) return reverifications;
  }
  // At the chain bound ordinary repairs give way to a fresh pass. Three kinds
  // of repair stay, selected together and grouped once per reviewer: goal
  // repairs; an owner's answer, a person's instruction re-verified on every
  // resubmission until it resolves; and a user-requested lineage with
  // re-verifications still owed under its cap. An answer takes the fresh
  // pass's slot, since a round gives each pass its own agent.
  const goalRoots = new Set(goalRepairs.flatMap((pass) => pass.lineageRootFindingIds));
  const answered = (repair: (typeof repairs)[number]) =>
    repair.rootDecision === "answer" && !goalRoots.has(repair.lineageRootFindingId);
  const boundRepairs = await passesForRepairs(
    repairs.filter(
      (repair) =>
        goalRoots.has(repair.lineageRootFindingId) ||
        answered(repair) ||
        userLineage(repair) === "protected",
    ),
  );
  if (repairs.some(answered)) return boundRepairs;
  const passes: PlannedValidationPass[] = [...boundRepairs];
  const offset = target.kind === "plan" ? (task.planOffset ?? 0) : (task.resultOffset ?? 0);
  const budget = await validationBudgetState(db, {
    taskId: target.taskId,
    kind: target.kind,
    effort: task.validationEffort,
    offset,
  });
  if (budget.budget > 0 && !budget.exhausted) {
    const selected = await resolveValidatorRole(db, {
      targetTaskId: target.taskId,
      validatorOwnerTaskId: target.taskId,
    });
    if (selected.ok) {
      passes.push({
        roleSlug: selected.role.slug,
        purpose: "fresh",
        requester: { kind: "system", validatorOwnerTaskId: target.taskId },
        lineageRootFindingIds: [],
        assignment:
          target.kind === "result"
            ? await buildFrozenResultValidationContent(db, {
                taskId: target.taskId,
                attemptId: target.attemptId,
              })
            : formatFreshPlanValidationAssignment(targetRef),
      });
    }
  }
  // Nothing else to review: a solo workflow still re-verifies memory changed
  // since the last review, since no coordinator reviews it there.
  if (passes.length === 0 && target.kind === "result") {
    const memory = await soloMemoryReverificationPass(db, target, targetRef);
    if (memory) passes.push(memory.pass);
  }
  return passes;
}

/** Atomically materialize the resubmission's re-verification and fresh pass list. */
export async function scheduleReverificationForTarget(
  db: AppDb,
  input: { target: ValidationRoundTarget; commandId: string },
): Promise<OpenValidationRoundResult | null> {
  const publication = captureValidationEntityPublication(db);
  const result = await withNotificationPublicationTransaction(db, async (tx) => {
    const passes = await planPassesForTarget(tx, input.target);
    if (passes.length === 0) return null;
    return openRound(
      tx,
      {
        target: input.target,
        requester: { kind: "system", validatorOwnerTaskId: input.target.taskId },
        passes,
        commandId: input.commandId,
      },
      publication,
    );
  });
  await publication.publish();
  return result;
}

/**
 * Reset any in-flight (`running`) validation passes owned by a validator agent
 * that has died/errored. Without this the `validations` row stays `running`
 * forever and the UI shows a perpetual "validating…" spinner. Flips the rows to
 * `errored` (status), stamps `completedAt`, and pushes a `validationChanged`
 * slice so the plan panel / code-review button refresh. Safe no-op when the
 * agent has no running passes.
 */
/** The unlocked candidate prefilter of `failRunningValidationsForAgent`, over `validations`. */
export function runningValidationsForAgentWhere(
  validatorAgentId: number,
  expectedExecutionGeneration: number,
  validationIds?: readonly string[],
) {
  return and(
    eq(validations.validatorAgentId, validatorAgentId),
    eq(validations.validatorExecutionGeneration, expectedExecutionGeneration),
    inArray(
      validations.status,
      // An exact capture replays its own Plan settlement, which commits the
      // pass before its round (`recordPlanValidationUnavailable`).
      validationIds === undefined ? ["running", "errored"] : ["running", "errored", "unavailable"],
    ),
    validationIds === undefined ? undefined : inArray(validations.id, [...validationIds]),
  );
}

export async function failRunningValidationsForAgent(
  db: AppDb,
  validatorAgentId: number,
  expectedExecutionGeneration: number,
  authority?: SessionAuthority,
  alreadyInTransaction = false,
  deferPostCommit?: (effect: () => Promise<void>) => void,
  postCommitDb?: AppDb,
  controls: FailedValidationControls = {},
): Promise<void> {
  void authority;
  // This query is only a non-authoritative prefilter. Each candidate must still
  // be the exact active ref in the locked composite snapshot below.
  const candidates = await db
    .select()
    .from(validations)
    .where(
      runningValidationsForAgentWhere(
        validatorAgentId,
        expectedExecutionGeneration,
        controls.validationIds,
      ),
    );
  const lossReason = await validationLossReason(db, validatorAgentId, controls.reason);
  // The prefilter is unlocked. Every settlement below re-checks the generation
  // under the pass lock, so a retry replacement that rebinds the pass after
  // this read keeps it.
  await controls.afterCandidates?.();
  for (const validation of candidates) {
    if (validation.status === "unavailable") {
      if (
        usesPlanLifecycle(validation.kind) &&
        validation.isReverification !== true &&
        validation.roundId !== null
      ) {
        await settleRoundIfTerminal(db, { validationId: validation.id, status: "unavailable" });
        await controls.afterLifecycleCommit?.();
      }
      continue;
    }
    if (validation.isReverification === true) {
      const recordLostReverification = async (targetDb: AppDb) => {
        await settleRoundIfTerminal(targetDb, {
          validationId: validation.id,
          status: "unavailable",
          unavailableCode: "validator_session_lost",
          unavailableReason: `Validator role '${validation.requestedRoleSlug ?? "unknown"}' could not be restarted.`,
          commandId: `validation:${validation.id}:lost:${String(expectedExecutionGeneration)}`,
          expectedValidatorExecutionGeneration: expectedExecutionGeneration,
        });
        if (validation.requesterKind !== "goalie" && validation.requestedByAgentId !== null) {
          const requestedByAgentId = validation.requestedByAgentId;
          const queued = await targetDb.transaction(async (tx) => {
            const [requester] = await tx
              .select({ executionGeneration: agents.executionGeneration })
              .from(agents)
              .where(eq(agents.id, requestedByAgentId))
              .limit(1);
            if (!requester) return null;
            const stamped = await tx
              .update(validations)
              .set({ unavailableNoticeEnqueuedAt: new Date() })
              .where(
                and(
                  eq(validations.id, validation.id),
                  eq(validations.status, "unavailable"),
                  isNull(validations.unavailableNoticeEnqueuedAt),
                ),
              )
              .returning({ id: validations.id });
            if (stamped.length === 0) return null;
            return insertPendingAgentInput(
              tx,
              {
                kind: "validation_notice",
                id: `validation:${validation.id}:unavailable`,
                taskId: validation.taskId,
                targetAgentId: requestedByAgentId,
                payload: formatReverificationUnavailableMessage(validation.requestedRoleSlug),
                notificationId: `validation:${validation.id}:unavailable`,
              },
              { emit: { kind: "validation_notice" } },
              { ignoreConflict: { target: pendingAgentInputs.id } },
            );
          });
          if (queued) {
            if (queued.event) await publishInsertedTaskEvent(targetDb, queued.event);

            await dispatchQueuedInputAfterCommit(targetDb, {
              agentId: requestedByAgentId,
              armed: null,
            });
          }
        }
        await controls.afterLifecycleCommit?.();
      };
      if (alreadyInTransaction) {
        if (!deferPostCommit || !postCommitDb) {
          throw new Error("transactional validation loss requires a postcommit tail target");
        }
        deferPostCommit(() => recordLostReverification(postCommitDb));
      } else {
        await recordLostReverification(db);
      }
      continue;
    }
    if (usesPlanLifecycle(validation.kind)) {
      if (validation.planId === null) continue;
      const markUnavailable = async (targetDb: AppDb) => {
        await ignoreStaleLoss(() =>
          recordPlanValidationUnavailable(targetDb, {
            taskId: validation.taskId,
            planId: validation.planId,
            validationId: validation.id,
            commandId: `validation:${validation.id}:lost:${String(expectedExecutionGeneration)}`,
            reason: lossReason,
            status: "errored",
            expectedValidatorExecutionGeneration: expectedExecutionGeneration,
            ...(controls.keepValidatorProcess === true ? { keepValidatorProcess: true } : {}),
          }),
        );
        await controls.afterLifecycleCommit?.();
      };
      if (alreadyInTransaction) {
        if (!deferPostCommit || !postCommitDb) {
          throw new Error("transactional validation loss requires a postcommit tail target");
        }
        deferPostCommit(() => markUnavailable(postCommitDb));
      } else {
        await markUnavailable(db);
      }
      continue;
    }
    const [resultOwner] = await db
      .select({
        resultId: resultValidationLinks.resultId,
        attemptId: resultValidationLinks.attemptId,
      })
      .from(resultValidationLinks)
      .where(eq(resultValidationLinks.validationId, validation.id))
      .limit(1);
    if (resultOwner) {
      const markUnavailable = async (targetDb: AppDb) => {
        await ignoreStaleLoss(() =>
          recordResultValidationUnavailable(targetDb, {
            taskId: validation.taskId,
            resultId: resultOwner.resultId,
            attemptId: resultOwner.attemptId,
            validationId: validation.id,
            commandId: `validation:${validation.id}:lost:${String(expectedExecutionGeneration)}`,
            reason: lossReason,
            status: "errored",
            expectedValidatorExecutionGeneration: expectedExecutionGeneration,
          }),
        );
        await controls.afterLifecycleCommit?.();
      };
      if (alreadyInTransaction) {
        if (!deferPostCommit || !postCommitDb) {
          throw new Error("transactional validation loss requires a postcommit tail target");
        }
        deferPostCommit(() => markUnavailable(postCommitDb));
      } else {
        await markUnavailable(db);
      }
      continue;
    }
    const headSha = validation.commitSha;
    if (headSha === null) {
      const failUnlinkedValidation = async (writer: Tx) => {
        const [task] = await writer
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, validation.taskId))
          .for(TASK_ROW_LOCK)
          .limit(1);
        if (task === undefined) return false;
        const exactPass = and(
          eq(validations.id, validation.id),
          eq(validations.taskId, validation.taskId),
          eq(validations.validatorAgentId, validatorAgentId),
          eq(validations.validatorExecutionGeneration, expectedExecutionGeneration),
          eq(validations.status, "running"),
        );
        const [pass] = await writer
          .select({ reservedRuntimeId: validations.reservedRuntimeId })
          .from(validations)
          .where(exactPass)
          .for("update")
          .limit(1);
        if (!pass) return false;
        const updated = await writer
          .update(validations)
          .set({ status: "errored", reservedRuntimeId: null, completedAt: new Date() })
          .where(exactPass)
          .returning({ id: validations.id });
        if (updated.length === 0) return false;
        if (pass.reservedRuntimeId !== null)
          await requestRuntimeSlotWake(writer, pass.reservedRuntimeId);
        await recordTaskCardUpsert(writer, {
          projectId: task.projectId,
          taskId: validation.taskId,
          writerKind: "validation",
        });
        return true;
      };
      const publish = (targetDb: AppDb) =>
        publishCommittedTaskMutationWithoutPreImage(targetDb, {
          taskId: validation.taskId,
          signals: [{ tag: "validationChanged" }, { tag: "taskChanged" }],
          slices: ["validations", "taskState"],
        });
      if (alreadyInTransaction) {
        if (!deferPostCommit || !postCommitDb) {
          throw new Error("transactional validation loss requires a postcommit tail target");
        }
        if (await failUnlinkedValidation(db as AppDb & Tx)) {
          deferPostCommit(() => publish(postCommitDb));
        }
      } else if (await withNotificationPublicationTransaction(db, failUnlinkedValidation)) {
        await publish(db);
      }
      continue;
    }
    const markUnavailable = async (targetDb: AppDb) => {
      await ignoreStaleLoss(() =>
        recordRepositoryValidationUnavailable(targetDb, {
          taskId: validation.taskId,
          validationId: validation.id,
          headSha,
          commandId: `validation:${validation.id}:lost:${String(expectedExecutionGeneration)}`,
          reason: lossReason,
          status: "errored",
          expectedValidatorExecutionGeneration: expectedExecutionGeneration,
        }),
      );
      await controls.afterLifecycleCommit?.();
    };
    if (alreadyInTransaction) {
      if (!deferPostCommit || !postCommitDb) {
        throw new Error("transactional validation loss requires a postcommit tail target");
      }
      deferPostCommit(() => markUnavailable(postCommitDb));
    } else {
      await markUnavailable(db);
    }
  }
}

export interface FailedValidationControls {
  /** Settle only these passes: a restart loss captured them under the task lock. */
  validationIds?: readonly string[];
  /** Why the passes are lost, completing "Validation could not complete because …". */
  reason?: string;
  /**
   * Arm no stop for the validator: a restart loss leaves its process to the
   * Start's replacement stop, or to the process a rejected stop kept.
   */
  keepValidatorProcess?: boolean;
  afterLifecycleCommit?: () => Promise<void> | void;
  /** Test seam: runs after the unlocked candidate read, before any settlement. */
  afterCandidates?: () => Promise<void> | void;
}

/**
 * The settlement reason for a lost pass: the caller's, else what the
 * validator row records. An errored row names its error; anything else (an
 * exit, a removed agent) became unavailable.
 */
async function validationLossReason(
  db: AppDb,
  validatorAgentId: number,
  reason: string | undefined,
): Promise<string> {
  if (reason !== undefined) return `Validation could not complete because ${reason}.`;
  const [validator] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, validatorAgentId))
    .limit(1);
  return validator?.state === "errored"
    ? `Validation could not complete because the validator agent errored: ${describeAgentErrorState(validator)}`
    : "Validation could not complete because the validator agent became unavailable.";
}

/** A loss settlement that found its pass rebound to another generation did nothing. */
async function ignoreStaleLoss<T>(settle: () => Promise<T>): Promise<void> {
  try {
    await settle();
  } catch (error) {
    if (!(error instanceof StaleValidationLossError)) throw error;
  }
}

// Minimal dispatch prompts: the validator role's own system prompt carries the
// review methodology, so the question only supplies the facts the validator
// can't infer — the plan file path / the branches to diff — plus the reporting
// contract: findings go back through report_finding and the pass ends through
// complete_validation.
/**
 * Control-plane-driven validation pass: create a `validations` row + a
 * `question` todo on the validator agent (asked on behalf of the coordinator
 * so the validator's findings are delivered back to the
 * coordinator). Emits a `ValidationStarted` event. Throws McpToolError if the
 * workflow has no validator or no coordinator. The pass runs on a fresh
 * instance of the requested role (the task's never-reviewed pre-created row,
 * else a new `slug_N`), spawned lazily by its assignment.
 *
 * `automatic` marks passes kicked by the effort gates (plan/result) rather than
 * requested by a user/agent — only automatic passes can auto-fail a task at
 * full effort, so a user's Validate click never can. It defaults to `false`.
 * `attempt` is the 1-based per-kind counter stamped on the row (count of prior
 * passes of this kind + 1); nothing here consults `validationEffort`, which is
 * why a manual pass runs with the dial `off` and past the budget.
 *
 * A browser request must carry `renderedRequest` — the witness the user's
 * screen was rendered from, for either kind. It pins the revision/cycle, the
 * current plan, both active-validation refs, the review owner, the pending
 * question/effect sets, and both execution generations, so a click made against
 * a screen the task has moved past is refused instead of validating something
 * else.
 *
 * Dedupe: if a `running` pass of the same kind (and same plan, for plan passes)
 * already exists, returns it without creating a duplicate.
 */
/**
 * Whether a Result on this task is reviewed against a repository (the
 * subject `resolveResultPolicy` dispatches automatic passes for with the
 * writable-snapshot topology rule). Itemless Results are not.
 */
async function resultSubjectRequiresRepository(
  db: AppDb,
  task: typeof tasks.$inferSelect,
): Promise<boolean> {
  const binding = await readTaskBinding(db, task);
  const { primaryKind } = resolveResultPolicySubject(task);
  if (binding.kind === "unbound" && primaryKind !== "itemless")
    throw new McpToolError("Result repository unavailable");
  return primaryKind === "repository" || primaryKind === "goal_child";
}

export async function requestValidation(
  db: AppDb,
  input: {
    taskId: string;
    kind: ValidationKind;
    automatic?: boolean;
    commandId?: string;
    ingress?: "browser" | "mcp_agent" | "effect_callback";
    /** Required for a browser's manual validation command, plan or code. */
    renderedRequest?: ValidationRequest;
    /** User text from a task-chat validator mention, appended to the assignment. */
    userInstructions?: string;
    /**
     * The validator agent a task-chat mention named: the request runs on a
     * fresh instance of its role. Without it the default role is used.
     */
    validatorAgentId?: number;
    /**
     * A task-chat mention: when a round already runs on the exact target, add
     * a pass on a fresh instance of the role to it. Refusals then write
     * nothing target-wide.
     */
    joinActiveRound?: boolean;
    /** The member behind a user request, recorded on a joined pass. */
    requesterUserId?: string;
    /** Explicit human admission authority, independent of requester attribution. */
    participantUserId?: string;
    /** Exact submitted Result attempt for a Result validation pass. */
    resultAttempt?: {
      projectId: string;
      resultId: string;
      attemptId: string;
      commitSha: string | null;
    };
  },
): Promise<{ validationId: string; deduped: boolean }> {
  const { taskId, kind } = input;
  const automatic = input.automatic ?? false;
  const taskRows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  const task = taskRows[0];
  if (!task) throw new McpToolError("task not found");

  // A goal has no control-plane validation path: the goalie owns verification
  // and spawns a fresh validator per child via `add_worker`. The UI never offers this (snapshot `hasValidator` is false for
  // a goal) — this is the server-side backstop.
  if (task.kind === "goal") {
    throw new McpToolError("goal tasks do not use the control-plane validation path");
  }
  if (task.kind === "manager") throw new McpToolError("A Manager task has no validation");

  const needsRepository = kind === "result" && (await resultSubjectRequiresRepository(db, task));
  const renderedRequest = input.renderedRequest;
  const stableCommandId = input.commandId ?? ulid();
  const renderedTarget = renderedRequest?.target;
  const requestedResultAttempt =
    input.resultAttempt ??
    (renderedTarget?.kind === "result_attempt"
      ? {
          projectId: task.projectId,
          resultId: renderedTarget.resultId,
          attemptId: renderedTarget.attemptId,
          commitSha: null,
        }
      : undefined);
  let mentioned: { agentId: number; roleSlug: string } | undefined;
  if (input.validatorAgentId !== undefined) {
    const [row] = await db
      .select({ roleName: roles.name })
      .from(agents)
      .innerJoin(roles, eq(roles.id, agents.roleId))
      .where(and(eq(agents.id, input.validatorAgentId), eq(agents.taskId, taskId)))
      .limit(1);
    if (!row) throw new McpToolError("validator agent not found on this task");
    mentioned = { agentId: input.validatorAgentId, roleSlug: row.roleName };
  }
  // The exact Plan the request was rendered against. A join never moves to a newer revision.
  const renderedPlanId = renderedTarget?.kind === "plan" ? renderedTarget.planId : undefined;
  // A refused join preserves the round and target standing.
  const joining =
    input.joinActiveRound === true &&
    (await readRunningRoundTarget(db, taskId, kind, requestedResultAttempt, renderedPlanId)) !==
      null;
  // A manual request never settles an attempt whose automatic round is
  // deferred to the coordinator's review dream; the locked writers recheck.
  if (kind === "result" && requestedResultAttempt && !joining && !automatic) {
    await refuseManualResultValidationWhileDeferred(db, {
      taskId,
      attemptId: requestedResultAttempt.attemptId,
    });
  }
  // Records the target-level unavailability, then refuses. A round admitted on
  // the target after `joining` was read makes the writer refuse under the task
  // lock, and the request fails with nothing written.
  const refuseResultTarget = async (
    commandSuffix: string,
    reason: string,
    message: string,
  ): Promise<never> => {
    if (!requestedResultAttempt) throw new McpToolError(message);
    try {
      await recordResultValidationUnavailable(db, {
        taskId,
        resultId: requestedResultAttempt.resultId,
        attemptId: requestedResultAttempt.attemptId,
        validationId: null,
        commandId: `${stableCommandId}:${commandSuffix}`,
        reason,
        manual: true,
      });
    } catch (error) {
      if (error instanceof ResultValidationRoundRunningError) throw new McpToolError(message);
      throw error;
    }
    throw new ResultValidationUnavailableError(message);
  };
  // Every user round runs on a fresh instance of the mentioned validator's
  // role, or of the default role; the instance is acquired under the
  // admission lock.
  const validatorResolution = await resolveValidatorRole(db, {
    targetTaskId: taskId,
    validatorOwnerTaskId: taskId,
    ...(mentioned ? { roleSlug: mentioned.roleSlug } : {}),
  });
  if (!validatorResolution.ok && kind === "result" && requestedResultAttempt && !joining) {
    await refuseResultTarget(
      "validator-topology",
      "The workflow does not have one eligible validator for this Result.",
      validatorResolution.message,
    );
  }
  if (!validatorResolution.ok) {
    const missingValidator = validatorResolution.code === "no_validator_roles";
    if (kind === "plan") {
      const state = missingValidator && !joining ? await readValidationState(db, taskId) : null;
      if (state?.phase === "plan" && state.currentPlanId && missingValidator) {
        await recordPlanValidationUnavailable(db, {
          taskId,
          planId: state.currentPlanId,
          validationId: null,
          commandId: `${stableCommandId}:no-validator`,
          reason: "No eligible validator is available for this Plan.",
        });
      }
    } else if (requestedResultAttempt && missingValidator && !joining) {
      await refuseResultTarget(
        "no-validator",
        "No eligible validator is available for this Result.",
        validatorResolution.message,
      );
    }
    throw new McpToolError(validatorResolution.message);
  }
  if (renderedRequest && renderedRequest.validatorRoleId !== validatorResolution.role.id)
    throw new McpToolError("rendered validator role is stale");
  if (chatRoutingContext.getStore()) {
    const refusal = await validatorMentionRefusal(db, { task });
    if (refusal) throw new McpToolError(refusal);
  }
  let prepared: PreparedValidatorInstance;
  try {
    prepared = await prepareValidatorInstanceForRole(db, {
      ownerTaskId: taskId,
      role: validatorResolution.role,
    });
  } catch (error) {
    if (!(error instanceof McpToolError) && !(error instanceof ExecutionRepoUnavailableError))
      throw error;
    const reason = `The ${validatorResolution.role.slug} validator cannot start: ${error.message}`;
    if (!joining && kind === "plan") {
      const state = await readValidationState(db, taskId);
      if (state?.phase === "plan" && state.currentPlanId) {
        await recordPlanValidationUnavailable(db, {
          taskId,
          planId: state.currentPlanId,
          validationId: null,
          commandId: `${stableCommandId}:validator-unavailable`,
          reason,
        });
      }
    } else if (!joining && requestedResultAttempt) {
      await refuseResultTarget("validator-unavailable", reason, error.message);
    }
    throw new McpToolError(error.message);
  }

  const coordinator = await getCoordinatorAgentForTask(db, taskId);
  if (!coordinator) throw new McpToolError("no coordinator for this task");
  if (
    kind === "result" &&
    needsRepository &&
    !codeValidationTopologyIsEligible({
      coordinator,
      validatorTopology: validatorResolution.topology,
      validator: { executionRepo: prepared.executionRepo },
    })
  ) {
    const message =
      "Code validation requires both coordinator and validator on writable host snapshots; code changes need a separate development task created by a project member.";
    if (requestedResultAttempt && !joining) {
      await refuseResultTarget(
        "topology-unavailable",
        "Code validation requires coordinator and validator writable repository snapshots.",
        message,
      );
    }
    throw new McpToolError(message);
  }

  const openLifecycleValidation = async (): Promise<{
    validationId: string;
    deduped: boolean;
  }> => {
    if (usesPlanLifecycle(kind)) {
      const currentPlanId = await readCurrentPlanOwnerId(db, taskId);
      if (currentPlanId === null) throw new McpToolError("current plan not found");
      const planRef = await formatPlanRevisionRefById(db, {
        projectId: task.projectId,
        projectSlug: await projectSlugOf(db, task.projectId),
        taskId,
        planId: currentPlanId,
      });
      return requestPlanValidationLifecycle(db, {
        task,
        prepared,
        coordinator,
        automatic,
        participantUserId: automatic ? undefined : input.participantUserId,
        commandId: stableCommandId,
        ingress: input.ingress ?? (automatic ? "effect_callback" : "mcp_agent"),
        renderedRequest,
        assignmentContent:
          input.userInstructions === undefined
            ? formatPlanValidationAssignment(planRef)
            : `${formatPlanValidationAssignment(planRef)}\n\n${formatValidationUserInstructions(input.userInstructions)}`,
      });
    }
    if (kind === "result" && requestedResultAttempt) {
      return requestResultValidationLifecycle(db, {
        task,
        prepared,
        coordinator,
        automatic,
        participantUserId: automatic ? undefined : input.participantUserId,
        commandId: stableCommandId,
        ingress: input.ingress ?? (automatic ? "effect_callback" : "mcp_agent"),
        renderedRequest,
        userInstructions: input.userInstructions,
        resultAttempt: requestedResultAttempt,
      });
    }
    throw new McpToolError("Result validation requires an exact Result attempt");
  };
  if (input.joinActiveRound !== true) {
    const opened = await openLifecycleValidation();
    if (!opened.deduped) await wakeDormantValidationTarget(db, taskId);
    return opened;
  }

  // A task-chat mention adds the validator to a running round on the exact
  // target, or opens the round when none runs.
  const ownId = userRequestValidationId(stableCommandId);
  const joinRound = async () => {
    const target = await readRunningRoundTarget(
      db,
      taskId,
      kind,
      requestedResultAttempt,
      renderedPlanId,
    );
    if (target === null) return null;
    const joined = await joinRunningRound(db, {
      participantUserId: automatic ? undefined : input.participantUserId,
      target,
      prepared,
      coordinator: renderedRequest?.coordinator ?? {
        id: coordinator.id,
        executionGeneration: coordinator.executionGeneration,
      },
      ...(input.requesterUserId === undefined ? {} : { requesterUserId: input.requesterUserId }),
      commandId: stableCommandId,
      assignmentBody: async (tx) => {
        const content =
          target.kind === "plan"
            ? formatPlanValidationAssignment(
                await formatPlanRevisionRefById(tx, {
                  projectId: task.projectId,
                  projectSlug: await projectSlugOf(tx, task.projectId),
                  taskId,
                  planId: target.planId,
                }),
              )
            : await buildFrozenResultValidationContent(tx, {
                taskId,
                attemptId: target.attemptId,
              });
        return input.userInstructions === undefined
          ? content
          : `${content}\n\n${formatValidationUserInstructions(input.userInstructions)}`;
      },
    });
    return joined.kind === "joined"
      ? { validationId: joined.validationId, deduped: joined.deduped }
      : null;
  };
  if (joining) {
    const joined = await joinRound();
    if (joined) return joined;
  }
  const opened = await openLifecycleValidation();
  if (opened.deduped && opened.validationId !== ownId) {
    // Another request opened a round between the read and the open.
    const joined = await joinRound();
    if (joined) return joined;
    throw new McpToolError("the validation round changed while joining; request it again");
  }
  if (!opened.deduped) await wakeDormantValidationTarget(db, taskId);
  return opened;
}

async function projectSlugOf(db: AppDb | Tx, projectId: string): Promise<string> {
  const [project] = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) throw new McpToolError("project not found");
  return project.slug;
}

/**
 * The running round that owns the exact target a request names, if any. A Plan
 * request names its rendered revision; without one it names the current Plan.
 */
async function readRunningRoundTarget(
  db: AppDb,
  taskId: string,
  kind: ValidationKind,
  resultAttempt: { resultId: string; attemptId: string } | undefined,
  renderedPlanId: string | undefined,
): Promise<ValidationRoundTarget | null> {
  if (usesPlanLifecycle(kind)) {
    const planId = renderedPlanId ?? (await readCurrentPlanOwnerId(db, taskId));
    if (planId === null) return null;
    const [round] = await db
      .select({ id: validationRounds.id })
      .from(validationRounds)
      .where(
        and(
          eq(validationRounds.taskId, taskId),
          eq(validationRounds.targetKind, "plan"),
          eq(validationRounds.planId, planId),
          eq(validationRounds.status, "running"),
        ),
      )
      .limit(1);
    return round ? { kind: "plan", taskId, planId } : null;
  }
  if (!resultAttempt) return null;
  const [round] = await db
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, taskId),
        eq(validationRounds.targetKind, "result"),
        eq(validationRounds.attemptId, resultAttempt.attemptId),
        eq(validationRounds.status, "running"),
      ),
    )
    .limit(1);
  return round
    ? {
        kind: "result",
        taskId,
        resultId: resultAttempt.resultId,
        attemptId: resultAttempt.attemptId,
      }
    : null;
}

/**
 * A pass admitted on a parked task has its assignment row queued. Draining the
 * task's rows wakes it through that row, the same way any dormant input does.
 */
export async function wakeDormantValidationTarget(db: AppDb, taskId: string): Promise<void> {
  if (await readTaskExecutionPaused(db, { taskId })) return;
  const [state] = await db
    .select({ phase: taskStates.phase, assessMode: taskStates.assessMode })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  if (state?.phase !== "assess" || state.assessMode !== "dormant") return;

  await ensurePendingInputsDrainableForTask(db, taskId);
}

/**
 * Start the passes queued behind a finished one. Promotion locks runtime
 * capacity before tasks, so it needs a root handle that holds neither. The
 * finished pass is committed either way, and a failure here is left to
 * `sweepDeferredValidationAdmissions`: a pass promotion never committed stays
 * `queued`, and one whose dispatch failed keeps its pending input and spawn
 * owner for their own sweeps. Returns the queued passes settled as lost.
 */
async function promoteQueuedPassesAfterCompletion(
  root: AppDb,
  agentId: number,
): Promise<readonly string[]> {
  try {
    return (await promoteDeferredValidationPasses(root, agentId)).settled;
  } catch (error) {
    logStateDecision({
      subject: "agent",
      subjectId: String(agentId),
      decision: "obsolete",
      reason: "validation_promotion_failed",
      site: "validation.complete.promote",
      agentId: String(agentId),
      detail: { error: error instanceof Error ? error.message : String(error) },
    });
    return [];
  }
}

/** Complete one pass. Findings are reported before this call and the round owns the gate. */
export async function completeValidationPass(
  db: AppDb,
  args: {
    binding?: ValidatorPassBinding;
    validationId: string;
    todoId: string;
    summary: string;
    senderAgentId: number;
    senderWire: string;
    commandId: string;
  },
  hooks?: { afterCommitBeforeDelivery?: () => void | Promise<void> },
): Promise<{ validationId: string; roundId: string; settled: boolean }> {
  const summary = args.summary.trim();
  if (!summary) throw new McpToolError("validation summary is required");
  if (args.binding && args.binding.agentId !== args.senderAgentId) {
    throw new McpToolError("only the assigned validator may complete this validation");
  }

  const publication = captureValidationEntityPublication(db);
  let completionEvent: NonNullable<Awaited<ReturnType<typeof insertTaskEventRow>>> | undefined;
  // A root transaction retries a stale round goal-owner prelock; a fence's propagates.
  const completionTransaction = <T>(run: (tx: Tx) => Promise<T>) =>
    withValidationRoundOwnerPrelockRetry(db, () => withNotificationPublicationTransaction(db, run));
  const completed = await completionTransaction(async (tx) => {
    deferDispatchUntilCommit(tx);
    await lockValidationTaskForPass(tx, args.validationId);
    const [sender] = await tx
      .select({ taskId: agents.taskId })
      .from(agents)
      .where(eq(agents.id, args.senderAgentId))
      .for("update")
      .limit(1);
    if (!sender) throw new McpToolError("assigned validator not found");
    if (await readTaskExecutionPaused(tx, { taskId: sender.taskId, agentId: args.senderAgentId }))
      throw new McpToolError(
        "Task paused by user. Use `todos raise --content TEXT` if you are blocked",
      );
    if (args.binding) await assertValidatorPassBinding(tx, args.binding, true);
    else await lockValidationRoundForPass(tx, args.validationId);
    const [validation] = await tx
      .select()
      .from(validations)
      .where(eq(validations.id, args.validationId))
      .for("update")
      .limit(1);
    if (!validation) throw new McpToolError("validation not found");
    if (validation.roundId === null) throw new McpToolError("validation pass has no round owner");
    if (validation.assignmentTodoId !== args.todoId) {
      throw new McpToolError("validation is not bound to this assignment todo");
    }
    if (validation.validatorAgentId !== args.senderAgentId) {
      throw new McpToolError("only the assigned validator may complete this validation");
    }
    const [todo] = await tx
      .select()
      .from(todos)
      .where(eq(todos.id, args.todoId))
      .for("update")
      .limit(1);
    if (!todo || todo.taskId !== validation.taskId)
      throw new McpToolError("validation todo not found");

    // Keep one invocation identity when a goal reviewer moves between children.
    const completionScopeTaskId = sender.taskId;
    const payloadHash = hashTaskStatePayload({
      tool: "complete_validation",
      validationId: validation.id,
      roundId: validation.roundId,
      taskId: validation.taskId,
      planId: validation.planId,
      attemptId: validation.attemptId,
      todoId: args.todoId,
      agentId: args.senderAgentId,
      executionGeneration: validation.validatorExecutionGeneration,
      summary,
    });
    const [recordedCompletion] = await tx
      .select()
      .from(validations)
      .where(
        and(
          eq(validations.completionCommandScopeTaskId, completionScopeTaskId),
          eq(validations.completionCommandId, args.commandId),
        ),
      )
      .limit(1);
    if (
      recordedCompletion &&
      (recordedCompletion.id !== validation.id ||
        recordedCompletion.completionRequestHash !== payloadHash)
    ) {
      throw new McpToolError("completion command conflicts with the committed request");
    }
    if (validation.status === "completed") {
      if (!recordedCompletion)
        throw new McpToolError("completed validation requires its original completion command");
      if (validation.result !== summary) {
        throw new McpToolError("validation already completed with a different summary");
      }
      const settlement = await settleRoundIfTerminal(
        tx,
        {
          validationId: validation.id,
          status: "completed",
          summary,
          commandId: args.commandId,
        },
        publication,
      );
      return { replayed: true, roundId: settlement.roundId, settled: settlement.settled };
    }
    if (validation.status !== "running" || todo.completed) {
      throw new McpToolError("validation assignment is no longer open");
    }

    const reportingValidation = alias(validations, "reporting_validation");
    const missing = await tx
      .select({
        projectSlug: projects.slug,
        validationNumber: reportingValidation.number,
        position: validationFindings.position,
      })
      .from(validationFindings)
      .innerJoin(reportingValidation, eq(reportingValidation.id, validationFindings.validationId))
      .innerJoin(projects, eq(projects.id, reportingValidation.projectId))
      .where(
        and(
          eq(validationFindings.reverifyValidationId, validation.id),
          eq(validationFindings.status, "open"),
        ),
      )
      .orderBy(reportingValidation.number, validationFindings.position);
    if (missing.length > 0) {
      const refs = missing.map((finding) =>
        formatValidationFindingRef(
          finding.projectSlug,
          finding.validationNumber,
          finding.position + 1,
        ),
      );
      throw new McpToolError(`missing re-verification outcomes: ${refs.join(", ")}`);
    }

    const claimed = await tx
      .update(validations)
      .set({
        completionCommandScopeTaskId: completionScopeTaskId,
        completionCommandId: args.commandId,
        completionRequestHash: payloadHash,
      })
      .where(
        and(
          eq(validations.id, validation.id),
          eq(validations.status, "running"),
          isNull(validations.completionCommandId),
        ),
      )
      .returning({ id: validations.id });
    if (claimed.length !== 1) {
      throw new McpToolError("completion command conflicts with the committed request");
    }
    const settlement = await settleRoundIfTerminal(
      tx,
      {
        validationId: validation.id,
        status: "completed",
        summary,
        commandId: args.commandId,
      },
      publication,
    );
    // The event carries the report as returned — summary plus the findings'
    // immutable fields — built by the same function that fills the settlement
    // intent. Decision and repair state are not stamped: they change after
    // completion and live on the snapshot.
    const report = await passReportPayload(tx, validation.id);
    completionEvent = await insertTaskEventRow(tx, {
      taskId: validation.taskId,
      agentId: args.senderAgentId,
      eventType: "ValidationCompleted",
      source: "system",
      payload: {
        type: "ValidationCompleted",
        validationId: validation.id,
        kind: validation.kind,
        validatorWire: args.senderWire,
        attempt: validation.attempt,
        summary: report.summary,
        findings: report.findings.map((finding) => ({
          ref: finding.ref,
          severity: finding.severity,
          title: finding.title,
          detail: finding.detail,
          path: finding.path,
        })),
      },
    });
    if (!completionEvent) throw new Error("validation completion event insert returned no row");
    return { replayed: false, roundId: settlement.roundId, settled: settlement.settled };
  });

  const entitySettlement = await publication.publish();
  await hooks?.afterCommitBeforeDelivery?.();
  if (completionEvent) await publishInsertedTaskEvent(db, completionEvent);
  const [finishedPass] = await db
    .select({
      kind: validations.kind,
      taskId: validations.taskId,
      planId: validations.planId,
      requesterKind: validations.requesterKind,
    })
    .from(validations)
    .where(eq(validations.id, args.validationId))
    .limit(1);
  if (completed.settled && finishedPass?.kind === "plan") {
    const state = await readTaskLifecycleState(db, finishedPass.taskId);
    if (state?.phase === "plan" && state.planGate === "approved_release_pending") {
      await releaseApprovedPlan(db, { taskId: finishedPass.taskId });
    } else if (
      state?.phase === "plan" &&
      state.planGate === "awaiting_goalie" &&
      finishedPass.planId
    ) {
      await dispatchGoalPlanReview(db, {
        childTaskId: finishedPass.taskId,
        planId: finishedPass.planId,
      });
    } else if (state?.phase === "plan" && state.planGate === "awaiting_user") {
      await withNotificationPublicationTransaction(db, async (tx) => {
        const [task] = await tx
          .select()
          .from(tasks)
          .where(eq(tasks.id, finishedPass.taskId))
          .for(TASK_ROW_LOCK)
          .limit(1);
        const currentState = await readTaskLifecycleState(tx, finishedPass.taskId);
        const [pending] = await tx
          .select()
          .from(plans)
          .where(
            and(
              eq(plans.id, finishedPass.planId ?? ""),
              eq(plans.taskId, finishedPass.taskId),
              eq(plans.isCurrent, true),
              eq(plans.approvalStatus, "pending"),
              eq(plans.cycle, currentState?.cycle ?? -1),
            ),
          )
          .limit(1);
        if (
          !task ||
          !pending ||
          currentState?.phase !== "plan" ||
          currentState.planGate !== "awaiting_user"
        )
          return;
        const claimed = await tx
          .update(validations)
          .set({ planApprovalNotifiedAt: new Date() })
          .where(
            and(
              eq(validations.id, args.validationId),
              eq(validations.status, "completed"),
              isNull(validations.planApprovalNotifiedAt),
            ),
          )
          .returning({ id: validations.id });
        if (!claimed.length) return;
        collectNotificationPublicationKeys(
          tx,
          await raiseNotification(tx, {
            userId: task.createdBy,
            taskId: task.id,
            category: "planApproval",
            subjectRef: `plan:${pending.id}`,
            title: "Plan ready for approval",
            body: task.title,
            url: (await buildTaskPath(tx, task.id)) ?? "/",
          }),
        );
      });
    }
  }
  // A pass queued behind this one starts now rather than on the next sweep.
  const insideTransaction = !("$client" in db);
  if (!insideTransaction) await promoteQueuedPassesAfterCompletion(db, args.senderAgentId);
  // A validator never takes another fresh review: every round provisions its
  // own instance. Once its pass is done it only waits for its repairs, so it
  // stops now, keeping its session, and frees its slot. A queued pass keeps it.
  await maybeRecycleValidator(db, String(args.senderAgentId), true);
  if (
    insideTransaction &&
    !deferAfterCommit("queued validation promotion", async (root) => {
      const lost = await promoteQueuedPassesAfterCompletion(root, args.senderAgentId);
      // The queued pass that kept the validator is gone.
      if (lost.length > 0) await maybeRecycleValidator(root, String(args.senderAgentId), true);
    })
  )
    throw new Error("Queued validation promotion requires a commit-effects collector");
  if (!completed.replayed && finishedPass && entitySettlement) {
    await publishCommittedTaskMutation(db, {
      taskId: finishedPass.taskId,
      signals: [{ tag: "todoChanged" }, { tag: "validationChanged" }, { tag: "taskChanged" }],
      settlement: entitySettlement,
    });
  }
  return {
    validationId: args.validationId,
    roundId: completed.roundId,
    settled: completed.settled,
  };
}

/** Retire validators whose cancelled pass no longer owns work. */
export async function recycleTerminalizedGoalValidatorsForTask(
  db: AppDb,
  taskId: string,
): Promise<void> {
  const rows = await db
    .select({ validatorAgentId: validations.validatorAgentId })
    .from(validations)
    .where(and(eq(validations.taskId, taskId), eq(validations.status, "cancelled")));
  const ids = [...new Set(rows.flatMap((row) => row.validatorAgentId ?? []))];
  for (const id of ids) await maybeRecycleValidator(db, String(id), true);
}
