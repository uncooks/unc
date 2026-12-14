/**
 * iOS Safari keeps a stale touch hit-test region on a Base UI positioner: the
 * layer floating-ui places with a `translate` transform, whose popup also runs
 * the zoom/slide entrance animation. Taps inside the popup land nowhere until
 * an unrelated reflow repaints the layer, so a switch or button in a freshly
 * opened popover reads as dead. The same happens again when the popup changes
 * size, since the positioner moves (or flips) with dynamic popup content.
 *
 * The remedy is to make the layer re-rasterize once the motion has settled:
 * set `will-change: transform`, force a synchronous layout, then clear it on
 * the next frame. Desktop browsers see a no-op.
 */

/** Past the popup's 100ms entrance animation. */
export const POPUP_REPAINT_SETTLE_MS = 150;

/**
 * Repaint `popup`'s positioner (its parent element) after the popup mounts and
 * after every resize, each time once the size has held for
 * {@link POPUP_REPAINT_SETTLE_MS}. Returns the cleanup.
 */
export function attachPopupLayerRepaint(popup: HTMLElement): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;

  const nudge = () => {
    timer = undefined;
    const layer = popup.parentElement ?? popup;
    layer.style.willChange = "transform";
    // Reading layout commits the style change before the frame ends.
    void layer.offsetHeight;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      frame = undefined;
      layer.style.willChange = "";
    });
  };

  // The observer's first callback arrives right after `observe`, which is what
  // covers the open.
  const observer = new ResizeObserver(() => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(nudge, POPUP_REPAINT_SETTLE_MS);
  });
  observer.observe(popup);

  return () => {
    observer.disconnect();
    if (timer !== undefined) clearTimeout(timer);
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
}
