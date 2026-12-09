"use client";

import type { AsyncState } from "@/hooks/use-async-control";

import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ValidationEffort } from "@/server/db/schema";

/**
 * The validation effort dial (`tasks.validationEffort`) as a segmented control.
 * Replaces the legacy on/off "Validate" switch: each segment scales how many
 * automatic validation passes run before the gate releases on its own (the
 * exact budgets live in `lib/validation-effort.ts` (`validationEffortBudget`); the tooltips are
 * the user-facing copy of that contract). Hidden entirely when the task's
 * workflow has no validator role — the callers own that gate
 * (`snapshot.hasValidator`), since a validator-less workflow rejects every
 * non-'off' write anyway.
 */
export const EFFORTS: readonly {
  value: ValidationEffort;
  label: string;
  tooltip: string;
}[] = [
  { value: "off", label: "Off", tooltip: "No automatic validation" },
  {
    value: "light",
    label: "Light",
    tooltip: "One fresh pass on the plan and one on the result.",
  },
  {
    value: "medium",
    label: "Medium",
    tooltip: "Up to 2 passes each on plan and result, with re-verification of BLOCKER/MAJOR.",
  },
  {
    value: "full",
    label: "Full",
    tooltip: "Up to 4 passes each. The task fails if BLOCKER/MAJOR findings remain after the last.",
  },
];

/**
 * The same dial for a task that starts directly and never submits a Plan
 * (Collab): the budget only ever applies to its Results.
 */
export const RESULT_ONLY_EFFORTS: typeof EFFORTS = [
  { value: "off", label: "Off", tooltip: "No automatic validation" },
  {
    value: "light",
    label: "Light",
    tooltip: "One fresh pass on the result.",
  },
  {
    value: "medium",
    label: "Medium",
    tooltip: "Up to 2 passes on the result, with re-verification of BLOCKER/MAJOR.",
  },
  {
    value: "full",
    label: "Full",
    tooltip: "Up to 4 passes. The task fails if BLOCKER/MAJOR findings remain after the last.",
  },
];

/** Effort copy for a task: Result-only when it never submits a Plan. */
export function effortOptions(resultOnly: boolean): typeof EFFORTS {
  return resultOnly ? RESULT_ONLY_EFFORTS : EFFORTS;
}

export function ValidationEffortControl({
  value,
  onChange,
  disabled = false,
  size,
  asyncState,
  resultOnly = false,
}: {
  asyncState?: AsyncState;
  /** The task never submits a Plan (Collab): describe Result passes only. */
  resultOnly?: boolean;
  value: ValidationEffort;
  onChange: (effort: ValidationEffort) => void;
  disabled?: boolean;
  /** `sm` for the right sidebar's compact rhythm; default elsewhere. */
  size?: "default" | "sm";
}) {
  return (
    <ToggleGroup
      value={[value]}
      size={size}
      onValueChange={(values) => {
        // Clicking the selected segment deselects (empty array) — keep the
        // current effort; the dial has no "nothing" state.
        const next = values[values.length - 1];
        if (next !== "off" && next !== "light" && next !== "medium" && next !== "full") return;
        if (next === value) return;
        onChange(next);
      }}
      data-testid="validation-effort-control"
      data-async={asyncState}
    >
      {effortOptions(resultOnly).map((effort) => (
        <Tooltip key={effort.value}>
          <TooltipTrigger
            render={
              <ToggleGroupItem
                value={effort.value}
                aria-label={`Validation effort: ${effort.label}`}
                disabled={disabled}
                data-testid={`validation-effort-${effort.value}`}
              />
            }
          >
            {effort.label}
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-56">
            {effort.tooltip}
          </TooltipContent>
        </Tooltip>
      ))}
    </ToggleGroup>
  );
}
