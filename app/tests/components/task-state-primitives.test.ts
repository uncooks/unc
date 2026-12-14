import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TASK_STATE_GALLERY_CASES } from "@/components/task-state/fixtures/gallery-cases";
import { TaskStateDot } from "@/components/task-state/task-state-dot";
import {
  taskStateBadges,
  taskStateCompactLabel,
  taskStateMark,
} from "@/lib/task-state/presentation";
import {
  markAnimation,
  markRank,
  markTone,
  statusMarkEnum,
  type StatusMark,
} from "@/lib/status-tone";
import { isTaskStateFixturePageEnabled } from "@/components/task-state/fixtures/gate";

describe("task-state-primitives", () => {
  /** The class list of the status dot, or `null` for the `none` mark, which
   *  renders a bare spacer carrying no `dot` class at all. */
  function dotClassList(html: string): string[] | null {
    // Token equality, not `\bdot\b`: the ping's halo is `dot-halo`, and a word
    // boundary matches inside it — which silently pointed every ping assertion at
    // the wrong element.
    for (const match of html.matchAll(/class="([^"]*)"/g)) {
      const classes = (match[1] ?? "").split(/\s+/);
      if (classes.includes("dot")) return classes;
    }
    return null;
  }

  /**
   * Assert that `html` renders `mark` exactly — right tone, right animation, and
   * for `none` no dot at all. One helper, so every dot-bearing component is held
   * to the same rendering of the same vocabulary.
   */
  function expectMark(html: string, mark: StatusMark): void {
    const tone = markTone(mark);
    const classes = dotClassList(html);
    if (tone === null) {
      expect(classes).toBeNull();
      return;
    }
    expect(classes).toContain("dot");
    expect(classes).toContain(tone);
    const animation = markAnimation(mark);
    expect(classes?.includes("pulse-soft") ?? false).toBe(animation === "pulse");
    expect(html.includes("dot-halo")).toBe(animation === "ping");
  }

  describe("compact projection", () => {
    it.each(TASK_STATE_GALLERY_CASES)(
      "$id: compact text names the headline and every badge",
      ({ state, presentationFacts }) => {
        const label = taskStateCompactLabel(state, presentationFacts);
        const headline = state.outcome === null ? state.phase : `${state.phase} · ${state.outcome}`;
        expect(label.startsWith(headline)).toBe(true);
        for (const badge of taskStateBadges(state, presentationFacts)) {
          expect(label).toContain(badge.label);
        }
      },
    );
  });

  describe("TaskStateDot", () => {
    const sample = TASK_STATE_GALLERY_CASES[0];
    if (sample === undefined) throw new Error("the gallery catalog is empty");

    it("a decorative dot is hidden from assistive tech and carries no label", () => {
      const html = renderToStaticMarkup(
        createElement(TaskStateDot, { state: sample.state, decorative: true }),
      );
      expect(html).toContain('aria-hidden="true"');
      expect(html).not.toContain('role="img"');
      expect(html).not.toContain("aria-label");
    });

    it("a standalone dot is an image labelled with its phase", () => {
      const html = renderToStaticMarkup(createElement(TaskStateDot, { state: sample.state }));
      expect(html).toContain('role="img"');
      expect(html).toContain(`aria-label="Task phase: ${sample.state.phase}"`);
      expect(html).not.toContain("aria-hidden");
    });

    it.each(TASK_STATE_GALLERY_CASES)(
      "$id: the standalone dot tracks the mapped mark",
      ({ state, presentationFacts: facts }) => {
        expectMark(
          renderToStaticMarkup(createElement(TaskStateDot, { state, facts, decorative: true })),
          taskStateMark(state, facts),
        );
      },
    );

    it("an extra className is merged, not substituted", () => {
      const html = renderToStaticMarkup(
        createElement(TaskStateDot, { state: sample.state, decorative: true, className: "size-3" }),
      );
      // On the ping the caller's class lands on the wrapper rather than the inner
      // dot, so this asserts presence in the markup rather than on one element.
      expect(html).toContain("size-3");
      expectMark(html, taskStateMark(sample.state));
    });
  });

  describe("class tables are total and unambiguous", () => {
    it.each(statusMarkEnum)("%s resolves to a tone and an animation", (mark) => {
      // `none` is the one mark with no tone: it draws a spacer, not a dot.
      expect(mark === "none" ? markTone(mark) === null : (markTone(mark)?.length ?? 0) > 0).toBe(
        true,
      );
      expect(["none", "pulse", "ping"]).toContain(markAnimation(mark));
    });

    it("no two marks share a tone AND an animation", () => {
      const pairs = statusMarkEnum.map((mark) => `${markTone(mark) ?? "-"}/${markAnimation(mark)}`);
      expect(new Set(pairs).size).toBe(pairs.length);
    });

    it("only attention pings — the halo is worth nothing if anything else spends it", () => {
      const pinging = statusMarkEnum.filter((mark) => markAnimation(mark) === "ping");
      expect(pinging).toEqual(["amber-ping"]);
      expect(markTone("amber-ping")).toBe("attention");
    });

    it("markRank orders the vocabulary by the precedence the enum declares", () => {
      const ranks = statusMarkEnum.map(markRank);
      expect(ranks).toEqual([...ranks].sort((a, b) => b - a));
      expect(new Set(ranks).size).toBe(ranks.length);
    });
  });
});

describe("task-state-fixture-gate", () => {
  describe("isTaskStateFixturePageEnabled", () => {
    it.each([
      { E2E_DB: undefined, NODE_ENV: "production", expected: false },
      { E2E_DB: "", NODE_ENV: "production", expected: false },
      { E2E_DB: "vitest", NODE_ENV: "production", expected: false },
      { E2E_DB: "postgres", NODE_ENV: "production", expected: true },
      { E2E_DB: "pglite", NODE_ENV: undefined, expected: true },
      { E2E_DB: "pglite", NODE_ENV: "development", expected: true },
      { E2E_DB: "pglite", NODE_ENV: "test", expected: true },
      { E2E_DB: "pglite", NODE_ENV: "production", expected: true },
      { E2E_DB: undefined, NODE_ENV: "development", expected: true },
      { E2E_DB: undefined, NODE_ENV: "test", expected: true },
    ])("returns $expected for E2E_DB=$E2E_DB and NODE_ENV=$NODE_ENV", (env) => {
      expect(isTaskStateFixturePageEnabled(env)).toBe(env.expected);
    });
  });
});
