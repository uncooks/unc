import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { validationChipLabel, validationDotState } from "@/lib/validation-dot";

const { StatusChipButton } = await import("@/components/status-chip-button");

/**
 * The chip's class list IS its status vocabulary — `.chip` plus the bare tone
 * name, the pulse for a pass still in flight. Ordering and click behaviour are
 * covered against the real drawer in `e2e/sidebar-plans-validations.spec.ts`;
 * this pins the markup those tones resolve to.
 */
function render(v: Parameters<typeof validationChipLabel>[0], selected = false): string {
  return renderToStaticMarkup(
    createElement(StatusChipButton, {
      state: validationDotState(v),
      label: validationChipLabel(v),
      onClick: () => undefined,
      selected,
      testId: `chip-${String(v.attempt)}`,
    }),
  );
}

describe("StatusChipButton", () => {
  it("tones a failed pass with the error chip and does not animate it", () => {
    const html = render({
      kind: "plan",
      attempt: 1,
      status: "completed",
      roundStatus: "settled",
      roundCancelledByMember: false,
      openFindingCount: 1,
      highestOpenSeverity: "BLOCKER",
    });
    expect(html).toContain("Validation 1 · Completed, 1 finding");
    expect(html).toContain("chip");
    expect(html).toContain("error");
    expect(html).not.toContain("animate-pulse");
  });

  it("pulses a pass that is still running", () => {
    const html = render({
      kind: "plan",
      attempt: 2,
      status: "running",
      roundStatus: "running",
      roundCancelledByMember: false,
      openFindingCount: 0,
      highestOpenSeverity: null,
    });
    expect(html).toContain("Validation 2 · Running");
    expect(html).toContain("animate-pulse");
  });

  it("rings the chip whose findings are open", () => {
    const v = {
      kind: "result",
      attempt: 3,
      status: "completed",
      roundStatus: "settled",
      roundCancelledByMember: false,
      openFindingCount: 0,
      highestOpenSeverity: null,
    } as const;
    expect(render(v, true)).toContain("ring-1");
    expect(render(v, false)).not.toContain("ring-1");
  });
});
