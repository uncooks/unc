import { cn } from "@/lib/utils";

/**
 * A placeholder bar. Bubble fill on the 6px radius, the same ground a chip or
 * a hovered row sits on, so the skeleton reads as content not yet there rather
 * than as a disabled control.
 */
function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      aria-hidden
      className={cn("animate-pulse rounded-6 bg-bubble", className)}
      {...props}
    />
  );
}

/**
 * The status wrapper every area skeleton sits in. The bars are `aria-hidden`,
 * so without this a screen reader would hear nothing where a `Spinner` used to
 * announce "Loading".
 */
function SkeletonStatus({ className, children, ...props }: React.ComponentProps<"div">) {
  return (
    <div role="status" className={className} {...props}>
      <span className="sr-only">Loading…</span>
      {children}
    </div>
  );
}

/**
 * Uneven on purpose: a column of identical bars reads as a progress bar rather
 * than as rows of names.
 */
const DEFAULT_ROW_WIDTHS = [62, 78, 48, 70, 56];

/**
 * Rows of ragged bars, optionally led by a square (an icon) or a dot (a status
 * dot). `rowClassName` carries the real row's height and padding, so the
 * content lands where the placeholder already put it.
 */
function SkeletonRows({
  widths = DEFAULT_ROW_WIDTHS,
  lead = null,
  className,
  rowClassName,
  ...props
}: React.ComponentProps<"div"> & {
  widths?: readonly number[];
  lead?: "square" | "dot" | null;
  rowClassName?: string;
}) {
  return (
    <SkeletonStatus className={cn("flex flex-col", className)} {...props}>
      {widths.map((width, i) => (
        <div key={i} className={cn("flex items-center gap-2", rowClassName)}>
          {lead === "square" ? <Skeleton className="size-4 shrink-0" /> : null}
          {lead === "dot" ? <Skeleton className="size-1.5 shrink-0 rounded-full" /> : null}
          <Skeleton className="h-3" style={{ width: `${String(width)}%` }} />
        </div>
      ))}
    </SkeletonStatus>
  );
}

export { Skeleton, SkeletonRows, SkeletonStatus };
