import copy from "../fixtures/finding-decision-copy.json";
import { describe, expect, it } from "vitest";
import type { ValidationSettlementDeliveryIntentPayload } from "@/server/db/schema";
import {
  composeChildValidationSettlementNotice,
  composeGoalieValidationSettlementNotice,
} from "@/server/engine/goal-bridge";
import {
  formatFindingBlocks,
  formatFindingLines,
  formatSubmissionOutlook,
  type SubmissionOutlook,
} from "@/server/engine/messages";
import { formatValidationFindingRef } from "@/lib/unc-ref";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";

function payload(
  over: Partial<ValidationSettlementDeliveryIntentPayload> = {},
): ValidationSettlementDeliveryIntentPayload {
  return {
    roundId: "round-1",
    projectId: "proj",
    taskId: "task-1",
    targetKind: "result",
    planId: null,
    resultId: "result-1",
    attemptId: "attempt-1",
    passes: [
      {
        validationId: "v-464",
        validationRef: "unc://unc/validation/464",
        requestedRoleSlug: "reviewer",
        requesterKind: "system",
        requestedByAgentId: null,
        requesterUserId: null,
        requesterTaskId: null,
        summary: "Two contract questions remain open.",
        findings: [
          {
            id: "f1",
            ref: "unc://unc/validation/464/1",
            severity: "MAJOR",
            title: "The retry contract needs a recorded owner decision",
            detail: "The storage portion is resolved.\nThe retry portion is not.",
            path: "src/retry.ts",
            refs: [],
            decisionStatus: "none",
            proposal: null,
          },
          {
            id: "f2",
            ref: "unc://unc/validation/464/2",
            severity: "MINOR",
            title: "Criterion 9 wording",
            detail: null,
            path: null,
            refs: [],
            decisionStatus: "pending",
            proposal: "Reword criterion 9.",
          },
        ],
      },
    ],
    ...over,
  };
}

describe("formatFindingLines", () => {
  it("puts severity, ref and title on one line, with path and decision suffixes", () => {
    expect(
      formatFindingLines({
        ref: "unc://p/validation/1/1",
        severity: "BLOCKER",
        title: "Writes are lost",
        detail: null,
        path: "src/a.ts",
        decisionStatus: "pending",
      }),
    ).toEqual(["BLOCKER unc://p/validation/1/1 — Writes are lost · src/a.ts (needs decision)"]);
  });

  it("indents notes and every detail line by two spaces, keeping blank lines blank", () => {
    expect(
      formatFindingLines({
        ref: "unc://p/validation/1/2",
        severity: "MINOR",
        title: "Naming",
        detail: "First paragraph.\n\nSecond paragraph.",
        notes: ["comment: keep it short"],
      }),
    ).toEqual([
      "MINOR unc://p/validation/1/2 — Naming",
      "  comment: keep it short",
      "  First paragraph.",
      "",
      "  Second paragraph.",
    ]);
  });

  it("says nothing about a decision that is not pending", () => {
    for (const decisionStatus of ["none", "resolved", null, undefined] as const) {
      expect(
        formatFindingLines({
          ref: "r",
          severity: "MAJOR",
          title: "T",
          detail: null,
          decisionStatus,
        }),
      ).toEqual(["MAJOR r — T"]);
    }
  });

  it("separates blocks with one blank line", () => {
    expect(
      formatFindingBlocks([
        { ref: "r1", severity: "MAJOR", title: "A", detail: "a" },
        { ref: "r2", severity: "MINOR", title: "B", detail: null },
      ]),
    ).toEqual(["MAJOR r1 — A", "  a", "", "MINOR r2 — B"]);
  });
});

const PLAN = "unc://unc/plan/998-3";
const ATTEMPT = "unc://unc/result/77-2";
function outlook(over: Partial<SubmissionOutlook> = {}): SubmissionOutlook {
  return {
    kind: "plan",
    targetRef: PLAN,
    state: "rejected",
    pendingRefs: [],
    undecidedRefs: [],
    ...over,
  };
}

describe("formatSubmissionOutlook", () => {
  it("sends a rejected Plan back through submit_plan with its exact ref", () => {
    expect(
      formatSubmissionOutlook(outlook({ undecidedRefs: ["unc://unc/validation/464/1"] })),
    ).toBe(
      `Plan ${PLAN} was rejected. Record a finding_decision on unc://unc/validation/464/1, then submit_plan a revision with current_plan: ${PLAN}.`,
    );
    expect(formatSubmissionOutlook(outlook())).toBe(
      `Plan ${PLAN} was rejected and stays that way until you resubmit; nothing reviews your finding decisions before that. Next: submit_plan a revision with current_plan: ${PLAN}.`,
    );
  });

  it("holds a resubmission while the owner owes a decision", () => {
    expect(
      formatSubmissionOutlook(
        outlook({
          pendingRefs: ["unc://unc/validation/464/2"],
          undecidedRefs: ["unc://unc/validation/464/1"],
        }),
      ),
    ).toBe(
      `Plan ${PLAN} was rejected. The owner owes a decision on unc://unc/validation/464/2; wait for it before you resubmit.`,
    );
    expect(
      formatSubmissionOutlook(
        outlook({ state: "awaiting_user", pendingRefs: ["unc://unc/validation/464/2"] }),
      ),
    ).toBe(
      `Plan ${PLAN} awaits the owner's approval. The owner owes a decision on unc://unc/validation/464/2.`,
    );
  });

  it("sends a Result with changes requested back through submit_result", () => {
    expect(
      formatSubmissionOutlook(
        outlook({ kind: "result", targetRef: ATTEMPT, state: "changes_requested" }),
      ),
    ).toBe(
      `Result ${ATTEMPT} has changes requested and stays that way until you resubmit; nothing reviews your finding decisions before that. Next: submit_result a new attempt.`,
    );
  });

  it("names a live round and settled states without a next step", () => {
    expect(formatSubmissionOutlook(outlook({ state: "validating" }))).toBe(
      `Plan ${PLAN} is under validation; wait for the settlement notice.`,
    );
    expect(formatSubmissionOutlook(outlook({ state: "approved" }))).toBe(
      `Plan ${PLAN} is approved.`,
    );
    expect(
      formatSubmissionOutlook(outlook({ kind: "result", targetRef: ATTEMPT, state: "submitted" })),
    ).toBe(`Result ${ATTEMPT} awaits review.`);
  });
});

describe("composeChildValidationSettlementNotice", () => {
  it("replaces the generic resubmission line with the target's outlook", () => {
    const notice = composeChildValidationSettlementNotice(
      payload({ targetKind: "plan", planId: "plan-1", resultId: null, attemptId: null }),
      outlook({ undecidedRefs: ["unc://unc/validation/464/1"] }),
    );
    expect(notice).toContain(
      `${copy.criticalReading}\nPlan ${PLAN} was rejected. Record a finding_decision on unc://unc/validation/464/1, then submit_plan a revision with current_plan: ${PLAN}.\n${copy.coordinator}`,
    );
    expect(notice).not.toContain("Resolve authorized findings in the next submission.");
  });

  it("asks for a decision on an earlier finding when the round itself reported none", () => {
    const clean = payload({
      targetKind: "plan",
      planId: "plan-1",
      resultId: null,
      attemptId: null,
    });
    const pass = clean.passes[0];
    if (!pass) throw new Error("fixture pass missing");
    pass.findings = [];
    const earlier = formatValidationFindingRef("unc", 301, 2);
    const notice = composeChildValidationSettlementNotice(
      clean,
      outlook({ undecidedRefs: [earlier] }),
    );
    expect(notice).toContain(
      `\nPlan ${PLAN} was rejected. Record a finding_decision on ${earlier}, then submit_plan a revision with current_plan: ${PLAN}.\n${copy.coordinator}`,
    );
  });

  it("asks nothing of a released target's coordinator about advice outside the round", () => {
    const clean = payload();
    const pass = clean.passes[0];
    if (!pass) throw new Error("fixture pass missing");
    pass.findings = [];
    const notice = composeChildValidationSettlementNotice(
      clean,
      outlook({
        kind: "result",
        targetRef: ATTEMPT,
        state: "submitted",
        undecidedRefs: [formatValidationFindingRef("unc", 302, 1)],
      }),
    );
    expect(notice).not.toContain(copy.coordinator);
  });

  it("renders the report line, the summary, the findings and the action tail — no labels, no rules", () => {
    const notice = composeChildValidationSettlementNotice(payload());
    expect(notice).toBe(
      [
        "reviewer reported on unc://unc/validation/464: 2 findings.",
        "Two contract questions remain open.",
        "",
        "MAJOR unc://unc/validation/464/1 — The retry contract needs a recorded owner decision · src/retry.ts",
        "  The storage portion is resolved.",
        "  The retry portion is not.",
        "",
        "MINOR unc://unc/validation/464/2 — Criterion 9 wording (needs decision)",
        "",
        copy.criticalReading,
        "Resolve authorized findings in the next submission.",
        copy.coordinator,
      ].join("\n"),
    );
    expect(notice.split("\n")).not.toContain("---");
    expect(notice).not.toContain("decision: none");
  });

  it("says a lost pass did not run instead of reporting it clean", () => {
    const lost = payload();
    const pass = lost.passes[0];
    if (!pass) throw new Error("fixture pass missing");
    pass.findings = [];
    pass.status = "unavailable";
    pass.unavailableCode = "validator_session_lost";
    pass.summary = "Validator role 'reviewer' could not be restarted.";
    const notice = composeChildValidationSettlementNotice(lost);
    expect(notice).toBe(
      [
        "reviewer did not review unc://unc/validation/464: the pass ended as unavailable.",
        "Diagnostic: validator_session_lost",
        "Validator role 'reviewer' could not be restarted.",
      ].join("\n"),
    );
    expect(notice).not.toContain("reported on");
    expect(notice).not.toContain("0 findings");
  });

  it("keeps the findings a cancelled pass managed to report", () => {
    const cancelled = payload();
    const pass = cancelled.passes[0];
    if (!pass) throw new Error("fixture pass missing");
    pass.status = "cancelled";
    pass.summary = null;
    const notice = composeChildValidationSettlementNotice(cancelled);
    expect(notice).toContain(
      "reviewer did not review unc://unc/validation/464: the pass ended as cancelled.",
    );
    expect(notice).toContain("No reason recorded.");
    expect(notice).toContain("MAJOR unc://unc/validation/464/1");
  });

  it("names a clean pass without a findings block", () => {
    const clean = payload();
    const pass = clean.passes[0];
    if (!pass) throw new Error("fixture pass missing");
    pass.findings = [];
    pass.summary = null;
    expect(composeChildValidationSettlementNotice(clean)).toBe(
      ["reviewer reported on unc://unc/validation/464: 0 findings.", "No summary recorded."].join(
        "\n",
      ),
    );
  });
});

describe("composeGoalieValidationSettlementNotice", () => {
  it("keeps every section the goalie can act on, and leaves the child's dispute out", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskStatus: "running" });
      const topology = await createValidatorTopology(db, scaffold, { count: 1 });
      const validator = topology.validators[0];
      if (!validator) throw new Error("validator fixture missing");
      const result = await seedSubmittedResultV2(db, scaffold.taskId);
      const round = await seedValidationRound(db, scaffold, {
        target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            validatorAgentId: validator.agent.id,
            requestedRoleId: validator.roleId,
            requestedRoleSlug: validator.roleName,
            purpose: "fresh",
            isReverification: false,
            requesterKind: "goalie",
            result: "Two contract questions remain open.",
          },
        ],
      });
      const pass = round.passes[0];
      if (!pass) throw new Error("pass fixture missing");
      // The child disputed the first finding; the owner authorized a change on
      // the second. Both rationales live on the decision rows.
      await seedValidationFinding(db, scaffold, {
        validationId: pass.id,
        title: "Bound the retry loop",
        detail: "The loop has no upper bound.",
        decision: "wont_fix",
        decisionStatus: "resolved",
        decisions: [
          {
            decision: "wont_fix",
            actorKind: "coordinator",
            actorAgentId: scaffold.coordinator.id,
            comment: "The retry is bounded by the queue depth already.",
          },
        ],
      });
      await seedValidationFinding(db, scaffold, {
        validationId: pass.id,
        title: "Allow a second retry",
        decision: "answer",
        decisionStatus: "resolved",
        authorizedChange: "Allow a second retry.",
        decisions: [
          {
            decision: "answer",
            actorKind: "user",
            actorUserId: scaffold.userId,
            authorizedChange: "Allow a second retry.",
          },
        ],
      });
      const ref = `unc://${scaffold.projectSlug}/validation/${String(pass.number)}`;
      const seeded = payload({
        roundId: round.roundId,
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      });
      const first = seeded.passes[0];
      if (!first) throw new Error("payload pass missing");
      first.validationId = pass.id;
      first.validationRef = ref;
      first.requesterKind = "goalie";

      const notice = await composeGoalieValidationSettlementNotice(db, seeded);
      expect(notice).toBe(
        [
          `reviewer reported on ${ref}: 2 findings.`,
          "Two contract questions remain open.",
          "",
          "MAJOR unc://unc/validation/464/1 — The retry contract needs a recorded owner decision · src/retry.ts",
          "  The storage portion is resolved.",
          "  The retry portion is not.",
          "",
          "MINOR unc://unc/validation/464/2 — Criterion 9 wording (needs decision)",
          "",
          "Behavioral and architectural changes since the task began:",
          `- Allow a second retry. [answer; decided by user ${scaffold.userId}]`,
          "",
          copy.goalie,
          "Choose: request_validation, finding_decision for pending owner decisions, accept, or request_changes to send ordinary findings back to the child for repair.",
        ].join("\n"),
      );
      expect(notice.split("\n")).not.toContain("---");
      // The wont_fix above is seeded and stays out: it is the child's case to
      // the validator that re-verifies it, and the goalie is not its judge.
      expect(notice).not.toContain("Bound the retry loop");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
