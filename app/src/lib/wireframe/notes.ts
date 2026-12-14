import { absolute, node, type Point, type WireframeElement } from "@/lib/wireframe/model";

export interface WireframeNoteAnchor {
  elementId: string;
  offsetX: number;
  offsetY: number;
}

interface ElementRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Convert a browser click into the saved element's integer, element-local units. */
export function wireframeElementLocalOffset(
  element: Pick<WireframeElement, "w" | "h">,
  rect: ElementRect,
  click: Point,
): Pick<WireframeNoteAnchor, "offsetX" | "offsetY"> {
  const x = rect.width > 0 ? ((click.x - rect.left) * element.w) / rect.width : 0;
  const y = rect.height > 0 ? ((click.y - rect.top) * element.h) / rect.height : 0;
  return {
    offsetX: Math.max(0, Math.min(element.w - 1, Math.round(x))),
    offsetY: Math.max(0, Math.min(element.h - 1, Math.round(y))),
  };
}

/** Position a pending note marker in the root canvas without changing its saved anchor. */
export function wireframeNoteCanvasPoint(
  elements: WireframeElement[],
  anchor: WireframeNoteAnchor,
): Point {
  const origin = absolute(elements, node(elements, anchor.elementId));
  return { x: origin.x + anchor.offsetX, y: origin.y + anchor.offsetY };
}
