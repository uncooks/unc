import { cn } from "@/lib/utils";

/**
 * The unc mark, inline SVG rather than `<img src="/logo.svg">`: the strokes take
 * `currentColor`, so every usage inherits the surrounding text colour and follows
 * the theme with no second asset and no `prefers-color-scheme` duplication. An
 * `<img>` can be neither tinted nor animated from the outside, and both are
 * needed here.
 *
 * Two cuts of one drawing. The wordmark is 543x244; `UncLoadingMark` drops the
 * `c` and is 330x254. Each viewBox is already the exact visual bbox — the paths
 * sit inset by the stroke radius on all four sides — so neither needs
 * `overflow: visible`, and neither is square: give them a height and let the
 * width follow.
 */

const WORDMARK = [
  "M25 39.0042V129.004C25 178.71 65.2944 219.004 115 219.004C164.706 219.004 205 178.71 205 129.004V111.004",
  "M295 205.004V115.004C295 65.2985 254.706 25.0042 205 25.0042C155.294 25.0042 115 65.2985 115 115.004V133.004",
  "M517.531 180.889L501.942 189.889C458.896 214.741 403.853 199.993 379 156.946C354.147 113.9 368.896 58.8569 411.942 34.0041L427.531 25.0041",
];

/** Exported because the Slack app icon (`lib/unc-app-icon.ts`) draws the same
 *  two strokes onto a square ground — one copy of the geometry, not two. Its
 *  natural box is 330x254 at stroke-width 60. */
export const UNC_INTERLOCK_PATHS = [
  "M30 44V134C30 183.706 70.2944 224 120 224C169.706 224 210 183.706 210 134V116",
  "M300 210V120C300 70.2944 259.706 30 210 30C160.294 30 120 70.2944 120 120V138",
] as const;

export const UNC_INTERLOCK_BOX = { width: 330, height: 254, strokeWidth: 60 } as const;

export function UncWordmark({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <svg
      viewBox="0 0 543 244"
      role="img"
      aria-label="unc"
      fill="none"
      stroke="currentColor"
      strokeWidth={50}
      strokeLinecap="round"
      className={cn("h-3.5 w-auto shrink-0", className)}
      {...props}
    >
      {WORDMARK.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

/**
 * The simplified interlock, breathing: each stroke fades and swells in turn —
 * see `.brand-breathe` in `components.css`.
 */
export function UncLoadingMark({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <svg
      viewBox="0 0 330 254"
      aria-hidden
      fill="none"
      stroke="currentColor"
      strokeWidth={60}
      strokeLinecap="round"
      className={cn("brand-breathe h-10 w-auto", className)}
      {...props}
    >
      {UNC_INTERLOCK_PATHS.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
