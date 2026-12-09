/**
 * DOM helpers for cover popups: a menu, select, combobox or popover that opens
 * over its own trigger and redraws that trigger (the "twin") where it stood.
 * See `components/ui/popup-cover.tsx` for the React side.
 */

/** Shortest item row a cover popup takes from its trigger. */
const COVER_ROW = 26;

/** Tallest item row a cover popup takes from its trigger. */
const COVER_ROW_MAX = 32;

/** `box` grown by `pad` on every side. */
function growRect(box: LocalRect, pad: number): LocalRect {
  return {
    x: box.x - pad,
    y: box.y - pad,
    width: box.width + 2 * pad,
    height: box.height + 2 * pad,
  };
}

/** Item row height: the trigger's own, clamped to the menu's row range. */
export function coverRow(height: number): number {
  return Math.min(COVER_ROW_MAX, Math.max(COVER_ROW, height));
}

/** Alpha of a computed CSS colour (`transparent`, `rgb[a]()`, `color()`, `oklab()` …). */
export function cssColorAlpha(value: string): number {
  const v = value.trim();
  if (v === "" || v === "transparent") return 0;
  const slash = /\/\s*([\d.]+)(%?)\s*\)$/.exec(v);
  if (slash) return Number(slash[1]) / (slash[2] === "%" ? 100 : 1);
  const rgba = /^rgba\((?:[^,]+,){3}\s*([\d.]+)(%?)\s*\)$/.exec(v);
  if (rgba) return Number(rgba[1]) / (rgba[2] === "%" ? 100 : 1);
  return 1;
}

/** What a trigger is painted over: translucent ancestor fills (nearest first)
 * over an opaque color, a painted popup's ground, or the page ground. */
interface TriggerSurface {
  layers: string[];
  base: { kind: "page" } | { kind: "color"; value: string } | PopupGround;
}

interface PopupGround {
  kind: "popup";
  value: string;
  page: boolean;
}

/** Alpha at or above which a fill hides what is under it. */
const OPAQUE = 0.999;

/** The logical Popup advertises its actual background recipe even when its
 * cut surface is painted by a separate sibling in the Positioner. */
function popupGround(node: Element): PopupGround | null {
  if (!node.matches(".cover-popup[data-ground]")) return null;
  const value = getComputedStyle(node).getPropertyValue("--cover-painted-ground").trim();
  return value
    ? { kind: "popup", value, page: node.getAttribute("data-surface") === "page" }
    : null;
}

/** Walk to the nearest opaque fill or popup paint boundary, collecting real
 * intervening translucent fills. Beyond those, the page ground is aligned
 * to the viewport. */
function triggerSurface(trigger: Element): TriggerSurface {
  const layers: string[] = [];
  for (let node = trigger.parentElement; node; node = node.parentElement) {
    if (node === document.body || node === document.documentElement) {
      return { layers, base: { kind: "page" } };
    }
    const ground = popupGround(node);
    if (ground) return { layers, base: ground };
    const color = getComputedStyle(node).backgroundColor;
    const alpha = cssColorAlpha(color);
    if (alpha >= OPAQUE) return { layers, base: { kind: "color", value: color } };
    if (alpha > 0) layers.push(color);
  }
  return { layers, base: { kind: "page" } };
}

/** CSS background-image list for translucent surface layers, nearest first. */
function surfaceLayers(layers: readonly string[]): string {
  return layers.map((color) => `linear-gradient(${color}, ${color})`).join(", ");
}

interface CoverGroundPaint {
  rest: string | null;
  surface: string | null;
  page: boolean;
}

/** Resolve the trigger-ground popup's own resting fill and underlying
 * paint. Transparent nested controls share their enclosing popup's ground,
 * without picking up a transient hover tint on an intervening row.
 * Transparent standalone controls wear the floating ground. */
export function resolveCoverGround(background: string, trigger: Element): CoverGroundPaint {
  const alpha = cssColorAlpha(background);
  if (alpha >= OPAQUE) return { rest: "transparent", surface: background, page: false };
  if (alpha === 0) {
    for (let node = trigger.parentElement; node; node = node.parentElement) {
      const ground = popupGround(node);
      if (ground) return { rest: "transparent", surface: ground.value, page: ground.page };
    }
    return { rest: null, surface: null, page: false };
  }
  const { layers, base } = triggerSurface(trigger);
  const tint = surfaceLayers(layers);
  const value = base.kind === "page" ? "var(--grad)" : base.value;
  return {
    rest: background,
    surface: tint ? `${tint}, ${value}` : value,
    page: base.kind === "page" || (base.kind === "popup" && base.page),
  };
}

const ROOT_ATTRS = [
  "tabindex",
  "title",
  "type",
  "href",
  "disabled",
  "autofocus",
  "data-popup-open",
  "data-pressed",
  "data-highlighted",
  "data-focus-visible",
];

/** Inherited properties the clone takes from the trigger's parent, so it sets
 *  type exactly as the trigger does in place. */
export const INHERITED_PROPS = [
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "letter-spacing",
  "text-transform",
  "white-space",
  "direction",
  "font-variant-numeric",
  "font-feature-settings",
] as const;

/** What marks a trigger open or focused. */
const OPEN_ATTRS = ["aria-expanded", "data-popup-open", "data-highlighted", "data-focus-visible"];

/**
 * Drops what marks a trigger that is one segment of a joined control open or
 * focused. Its selection (`aria-pressed`, `data-pressed`) is part of how the
 * control looks, so it stays: a segmented track keeps its selected thumb.
 */
export function closedSegment(el: Element): void {
  for (const attr of OPEN_ATTRS) el.removeAttribute(attr);
}

/** Drops what marks a cloned trigger open, pressed or focused, and its ARIA. */
function restTwin(el: Element): void {
  for (const attr of Array.from(el.attributes)) {
    if (attr.name.startsWith("aria-")) el.removeAttribute(attr.name);
  }
  for (const attr of ROOT_ATTRS) el.removeAttribute(attr);
}

/** Where `node` sits under `root`, as element-child indices from the root. */
function childPath(root: Element, node: Element): number[] | null {
  const path: number[] = [];
  let el = node;
  while (el !== root) {
    const parent = el.parentElement;
    if (!parent) return null;
    path.unshift(Array.from(parent.children).indexOf(el));
    el = parent;
  }
  return path;
}

/** The copy of `node` inside `clone`, a deep clone of `root`. */
export function cloneCounterpart(
  root: Element,
  node: Element,
  clone: HTMLElement,
): HTMLElement | null {
  const path = childPath(root, node);
  if (!path) return null;
  let el: Element | undefined = clone;
  for (const index of path) el = el?.children[index];
  return (el as HTMLElement | undefined) ?? null;
}

/**
 * A static copy of the trigger (or the joined control around it) for the twin
 * slot: no ids, test ids, names or ARIA, nothing that marks it open, pressed or
 * focused, and laid out to fill the slot exactly.
 */
export function cloneTwin(trigger: Element): HTMLElement {
  const clone = trigger.cloneNode(true) as HTMLElement;
  for (const el of [clone, ...Array.from(clone.querySelectorAll<HTMLElement>("*"))]) {
    el.removeAttribute("id");
    el.removeAttribute("data-testid");
    el.removeAttribute("name");
    el.removeAttribute("for");
    el.removeAttribute("data-async");
    el.removeAttribute("data-cover-async-attached");
  }
  restTwin(clone);
  Object.assign(clone.style, {
    margin: "0",
    position: "relative",
    inset: "auto",
    transform: "none",
    translate: "none",
    opacity: "1",
    visibility: "visible",
    width: "100%",
    height: "100%",
    minWidth: "0",
    maxWidth: "none",
    flex: "none",
    transition: "none",
    animation: "none",
    outline: "none",
  } satisfies Partial<CSSStyleDeclaration>);
  return clone;
}

/** The clone's resting paint, read before `bareTwin` strips it. */
export interface RestPaint {
  background: string;
  border: string | null;
}

export function readRest(clone: Element): RestPaint {
  const style = getComputedStyle(clone);
  const borderWidth = parseFloat(style.borderTopWidth) || 0;
  const border =
    borderWidth > 0 && cssColorAlpha(style.borderTopColor) > 0 ? style.borderTopColor : null;
  return {
    background: style.backgroundColor,
    border,
  };
}

/** Draws the clone without its own fill, edge or shadow: the popup wears them. */
export function bareTwin(clone: HTMLElement): void {
  clone.style.background = "transparent";
  clone.style.borderColor = "transparent";
  clone.style.boxShadow = "none";
}

export interface LocalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** `rect` in the coordinates of `origin`'s top-left corner. */
export function localRect(rect: DOMRectReadOnly, origin: DOMRectReadOnly): LocalRect {
  return {
    x: rect.left - origin.left,
    y: rect.top - origin.top,
    width: rect.width,
    height: rect.height,
  };
}

const TOLERANCE = 0.5;

/** A measured cut outline, in coordinates local to its union bounds. */
export interface CutOutline {
  attached: boolean;
  bounds: LocalRect;
  d: string;
  /** Same outline with an even-odd hole over the native trigger while attached. */
  shieldPath: string;
}

interface CutOutlineInput {
  panel: LocalRect;
  trigger: LocalRect;
  side: string | null;
  tabRadius: number;
}

/** Measured cut-over: the panel attaches at the trigger's far edge, not over
 * the trigger. The path coordinates are stroke centres; its 1px stroke can
 * extend half a pixel outside the measured envelope. */
export function buildCutOutline({ panel, trigger, side, tabRadius }: CutOutlineInput): CutOutline {
  const up = side === "top";
  const gap = up ? trigger.y - panel.y - panel.height : panel.y - trigger.y - trigger.height;
  const attached =
    (up || side === "bottom") &&
    Math.abs(gap) <= TOLERANCE &&
    trigger.x >= panel.x - TOLERANCE &&
    trigger.x + trigger.width <= panel.x + panel.width + TOLERANCE;
  const tab = growRect(trigger, 1);
  // A subpixel overhang is flush in paint only. This also handles a tab
  // projecting fractionally beyond the panel after collision rounding.
  const pl = attached && tab.x - panel.x < 1 ? tab.x : panel.x;
  const pr =
    attached && panel.x + panel.width - tab.x - tab.width < 1
      ? tab.x + tab.width
      : panel.x + panel.width;
  const bounds = {
    x: pl,
    y: attached ? Math.min(panel.y, tab.y) : panel.y,
    width: Math.max(0, pr - pl),
    height: attached
      ? Math.max(panel.y + panel.height, tab.y + tab.height) - Math.min(panel.y, tab.y)
      : panel.height,
  };
  const num = (n: number) => Math.round(n * 100) / 100;
  // Build downwards, then reflect the coordinates and arc sweep for top.
  const y = (n: number) => num(up ? bounds.height - n : n);
  const path: string[] = [];
  const move = (x: number, v: number) => path.push(`M ${num(x)} ${y(v)}`);
  const h = (x: number) => path.push(`H ${num(x)}`);
  const v = (n: number) => path.push(`V ${y(n)}`);
  const arc = (r: number, x: number, z: number, concave = false) => {
    if (r <= 0) {
      path.push(`L ${num(x)} ${y(z)}`);
      return;
    }
    path.push(`A ${num(r)} ${num(r)} 0 0 ${up === concave ? 1 : 0} ${num(x)} ${y(z)}`);
  };
  const w = bounds.width;
  const bottom = bounds.height;
  if (attached) {
    const tl = tab.x - pl;
    const tr = tl + tab.width;
    const seam = up ? bounds.y + bounds.height - panel.y - panel.height : panel.y - bounds.y;
    const span = Math.max(0, seam);
    const r = Math.max(0, Math.min(tabRadius, tab.width / 2, tab.height / 2, span));
    const panelH = bottom - seam;
    const remote = Math.max(0, Math.min(10, w / 2, panelH / 2));
    const shoulder = (overhang: number) => {
      if (overhang < 1) return { f: 0, c: 0, flush: true };
      const f = Math.max(0, Math.min(r, overhang / 2, tab.height - r, span - r));
      const c = Math.max(0, Math.min(10, overhang - f, panelH - remote));
      return { f, c, flush: false };
    };
    const left = shoulder(tl);
    const right = shoulder(w - tr);
    move(tl, r);
    arc(r, tl + r, 0);
    h(tr - r);
    arc(r, tr, r);
    if (!right.flush) {
      v(seam - right.f);
      arc(right.f, tr + right.f, seam, true);
      h(w - right.c);
      arc(right.c, w, seam + right.c);
    }
    v(bottom - remote);
    arc(remote, w - remote, bottom);
    h(remote);
    arc(remote, 0, bottom - remote);
    if (!left.flush) {
      v(seam + left.c);
      arc(left.c, left.c, seam);
      h(tl - left.f);
      arc(left.f, tl, seam - left.f, true);
    }
  } else {
    const r = Math.max(0, Math.min(10, w / 2, bottom / 2));
    move(0, r);
    arc(r, r, 0);
    h(w - r);
    arc(r, w, r);
    v(bottom - r);
    arc(r, w - r, bottom);
    h(r);
    arc(r, 0, bottom - r);
  }
  path.push("Z");
  const d = path.join(" ");
  const l = num(trigger.x - bounds.x);
  const t = num(trigger.y - bounds.y);
  const right = num(trigger.x + trigger.width - bounds.x);
  const b = num(trigger.y + trigger.height - bounds.y);
  const shieldPath = attached ? `${d} M ${l} ${t} H ${right} V ${b} H ${l} Z` : d;
  return { attached, bounds, d, shieldPath };
}

/** One computed corner radius (CSS can use percentages or elliptical radii). */
function cornerRadius(el: Element, side: string | null, corner: "left" | "right"): number {
  const style = getComputedStyle(el);
  const { width, height } = el.getBoundingClientRect();
  const length = (value: string, dimension: number) =>
    value.endsWith("%") ? (parseFloat(value) * dimension) / 100 : parseFloat(value) || 0;
  const value =
    corner === "left"
      ? side === "top"
        ? style.borderBottomLeftRadius
        : style.borderTopLeftRadius
      : side === "top"
        ? style.borderBottomRightRadius
        : style.borderTopRightRadius;
  const [x = "0", y = x] = value.split(/\s+/);
  return Math.min(length(x, width), length(y, height));
}

/** Computed free-side radius: the corners facing away from the panel. */
export function triggerTabRadius(trigger: Element, side: string | null): number {
  return Math.min(cornerRadius(trigger, side, "left"), cornerRadius(trigger, side, "right"));
}

/**
 * Free-side radius of a joined control the popup anchors to. A track that is
 * rounded itself (a toggle group) gives its own; a bare group of buttons gives
 * its end segments' outer corners. Only laid-out, in-flow segments count, so
 * the focus guards Base UI inserts beside an open trigger never pose as the
 * last segment.
 */
export function anchorTabRadius(anchor: Element, side: string | null): number {
  const own = triggerTabRadius(anchor, side);
  if (own > 0) return own;
  const box = anchor.getBoundingClientRect();
  let left: Element | null = null;
  let right: Element | null = null;
  for (const child of Array.from(anchor.children)) {
    if (child.matches("[data-base-ui-focus-guard]")) continue;
    const position = getComputedStyle(child).position;
    if (position === "fixed" || position === "absolute") continue;
    const rect = child.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    if (!left && Math.abs(rect.left - box.left) <= TOLERANCE) left = child;
    if (Math.abs(rect.right - box.right) <= TOLERANCE) right = child;
  }
  if (!left || !right) return 0;
  return Math.min(cornerRadius(left, side, "left"), cornerRadius(right, side, "right"));
}
