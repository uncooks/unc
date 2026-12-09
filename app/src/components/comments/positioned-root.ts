const roots = new WeakMap<HTMLElement, { count: number; added: boolean }>();

/**
 * Makes `root` a containing block for absolutely positioned comment layers
 * (rail pins, selection chip, wide comment card) while any holder needs it.
 * A root that is already positioned is left untouched. Returns the release.
 */
export function acquirePositionedRoot(root: HTMLElement): () => void {
  const entry = roots.get(root) ?? {
    count: 0,
    added: getComputedStyle(root).position === "static",
  };
  if (entry.count === 0 && entry.added) root.classList.add("comment-positioned-root");
  entry.count++;
  roots.set(root, entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.count--;
    if (entry.count === 0) {
      if (entry.added) root.classList.remove("comment-positioned-root");
      roots.delete(root);
    }
  };
}
