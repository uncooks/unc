"use client";

import { useId, type ReactNode } from "react";
import { X } from "lucide-react";
import { INLINE_SAVE_GUTTER } from "@/components/ui/inline-save-check";
import { cn } from "@/lib/utils";

export interface PillInputItem {
  id: string;
  label: string;
  error?: string;
}

/** Comma-separated names with a controlled draft, so Save can include unfinished typing. */
export function PillsInput({
  items,
  inputValue,
  onInputValueChange,
  onAdd,
  onRemove,
  onSubmit,
  trailing,
  disabled,
  readOnly,
  placeholder,
  ariaLabel,
  error,
}: {
  items: readonly PillInputItem[];
  inputValue: string;
  onInputValueChange: (value: string) => void;
  onAdd: (names: string[]) => void;
  onRemove: (id: string) => void;
  /** Enter commits the local pills first, then submits with the original buffer. */
  onSubmit?: (buffer: string) => void;
  trailing?: ReactNode;
  disabled?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  ariaLabel: string;
  error?: string | null;
}) {
  const id = useId();
  const locked = disabled === true || readOnly === true;
  const commit = (text: string) => {
    const names = text
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    if (names.length) onAdd(names);
    if (inputValue !== "") onInputValueChange("");
  };
  return (
    <div
      className={cn(
        "relative flex min-h-10 flex-wrap items-center gap-1.5 rounded-lg border border-input bg-[var(--content)] px-2 py-1.5 focus-within:border-ring",
        trailing && INLINE_SAVE_GUTTER,
        disabled && "opacity-50",
        error && "border-destructive",
      )}
    >
      {items.map((item) => (
        <span
          key={item.id}
          className={cn(
            "chip inactive pill max-w-full gap-1",
            item.error && "text-destructive ring-1 ring-destructive",
          )}
          title={item.error}
        >
          <span className="min-w-0 break-all">{item.label}</span>
          {item.error && <span className="sr-only">: {item.error}</span>}
          {!locked && (
            <button
              type="button"
              aria-label={`Remove ${item.label}`}
              className="shrink-0 rounded-sm hover:text-[var(--t1)] focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1"
              onClick={() => {
                onRemove(item.id);
              }}
            >
              <X className="size-3" />
            </button>
          )}
        </span>
      ))}
      <input
        id={id}
        aria-label={ariaLabel}
        aria-invalid={!!error || items.some((item) => !!item.error)}
        aria-describedby={error ? `${id}-error` : undefined}
        disabled={disabled}
        readOnly={readOnly}
        value={inputValue}
        placeholder={items.length ? undefined : placeholder}
        className="min-w-24 flex-1 bg-transparent text-13 outline-none placeholder:text-[var(--t3)]"
        onChange={(event) => {
          const text = event.target.value;
          if (text.includes(",")) {
            const parts = text.split(",");
            const draft = parts.pop() ?? "";
            onAdd(parts.map((name) => name.trim()).filter(Boolean));
            onInputValueChange(draft);
          } else onInputValueChange(text);
        }}
        onBlur={() => {
          if (!locked) commit(inputValue);
        }}
        onKeyDown={(event) => {
          if (locked || event.nativeEvent.isComposing) return;
          if (event.key === "Enter" || event.key === ",") {
            event.preventDefault();
            const buffer = inputValue;
            commit(buffer);
            if (event.key === "Enter") onSubmit?.(buffer);
          } else if (event.key === "Backspace" && !inputValue && items.length) {
            event.preventDefault();
            const last = items.at(-1);
            if (last) onRemove(last.id);
          }
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData("text");
          if (locked || !text.includes(",")) return;
          event.preventDefault();
          const input = event.currentTarget;
          commit(
            inputValue.slice(0, input.selectionStart ?? inputValue.length) +
              text +
              inputValue.slice(input.selectionEnd ?? inputValue.length),
          );
        }}
      />
      {trailing}
      {error && (
        <span id={`${id}-error`} className="sr-only">
          {error}
        </span>
      )}
    </div>
  );
}
