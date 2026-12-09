/**
 * A project-qualified finding ref opens on the row it names, even when that
 * finding is closed.
 *
 * The drawer shell is portaled, so what is asserted here is the closed fold
 * and the mark; `e2e/task-link.spec.ts` carries the composed proof that
 * following such a ref shows the row.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { withState, type TargetFinding } from "@/components/validation-findings";
import { ValidationReport } from "@/components/validation-report";

vi.mock("@/hooks/use-custom-link-interceptor", () => ({
  useCustomLinkInterceptor: () => ({
    onClickCapture: () => undefined,
    onTouchStartCapture: () => undefined,
    onTouchEndCapture: () => undefined,
    onTouchMoveCapture: () => undefined,
  }),
}));

function finding(overrides: Partial<TargetFinding>): TargetFinding {
  return {
    id: "finding-id",
    ref: "unc://proj/validation/7/1",
    severity: "MAJOR",
    title: "Something to fix",
    detail: "Detail",
    path: null,
    note: null,
    status: "open",
    closedReason: null,
    decision: null,
    decisionStatus: "none",
    proposal: null,
    options: [],
    ...overrides,
  };
}

const closed = finding({
  id: "closed-id",
  ref: "unc://proj/validation/7/1",
  title: "Already resolved",
  status: "closed",
  closedReason: "resolved",
});
const open = finding({
  id: "open-id",
  ref: "unc://proj/validation/7/2",
  title: "Still open",
});

describe("closed findings fold", () => {
  const render = (highlightRef?: string) =>
    renderToStaticMarkup(
      createElement(ValidationReport, {
        density: "full",
        summary: null,
        findings: withState([closed, open]),
        projectId: "p1",
        taskId: "t1",
        highlightRef,
        foldClosed: true,
      }),
    );

  it("folds closed findings behind a count, open ones stay rows", () => {
    const html = render();
    expect(html).toContain("Still open");
    expect(html).not.toContain("Already resolved");
    expect(html).toContain("1 closed");
  });

  // Where the named finding sits is read at render, so one that closed after
  // the ref resolved is in the fold, and the fold opens for it.
  it("opens when a ref named a closed finding", () => {
    const html = render("unc://proj/validation/7/1");
    expect(html).toContain("Already resolved");
    expect(html).toContain('aria-expanded="true"');
  });
});

describe("findings report highlight", () => {
  const render = (highlightRef?: string) =>
    renderToStaticMarkup(
      createElement(ValidationReport, {
        density: "full",
        summary: null,
        findings: withState([closed, open]),
        projectId: "p1",
        taskId: "t1",
        highlightRef,
      }),
    );

  it("marks the named row and leaves the others alone", () => {
    const html = render("unc://proj/validation/7/1");
    expect(html).toContain("Already resolved");
    expect(html.match(/data-highlighted="true"/g)).toHaveLength(1);
  });

  it("marks nothing when no ref named a finding", () => {
    expect(render()).not.toContain("data-highlighted");
  });
});

describe("bounded deep-link reveal", () => {
  it("does not scroll a page when no bounded scroller owns the target", async () => {
    const { revealInNearestScroller } = await import("@/hooks/use-reveal-target");
    const ancestor = { scrollTop: 24, parentElement: null };
    const target = Object.assign(Object.create(null) as HTMLElement, { parentElement: ancestor });
    vi.stubGlobal("getComputedStyle", () => ({ overflowY: "hidden" }));
    try {
      revealInNearestScroller(target, "center");
      expect(ancestor.scrollTop).toBe(24);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("consumes a request across detach/reattach and reveals again for a new request", async () => {
    const { createRevealRequest } = await import("@/hooks/use-reveal-target");
    const scroller = {
      parentElement: null,
      scrollTop: 0,
      clientTop: 0,
      clientHeight: 200,
      getBoundingClientRect: () => ({ top: 0 }),
    };
    const node = () =>
      Object.assign(Object.create(null) as HTMLElement, {
        parentElement: scroller,
        getBoundingClientRect: () => ({ top: 500, height: 40 }),
      });
    vi.stubGlobal("getComputedStyle", () => ({ overflowY: "auto", scrollMarginTop: "0px" }));
    try {
      const reveal = createRevealRequest("finding-1", "center");
      reveal(null);
      reveal(node());
      expect(scroller.scrollTop).toBe(420);
      scroller.scrollTop = 0;
      reveal(null);
      reveal(node());
      expect(scroller.scrollTop).toBe(0);
      createRevealRequest("finding-2", "center")(node());
      expect(scroller.scrollTop).toBe(420);
      scroller.scrollTop = 0;
      createRevealRequest(null, "center")(node());
      expect(scroller.scrollTop).toBe(0);
      createRevealRequest("finding-1", "center")(node());
      expect(scroller.scrollTop).toBe(420);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("centers within the nearest scroller and leaves outer containers untouched", async () => {
    const { revealInNearestScroller } = await import("@/hooks/use-reveal-target");
    const outer = { scrollTop: 37, parentElement: null };
    const scroller = {
      parentElement: outer,
      scrollTop: 100,
      clientTop: 2,
      clientHeight: 200,
      getBoundingClientRect: () => ({ top: 20 }),
    };
    const target = Object.assign(Object.create(null) as HTMLElement, {
      parentElement: scroller,
      getBoundingClientRect: () => ({ top: 320, height: 40 }),
    });
    vi.stubGlobal("getComputedStyle", (element: typeof scroller) => ({
      overflowY: element === scroller ? "auto" : "visible",
      scrollMarginTop: "16px",
    }));
    try {
      revealInNearestScroller(target, "center");
      expect(scroller.scrollTop).toBe(318);
      expect(outer.scrollTop).toBe(37);
      revealInNearestScroller(target, "start");
      expect(scroller.scrollTop).toBe(600);
      expect(outer.scrollTop).toBe(37);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
