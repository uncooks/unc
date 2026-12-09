import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ValidationTranscriptEvent } from "@/components/chat/transcript-event-types";
import type { ValidationFindingRow } from "@/server/engine/task-views";

// The summary and details render through `MarkdownView`, whose link
// interceptor needs providers this test has no reason to mount.
vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) =>
    createElement("div", { "data-testid": "prose" }, value),
}));
// The dialog mounts a tRPC mutation; this test checks where the row offers it.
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

const { ValidationRow } = await import("@/components/chat/validation-row");

const OPEN_REF = "unc://proj/validation/7/1";
const CLOSED_REF = "unc://proj/validation/7/2";

const ev: ValidationTranscriptEvent = {
  id: "ev-1",
  kind: "validation",
  status: "completed",
  validationId: "validation-7",
  validationKind: "plan",
  validatorWire: "validator",
  attempt: 1,
  summary: "Two issues.",
  findings: [
    {
      ref: OPEN_REF,
      severity: "MAJOR",
      title: "Retry limit is unspecified",
      detail: null,
      path: null,
    },
    { ref: CLOSED_REF, severity: "MINOR", title: "Naming drifts", detail: null, path: null },
  ],
  rejectedPlan: true,
  createdAt: "2026-09-30T14:00:00.000Z",
  agentId: null,
};

const liveFindings: ValidationFindingRow[] = [
  {
    ref: OPEN_REF,
    severity: "MAJOR",
    status: "open",
    closedReason: null,
    decision: "fix",
    decisionStatus: "none",
    note: null,
  },
  {
    ref: CLOSED_REF,
    severity: "MINOR",
    status: "closed",
    closedReason: "rejected",
    decision: "reject",
    decisionStatus: "resolved",
    note: null,
  },
];

function render(canActOnFindings?: boolean): string {
  return renderToStaticMarkup(
    createElement(ValidationRow, {
      ev,
      projectId: "p1",
      taskId: "t1",
      liveFindings,
      ...(canActOnFindings === undefined ? {} : { canActOnFindings }),
    }),
  );
}

describe("ValidationRow owner action", () => {
  it("offers comment/reject on the open finding of a task the server allows, and not on a closed one", () => {
    const html = render(true);
    expect(html.match(/data-testid="finding-owner-action-trigger"/g)).toHaveLength(1);
    expect(html).toContain("Comment on or reject 7/1: Retry limit is unspecified");
    expect(html).not.toContain("Comment on or reject 7/2");
  });

  it.each([false, undefined])("renders no owner action when capability is %s", (value) => {
    expect(render(value)).not.toContain("finding-owner-action-trigger");
  });
});
