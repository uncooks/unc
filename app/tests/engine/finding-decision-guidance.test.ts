import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ValidationSettlementDeliveryPassPayload } from "@/server/db/schema";
import {
  formatChildValidationSettlementNotice,
  formatGoalieValidationSettlementNotice,
  GOALIE_UNAVAILABLE_REVIEWER_RECOVERY,
  formatGoalFindingOwnerReviewNotice,
  formatFindingDecisionNotice,
  formatGoalieFindingDecisionNotice,
  formatIncompleteTodosNudge,
  formatGoalIdleNudge,
  formatGoalPendingDecisionNudge,
} from "@/server/engine/messages";
import copy from "../fixtures/finding-decision-copy.json";
import { buildCoordinatorInitialPrompt } from "@/server/engine/lifecycle";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy, hostExecutionTarget } from "../helpers/fixtures";

const ref = "unc://unc/validation/503/1";
const pass: ValidationSettlementDeliveryPassPayload = {
  validationId: "pass",
  validationRef: "unc://unc/validation/503",
  requestedRoleSlug: "validator",
  requesterKind: "goalie",
  requestedByAgentId: 1,
  requesterUserId: null,
  requesterTaskId: "goal",
  summary: "Review complete.",
  findings: [
    {
      id: "finding",
      ref,
      severity: "MAJOR",
      title: "New behavior",
      detail: "Proposed change.",
      path: null,
      refs: [],
      decisionStatus: "pending",
      proposal: "Proposed change.",
    },
  ],
};
const report = `validator reported on unc://unc/validation/503: 1 finding.\nReview complete.\n\nMAJOR ${ref} — New behavior (needs decision)\n  Proposed change.`;

describe("finding decision prompt contracts", () => {
  it.each(["coordinator", "collab", "goalie"])("pins %s to the finding decision path", (name) => {
    const prompt = readFileSync(`src/server/engine/prompts/${name}.md`, "utf8");
    // Settlement notices, owner-review notices and the open-findings nudge
    // carry the decision guidance; no prompt repeats it.
    expect(prompt).not.toContain("## Validation decisions");
    expect(prompt).not.toContain("[COORDINATOR_FINDING_DECISION_GUIDANCE]");
    expect(prompt).not.toContain(copy.goalie);
    expect(prompt).not.toContain(copy.goalieOwnPlan);
    expect(prompt).not.toContain("AskUserQuestion");
    if (name === "goalie") {
      expect(prompt).toContain(copy.goalPlanning);
    } else if (name === "collab") {
      expect(prompt).toContain(copy.collabPlanning);
    } else {
      expect(prompt).toContain(copy.planning);
      expect(prompt).toContain(copy.blocker);
      expect(prompt).not.toContain("ALWAYS use `ask_user`");
    }
  });
  it("renders the shared guidance in no coordinator initial prompt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false });
      const args = {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        roleId: scaffold.coordinatorRoleId,
        adapterType: "claude" as const,
        executionTarget: await hostExecutionTarget(db, scaffold.projectId),
      };
      const coordinator = await buildCoordinatorInitialPrompt(db, args);
      expect(coordinator).not.toContain(copy.coordinator);
      await updateTaskPolicy(db, scaffold.taskId, { kind: "collab" });
      const collab = await buildCoordinatorInitialPrompt(db, args);
      expect(collab).not.toContain(copy.coordinator);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("tells validators the coordinator triages a suggested owner decision", () => {
    expect(readFileSync("src/server/engine/prompts/validator.md", "utf8")).toContain(
      copy.validatorPrompt,
    );
  });
});

describe("finding decision message contracts", () => {
  it.each(["plan", "result"] as const)("delivers the single path for %s findings", (targetKind) => {
    expect(
      formatChildValidationSettlementNotice({
        roundId: "round",
        projectId: "project",
        taskId: "child",
        targetKind,
        planId: targetKind === "plan" ? "plan" : null,
        resultId: targetKind === "result" ? "result" : null,
        attemptId: targetKind === "result" ? "attempt" : null,
        passes: [
          {
            ...pass,
            findings: pass.findings.map((finding) => ({ ...finding, decisionStatus: "suggested" })),
          },
        ],
      }),
    ).toBe(
      `${report.replace(" (needs decision)", " (validator suggests an owner decision)")}\n\n${copy.criticalReading}\nResolve authorized findings in the next submission.\n${copy.coordinator}`,
    );
  });
  it("keeps ordinary repairs in scope without marking them pending", () => {
    const text = formatChildValidationSettlementNotice({
      roundId: "round",
      projectId: "project",
      taskId: "child",
      targetKind: "result",
      planId: null,
      resultId: "result",
      attemptId: "attempt",
      passes: [
        {
          ...pass,
          findings: pass.findings.map((finding) => ({ ...finding, decisionStatus: "none" })),
        },
      ],
    });
    expect(text).toBe(
      `${report.replace(" (needs decision)", "")}\n\n${copy.criticalReading}\nResolve authorized findings in the next submission.\n${copy.coordinator}`,
    );
  });
  it("makes validator scope advice evidence rather than authority", () => {
    const text = formatChildValidationSettlementNotice({
      roundId: "round",
      projectId: "project",
      taskId: "child",
      targetKind: "result",
      planId: null,
      resultId: "result",
      attemptId: "attempt",
      passes: [
        {
          ...pass,
          findings: pass.findings.map((finding) => ({ ...finding, decisionStatus: "none" })),
        },
      ],
    });
    expect(text).toContain("findings as evidence and assess them critically");
    expect(text).toContain("drifts beyond the task brief");
    expect(text).toContain("scope expansion carries no automatic authority");
    expect(text).toContain("Escalate genuine task-scope ambiguity to the user");
    expect(text).toContain("Resolve authorized findings in the next submission.");
    expect(text).toContain(copy.coordinator);
  });
  it.each(["accepted", "resolved", "superseded", "rejected", "cancelled"] as const)(
    "reports closed %s findings without decision instructions",
    (closedReason) => {
      const text = formatChildValidationSettlementNotice({
        roundId: "round",
        projectId: "project",
        taskId: "child",
        targetKind: "plan",
        planId: "plan",
        resultId: null,
        attemptId: null,
        passes: [
          {
            ...pass,
            findings: pass.findings.map((finding) => ({
              ...finding,
              status: "closed",
              closedReason,
            })),
          },
        ],
      });
      expect(text).toContain(`(closed: ${closedReason})`);
      expect(text).not.toContain("(needs decision)");
      expect(text).not.toContain(copy.coordinator);
      expect(text).not.toContain("next submission");
    },
  );
  it("keeps decisions for open findings alongside accepted advice", () => {
    const finding = pass.findings[0];
    if (!finding) throw new Error("fixture finding missing");
    const text = formatChildValidationSettlementNotice({
      roundId: "round",
      projectId: "project",
      taskId: "child",
      targetKind: "result",
      planId: null,
      resultId: "result",
      attemptId: "attempt",
      passes: [
        {
          ...pass,
          findings: [
            {
              ...finding,
              ref: "unc://unc/validation/503/2",
              status: "closed",
              closedReason: "accepted",
              severity: "MINOR",
            },
            { ...finding, status: "open", decisionStatus: "suggested" },
          ],
        },
      ],
    });
    expect(text).toContain("(closed: accepted)");
    expect(text).toContain("(validator suggests an owner decision)");
    expect(text).toContain(copy.coordinator);
  });
  it("waits for the owner on a pending-only legacy report without an outlook", () => {
    const text = formatChildValidationSettlementNotice({
      roundId: "round",
      projectId: "project",
      taskId: "child",
      targetKind: "result",
      planId: null,
      resultId: "result",
      attemptId: "attempt",
      passes: [pass],
    });
    expect(text).not.toContain(copy.coordinator);
    expect(text).not.toContain("next submission");
    expect(text).toContain("wait for the recorded answers");
  });
  it("does not demand coordinator decisions for pending-only or clean reports", () => {
    for (const findings of [pass.findings, []]) {
      const text = formatChildValidationSettlementNotice(
        {
          roundId: "round",
          projectId: "project",
          taskId: "child",
          targetKind: "plan",
          planId: "plan",
          resultId: null,
          attemptId: null,
          passes: [{ ...pass, findings }],
        },
        {
          kind: "plan",
          targetRef: "unc://unc/plan/1-1",
          state: "awaiting_user",
          pendingRefs: findings.length ? [ref] : [],
          undecidedRefs: [],
        },
      );
      expect(text).not.toContain(copy.coordinator);
      expect(text).not.toContain("next submission");
      expect(text).toContain("awaits the owner's approval");
    }
  });
  it.each([false, true])("delivers goalie authority guidance with cap=%s", (overAttemptCap) => {
    expect(
      formatGoalieValidationSettlementNotice({
        targetKind: "result",
        planRef: null,
        passes: [pass],
        changes: [],
        overAttemptCap,
      }),
    ).toBe(
      `${report}\n\n${copy.goalie}\n${
        overAttemptCap
          ? `Five reviewed attempts consumed this child's review budget; request_changes is unavailable.\n${copy.attemptCap}`
          : "Choose: request_validation, finding_decision for pending owner decisions, accept, or request_changes to send ordinary findings back to the child for repair."
      }`,
    );
  });
  it("tells the goalie how to recover an unavailable reviewer, on child and own-Plan rounds", () => {
    const unavailable: ValidationSettlementDeliveryPassPayload = {
      ...pass,
      status: "unavailable",
      unavailableCode: "validator_session_lost",
      summary: "The original reviewer's session ended.",
      findings: [],
    };
    const lost =
      "validator did not review unc://unc/validation/503: the pass ended as unavailable.\nDiagnostic: validator_session_lost\nThe original reviewer's session ended.";
    expect(
      formatGoalieValidationSettlementNotice({
        targetKind: "result",
        planRef: null,
        passes: [unavailable],
        changes: [],
        overAttemptCap: false,
      }),
    ).toBe(
      `${lost}\n\n${GOALIE_UNAVAILABLE_REVIEWER_RECOVERY}\nChoose: request_validation, finding_decision for pending owner decisions, accept, or request_changes to send ordinary findings back to the child for repair.`,
    );
    expect(
      formatGoalieValidationSettlementNotice({
        targetKind: "plan",
        planRef: "unc://unc/plan/7-1",
        passes: [unavailable],
        changes: [],
        overAttemptCap: false,
        ownPlan: true,
      }),
    ).toBe(
      `Validation round settled for Plan revision unc://unc/plan/7-1.\n\n${lost}\n\n${GOALIE_UNAVAILABLE_REVIEWER_RECOVERY}\nThe goal Plan stays pending for the user's approval.`,
    );
    expect(GOALIE_UNAVAILABLE_REVIEWER_RECOVERY).toContain(
      "call request_validation on the same exact target and role",
    );
    for (const ownPlan of [false, true])
      expect(
        formatGoalieValidationSettlementNotice({
          targetKind: "plan",
          planRef: "unc://unc/plan/7-1",
          passes: [pass],
          changes: [],
          overAttemptCap: false,
          ownPlan,
        }),
      ).not.toContain(GOALIE_UNAVAILABLE_REVIEWER_RECOVERY);
  });
  it("tells the goalie to triage and resubmit findings on its own goal Plan", () => {
    const text = formatGoalieValidationSettlementNotice({
      targetKind: "plan",
      planRef: "unc://unc/plan/7-1",
      passes: [
        {
          ...pass,
          findings: pass.findings.map((finding) => ({ ...finding, decisionStatus: "none" })),
        },
      ],
      changes: [],
      overAttemptCap: false,
      ownPlan: true,
    });
    expect(text).toBe(
      `Validation round settled for Plan revision unc://unc/plan/7-1.\n\n${report.replace(" (needs decision)", "")}\n\n${copy.goalieOwnPlan}`,
    );
    expect(text).not.toContain("request_changes.");
    expect(text).not.toContain(copy.goalie);
    expect(
      formatGoalieValidationSettlementNotice({
        targetKind: "plan",
        planRef: "unc://unc/plan/7-1",
        passes: [{ ...pass, findings: [] }],
        changes: [],
        overAttemptCap: false,
        ownPlan: true,
      }),
    ).toBe(
      "Validation round settled for Plan revision unc://unc/plan/7-1.\n\nvalidator reported on unc://unc/validation/503: 0 findings.\nReview complete.\n\nThe goal Plan stays pending for the user's approval.",
    );
  });
  it("leaves a child's dispute out of the goalie's notice entirely", () => {
    // A `wont_fix` is the child coordinator's case to the validator that
    // re-verifies the finding. It used to be listed here and to summon the
    // decision guidance, which asked the goalie to settle something that was
    // never theirs.
    const text = formatGoalieValidationSettlementNotice({
      targetKind: "result",
      planRef: null,
      passes: [
        {
          ...pass,
          findings: pass.findings.map((finding) => ({
            ...finding,
            decision: "wont_fix" as const,
            decisionStatus: "resolved" as const,
          })),
        },
      ],
      changes: [],
      overAttemptCap: false,
    });
    expect(text).not.toContain(copy.goalie);
    expect(text).not.toContain("disputed");
  });
  it("delivers owner review without a second question", () => {
    expect(
      formatGoalFindingOwnerReviewNotice({
        ref,
        severity: "MAJOR",
        title: "New behavior",
        detail: "Proposed change.",
        path: null,
        decision: "needs_decision",
        proposal: "Ship the new behavior?",
        options: ["Ship it in this task.", "Keep the current behavior."],
      }),
    ).toBe(
      `Finding ${ref} needs owner review.\nMAJOR ${ref} — New behavior\n  decision: needs_decision\n  question: Ship the new behavior?\n  option 1: Ship it in this task.\n  option 2: Keep the current behavior.\n  Proposed change.\n${copy.goalie}`,
    );
  });
  it("renders both recipients' answer notice", () => {
    const input = {
      ref,
      action: "answer" as const,
      answer: " Ship it in this task. ",
      note: " Behind a flag. ",
    };
    const childNotice = `Finding decision for ${ref}\nThe user answered: Ship it in this task.\nNote: Behind a flag.\nAct on this answer, then record finding_decision fixed on ${ref}.`;
    expect(formatFindingDecisionNotice(input)).toBe(childNotice);
    expect(
      formatGoalieFindingDecisionNotice({ ...input, childTaskRef: "unc://unc/task/780" }),
    ).toBe(
      `${childNotice}\nChild task: unc://unc/task/780\nThe user recorded this decision in the child task's finding decision panel. Do not ask the user to answer it again.\nReread the child's current Plan or Result and remaining validation gates. Resume the review: accept if the current target is eligible, or request changes for authorized repairs. Do not request changes solely for a finding the user rejected.`,
    );
  });
  it("renders the reject notice and names a goalie decision", () => {
    expect(
      formatFindingDecisionNotice({
        ref,
        action: "reject",
        note: " Out of scope. ",
        decidedBy: "goalie",
      }),
    ).toBe(
      `Finding decision for ${ref}\nThe goalie rejected the finding: Out of scope.\nThe finding is closed: do not repair it and do not record a finding_decision for it.`,
    );
  });
  it("keeps generic idle instructions from duplicating finding questions", () => {
    expect(formatIncompleteTodosNudge({ isCoordinator: true })).toBe(
      `You have incomplete todos and appear idle. Use \`todos list\` to review them. Act on work you can do and complete resolved todos. Use ask_user for unrelated blockers.\n${copy.wait}`,
    );
    expect(formatIncompleteTodosNudge({ isValidator: true })).toBe(
      "You have incomplete todos and appear idle. Finish your validation pass: report findings with report_finding, then complete_validation. If you're blocked, use `todos raise --content TEXT`.",
    );
    const text = formatGoalIdleNudge({ pct: 40, backlogLeftovers: 0 });
    expect(text).toBe(
      `Nothing is running toward this goal right now — no child task is active (progress at 40%).\n\nDecide the next move: plan the next wave and create its children with \`create_child\`, or — if the target is actually met — finish with \`set_task_progress({pct: 100, note})\`. If you are blocked on a user's decision not already represented by a pending or disputed finding, use \`ask_user\`.\n${copy.wait}`,
    );
    expect(formatGoalIdleNudge({ pct: null, backlogLeftovers: 1 })).toContain(`\n${copy.wait}`);
  });
  it("tells an idle goalie to decide escalated child findings or ask the user", () => {
    const tail =
      "Answer with `finding_decision` (the option number or your own answer, or reject with a reason) when it stays within the approved goal. If it goes beyond the approved goal, ask the user with `ask_user`, then record their answer with `finding_decision`. The child stays blocked until the decision is recorded. You are reminded again, at most every 5 minutes, while it stays unanswered.";
    const one = { childRef: "unc://unc/task/2", findingRef: ref, title: "New behavior" };
    expect(formatGoalPendingDecisionNudge({ items: [one] })).toBe(
      `A child task's validation finding is waiting on your decision:\n\n- child unc://unc/task/2: ${ref} — New behavior\n\n${tail}`,
    );
    const two = {
      childRef: "unc://unc/task/3",
      findingRef: "unc://unc/validation/504/2",
      title: "Other",
    };
    expect(formatGoalPendingDecisionNudge({ items: [one, two] })).toBe(
      `2 child validation findings are waiting on your decision:\n\n- child unc://unc/task/2: ${ref} — New behavior\n- child unc://unc/task/3: unc://unc/validation/504/2 — Other\n\n${tail}`,
    );
    expect(formatGoalPendingDecisionNudge({ items: [one] })).not.toContain(copy.wait);
  });
});
