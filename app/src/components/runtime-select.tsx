"use client";

import { useToolchainsPreparing } from "@/hooks/use-toolchains-preparing";

import type { AsyncState } from "@/hooks/use-async-control";

import { useMemo, type Dispatch, type SetStateAction } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { clampEffort } from "@/components/effort-select";
import { isRuntimeAdapterType } from "@/lib/adapter-types";
import type { AgentPrefs } from "@/lib/agent-prefs";
import type { RuntimeAdapterEntry } from "@/server/db/json-types";
import type { RuntimeStatus, RuntimeToolchainsStatus } from "@/server/db/schema";
import {
  runtimePresenceLabel,
  runtimePresenceMark,
  TOOLCHAINS_PREPARING_LABEL,
} from "@/lib/status-tone";
import { ControlHint } from "@/components/ui/control-hint";
import { StatusMarkDot } from "@/components/status-mark-dot";
import type { StatusMark } from "@/lib/status-tone";
import { pickerTriggerClass } from "@/components/ui/picker-trigger";
import { cn } from "@/lib/utils";

export interface RuntimeRow {
  id: string;
  name: string;
  socketConnected: boolean;
  status: RuntimeStatus;
  toolchainsStatus?: RuntimeToolchainsStatus | null;
  toolchainsPreparingUntil?: string | null;
  availableAdapters: readonly RuntimeAdapterEntry[];
}

/** The runtime's status dot: presence, or toolchain preparation while it runs. */
export function runtimeValueStatus(
  runtime: Pick<RuntimeRow, "socketConnected" | "status">,
  preparing: boolean,
): { mark: StatusMark; label: string } {
  if (preparing) return { mark: "amber-pulse", label: TOOLCHAINS_PREPARING_LABEL };
  const presence = runtimePresenceLabel(runtime);
  return { mark: runtimePresenceMark(presence), label: presence };
}

/** Dot + name. The dot carries the whole status; the name never changes ink. */
export function RuntimeValue({
  runtime,
}: {
  runtime: Pick<
    RuntimeRow,
    "name" | "socketConnected" | "status" | "toolchainsStatus" | "toolchainsPreparingUntil"
  >;
}) {
  const preparing = useToolchainsPreparing(runtime.socketConnected ? runtime : null);
  const status = runtimeValueStatus(runtime, preparing);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <StatusMarkDot mark={status.mark} label={status.label} />
      <span className="truncate">{runtime.name}</span>
    </span>
  );
}

/**
 * The task-wide runtime choice: a settings-row VALUE in the task setup view
 * and the project page's Manager composer. One runtime reads as the same value
 * without a chevron; several open a picker; none reads "No runtime", shown only
 * with the `hint` that says so. Picking one keeps the adapter, model and effort
 * when the new runtime offers them and falls back to its first offering
 * otherwise.
 */
export function RuntimeSelect({
  connectedRuntimes: runtimes,
  prefs,
  setPrefs,
  onRuntimeSelect,
  className,
  disabled,
  asyncState,
  hint = null,
  hintRole,
  hintTestId,
}: {
  /** Why the runtime cannot run the work, or what the work will wait for. */
  hint?: string | null;
  /**
   * `alert` when the runtime cannot run the work, `status` when the work waits.
   * Left out when another control of the form announces the same reason.
   */
  hintRole?: "status" | "alert";
  hintTestId?: string;
  disabled?: boolean;
  asyncState?: AsyncState;
  /** Selectable runtimes, including cached offline catalogs. */
  connectedRuntimes: RuntimeRow[];
  prefs: AgentPrefs;
  setPrefs: Dispatch<SetStateAction<AgentPrefs>>;
  /** Called when the user picks a runtime from the menu. */
  onRuntimeSelect?: (runtimeId: string) => void;
  /** Placement on the caller's row, e.g. {@link PICKER_EDGE_END}. */
  className?: string;
}) {
  const effectiveRuntimeId = useMemo(
    () => prefs.runtimeId ?? runtimes[0]?.id ?? null,
    [prefs.runtimeId, runtimes],
  );

  const selectedRuntime = runtimes.find((r) => r.id === effectiveRuntimeId);

  const only = runtimes.length === 1 ? selectedRuntime : undefined;
  if (runtimes.length === 0 && !hint) return null;

  return (
    <ControlHint
      hint={hint}
      role={hintRole}
      testId={hintTestId}
      focusLabel={
        only ? `Runtime: ${only.name}` : runtimes.length === 0 || disabled ? "Runtime" : undefined
      }
      className={className}
    >
      {(describedBy) =>
        only || runtimes.length === 0 ? (
          // Nothing to choose: the picker's value at rest, minus the chevron
          // and the hover that would promise a menu.
          <span
            className={cn(
              pickerTriggerClass(),
              "cursor-default font-mono text-13 hover:bg-transparent",
              !only && "text-[var(--tone-error)]",
            )}
            data-testid="runtime-select-value"
            data-async={asyncState}
          >
            {only ? <RuntimeValue runtime={only} /> : "No runtime"}
          </span>
        ) : (
          <Select
            disabled={disabled}
            value={effectiveRuntimeId ?? ""}
            onValueChange={(v) => {
              if (typeof v !== "string") return;
              const rt = runtimes.find((r) => r.id === v);
              if (!rt) return;
              setPrefs((p) => {
                const adapter =
                  rt.availableAdapters.find((entry) => entry.id === p.adapterId) ??
                  rt.availableAdapters[0];
                const model =
                  adapter?.models.find((entry) => entry.id === p.model) ?? adapter?.models[0];
                return {
                  ...p,
                  runtimeId: v,
                  adapterId: adapter && isRuntimeAdapterType(adapter.id) ? adapter.id : p.adapterId,
                  model: model?.id ?? p.model,
                  effort: adapter ? clampEffort(model?.efforts, p.effort) : p.effort,
                };
              });
              onRuntimeSelect?.(v);
            }}
          >
            <SelectTrigger
              variant="picker"
              aria-label="Runtime"
              aria-describedby={describedBy}
              data-async={asyncState}
              className="font-mono text-13"
            >
              <SelectValue className="min-w-0">
                {(value: string | null) => {
                  const id = value ?? effectiveRuntimeId;
                  const rt = runtimes.find((r) => r.id === id);
                  if (!rt) return <span className="text-t3">Runtime unavailable</span>;
                  return <RuntimeValue runtime={rt} />;
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectContent align="end">
              {runtimes.map((r) => (
                <SelectItem key={r.id} value={r.id}>
                  <RuntimeValue runtime={r} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )
      }
    </ControlHint>
  );
}
