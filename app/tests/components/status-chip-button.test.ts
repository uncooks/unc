import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControlHint } from "@/components/ui/control-hint";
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

/** Pointer, focus and touch behaviour are covered in `e2e/task-setup-base-branch.spec.ts`. */
describe("ControlHint", () => {
  function hint(props: Partial<ComponentProps<typeof ControlHint>>): {
    html: string;
    wrapper: string;
  } {
    const hintProps: ComponentProps<typeof ControlHint> = {
      hint: null,
      testId: "reason",
      children: (describedBy) =>
        createElement("button", { type: "button", "aria-describedby": describedBy }, "Runner"),
      ...props,
    };
    const html = renderToStaticMarkup(createElement(ControlHint, hintProps));
    return { html, wrapper: /^<span\b[^>]*>/.exec(html)?.[0] ?? "" };
  }
  /** The reason's own node: its attributes and text. */
  const reason = (html: string) => /<span id="([^"]+)"([^>]*)>([^<]*)<\/span>/.exec(html);

  it("adds nothing but the wrapper while there is no reason", () => {
    const { html, wrapper } = hint({ focusLabel: "Runtime" });
    expect(reason(html)).toBeNull();
    expect(html).not.toContain("reason");
    expect(html).not.toContain("aria-describedby");
    expect(wrapper).not.toContain("tabindex");
    expect(html.replace(/<[^>]*>/g, "")).toBe("Runner");
  });

  it("describes the control with the reason and draws no visible text", () => {
    const { html, wrapper } = hint({ hint: "Runtime offline", role: "alert" });
    const [, id, attributes, text] = reason(html) ?? [];
    expect(text).toBe("Runtime offline");
    expect(attributes).toContain('class="sr-only"');
    expect(attributes).toContain('role="alert"');
    expect(attributes).toContain('data-testid="reason"');
    expect(html).toContain(`<button type="button" aria-describedby="${String(id)}">`);
    // The control itself takes focus: the wrapper adds no second stop.
    expect(wrapper).not.toContain("tabindex");
    expect(wrapper).not.toContain("pointer-events-none");
  });

  it("stands in for a plain value or a disabled control, which stays disabled", () => {
    const { html, wrapper } = hint({
      hint: "Repository not ready",
      focusLabel: "Start task",
      children: () => createElement("button", { type: "button", disabled: true }, "Go"),
    });
    const [, id] = reason(html) ?? [];
    expect(wrapper).toContain('role="group"');
    expect(wrapper).toContain('tabindex="0"');
    expect(wrapper).toContain('aria-label="Start task"');
    expect(wrapper).toContain(`aria-describedby="${String(id)}"`);
    expect(wrapper).toContain("*:pointer-events-none");
    expect(html).toContain('<button type="button" disabled="">Go</button>');
  });

  it("keeps the mark's space with and without a reason", () => {
    const mark = (html: string) => /<svg\b[^>]*data-slot="control-hint-mark"[^>]*>/.exec(html)?.[0];
    const without = mark(hint({ mark: true }).html);
    const withReason = mark(hint({ mark: true, hint: "Repository not ready" }).html);
    expect(without).toContain("invisible");
    expect(without).toContain("size-3.5");
    expect(withReason).toContain("size-3.5");
    expect(withReason).not.toContain("invisible");
    expect(mark(hint({ hint: "Repository not ready" }).html)).toBeUndefined();
  });
});
