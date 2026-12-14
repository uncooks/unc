import { computePosition, flip } from "@floating-ui/dom";
import type { SlashProvider } from "@milkdown/kit/plugin/slash";
import { posToDOMRect } from "@milkdown/kit/prose";
import type { EditorState } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { containWithinViewport } from "@/lib/floating-containment";

type SlashProviderOptions = ConstructorParameters<typeof SlashProvider>[0];

/**
 * Positioning options every Milkdown slash-style popover (the `/` menu, the `@`
 * mention popover) passes to its `SlashProvider`.
 *
 * `SlashProvider` computes with `[flip(), offset(opts.offset), ...middleware]`,
 * so what we add here runs last.
 *
 * The strategy has to match the popover element's own `position: fixed`. Left on
 * floating-ui's `absolute` default it only works by accident: with no
 * transformed ancestor `getOffsetParent` resolves to the window, and while the
 * page itself does not scroll those coordinates happen to equal viewport ones.
 */
export function milkdownPopoverPositioning(): Pick<
  SlashProviderOptions,
  "floatingUIOptions" | "middleware"
> {
  return {
    floatingUIOptions: { strategy: "fixed" },
    middleware: containWithinViewport(),
  };
}

/**
 * Reposition an open popover against the caret, without going through
 * `SlashProvider.update`.
 *
 * The provider's update is a semantic one: debounced, and it re-runs
 * `shouldShow` and `onShow`, so borrowing it to fix geometry would reset the
 * keyboard selection 50ms after the fact and could resurrect a popover the user
 * had just dismissed with Escape. This writes coordinates and nothing else,
 * mirroring what the provider computes (`bottom-start`, `flip` first) so the two
 * paths cannot disagree.
 */
export function repositionMilkdownPopover(view: EditorView, element: HTMLElement): void {
  const { ranges } = view.state.selection;
  const from = Math.min(...ranges.map((range) => range.$from.pos));
  const to = Math.max(...ranges.map((range) => range.$to.pos));
  // Drop the caps the previous pass wrote before measuring. `flip` decides
  // from the element's current size: a popover that opened empty under the
  // caret at the bottom of the window was capped to the sliver below it, and
  // measured at that cap it "fits" there however many rows have since arrived.
  // It never flips above, and `size` caps it to the sliver again, too short to
  // scroll a row into.
  // Uncapped, the list stops overflowing and the browser clamps its scroll to
  // 0; put it back once the cap returns, or a keyboard-selected row ends up
  // below the scrollport with no selection change to scroll it back.
  const scrollTop = element.scrollTop;
  Object.assign(element.style, { maxWidth: "", maxHeight: "" });
  computePosition({ getBoundingClientRect: () => posToDOMRect(view, from, to) }, element, {
    placement: "bottom-start",
    strategy: "fixed",
    middleware: [flip(), ...containWithinViewport()],
  })
    .then(({ x, y }) => {
      Object.assign(element.style, { left: `${String(x)}px`, top: `${String(y)}px` });
      element.scrollTop = scrollTop;
    })
    .catch(() => {
      // A stale view or an unmounted element — the next editor update repositions.
    });
}

/**
 * True when a ProseMirror view update changed neither the doc nor the selection.
 *
 * `SlashProvider.update` is a trailing debounce that keeps only the last call's
 * arguments, and its deferred run returns early on exactly this condition. A
 * no-op update (a `setProps`, a meta-only transaction) arriving inside the
 * window would replace a pending keystroke update, and the popover would never
 * open. Bridges drop these updates before they reach the provider. A read-only
 * view still counts as a change, so the provider gets to hide on an `editable`
 * flip.
 */
export function isNoopViewUpdate(view: EditorView, prevState: EditorState | undefined): boolean {
  if (!prevState || !view.editable) return false;
  const { doc, selection } = view.state;
  return prevState.doc.eq(doc) && prevState.selection.eq(selection);
}

/**
 * Escape's dismissal of a `SlashProvider` menu.
 *
 * `SlashProvider.hide()` does not cancel the provider's debounced update. An
 * update queued by a keystroke typed just before Escape therefore runs after
 * the hide, finds the trigger still before the caret, and reopens the menu.
 * `shouldShow` consults `holds`, which refuses the state Escape was pressed in
 * until the document or selection changes. The document is compared by
 * identity: retyping back to an equal text is a fresh edit and reopens.
 */
export class MenuDismissal {
  private dismissed: EditorState | null = null;

  dismiss(state: EditorState): void {
    this.dismissed = state;
  }

  holds(state: EditorState): boolean {
    const dismissed = this.dismissed;
    if (dismissed && dismissed.doc === state.doc && dismissed.selection.eq(state.selection)) {
      return true;
    }
    this.dismissed = null;
    return false;
  }
}
