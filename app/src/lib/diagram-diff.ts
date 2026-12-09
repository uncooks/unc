/**
 * Marks what changed between two versions of a mermaid diagram, on the drawn
 * SVG of one of them.
 *
 * Elements are keyed by identity mermaid derives from the source, so the
 * same thing in both versions gets the same key:
 * - flowchart and state nodes: the id in `<svg>-flowchart|state-<id>-<n>`;
 * - flowchart edges: `data-id` (`L_<from>_<to>_<n>`);
 * - state edges: their label (mermaid numbers them by position, which shifts);
 * - sequence participants: `data-id`; messages: sender, receiver and text,
 *   counted so a repeated message keeps its own key.
 * An element whose key the other version lacks, or whose text differs there,
 * is marked: `md-diff-mark` on it, a `md-diff-ring` clone behind each node
 * shape, and its own arrowhead marker. The stylesheet draws all three in ink,
 * a channel the status tones (flat fills) never use.
 */

interface Keyed {
  el: Element;
  /** The text the element shows; a change marks it even with the same key. */
  text: string;
}

const NODE_ID_RE = /^(?:flowchart|state)-(.+)-\d+$/;

function textOf(el: Element | null | undefined): string {
  return (el?.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** Every keyed element of a drawn diagram. */
export function diagramElements(svg: SVGSVGElement): Map<string, Keyed> {
  const keyed = new Map<string, Keyed>();
  const prefix = `${svg.id}-`;

  for (const node of svg.querySelectorAll("g.node")) {
    const local = node.id.startsWith(prefix) ? node.id.slice(prefix.length) : node.id;
    const match = NODE_ID_RE.exec(local);
    if (match?.[1]) keyed.set(`node:${match[1]}`, { el: node, text: textOf(node) });
  }

  for (const edge of svg.querySelectorAll('[data-et="edge"]')) {
    const id = edge.getAttribute("data-id") ?? "";
    const label = textOf(svg.querySelector(`g.label[data-id="${CSS.escape(id)}"]`));
    if (id.startsWith("L_")) keyed.set(`edge:${id}`, { el: edge, text: label });
    else if (label) keyed.set(`edge-label:${label}`, { el: edge, text: label });
  }

  for (const actor of svg.querySelectorAll('[data-et="participant"]')) {
    keyed.set(`actor:${actor.getAttribute("data-id") ?? ""}`, { el: actor, text: textOf(actor) });
  }

  const seen = new Map<string, number>();
  for (const message of svg.querySelectorAll('[data-et="message"]')) {
    const prev = message.previousElementSibling;
    const text = prev?.classList.contains("messageText") ? textOf(prev) : "";
    const base = `msg:${message.getAttribute("data-from") ?? ""}>${message.getAttribute("data-to") ?? ""}:${text}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    keyed.set(`${base}#${String(n)}`, { el: message, text });
  }

  return keyed;
}

/** The node's own outline shapes, not its label or decorations. */
function nodeShapes(node: Element): Element[] {
  return Array.from(node.children).filter(
    (child) =>
      ["rect", "polygon", "path", "circle", "ellipse"].includes(child.tagName) &&
      !child.classList.contains("md-diff-ring"),
  );
}

/** Give a marked edge its own arrowhead, so the marker can take the mark too. */
function markArrowheads(svg: SVGSVGElement, edge: Element): void {
  for (const attr of ["marker-end", "marker-start"]) {
    const ref = /^url\(#(.+)\)$/.exec(edge.getAttribute(attr) ?? "")?.[1];
    if (!ref) continue;
    const marker = svg.getElementById(ref);
    if (!marker) continue;
    const id = `${ref}-diff`;
    if (!svg.getElementById(id)) {
      const copy = marker.cloneNode(true) as Element;
      copy.id = id;
      copy.classList.add("md-diff-marker");
      marker.after(copy);
    }
    edge.setAttribute(attr, `url(#${id})`);
  }
}

/**
 * Mark on `svg` everything `other` lacks or shows differently. Returns how
 * many elements were marked.
 */
export function markDiagramDiff(svg: SVGSVGElement, other: SVGSVGElement): number {
  const theirs = diagramElements(other);
  let marked = 0;
  for (const [key, mine] of diagramElements(svg)) {
    const match = theirs.get(key);
    if (match && match.text === mine.text) continue;
    marked += 1;
    mine.el.classList.add("md-diff-mark");
    if (key.startsWith("node:") || key.startsWith("actor:")) {
      const shapes = key.startsWith("actor:")
        ? Array.from(mine.el.querySelectorAll("rect.actor"))
        : nodeShapes(mine.el);
      for (const shape of shapes) {
        const ring = shape.cloneNode(false) as Element;
        ring.classList.add("md-diff-ring");
        ring.removeAttribute("id");
        shape.before(ring);
      }
    } else {
      markArrowheads(svg, mine.el);
      const id = mine.el.getAttribute("data-id");
      if (id && key.startsWith("edge")) {
        svg.querySelector(`g.label[data-id="${CSS.escape(id)}"]`)?.classList.add("md-diff-mark");
      } else if (key.startsWith("msg:")) {
        mine.el.previousElementSibling?.classList.add("md-diff-mark");
      }
    }
  }
  return marked;
}
