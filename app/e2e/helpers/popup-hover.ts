import { expect, type Locator, type Page } from "@playwright/test";

const rowSelector = ".itm";
const transparent = /^(transparent|rgba\(0, 0, 0, 0\))$/;

async function frames(page: Page, count = 3) {
  await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
  }, count);
}

/** Collect paint at real pointer events and at frames, not just after hover
 * settles: a row that flashes on then off can give the right final state. */
async function recordHighlights(page: Page, popupSelector: string) {
  const recorder = await page.evaluateHandle(
    ({ popupSelector, rowSelector }) => {
      const samples: { highlighted: number[]; painted: number[] }[] = [];
      let frame = 0;
      const sample = () => {
        const popup = document.querySelector(popupSelector);
        if (!popup) return;
        const rows = [...popup.querySelectorAll(rowSelector)];
        if (rows.length < 2) return;
        const highlighted = rows.flatMap((row, index) =>
          row.hasAttribute("data-highlighted") ? [index] : [],
        );
        const painted = rows.flatMap((row, index) => {
          const color = getComputedStyle(row).backgroundColor;
          return color !== "transparent" && color !== "rgba(0, 0, 0, 0)" ? [index] : [];
        });
        samples.push({ highlighted, painted });
      };
      const tick = () => {
        sample();
        frame = requestAnimationFrame(tick);
      };
      tick();
      document.addEventListener("pointermove", sample);
      document.addEventListener("pointerout", sample);
      return {
        stop() {
          cancelAnimationFrame(frame);
          document.removeEventListener("pointermove", sample);
          document.removeEventListener("pointerout", sample);
          return samples;
        },
      };
    },
    { popupSelector, rowSelector },
  );
  return async () => {
    const samples = await recorder.evaluate((r) => r.stop());
    await recorder.dispose();
    expect(samples.length).toBeGreaterThan(1);
    return samples;
  };
}

interface HighlightSample {
  highlighted: number[];
  painted: number[];
}

function expectNativePaint(samples: HighlightSample[]) {
  for (const { highlighted, painted } of samples) {
    expect(highlighted.length).toBeLessThanOrEqual(1);
    // Base UI's native highlight must not be masked by the pointer on the
    // trigger. Non-highlighted rows may have their own selected styling.
    for (const index of highlighted) expect(painted).toContain(index);
  }
}

/**
 * A popup attached to the joined control around its trigger: at least the
 * control's width plus its tab edges, with the twin redrawing the whole
 * control in place.
 */
export async function expectAnchoredPopup(popup: Locator, anchor: Locator) {
  await expect(popup).toHaveAttribute("data-twin", "attached");
  const twin = popup.locator("..").locator('[data-slot="popup-cover-twin"]');
  const box = async (locator: Locator) => {
    const rect = await locator.boundingBox();
    if (!rect) throw new Error("Missing anchored popup geometry");
    return rect;
  };
  const control = await box(anchor);
  await expect.poll(async () => (await box(popup)).width).toBeGreaterThanOrEqual(control.width + 2);
  await expect
    .poll(async () => {
      const t = await box(twin);
      return Math.max(
        Math.abs(t.x - control.x),
        Math.abs(t.y - control.y),
        Math.abs(t.width - control.width),
        Math.abs(t.height - control.height),
      );
    })
    .toBeLessThanOrEqual(1);
}

/** A real two-row menu or Select, with a native trigger reference. */
export async function expectStablePopupHover(
  trigger: Locator,
  popupSelector: string,
  { rows: expectedRows, anchor }: { rows?: readonly string[]; anchor?: Locator } = {},
) {
  const page = trigger.page();
  const popup = page.locator(popupSelector);
  const mounted = page.locator(popupSelector.replace("[data-open]", ""));
  const rows = popup.locator(rowSelector);
  const opened = await recordHighlights(page, popupSelector);
  // The pointer remains at the click position throughout the opening.
  await trigger.click();
  await expect(popup).toHaveAttribute("data-twin", "attached");
  if (anchor) await expectAnchoredPopup(popup, anchor);
  await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(2);
  if (expectedRows) {
    for (const id of expectedRows) {
      await expect(popup.getByTestId(id)).toBeVisible();
      await expect(popup.getByTestId(id)).toBeEnabled();
    }
  }
  await popup.evaluate(async (el) => {
    await Promise.allSettled(el.getAnimations().map((animation) => animation.finished));
  });
  await frames(page);
  const opening = await opened();
  expectNativePaint(opening);
  const openedHighlights = opening.flatMap((s) => s.highlighted);
  expect(new Set(openedHighlights).size).toBeLessThanOrEqual(1);
  const firstHighlighted = opening.findIndex((s) => s.highlighted.length > 0);
  if (firstHighlighted >= 0) {
    expect(opening.slice(firstHighlighted).every((s) => s.highlighted.length === 1)).toBe(true);
  }

  const positioner = popup.locator("..");
  const twin = positioner.locator('[data-slot="popup-cover-twin"]');
  await expect(twin).toHaveAttribute("inert", "");
  await expect(twin).toHaveAttribute("aria-hidden", "true");
  expect(await popup.evaluate((el) => el.hasAttribute("data-twin-hover"))).toBe(false);
  await expect(popup.locator('[data-slot="popup-cover-label"]')).toHaveCount(0);

  // Bring the first row under the keyboard's highlight while the pointer
  // is still over the trigger, then make a real movement inside the trigger.
  await page.keyboard.press("Home");
  const first = rows.first();
  const second = rows.nth(1);
  await expect(first).toHaveAttribute("data-highlighted", "");
  const fill = () => first.evaluate((el) => getComputedStyle(el).backgroundColor);
  await expect.poll(fill).not.toMatch(transparent);
  const box = await trigger.boundingBox();
  if (!box) throw new Error("Missing popup trigger");
  await page.mouse.move(box.x + box.width / 2 + 2, box.y + box.height / 2 + 2);
  await frames(page);
  await expect(first).toHaveAttribute("data-highlighted", "");
  await expect.poll(fill).not.toMatch(transparent);

  // Get the native pointer highlight onto A, then leave it for the trigger,
  // then cross to B. A can stay highlighted until B takes over, or lose
  // highlight once, but must never light up again on the crossing.
  await first.hover();
  await expect(first).toHaveAttribute("data-highlighted", "");
  const crossed = await recordHighlights(page, popupSelector);
  await trigger.hover();
  await frames(page);
  const b = await second.boundingBox();
  if (!b) throw new Error("Missing second popup item");
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await expect(second).toHaveAttribute("data-highlighted", "");
  await frames(page);
  const crossing = await crossed();
  expectNativePaint(crossing);
  expect(crossing[0]?.painted).toContain(0);
  expect(crossing.at(-1)?.highlighted).toEqual([1]);
  let firstGone = false;
  for (const { painted } of crossing) {
    if (!painted.includes(0)) firstGone = true;
    else expect(firstGone, "previous row relit during the crossing").toBe(false);
  }
  // The twin never takes hover paint of its own when revisiting the trigger.
  await trigger.hover();
  expect(await twin.evaluate((el) => el.hasAttribute("data-hover"))).toBe(false);
  await expect
    .poll(() => twin.evaluate((el) => getComputedStyle(el, "::after").content))
    .toBe("none");

  // Probe the first committed exit frame, rather than just the eventual
  // absence of a popup. Its shield and content must already let presses through.
  const exitProbe = await positioner.evaluateHandle(
    (el, point) => {
      let result: { mounted: boolean; hitPopup: boolean } | null = null;
      const observer = new MutationObserver(() => {
        if (el.hasAttribute("data-open")) return;
        const hit = document.elementFromPoint(point.x, point.y);
        result = { mounted: el.isConnected, hitPopup: hit !== null && el.contains(hit) };
        observer.disconnect();
      });
      observer.observe(el, { attributes: true, attributeFilter: ["data-open"] });
      return {
        read: () => result,
        stop: () => {
          observer.disconnect();
        },
      };
    },
    { x: b.x + b.width / 2, y: b.y + b.height / 2 },
  );
  try {
    await trigger.click();
    await expect
      .poll(() => exitProbe.evaluate((probe) => probe.read()))
      .toEqual({
        mounted: true,
        hitPopup: false,
      });
  } finally {
    await exitProbe.evaluate((probe) => {
      probe.stop();
    });
    await exitProbe.dispose();
  }
  // Select keeps its measurement positioner mounted but hidden; a menu
  // unmounts. Neither may remain visible/hit-testable after the exit.
  await expect(mounted).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await expect(popup).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(mounted).toBeHidden();
  await expect(trigger).toBeFocused();
}

/**
 * The joined chevron normally carries no async state. Exercise the shared
 * paint on that real element so the anchored cut paint is tested
 * independently of the task mutation's own state machine.
 */
export async function expectJoinedSaveFeedback(trigger: Locator, popupSelector: string) {
  const page = trigger.page();
  const original = await trigger.getAttribute("data-async");
  await page.emulateMedia({ reducedMotion: "reduce" });
  const popup = page.locator(popupSelector);
  const mounted = page.locator(popupSelector.replace("[data-open]", ""));
  const setState = (state: string) =>
    trigger.evaluate((el, value) => {
      el.setAttribute("data-async", value);
    }, state);
  try {
    await trigger.click();
    await expect(popup).toHaveAttribute("data-twin", "attached");
    const positioner = popup.locator("..");
    await expect(positioner.locator('[data-slot="popup-cover-paint"][data-ready]')).toBeVisible();
    const stroke = positioner.locator('[data-slot="popup-cover-async-stroke"]');
    const comet = positioner.locator('[data-slot="popup-cover-comet"]');
    const twin = positioner.locator('[data-slot="popup-cover-twin"]');
    const normalShadow = await trigger.evaluate((el) => getComputedStyle(el).boxShadow);
    const seen: string[] = [];
    for (const state of ["saving", "saved", "error"]) {
      await setState(state);
      await expect(trigger).toHaveAttribute("data-async", state);
      await expect
        .poll(() => trigger.evaluate((el) => el.hasAttribute("data-cover-async-attached")))
        .toBe(true);
      await expect(positioner.locator(`[data-cover-async="${state}"]`)).toHaveCount(1);
      await expect(twin.locator("[data-async]")).toHaveCount(0);
      await expect(trigger).toHaveCSS("box-shadow", normalShadow);
      const paint = () =>
        stroke.evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            color: style.stroke,
            opacity: Number(style.strokeOpacity) * Number(style.opacity),
          };
        });
      await expect.poll(async () => (await paint()).opacity).toBeGreaterThan(0);
      const color = (await paint()).color;
      expect(color).not.toMatch(/^(none|transparent|rgba\(0, 0, 0, 0\))$/);
      seen.push(color);
      // The reduced-motion fallback never has a moving comet.
      if (await comet.count()) {
        expect(
          await comet.evaluate((el) => {
            const style = getComputedStyle(el);
            return {
              running: el.getAnimations().some((a) => a.playState === "running"),
              painted:
                style.display !== "none" &&
                style.visibility !== "hidden" &&
                Number(style.opacity) * Number(style.strokeOpacity) > 0 &&
                style.stroke !== "none",
            };
          }),
        ).toEqual({ running: false, painted: false });
      }
    }
    expect(new Set(seen).size).toBe(3);
    await setState("saving");
    await expect(positioner.locator('[data-cover-async="saving"]')).toHaveCount(1);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const triggerHandle = await trigger.elementHandle();
    const exitProbe = await positioner.evaluateHandle((el, control) => {
      let result: { mounted: boolean; state: string | null; suppressed: boolean } | null = null;
      const observer = new MutationObserver(() => {
        if (el.hasAttribute("data-open")) return;
        result = {
          mounted: el.isConnected,
          state: control.getAttribute("data-async"),
          suppressed: control.hasAttribute("data-cover-async-attached"),
        };
        observer.disconnect();
      });
      observer.observe(el, { attributes: true, attributeFilter: ["data-open"] });
      return {
        read: () => result,
        stop: () => {
          observer.disconnect();
        },
      };
    }, triggerHandle);
    try {
      await trigger.click();
      await expect
        .poll(() => exitProbe.evaluate((probe) => probe.read()))
        .toEqual({
          mounted: true,
          state: "saving",
          suppressed: false,
        });
    } finally {
      await exitProbe.evaluate((probe) => {
        probe.stop();
      });
      await exitProbe.dispose();
      await triggerHandle.dispose();
    }
    await expect(mounted).toHaveCount(0);
    await expect(trigger).toHaveAttribute("data-async", "saving");
    await expect
      .poll(() => trigger.evaluate((el) => el.hasAttribute("data-cover-async-attached")))
      .toBe(false);
    await expect(trigger).not.toHaveCSS("box-shadow", normalShadow);
  } finally {
    await trigger.evaluate((el, previous) => {
      if (previous === null) el.removeAttribute("data-async");
      else el.setAttribute("data-async", previous);
    }, original);
    await page.emulateMedia({ reducedMotion: "no-preference" });
  }
}
