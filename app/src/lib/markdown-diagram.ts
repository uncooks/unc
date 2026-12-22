/**
 * Client-side diagram rendering for `MarkdownView`.
 *
 * `markdown-render.ts` emits each ` ```mermaid ` fence as `div.md-diagram`
 * wrapping its source as a code block. `renderDiagrams` replaces that code
 * block with an SVG. Mermaid is imported only when a diagram is on screen.
 *
 * Colours are NOT configured here: mermaid bakes theme variables into the
 * SVG, so `milkdown-editor.css` paints the diagram with live design tokens
 * instead and a theme switch needs no re-render. Mermaid only decides layout,
 * which depends on the font, so the font is what it is told.
 *
 * Diagrams render at their natural size (`useMaxWidth: false`); the SVG's
 * natural width goes out as `--md-diagram-w` and the stylesheet scales it by
 * `--md-diagram-scale`, fit to the column.
 */

type Mermaid = (typeof import("mermaid"))["default"];

let mermaidPromise: Promise<Mermaid> | null = null;
let nextId = 0;

const FONT_SIZE = 13;

function loadMermaid(): Promise<Mermaid> {
  // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Load the large browser renderer only when a diagram is present.
  mermaidPromise ??= import("mermaid").then((mod) => {
    const mermaid = mod.default;
    const fontFamily = getComputedStyle(document.documentElement)
      .getPropertyValue("--font-sans")
      .trim();
    const natural = { useMaxWidth: false };
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      // Otherwise a failed render draws mermaid's error diagram into a temp
      // node on <body> and throws without removing it, so every remount of a
      // block with a broken diagram leaks another copy below the app.
      suppressErrorRendering: true,
      theme: "base",
      // The sequence renderer copies the top-level fontFamily/fontSize over its
      // actor/message/note fonts, so these two set all of them.
      fontFamily,
      fontSize: FONT_SIZE,
      themeVariables: { fontFamily, fontSize: `${String(FONT_SIZE)}px` },
      flowchart: { ...natural, curve: "basis", padding: 12 },
      sequence: {
        ...natural,
        mirrorActors: false,
        actorMargin: 40,
        boxMargin: 8,
        messageMargin: 32,
        // Without the mirrored actor row the last message's autonumber circle
        // sits on the bottom edge; `bottomMarginAdj` only applies when
        // mirrored, so the vertical margin makes the room.
        diagramMarginY: 24,
      },
      state: natural,
      class: natural,
      er: natural,
      gantt: natural,
      journey: natural,
      pie: natural,
      mindmap: natural,
      timeline: natural,
      requirement: natural,
      gitGraph: natural,
      quadrantChart: natural,
      xyChart: natural,
      architecture: natural,
      kanban: natural,
      c4: natural,
      sankey: natural,
      packet: natural,
      block: natural,
      radar: natural,
    });
    return mermaid;
  });
  return mermaidPromise;
}

/** Render `source` without placing it: the parsed SVG, or null if it fails. */
export async function renderDiagramDetached(source: string): Promise<SVGSVGElement | null> {
  const mermaid = await loadMermaid();
  try {
    const { svg } = await mermaid.render(`md-diagram-${String(nextId++)}`, source);
    const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
    return root instanceof SVGSVGElement ? root : null;
  } catch {
    return null;
  }
}

export interface DiagramOutcome {
  /** The `.md-diagram` block: the SVG, or its source when it failed. */
  el: HTMLElement;
  /** The mermaid source the block holds. */
  source: string;
  /** The parser's message when the block failed, null once drawn. */
  error: string | null;
}

/**
 * Render every diagram under `root` and report each block, so the caller can
 * attach controls: a zoom control to a drawn one, the message to a failed one
 * (which keeps its source and gets `data-error`). Messages never enter the
 * prose.
 */
export async function renderDiagrams(root: HTMLElement): Promise<DiagramOutcome[]> {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>(".md-diagram"));
  if (blocks.length === 0) return [];
  const outcomes = await Promise.all(
    blocks.map((el) => {
      let outcome = blockOutcomes.get(el);
      if (!outcome) {
        outcome = renderOne(el);
        blockOutcomes.set(el, outcome);
      }
      return outcome;
    }),
  );
  return blocks.map((el, i) => ({
    el,
    source: blockSources.get(el) ?? "",
    error: outcomes[i] ?? null,
  }));
}

/**
 * One render per block, shared by every caller: a StrictMode effect replay or
 * a re-run on the same DOM gets the first attempt's outcome instead of nothing.
 * Resolves to the error message, or null once drawn.
 */
const blockOutcomes = new WeakMap<HTMLElement, Promise<string | null>>();

/** The source each block was drawn from; the drawn block no longer holds it. */
const blockSources = new WeakMap<HTMLElement, string>();

/** The latest draw per block, so a superseded draw does not land late. */
const blockDraws = new WeakMap<HTMLElement, number>();
let nextDraw = 0;

function renderOne(el: HTMLElement): Promise<string | null> {
  // Already drawn, by a module instance that hot reload has since replaced:
  // the code block is gone, so there is no source to render again.
  if (el.dataset.rendered) return Promise.resolve(null);
  return drawDiagram(el, el.querySelector("code")?.textContent ?? "");
}

/**
 * Draw `source` into `el` (a `.md-diagram` block): the SVG inside a
 * `.md-diagram-scroll` wrapper, so controls on the block stay put while it
 * scrolls. A source that fails leaves the block showing it as a code block,
 * with `data-error`. Resolves to the error message, or null once drawn.
 */
export async function drawDiagram(el: HTMLElement, source: string): Promise<string | null> {
  const draw = ++nextDraw;
  blockDraws.set(el, draw);
  blockSources.set(el, source);
  const mermaid = await loadMermaid();
  let outcome: { svg: string } | { error: string };
  try {
    outcome = { svg: (await mermaid.render(`md-diagram-${String(nextId++)}`, source)).svg };
  } catch (error) {
    outcome = { error: error instanceof Error ? error.message : String(error) };
  }
  if (blockDraws.get(el) !== draw) return "error" in outcome ? outcome.error : null;

  if ("error" in outcome) {
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.textContent = source;
    pre.append(code);
    el.replaceChildren(pre);
    el.dataset.error = "true";
    delete el.dataset.rendered;
    return outcome.error;
  }
  const scroller = document.createElement("div");
  scroller.className = "md-diagram-scroll";
  scroller.innerHTML = outcome.svg;
  el.replaceChildren(scroller);
  const svgEl = scroller.querySelector("svg");
  const width = svgEl ? naturalWidth(svgEl) : null;
  if (svgEl) dropForcedPaint(svgEl);
  if (svgEl && width !== null) {
    // A type that ignores `useMaxWidth` caps itself inline; the stylesheet
    // does the fitting.
    svgEl.style.removeProperty("max-width");
    svgEl.style.setProperty("--md-diagram-w", `${String(width)}px`);
  }
  el.dataset.rendered = "true";
  delete el.dataset.error;
  return null;
}

const FORCED_PAINT = ["fill", "stroke", "color", "background-color"] as const;

/**
 * Remove paint a diagram forces inline with `!important` (C4 shapes, a
 * `style` directive), which outranks every stylesheet rule: the stylesheet
 * owns diagram colour.
 */
function dropForcedPaint(svg: SVGSVGElement): void {
  for (const node of svg.querySelectorAll<SVGElement | HTMLElement>("[style]")) {
    for (const prop of FORCED_PAINT) {
      if (node.style.getPropertyPriority(prop) === "important") node.style.removeProperty(prop);
    }
  }
}

/**
 * The SVG's drawn width in px: its `width` attribute, or the viewBox width
 * when the attribute is relative (`100%`, from a type that has no
 * `useMaxWidth` setting).
 */
function naturalWidth(svg: SVGSVGElement): number | null {
  const attr = svg.getAttribute("width") ?? "";
  if (/^[\d.]+(px)?$/.test(attr.trim())) return Number.parseFloat(attr);
  const viewBoxWidth = Number.parseFloat(
    svg
      .getAttribute("viewBox")
      ?.trim()
      .split(/[\s,]+/)[2] ?? "",
  );
  return Number.isFinite(viewBoxWidth) ? viewBoxWidth : null;
}
