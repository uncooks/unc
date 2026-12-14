"use client";

import { cn } from "@/lib/utils";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/** Base UI Select needs a concrete value for "no effort selected" — mapped to `undefined` on read/write. */
const EFFORT_DEFAULT_VALUE = "__default__";

/**
 * Reasoning-effort picker shared by every model-picking surface (composer
 * selectors, per-role workflow overrides, role editor). Renders nothing when
 * `efforts` is empty — the model has no effort setting — unless `disabled`,
 * where the efforts are unknown rather than absent and the saved value still
 * shows. Always includes an explicit "Default" option that clears the effort
 * to `undefined` so no flag is sent to the CLI adapter (its own default wins).
 */
export function EffortSelect({
  efforts,
  value,
  onChange,
  ariaLabel = "Effort",
  size = "sm",
  className,
  triggerId,
  disabled = false,
  placeholder,
  align = "start",
}: {
  /** Shown instead of the value, for a picker with nothing known to show. */
  placeholder?: string;
  align?: "start" | "end";
  efforts: readonly string[];
  value: string | undefined;
  onChange: (effort: string | undefined) => void;
  ariaLabel?: string;
  size?: "sm" | "default";
  className?: string;
  triggerId?: string;
  disabled?: boolean;
}) {
  if (efforts.length === 0 && !disabled) return null;

  return (
    <Select
      disabled={disabled}
      value={value ?? EFFORT_DEFAULT_VALUE}
      onValueChange={(v) => {
        if (typeof v === "string") {
          onChange(v === EFFORT_DEFAULT_VALUE ? undefined : v);
        }
      }}
    >
      {/* Mono lives on the component, not each call site: an effort is a token
          the adapter takes, and it sits beside the mono adapter/model triggers
          everywhere it renders. */}
      <SelectTrigger
        id={triggerId}
        size={size}
        aria-label={ariaLabel}
        className={cn("font-mono text-13", className)}
      >
        <SelectValue>
          {(v: string | null) =>
            placeholder !== undefined ? (
              <span className="text-t3">{placeholder}</span>
            ) : v && v !== EFFORT_DEFAULT_VALUE ? (
              v
            ) : (
              "Default"
            )
          }
        </SelectValue>
      </SelectTrigger>
      <SelectContent align={align}>
        {/* "Default" is one of the effort values, so it is mono at the same
            13px as the rest — it was the only sans row in the list. */}
        <SelectItem value={EFFORT_DEFAULT_VALUE} className="font-mono text-13">
          Default
        </SelectItem>
        {efforts.map((e) => (
          <SelectItem key={e} value={e} className="font-mono text-13">
            {e}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Drops `effort` when it isn't among the (possibly empty) supported list. */
export function clampEffort(
  efforts: readonly string[] | undefined,
  effort: string | undefined,
): string | undefined {
  if (!effort) return undefined;
  return efforts?.includes(effort) ? effort : undefined;
}
