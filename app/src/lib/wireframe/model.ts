import type { WireframeStyle, WireframeTheme } from "./appearance";

export const GUTTER = 24;
export const ELEMENT_GAP = 12;
export const SNAP_RANGE = 12;
export const elementTypes = {
  container: "Container",
  h: "Heading",
  p: "Paragraph",
  button: "Button",
  input: "Text input",
  dropdown: "Dropdown",
  image: "Image",
  table: "Table",
  checkbox: "Checkbox",
  radio: "Radio",
  toggle: "Toggle",
  divider: "Divider",
  link: "Link",
  badge: "Badge",
};
export type ElementType = keyof typeof elementTypes;
export interface WireframeElement {
  id: string;
  type: ElementType;
  style?: WireframeStyle;
  columns?: string[];
  rows?: string[][];
  showHeader?: boolean;
  name?: string;
  text?: string;
  placeholder?: string;
  disabled?: boolean;
  checked?: boolean;
  headingLevel?: "h1" | "h2" | "h3";
  tone?: "main" | "secondary";
  variant?:
    | "primary"
    | "secondary"
    | "text"
    | "destructive"
    | "warning"
    | "success"
    | "neutral"
    | "info";
  selectedOption?: string;
  textAlign?: "left" | "center" | "right";
  /** Which side of a checkbox, radio, or toggle its text sits on. */
  labelPosition?: "left" | "right";
  orientation?: "horizontal" | "vertical";
  href?: string;
  parent: string | null;
  x: number;
  y: number;
  w: number;
  h: number;
  pin?: "left" | "right" | "both";
  right?: number;
  pinY?: "top" | "bottom" | "both";
  bottom?: number;
}
export interface WireframeDocument {
  version: 1;
  theme?: WireframeTheme;
  title: string;
  rootId: typeof ROOT_ID;
  elements: WireframeElement[];
}
export const buttonColors = {
  primary: { background: "#404040", color: "#ffffff" },
  secondary: { background: "#ffffff", color: "#404040" },
  text: { background: "transparent", color: "#404040" },
  destructive: { background: "#b91c1c", color: "#ffffff" },
  warning: { background: "#c2410c", color: "#ffffff" },
  success: { background: "#15803d", color: "#ffffff" },
};
export function nudgeElement(elements: WireframeElement[], id: string, dx: number, dy: number) {
  const next = structuredClone(elements);
  if (id === ROOT_ID) return next;
  const n = node(next, id),
    p = position(next, n);
  if (dx) {
    n.x = p.x + dx;
    delete n.pin;
    delete n.right;
  }
  if (dy) {
    n.y = p.y + dy;
    delete n.pinY;
    delete n.bottom;
  }
  return next;
}
export function headingHeight(level: "h1" | "h2" | "h3", text = "") {
  return Math.max(24, Math.ceil({ h1: 25, h2: 20, h3: 16 }[level] * 1.3 * text.split("\n").length));
}
export interface Point {
  x: number;
  y: number;
}
export interface Snap {
  axis: "x" | "y";
  delta: number;
  score: number;
  other: string;
  line: number;
}
export interface Placement {
  elements: WireframeElement[];
  target: string | null;
  matches: Snap[];
  edges: string[];
  preview: WireframeElement;
}
export const ROOT_ID = "form";
export function node(elements: WireframeElement[], id: string): WireframeElement {
  const result = elements.find((n) => n.id === id);
  if (!result) throw new Error(`Missing wireframe element: ${id}`);
  return result;
}
export function children(elements: WireframeElement[], id: string | null) {
  return elements.filter((n) => n.parent === id);
}
export function displayName(n: WireframeElement) {
  if (n.type === "input")
    return [n.text, n.placeholder].find((value) => value?.trim())?.trim() ?? elementTypes.input;
  if (n.type === "dropdown")
    return (
      [dropdownValue(n), n.placeholder].find((value) => value?.trim()) ?? elementTypes.dropdown
    );
  if (n.type === "divider") return elementTypes.divider;
  return n.type === "container" || n.type === "table"
    ? n.name?.trim()
      ? n.name
      : elementTypes[n.type]
    : (n.text
        ?.split("\n")
        .find((t) => t.trim())
        ?.trim() ?? elementTypes[n.type]);
}
export function dropdownOptions(n: WireframeElement) {
  return (n.text ?? "")
    .split("\n")
    .map((t) => t.trim())
    .filter(Boolean);
}
export function dropdownValue(n: WireframeElement) {
  const options = dropdownOptions(n);
  return n.selectedOption === ""
    ? ""
    : n.selectedOption && options.includes(n.selectedOption)
      ? n.selectedOption
      : (options[0] ?? "");
}
export function position(elements: WireframeElement[], n: WireframeElement): Point {
  const parent = n.parent ? node(elements, n.parent) : n;
  return {
    x: n.pin === "right" ? parent.w - (n.right ?? GUTTER) - n.w : n.x,
    y: n.pinY === "bottom" ? parent.h - (n.bottom ?? GUTTER) - n.h : n.y,
  };
}
export function absolute(elements: WireframeElement[], n: WireframeElement): Point {
  const p = position(elements, n);
  if (!n.parent) return p;
  const parent = absolute(elements, node(elements, n.parent));
  return { x: p.x + parent.x, y: p.y + parent.y };
}
export function descendants(elements: WireframeElement[], id: string): string[] {
  return children(elements, id).flatMap((n) => [n.id, ...descendants(elements, n.id)]);
}
// Mutates only a working copy, never a React state snapshot.
export function resizeNode(
  elements: WireframeElement[],
  n: WireframeElement,
  w: number,
  h: number,
) {
  n.w = Math.max(30, Math.round(w));
  n.h = Math.max(24, Math.round(h));
  for (const child of children(elements, n.id)) {
    const width = child.pin === "both" ? n.w - child.x - (child.right ?? GUTTER) : child.w;
    const height = child.pinY === "both" ? n.h - child.y - (child.bottom ?? GUTTER) : child.h;
    resizeNode(elements, child, width, height);
  }
}
export function snapEdge(x: number, w: number, parentW: number) {
  if (w > parentW - 2 * GUTTER) return null;
  const left = Math.abs(x - GUTTER),
    right = Math.abs(parentW - x - w - GUTTER);
  return Math.min(left, right) < 32 ? (left <= right ? "left" : "right") : null;
}
export function elementSnaps(
  elements: WireframeElement[],
  n: WireframeElement,
  target: string,
): Snap[] {
  const a = absolute(elements, n),
    excluded = new Set([n.id, ...descendants(elements, n.id)]),
    matches: Snap[] = [];
  for (const axis of ["x", "y"] as const) {
    const size = axis === "x" ? "w" : "h";
    let best: Snap | undefined;
    for (const other of children(elements, target)) {
      if (excluded.has(other.id)) continue;
      const b = absolute(elements, other);
      const distance = Math.hypot(
        Math.max(0, a.x - b.x - other.w, b.x - a.x - n.w),
        Math.max(0, a.y - b.y - other.h, b.y - a.y - n.h),
      );
      if (distance > 160) continue;
      const overlapX = Math.min(a.x + n.w, b.x + other.w) - Math.max(a.x, b.x),
        overlapY = Math.min(a.y + n.h, b.y + other.h) - Math.max(a.y, b.y);
      let candidates: [number, number, number][];
      if (axis === "y" && overlapX > 0)
        candidates =
          a.y + n.h / 2 < b.y + other.h / 2
            ? [[n.h, 0, -ELEMENT_GAP]]
            : [[0, other.h, ELEMENT_GAP]];
      else if (axis === "x" && overlapY > 0 && overlapX < Math.min(n.w, other.w) / 2)
        candidates =
          a.x + n.w / 2 < b.x + other.w / 2
            ? [[n.w, 0, -ELEMENT_GAP]]
            : [[0, other.w, ELEMENT_GAP]];
      else candidates = [0, 0.5, 1].map((f) => [n[size] * f, other[size] * f, 0]);
      for (const [from, to, gap] of candidates) {
        const line = b[axis] + to + gap,
          delta = line - a[axis] - from,
          score = Math.abs(delta) + distance * 0.08;
        if (Math.abs(delta) <= 20 && (!best || score < best.score))
          best = { axis, delta, score, other: other.id, line };
      }
    }
    if (best) matches.push(best);
  }
  return matches;
}
function depth(elements: WireframeElement[], n: WireframeElement): number {
  return n.parent ? 1 + depth(elements, node(elements, n.parent)) : 0;
}
export function placeElement(
  before: WireframeElement[],
  id: string,
  delta: Point,
  pointer: Point,
  resizing: boolean,
): Placement {
  const elements = structuredClone(before),
    n = node(elements, id),
    start = position(before, node(before, id));
  n.x = start.x;
  n.y = start.y;
  if (!resizing || Math.round(delta.x) !== 0) {
    delete n.pin;
    delete n.right;
  }
  if (!resizing || Math.round(delta.y) !== 0) {
    delete n.pinY;
    delete n.bottom;
  }
  const edges: string[] = [];
  if (resizing) {
    let w = Math.max(30, Math.round(n.w + delta.x)),
      h = Math.max(24, Math.round(n.h + delta.y));
    if (n.parent) {
      const parent = node(elements, n.parent),
        right = parent.w - n.x - GUTTER,
        bottom = parent.h - n.y - GUTTER;
      if (Math.round(delta.x) !== 0 && right >= 30 && Math.abs(w - right) <= SNAP_RANGE) {
        w = right;
        n.pin = "both";
        n.right = GUTTER;
        edges.push("right");
      }
      if (Math.round(delta.y) !== 0 && bottom >= 24 && Math.abs(h - bottom) <= SNAP_RANGE) {
        h = bottom;
        n.pinY = "both";
        n.bottom = GUTTER;
        edges.push("bottom");
      }
    }
    resizeNode(elements, n, w, h);
    return { elements, target: n.parent, matches: [], edges, preview: n };
  }
  n.x += Math.round(delta.x);
  n.y += Math.round(delta.y);
  const excluded = new Set([id, ...descendants(elements, id)]);
  const target =
    elements
      .filter((c) => c.type === "container" && !excluded.has(c.id))
      .filter((c) => {
        const p = absolute(elements, c);
        return (
          pointer.x >= p.x && pointer.x <= p.x + c.w && pointer.y >= p.y && pointer.y <= p.y + c.h
        );
      })
      .sort((a, b) => depth(elements, b) - depth(elements, a))[0] ?? node(elements, ROOT_ID);
  const a = absolute(elements, n),
    p = absolute(elements, target);
  n.parent = target.id;
  n.x = a.x - p.x;
  n.y = a.y - p.y;
  const corner = snapEdge(n.x, n.w, target.w) && snapEdge(n.y, n.h, target.h);
  const matches = corner ? [] : elementSnaps(elements, n, target.id);
  if (!corner) {
    for (const axis of ["x", "y"] as const) {
      const size = axis === "x" ? "w" : "h";
      const delta = (target[size] - n[size]) / 2 - n[axis];
      const existing = matches.findIndex((match) => match.axis === axis);
      if (
        Math.abs(delta) <= SNAP_RANGE &&
        (existing < 0 || Math.abs(delta) < (matches[existing]?.score ?? Infinity))
      ) {
        const center = {
          axis,
          delta,
          score: Math.abs(delta),
          other: target.id,
          line: p[axis] + target[size] / 2,
        };
        if (existing < 0) matches.push(center);
        else matches[existing] = center;
      }
    }
  }
  for (const match of matches) n[match.axis] += match.delta;
  const edge = matches.some((m) => m.axis === "x") ? null : snapEdge(n.x, n.w, target.w);
  const vertical = matches.some((m) => m.axis === "y") ? null : snapEdge(n.y, n.h, target.h);
  if (edge) {
    edges.push(edge);
    if (Math.abs(n.x - GUTTER) < 32 && Math.abs(target.w - n.x - n.w - GUTTER) < 32) {
      n.pin = "both";
      n.x = GUTTER;
      n.right = GUTTER;
      resizeNode(elements, n, target.w - 2 * GUTTER, n.h);
    } else {
      n.pin = edge;
      if (edge === "right") n.right = GUTTER;
      else n.x = GUTTER;
    }
  }
  if (vertical) {
    n.pinY = vertical === "left" ? "top" : "bottom";
    edges.push(n.pinY);
    if (n.pinY === "top") n.y = GUTTER;
    else n.bottom = GUTTER;
  }
  n.x = Math.round(n.x);
  n.y = Math.round(n.y);
  return { elements, target: target.id, matches, edges, preview: n };
}
export function createElement(type: ElementType, parent: string, id: string): WireframeElement {
  const geometry = { id, type, parent, x: GUTTER, y: GUTTER };
  switch (type) {
    case "container":
      return { ...geometry, name: "Container", w: 260, h: 160 };
    case "h":
      return {
        ...geometry,
        text: "New heading",
        headingLevel: "h1",
        textAlign: "left",
        w: 230,
        h: 40,
      };
    case "p":
      return {
        ...geometry,
        text: "Add your text here.",
        tone: "main",
        textAlign: "left",
        w: 250,
        h: 50,
      };
    case "button":
      return {
        ...geometry,
        text: "Button",
        disabled: false,
        variant: "primary",
        textAlign: "center",
        w: 100,
        h: 28,
      };
    case "input":
      return {
        ...geometry,
        text: "",
        placeholder: "Enter text",
        disabled: false,
        textAlign: "left",
        w: 240,
        h: 28,
      };
    case "dropdown":
      return {
        ...geometry,
        text: "Option one\nOption two",
        placeholder: "",
        selectedOption: "",
        disabled: false,
        textAlign: "left",
        w: 240,
        h: 28,
      };
    case "image":
      return { ...geometry, text: "Image", w: 240, h: 160 };
    case "table":
      return {
        ...geometry,
        name: "Table",
        columns: ["Name", "Role"],
        rows: [
          ["Alex Morgan", "Designer"],
          ["Sam Lee", "Engineer"],
        ],
        showHeader: true,
        w: 360,
        h: 132,
      };
    case "checkbox":
      return {
        ...geometry,
        text: "Checkbox",
        checked: false,
        disabled: false,
        labelPosition: "right",
        w: 160,
        h: 24,
      };
    case "radio":
      return {
        ...geometry,
        text: "Radio option",
        checked: false,
        disabled: false,
        labelPosition: "right",
        w: 160,
        h: 24,
      };
    case "toggle":
      return {
        ...geometry,
        text: "Toggle",
        checked: false,
        disabled: false,
        labelPosition: "right",
        w: 180,
        h: 28,
      };
    case "divider":
      return { ...geometry, orientation: "horizontal", w: 240, h: 24 };
    case "link":
      return {
        ...geometry,
        text: "Learn more",
        href: "#",
        disabled: false,
        textAlign: "left",
        w: 120,
        h: 24,
      };
    case "badge":
      return { ...geometry, text: "Badge", variant: "neutral", w: 80, h: 24 };
  }
}
export function createWireframe(): WireframeElement[] {
  return [
    {
      id: ROOT_ID,
      type: "container",
      name: "Untitled wireframe",
      parent: null,
      x: 0,
      y: 0,
      w: 640,
      h: 530,
    },
  ];
}
export function createWireframeDocument(): WireframeDocument {
  return {
    version: 1,
    title: "Untitled wireframe",
    rootId: ROOT_ID,
    elements: createWireframe(),
  };
}
export function duplicateElement(elements: WireframeElement[], id: string) {
  if (id === ROOT_ID) throw new Error("Cannot duplicate the root container");
  const ids = [id, ...descendants(elements, id)];
  const copies = new Map(ids.map((source) => [source, crypto.randomUUID()]));
  const duplicated = ids.map((source) => {
    const original = node(elements, source);
    return {
      ...structuredClone(original),
      id: copies.get(source) ?? source,
      parent: original.parent ? (copies.get(original.parent) ?? original.parent) : null,
    };
  });
  return { elements: [...elements, ...duplicated], id: copies.get(id) ?? id };
}
export function wireframeCopy(
  elements: WireframeElement[],
  theme?: WireframeTheme,
): WireframeDocument {
  return {
    version: 1,
    ...(theme ? { theme: structuredClone(theme) } : {}),
    title: displayName(node(elements, ROOT_ID)),
    rootId: ROOT_ID,
    elements: structuredClone(elements),
  };
}
