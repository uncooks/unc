import { describe, expect, it } from "vitest";
import { UNC_INTERLOCK_BOX, UNC_INTERLOCK_PATHS } from "@/components/brand-mark";
import { createPlaceholderSlackManifest } from "@/lib/slack-manifest";
import {
  UNC_APP_ICON_SIZE,
  renderUncAppIconSvg,
  uncAppIconDataUrl,
  uncAppIconFilename,
  type UncAppIconTheme,
} from "@/lib/unc-app-icon";

const UNC_APP_ICON_THEMES: readonly UncAppIconTheme[] = ["light", "dark"];

describe("unc Slack app icon", () => {
  it("draws the shipped mark on an opaque square at Slack's minimum size", () => {
    for (const theme of UNC_APP_ICON_THEMES) {
      const svg = renderUncAppIconSvg(theme);
      // Square and 512: Slack rejects anything smaller, and a non-square icon
      // is letterboxed rather than scaled.
      expect(svg).toContain(`width="512" height="512"`);
      expect(svg).toContain(`viewBox="0 0 512 512"`);
      // Opaque ground. A transparent mark vanishes into half the Slack
      // surfaces that paint their own chrome behind it.
      expect(svg).toContain(`<rect width="512" height="512" fill="#`);
      expect(UNC_APP_ICON_SIZE).toBe(512);
      // The geometry is the brand mark's, not a second copy of it.
      for (const d of UNC_INTERLOCK_PATHS) expect(svg).toContain(d);
      expect(svg).toContain(`stroke-width="${String(UNC_INTERLOCK_BOX.strokeWidth)}"`);
    }
  });

  it("gives each theme its own ink, ground, filename and deterministic output", () => {
    const light = renderUncAppIconSvg("light");
    const dark = renderUncAppIconSvg("dark");
    expect(light).not.toBe(dark);
    expect(light).toContain("#ffffff");
    expect(light).toContain("#1b1f24");
    expect(dark).toContain("#f2f1ec");
    expect(uncAppIconFilename("light")).toBe("unc-slack-icon-light.png");
    expect(uncAppIconFilename("dark")).toBe("unc-slack-icon-dark.png");
    // Same input, same bytes: the data URL is a memo key and a browser cache key.
    expect(renderUncAppIconSvg("dark")).toBe(dark);
    expect(uncAppIconDataUrl("dark")).toBe(uncAppIconDataUrl("dark"));
    expect(uncAppIconDataUrl("dark").startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
  });

  it("shares its dark ground with the manifest's brand colour", () => {
    // The manifest cannot carry an icon at all — this is the one field where
    // the app's colour is declared, so the dark icon has to agree with it or
    // Slack paints two different backgrounds either side of the same app.
    const manifest = createPlaceholderSlackManifest();
    expect(renderUncAppIconSvg("dark")).toContain(
      `fill="${manifest.display_information.background_color}"`,
    );
    expect(JSON.stringify(manifest)).not.toContain("icon");
  });
});
