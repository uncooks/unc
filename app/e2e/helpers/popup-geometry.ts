import { expect, type Locator, type TestInfo } from "@playwright/test";
import { cssColorAlpha } from "@/lib/popup-cover";

export async function expectAlignedPopup(
  trigger: Locator,
  popup: Locator,
  align: "start" | "end" | "center",
  wider = false,
) {
  await expect(popup).toHaveAttribute("data-align", align);
  await expect(popup).toHaveAttribute("data-twin", "attached");
  await expect
    .poll(async () => {
      const [a, p] = await Promise.all([trigger.boundingBox(), popup.boundingBox()]);
      if (!a || !p) return Infinity;
      return Math.abs(
        align === "start"
          ? p.x - (a.x - 1)
          : align === "end"
            ? p.x + p.width - (a.x + a.width + 1)
            : p.x + p.width / 2 - (a.x + a.width / 2),
      );
    })
    .toBeLessThanOrEqual(1);
  if (wider) {
    const [a, p] = await Promise.all([trigger.boundingBox(), popup.boundingBox()]);
    if (!a || !p) throw new Error("Missing attached panel geometry");
    expect(p.width - a.width).toBeGreaterThan(3);
  }
}

export async function capturePopupGround(
  popup: Locator,
  ground: "page" | "float" | "content",
  filename: string,
  info: TestInfo,
) {
  const page = popup.page();
  const paint = popup.locator("..").locator('[data-slot="popup-cover-paint"]');
  const surface = paint.locator('[data-slot="popup-cover-surface"]');
  await expect(popup).toHaveAttribute("data-twin", "attached");
  await expect(paint).toHaveAttribute("data-ready", "");
  await paint.evaluate(async (el) => {
    await document.fonts.ready;
    await Promise.allSettled(el.getAnimations().map((animation) => animation.finished));
  });
  const seen = await paint.evaluate((el, ground) => {
    const surface = el.querySelector('[data-slot="popup-cover-surface"]');
    const path = el.querySelector('[data-slot="popup-cover-outline"]');
    const panel = el.parentElement?.querySelector(".cover-popup");
    const shield = el.parentElement?.querySelector('[data-slot="popup-cover-shield"]');
    if (!surface || !path || !panel || !shield) throw new Error("Missing popup paint parts");
    const s = getComputedStyle(surface),
      p = getComputedStyle(panel),
      pstyle = getComputedStyle(el);
    const tokens = (value: string) => value.match(/[a-z]|-?[\d.]+/gi)?.join(" ") ?? "";
    const clipPath = (value: string) => tokens(value.replace(/^path\("|"\)$/g, ""));
    const d = tokens(path.getAttribute("d") ?? "");
    const box = el.getBoundingClientRect();
    const probe = document.createElement("span");
    probe.style.backgroundColor = ground === "content" ? "var(--content)" : "var(--float-bg)";
    el.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return {
      pathShared: clipPath(s.clipPath) === d && clipPath(getComputedStyle(shield).clipPath) === d,
      paintedStroke: getComputedStyle(path).stroke,
      surfaceColor: s.backgroundColor,
      expectedColor: color,
      panelColor: p.backgroundColor,
      panelShadow: p.boxShadow,
      wrapperFilter: pstyle.filter,
      surfaceFilter: s.filter,
      gradientAnchorCorrect:
        Math.abs(parseFloat(pstyle.getPropertyValue("--cover-bx")) + box.x) <= 0.5 &&
        Math.abs(parseFloat(pstyle.getPropertyValue("--cover-by")) + box.y) <= 0.5,
      viewportSizeCorrect:
        Math.abs(
          parseFloat(pstyle.getPropertyValue("--cover-vw")) - document.documentElement.clientWidth,
        ) <= 0.5 &&
        Math.abs(
          parseFloat(pstyle.getPropertyValue("--cover-vh")) - document.documentElement.clientHeight,
        ) <= 0.5,
      rest: pstyle.getPropertyValue("--cover-rest").trim(),
      surfaceToken: pstyle.getPropertyValue("--cover-surface").trim(),
      pageToken: pstyle.getPropertyValue("--grad").trim(),
      backgroundImage: s.backgroundImage,
    };
  }, ground);
  expect(seen.pathShared).toBe(true);
  expect(seen.paintedStroke).not.toBe("none");
  expect(seen.panelColor).toBe("rgba(0, 0, 0, 0)");
  expect(seen.panelShadow).toBe("none");
  expect(seen.wrapperFilter).toContain("drop-shadow(");
  expect(seen.surfaceFilter).toBe("none");
  if (ground === "page") {
    await expect(paint).toHaveAttribute("data-surface", "page");
    expect(cssColorAlpha(seen.rest)).toBeGreaterThan(0);
    expect(cssColorAlpha(seen.rest)).toBeLessThan(1);
    expect(seen.pageToken).not.toBe("");
    expect(seen.surfaceToken).toContain(seen.pageToken);
    expect(seen.gradientAnchorCorrect).toBe(true);
    expect(seen.viewportSizeCorrect).toBe(true);
    expect(seen.backgroundImage).toContain("gradient(");
  } else {
    expect(seen.surfaceColor).toBe(seen.expectedColor);
    if (ground === "float") {
      expect(await paint.evaluate((el) => el.hasAttribute("data-surface"))).toBe(false);
      expect(
        seen.rest === "" || seen.rest === "transparent" || seen.rest === "rgba(0, 0, 0, 0)",
      ).toBe(true);
    }
  }
  const rect = await surface.boundingBox();
  const viewport = page.viewportSize();
  if (!rect || !viewport) throw new Error("Missing paint bounds");
  const margin = 18;
  const x = Math.max(0, Math.floor(rect.x - margin));
  const y = Math.max(0, Math.floor(rect.y - margin));
  const right = Math.min(viewport.width, Math.ceil(rect.x + rect.width + margin));
  const bottom = Math.min(viewport.height, Math.ceil(rect.y + rect.height + margin));
  const path = info.outputPath(filename + ".png");
  await page.screenshot({ path, clip: { x, y, width: right - x, height: bottom - y } });
  await info.attach(filename, { path, contentType: "image/png" });
}
