"use client";

import type { AsyncState } from "@/hooks/use-async-control";

import { useMemo } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Combobox,
  ComboboxContent,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxCollection,
  ComboboxSeparator,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  ComboboxValue,
} from "@/components/ui/combobox";
import { EffortSelect, clampEffort } from "@/components/effort-select";
import { cn } from "@/lib/utils";
import { isFamilyEntry, pickerModelSections, type ModelSection } from "@/lib/available-adapters";
import { isRuntimeAdapterType } from "@/lib/adapter-types";
import type { AgentConfig, RuntimeAdapterEntry } from "@/server/db/json-types";

/**
 * - `inline`: a value inside a config row (workflow pickers) — borderless, t1.
 * - `chrome`: composer chrome beside the send button — borderless, muted t3.
 * - `field`: a settings form control — bordered, 32px.
 */
export type AgentPickerVariant = "inline" | "chrome" | "field";

const triggerClass: Record<AgentPickerVariant, string> = {
  inline:
    "h-7 border-transparent bg-transparent text-t1 async-outer shadow-none hover:bg-bubble dark:bg-transparent dark:hover:bg-bubble data-placeholder:text-t3 focus-visible:[outline-offset:1px]",
  chrome:
    "h-7 border-transparent bg-transparent text-t3 shadow-none hover:bg-bubble/50 dark:bg-transparent dark:hover:bg-bubble/50 async-outer hover:text-t1 data-placeholder:text-t3 focus-visible:[outline-offset:1px]",
  field: "",
};

/**
 * The one adapter → model → effort cascade. Changing the adapter resets the
 * model to that adapter's first one; changing either clamps the effort to what
 * the new model supports. The parent owns `config` and how it persists.
 *
 * The model trigger fits the SELECTED id, capped and truncated, and its menu
 * sizes to its own rows — an adapter like OpenCode lists hundreds of models,
 * and sizing anything to the longest of them stretched every surface holding
 * this picker.
 */
export function AgentPicker({
  adapters,
  config,
  onChange,
  variant,
  labelPrefix,
  adapterLabel,
  ids,
  disabled = false,
  asyncState,
  trailingAlign = "start",
}: {
  asyncState?: AsyncState;
  adapters: readonly RuntimeAdapterEntry[];
  /** Shows the config without letting it change (a runtime with no adapters yet). */
  disabled?: boolean;
  config: AgentConfig;
  onChange: (next: AgentConfig) => void;
  variant: AgentPickerVariant;
  /** Alignment of the last visible control, chosen by the group's host. */
  trailingAlign?: "start" | "end";
  /** Accessible names become `${labelPrefix} adapter` / `model` / `effort`. */
  labelPrefix?: string;
  /** Adapter accessible name when there is no `labelPrefix`. */
  adapterLabel?: string;
  /** Trigger ids, for a form `<label htmlFor>`. */
  ids?: { adapter?: string; model?: string; effort?: string };
}) {
  const selectedAdapter = adapters.find((a) => a.id === config.type);
  // When the runtime doesn't expose the config's adapter (e.g. a default that
  // targets an adapter this runtime lacks), the current model is the sole
  // option so the value still shows.
  const modelEntries = useMemo(() => {
    const entries = selectedAdapter?.models ?? [];
    return entries.length > 0 ? entries : [{ id: config.model }];
  }, [selectedAdapter, config.model]);
  const modelSections = useMemo(() => pickerModelSections(modelEntries), [modelEntries]);
  const modelById = useMemo(
    () => new Map(modelEntries.map((model) => [model.id, model])),
    [modelEntries],
  );
  const modelLabel = (id: string) => {
    const model = modelById.get(id);
    return (
      <>
        {model?.label ?? id}
        {model && isFamilyEntry(model) ? <span className="text-xs text-t3"> latest</span> : null}
      </>
    );
  };
  // A disabled picker with no adapters has nothing true to show: the config it
  // holds belongs to another runtime, so it shows placeholders instead.
  const blank = disabled && adapters.length === 0;
  const selectedModel = selectedAdapter?.models.find((m) => m.id === config.model);
  const efforts = selectedModel?.efforts ?? [];
  const hasEffort = efforts.length > 0 || disabled;

  const size = variant === "field" ? "default" : "sm";
  const trigger = cn("min-w-0 font-mono text-13", triggerClass[variant]);
  const label = (part: string) =>
    labelPrefix ? `${labelPrefix} ${part}` : part.charAt(0).toUpperCase() + part.slice(1);

  return (
    <span className={cn("flex min-w-0 items-center gap-1", variant === "inline" && "flex-wrap")}>
      <Select
        disabled={disabled}
        value={config.type}
        onValueChange={(v) => {
          if (typeof v === "string" && isRuntimeAdapterType(v)) {
            const newModel = adapters.find((a) => a.id === v)?.models[0];
            onChange({
              type: v,
              model: newModel?.id ?? config.model,
              effort: clampEffort(newModel?.efforts, config.effort),
            });
          }
        }}
      >
        <SelectTrigger
          id={ids?.adapter}
          data-async={asyncState}
          size={size}
          aria-label={labelPrefix ? label("adapter") : (adapterLabel ?? "Adapter")}
          className={cn("max-w-[9rem] shrink-0", trigger)}
        >
          <SelectValue>
            {(value: string | null) => {
              if (blank) return <span className="text-t3">Adapter</span>;
              const id = value ?? config.type;
              return adapters.find((a) => a.id === id)?.name ?? id;
            }}
          </SelectValue>
        </SelectTrigger>
        {/* Items are mono 13 to match the trigger — menu rows are 14px sans by
            default (`.floating .itm`), so the value changed both font and size
            as the menu opened. */}
        <SelectContent align="start">
          {adapters.map((a) => (
            <SelectItem key={a.id} value={a.id} className="font-mono text-13">
              {a.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Combobox
        disabled={disabled}
        items={modelSections}
        filter={(id, query) =>
          `${id} ${modelById.get(id)?.label ?? ""}`
            .toLocaleLowerCase()
            .includes(query.toLocaleLowerCase())
        }
        value={config.model}
        onValueChange={(v) => {
          if (typeof v === "string") {
            const newModel = selectedAdapter?.models.find((m) => m.id === v);
            onChange({
              ...config,
              model: v,
              effort: clampEffort(newModel?.efforts, config.effort),
            });
          }
        }}
      >
        <ComboboxTrigger
          id={ids?.model}
          data-async={asyncState}
          size={size}
          aria-label={label("model")}
          className={cn("min-w-[6rem] max-w-[22rem] shrink", trigger)}
        >
          <span className="min-w-0 truncate">
            <ComboboxValue>
              {(value: string | null) =>
                blank ? <span className="text-t3">Model</span> : modelLabel(value ?? config.model)
              }
            </ComboboxValue>
          </span>
        </ComboboxTrigger>
        <ComboboxContent align={hasEffort ? "start" : trailingAlign} maxWidth="32rem">
          <ComboboxInput placeholder="Search models..." />
          <ComboboxEmpty>No models match.</ComboboxEmpty>
          <ComboboxList>
            {(section: ModelSection) => (
              <ComboboxGroup key={section.id} items={section.items}>
                {section.id === "pinned" && (
                  <>
                    <ComboboxSeparator className="my-1 h-px bg-border" />
                    <ComboboxGroupLabel className="sect px-1.5 pt-1 pb-1.5 text-t3">
                      Pinned versions
                    </ComboboxGroupLabel>
                  </>
                )}
                <ComboboxCollection>
                  {(id: string) => {
                    const model = modelById.get(id);
                    return (
                      <ComboboxItem key={id} value={id} className="font-mono text-13">
                        <span className="flex items-baseline justify-between gap-6">
                          <span>{model?.label ?? id}</span>
                          {model && isFamilyEntry(model) && (
                            <span className="shrink-0 text-xs text-t3">
                              {model.version ? `latest · ${model.version}` : "latest"}
                            </span>
                          )}
                        </span>
                      </ComboboxItem>
                    );
                  }}
                </ComboboxCollection>
              </ComboboxGroup>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>

      <EffortSelect
        align={trailingAlign}
        triggerId={ids?.effort}
        efforts={efforts}
        value={config.effort}
        onChange={(effort) => {
          onChange({ ...config, effort });
        }}
        ariaLabel={label("effort")}
        disabled={disabled}
        placeholder={blank ? "Effort" : undefined}
        size={size}
        className={cn("max-w-[7rem] shrink-0", trigger)}
      />
    </span>
  );
}
