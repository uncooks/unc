"use client";

import { Button as ButtonPrimitive } from "@base-ui/react/button";

import { buttonVariants, type ButtonVariantProps } from "@/components/ui/button-variants";
import { cn } from "@/lib/utils";

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & ButtonVariantProps) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

// Re-exported for the client graph's convenience only. A Server Component must
// import it from `@/components/ui/button-variants` — see the note there.
export { Button, buttonVariants };
