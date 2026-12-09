import { cn } from "@/lib/utils";
import type { StatusTone } from "@/lib/status-tone";
import { Tooltip, TooltipTrigger, TooltipContent } from "./tooltip";
export { todoKindBadge, fileChangeBadge } from "./kind-badge-map";

export interface KindBadgeProps {
  letter: string;
  word: string;
  tone: StatusTone;
  className?: string;
}

/** `chip.min` mini kind badge — a single tone-colored capital letter whose
 *  full word surfaces in a tooltip on hover. Wraps the
 *  existing shadcn Tooltip; does not reimplement it. Pure letter/word/tone
 *  mappings live in `./kind-badge-map` (no React/tooltip import chain, so
 *  they're importable from node-env tests). */
export function KindBadge({ letter, word, tone, className }: KindBadgeProps) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={cn("chip min", tone, className)}>{letter}</span>} />
      <TooltipContent>{word}</TooltipContent>
    </Tooltip>
  );
}
