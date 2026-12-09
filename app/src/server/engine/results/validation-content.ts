import { projectRepoSelection } from "@/server/engine/repo";
import { and, asc, desc, eq, inArray, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  formatPlanRevisionRef,
  formatResultAttemptRef,
  formatResultItemRef,
  formatTaskRef,
  formatValidationFindingRef,
} from "@/lib/unc-ref";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  findingDecisions,
  plans,
  projects,
  resultAttempts,
  resultItems,
  taskPlanCycleClaims,
  taskResults,
  tasks,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { formatFrozenResultValidationAssignment } from "@/server/engine/messages";
import { hasUnavailableDocumentResultSource } from "./source-availability";

/** Build a refs-only assignment. Validators fetch bodies through `read(ref)`. */
export async function buildFrozenResultValidationContent(
  db: AppDbOrTx,
  input: { taskId: string; attemptId: string },
): Promise<string> {
  const [owner] = await db
    .select({
      attempt: resultAttempts,
      result: taskResults,
      task: tasks,
      project: projectRepoSelection(),
    })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
    .innerJoin(projects, eq(projects.id, resultAttempts.projectId))
    .where(and(eq(resultAttempts.taskId, input.taskId), eq(resultAttempts.id, input.attemptId)))
    .limit(1);
  if (!owner) throw new McpToolError("Result validation attempt not found");

  // Primary items only. An attempt registers every commit and merge on the
  // branch as a `supporting` artifact, so listing all of them put ~50 lines of
  // "Merge branch 'x' into 'y'" in front of the reviewer — the bulk of the
  // assignment, none of the substance. The primaries are what the Result IS;
  // the rest hang off them and are reachable through `read(ref)` anyway.
  const items = await db
    .select({
      position: resultItems.position,
      type: resultItems.registeredType,
      title: resultItems.title,
      registeredType: resultItems.registeredType,
      documentId: resultItems.documentId,
      documentRevisionId: resultItems.documentRevisionId,
      documentProposalId: resultItems.documentProposalId,
      providerObservationId: resultItems.providerObservationId,
    })
    .from(resultItems)
    .where(and(eq(resultItems.attemptId, input.attemptId), eq(resultItems.role, "primary")))
    .orderBy(asc(resultItems.position));
  if (items.some(hasUnavailableDocumentResultSource)) {
    throw new McpToolError("Result contains a required document source that is unavailable");
  }
  // Plan refs carry the per-project plan claim number, one claim per cycle.
  const approvedPlans = await db
    .select({ number: taskPlanCycleClaims.number, revision: plans.revision })
    .from(plans)
    .innerJoin(
      taskPlanCycleClaims,
      and(eq(taskPlanCycleClaims.taskId, plans.taskId), eq(taskPlanCycleClaims.cycle, plans.cycle)),
    )
    .where(and(eq(plans.taskId, input.taskId), eq(plans.approvalStatus, "approved")))
    .orderBy(desc(plans.revision));

  const currentValidation = alias(validations, "current_validation");
  const reportingValidation = alias(validations, "reporting_validation");
  const rootFinding = alias(validationFindings, "root_finding");
  const repairRows = await db
    .select({
      validationNumber: currentValidation.number,
      position: validationFindings.position,
    })
    .from(validationFindings)
    .innerJoin(rootFinding, eq(rootFinding.id, validationFindings.lineageRootFindingId))
    .innerJoin(currentValidation, eq(currentValidation.id, validationFindings.validationId))
    .where(
      and(
        or(
          eq(currentValidation.taskId, input.taskId),
          eq(validationFindings.carriedToTaskId, input.taskId),
        ),
        eq(validationFindings.status, "open"),
        eq(rootFinding.decision, "fix"),
      ),
    )
    .orderBy(currentValidation.number, validationFindings.position);
  const decisionRows = await db
    .select({
      validationNumber: reportingValidation.number,
      position: rootFinding.position,
    })
    .from(findingDecisions)
    .innerJoin(rootFinding, eq(rootFinding.id, findingDecisions.findingId))
    .innerJoin(reportingValidation, eq(reportingValidation.id, rootFinding.validationId))
    .where(
      and(
        eq(reportingValidation.taskId, input.taskId),
        inArray(findingDecisions.actorKind, ["user", "goalie"]),
        inArray(findingDecisions.decision, ["answer", "reject"]),
      ),
    )
    .orderBy(reportingValidation.number, rootFinding.position, findingDecisions.seq);
  const carriedDecisionRows = await db
    .select({
      validationNumber: currentValidation.number,
      position: validationFindings.position,
    })
    .from(validationFindings)
    .innerJoin(currentValidation, eq(currentValidation.id, validationFindings.validationId))
    .innerJoin(rootFinding, eq(rootFinding.id, validationFindings.lineageRootFindingId))
    .innerJoin(findingDecisions, eq(findingDecisions.findingId, rootFinding.id))
    .where(
      and(
        eq(validationFindings.carriedToTaskId, input.taskId),
        eq(validationFindings.status, "open"),
        inArray(findingDecisions.actorKind, ["user", "goalie"]),
        inArray(findingDecisions.decision, ["answer", "reject"]),
      ),
    )
    .orderBy(currentValidation.number, validationFindings.position, findingDecisions.seq);

  const projectSlug = owner.project.slug;
  const taskRef = formatTaskRef(projectSlug, owner.task.number);
  const attemptRef = formatResultAttemptRef(
    projectSlug,
    owner.result.number,
    owner.attempt.attemptNumber,
  );
  // Plain text, not JSON. This is read as a prompt, not parsed.
  const itemLines = items.map(
    (item) =>
      `- ${formatResultItemRef(
        projectSlug,
        owner.result.number,
        owner.attempt.attemptNumber,
        item.position + 1,
      )} (${item.type}) ${item.title}`,
  );
  const repairRefs = repairRows.map((finding) =>
    formatValidationFindingRef(projectSlug, finding.validationNumber, finding.position + 1),
  );
  const decisionRefs = [
    ...new Set(
      [...decisionRows, ...carriedDecisionRows].map((finding) =>
        formatValidationFindingRef(projectSlug, finding.validationNumber, finding.position + 1),
      ),
    ),
  ];

  return formatFrozenResultValidationAssignment({
    attemptRef,
    taskRef,
    approvedPlanRefs: approvedPlans.map((plan) =>
      formatPlanRevisionRef(projectSlug, plan.number, plan.revision),
    ),
    itemLines,
    repairFindingRefs: repairRefs,
    ownerDecisionRefs: decisionRefs,
  });
}
