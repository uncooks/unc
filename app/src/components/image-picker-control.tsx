"use client";

import { useRef } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The image tile IS the control: clicking it opens a file picker, and when the
 * tile shows a custom image a small × inside its top-right corner (revealed on
 * hover or keyboard focus) removes it. Without `onPick` it renders the tile
 * read-only.
 */
export function ImagePickerControl({
  children,
  label,
  onPick,
  onRemove,
  disabled = false,
  shape = "round",
  className,
  testId,
}: {
  /** The current image (or its fallback) filling the tile. */
  children: React.ReactNode;
  /** Accessible name of the pick action, e.g. "Change avatar". */
  label: string;
  onPick?: (file: File) => void;
  /** Present only while a custom image is set. */
  onRemove?: () => void;
  disabled?: boolean;
  shape?: "round" | "square";
  className?: string;
  testId: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const radius = shape === "round" ? "rounded-full" : "rounded-8";
  if (!onPick) {
    return (
      <span
        className={cn("relative inline-flex size-11 shrink-0 overflow-hidden", radius, className)}
        data-testid={testId}
      >
        {children}
      </span>
    );
  }
  return (
    <span className={cn("group/picker relative inline-flex size-11 shrink-0", className)}>
      <button
        type="button"
        aria-label={label}
        title={label}
        disabled={disabled}
        data-testid={testId}
        onClick={() => inputRef.current?.click()}
        className={cn(
          "inline-flex size-full cursor-pointer overflow-hidden outline-none transition-opacity",
          "hover:opacity-85 focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-2 disabled:pointer-events-none disabled:opacity-50",
          radius,
        )}
      >
        {children}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        hidden
        data-testid={`${testId}-input`}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) onPick(file);
        }}
      />
      {onRemove && !disabled ? (
        <button
          type="button"
          aria-label="Remove image"
          title="Remove image"
          data-testid={`${testId}-remove`}
          onClick={onRemove}
          className={cn(
            "absolute top-0.5 right-0.5 flex size-4 items-center justify-center rounded-full",
            "bg-[var(--content)] text-[var(--t1)] shadow-sm ring-1 ring-[var(--line-strong)]",
            "opacity-0 transition-opacity outline-none group-hover/picker:opacity-100",
            "focus-visible:opacity-100 focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1 group-focus-within/picker:opacity-100",
          )}
        >
          <X className="size-3" />
        </button>
      ) : null}
    </span>
  );
}
