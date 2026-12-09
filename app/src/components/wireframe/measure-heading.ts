import { elementAppearance, type WireframeTheme } from "./appearance";
import { headingHeight, type WireframeElement } from "./model";

export function measureHeading(
  n: WireframeElement,
  canvas: HTMLElement | null,
  theme?: WireframeTheme,
): number {
  const host = Array.from(canvas?.querySelectorAll<HTMLElement>("[data-wireframe-id]") ?? []).find(
    (element) => element.dataset.wireframeId === n.id,
  );
  const heading = host?.querySelector("h1,h2,h3");
  if (!heading?.parentElement) return headingHeight(n.headingLevel ?? "h1", n.text);
  const probe = heading.cloneNode(false);
  if (!(probe instanceof HTMLElement)) return headingHeight(n.headingLevel ?? "h1", n.text);
  // Measure using the actual canvas font and wrapping rules, without changing layout.
  probe.setAttribute("aria-hidden", "true");
  probe.textContent = (n.text ?? "") + "\u200b";
  Object.assign(probe.style, {
    position: "absolute",
    visibility: "hidden",
    pointerEvents: "none",
    width: `${String(n.w)}px`,
    height: "auto",
    minHeight: "0",
    maxHeight: "none",
    ...Object.fromEntries(
      Object.entries(elementAppearance(n, theme)).map(([key, value]) => [
        key,
        typeof value === "number" &&
        ["fontSize", "letterSpacing", "borderWidth", "borderRadius"].includes(key)
          ? `${value}px`
          : value,
      ]),
    ),
  });
  heading.parentElement.append(probe);
  try {
    return Math.max(24, Math.ceil(probe.getBoundingClientRect().height));
  } finally {
    probe.remove();
  }
}
