import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// The design system adds numeric type/radius scales (`--text-11..18`,
// `--radius-6/8/12`) that tailwind-merge does not know about.
// Left unregistered, `text-12` falls through to the catch-all `text-color`
// group, so `cn("text-12", "text-t1")` DROPS the font size and the element
// silently inherits its parent's size. Register both scales so they land in the
// right conflict groups.
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["11", "12", "13", "14", "15", "16", "18"] }],
      rounded: [{ rounded: ["6", "8", "12"] }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
