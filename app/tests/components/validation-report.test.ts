import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ReportFinding } from "@/components/validation-report";

// The summary renders through `MarkdownView`, whose link interceptor needs
// providers this test has no reason to mount.
vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) =>
    createElement("div", { "data-testid": "prose" }, value),
}));
// The owner's controls mount a tRPC mutation; this test checks that a row
// waiting on the user renders them, not what they do.
vi.mock("@/components/finding-decision-actions", () => ({
  FindingDecisionActions: ({ target }: { target: { type: string } }) =>
    createElement("div", { "data-testid": "actions" }, target.type),
}));
vi.mock("@/components/finding-owner-action", () => ({
  FindingOwnerAction: ({ findingLabel }: { findingLabel: string }) =>
    createElement(
      "button",
      {
        "data-testid": "finding-owner-action-trigger",
        "aria-label": `Comment on or reject ${findingLabel}`,
      },
      "Comment or reject",
    ),
}));

const { ValidationReport, sortFindingsBySeverity, shortFindingRef } =
  await import("@/components/validation-report");

const FINDINGS: ReportFinding[] = [
  {
    ref: "unc://proj/validation/4/2",
    severity: "MINOR",
    title: "Naming drifts from the spec",
    detail: "The field is `retries` in the spec.",
    path: "src/api.ts",
    state: "resolved",
  },
  {
    ref: "unc://proj/validation/4/1",
    severity: "BLOCKER",
    title: "Writes are lost on retry",
    detail: "The retry path drops the buffered rows.",
    path: null,
    state: "pending_decision",
  },
  {
    ref: "unc://proj/validation/4/3",
    severity: "MAJOR",
    title: "No test for the retry path",
    detail: null,
    path: null,
  },
];

function findingAt(index: number): ReportFinding {
  const finding = FINDINGS[index];
  if (!finding) throw new Error(`finding fixture ${String(index)} missing`);
  return finding;
}

function render(density: "compact" | "full", findings = FINDINGS, summary: string | null = null) {
  return renderToStaticMarkup(
    createElement(ValidationReport, { summary, findings, density, projectId: "p1" }),
  );
}

describe("ValidationReport", () => {
  it("orders findings blocker first", () => {
    expect(sortFindingsBySeverity(FINDINGS).map((finding) => finding.severity)).toEqual([
      "BLOCKER",
      "MAJOR",
      "MINOR",
    ]);
    const html = render("full");
    expect(html.indexOf("Writes are lost on retry")).toBeLessThan(
      html.indexOf("No test for the retry path"),
    );
    expect(html.indexOf("No test for the retry path")).toBeLessThan(
      html.indexOf("Naming drifts from the spec"),
    );
  });

  it("compact shows one line per finding, path included, and keeps detail behind a click", () => {
    const html = render("compact");
    expect(html).toContain("Writes are lost on retry");
    expect(html).toContain("src/api.ts");
    expect(html).not.toContain("The retry path drops the buffered rows.");
    expect(html).not.toContain("The field is `retries` in the spec.");
    // Each line is a button that expands its own finding.
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(3);
  });

  it("full starts with the open findings expanded and the closed ones as a line", () => {
    const html = render("full");
    // Pending decision and bare (no live state) count as open.
    expect(html).toContain("The retry path drops the buffered rows.");
    expect(html.match(/aria-expanded="true"/g)).toHaveLength(2);
    // Resolved: still a line, its detail behind the click.
    expect(html).not.toContain("The field is `retries` in the spec.");
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(1);
  });

  it("leads a line with the severity dot and the short id, not the full ref", () => {
    const html = render("full");
    expect(shortFindingRef("unc://proj/validation/4/1")).toBe("4/1");
    expect(html).toContain(">4/1<");
    expect(html).not.toContain("unc://proj/validation/4/1");
    expect(html).toContain('class="dot error" role="img" aria-label="BLOCKER"');
    expect(html).toContain('class="dot inactive" role="img" aria-label="MINOR"');
  });

  it("paints the live state as a chip before the title and leaves an open finding bare", () => {
    const html = render("full");
    expect(html).toContain(">DECISION<");
    expect(html).toContain(">RESOLVED<");
    expect(html).not.toContain(">open<");
    expect(html).toContain("chip attention");
    expect(html).toContain("chip done");
    expect(html.indexOf(">DECISION<")).toBeLessThan(html.indexOf("Writes are lost on retry"));
  });

  it("shows the agent's note and the owner's controls under a finding waiting on the user", () => {
    const waiting: ReportFinding = {
      ref: "unc://proj/validation/4/1",
      severity: "BLOCKER",
      title: "Writes are lost on retry",
      detail: "The retry path drops the buffered rows.",
      path: null,
      state: "pending_decision",
      note: { author: "coordinator", text: "Putting this to the owner." },
      decision: { findingId: "f1", type: "pending_decision", proposal: null, options: [] },
    };
    const html = renderToStaticMarkup(
      createElement(ValidationReport, {
        summary: null,
        findings: [waiting],
        density: "full",
        projectId: "p1",
        taskId: "t1",
      }),
    );
    expect(html).toContain('data-testid="finding-decision-pending_decision"');
    expect(html).toContain(">Coordinator<");
    expect(html).toContain("Putting this to the owner.");
    expect(html).toContain('data-testid="actions"');
    // Without a task there is nothing to decide against: no controls.
    expect(render("full", [waiting])).not.toContain('data-testid="actions"');

    // `report_finding` files a needs_decision finding's detail as its proposal
    // and the pending decision's comment carries that proposal, so until
    // someone answers, the note repeats the detail verbatim. One voice, once.
    const echoed = renderToStaticMarkup(
      createElement(ValidationReport, {
        summary: null,
        findings: [
          {
            ...waiting,
            note: { author: "validator", text: "The retry path drops the buffered rows." },
          },
        ],
        density: "full",
        projectId: "p1",
        taskId: "t1",
      }),
    );
    expect(echoed).not.toContain(">Validator<");
    expect(echoed.match(/The retry path drops the buffered rows\./g)).toHaveLength(1);
  });

  it("renders the summary first, and says so when there is nothing at all", () => {
    const withSummary = render("full", FINDINGS, "Two problems, one of them blocking.");
    expect(withSummary.indexOf("Two problems, one of them blocking.")).toBeLessThan(
      withSummary.indexOf("Writes are lost on retry"),
    );
    expect(render("full", [], null)).toContain("No findings.");
    expect(render("full", [], "Clean.")).not.toContain("No findings.");
  });

  it("places a live owner-action button beside the row toggle without nesting either button", () => {
    const html = renderToStaticMarkup(
      createElement(ValidationReport, {
        summary: null,
        findings: [findingAt(1)],
        density: "full",
        projectId: "p1",
        taskId: "t1",
        canActOnFindings: true,
      }),
    );
    expect(html.match(/<button/g)).toHaveLength(2);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('data-testid="finding-owner-action-trigger"');
    expect(html).not.toMatch(/<button(?:(?!<\/button>)[\s\S])*<button/);
    expect(html).toContain('</button><div class="col-start-5');
    expect(html).not.toContain("disabled");
  });

  it.each([
    {
      name: "compact transcript",
      density: "compact" as const,
      capability: false,
      state: "open" as const,
    },
    {
      name: "pending-decision panel",
      density: "full" as const,
      capability: false,
      state: "pending_decision" as const,
    },
    { name: "history", density: "full" as const, capability: false, state: "resolved" as const },
    {
      name: "cancelled row",
      density: "full" as const,
      capability: true,
      state: "cancelled" as const,
    },
  ])("renders no owner action on the $name", ({ density, capability, state }) => {
    const html = renderToStaticMarkup(
      createElement(ValidationReport, {
        summary: null,
        findings: [{ ...findingAt(1), state }],
        density,
        projectId: "p1",
        taskId: "t1",
        canActOnFindings: capability,
      }),
    );
    expect(html).not.toContain('data-testid="finding-owner-action-trigger"');
  });
});
