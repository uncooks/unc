/**
 * Trusted touch input, via CDP.
 *
 * `page.dispatchEvent("touchstart")` builds a synthetic event: it does not
 * scroll the page, does not produce the pointer events a drag is built on, and
 * is not what `useEdgeDrawerGesture` sees. `Input.dispatchTouchEvent` goes in
 * through the browser's own input pipeline, so a swipe really scrolls and a
 * long press really lifts a row — which is the only way to test either.
 *
 * Chromium only, which is what this suite runs.
 */

import type { CDPSession, Locator, Page } from "@playwright/test";

export interface Point {
  x: number;
  y: number;
}

export interface TouchDriver {
  start: (at: Point) => Promise<void>;
  /** Move to `to` in `steps` increments, as a finger does. */
  moveTo: (to: Point, steps?: number) => Promise<void>;
  end: () => Promise<void>;
  hold: (ms: number) => Promise<void>;
  dispose: () => Promise<void>;
}

export async function touch(page: Page): Promise<TouchDriver> {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  let at: Point = { x: 0, y: 0 };

  const send = async (type: "touchStart" | "touchMove" | "touchEnd", point: Point | null) => {
    await cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: point ? [{ x: Math.round(point.x), y: Math.round(point.y) }] : [],
    });
  };

  return {
    start: async (point) => {
      at = point;
      await send("touchStart", point);
    },
    moveTo: async (to, steps = 8) => {
      const from = at;
      for (let i = 1; i <= steps; i += 1) {
        const point = {
          x: from.x + ((to.x - from.x) * i) / steps,
          y: from.y + ((to.y - from.y) * i) / steps,
        };
        at = point;
        await send("touchMove", point);
      }
    },
    end: async () => {
      await send("touchEnd", null);
    },
    hold: async (ms) => {
      await page.waitForTimeout(ms);
    },
    dispose: async () => {
      await cdp.detach();
    },
  };
}

/**
 * The centre of an element, in viewport coordinates, once it has stopped
 * moving.
 *
 * A project section loads its task rows a moment after the sidebar paints, and
 * every row below it slides down when they arrive. A box read before that
 * points at whatever slid into the gap — so a press aimed at the second project
 * row lands on the first project's tasks and the drag carries the wrong thing,
 * which is a test that fails perhaps one run in three. Two readings that agree
 * mean the layout has settled.
 */
export async function stableCentre(locator: Locator, label: string): Promise<Point> {
  let previous: Point | null = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const box = await locator.boundingBox();
    if (box) {
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      if (previous && Math.abs(previous.x - point.x) < 1 && Math.abs(previous.y - point.y) < 1) {
        return point;
      }
      previous = point;
    }
    await locator.page().waitForTimeout(100);
  }
  throw new Error(`Box for ${label} never settled`);
}

/** The centre of the element carrying `testId`. */
export async function centreOf(page: Page, testId: string): Promise<Point> {
  return stableCentre(page.getByTestId(testId).locator("visible=true").first(), testId);
}
