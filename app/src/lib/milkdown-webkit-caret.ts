import { Plugin, PluginKey, type Selection, TextSelection } from "@milkdown/kit/prose/state";
import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import type { EditorView } from "@milkdown/kit/prose/view";

/**
 * A font-height caret for desktop WebKit.
 *
 * WebKit paints the caret on a wrapped line from the BOTTOM OF THE LINE ABOVE
 * down to the bottom of its own text (`computeCaretRectForLinePosition` takes
 * `contentAreaLogicalRectAdjustedForAdjacentLineBoxes()`, whose top is the
 * preceding line box's content-area bottom), so it stays contiguous with a
 * selection highlight. Under the prose `leading-relaxed` that drags it through
 * the whole line gap on every line after a paragraph's first. No CSS reaches
 * it: the geometry is the font's content area, which padding does not change.
 *
 * So on desktop WebKit the native caret goes transparent and a 2px bar is
 * painted from the text beside the head instead. Text range rects are font
 * height, the same geometry Chrome's caret uses. Wherever that measurement is
 * not trustworthy the bar steps aside and the native caret shows: no text on
 * either side (empty paragraph, image, pill, a newline before a fresh line, a
 * widget at the head), and
 * paragraphs holding RTL text (visual caret placement there is WebKit's). The
 * same goes for composition, non-empty or node selections, and an unfocused
 * window.
 *
 * The bar lives in Milkdown's `div.milkdown`, beside `view.dom`, never inside
 * it: ProseMirror re-reads any DOM it does not own inside its root.
 */

const CARET_WIDTH = 2;
const ACTIVE_CLASS = "pm-webkit-caret-on";
const RTL_RE = /[֐-ࣿיִ-﷿ﹰ-ﻼ]/;

export function isDesktopWebKit(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return (
    ua.includes("AppleWebKit") &&
    !/Chrome|Chromium|CriOS|FxiOS|EdgiOS|Edg\/|OPR\/|Android/.test(ua) &&
    // iPadOS in desktop mode reports a Mac user agent; touch points tell it apart.
    navigator.maxTouchPoints === 0
  );
}

interface CaretRect {
  x: number;
  top: number;
  bottom: number;
}

/**
 * Which line a caret on a soft-wrap boundary belongs to: the end of the upper
 * line or the start of the lower one. The DOM selection doesn't expose it.
 */
type Affinity = "upstream" | "downstream";

/**
 * What the last input says about the affinity of the selection it produces,
 * matching what WebKit does (measured against its native caret): UPSTREAM
 * only for a click on the upper line and for line-end keys, the target line
 * for vertical moves, DOWNSTREAM for everything else, including programmatic
 * selections, horizontal arrows, Home and Backspace. Vertical positions are
 * document-relative (`docY`) so a scroll between the input and the selection
 * change does not move them.
 */
type AffinityHint =
  | { kind: "pointer"; y: number }
  | { kind: "upstream" }
  | { kind: "vertical"; down: boolean; prevTop: number };

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The character at the end (or start) of `text`, a surrogate pair as one. */
function edgeChar(text: string, atEnd: boolean): string {
  const code = atEnd ? text.charCodeAt(text.length - 1) : text.charCodeAt(0);
  const pair = atEnd ? code >= 0xdc00 && code <= 0xdfff : code >= 0xd800 && code <= 0xdbff;
  if (pair && text.length >= 2) return atEnd ? text.slice(-2) : text.slice(0, 2);
  return atEnd ? text.slice(-1) : text.slice(0, 1);
}

/**
 * Client rects of `char`, the document character on `side` of `head` (−1 before,
 * 1 after), measured inside the DOM text node that renders it.
 *
 * The text node is found from the head's OWN DOM position, stepping only into
 * the nearest child on that side. Whatever DOM sits between the head and the
 * character is therefore what gets measured, and a widget there is refused: the
 * pending-upload pill is drawn at the head with the insertion point on its far
 * side, so measuring the text behind it would put the bar inside the pill.
 */
function charRects(view: EditorView, head: number, char: string, side: -1 | 1): DOMRect[] {
  let { node, offset } = view.domAtPos(head, side);
  if (!(node instanceof Text)) {
    let child: Node | null = node.childNodes[side < 0 ? offset - 1 : offset] ?? null;
    while (child && !(child instanceof Text)) {
      child = side < 0 ? child.lastChild : child.firstChild;
    }
    if (!child) return [];
    node = child;
    offset = side < 0 ? child.length : 0;
  }
  const text = node as Text;
  const start = side < 0 ? offset - char.length : offset;
  if (start < 0 || text.data.slice(start, start + char.length) !== char) return [];
  // Widget and atom DOM (`contenteditable="false"`) is never document text.
  if (text.parentElement?.closest('[contenteditable="false"]')) return [];
  try {
    if (view.posAtDOM(text, start) !== (side < 0 ? head - char.length : head)) return [];
  } catch {
    return [];
  }
  const range = document.createRange();
  range.setStart(text, start);
  range.setEnd(text, start + char.length);
  return Array.from(range.getClientRects()).filter((rect) => rect.height > 0);
}

function caretRect(
  view: EditorView,
  resolveSide: (upper: DOMRect, lower: DOMRect) => Affinity,
): CaretRect | null {
  const { $head, head } = view.state.selection;
  if (RTL_RE.test($head.parent.textContent)) return null;

  const { nodeBefore, nodeAfter } = $head;
  let before: DOMRect | undefined;
  let after: DOMRect | undefined;
  // A newline (code block, soft break) ends its line: its rect sits on the
  // line above the head, so it says nothing about where the caret is.
  if (nodeBefore?.isText && nodeBefore.text) {
    const char = edgeChar(nodeBefore.text, true);
    if (char !== "\n") before = charRects(view, head, char, -1).at(-1);
  }
  if (nodeAfter?.isText && nodeAfter.text) {
    const char = edgeChar(nodeAfter.text, false);
    if (char !== "\n") after = charRects(view, head, char, 1)[0];
  }

  if (before && after) {
    const midBefore = (before.top + before.bottom) / 2;
    const midAfter = (after.top + after.bottom) / 2;
    // Two visual lines: a soft-wrap boundary. The same document position is
    // both the end of the upper line and the start of the lower one.
    if (Math.abs(midBefore - midAfter) > Math.min(before.height, after.height) / 2) {
      return resolveSide(before, after) === "upstream"
        ? { x: before.right, top: before.top, bottom: before.bottom }
        : { x: after.left, top: after.top, bottom: after.bottom };
    }
  }
  if (before) return { x: before.right, top: before.top, bottom: before.bottom };
  if (after) return { x: after.left, top: after.top, bottom: after.bottom };
  return null;
}

/** The visible area left by every scrollport between the head and `view.dom`, borders and scrollbars excluded. */
function clipBox(view: EditorView): Box {
  const box: Box = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
  const start = view.domAtPos(view.state.selection.head).node;
  let el: Element | null = start instanceof Element ? start : start.parentElement;
  while (el) {
    const style = getComputedStyle(el);
    if (style.overflowX !== "visible" || style.overflowY !== "visible") {
      const rect = el.getBoundingClientRect();
      const left = rect.left + el.clientLeft;
      const top = rect.top + el.clientTop;
      box.left = Math.max(box.left, left);
      box.top = Math.max(box.top, top);
      box.right = Math.min(box.right, left + el.clientWidth);
      box.bottom = Math.min(box.bottom, top + el.clientHeight);
    }
    if (el === view.dom) break;
    el = el.parentElement;
  }
  return box;
}

class WebKitCaretView {
  private readonly caret: HTMLDivElement;
  private readonly host: HTMLElement;
  private frame = 0;
  private last = "";
  /** The hint of the last input, until the selection change it produces. */
  private pendingHint: AffinityHint | null = null;
  /** The input that set `pendingHint` has been released (pointerup, keyup). */
  private hintReleased = false;
  /** The selection and document the affinity below belongs to. */
  private affinitySelection: Selection | null = null;
  private affinityDoc: ProseNode | null = null;
  private affinityHint: AffinityHint | null = null;
  /** Resolved once per selection, so a later scroll or reflow keeps the side. */
  private affinity: Affinity | null = null;
  private readonly resizeObserver: ResizeObserver;
  private readonly mutationObserver: MutationObserver;
  private readonly schedule = () => {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.sync();
    });
  };

  constructor(
    private view: EditorView,
    host: HTMLElement,
  ) {
    this.host = host;
    this.caret = document.createElement("div");
    this.caret.className = "pm-webkit-caret";
    this.caret.setAttribute("aria-hidden", "true");
    this.caret.hidden = true;
    this.host.appendChild(this.caret);

    const dom = view.dom;
    dom.addEventListener("scroll", this.schedule, true);
    dom.addEventListener("load", this.schedule, true);
    dom.addEventListener("pointerdown", this.onPointerDown, true);
    dom.addEventListener("keydown", this.onKeyDown, true);
    dom.addEventListener("pointerup", this.onRelease, true);
    dom.addEventListener("keyup", this.onRelease, true);
    for (const type of ["focus", "blur", "compositionstart", "compositionend"]) {
      dom.addEventListener(type, this.schedule);
    }
    for (const type of ["focus", "blur", "resize"]) {
      window.addEventListener(type, this.schedule);
    }
    document.fonts.addEventListener("loadingdone", this.schedule);
    this.resizeObserver = new ResizeObserver(this.schedule);
    this.resizeObserver.observe(dom);
    this.mutationObserver = new MutationObserver(this.schedule);
    this.mutationObserver.observe(dom, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    this.sync();
  }

  /** A viewport y as a position in the document, immune to scrolling `view.dom` or the page. */
  private docY(clientY: number): number {
    return clientY - this.view.dom.getBoundingClientRect().top + this.view.dom.scrollTop;
  }

  private readonly onPointerDown = (event: PointerEvent) => {
    this.pendingHint = { kind: "pointer", y: this.docY(event.clientY) };
    this.hintReleased = false;
  };

  /** The next frame settles a hint whose input moved nothing (see `measure`). */
  private readonly onRelease = () => {
    this.hintReleased = true;
    this.schedule();
  };

  private readonly onKeyDown = (event: KeyboardEvent) => {
    const { key, metaKey, ctrlKey, altKey } = event;
    this.hintReleased = false;
    if (
      key === "End" ||
      (metaKey && key === "ArrowRight") ||
      (ctrlKey && !metaKey && key === "e")
    ) {
      this.pendingHint = { kind: "upstream" };
      return;
    }
    const down = key === "ArrowDown" || (ctrlKey && !metaKey && key === "n");
    const up = key === "ArrowUp" || (ctrlKey && !metaKey && key === "p");
    if ((down || up) && !metaKey && !altKey) {
      // The caret's line before the move; the selection hasn't changed yet.
      const current = this.view.state.selection.empty
        ? caretRect(this.view, (upper, lower) => this.resolve(upper, lower))
        : null;
      this.pendingHint = current
        ? { kind: "vertical", down, prevTop: this.docY(current.top) }
        : null;
      return;
    }
    // Modifier presses alone don't move the caret; keep a pending hint for the key they modify.
    if (key === "Shift" || key === "Meta" || key === "Control" || key === "Alt") return;
    this.pendingHint = null;
  };

  /** The affinity of the current selection, resolved from the hint that produced it. */
  private resolve(upper: DOMRect, lower: DOMRect): Affinity {
    if (this.affinity) return this.affinity;
    const hint = this.affinityHint;
    let affinity: Affinity = "downstream";
    if (hint?.kind === "upstream") affinity = "upstream";
    if (hint?.kind === "pointer") {
      const distance = (rect: DOMRect) => {
        const top = this.docY(rect.top);
        const bottom = this.docY(rect.bottom);
        return hint.y < top ? top - hint.y : hint.y > bottom ? hint.y - bottom : 0;
      };
      if (distance(upper) < distance(lower)) affinity = "upstream";
    }
    if (hint?.kind === "vertical") {
      // The move lands on the next line in its direction.
      const upperTop = this.docY(upper.top);
      const lowerTop = this.docY(lower.top);
      if (hint.down ? upperTop > hint.prevTop + 1 : !(lowerTop < hint.prevTop - 1)) {
        affinity = "upstream";
      }
    }
    this.affinity = affinity;
    return affinity;
  }

  update(view: EditorView) {
    this.view = view;
    this.sync();
  }

  destroy() {
    const dom = this.view.dom;
    dom.removeEventListener("scroll", this.schedule, true);
    dom.removeEventListener("load", this.schedule, true);
    dom.removeEventListener("pointerdown", this.onPointerDown, true);
    dom.removeEventListener("keydown", this.onKeyDown, true);
    dom.removeEventListener("pointerup", this.onRelease, true);
    dom.removeEventListener("keyup", this.onRelease, true);
    for (const type of ["focus", "blur", "compositionstart", "compositionend"]) {
      dom.removeEventListener(type, this.schedule);
    }
    for (const type of ["focus", "blur", "resize"]) {
      window.removeEventListener(type, this.schedule);
    }
    document.fonts.removeEventListener("loadingdone", this.schedule);
    this.resizeObserver.disconnect();
    this.mutationObserver.disconnect();
    if (this.frame) cancelAnimationFrame(this.frame);
    this.caret.remove();
    this.host.classList.remove(ACTIVE_CLASS);
  }

  private sync() {
    const rect = this.measure();
    this.host.classList.toggle(ACTIVE_CLASS, rect !== null);
    if (!rect) {
      this.caret.hidden = true;
      this.last = "";
      return;
    }
    const hostRect = this.host.getBoundingClientRect();
    const left = rect.x - hostRect.left - CARET_WIDTH / 2;
    const top = rect.top - hostRect.top;
    const height = rect.bottom - rect.top;
    const key = `${left}:${top}:${height}`;
    if (key === this.last) return;
    this.last = key;
    this.caret.style.transform = `translate(${left}px, ${top}px)`;
    this.caret.style.height = `${height}px`;
    this.caret.hidden = false;
    // A moved caret is solid, like the native one while typing.
    for (const animation of this.caret.getAnimations()) animation.currentTime = 0;
  }

  private measure(): CaretRect | null {
    const { view } = this;
    const { selection } = view.state;
    // A new selection takes the pending hint of the input that produced it.
    // An edit is a new selection too, even when the head keeps its offset:
    // WebKit re-places its caret downstream after a forward Delete.
    if (!this.affinitySelection?.eq(selection) || this.affinityDoc !== view.state.doc) {
      this.affinitySelection = selection;
      this.affinityDoc = view.state.doc;
      this.affinityHint = this.pendingHint;
      this.pendingHint = null;
      this.hintReleased = false;
      this.affinity = null;
    } else if (this.pendingHint && this.hintReleased) {
      // The input ended without a new selection. A click on the current
      // position still sets WebKit's side of the wrap; a key that moved
      // nothing says nothing, so its hint must not reach a later change.
      if (this.pendingHint.kind === "pointer") {
        this.affinityHint = this.pendingHint;
        this.affinity = null;
      }
      this.pendingHint = null;
      this.hintReleased = false;
    }
    if (
      !view.editable ||
      view.composing ||
      !(selection instanceof TextSelection) ||
      !selection.empty ||
      !view.hasFocus() ||
      !document.hasFocus()
    ) {
      return null;
    }
    const rect = caretRect(view, (upper, lower) => this.resolve(upper, lower));
    if (!rect) return null;
    const clip = clipBox(view);
    const half = CARET_WIDTH / 2;
    if (rect.x < clip.left || rect.x > clip.right) return null;
    if (rect.top < clip.top || rect.bottom > clip.bottom) return null;
    // An insertion point on a scrollport's inner edge (a wrapped line's start
    // in an unpadded composer) keeps its whole bar inside, the way WebKit
    // clamps its own caret to the line box.
    const x = Math.min(Math.max(rect.x, clip.left + half), clip.right - half);
    return { ...rect, x };
  }
}

/** See the module comment. A no-op outside desktop WebKit. */
export function webkitCaretPlugin(): Plugin {
  return new Plugin({
    key: new PluginKey("UNC_WEBKIT_CARET"),
    view: (view) => {
      const host = view.dom.parentElement;
      if (!host || !isDesktopWebKit()) return {};
      return new WebKitCaretView(view, host);
    },
  });
}
