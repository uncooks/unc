const ELLIPSIS = "…";

/**
 * Shorten `text` to fit `maxWidth` by cutting its middle, keeping the start
 * and the end: "Infrastructure migrations" becomes "Infrast…ions". `measure`
 * returns a string's rendered width in the same unit as `maxWidth`.
 *
 * Returns the text unchanged when it fits, and the bare ellipsis when not even
 * one character on each side does.
 */
export function middleEllipsis(
  text: string,
  maxWidth: number,
  measure: (value: string) => number,
): string {
  if (measure(text) <= maxWidth) return text;
  const chars = Array.from(text);
  const cut = (kept: number) => {
    const head = Math.ceil(kept / 2);
    const tail = kept - head;
    return chars.slice(0, head).join("") + ELLIPSIS + chars.slice(chars.length - tail).join("");
  };
  // The largest kept count that fits. Width grows with the count, so a binary
  // search finds it in log(n) measurements.
  let low = 0;
  let high = chars.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (measure(cut(mid)) <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return low < 2 ? ELLIPSIS : cut(low);
}
