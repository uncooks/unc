"use client";

import { useEffect, useRef } from "react";
import { Paperclip } from "lucide-react";
import { Button } from "@/components/ui/button";

interface PaperclipButtonProps {
  onFiles: (files: File[]) => void | Promise<void>;
  disabled?: boolean;
  className?: string;
  /**
   * True when the OS file picker opens, false when it closes with or without
   * files. The picker takes window focus, so a field that saves on blur asks
   * this before treating that blur as the user leaving.
   */
  onPickerChange?: (open: boolean) => void;
}

/**
 * Paperclip button with a hidden file input for picking files to attach.
 */
export function PaperclipButton({
  onFiles,
  disabled,
  className,
  onPickerChange,
}: PaperclipButtonProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const onPickerChangeRef = useRef(onPickerChange);
  useEffect(() => {
    onPickerChangeRef.current = onPickerChange;
  });
  // React has no `onCancel` for inputs; the picker closing without files
  // fires a native `cancel`.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const onCancel = () => {
      onPickerChangeRef.current?.(false);
    };
    input.addEventListener("cancel", onCancel);
    return () => {
      input.removeEventListener("cancel", onCancel);
    };
  }, []);

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          onPickerChange?.(false);
          const files = Array.from(e.target.files ?? []);
          if (files.length > 0) {
            void onFiles(files);
          }
          // Reset so the same file can be re-selected
          e.target.value = "";
        }}
      />
      <Button
        type="button"
        size="icon"
        variant="ghost"
        disabled={disabled}
        className={className}
        title="Attach files"
        onClick={() => {
          onPickerChange?.(true);
          inputRef.current?.click();
        }}
      >
        <Paperclip className="size-4" />
        <span className="sr-only">Attach files</span>
      </Button>
    </>
  );
}
