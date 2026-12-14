import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function Radio({ className, ...props }: Omit<ComponentProps<"input">, "type">) {
  return (
    <input
      {...props}
      type="radio"
      className={cn(
        "size-4 shrink-0 accent-[var(--primary)] focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-2",
        className,
      )}
    />
  );
}
