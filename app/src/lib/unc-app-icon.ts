import { UNC_INTERLOCK_BOX, UNC_INTERLOCK_PATHS } from "@/components/brand-mark";

/**
 * The unc mark as a square Slack app icon, in the two inks the brand already
 * ships (`docs/public/assets/logo.svg` and `logo-dark.svg`).
 *
 * A Slack app manifest CANNOT carry an icon — `display_information` takes a
 * name, description and background colour and nothing else; the icon is a
 * separate upload on the app's Basic Information page. So this produces the
 * file to upload there, and the bind form says where it goes.
 *
 * Two variants because the icon sits on whatever chrome the reader's Slack
 * client paints, and a transparent mark disappears into half of them. Each
 * variant is the mark on its own opaque ground: the dark one's ground is the
 * manifest's own `display_information.background_color`, so the app's brand
 * colour and its icon agree.
 */

export type UncAppIconTheme = "light" | "dark";

export const UNC_APP_ICON_THEMES: readonly UncAppIconTheme[] = ["light", "dark"];

const INK: Record<UncAppIconTheme, { mark: string; ground: string }> = {
  light: { mark: "#1b1f24", ground: "#ffffff" },
  dark: { mark: "#f2f1ec", ground: "#171717" },
};

/** Slack's floor for an app icon is 512x512. */
export const UNC_APP_ICON_SIZE = 512;

/** Share of the square the mark spans. Slack rounds the icon's corners in most
 *  surfaces, so the drawing keeps clear of them. */
const MARK_SPAN = 0.64;

export function uncAppIconFilename(theme: UncAppIconTheme): string {
  return `unc-slack-icon-${theme}.png`;
}

/** Rounded so the same theme always renders the identical string — the data URL
 *  built from it is a `useMemo` key and a cache key for the browser. */
function round(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

export function renderUncAppIconSvg(theme: UncAppIconTheme): string {
  const { mark, ground } = INK[theme];
  const scale = (UNC_APP_ICON_SIZE * MARK_SPAN) / UNC_INTERLOCK_BOX.width;
  const x = (UNC_APP_ICON_SIZE - UNC_INTERLOCK_BOX.width * scale) / 2;
  const y = (UNC_APP_ICON_SIZE - UNC_INTERLOCK_BOX.height * scale) / 2;
  const size = String(UNC_APP_ICON_SIZE);
  const paths = UNC_INTERLOCK_PATHS.map((d) => `<path d="${d}"/>`).join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" ` +
    `viewBox="0 0 ${size} ${size}" role="img" aria-label="unc">` +
    `<rect width="${size}" height="${size}" fill="${ground}"/>` +
    `<g transform="translate(${round(x)} ${round(y)}) scale(${round(scale)})" ` +
    `fill="none" stroke="${mark}" stroke-width="${String(UNC_INTERLOCK_BOX.strokeWidth)}" ` +
    `stroke-linecap="round">${paths}</g>` +
    `</svg>`
  );
}

/** Inline `data:` URL for the SVG — usable as an `<img src>` preview and as the
 *  raster source below. Not `blob:`, which would need revoking. */
export function uncAppIconDataUrl(theme: UncAppIconTheme): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderUncAppIconSvg(theme))}`;
}

/**
 * Rasterize to PNG, because Slack rejects SVG for app icons.
 *
 * Browser-only. A `data:` source does not taint the canvas, so `toBlob` is
 * allowed to read it back — a remote or `blob:` URL would be the thing that
 * breaks this, not the SVG itself.
 */
export async function uncAppIconPngBlob(theme: UncAppIconTheme): Promise<Blob> {
  const image = new Image(UNC_APP_ICON_SIZE, UNC_APP_ICON_SIZE);
  await new Promise<void>((resolve, reject) => {
    image.addEventListener(
      "load",
      () => {
        resolve();
      },
      { once: true },
    );
    image.addEventListener(
      "error",
      () => {
        reject(new Error("icon_render_failed"));
      },
      { once: true },
    );
    image.src = uncAppIconDataUrl(theme);
  });

  const canvas = document.createElement("canvas");
  canvas.width = UNC_APP_ICON_SIZE;
  canvas.height = UNC_APP_ICON_SIZE;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("icon_render_failed");
  context.drawImage(image, 0, 0, UNC_APP_ICON_SIZE, UNC_APP_ICON_SIZE);

  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, "image/png");
  });
  if (!blob) throw new Error("icon_render_failed");
  return blob;
}
