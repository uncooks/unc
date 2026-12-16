"use client";

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type Ref,
  type RefCallback,
  type RefObject,
} from "react";
import { assignRef } from "@/hooks/use-popup-layer-repaint";
import {
  INHERITED_PROPS,
  anchorTabRadius,
  bareTwin,
  buildCutOutline,
  cloneCounterpart,
  cloneTwin,
  coverRow,
  localRect,
  readRest,
  resolveCoverGround,
  closedSegment,
  triggerTabRadius,
  type LocalRect,
} from "@/lib/popup-cover";

/*
 * The Base UI Positioner holds an absolute decorative outline, the shield,
 * the sized Popup, and the inert trigger clone. Only the Popup contributes
 * to placement. The shield has a hole over the attached real trigger, which
 * remains the native press and focus target.
 *
 * A trigger that is one segment of a joined control (a split button's
 * chevron, a segmented range's last item) passes the whole control as the
 * `anchor`: the panel, tab, twin and shield hole then follow the control, so
 * every segment stays visible and pressable while the popup is open. The
 * trigger still owns the resting paint, focus ring and async feedback.
 */

interface NodeSlot<T> {
  get: () => T | null;
  set: (node: T | null) => void;
  subscribe: (listener: () => void) => () => void;
}

function useNodeSlot<T>(): NodeSlot<T> {
  const ref = useRef<T | null>(null);
  return useMemo(() => {
    const listeners = new Set<() => void>();
    return {
      get: () => ref.current,
      set: (node: T | null) => {
        if (ref.current === node) return;
        ref.current = node;
        for (const listener of listeners) listener();
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }, []);
}

const noNode = () => null;
const noSubscribe = () => () => undefined;

function useSlotNode<T>(slot: NodeSlot<T> | undefined): T | null {
  return useSyncExternalStore(slot?.subscribe ?? noSubscribe, slot?.get ?? noNode, noNode);
}

interface PopupCoverRootValue {
  open: boolean;
  trigger: NodeSlot<HTMLElement>;
  /** The outermost menu's popup, whose skin a submenu wears. */
  rootPopup: NodeSlot<HTMLElement>;
  menu: boolean;
}

const PopupCoverContext = createContext<PopupCoverRootValue | null>(null);

export const PopupCoverProvider = PopupCoverContext.Provider;

interface OpenChangeDetails {
  isCanceled?: boolean;
}

/** State a popup root shares with its trigger and content. A menu and its
 * submenus also share the outermost menu's popup skin. */
export function usePopupCoverRoot<D extends OpenChangeDetails>(
  {
    open: controlled,
    defaultOpen = false,
    onOpenChange,
  }: {
    open?: boolean;
    defaultOpen?: boolean;
    onOpenChange?: (open: boolean, details: D) => void;
  },
  { menu = false }: { menu?: boolean } = {},
): { onOpenChange: (open: boolean, details: D) => void; value: PopupCoverRootValue } {
  const parent = useContext(PopupCoverContext);
  const [uncontrolled, setUncontrolled] = useState(defaultOpen);
  const open = controlled ?? uncontrolled;
  const trigger = useNodeSlot<HTMLElement>();
  const ownRootPopup = useNodeSlot<HTMLElement>();
  const rootPopup = menu && parent?.menu ? parent.rootPopup : ownRootPopup;
  const handleOpenChange = useCallback(
    (next: boolean, details: D) => {
      onOpenChange?.(next, details);
      if (details.isCanceled) return;
      setUncontrolled(next);
    },
    [onOpenChange],
  );
  const value = useMemo(
    () => ({ open, trigger, rootPopup, menu }),
    [open, trigger, rootPopup, menu],
  );
  return { onOpenChange: handleOpenChange, value };
}

/** The trigger's ref: the caller's, plus the root's trigger slot. */
export function useCoverTriggerRef<T extends HTMLElement>(ref?: Ref<T>): RefCallback<T> {
  const trigger = useContext(PopupCoverContext)?.trigger;
  return useCallback(
    (node: T | null) => {
      if (!node) return;
      const unforward = assignRef(ref, node);
      trigger?.set(node);
      return () => {
        unforward();
        if (trigger?.get() === node) trigger.set(null);
      };
    },
    [ref, trigger],
  );
}

interface OffsetData {
  side: string;
  align: string;
}

const vertical = (side: string | null) => side === "top" || side === "bottom";

/** Vertical panels meet their trigger's far edge; side openings keep a 4px gap. */
export const coverSideOffset = ({ side }: OffsetData) => (vertical(side) ? 0 : 4);

/** The outer edge of a start/end panel follows the tab outline. */
export const coverAlignOffset = ({ side, align }: OffsetData) =>
  vertical(side) && align !== "center" ? -1 : 0;

export type CoverGround = "trigger" | "content";

export interface CoverSizeProps {
  /** CSS length; the popup is at least this wide, within the viewport. */
  minWidth?: string;
  /** CSS length; the popup is at most this wide. */
  maxWidth?: string;
  /** CSS length; the popup is at most this tall, within the viewport. */
  maxHeight?: string;
}

/** Variables a submenu takes from its root menu's popup. */
const SKIN_VARS = [
  "--cover-rest",
  "--cover-surface",
  "--cover-edge",
  "--cover-row",
  "--menu-edge",
  "--menu-sep",
  "--menu-line",
  "--menu-hl",
  "--menu-ink",
  "--menu-icon",
] as const;

const px = (n: number) => `${Math.round(n * 100) / 100}px`;

function setVar(el: HTMLElement, name: string, value: string | null) {
  if (!value) {
    if (el.style.getPropertyValue(name)) el.style.removeProperty(name);
    return;
  }
  if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value);
}

function setAttr(el: Element, name: string, value: string | null) {
  if (value === null) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}

function place(el: HTMLElement, box: LocalRect) {
  el.style.left = px(box.x);
  el.style.top = px(box.y);
  el.style.width = px(box.width);
  el.style.height = px(box.height);
}

const ASYNC_ATTACHED = "data-cover-async-attached";

interface AttachOptions {
  popup: HTMLElement;
  positioner: HTMLElement;
  shield: HTMLElement | null;
  layer: HTMLElement | null;
  /** The twin slot, or a hidden measurement host for a `twin={false}` root. */
  slot: HTMLElement | null;
  trigger: HTMLElement | null;
  /** The joined control around the trigger that the popup attaches to. */
  anchor: HTMLElement | null;
  ground: CoverGround;
  twin: boolean;
  /** A submenu's root popup, whose skin it copies instead of measuring. */
  skinFrom: HTMLElement | null;
}

/** Paints and tracks one open popup. Returns its teardown. */
function attachCover({
  popup,
  positioner,
  shield,
  layer,
  slot,
  trigger,
  anchor: anchorProp,
  ground,
  twin,
  skinFrom,
}: AttachOptions): () => void {
  // Only a control that holds the trigger can stand in for it.
  const anchor = anchorProp && trigger && anchorProp.contains(trigger) ? anchorProp : null;
  const target = anchor ?? trigger;
  // The trigger's copy inside the twin: it carries the copied focus ring.
  let triggerTwin: HTMLElement | null = null;
  const shieldHit = shield?.firstElementChild as HTMLElement | null;
  const surfaceNode = layer?.querySelector<HTMLElement>('[data-slot="popup-cover-surface"]');
  const paths = layer?.querySelectorAll<SVGPathElement>("path");
  const svg = layer?.querySelector<SVGSVGElement>("svg");

  function paintSurface(rest: ReturnType<typeof readRest>, from: HTMLElement) {
    const paint = resolveCoverGround(rest.background, from);
    setVar(popup, "--cover-rest", paint.rest);
    setVar(popup, "--cover-surface", paint.surface);
    setAttr(popup, "data-surface", paint.page ? "page" : null);
  }

  function paint() {
    if (skinFrom) {
      const style = getComputedStyle(skinFrom);
      for (const name of SKIN_VARS) setVar(popup, name, style.getPropertyValue(name).trim());
      setAttr(popup, "data-surface", skinFrom.getAttribute("data-surface"));
      return;
    }
    if (!trigger || !target || !slot) return;
    const parent = target.parentElement;
    if (parent) {
      const inherited = getComputedStyle(parent);
      for (const prop of INHERITED_PROPS) {
        slot.style.setProperty(prop, inherited.getPropertyValue(prop));
      }
    }
    // Read the resting paint from a laid-out clone of the actual trigger,
    // free of the trigger's hover/open/async state.
    place(slot, localRect(target.getBoundingClientRect(), positioner.getBoundingClientRect()));
    slot.style.padding = "0";
    const clone = cloneTwin(target);
    triggerTwin = anchor ? cloneCounterpart(anchor, trigger, clone) : clone;
    if (anchor) {
      if (triggerTwin) closedSegment(triggerTwin);
      for (const guard of clone.querySelectorAll("[data-base-ui-focus-guard]")) guard.remove();
    }
    slot.replaceChildren(clone);
    const rest = readRest(triggerTwin ?? clone);
    if (ground === "trigger") paintSurface(rest, trigger);
    setVar(popup, "--cover-edge", rest.border);
    setVar(popup, "--cover-row", px(coverRow(trigger.getBoundingClientRect().height)));
    if (!twin) {
      slot.replaceChildren();
      triggerTwin = null;
      return;
    }
    // A lone trigger hands its fill and edge to the tab. A joined control on
    // a trigger ground does too, segment by segment: the ground paints their
    // shared fill. On a content ground it keeps its own paint, so a segmented
    // track still shows which segment is selected.
    if (!anchor || ground === "trigger") bareTwin(clone);
    if (anchor && ground === "trigger") {
      for (const segment of clone.children) {
        if (segment instanceof HTMLElement) bareTwin(segment);
      }
    }
    if (layer) {
      const style = getComputedStyle(popup);
      for (const name of SKIN_VARS) setVar(layer, name, style.getPropertyValue(name).trim());
      setAttr(layer, "data-surface", popup.getAttribute("data-surface"));
    }
  }

  function pageGround(node: HTMLElement, left: number, top: number) {
    if (node.getAttribute("data-surface") !== "page") return;
    const doc = document.documentElement;
    setVar(node, "--cover-vw", px(doc.clientWidth));
    setVar(node, "--cover-vh", px(doc.clientHeight));
    setVar(node, "--cover-bx", px(-left));
    setVar(node, "--cover-by", px(-top));
  }

  let attached = false;
  function feedback() {
    if (!trigger || !layer) return;
    setAttr(trigger, ASYNC_ATTACHED, attached ? "" : null);
    const state = trigger.getAttribute("data-async");
    setAttr(
      layer,
      "data-cover-async",
      attached && (state === "saving" || state === "saved" || state === "error") ? state : null,
    );
    const clone = triggerTwin;
    if (clone?.isConnected) {
      if (attached && trigger.matches(":focus-visible")) {
        const style = getComputedStyle(trigger);
        clone.style.outline = `${style.outlineWidth} ${style.outlineStyle} ${style.outlineColor}`;
        clone.style.outlineOffset = style.outlineOffset;
      } else {
        clone.style.outline = "none";
        clone.style.outlineOffset = "";
      }
    }
  }

  function drawOutline(outline: ReturnType<typeof buildCutOutline>, origin: DOMRectReadOnly) {
    if (!layer || !svg || !paths || !surfaceNode) return;
    place(layer, outline.bounds);
    setAttr(svg, "viewBox", `0 0 ${outline.bounds.width} ${outline.bounds.height}`);
    for (const path of paths) setAttr(path, "d", outline.d);
    surfaceNode.style.clipPath = `path("${outline.d}")`;
    pageGround(layer, origin.left + outline.bounds.x, origin.top + outline.bounds.y);
    setAttr(layer, "data-ready", "");
  }

  function geometry() {
    const p = popup.getBoundingClientRect();
    pageGround(popup, p.left, p.top);
    if (!twin || !shield || !shieldHit || !slot || !layer) return;
    const origin = positioner.getBoundingClientRect();
    const panel = localRect(p, origin);
    const t = target?.getBoundingClientRect();
    const side = popup.getAttribute("data-side");
    // Until the trigger ref is available, the sized panel still has its
    // detached frame. The ref subscription will reattach once it mounts.
    const box = t ? localRect(t, origin) : panel;
    const outline = buildCutOutline({
      panel,
      trigger: box,
      side: t ? side : null,
      tabRadius: anchor
        ? anchorTabRadius(anchor, side)
        : trigger
          ? triggerTabRadius(trigger, side)
          : 0,
    });
    attached = outline.attached;
    place(slot, box);
    slot.style.padding = "0";
    place(shield, outline.bounds);
    shield.style.clipPath = `path("${outline.d}")`;
    shieldHit.style.clipPath = `path(evenodd, "${outline.shieldPath}")`;
    shield.style.borderRadius = "0";
    drawOutline(outline, origin);
    setAttr(popup, "data-twin", attached ? "attached" : "detached");
    feedback();
  }

  paint();
  geometry();

  let frame = 0;
  let repaint = false;
  const schedule = (withPaint: boolean) => {
    repaint ||= withPaint;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (repaint) {
        repaint = false;
        paint();
      }
      geometry();
    });
  };

  const placement = new MutationObserver(() => {
    schedule(false);
  });
  placement.observe(positioner, { attributes: true, attributeFilter: ["style"] });
  placement.observe(popup, { attributes: true, attributeFilter: ["data-side"] });
  const resize = new ResizeObserver((entries) => {
    schedule(entries.some((entry) => entry.target === trigger || entry.target === anchor));
  });
  resize.observe(popup);
  if (trigger) resize.observe(trigger);
  if (anchor) resize.observe(anchor);
  const onResize = () => {
    schedule(false);
  };
  window.addEventListener("resize", onResize);
  window.visualViewport?.addEventListener("resize", onResize);
  window.visualViewport?.addEventListener("scroll", onResize);
  const content = new MutationObserver((records) => {
    // Own suppression marker is paint-only. State updates should not rebuild
    // the clone or restart the feedback animation.
    const changes = records.filter((record) => record.attributeName !== ASYNC_ATTACHED);
    if (!changes.length) return;
    feedback();
    if (changes.some((record) => record.attributeName !== "data-async")) schedule(true);
  });
  if (target && !skinFrom) {
    content.observe(target, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
  }
  // Focus-visible can change without a DOM attribute mutation. Its outline
  // color may also be transitioning when focus arrives, so resample the
  // actual ring when the native transition settles or is interrupted.
  const onOutlineTransition = (event: TransitionEvent) => {
    if (event.target === trigger && event.propertyName.startsWith("outline-")) feedback();
  };
  trigger?.addEventListener("focus", feedback);
  trigger?.addEventListener("blur", feedback);
  trigger?.addEventListener("keydown", feedback);
  trigger?.addEventListener("transitionend", onOutlineTransition);
  trigger?.addEventListener("transitioncancel", onOutlineTransition);

  return () => {
    if (frame) cancelAnimationFrame(frame);
    placement.disconnect();
    resize.disconnect();
    content.disconnect();
    window.removeEventListener("resize", onResize);
    window.visualViewport?.removeEventListener("resize", onResize);
    window.visualViewport?.removeEventListener("scroll", onResize);
    trigger?.removeEventListener("focus", feedback);
    trigger?.removeEventListener("blur", feedback);
    trigger?.removeEventListener("keydown", feedback);
    trigger?.removeEventListener("transitionend", onOutlineTransition);
    trigger?.removeEventListener("transitioncancel", onOutlineTransition);
    attached = false;
    feedback();
    triggerTwin = null;
  };
}

interface UsePopupCoverOptions extends CoverSizeProps {
  /** Trigger ground for menus/select/combobox; content ground for popovers. */
  ground: CoverGround;
  /** False: no twin and no shield; the caller places the popup itself. */
  twin?: boolean;
  /** A submenu: no twin, and the skin is its root menu's. */
  sub?: boolean;
  /** The joined control around the trigger; see the module comment. */
  anchor?: RefObject<HTMLElement | null>;
  ref?: Ref<HTMLDivElement>;
}

/** Spread the returned props/refs, render ornament and shield before the
 * Popup and the inert twin slot after it. */
export function usePopupCover({
  ground,
  twin = true,
  sub = false,
  anchor,
  minWidth,
  maxWidth,
  maxHeight,
  ref,
}: UsePopupCoverOptions) {
  const root = useContext(PopupCoverContext);
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const [positioner, setPositioner] = useState<HTMLDivElement | null>(null);
  const [shield, setShield] = useState<HTMLSpanElement | null>(null);
  const [layer, setLayer] = useState<HTMLSpanElement | null>(null);
  const [slot, setSlot] = useState<HTMLSpanElement | null>(null);
  const rootPopup = root?.rootPopup;
  const trigger = useSlotNode(root?.trigger);
  const skinFrom = useSlotNode(sub ? rootPopup : undefined);
  const showsTwin = twin && !sub;

  const popupRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      setPopup(node);
      const unforward = assignRef(ref, node);
      if (!sub) rootPopup?.set(node);
      return () => {
        unforward();
        setPopup(null);
        if (!sub && rootPopup?.get() === node) rootPopup.set(null);
      };
    },
    [ref, sub, rootPopup],
  );

  const open = root ? root.open : true;
  useLayoutEffect(() => {
    if (!popup || !positioner || !open || (!sub && !slot)) return;
    if (showsTwin && (!layer || !shield)) return;
    return attachCover({
      popup,
      positioner,
      shield,
      layer,
      slot,
      trigger: sub ? null : trigger,
      anchor: sub ? null : (anchor?.current ?? null),
      ground,
      twin: showsTwin,
      skinFrom,
    });
  }, [
    popup,
    positioner,
    shield,
    layer,
    slot,
    open,
    ground,
    anchor,
    showsTwin,
    sub,
    trigger,
    skinFrom,
  ]);

  const style = {
    "--cover-min": minWidth,
    "--cover-max": maxWidth,
    "--cover-max-h": maxHeight,
  } as CSSProperties;

  return {
    open,
    positionerRef: setPositioner,
    // The ornament and twin sit in positioner-local coordinates, placed a
    // frame after the positioner moves and left in place while it closes. An
    // `absolute` positioner lets a stale one overflow the document, which
    // widens a phone's layout viewport and shifts the page. A `fixed` one
    // whose containing block is the viewport (portalled outside any
    // transformed ancestor) does not add to the document's overflow.
    positionerProps: showsTwin
      ? { "data-slot": "popup-cover-positioner", positionMethod: "fixed" as const }
      : {},
    popupRef,
    popupProps: {
      "data-cover-twin": showsTwin ? "" : undefined,
      "data-ground": ground,
    },
    coverStyle: style,
    ornament: showsTwin ? (
      <span ref={setLayer} data-slot="popup-cover-paint" data-ground={ground} aria-hidden>
        <span data-slot="popup-cover-surface" />
        <svg fill="none" aria-hidden>
          <path data-slot="popup-cover-outline" />
          <path data-slot="popup-cover-async-stroke" />
          <path data-slot="popup-cover-comet" pathLength={100} />
        </svg>
      </span>
    ) : null,
    shield: showsTwin ? (
      <span ref={setShield} data-slot="popup-cover-shield" aria-hidden>
        <span />
      </span>
    ) : null,
    twinSlot: sub ? null : showsTwin ? (
      <span ref={setSlot} data-slot="popup-cover-twin" inert aria-hidden />
    ) : (
      <span ref={setSlot} data-slot="popup-cover-measure" inert aria-hidden hidden />
    ),
  };
}

/** Merges the cover's size variables under a Base UI `style` prop. */
export function withCoverStyle<S>(
  cover: CSSProperties,
  style: CSSProperties | ((state: S) => CSSProperties | undefined) | undefined,
): CSSProperties | ((state: S) => CSSProperties) {
  if (typeof style === "function") return (state: S) => ({ ...cover, ...style(state) });
  return { ...cover, ...style };
}
