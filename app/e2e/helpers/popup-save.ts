import { expect, type Locator } from "@playwright/test";

export type SavePaint = "outer" | "border";
type FeedbackState = "saving" | "saved" | "error";

const outlineSlot = '[data-slot="popup-cover-outline"]';
const strokeSlot = '[data-slot="popup-cover-async-stroke"]';
const cometSlot = '[data-slot="popup-cover-comet"]';
const layerSlot = '[data-slot="popup-cover-paint"]';

function layer(popup: Locator) {
  return popup.locator("..").locator(layerSlot);
}

async function nativePaint(trigger: Locator) {
  return trigger.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      shadow: s.boxShadow,
      background: s.backgroundColor,
      image: s.backgroundImage,
      border: s.borderTopColor,
      width: s.borderTopWidth,
    };
  });
}

async function injectState(trigger: Locator, state: string | null) {
  await trigger.evaluate((el, value) => {
    if (value === null) el.removeAttribute("data-async");
    else el.setAttribute("data-async", value);
  }, state);
}

async function nativeFeedback(
  trigger: Locator,
  mode: SavePaint,
  baseline: Awaited<ReturnType<typeof nativePaint>>,
) {
  if (mode === "outer") {
    await expect.poll(async () => (await nativePaint(trigger)).shadow).not.toBe(baseline.shadow);
  } else {
    await expect.poll(async () => (await nativePaint(trigger)).image).not.toBe(baseline.image);
  }
}

async function settledFrames(popup: Locator) {
  await popup.evaluate(async () => {
    for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
  });
}

async function expectedTone(stroke: Locator, state: FeedbackState) {
  return stroke.evaluate((el, state) => {
    const probe = document.createElementNS("http://www.w3.org/2000/svg", "path");
    const tone =
      state === "saved" ? "--tone-done" : state === "error" ? "--tone-error" : "--tone-attention";
    probe.style.stroke = `var(${tone})`;
    el.parentElement?.append(probe);
    const color = getComputedStyle(probe).stroke;
    probe.remove();
    return color;
  }, state);
}

export async function expectAttachedSave(popup: Locator, trigger: Locator, state: FeedbackState) {
  const paint = layer(popup);
  await expect(popup).toHaveAttribute("data-twin", "attached");
  await expect(trigger).toHaveAttribute("data-async", state);
  await expect(trigger).toHaveAttribute("data-cover-async-attached", "");
  await expect(paint).toHaveAttribute("data-cover-async", state);
  await expect(
    popup.locator("..").locator('[data-slot="popup-cover-twin"] [data-async]'),
  ).toHaveCount(0);
  const outline = paint.locator(outlineSlot);
  const stroke = paint.locator(strokeSlot);
  const d = await outline.getAttribute("d");
  expect(d).toBeTruthy();
  await expect(stroke).toHaveAttribute("d", d ?? "");
  const color = await expectedTone(stroke, state);
  if (state === "saving") {
    const comet = paint.locator(cometSlot);
    await expect(comet).toHaveAttribute("d", d ?? "");
    await expect(comet).toHaveCSS("stroke", color);
    const saving = await stroke.evaluate((el) => {
      const probe = document.createElementNS("http://www.w3.org/2000/svg", "path");
      probe.style.stroke = "color-mix(in srgb, var(--tone-attention) 45%, transparent)";
      el.parentElement?.append(probe);
      const expected = getComputedStyle(probe).stroke;
      probe.remove();
      return expected;
    });
    await expect(stroke).toHaveCSS("stroke", saving);
    const dash = await comet.evaluate((el) => getComputedStyle(el).strokeDashoffset);
    await expect
      .poll(() => comet.evaluate((el) => getComputedStyle(el).strokeDashoffset))
      .not.toBe(dash);
  } else {
    await expect(stroke).toHaveCSS("stroke", color);
  }
}

/** Record every frame through a real or injected response, so even a short
 * saved/error state cannot disappear before its fade is inspected. */
export async function recordFeedback(popup: Locator) {
  const handle = await layer(popup).evaluateHandle(
    (el, { strokeSlot, outlineSlot }) => {
      const samples: {
        state: string | null;
        opacity: number;
        stroke: string;
        normal: string;
        time: number;
      }[] = [];
      let frame = 0;
      const sample = () => {
        const path = el.querySelector(strokeSlot);
        const normalPath = el.querySelector(outlineSlot);
        if (path && normalPath) {
          const style = getComputedStyle(path);
          samples.push({
            state: el.getAttribute("data-cover-async"),
            opacity: Number(style.opacity) * Number(style.strokeOpacity),
            stroke: style.stroke,
            normal: getComputedStyle(normalPath).stroke,
            time: performance.now(),
          });
        }
        frame = requestAnimationFrame(sample);
      };
      sample();
      return {
        read: () => samples,
        stop: () => {
          cancelAnimationFrame(frame);
        },
      };
    },
    { strokeSlot, outlineSlot },
  );
  return {
    async expectFade(state: "saved" | "error") {
      await expect
        .poll(async () => {
          const samples = await handle.evaluate((h) => h.read());
          const active = samples.filter((s) => s.state === state);
          return {
            entry: active.some(
              (s) => s.opacity > 0.85 && s.stroke !== "none" && s.stroke !== s.normal,
            ),
            middle: active.some((s) => s.opacity > 0.05 && s.opacity < 0.85),
            end:
              active.some((s) => s.opacity <= 0.05) ||
              (active.length > 0 && samples.at(-1)?.state === null),
          };
        })
        .toEqual({ entry: true, middle: true, end: true });
      const samples = await handle.evaluate((h) => h.read());
      const colors = samples.filter((s) => s.state === state).map((s) => s.stroke);
      const expected = await expectedTone(layer(popup).locator(strokeSlot), state);
      expect(colors).toContain(expected);
      const normal = samples.find((s) => s.state === state)?.normal;
      expect(normal).toBeTruthy();
      await expect(layer(popup).locator(outlineSlot)).toHaveCSS("stroke", normal ?? "");
    },
    async dispose() {
      await handle.evaluate((h) => {
        h.stop();
      });
      await handle.dispose();
    },
  };
}

/** Both native paint families must hand off only their feedback paint, not
 * their ordinary fill, border, or focus outline. Exercise live changes and
 * collision using a real, already-rendered app trigger. */
export async function expectCutSaveLifecycle(
  trigger: Locator,
  popupSelector: string,
  mode: SavePaint,
) {
  const page = trigger.page();
  const popup = page.locator(popupSelector);
  const mounted = page.locator(popupSelector.replace("[data-open]", ""));
  const originalState = await trigger.getAttribute("data-async");
  const originalStyle = await trigger.getAttribute("style");
  const restoreStyle = () =>
    trigger.evaluate((el, value) => {
      if (value === null) el.removeAttribute("style");
      else el.setAttribute("style", value);
    }, originalStyle);
  try {
    await injectState(trigger, "idle");
    const closed = await nativePaint(trigger);
    await injectState(trigger, "saving");
    await nativeFeedback(trigger, mode, closed);
    if (mode === "border")
      await expect.poll(async () => (await nativePaint(trigger)).image).toContain("conic-gradient");
    await injectState(trigger, "idle");

    await trigger.click();
    await expect(popup).toHaveAttribute("data-twin", "attached");
    await settledFrames(popup);
    // Hover/open tint transitions belong to the native control, not the
    // save handoff. Measure the settled idle-open paint before injecting it.
    await trigger.evaluate(async (el) => {
      const finite = el
        .getAnimations()
        .filter((animation) => animation.effect?.getTiming().iterations !== Infinity);
      await Promise.allSettled(finite.map((animation) => animation.finished));
    });
    const open = await nativePaint(trigger);
    const normalD = await layer(popup).locator(outlineSlot).getAttribute("d");
    await injectState(trigger, "saving");
    await expectAttachedSave(popup, trigger, "saving");
    expect(await nativePaint(trigger)).toEqual(open);
    await expect(layer(popup).locator(outlineSlot)).toHaveAttribute("d", normalD ?? "");
    for (const [state, freshSaving] of [
      ["saved", false],
      ["error", false], // a different live state must restart the fade
      ["saved", false], // and the reverse transition must restart it too
      ["error", true],
    ] as const) {
      if (freshSaving) {
        await injectState(trigger, "saving");
        await expectAttachedSave(popup, trigger, "saving");
      }
      const trace = await recordFeedback(popup);
      try {
        await injectState(trigger, state);
        await expect(trigger).toHaveAttribute("data-async", state);
        await trace.expectFade(state);
        expect(await nativePaint(trigger)).toEqual(open);
      } finally {
        await trace.dispose();
      }
    }

    // Widen the real anchor beyond the viewport cap, not the decoration.
    // Attachment must respond to actual containment without changing the
    // measured panel on subsequent frames under unchanged input geometry.
    await injectState(trigger, "saving");
    await expectAttachedSave(popup, trigger, "saving");
    const detachedTrigger = await trigger.elementHandle();
    const detachment = await popup.evaluateHandle((el, real) => {
      let first: {
        state: string | null;
        suppressed: boolean;
        layerState: string | null;
        shadow: string;
        image: string;
      } | null = null;
      const observer = new MutationObserver(() => {
        if (el.getAttribute("data-twin") !== "detached") return;
        const s = getComputedStyle(real);
        const paint = el.parentElement?.querySelector('[data-slot="popup-cover-paint"]');
        first = {
          state: real.getAttribute("data-async"),
          suppressed: real.hasAttribute("data-cover-async-attached"),
          layerState: paint?.getAttribute("data-cover-async") ?? null,
          shadow: s.boxShadow,
          image: s.backgroundImage,
        };
        observer.disconnect();
      });
      observer.observe(el, { attributes: true, attributeFilter: ["data-twin"] });
      return {
        read: () => first,
        stop: () => {
          observer.disconnect();
        },
      };
    }, detachedTrigger);
    try {
      await trigger.evaluate((el) => {
        if (!(el instanceof HTMLElement)) throw new Error("Expected HTML trigger");
        el.style.width = `${innerWidth + 96}px`;
        el.style.maxWidth = "none";
        el.style.flexShrink = "0";
      });
      await expect
        .poll(async () => {
          const seen = await detachment.evaluate((e) => e.read());
          return (
            seen && {
              state: seen.state,
              suppressed: seen.suppressed,
              layerState: seen.layerState,
              restored: mode === "outer" ? seen.shadow !== open.shadow : seen.image !== open.image,
            }
          );
        })
        .toEqual({ state: "saving", suppressed: false, layerState: null, restored: true });
    } finally {
      await detachment.evaluate((e) => {
        e.stop();
      });
      await detachment.dispose();
      await detachedTrigger.dispose();
    }
    await expect(popup).toHaveAttribute("data-twin", "detached");
    await settledFrames(popup);
    const detached = await popup.boundingBox();
    const widened = await trigger.boundingBox();
    if (!detached || !widened) throw new Error("Missing collision geometry");
    expect(widened.width).toBeGreaterThan(detached.width);
    await expect(trigger).not.toHaveAttribute("data-cover-async-attached", "");
    await expect(trigger).toHaveAttribute("data-async", "saving");
    await expect(layer(popup)).not.toHaveAttribute("data-cover-async", "saving");
    await nativeFeedback(trigger, mode, open);
    await expect
      .poll(async () => {
        const stable = await popup.evaluate(async (el) => {
          const samples: number[][] = [];
          for (let i = 0; i < 5; i++) {
            await new Promise(requestAnimationFrame);
            const b = el.getBoundingClientRect();
            samples.push([b.x, b.y, b.width, b.height]);
          }
          return samples.every((sample) =>
            sample.every((n, i) => Math.abs(n - (samples[0]?.[i] ?? Infinity)) <= 0.5),
          );
        });
        return stable;
      })
      .toBe(true);
    await restoreStyle();
    await expect(popup).toHaveAttribute("data-twin", "attached");
    // Restore the actual geometry before sampling feedback. Base UI may need
    // a placement pass after the anchor's size stops driving the width cap.
    await expect
      .poll(async () => {
        return popup.evaluate(async (el) => {
          const samples: { rect: number[]; attached: boolean; state: string | null }[] = [];
          for (let i = 0; i < 6; i++) {
            await new Promise(requestAnimationFrame);
            const b = el.getBoundingClientRect();
            const paint = el.parentElement?.querySelector('[data-slot="popup-cover-paint"]');
            samples.push({
              rect: [b.x, b.y, b.width, b.height],
              attached: el.getAttribute("data-twin") === "attached",
              state: paint?.getAttribute("data-cover-async") ?? null,
            });
          }
          return samples.every(
            (sample) =>
              sample.attached &&
              sample.state === "saving" &&
              sample.rect.every((n, i) => Math.abs(n - (samples[0]?.rect[i] ?? Infinity)) <= 0.5),
          );
        });
      })
      .toBe(true);
    await expectAttachedSave(popup, trigger, "saving");
    await expect.poll(() => nativePaint(trigger)).toEqual(open);

    // Reduced motion is a static colored stroke without a comet. Use the
    // keyboard's focus path and verify the visible clone/real focus outline
    // is separate from the save stroke.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const stroke = layer(popup).locator(strokeSlot);
    await expect(stroke).toHaveCSS("stroke", await expectedTone(stroke, "saving"));
    await expect(layer(popup).locator(cometSlot)).toHaveCSS("display", "none");
    await expect(stroke).toHaveCSS("animation-name", "none");
    await page.keyboard.press("ArrowLeft");
    await trigger.focus();
    await expect(trigger).toBeFocused();
    await expect.poll(() => trigger.evaluate((el) => el.matches(":focus-visible"))).toBe(true);
    await trigger.evaluate(async (el) => {
      const finite = el
        .getAnimations()
        .filter((animation) => animation.effect?.getTiming().iterations !== Infinity);
      await Promise.allSettled(finite.map((animation) => animation.finished));
    });
    const focus = await trigger.evaluate((el) => {
      const s = getComputedStyle(el);
      return { color: s.outlineColor, width: s.outlineWidth, style: s.outlineStyle };
    });
    expect(focus.style).toBe("solid");
    expect(parseFloat(focus.width)).toBeGreaterThan(0);
    expect(focus.color).not.toBe(await expectedTone(stroke, "saving"));
    const clone = popup.locator("..").locator('[data-slot="popup-cover-twin"] > *');
    await expect(clone).toHaveCSS("outline-color", focus.color);
    await expect(clone).toHaveCSS("outline-width", focus.width);
    for (const state of ["saved", "error"] as const) {
      await injectState(trigger, state);
      await expect(stroke).toHaveCSS("stroke", await expectedTone(stroke, state));
      await expect(stroke).toHaveCSS("opacity", "1");
      await expect(stroke).toHaveCSS("animation-name", "none");
    }

    // Capture the first committed close, before the exit fade unmounts the
    // ornament. Changing the real attribute then must not restart suppression.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await injectState(trigger, "saving");
    await expectAttachedSave(popup, trigger, "saving");
    const real = await trigger.elementHandle();
    const exit = await popup.locator("..").evaluateHandle((positioner, el) => {
      interface ExitSample {
        mounted: boolean;
        state: string | null;
        suppressed: boolean;
        paint: string;
      }
      let first: ExitSample | null = null;
      let after: ExitSample | null = null;
      const sample = () => {
        const s = getComputedStyle(el);
        return {
          mounted: positioner.isConnected,
          state: el.getAttribute("data-async"),
          suppressed: el.hasAttribute("data-cover-async-attached"),
          paint: s.boxShadow + s.backgroundImage,
        };
      };
      const observer = new MutationObserver(() => {
        if (positioner.hasAttribute("data-open")) return;
        first = sample();
        el.setAttribute("data-async", "error");
        // Give any stale trigger observer its mutation delivery, but sample
        // before the closing animation can unmount the positioner.
        queueMicrotask(() => {
          after = sample();
        });
        observer.disconnect();
      });
      observer.observe(positioner, { attributes: true, attributeFilter: ["data-open"] });
      return {
        read: () => ({ first, after }),
        stop: () => {
          observer.disconnect();
        },
      };
    }, real);
    try {
      await page.keyboard.press("Escape");
      await expect
        .poll(async () => {
          const seen = await exit.evaluate((e) => e.read());
          const summarize = (sample: typeof seen.first) =>
            sample && {
              mounted: sample.mounted,
              state: sample.state,
              suppressed: sample.suppressed,
              restored: sample.paint !== open.shadow + open.image,
            };
          return { first: summarize(seen.first), after: summarize(seen.after) };
        })
        .toEqual({
          first: { mounted: true, state: "saving", suppressed: false, restored: true },
          after: { mounted: true, state: "error", suppressed: false, restored: true },
        });
      await expect(trigger).toHaveAttribute("data-async", "error");
      await expect(mounted).toBeHidden();
      await expect(trigger).toBeFocused();
      await expect(trigger).not.toHaveAttribute("data-cover-async-attached", "");
    } finally {
      await exit.evaluate((e) => {
        e.stop();
      });
      await exit.dispose();
      await real.dispose();
    }
  } finally {
    await restoreStyle();
    await injectState(trigger, originalState);
    await page.emulateMedia({ reducedMotion: "no-preference" });
  }
}
