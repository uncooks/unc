import { afterEach, describe, expect, test, vi } from "vitest";
import {
  anchorTabRadius,
  buildCutOutline,
  coverRow,
  resolveCoverGround,
  type LocalRect,
} from "@/lib/popup-cover";

const rect = (x: number, y: number, width: number, height: number): LocalRect => ({
  x,
  y,
  width,
  height,
});

type Point = [number, number];
interface Arc {
  start: Point;
  end: Point;
  radii: Point;
  sweep: number;
}

/** Read the absolute outline's endpoints and arc parameters, independent of
 * whether straight edges use H/V or L commands. */
function readOutline(d: string) {
  const tokens = d.match(/[a-z]|-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/gi) ?? [];
  const points: Point[] = [];
  const arcs: Arc[] = [];
  const lines: { start: Point; end: Point }[] = [];
  let point: Point = [0, 0];
  let start: Point = [0, 0];
  let i = 0;
  function num() {
    const value = Number(tokens[i++]);
    expect(Number.isFinite(value), d).toBe(true);
    return value;
  }
  function pair(): Point {
    return [num(), num()];
  }
  function line(end: Point) {
    lines.push({ start: point, end });
    points.push(end);
    point = end;
  }
  while (i < tokens.length) {
    const command = tokens[i++];
    switch (command) {
      case "M":
        point = start = pair();
        points.push(point);
        break;
      case "L":
        line(pair());
        break;
      case "H":
        line([num(), point[1]]);
        break;
      case "V":
        line([point[0], num()]);
        break;
      case "A": {
        const radii = pair();
        expect(num(), "rotation").toBe(0);
        expect(num(), "large arc flag").toBe(0);
        const sweep = num();
        expect([0, 1]).toContain(sweep);
        expect(Math.min(...radii)).toBeGreaterThanOrEqual(0);
        const end = pair();
        arcs.push({ start: point, end, radii, sweep });
        points.push(end);
        point = end;
        break;
      }
      case "Z":
      case "z":
        line(start);
        break;
      default:
        throw new Error(`Unexpected outline command ${command}: ${d}`);
    }
  }
  expect(points.length).toBeGreaterThan(3);
  return { points, arcs, lines };
}

function concaveArcs(d: string, side: "top" | "bottom" = "bottom") {
  return readOutline(d).arcs.filter(({ sweep }) => sweep === (side === "bottom" ? 0 : 1));
}

function radii(d: string) {
  return readOutline(d)
    .arcs.map(({ radii: [r] }) => r)
    .sort((a, b) => a - b);
}

const trigger = rect(41, 20, 36, 28);
const outline = (panel: LocalRect, side = "bottom", tabRadius = 8, t = trigger) =>
  buildCutOutline({ panel, trigger: t, side, tabRadius });

describe("cut outline", () => {
  test("equal tab and panel widths form one box, with a grown tab and no seam corners", () => {
    const result = outline(rect(40, 48, 38, 80));
    expect(result.attached).toBe(true);
    expect(result.bounds).toEqual(rect(40, 19, 38, 109));
    expect(concaveArcs(result.d)).toEqual([]);
    expect(radii(result.d)).toEqual([8, 8, 10, 10]);
    const { points } = readOutline(result.d);
    expect(points).toEqual(
      expect.arrayContaining([
        [0, 8],
        [8, 0],
        [30, 0],
        [38, 8],
        [38, 99],
        [28, 109],
        [10, 109],
        [0, 99],
      ]),
    );
    // The outer path is the same for stroke/paint/shield, but the shield
    // adds a hole at the actual trigger, not the grown tab.
    expect(result.shieldPath.startsWith(result.d)).toBe(true);
    const hole = readOutline(result.shieldPath.slice(result.d.length));
    expect(hole.points).toEqual(
      expect.arrayContaining([
        [1, 1],
        [37, 1],
        [37, 29],
        [1, 29],
      ]),
    );
    expect(hole.arcs).toEqual([]);
  });

  test("start and end have a single fillet at the overhanging edge", () => {
    const start = outline(rect(40, 48, 100, 80));
    expect(start.attached).toBe(true);
    expect(start.bounds).toEqual(rect(40, 19, 100, 109));
    expect(concaveArcs(start.d)).toEqual([
      { start: [38, 21], end: [46, 29], radii: [8, 8], sweep: 0 },
    ]);
    expect(radii(start.d)).toEqual([8, 8, 8, 10, 10, 10]);

    const end = outline(rect(0, 48, 78, 80));
    expect(end.attached).toBe(true);
    expect(concaveArcs(end.d)).toEqual([
      { start: [32, 29], end: [40, 21], radii: [8, 8], sweep: 0 },
    ]);
    expect(radii(end.d)).toEqual([8, 8, 8, 10, 10, 10]);
  });

  test("unequal measured overhangs produce two fillets and share small corner room", () => {
    // Four pixels to the left, 30 to the right. The narrow side gets
    // a 2px fillet and 2px panel corner instead of an 8px/10px collision.
    const result = outline(rect(36, 48, 72, 80));
    expect(result.attached).toBe(true);
    expect(concaveArcs(result.d)).toEqual([
      { start: [42, 21], end: [50, 29], radii: [8, 8], sweep: 0 },
      { start: [2, 29], end: [4, 27], radii: [2, 2], sweep: 0 },
    ]);
    expect(radii(result.d)).toEqual([2, 2, 8, 8, 8, 10, 10, 10]);
  });

  test.each([0, 0.99, 1, 4])("overhang of %spx switches at one pixel", (overhang) => {
    const result = outline(rect(40, 48, 38 + overhang, 80));
    expect(result.attached).toBe(true);
    const fillets = concaveArcs(result.d);
    if (overhang < 1) {
      expect(fillets).toEqual([]);
      expect(radii(result.d)).toEqual([8, 8, 10, 10]);
    } else {
      expect(fillets).toHaveLength(1);
      expect(fillets[0]?.radii).toEqual([overhang / 2, overhang / 2]);
      expect(radii(result.d).slice(0, 2)).toEqual([overhang / 2, overhang / 2]);
    }
  });

  test.each([0, -0.5])("clamps free-side radius and fillet to seam at gap %s", (gap) => {
    const t = rect(41, 20, 36, 20);
    const down = outline(rect(0, 40 + gap, 120, 50), "bottom", 40, t);
    expect(down.attached).toBe(true);
    const seam = 21 + gap;
    const f = 10 + gap;
    // The fillet cannot start higher than the end of the free-side arc,
    // even with enough horizontal room for a larger radius.
    expect(concaveArcs(down.d)).toEqual([
      { start: [78, 11], end: [78 + f, seam], radii: [f, f], sweep: 0 },
      { start: [40 - f, seam], end: [40, 11], radii: [f, f], sweep: 0 },
    ]);
    expect(radii(down.d)).toContain(11);
    const up = outline(rect(0, 20 - gap - 50, 120, 50), "top", 40, t);
    expect(up.attached).toBe(true);
    expect(concaveArcs(up.d, "top").map(({ radii: [r] }) => r)).toEqual([f, f]);
    const mirror = ([x, y]: Point): Point => [x, down.bounds.height - y];
    const a = readOutline(down.d);
    const b = readOutline(up.d);
    for (const path of [a, b]) {
      for (const { start, end } of path.lines) {
        expect(start[0] === end[0] || start[1] === end[1]).toBe(true);
      }
    }
    expect(b.arcs).toEqual(
      expect.arrayContaining(
        a.arcs.map((arc) => ({
          ...arc,
          start: mirror(arc.start),
          end: mirror(arc.end),
          sweep: 1 - arc.sweep,
        })),
      ),
    );
  });

  test("tab radius is also clamped by the grown width of a narrow trigger", () => {
    const t = rect(41, 20, 4, 28);
    const result = outline(rect(40, 48, 50, 80), "bottom", 40, t);
    expect(result.attached).toBe(true);
    expect(concaveArcs(result.d)[0]?.radii).toEqual([3, 3]);
    expect(radii(result.d).filter((r) => r === 3)).toHaveLength(3);
  });

  test.each(["bottom", "top"] as const)("%s attachment uses the measured far-edge gap", (side) => {
    for (const gap of [-0.51, -0.5, 0, 0.5, 0.51]) {
      const panel = rect(16, side === "bottom" ? 48 + gap : 20 - gap - 80, 100, 80);
      const result = outline(panel, side);
      expect(result.attached, `gap ${gap}`).toBe(Math.abs(gap) <= 0.5);
      if (Math.abs(gap) > 0.5) {
        expect(result.bounds).toEqual(panel);
        expect(result.shieldPath).toBe(result.d);
        expect(radii(result.d)).toEqual([10, 10, 10, 10]);
      }
    }
  });

  test("horizontal containment and side opening can detach independently of side gap", () => {
    expect(outline(rect(41.5, 48, 80, 80)).attached).toBe(true);
    expect(outline(rect(41.51, 48, 80, 80)).attached).toBe(false);
    expect(outline(rect(0, 48, 76.5, 80)).attached).toBe(true);
    expect(outline(rect(0, 48, 76.49, 80)).attached).toBe(false);
    for (const side of ["left", "right", null]) {
      const panel = rect(16, 48, 100, 80);
      const result = buildCutOutline({ panel, trigger, side, tabRadius: 8 });
      expect(result.attached).toBe(false);
      expect(result.bounds).toEqual(panel);
      expect(result.shieldPath).toBe(result.d);
    }
  });

  test("fractional coordinates and collision-clamped dimensions produce bounded finite paths", () => {
    const t = rect(41.125, 20.375, 36.25, 28.125);
    const result = outline(rect(40.125, 48.5, 38.25, 6.5), "bottom", 8, t);
    expect(result.attached).toBe(true);
    for (const [x, y] of readOutline(result.d).points) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(result.bounds.width + 0.01);
      expect(y).toBeLessThanOrEqual(result.bounds.height + 0.01);
    }
    const tiny = outline(rect(0, 0, 3, 2));
    expect(tiny.attached).toBe(false);
    expect(tiny.shieldPath).toBe(tiny.d);
    expect(radii(tiny.d)).toEqual([1, 1, 1, 1]);
  });
});

test("item rows take the trigger's height within the menu's row range", () => {
  expect([20, 26, 29, 32, 36].map(coverRow)).toEqual([26, 26, 29, 32, 32]);
});

describe("anchor tab radius", () => {
  interface Corners {
    tl?: number;
    tr?: number;
    bl?: number;
    br?: number;
  }
  interface FakeElement {
    children: FakeElement[];
    style: Record<string, string>;
    matches: (selector: string) => boolean;
    getBoundingClientRect: () => DOMRect;
  }

  function fake(
    left: number,
    width: number,
    { tl = 0, tr = 0, bl = 0, br = 0 }: Corners = {},
    {
      height = 32,
      position = "static",
      guard = false,
      children = [],
    }: { height?: number; position?: string; guard?: boolean; children?: FakeElement[] } = {},
  ): FakeElement {
    return {
      children,
      style: {
        position,
        borderTopLeftRadius: `${String(tl)}px`,
        borderTopRightRadius: `${String(tr)}px`,
        borderBottomLeftRadius: `${String(bl)}px`,
        borderBottomRightRadius: `${String(br)}px`,
      },
      matches: (selector) => guard && selector === "[data-base-ui-focus-guard]",
      getBoundingClientRect: () =>
        ({ left, right: left + width, top: 0, bottom: height, width, height }) as DOMRect,
    };
  }

  const radius = (anchor: FakeElement, side: string | null) => {
    vi.stubGlobal("getComputedStyle", (el: FakeElement) => el.style);
    return anchorTabRadius(anchor as object as Element, side);
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A split button: the primary's outer corners are 6px, the chevron's 8px,
  // and the joined inner corners are square.
  const primary = () => fake(0, 120, { tl: 6, bl: 6 });
  const chevron = () => fake(119, 33, { tr: 8, br: 8 });

  test("a rounded track gives its own free-side corners", () => {
    const track = fake(0, 300, { tl: 8, tr: 8, bl: 8, br: 8 }, { children: [fake(3, 60)] });
    expect(radius(track, "bottom")).toBe(8);
  });

  test("a bare group gives its end segments' outer corners on the free side", () => {
    const group = fake(0, 152, {}, { children: [primary(), chevron()] });
    expect(radius(group, "top")).toBe(6);
    expect(radius(group, "bottom")).toBe(6);
    const flatBottom = fake(
      0,
      152,
      {},
      { children: [fake(0, 120, { tl: 6 }), fake(119, 33, { tr: 8 })] },
    );
    expect(radius(flatBottom, "top")).toBe(0);
    expect(radius(flatBottom, "bottom")).toBe(6);
  });

  test("an open trigger's focus guard and other out-of-flow siblings never pose as the last segment", () => {
    const group = fake(
      0,
      152,
      {},
      {
        children: [
          fake(0, 120, { tl: 8, bl: 8 }),
          chevron(),
          // Base UI's focus guard right after the open trigger.
          fake(151, 1, {}, { height: 1, guard: true }),
          fake(150, 2, {}, { position: "absolute" }),
          fake(152, 0, {}, { height: 0 }),
        ],
      },
    );
    expect(radius(group, "top")).toBe(8);
  });

  test("a group without segments flush with both ends has no tab radius", () => {
    expect(radius(fake(0, 152, {}, { children: [fake(10, 100, { tl: 8 })] }), "top")).toBe(0);
  });
});

describe("popup ground resolution", () => {
  interface GroundNode {
    parentElement: GroundNode | null;
    background: string;
    recipe: string | null;
    page: boolean;
    matches: (selector: string) => boolean;
    getAttribute: (name: string) => string | null;
  }

  const transparent = "rgba(0, 0, 0, 0)";
  const content = "rgb(32, 30, 26)";
  const outside = "rgb(16, 15, 13)";
  const tint = "rgba(255, 255, 255, 0.05)";
  const innerTint = "rgba(225, 225, 225, 0.12)";
  const layer = (color: string) => `linear-gradient(${color}, ${color})`;

  function node(
    parentElement: GroundNode | null,
    background = transparent,
    recipe: string | null = null,
    page = false,
  ): GroundNode {
    return {
      parentElement,
      background,
      recipe,
      page,
      matches: (selector) => recipe !== null && selector === ".cover-popup[data-ground]",
      getAttribute: (name) => (name === "data-surface" && page ? "page" : null),
    };
  }

  function fixture(build: (body: GroundNode) => GroundNode, background: string) {
    const documentElement = node(null, outside);
    const body = node(documentElement, outside);
    vi.stubGlobal("document", { body, documentElement });
    vi.stubGlobal("getComputedStyle", (el: GroundNode) => ({
      backgroundColor: el.background,
      getPropertyValue: (name: string) =>
        name === "--cover-painted-ground" ? (el.recipe ?? "") : "",
    }));
    return resolveCoverGround(background, node(build(body)) as object as Element);
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("transparent nested trigger uses parent's content even through hovered rows", () => {
    expect(fixture((body) => node(node(body, transparent, content), tint), transparent)).toEqual({
      rest: "transparent",
      surface: content,
      page: false,
    });
  });

  test("transparent nested trigger copies the nearest parent's entire paint recipe once", () => {
    const recipe = `${layer(tint)}, ${content}`;
    expect(
      fixture(
        (body) => node(node(node(body, transparent, outside), transparent, recipe), innerTint),
        transparent,
      ),
    ).toEqual({ rest: "transparent", surface: recipe, page: false });
  });

  test("translucent trigger and real ancestor tint layers compose over nearest popup in DOM order", () => {
    expect(
      fixture((body) => node(node(node(body, transparent, content), tint), innerTint), tint),
    ).toEqual({
      rest: tint,
      surface: `${layer(innerTint)}, ${layer(tint)}, ${content}`,
      page: false,
    });
  });

  test("opaque intervening ordinary fill wins for translucent trigger", () => {
    expect(
      fixture((body) => node(node(node(body, transparent, content), outside), tint), innerTint),
    ).toEqual({ rest: innerTint, surface: `${layer(tint)}, ${outside}`, page: false });
  });

  test("opaque trigger retains its own fill even inside page-ground popup", () => {
    expect(
      fixture((body) => node(body, transparent, `${layer(tint)}, var(--grad)`, true), content),
    ).toEqual({ rest: "transparent", surface: content, page: false });
  });

  test("page-ground boundary keeps its parent tint and all layers once for nested children", () => {
    const recipe = `${layer(tint)}, var(--grad)`;
    expect(fixture((body) => node(node(body, transparent, recipe, true), innerTint), tint)).toEqual(
      { rest: tint, surface: `${layer(innerTint)}, ${recipe}`, page: true },
    );
    expect(
      fixture((body) => node(node(body, transparent, recipe, true), innerTint), transparent),
    ).toEqual({ rest: "transparent", surface: recipe, page: true });
  });

  test("standalone no-fill remains floating regardless of underlying row or page", () => {
    expect(fixture((body) => node(body, tint), transparent)).toEqual({
      rest: null,
      surface: null,
      page: false,
    });
  });

  test("standalone opaque trigger wins over shell and ancestor tint", () => {
    expect(fixture((body) => node(body, tint), content)).toEqual({
      rest: "transparent",
      surface: content,
      page: false,
    });
  });

  test("standalone translucent trigger still composes over the page or opaque ancestor", () => {
    expect(fixture((body) => node(body, innerTint), tint)).toEqual({
      rest: tint,
      surface: `${layer(innerTint)}, var(--grad)`,
      page: true,
    });
    expect(fixture((body) => node(node(body, content), innerTint), tint)).toEqual({
      rest: tint,
      surface: `${layer(innerTint)}, ${content}`,
      page: false,
    });
  });
});
