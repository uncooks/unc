"use client";

import { runtimeChoiceLabel, type RuntimeChoice } from "@/lib/runtime-choice";
import { NoRuntimeAvailable } from "./no-runtime-available";

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { useEventCallback } from "@/hooks/use-event-callback";
import { type MilkdownComposerHandle } from "@/components/milkdown-editor";
import {
  TemplateFieldEditor,
  type TemplateFieldEditorProps,
} from "@/components/template-field-editor";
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
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { ControlHint } from "@/components/ui/control-hint";
import { SettingsRow } from "@/components/ui/settings";
import { Input } from "@/components/ui/input";
import type { TemplatePathOption } from "@/lib/milkdown-placeholder";
import { cn } from "@/lib/utils";
import type { LoopEditorState } from "./loop-editor-model";

export const LoopEditorErrorContext = createContext<string | null>(null);

export const LoopEditorFlushContext = createContext<{
  readers: RefObject<Map<symbol, () => void>>;
  asyncState?: string;
} | null>(null);

export type SetLoopState = Dispatch<SetStateAction<LoopEditorState>>;
/** Label above a full-width control: the `SettingsField` shape, plus a hint and an error line. */
export function LoopField({
  label,
  description,
  children,
  error,
}: {
  error?: string | null;
  label: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 py-2">
      <div className="flex flex-col">
        <span className="text-14 font-medium text-[var(--t1)]">{label}</span>
        {description && <span className="shead-desc">{description}</span>}
      </div>
      {children}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
// Base UI has no empty value; "" round-trips through this key.
const EMPTY_OPTION = "__empty__";
/**
 * The settings `Select` over a flat option list. The trigger mirrors the value
 * in `data-value` and each option carries `${testId}-option-${value}`, so specs
 * address options by value rather than by label.
 */
export function LoopSelect({
  value,
  options,
  onChange,
  placeholder,
  ariaLabel,
  testId,
  invalid,
  disabled,
  className,
  align = "start",
  describedBy,
}: {
  value: string;
  options: readonly { value: string; label: string; disabled?: boolean }[];
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel: string;
  testId?: string;
  invalid?: boolean;
  disabled?: boolean;
  className?: string;
  align?: "start" | "center" | "end";
  /** The id of the reason `ControlHint` shows on this control. */
  describedBy?: string | undefined;
}) {
  const selected = options.find((option) => option.value === value);
  const asyncState = useContext(LoopEditorFlushContext)?.asyncState;
  return (
    <Select
      value={selected ? selected.value || EMPTY_OPTION : null}
      disabled={disabled}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next === EMPTY_OPTION ? "" : next);
      }}
    >
      <SelectTrigger
        data-async={asyncState}
        aria-label={ariaLabel}
        aria-invalid={invalid ?? false}
        aria-describedby={describedBy}
        data-testid={testId}
        data-value={value}
        className={cn("min-w-0 max-w-full", className)}
      >
        <SelectValue placeholder={placeholder}>{() => selected?.label ?? placeholder}</SelectValue>
      </SelectTrigger>
      <SelectContent align={align}>
        {options.map((option) => (
          <SelectItem
            key={option.value}
            value={option.value || EMPTY_OPTION}
            disabled={option.disabled}
            data-testid={testId ? `${testId}-option-${option.value}` : undefined}
          >
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
/**
 * Searchable payload/event path picker for a condition. Each option shows the
 * path in mono with its schema hint below; the trigger wears the `.field` box.
 */
export function ConditionPathPicker({
  value,
  options,
  onChange,
  ariaLabel,
  testId,
  invalid,
  disabled,
  describedBy,
}: {
  value: string;
  options: readonly TemplatePathOption[];
  onChange: (path: string) => void;
  ariaLabel: string;
  testId: string;
  invalid?: boolean;
  disabled?: boolean;
  /** The id of the reason `ControlHint` shows on this control. */
  describedBy?: string | undefined;
}) {
  const byPath = new Map(options.map((option) => [option.path, option]));
  return (
    <Combobox
      items={options.map((option) => option.path)}
      filter={(path: string, query) => {
        const text = `${path} ${byPath.get(path)?.description ?? ""}`.toLocaleLowerCase();
        return text.includes(query.toLocaleLowerCase());
      }}
      value={value || null}
      disabled={disabled}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next);
      }}
    >
      <ComboboxTrigger
        aria-label={ariaLabel}
        aria-invalid={invalid ?? false}
        aria-describedby={describedBy}
        data-testid={testId}
        data-value={value}
        className="w-full min-w-0 rounded-[8px] border-[var(--line)] bg-[var(--content)] py-0 pl-3 text-14 aria-invalid:border-destructive dark:bg-[var(--content)]"
      >
        <span className={cn("min-w-0 truncate font-mono text-13", !value && "text-t3")}>
          {value || "Choose field"}
        </span>
      </ComboboxTrigger>
      <ComboboxContent align="start" maxWidth="32rem">
        <ComboboxInput placeholder="Search fields..." />
        <ComboboxEmpty>No fields match.</ComboboxEmpty>
        <ComboboxList>
          {(path: string) => (
            <ComboboxItem key={path} value={path} data-testid={`${testId}-option-${path}`}>
              <span className="flex min-w-0 flex-col">
                <span className="truncate font-mono text-13">{path}</span>
                {byPath.get(path)?.description ? (
                  <span className="shead-desc">{byPath.get(path)?.description}</span>
                ) : null}
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
export function LoopTextField({
  disabled,
  ...props
}: TemplateFieldEditorProps & { disabled: boolean }) {
  const saveError = useContext(LoopEditorErrorContext);
  const asyncState = useContext(LoopEditorFlushContext)?.asyncState;
  const unknownPaths = saveError?.match(/Unknown loop paths: (.+)/i)?.[1]?.split(/,\s*/);
  const fieldError =
    saveError &&
    (unknownPaths?.some((path) => props.value.includes(`{${path}}`)) ||
      (props.placeholder &&
        saveError.toLowerCase().startsWith(props.placeholder.toLowerCase() + " ")))
      ? saveError
      : null;
  const composerRef = useRef<MilkdownComposerHandle | null>(null);
  const registry = useContext(LoopEditorFlushContext)?.readers;
  const flush = useEventCallback(() => {
    if (composerRef.current) props.onChange(composerRef.current.getMarkdown());
  });
  useEffect(() => {
    const key = Symbol("loop-field");
    const entries = registry?.current;
    entries?.set(key, flush);
    return () => {
      entries?.delete(key);
    };
  }, [registry, flush]);
  return (
    <div>
      <div
        data-async={asyncState}
        aria-invalid={fieldError ? true : undefined}
        aria-disabled={disabled}
        className={`async-border min-w-0 rounded-md border px-2 py-1 text-13 [&_.ProseMirror]:min-h-8 ${fieldError ? "border-destructive" : ""} ${disabled ? "bg-tint opacity-60 cursor-default" : ""}`}
      >
        <TemplateFieldEditor {...props} disabled={disabled} composerRef={composerRef} />
      </div>
      {fieldError && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {fieldError}
        </p>
      )}
    </div>
  );
}
export function LoopAfterClose({
  state,
  setState,
  disabled,
}: {
  state: LoopEditorState;
  setState: SetLoopState;
  disabled: boolean;
}) {
  return (
    <SettingsRow
      label="After the task closes"
      description="A follow-up within this window reopens the closed task. Otherwise the next loop is tried."
    >
      <div className="flex flex-wrap items-center gap-2">
        <LoopSelect
          ariaLabel="After the task closes"
          testId="loop-after-close"
          value={state.afterClose.mode}
          disabled={disabled}
          options={[
            { value: "stop", label: "Stop following" },
            { value: "reopen", label: "Reopen within" },
          ]}
          onChange={(value) => {
            const mode = value === "reopen" ? "reopen" : "stop";
            setState((s) => ({
              ...s,
              afterClose: { mode, ttlDays: Math.max(1, s.afterClose.ttlDays) },
            }));
          }}
        />
        {state.afterClose.mode === "reopen" && (
          <>
            <Input
              className="w-16 text-center tabular-nums"
              type="number"
              min={1}
              max={365}
              aria-label="Follow-up window days"
              data-testid="loop-after-close-days"
              disabled={disabled}
              value={state.afterClose.ttlDays}
              onChange={(event) => {
                setState((s) => ({
                  ...s,
                  afterClose: { ...s.afterClose, ttlDays: Number(event.target.value) },
                }));
              }}
            />
            <span className="text-13 text-t2">days</span>
          </>
        )}
      </div>
    </SettingsRow>
  );
}

/** Fixed runtime selection keeps empty and unavailable destinations actionable. */
export function LoopRuntimePicker({
  value,
  runtimes,
  pending,
  error,
  disabled,
  onChange,
}: {
  value: string;
  runtimes: readonly RuntimeChoice[];
  pending: boolean;
  error: string | null;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  if (!pending && runtimes.length === 0)
    return <NoRuntimeAvailable testId="loop-no-runtime" error={error} />;
  const locked = disabled || pending;
  return (
    <ControlHint
      hint={error}
      role="alert"
      focusLabel={locked ? "Runtime" : undefined}
      className="justify-end"
    >
      {(describedBy) => (
        <LoopSelect
          align="end"
          ariaLabel="Runtime"
          testId="loop-runtime"
          placeholder={pending ? "Loading runtimes…" : "Choose runtime"}
          invalid={error !== null}
          describedBy={describedBy}
          value={value}
          disabled={locked}
          options={[
            ...(value && !runtimes.some((runtime) => runtime.id === value)
              ? [{ value, label: "Unavailable runtime", disabled: true }]
              : []),
            ...runtimes.map((runtime) => ({
              value: runtime.id,
              label: runtimeChoiceLabel(runtime),
            })),
          ]}
          onChange={onChange}
        />
      )}
    </ControlHint>
  );
}
