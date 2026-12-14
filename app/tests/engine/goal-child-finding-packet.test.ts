import copy from "../fixtures/finding-decision-copy.json";
import { describe, expect, it } from "vitest";
import {
  formatValidationSettlementPass,
  renderGoalChildFindingPacket,
} from "@/server/engine/messages";

describe("renderGoalChildFindingPacket", () => {
  it("omits finding decision guidance for an empty repair packet", () => {
    expect(
      renderGoalChildFindingPacket({
        resultAttemptRef: "unc://proj/result/4-5",
        findings: [],
        assignment: "Continue.",
      }),
    ).not.toContain(copy.coordinator);
  });

  it("renders the repair packet with the single decision path", () => {
    expect(
      renderGoalChildFindingPacket({
        resultAttemptRef: "unc://proj/result/4-5",
        findings: [
          {
            ref: "unc://proj/validation/7/1",
            severity: "MAJOR",
            decision: "fix",
            comment: "Keep the wire stable.",
            authorizedChange: null,
            title: "Wire changed",
            detail: "Restore the documented field.",
            refs: ["unc://proj/wireframe/9-2"],
          },
        ],
        assignment: "Repair this result.",
      }),
    ).toBe(
      [
        "Validation of unc://proj/result/4-5 found issues:",
        "",
        "MAJOR unc://proj/validation/7/1 — Wire changed",
        "  refs: unc://proj/wireframe/9-2",
        "  comment: Keep the wire stable.",
        "  Restore the documented field.",
        "",
        "Assignment for this turn:",
        "Repair this result.",
        "",
        "Check findings against approved scope and recorded owner decisions. Repair authorized findings, then submit_result when ready.",
        copy.coordinator,
      ].join("\n"),
    );
  });

  it("renders frozen structured refs without rewriting bare refs in prose", () => {
    const packet = renderGoalChildFindingPacket({
      resultAttemptRef: "unc://proj/result/4-5",
      findings: [
        {
          ref: "unc://proj/validation/7/1",
          severity: "MAJOR",
          decision: "fix",
          comment: null,
          authorizedChange: null,
          title: "Wire changed",
          detail: "Compare unc://proj/wireframe/9 with the implementation.",
          refs: ["unc://proj/wireframe/9-2"],
        },
      ],
      assignment: "Repair.",
    });
    expect(packet).toContain("refs: unc://proj/wireframe/9-2");
    expect(packet).toContain("Compare unc://proj/wireframe/9 with the implementation.");
  });

  it("renders structured refs in validation settlement packets", () => {
    expect(
      formatValidationSettlementPass({
        validationId: "validation-1",
        validationRef: "unc://proj/validation/7",
        requestedRoleSlug: "reviewer",
        requesterKind: "system",
        requestedByAgentId: null,
        requesterUserId: null,
        requesterTaskId: null,
        summary: "One issue",
        findings: [
          {
            id: "finding-1",
            ref: "unc://proj/validation/7/1",
            severity: "MAJOR",
            title: "Wire mismatch",
            detail: null,
            path: null,
            refs: [
              { kind: "wireframeRevision", id: "revision-2", ref: "unc://proj/wireframe/9-2" },
            ],
            decisionStatus: "none",
            proposal: null,
          },
        ],
      }),
    ).toContain("  refs: unc://proj/wireframe/9-2");
  });

  it("renders approved changes with their authorized text under the title line", () => {
    expect(
      renderGoalChildFindingPacket({
        resultAttemptRef: "unc://proj/result/4-5",
        findings: [
          {
            ref: "unc://proj/validation/7/2",
            severity: "MINOR",
            decision: "answer",
            comment: null,
            authorizedChange: "Rename the response field.",
            title: "Contract change",
            detail: null,
          },
        ],
        assignment: "Continue from the frozen branch.",
      }),
    ).toContain(
      "MINOR unc://proj/validation/7/2 — Contract change\n  authorized_change: Rename the response field.",
    );
  });

  it("separates findings with one blank line and never emits a rule", () => {
    const packet = renderGoalChildFindingPacket({
      resultAttemptRef: "unc://proj/result/4-5",
      findings: [
        {
          ref: "unc://proj/validation/7/1",
          severity: "BLOCKER",
          decision: "fix",
          comment: null,
          authorizedChange: null,
          title: "First",
          detail: null,
        },
        {
          ref: "unc://proj/validation/7/2",
          severity: "MINOR",
          decision: "fix",
          comment: null,
          authorizedChange: null,
          title: "Second",
          detail: "Two\nlines",
        },
      ],
      assignment: "Repair.",
    });
    expect(packet).toContain(
      "BLOCKER unc://proj/validation/7/1 — First\n\nMINOR unc://proj/validation/7/2 — Second\n  Two\n  lines\n",
    );
    expect(packet.split("\n")).not.toContain("---");
  });
});
