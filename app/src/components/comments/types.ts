import type { CSSProperties } from "react";

/** Scroll-root content coordinates: viewport coordinates plus scroll offsets. */
export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface AnchorExtent {
  id: string;
  top: number;
  bottom: number;
}

export interface FragmentAnchor extends AnchorExtent {
  fragments: readonly Rect[];
}

export interface RailAnchor extends AnchorExtent {
  /** Comment ordinal, or the comment count for a file-tree row. */
  face: string;
  label?: string;
}

export interface UnionPathOptions {
  pad: number;
  radius: number;
}

export interface RailLayoutInput {
  anchors: readonly AnchorExtent[];
  /** The scroll root's visible band, in content coordinates. */
  viewport: { top: number; bottom: number };
  /** The pin layer's extent in content coordinates; pins never leave it. */
  content?: { top: number; bottom: number };
  pitch?: number;
  pinSize?: number;
  dockSize?: number;
}

export interface RailDock {
  /** Viewport-local top offset and bounded height. */
  y: number;
  height: number;
}

export interface RailLayout {
  /** Pin tops in scroll-root content coordinates; hidden overflow is included in the stacks. */
  pins: { id: string; y: number }[];
  /** Nearest-to-top-edge first. Includes collision overflow allocated above. */
  above: string[];
  /** Nearest-to-bottom-edge first, then pins that do not fit the content, in reading order. */
  below: string[];
  topDock: RailDock | null;
  bottomDock: RailDock | null;
}

export interface TextAnchorMeasurement extends FragmentAnchor {
  last: Rect;
}

export interface TextCommentAnchorsOptions {
  scrollRoot: HTMLElement | null;
  /** Restricts measurement to prose, excluding popover/editor text. */
  contentRoot?: HTMLElement | null;
  hoveredId?: string | null;
  activeId?: string | null;
  enabled?: boolean;
}

export interface TextCommentAnchors {
  anchors: ReadonlyMap<string, TextAnchorMeasurement>;
  register: (id: string, range: Range) => void;
  remove: (id: string) => void;
  /** The live Range registered for `id`, or null. */
  rangeOf: (id: string) => Range | null;
  clear: () => void;
  invalidate: () => void;
  /** Point is in scroll-root content coordinates. */
  hitTest: (point: Point) => string | null;
  highlightSupported: boolean;
}

export interface AnchorRailProps {
  anchors: readonly RailAnchor[];
  scrollRoot: HTMLElement | null;
  lane?: "left" | "old" | "new";
  onActivate: (id: string) => void;
  label: string;
  activeId?: string | null;
  disabled?: boolean;
  pitch?: number;
  /** Pin box size in px; `pitch` should not be smaller. */
  pinSize?: number;
  /**
   * `circle` draws a round dot inside the pin box; `badge` fills the whole box
   * with a rounded square, sized to cover a gutter line number.
   */
  pinShape?: "circle" | "badge";
  /** Pin, lane and dock width in px; defaults to `pinSize`. */
  pinWidth?: number;
  className?: string;
  /** Lane placement in a positioned overlay aligned with the scroll viewport. */
  style?: CSSProperties;
  /**
   * The element pins scroll with natively: `scrollRoot` (default) or a
   * descendant scroller such as a horizontally scrolling diff.
   */
  pinRoot?: HTMLElement | null;
  /** Lane x in pinRoot content coordinates; derived from the overlay lane when omitted. */
  pinLeft?: number;
}
