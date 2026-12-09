"use client";

import { cn } from "@/lib/utils";

/** An organization's uploaded logo, or its first letter on a quiet tile when it has none. */
export function OrgLogo({
  slug,
  logo,
  className,
  testId,
}: {
  slug: string;
  logo: string | null;
  className?: string;
  testId?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-6",
        "bg-[var(--sel)] text-11 font-semibold text-[var(--t3)] uppercase",
        className,
      )}
      data-testid={testId}
      data-has-logo={logo ? "true" : "false"}
    >
      {logo ? (
        // eslint-disable-next-line @next/next/no-img-element -- 256px uploaded PNG, nothing for next/image to optimize
        <img src={logo} alt="" draggable={false} className="size-full object-cover" />
      ) : (
        (slug[0] ?? "?")
      )}
    </span>
  );
}
