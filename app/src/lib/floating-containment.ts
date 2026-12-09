import { shift, size, type Middleware } from "@floating-ui/dom";

const PADDING = 8;

/**
 * The middleware that keeps a floating box inside the window. `shift` pulls a
 * box that overhangs an edge back inside; `size` caps it against whatever space
 * is left on the side `flip` settled on. `flip` alone cannot do either — it
 * swaps sides and alignments, and a 288px-wide popover still overhangs a 390px
 * phone viewport in both of them, while a 30-row mention list is taller than
 * either side of a short window.
 *
 * The floating element needs `overflow-y: auto` for the `maxHeight` written
 * here to scroll rather than clip.
 */
export function containWithinViewport(): Middleware[] {
  return [
    shift({ padding: PADDING }),
    size({
      padding: PADDING,
      apply: ({ availableWidth, availableHeight, elements }) => {
        Object.assign(elements.floating.style, {
          maxWidth: `${String(Math.max(0, availableWidth))}px`,
          maxHeight: `${String(Math.max(0, availableHeight))}px`,
        });
      },
    }),
  ];
}
