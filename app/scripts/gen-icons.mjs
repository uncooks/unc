// gen-icons.mjs — regenerate the favicon / PWA / apple-touch rasters from the
// brand SVG.
//
// Run whenever `src/app/icon.svg` or `public/logo.svg` changes:
//   pnpm gen:icons
//
// Why this exists:
//   The icons must be rasterized crisply (no upscaling blur) AND faithfully.
//   ImageMagick 6.x's built-in SVG renderer is unreliable on the mark's ~100
//   abutting low-poly facets (it seams them). So we rasterize the SVG with
//   Chromium (via the Playwright browser already used for e2e), which renders
//   SVG exactly like the browsers that display these icons, then use
//   ImageMagick only for pixel-level trim / resize / compositing (no SVG
//   involved, so no artifact).
//
// Dependencies (dev-only): Playwright Chromium (`pnpm exec playwright install
// chromium`) and ImageMagick (`magick`).
//
// Sources & composition (`content` = longest edge of the trimmed mark):
//   src/app/icon.svg     -> favicon.ico            16/32/48, transparent, content 75%
//   public/icon-mark.svg -> apple-icon.png         180, content 112 (~62%), ink
//   public/icon-mark.svg -> icon-192.png           192, content 119 (~62%), ink
//   public/icon-mark.svg -> icon-512.png           512, content 317 (~62%), ink
//   public/icon-mark.svg -> icon-maskable-512.png  512, content 266 (~52%), ink
//
// `icon.svg` is the tab icon, full bleed. favicon.ico trims it and pads it back
// to 75% for search results (see composeIco).
//
// Two sources: `icon.svg` is bare and theme-aware for the tab strip, which
// supplies its own background; the installed-app icons are masked onto
// arbitrary wallpaper, so they need an opaque ink tile with the mark knocked
// out in white (`icon-mark.svg`).
//
// The maskable variant stays inside the spec's safe zone: a square inscribed in
// the guaranteed-visible circle (80% of the canvas) is 80%/√2 ≈ 57% wide.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "gen-icons-"));

// Rasterize an SVG file to a transparent PNG `renderPx` wide using Chromium.
async function renderSvg(browser, svgRelPath, renderPx, outPng) {
  const svg = readFileSync(join(appDir, svgRelPath), "utf8");
  const html = `<!doctype html><meta charset="utf8"><style>*{margin:0;padding:0}svg{width:${renderPx}px;height:${renderPx}px;display:block}</style>${svg}`;
  const page = await browser.newPage({
    viewport: { width: renderPx, height: renderPx },
    deviceScaleFactor: 1,
  });
  await page.setContent(html);
  await page.locator("svg").screenshot({ path: outPng, omitBackground: true });
  await page.close();
}

// Trim the transparent mark, scale it so its longest edge == `content`, then
// center it on a `canvas`x`canvas` PNG over `background` ("none" keeps alpha).
function compose(glyphPng, { content, canvas, background }, outAbsPath) {
  const opaque = background !== "none";
  execFileSync("magick", [
    glyphPng,
    "-trim",
    "+repage",
    "-resize",
    `${content}x${content}`,
    "-background",
    background,
    "-gravity",
    "center",
    "-extent",
    `${canvas}x${canvas}`,
    ...(opaque ? ["-flatten"] : ["-alpha", "on"]),
    "-strip",
    "-depth",
    "8",
    "-define",
    `png:color-type=${opaque ? 2 : 6}`,
    `PNG${opaque ? 24 : 32}:${outAbsPath}`,
  ]);
}

// Multi-resolution .ico on a transparent square, mark at 75% of the canvas.
// This is the raster Google Search picks up. It crops favicons to the
// inscribed circle, so a full-bleed mark loses its corners there. Browser tabs
// render the full-bleed icon.svg instead.
function composeIco(glyphPng, outAbsPath) {
  const square = join(tmp, "favicon-square.png");
  compose(glyphPng, { content: 192, canvas: 256, background: "none" }, square);
  execFileSync("magick", [square, "-define", "icon:auto-resize=48,32,16", outAbsPath]);
}

// The tile behind every opaque icon: `--t1` from globals.css.
const INK = "#1b1f24";

const targets = [
  { svg: "src/app/icon.svg", ico: true, out: "src/app/favicon.ico" },
  {
    svg: "public/icon-mark.svg",
    content: 112,
    canvas: 180,
    background: INK,
    out: "src/app/apple-icon.png",
  },
  {
    svg: "public/icon-mark.svg",
    content: 119,
    canvas: 192,
    background: INK,
    out: "public/icon-192.png",
  },
  {
    svg: "public/icon-mark.svg",
    content: 317,
    canvas: 512,
    background: INK,
    out: "public/icon-512.png",
  },
  {
    svg: "public/icon-mark.svg",
    content: 266,
    canvas: 512,
    background: INK,
    out: "public/icon-maskable-512.png",
  },
];

const browser = await chromium.launch();
try {
  // Render each distinct source once at high resolution, then compose targets.
  const glyphs = new Map();
  for (const svg of new Set(targets.map((t) => t.svg))) {
    const glyph = join(tmp, svg.replaceAll("/", "_") + ".png");
    await renderSvg(browser, svg, 1600, glyph);
    glyphs.set(svg, glyph);
  }
  for (const t of targets) {
    const out = join(appDir, t.out);
    if (t.ico) composeIco(glyphs.get(t.svg), out);
    else compose(glyphs.get(t.svg), t, out);
    console.log(`wrote ${t.out}`);
  }
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}
