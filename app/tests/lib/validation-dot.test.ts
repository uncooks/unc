import { describe, expect, it } from "vitest";
import {
  planDotState,
  planValidationChip,
  planValidationSummary,
  planValidationsFor,
  validationChipLabel,
  validationDotState,
  type PlanDotInput,
  type ValidationDotInput,
} from "@/lib/validation-dot";
import { markAnimation } from "@/lib/status-tone";
import { validationAttemptHint, validationEffortBudget } from "@/lib/validation-effort";
import { validationEffortEnum } from "@/server/db/schema";
import {
  FINDING_STATE_CHIP,
  FINDING_STATE_LABEL,
  findingNeedsDecision,
  findingState,
  type ValidationFindingStateInput,
} from "@/lib/validation-finding-state";
import {
  validationOwnersRefusal,
  validationRequestFromSnapshot,
} from "@/lib/task-state/validation-request";
import {
  validationRowSummary,
  validationRowSummaryDetail,
  type ValidationRowSummaryInput,
} from "@/lib/validation-row-summary";
import { type ValidationFindingRow, type ValidationOutlook } from "@/server/engine/task-views";

describe("validation-dot", () => {
  function pass(over: Partial<ValidationDotInput> & { id: string }): ValidationDotInput {
    return {
      planId: null,
      kind: "result",
      status: "completed",
      roundStatus: "settled",
      roundCancelledByMember: false,
      openFindingCount: 0,
      highestOpenSeverity: null,
      attempt: 1,
      ...over,
    };
  }

  function dot(over: Partial<ValidationDotInput> = {}): ValidationDotInput {
    return pass({ id: "v", ...over });
  }

  function plan(id: string, approvalStatus: PlanDotInput["approvalStatus"]): PlanDotInput {
    return { id, approvalStatus };
  }

  describe("validationDotState", () => {
    it("handles every pass status without treating queued work as cancelled", () => {
      expect(validationDotState(dot({ status: "queued", roundStatus: "running" }))).toEqual({
        mark: "gray-pulse",
        label: "Queued",
      });
      expect(validationDotState(dot({ status: "running", roundStatus: "running" }))).toEqual({
        mark: "green-pulse",
        label: "Running",
      });
      expect(
        validationDotState(dot({ kind: "plan", status: "running", roundStatus: "running" })),
      ).toEqual({
        mark: "amber-pulse",
        label: "Running",
      });
      expect(validationDotState(dot({ status: "errored" }))).toEqual({
        mark: "red",
        label: "Errored",
      });
      expect(validationDotState(dot({ status: "cancelled" }))).toEqual({
        mark: "gray",
        label: "Cancelled",
      });
      expect(validationDotState(dot({ status: "unavailable" }))).toEqual({
        mark: "red",
        label: "Unavailable",
      });
    });

    it("reads a failed pass of a member-cancelled round as cancelled, not red", () => {
      for (const status of ["errored", "unavailable"] as const) {
        // The member ended the round while a sibling pass was still live.
        expect(
          validationDotState(
            dot({ kind: "plan", status, roundStatus: "cancelled", roundCancelledByMember: true }),
          ),
        ).toEqual({ mark: "gray", label: "Cancelled" });
        // A round that cancelled itself after the failure still reads red.
        expect(
          validationDotState(dot({ kind: "plan", status, roundStatus: "cancelled" })).mark,
        ).toBe("red");
      }
      expect(
        validationChipLabel(
          dot({
            kind: "plan",
            attempt: 2,
            status: "errored",
            roundStatus: "cancelled",
            roundCancelledByMember: true,
          }),
        ),
      ).toBe("Validation 2 · Cancelled");
    });

    it("waits for the round before calling a completed pass completed", () => {
      expect(validationDotState(dot({ status: "completed", roundStatus: "running" }))).toEqual({
        mark: "gray",
        label: "Round in progress",
      });
    });

    it("settles no-finding plan and Result passes with their respective green tones", () => {
      expect(validationDotState(dot({ kind: "plan" }))).toEqual({
        mark: "green-pale",
        label: "Completed, no findings",
      });
      expect(validationDotState(dot({ kind: "result" }))).toEqual({
        mark: "green",
        label: "Completed, no findings",
      });
    });

    it("uses the highest open-finding severity for the dot", () => {
      expect(
        validationDotState(dot({ openFindingCount: 2, highestOpenSeverity: "BLOCKER" })),
      ).toEqual({ mark: "red", label: "Completed, 2 findings" });
      expect(
        validationDotState(dot({ openFindingCount: 1, highestOpenSeverity: "MAJOR" })),
      ).toEqual({
        mark: "amber",
        label: "Completed, 1 finding",
      });
      expect(
        validationDotState(dot({ openFindingCount: 1, highestOpenSeverity: "MINOR" })),
      ).toEqual({
        mark: "gray",
        label: "Completed, 1 finding",
      });
    });

    it("never pings and only active statuses pulse", () => {
      for (const status of [
        "queued",
        "running",
        "completed",
        "errored",
        "cancelled",
        "unavailable",
      ] as const) {
        const animation = markAnimation(validationDotState(dot({ status })).mark);
        expect(animation).not.toBe("ping");
        expect(animation === "pulse").toBe(status === "queued" || status === "running");
      }
    });
  });

  describe("validation selection", () => {
    const validations = [
      pass({ id: "v3", kind: "plan", planId: "p2" }),
      pass({ id: "v2", kind: "result", planId: "p1" }),
      pass({ id: "v1", kind: "plan", planId: "p1" }),
    ];

    it("keeps plan passes for the named plan", () => {
      expect(planValidationsFor(validations, "p1").map((v) => v.id)).toEqual(["v1"]);
      expect(planValidationsFor(validations, null)).toEqual([]);
    });
  });

  describe("planValidationSummary", () => {
    it("treats queued and running passes as in flight", () => {
      for (const status of ["queued", "running"] as const) {
        const summary = planValidationSummary(
          [
            pass({ id: "v2", kind: "plan", planId: "p", status, attempt: 2 }),
            pass({ id: "v1", kind: "plan", planId: "p" }),
          ],
          "p",
        );
        expect(summary.validating).toBe(true);
        expect(summary.completed).toBeNull();
      }
    });

    // A round a project member ended.
    const memberCancelled = {
      kind: "plan",
      planId: "p",
      roundStatus: "cancelled",
      roundCancelledByMember: true,
    } as const;

    it("sets aside the error a member-cancelled retry was retrying", () => {
      const summary = planValidationSummary(
        [
          pass({ id: "v2", ...memberCancelled, status: "cancelled", attempt: 2 }),
          pass({ id: "v1", kind: "plan", planId: "p", status: "errored" }),
        ],
        "p",
      );
      expect(summary).toMatchObject({ cancelled: true, errored: false, completed: null });
      expect(summary.latestTerminal?.id).toBe("v1");
    });

    it("reads no outcome from any pass of a member-cancelled round", () => {
      // A newer sibling had already errored when the member ended the round.
      const errored = planValidationSummary(
        [
          pass({ id: "v2", ...memberCancelled, status: "errored", attempt: 2 }),
          pass({ id: "v1", ...memberCancelled, status: "cancelled" }),
        ],
        "p",
      );
      expect(errored).toMatchObject({ cancelled: true, errored: false, latestTerminal: null });
      // A sibling that completed before the cancel is no outcome either.
      const completedSibling = [
        pass({ id: "v3", ...memberCancelled, status: "completed", attempt: 3 }),
        pass({ id: "v2", ...memberCancelled, status: "cancelled", attempt: 2 }),
      ];
      expect(planValidationSummary(completedSibling, "p")).toMatchObject({
        cancelled: true,
        completed: null,
        latestTerminal: null,
      });
      // An earlier round that completed keeps its findings on offer.
      const withEarlier = planValidationSummary(
        [...completedSibling, pass({ id: "v1", kind: "plan", planId: "p" })],
        "p",
      );
      expect(withEarlier).toMatchObject({ cancelled: true, errored: false });
      expect(withEarlier.completed?.id).toBe("v1");
    });

    it("keeps a genuine error whose round cancelled itself for want of a completed pass", () => {
      const summary = planValidationSummary(
        [
          pass({
            id: "v2",
            kind: "plan",
            planId: "p",
            status: "errored",
            roundStatus: "cancelled",
            roundCancelledByMember: false,
            attempt: 2,
          }),
          pass({ id: "v1", kind: "plan", planId: "p" }),
        ],
        "p",
      );
      expect(summary).toMatchObject({ cancelled: false, errored: true, completed: null });
      expect(summary.latestTerminal?.id).toBe("v2");
    });
  });

  describe("planValidationChip", () => {
    const summary = (over: { completed?: boolean; cancelled?: boolean; errored?: boolean }) => ({
      completed: over.completed ? pass({ id: "v1", kind: "plan", planId: "p" }) : null,
      cancelled: over.cancelled ?? false,
      errored: over.errored ?? false,
    });

    it("shows no chip once a member ended the newest round", () => {
      expect(
        planValidationChip({
          summary: summary({ completed: true, cancelled: true }),
          unavailable: false,
        }),
      ).toBeNull();
      expect(
        planValidationChip({ summary: summary({ cancelled: true }), unavailable: false }),
      ).toBeNull();
    });

    it("fails on unavailability that follows the cancel without a pass", () => {
      // A restart refused before admitting any pass: the newest pass is still
      // the cancelled round's.
      expect(
        planValidationChip({
          summary: summary({ completed: true, cancelled: true }),
          unavailable: true,
        }),
      ).toBe("failed");
    });

    it("reads a completed pass as validated and a genuine error as failed", () => {
      expect(
        planValidationChip({ summary: summary({ completed: true }), unavailable: false }),
      ).toBe("validated");
      expect(planValidationChip({ summary: summary({ errored: true }), unavailable: false })).toBe(
        "failed",
      );
      expect(planValidationChip({ summary: summary({}), unavailable: false })).toBeNull();
    });
  });

  describe("labels", () => {
    it("keeps plan approval presentation independent", () => {
      expect(planDotState(plan("p", "pending"), [])).toEqual({
        mark: "amber-ping",
        label: "Pending approval",
      });
      expect(planDotState(plan("p", "rejected"), [])).toEqual({ mark: "red", label: "Rejected" });
    });

    it("includes the finding count in the chip label", () => {
      const completed = dot({
        kind: "result",
        attempt: 2,
        openFindingCount: 3,
        highestOpenSeverity: "MAJOR",
      });
      expect(validationChipLabel(completed)).toBe("Code review 2 · Completed, 3 findings");
      expect(validationChipLabel(completed, "not_required")).toBe(
        "Result review 2 · Completed, 3 findings",
      );
    });
  });
});

describe("validation-effort", () => {
  /**
   * The hint is the only place the UI names a validation pass — it appears on the
   * transcript row, both Validate buttons, the collapsed attention bar and the
   * re-validate tooltip. It used to degrade to a bare English ordinal ("· 1st"),
   * which named no unit at all; these tests pin the noun-led replacement and the
   * boundary that used to push the final budgeted pass into that bare form.
   */
  describe("validationEffortBudget", () => {
    it("mirrors the server's per-effort pass budget", () => {
      expect(validationEffortBudget("off")).toBe(0);
      expect(validationEffortBudget("light")).toBe(1);
      expect(validationEffortBudget("medium")).toBe(2);
      expect(validationEffortBudget("full")).toBe(4);
    });
  });

  describe("validationAttemptHint", () => {
    it("reads 'pass N of M' inside the budget", () => {
      expect(validationAttemptHint(1, "medium")).toBe("pass 1 of 2");
      expect(validationAttemptHint(1, "full")).toBe("pass 1 of 4");
      expect(validationAttemptHint(3, "full")).toBe("pass 3 of 4");
    });

    it("keeps the denominator on the FINAL budgeted pass", () => {
      // The old predicate was `attempt < budget`, so the last budgeted pass fell
      // through to the bare-ordinal branch: 'light' (budget 1) rendered every
      // hint it ever showed as "1st".
      expect(validationAttemptHint(1, "light")).toBe("pass 1 of 1");
      expect(validationAttemptHint(2, "medium")).toBe("pass 2 of 2");
      expect(validationAttemptHint(4, "full")).toBe("pass 4 of 4");
    });

    it("drops the denominator past the budget", () => {
      expect(validationAttemptHint(2, "light")).toBe("pass 2");
      expect(validationAttemptHint(3, "medium")).toBe("pass 3");
      expect(validationAttemptHint(5, "full")).toBe("pass 5");
    });

    it("drops the denominator under effort 'off', where validation is manual-only", () => {
      expect(validationAttemptHint(1, "off")).toBe("pass 1");
      expect(validationAttemptHint(2, "off")).toBe("pass 2");
    });

    it("never emits an English ordinal suffix, at any effort or attempt", () => {
      for (const effort of validationEffortEnum.enumValues) {
        for (let attempt = 1; attempt <= 25; attempt++) {
          const hint = validationAttemptHint(attempt, effort);
          expect(hint).toMatch(/^pass \d+( of \d+)?$/);
          expect(hint).not.toMatch(/\d(st|nd|rd|th)\b/);
        }
      }
    });
  });
});

describe("validation-finding-state", () => {
  function finding(over: Partial<ValidationFindingStateInput>): ValidationFindingStateInput {
    return {
      status: "open",
      closedReason: null,
      decision: null,
      decisionStatus: null,
      ...over,
    };
  }

  describe("findingState", () => {
    it("reads a closed finding from its closed reason", () => {
      expect(findingState(finding({ status: "closed", closedReason: "resolved" }))).toBe(
        "resolved",
      );
      expect(findingState(finding({ status: "closed", closedReason: "superseded" }))).toBe(
        "superseded",
      );
      expect(findingState(finding({ status: "closed", closedReason: "accepted" }))).toBe(
        "accepted",
      );
      expect(findingState(finding({ status: "closed", closedReason: "cancelled" }))).toBe(
        "cancelled",
      );
      expect(findingState(finding({ status: "closed", closedReason: "rejected" }))).toBe(
        "rejected",
      );
      // Its own state: a spent pass counter is not a judgement, and no person
      // read the finding.
      expect(findingState(finding({ status: "closed", closedReason: "budget_exhausted" }))).toBe(
        "unverified",
      );
      expect(findingState(finding({ status: "closed", closedReason: null }))).toBe("rejected");
    });

    it("reads an open finding from its lineage root's decision", () => {
      expect(findingState(finding({ decisionStatus: "pending" }))).toBe("pending_decision");
      expect(findingState(finding({ decisionStatus: "suggested" }))).toBe("suggested");
      expect(findingState(finding({ decision: "wont_fix", decisionStatus: "resolved" }))).toBe(
        "disputed",
      );
      expect(findingState(finding({ decision: "fix", decisionStatus: "none" }))).toBe("open");
      expect(findingState(finding({}))).toBe("open");
    });

    it("shows FIXED only for a current repair claim in the presentation", () => {
      expect(findingState(finding({ decision: "fixed", decisionStatus: "resolved" }))).toBe(
        "fixed",
      );
      expect(findingState(finding({ decision: "fixed", decisionStatus: "none" }))).toBe("open");
      expect(FINDING_STATE_LABEL.fixed).toBe("FIXED");
      expect(FINDING_STATE_CHIP.fixed).toBe("chip active");
    });

    it("keeps the owner's answer on an open finding", () => {
      expect(findingState(finding({ decision: "answer", decisionStatus: "resolved" }))).toBe(
        "answered",
      );
      expect(findingState(finding({ decision: "fix", decisionStatus: "resolved" }))).toBe(
        "fix_required",
      );
      expect(findingNeedsDecision("answered")).toBe(false);
      expect(findingNeedsDecision("fix_required")).toBe(false);
      expect(FINDING_STATE_LABEL.answered).toBe("ANSWERED");
      expect(FINDING_STATE_LABEL.rejected).toBe("REJECTED");
      expect(FINDING_STATE_CHIP.fix_required).toBe("chip active");
    });

    it("closing wins over a decision the root still carries", () => {
      expect(
        findingState(
          finding({ status: "closed", closedReason: "rejected", decisionStatus: "pending" }),
        ),
      ).toBe("rejected");
    });

    it("names the states that wait on a person, and labels every chip", () => {
      expect(findingNeedsDecision("pending_decision")).toBe(true);
      // A dispute goes to the validator that re-verifies it, not to a person.
      expect(findingNeedsDecision("disputed")).toBe(false);
      // A validator suggestion is the coordinator's to triage.
      expect(findingNeedsDecision("suggested")).toBe(false);
      expect(FINDING_STATE_LABEL.suggested).toBe("TRIAGE");
      expect(FINDING_STATE_CHIP.suggested).toBe("chip active");
      expect(FINDING_STATE_CHIP.disputed).toBe("chip active");
      expect(findingNeedsDecision("open")).toBe(false);
      expect(findingNeedsDecision("resolved")).toBe(false);
      expect(Object.keys(FINDING_STATE_LABEL).sort()).toEqual(
        Object.keys(FINDING_STATE_CHIP).sort(),
      );
      expect(FINDING_STATE_LABEL.pending_decision).toBe("DECISION");
      expect(FINDING_STATE_CHIP.pending_decision).toBe("chip attention");
      expect(FINDING_STATE_CHIP.resolved).toBe("chip done");
      expect(FINDING_STATE_CHIP.superseded).toBe("chip inactive");
      expect((FINDING_STATE_LABEL as Record<string, string>).cancelled).toBe("CANCELLED");
      expect((FINDING_STATE_CHIP as Record<string, string>).cancelled).toBe("chip inactive");
    });
  });
});

describe("validation-request", () => {
  /**
   * The witness the Validate plan / Review code buttons send. It names the
   * task's default validator role (`defaultValidatorRoleId` on the validation
   * slice); the server mints that role's instance for the round.
   */

  const COORDINATOR_ROLE = "role-coordinator";
  const VALIDATOR_ROLE = "role-validator";
  const OTHER_VALIDATOR_ROLE = "role-ts-validator";

  function build(
    agents: { id: number; roleId: string; wireName: string; executionGeneration: number }[],
    validatorRoleId: string | null = VALIDATOR_ROLE,
  ) {
    return validationRequestFromSnapshot({
      target: { kind: "plan", planId: "plan-1" },
      coordinatorRoleId: COORDINATOR_ROLE,
      validatorRoleId,
      agents,
    });
  }

  describe("validationRequestFromSnapshot", () => {
    it("resolves wire identity despite workflow role drift", () => {
      const worker = {
        id: 9,
        roleId: COORDINATOR_ROLE,
        wireName: "worker",
        executionGeneration: 8,
      };
      const agents = [
        worker,
        { id: 1, roleId: "former-role", wireName: "coordinator", executionGeneration: 3 },
      ];
      expect(build(agents)?.coordinator).toEqual({ id: 1, executionGeneration: 3 });
      expect(
        validationOwnersRefusal({
          agents,
          coordinatorRoleId: COORDINATOR_ROLE,
          validatorRoleId: VALIDATOR_ROLE,
        }),
      ).toBeNull();
      expect(build([worker])).toBeNull();
      expect(
        validationOwnersRefusal({
          agents: [worker],
          coordinatorRoleId: COORDINATOR_ROLE,
          validatorRoleId: VALIDATOR_ROLE,
        }),
      ).toBe("No agent on this task has wire name coordinator (agent wire names: worker)");
    });
    it("names the default validator role, not one of its agents", () => {
      const request = build([
        { id: 1, roleId: COORDINATOR_ROLE, wireName: "coordinator", executionGeneration: 3 },
        { id: 2, roleId: OTHER_VALIDATOR_ROLE, wireName: "reviewer", executionGeneration: 1 },
        { id: 3, roleId: VALIDATOR_ROLE, wireName: "reviewer", executionGeneration: 7 },
      ]);

      expect(request).toEqual({
        target: { kind: "plan", planId: "plan-1" },
        coordinator: { id: 1, executionGeneration: 3 },
        validatorRoleId: VALIDATOR_ROLE,
      });
    });

    it("names the role even before any of its agents exists", () => {
      const request = build([
        { id: 1, roleId: COORDINATOR_ROLE, wireName: "coordinator", executionGeneration: 3 },
      ]);
      expect(request?.validatorRoleId).toBe(VALIDATOR_ROLE);
    });

    it("refuses a task without a default validator role", () => {
      const agents = [
        { id: 1, roleId: COORDINATOR_ROLE, wireName: "coordinator", executionGeneration: 3 },
        { id: 2, roleId: OTHER_VALIDATOR_ROLE, wireName: "reviewer", executionGeneration: 1 },
      ];
      expect(build(agents, null)).toBeNull();
    });

    it("refuses a snapshot whose coordinator agent is missing", () => {
      expect(
        build([{ id: 2, roleId: VALIDATOR_ROLE, wireName: "reviewer", executionGeneration: 7 }]),
      ).toBeNull();
    });
  });
});

describe("validation-row-summary", () => {
  function finding(over: Partial<ValidationFindingRow> = {}): ValidationFindingRow {
    return {
      ref: "unc://proj/validation/1/1",
      severity: "MAJOR",
      status: "open",
      closedReason: null,
      decision: "fix",
      decisionStatus: "none",
      note: null,
      ...over,
    };
  }

  function outlook(over: Partial<ValidationOutlook> = {}): ValidationOutlook {
    return {
      target: { kind: "plan", planId: "p1" },
      reverifyDue: 0,
      next: null,
      freshRemaining: 0,
      toGo: 0,
      effort: "medium",
      ...over,
    };
  }

  function summarize(over: Partial<ValidationRowSummaryInput> = {}) {
    return validationRowSummary({
      findings: [],
      running: false,
      completed: true,
      outlook: null,
      ...over,
    });
  }

  describe("validationRowSummary", () => {
    it("counts open findings, takes the tone of the worst one, and tables them by severity", () => {
      const summary = summarize({
        findings: [
          finding({ severity: "MAJOR" }),
          finding({ ref: "…/2", severity: "BLOCKER" }),
          finding({ ref: "…/3", severity: "MINOR", status: "closed", closedReason: "resolved" }),
        ],
      });
      expect(summary.primary).toEqual({ text: "2 open", tone: "error" });
      expect(summary.rows).toEqual([
        { label: "BLOCKER", value: "1" },
        { label: "MAJOR", value: "1" },
      ]);
      expect(summary.notes).toEqual([]);
    });

    it("lets a pending decision replace the open count, and keeps both in the table", () => {
      const summary = summarize({
        findings: [
          finding({ decisionStatus: "pending" }),
          finding({ ref: "…/2", severity: "MINOR" }),
          finding({ ref: "…/3", decision: "wont_fix", decisionStatus: "resolved" }),
        ],
        outlook: outlook({ next: "fresh", freshRemaining: 1, toGo: 1 }),
      });
      expect(summary.primary).toEqual({ text: "1 decision", tone: "attention" });
      // Each finding in one row: the pending one under DECISION, and the other
      // two under their severity. A dispute is the coordinator's case to the
      // validator, so it is not something the reader is being asked about.
      expect(summary.rows).toEqual([
        { label: "MAJOR", value: "1" },
        { label: "MINOR", value: "1" },
        { label: "DECISION", value: "1" },
      ]);
      expect(summary.notes).toEqual(["On resubmission: fresh pass 2 of 2"]);
      expect(validationRowSummaryDetail(summary)).toBe(
        "MAJOR 1 · MINOR 1 · DECISION 1 · On resubmission: fresh pass 2 of 2",
      );
    });

    it("reads a settled clean target as closed, or as no findings, with nothing budgeted", () => {
      expect(
        summarize({
          findings: [finding({ status: "closed", closedReason: "accepted" })],
          outlook: outlook({ effort: "light" }),
        }),
      ).toEqual({
        primary: { text: "1 closed", tone: "done" },
        rows: [{ label: "CLOSED", value: "1" }],
        notes: ["No more passes budgeted"],
      });
      const clean = summarize({ findings: [] });
      expect(clean.primary).toEqual({ text: "no findings", tone: "done" });
      expect(clean.rows).toEqual([]);
      expect(clean.notes).toEqual(["No findings"]);
      expect(summarize({ findings: [], completed: false }).primary).toBeNull();
    });

    it("says approved or rejected and nothing else once the plan is decided", () => {
      expect(
        summarize({ findings: [finding()], approvalStatus: "approved", outlook: outlook() }),
      ).toEqual({
        primary: { text: "approved", tone: "done" },
        rows: [],
        notes: [],
      });
      expect(summarize({ approvalStatus: "rejected" }).primary).toEqual({
        text: "rejected",
        tone: "error",
      });
    });

    it("says a pass is running and how many more are budgeted", () => {
      const summary = summarize({
        findings: [finding()],
        running: true,
        completed: false,
        outlook: outlook({ reverifyDue: 1, next: "reverify", freshRemaining: 1, toGo: 2 }),
      });
      expect(summary.primary).toEqual({ text: "1 open", tone: "attention" });
      expect(summary.rows).toEqual([{ label: "MAJOR", value: "1" }]);
      expect(summary.notes).toEqual(["Validating, 2 more passes budgeted"]);
    });

    it("describes a re-verification next, then the fresh remainder", () => {
      const summary = summarize({
        findings: [finding(), finding({ ref: "…/2" })],
        outlook: outlook({ reverifyDue: 2, next: "reverify", freshRemaining: 1, toGo: 2 }),
        approvalStatus: "pending",
      });
      expect(summary.rows).toEqual([{ label: "MAJOR", value: "2" }]);
      expect(summary.notes).toEqual([
        "Pending your approval",
        "On resubmission: re-verification of 2 findings, then 1 fresh pass",
      ]);
    });
  });
});
